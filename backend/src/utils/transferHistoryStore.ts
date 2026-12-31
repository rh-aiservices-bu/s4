import * as fs from 'fs/promises';
import * as path from 'path';
import {
  TransferQueue,
  TransferJob,
  TransferStatus,
  TransferType,
  TransferProgress,
  TransferJobMetadata,
} from './transferQueue';
import { createLogger } from './logger';

const logger = createLogger(undefined, '[TransferHistoryStore]');

const STORE_PATH = process.env.TRANSFER_HISTORY_PATH || '/var/lib/ceph/radosgw/db/transfers.json';

/**
 * Parse a positive integer from an environment variable value, falling back
 * when the value is missing or invalid.
 */
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Retention is applied on every write: at most this many records, none older than MAX_AGE_DAYS
const MAX_RECORDS = positiveInt(process.env.TRANSFER_HISTORY_MAX_RECORDS, 100);
const MAX_AGE_DAYS = positiveInt(process.env.TRANSFER_HISTORY_MAX_AGE_DAYS, 30);
// Only failed files are worth persisting; cap them so one huge failure cannot bloat the file
const MAX_ERROR_FILES = 200;

interface TransferHistoryStoreData {
  jobs: TransferHistoryRecord[];
}

/**
 * A file that failed inside a recorded transfer job
 */
export interface TransferHistoryFile {
  sourcePath: string;
  destinationPath: string;
  size: number;
  error?: string;
}

/**
 * Persisted form of a transfer job. All timestamps are ISO strings so the
 * on-disk and API shapes never contain a Date.
 */
export interface TransferHistoryRecord {
  id: string;
  type: TransferType;
  status: TransferStatus;
  metadata?: TransferJobMetadata;
  progress: TransferProgress;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
  /** Error files only, capped at MAX_ERROR_FILES; key omitted when there are none */
  files?: TransferHistoryFile[];
}

let cache: TransferHistoryStoreData | null = null;
let warned = false;
// The load in flight, shared by every caller that arrives before the cache is filled
let loading: Promise<TransferHistoryStoreData> | null = null;

// Promise-based mutex to serialize write operations
let writeLock: Promise<void> = Promise.resolve();

async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  let release: () => void;
  const nextLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prevLock = writeLock;
  writeLock = nextLock;

  await prevLock;
  try {
    return await fn();
  } finally {
    release!();
  }
}

/**
 * A read-only data volume must not fill the log: report the first store
 * failure per process and stay quiet afterwards.
 */
function warnOnce(message: string, err: unknown): void {
  if (warned) return;
  warned = true;
  logger.warn({ error: err instanceof Error ? err.message : String(err) }, message);
}

/**
 * Records of earlier versions count the files that a cancel left out as failed
 */
function dropCancelledFiles(record: TransferHistoryRecord): TransferHistoryRecord {
  if (record.status !== 'cancelled' || !record.progress?.failedFiles) return record;
  const files = (record.files ?? []).filter((f) => f.error !== 'Cancelled by user' && f.error !== 'Job cancelled');
  return {
    ...record,
    progress: { ...record.progress, failedFiles: files.length },
    files: files.length > 0 ? files : undefined,
  };
}

async function loadStoreFile(): Promise<TransferHistoryStoreData> {
  try {
    const data = await fs.readFile(STORE_PATH, 'utf-8');
    const parsed = JSON.parse(data) as TransferHistoryStoreData;
    cache = { jobs: Array.isArray(parsed.jobs) ? parsed.jobs.map(dropCancelledFiles) : [] };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnOnce('Failed to read transfer history store', err);
    }
    cache = { jobs: [] };
  }

  return cache;
}

/**
 * Return the cached store, loading it on first use. Readers do not take the
 * write lock, so overlapping callers must share one load: a second one
 * finishing late would replace a newer cache with the old file contents.
 */
async function readStore(): Promise<TransferHistoryStoreData> {
  if (cache) {
    return cache;
  }

  loading ??= loadStoreFile().finally(() => {
    loading = null;
  });
  return loading;
}

/**
 * Write through a temporary file + rename so a crash mid-write cannot leave
 * a half-written history file behind. The cache is updated first: a failed
 * write is retried by the next record and the history stays readable.
 */
async function writeStore(data: TransferHistoryStoreData): Promise<void> {
  cache = data;

  try {
    await fs.mkdir(path.dirname(STORE_PATH), { recursive: true });
    const tmpPath = `${STORE_PATH}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    await fs.rename(tmpPath, STORE_PATH);
  } catch (err) {
    warnOnce('Failed to write transfer history store', err);
  }
}

/**
 * Map a live transfer job to its persisted shape. Exported so the routes use
 * the same single implementation for live and stored records.
 */
export function toHistoryRecord(job: TransferJob): TransferHistoryRecord {
  const errorFiles = job.files
    .filter((f) => f.status === 'error' && !f.cancelled)
    .slice(0, MAX_ERROR_FILES)
    .map((f) => ({ sourcePath: f.sourcePath, destinationPath: f.destinationPath, size: f.size, error: f.error }));

  return {
    id: job.id,
    type: job.type,
    status: job.status,
    metadata: job.metadata,
    progress: { ...job.progress },
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt?.toISOString(),
    completedAt: job.completedAt?.toISOString(),
    error: job.error,
    files: errorFiles.length > 0 ? errorFiles : undefined,
  };
}

/**
 * Apply retention in place: drop records older than MAX_AGE_DAYS, then keep
 * the MAX_RECORDS newest by createdAt.
 */
function pruneStore(store: TransferHistoryStoreData): void {
  const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  store.jobs = store.jobs.filter((record) => {
    const created = Date.parse(record.createdAt);
    return Number.isFinite(created) && created >= cutoff;
  });
  store.jobs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  if (store.jobs.length > MAX_RECORDS) {
    store.jobs = store.jobs.slice(0, MAX_RECORDS);
  }
}

/**
 * Insert or replace a record for the given job, then prune and write.
 * Never throws: a failed write is logged once and retried by the next record.
 */
export async function recordTransferJob(job: TransferJob): Promise<void> {
  await withLock(async () => {
    const store = await readStore();
    const record = toHistoryRecord(job);
    const index = store.jobs.findIndex((r) => r.id === record.id);
    if (index >= 0) {
      store.jobs[index] = record;
    } else {
      store.jobs.push(record);
    }
    pruneStore(store);
    await writeStore(store);
  });
}

/**
 * Read a filtered, newest-first page of stored records. `total` is the
 * filtered count before slicing.
 */
export async function listTransferJobs(q: {
  limit: number;
  offset: number;
  type?: TransferType;
  status?: TransferStatus;
}): Promise<{ records: TransferHistoryRecord[]; total: number }> {
  const store = await readStore();
  const filtered = store.jobs.filter((r) => (!q.type || r.type === q.type) && (!q.status || r.status === q.status));
  const sorted = [...filtered].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return { records: sorted.slice(q.offset, q.offset + q.limit), total: filtered.length };
}

/**
 * Look up one stored record by job id.
 */
export async function getTransferJob(id: string): Promise<TransferHistoryRecord | undefined> {
  const store = await readStore();
  return store.jobs.find((r) => r.id === id);
}

// Terminal statuses that get persisted; the guard is the status, not the emit site
const TERMINAL_STATUSES: Record<TransferStatus, boolean> = {
  queued: false,
  active: false,
  completed: true,
  failed: true,
  cancelled: true,
};

/**
 * Mark records left non-terminal by a crash or restart as failed: a job that
 * was still queued or running when the process died can never finish, so the
 * Transfers view must not show it as running forever. Terminal records and all
 * counters/metadata are left untouched, and `completedAt` stays unset because
 * the job never completed. Writes only when at least one record changed.
 */
export async function reconcileInterruptedJobs(): Promise<void> {
  await withLock(async () => {
    const store = await readStore();
    let changed = false;
    store.jobs.forEach((record) => {
      if (!TERMINAL_STATUSES[record.status]) {
        record.status = 'failed';
        record.error = 'Interrupted by a restart before completion';
        changed = true;
      }
    });
    if (changed) {
      await writeStore(store);
    }
  });
}

let attached = false;

/**
 * Record every queue-backed job: once when created and once when it reaches a
 * terminal status. The guard is the job status, not the emit site, because all
 * progress and status changes arrive through the same `job-updated` event.
 * Idempotent: a second call (another initializeApp) is a no-op.
 */
export function attachTransferHistoryRecorder(queue: TransferQueue): void {
  if (attached) return;
  attached = true;

  // Reconcile before subscribing: the lock serialises this against records the
  // subscriptions below write, so it only sees records from earlier processes.
  void reconcileInterruptedJobs();

  queue.on('job-created', (job: TransferJob) => {
    void recordTransferJob(job);
  });
  queue.on('job-updated', (job: TransferJob) => {
    if (TERMINAL_STATUSES[job.status]) {
      void recordTransferJob(job);
    }
  });
}
