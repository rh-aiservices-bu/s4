import * as fsSync from 'fs';
import type * as FsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { TransferFileJob, TransferFileStatus, TransferJob } from '../../utils/transferQueue';
import { TransferQueue } from '../../utils/transferQueue';
import type * as TransferHistoryStoreModule from '../../utils/transferHistoryStore';

const mockWarn = jest.fn();

jest.mock('../../utils/logger', () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
  }),
}));

type FsWriteMocks = {
  writeFile: jest.Mock;
  rename: jest.Mock;
};

// The store is re-required per test through jest.isolateModules(), which gives it a
// fresh module registry and therefore a fresh evaluation of this factory. The mocks
// are kept on globalThis so every registry counts into the same spies.
jest.mock('fs/promises', () => {
  const actual = jest.requireActual('fs/promises') as typeof FsPromises;
  const holder = globalThis as unknown as { __s4HistoryFsMocks?: FsWriteMocks };
  if (!holder.__s4HistoryFsMocks) {
    holder.__s4HistoryFsMocks = {
      writeFile: jest.fn(actual.writeFile),
      rename: jest.fn(actual.rename),
    };
  }
  return { ...actual, ...holder.__s4HistoryFsMocks };
});

// The store is re-required through jest.isolateModules(), which may give it a registry
// (and therefore a mock instance) of its own: capture the mock the store actually used.
let isolatedFs: FsWriteMocks | undefined;

function fsMocks(): FsWriteMocks {
  if (!isolatedFs) throw new Error('fs/promises mock was not installed');
  return isolatedFs;
}

type StoreModule = typeof TransferHistoryStoreModule;

const DAY_MS = 24 * 60 * 60 * 1000;

let tmpDir: string;
let storePath: string;

function loadStore(): StoreModule {
  let loaded: StoreModule | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require('../../utils/transferHistoryStore') as StoreModule;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    isolatedFs = require('fs/promises') as FsWriteMocks;
  });
  return loaded!;
}

function makeFile(status: TransferFileStatus, name: string, error?: string): TransferFileJob {
  return { sourcePath: `src/${name}`, destinationPath: `dst/${name}`, size: 10, loaded: 10, status, error };
}

// Recent, so that the store's age limit (30 days by default) never prunes these jobs
const CREATED_AT = Date.now() - 60 * 60 * 1000;

function makeJob(overrides: Partial<TransferJob> = {}): TransferJob {
  return {
    id: 'transfer-1-1',
    type: 'huggingface',
    status: 'completed',
    files: [],
    progress: { totalFiles: 0, completedFiles: 0, failedFiles: 0, totalBytes: 0, loadedBytes: 0, percentage: 0 },
    createdAt: new Date(CREATED_AT),
    startedAt: new Date(CREATED_AT + 1_000),
    completedAt: new Date(CREATED_AT + 60_000),
    abortController: new AbortController(),
    ...overrides,
  };
}

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('transferHistoryStore', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 's4-hist-'));
    storePath = path.join(tmpDir, 'transfers.json');
    process.env.TRANSFER_HISTORY_PATH = storePath;
    delete process.env.TRANSFER_HISTORY_MAX_RECORDS;
    delete process.env.TRANSFER_HISTORY_MAX_AGE_DAYS;
  });

  afterEach(async () => {
    await drain();
    try {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // A late write may recreate the directory between listing and removal
    }
    delete process.env.TRANSFER_HISTORY_PATH;
    delete process.env.TRANSFER_HISTORY_MAX_RECORDS;
    delete process.env.TRANSFER_HISTORY_MAX_AGE_DAYS;
  });

  it('returns an empty history when the store file does not exist', async () => {
    const store = loadStore();

    await expect(store.listTransferJobs({ limit: 10, offset: 0 })).resolves.toEqual({ records: [], total: 0 });
    await expect(store.getTransferJob('transfer-1-1')).resolves.toBeUndefined();
    expect(mockWarn).not.toHaveBeenCalled();
    expect(fsMocks().rename).not.toHaveBeenCalled();
  });

  it('warns once and returns an empty history for a corrupt file', async () => {
    fsSync.writeFileSync(storePath, '{not json', 'utf-8');
    const store = loadStore();

    await expect(store.listTransferJobs({ limit: 10, offset: 0 })).resolves.toEqual({ records: [], total: 0 });
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('keeps the reconciled history when a read overlaps the startup load', async () => {
    fsSync.writeFileSync(
      storePath,
      JSON.stringify({
        jobs: [{ ...makeJob({ id: 'transfer-interrupted', status: 'active' }), createdAt: new Date().toISOString() }],
      }),
      'utf-8',
    );
    const store = loadStore();

    // Hold back a second read of the file, if there is one, until the locked work is done
    const { readFile } = jest.requireActual('fs/promises') as typeof FsPromises;
    let reads = 0;
    let firstReadStarted!: () => void;
    let releaseSecondRead!: () => void;
    const firstRead = new Promise<void>((resolve) => (firstReadStarted = resolve));
    const secondReadGate = new Promise<void>((resolve) => (releaseSecondRead = resolve));
    jest.spyOn(isolatedFs as unknown as typeof FsPromises, 'readFile').mockImplementation(async (file) => {
      const read = ++reads;
      if (read === 1) firstReadStarted();
      const data = await readFile(file, 'utf-8');
      if (read === 2) await secondReadGate;
      return data;
    });

    const reconciled = store.reconcileInterruptedJobs();
    await firstRead;
    const overlapping = store.listTransferJobs({ limit: 10, offset: 0 });
    await reconciled;
    await store.recordTransferJob(makeJob({ id: 'transfer-during', createdAt: new Date() }));
    releaseSecondRead();
    await overlapping;
    await store.recordTransferJob(makeJob({ id: 'transfer-after', createdAt: new Date() }));

    const persisted = JSON.parse(fsSync.readFileSync(storePath, 'utf-8')) as {
      jobs: Array<{ id: string; status: string }>;
    };
    expect(Object.fromEntries(persisted.jobs.map((job) => [job.id, job.status]))).toEqual({
      'transfer-interrupted': 'failed',
      'transfer-during': 'completed',
      'transfer-after': 'completed',
    });
  });

  it('does not count the files of an old cancelled record as failed', async () => {
    const lost = (sourcePath: string, error: string) => ({ sourcePath, destinationPath: sourcePath, size: 1, error });
    const record = {
      id: 'transfer-old',
      type: 's3-download',
      status: 'cancelled',
      createdAt: new Date().toISOString(),
      progress: { totalFiles: 4, completedFiles: 1, failedFiles: 3, totalBytes: 4, loadedBytes: 1, percentage: 25 },
      files: [lost('a', 'Cancelled by user'), lost('b', 'Job cancelled'), lost('c', 'Access denied')],
    };
    fsSync.writeFileSync(storePath, JSON.stringify({ jobs: [record] }), 'utf-8');

    const stored = await loadStore().getTransferJob('transfer-old');

    expect(stored?.progress.failedFiles).toBe(1);
    expect(stored?.files?.map((file) => file.sourcePath)).toEqual(['c']);
  });

  it('upserts by job id so a second write replaces the first record', async () => {
    const store = loadStore();

    await store.recordTransferJob(makeJob({ status: 'active', completedAt: undefined }));
    await store.recordTransferJob(makeJob({ status: 'failed', error: 'boom' }));

    const { records, total } = await store.listTransferJobs({ limit: 10, offset: 0 });
    expect(total).toBe(1);
    expect(records).toHaveLength(1);
    expect(records[0].status).toBe('failed');
    expect(records[0].error).toBe('boom');
  });

  it('keeps only the newest records when the count limit is reached', async () => {
    process.env.TRANSFER_HISTORY_MAX_RECORDS = '3';
    const store = loadStore();

    for (let i = 1; i <= 4; i++) {
      await store.recordTransferJob(
        makeJob({
          id: `transfer-${i}`,
          createdAt: new Date(Date.now() - (5 - i) * 60_000),
        }),
      );
    }

    const { records, total } = await store.listTransferJobs({ limit: 10, offset: 0 });
    expect(total).toBe(3);
    expect(records.map((record) => record.id)).toEqual(['transfer-4', 'transfer-3', 'transfer-2']);
  });

  it('prunes records older than the age limit on write', async () => {
    process.env.TRANSFER_HISTORY_MAX_AGE_DAYS = '1';
    const store = loadStore();

    fsSync.writeFileSync(
      storePath,
      JSON.stringify({
        jobs: [
          {
            id: 'transfer-old',
            type: 'huggingface',
            status: 'completed',
            progress: {
              totalFiles: 1,
              completedFiles: 1,
              failedFiles: 0,
              totalBytes: 1,
              loadedBytes: 1,
              percentage: 100,
            },
            createdAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
          },
        ],
      }),
      'utf-8',
    );

    await store.recordTransferJob(makeJob({ id: 'transfer-new', createdAt: new Date() }));

    const { records, total } = await store.listTransferJobs({ limit: 10, offset: 0 });
    expect(total).toBe(1);
    expect(records[0].id).toBe('transfer-new');
  });

  it('persists only error files, capped at 200 per record', async () => {
    const store = loadStore();

    await store.recordTransferJob(
      makeJob({
        id: 'transfer-mixed',
        status: 'failed',
        files: [
          makeFile('completed', 'a'),
          makeFile('completed', 'b'),
          makeFile('error', 'c', 'denied'),
          makeFile('error', 'd', 'timeout'),
          makeFile('error', 'e', 'disk full'),
        ],
      }),
    );

    const mixed = await store.getTransferJob('transfer-mixed');
    expect(mixed?.files).toHaveLength(3);
    mixed?.files?.forEach((file) => expect(file.error).toBeTruthy());

    const manyErrors = Array.from({ length: 250 }, (_unused, index) => makeFile('error', `f${index}`, 'fail'));
    await store.recordTransferJob(makeJob({ id: 'transfer-many', status: 'failed', files: manyErrors }));

    const many = await store.getTransferJob('transfer-many');
    expect(many?.files).toHaveLength(200);

    const clean = await store.getTransferJob('transfer-1-1');
    expect(clean).toBeUndefined();
  });

  it('persists every timestamp as an ISO string', async () => {
    const store = loadStore();

    await store.recordTransferJob(makeJob());

    const persisted = JSON.parse(fsSync.readFileSync(storePath, 'utf-8')) as {
      jobs: Array<{ createdAt: string; startedAt?: string; completedAt?: string }>;
    };
    expect(persisted.jobs).toHaveLength(1);
    const record = persisted.jobs[0];
    for (const value of [record.createdAt, record.startedAt, record.completedAt]) {
      expect(typeof value).toBe('string');
      expect(new Date(value as string).toISOString()).toBe(value);
    }
  });

  it('resolves and still serves from cache when the store cannot be written', async () => {
    const blocker = path.join(tmpDir, 'blocker');
    fsSync.writeFileSync(blocker, 'not a directory', 'utf-8');
    process.env.TRANSFER_HISTORY_PATH = path.join(blocker, 'transfers.json');
    const store = loadStore();

    await expect(store.recordTransferJob(makeJob())).resolves.toBeUndefined();

    const { records, total } = await store.listTransferJobs({ limit: 10, offset: 0 });
    expect(total).toBe(1);
    expect(records[0].id).toBe('transfer-1-1');
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('serves records written by a previous process instance', async () => {
    const first = loadStore();
    await first.recordTransferJob(makeJob({ id: 'transfer-restart' }));
    await drain();

    const second = loadStore();
    const record = await second.getTransferJob('transfer-restart');
    expect(record?.id).toBe('transfer-restart');
    expect(record?.status).toBe('completed');
  });

  it('marks records left queued or active by a restart as failed when the recorder attaches', async () => {
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const startedAt = new Date(Date.now() - 59_000).toISOString();
    const completedAt = new Date(Date.now() - 58_000).toISOString();
    const progress = {
      totalFiles: 3,
      completedFiles: 3,
      failedFiles: 0,
      totalBytes: 30,
      loadedBytes: 30,
      percentage: 100,
    };
    fsSync.writeFileSync(
      storePath,
      JSON.stringify({
        jobs: [
          {
            id: 'transfer-interrupted',
            type: 'huggingface',
            status: 'queued',
            progress: { ...progress, completedFiles: 0, loadedBytes: 0, percentage: 0 },
            createdAt,
          },
          {
            id: 'transfer-terminal',
            type: 'huggingface',
            status: 'completed',
            progress,
            createdAt,
            startedAt,
            completedAt,
          },
        ],
      }),
      'utf-8',
    );

    const store = loadStore();
    const queue = new TransferQueue(2);
    store.attachTransferHistoryRecorder(queue);
    // Queued behind the pass the attach started, so both have finished here
    await store.reconcileInterruptedJobs();

    const interrupted = await store.getTransferJob('transfer-interrupted');
    expect(interrupted?.status).toBe('failed');
    expect(interrupted?.error).toBe('Interrupted by a restart before completion');
    expect(interrupted?.completedAt).toBeUndefined();
    expect(interrupted?.progress).toEqual({ ...progress, completedFiles: 0, loadedBytes: 0, percentage: 0 });

    const terminal = await store.getTransferJob('transfer-terminal');
    expect(terminal?.status).toBe('completed');
    expect(terminal?.error).toBeUndefined();
    expect(terminal?.completedAt).toBe(completedAt);

    const persisted = JSON.parse(fsSync.readFileSync(storePath, 'utf-8')) as {
      jobs: Array<{ id: string; status: string; error?: string }>;
    };
    expect(persisted.jobs.find((job) => job.id === 'transfer-interrupted')?.status).toBe('failed');
    expect(fsMocks().rename).toHaveBeenCalledTimes(1);

    // A second attach is a no-op: nothing is rewritten and no record changes again
    const before = fsSync.readFileSync(storePath, 'utf-8');
    store.attachTransferHistoryRecorder(queue);
    await store.reconcileInterruptedJobs();
    await drain();
    expect(fsSync.readFileSync(storePath, 'utf-8')).toBe(before);
    expect(fsMocks().rename).toHaveBeenCalledTimes(1);

    queue.removeAllListeners();
  });

  it('records a job on creation and terminal status only, once per queue', async () => {
    const store = loadStore();
    const queue = new TransferQueue(2);

    store.attachTransferHistoryRecorder(queue);
    store.attachTransferHistoryRecorder(queue);

    const completed = new Promise<void>((resolve) => {
      queue.on('job-updated', (job: TransferJob) => {
        if (job.status === 'completed') resolve();
      });
    });

    const jobId = queue.queueJob(
      'huggingface',
      [{ sourcePath: 'src/a.bin', destinationPath: 'dst/a.bin', size: 10 }],
      jest.fn().mockResolvedValue(undefined),
    );

    await completed;

    // recordTransferJob is fire-and-forget. Let trailing queue events fire, then
    // queue behind the store's write lock: it is FIFO, so every write has finished.
    await drain();
    await store.reconcileInterruptedJobs();

    const record = await store.getTransferJob(jobId);

    // Exactly two writes: on creation and on the terminal status. The intermediate
    // 'active' updates of a progress callback must never reach the store.
    expect(fsMocks().rename).toHaveBeenCalledTimes(2);
    expect(record?.id).toBe(jobId);
    expect(record?.status).toBe('completed');

    const persisted = fsSync.readFileSync(storePath, 'utf-8');
    expect(persisted).not.toContain('"active"');

    const { records, total } = await store.listTransferJobs({ limit: 10, offset: 0 });
    expect(total).toBe(1);
    expect(records[0].status).toBe('completed');

    queue.removeAllListeners();
  });
});
