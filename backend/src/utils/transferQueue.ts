import pLimit from 'p-limit';
import { EventEmitter } from 'events';
import { getMaxConcurrentTransfers } from './config';
import { startPeriodicLogging, stopPeriodicLogging, logMemory } from './memoryProfiler';
import { asConfigured } from './locationPaths';
import { fileSystemRefusal } from './fileSystemRefusals';

/**
 * Transfer job status
 */
export type TransferStatus = 'queued' | 'active' | 'completed' | 'failed' | 'cancelled';

/**
 * Transfer file job status
 */
export type TransferFileStatus = 'queued' | 'transferring' | 'completed' | 'error';

/**
 * Transfer operation types
 */
export type TransferType = 's3-upload' | 's3-download' | 'local-upload' | 'cross-storage' | 'huggingface';

/**
 * Individual file transfer within a job
 */
export interface TransferFileJob {
  sourcePath: string;
  destinationPath: string;
  size: number;
  loaded: number;
  status: TransferFileStatus;
  error?: string;
  isMarker?: boolean; // Flag for .s3keep marker files
  skipped?: boolean; // Left as it was, because something had its name already
  cancelled?: boolean; // Not copied because the job was cancelled, which is no failure
  written?: WrittenFile; // Set once this job has written the destination, see transferWrites.ts
}

/**
 * A file or object that a job wrote
 */
export interface WrittenFile {
  path: string; // Final destination, "type:locationId/path"
  replaced: boolean; // Something had this name before
  etag?: string; // S3
  size?: number; // Local
  modified?: number;
  inode?: number; // Local
}

/**
 * Overall job progress
 */
export interface TransferProgress {
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  totalBytes: number;
  loadedBytes: number;
  percentage: number;
  /** Completed files that were left as they were; only when there are some */
  skippedFiles?: number;
}

/**
 * Optional metadata describing how a job was created
 */
export interface TransferJobMetadata {
  modelId?: string;
  // Where a copy was taken from; an import has its modelId instead
  sourceType?: 's3' | 'local';
  source?: string;
  sourcePath?: string;
  destinationType?: 's3' | 'local';
  destination?: string;
  path?: string;
  include?: string[];
  exclude?: string[];
  totalFiles?: number;
  selectedFiles?: number;
  userId?: string;
}

/**
 * Complete transfer job
 */
export interface TransferJob {
  id: string;
  type: TransferType;
  status: TransferStatus;
  files: TransferFileJob[];
  progress: TransferProgress;
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
  metadata?: TransferJobMetadata;
  abortController: AbortController; // For cancelling in-progress transfers
}

/**
 * Transfer executor function signature
 */
export type TransferExecutor = (
  file: TransferFileJob,
  onProgress: (loaded: number) => void,
  abortSignal: AbortSignal,
) => Promise<void>;

/**
 * Centralized transfer queue for managing all file transfer operations
 * with shared concurrency limits
 */
export class TransferQueue extends EventEmitter {
  private limiter: ReturnType<typeof pLimit>;
  private metadataLimiter: ReturnType<typeof pLimit>; // Separate limiter for metadata ops to avoid deadlock
  private jobs: Map<string, TransferJob>;
  private activeTransfers: Set<string>;
  private nextJobId: number;
  private inFlight = new Map<string, Set<Promise<void>>>();
  private lastEmitTime: Map<string, number>; // Track last emit time per job for throttling
  private memoryMonitoringTimers: Map<string, NodeJS.Timeout | null>; // Track periodic memory logging timers (null if profiler disabled)

  constructor(concurrencyLimit: number) {
    super();
    this.limiter = pLimit(concurrencyLimit);
    this.metadataLimiter = pLimit(20); // Higher concurrency for lightweight metadata ops (HeadObject, ListObjects)
    this.jobs = new Map();
    this.activeTransfers = new Set();
    this.nextJobId = 1;
    this.lastEmitTime = new Map();
    this.memoryMonitoringTimers = new Map();
  }

  /**
   * Generate unique job ID
   */
  private generateJobId(): string {
    return `transfer-${Date.now()}-${this.nextJobId++}`;
  }

  /**
   * Calculate overall job progress
   */
  private calculateProgress(files: TransferFileJob[]): TransferProgress {
    const totalFiles = files.length;
    const completedFiles = files.filter((f) => f.status === 'completed').length;
    const failedFiles = files.filter((f) => f.status === 'error' && !f.cancelled).length;
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const loadedBytes = files.reduce((sum, f) => sum + f.loaded, 0);
    const percentage = totalBytes > 0 ? Math.round((loadedBytes / totalBytes) * 100) : 0;

    return {
      totalFiles,
      completedFiles,
      failedFiles,
      totalBytes,
      loadedBytes,
      percentage,
      ...(files.some((f) => f.skipped) && { skippedFiles: files.filter((f) => f.skipped).length }),
    };
  }

  /**
   * Update job status and emit event
   *
   * Throttles event emission to max 1 per second to prevent memory issues
   * when transferring large files with many progress updates.
   */
  private updateJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    job.progress = this.calculateProgress(job.files);

    // Don't update status if job is already cancelled
    if (job.status === 'cancelled') {
      this.emit('job-updated', job);
      return;
    }

    const previousStatus = job.status;

    // Update overall job status
    if (job.files.every((f) => f.status === 'completed')) {
      job.status = 'completed';
      job.completedAt = new Date();
      this.activeTransfers.delete(jobId);
    } else if (
      job.files.some((f) => f.status === 'error') &&
      job.files.every((f) => f.status === 'completed' || f.status === 'error')
    ) {
      job.status = 'failed';
      job.completedAt = new Date();
      this.activeTransfers.delete(jobId);
    } else if (job.files.some((f) => f.status === 'transferring')) {
      job.status = 'active';
      if (!job.startedAt) {
        job.startedAt = new Date();
      }
    }

    // Throttle event emission to prevent memory issues
    const EMIT_THROTTLE_MS = 1000; // 1 second
    const now = Date.now();
    const lastEmit = this.lastEmitTime.get(jobId) || 0;
    const isStatusChange = previousStatus !== job.status;
    const isTerminalStatus = job.status === 'completed' || job.status === 'failed';
    const shouldEmit = isStatusChange || isTerminalStatus || now - lastEmit >= EMIT_THROTTLE_MS;

    if (shouldEmit) {
      this.emit('job-updated', job);
      this.lastEmitTime.set(jobId, now);

      // Clean up tracking for completed jobs
      if (isTerminalStatus) {
        this.lastEmitTime.delete(jobId);

        // Stop periodic memory monitoring for completed/failed jobs
        const timer = this.memoryMonitoringTimers.get(jobId);
        if (timer) {
          stopPeriodicLogging(timer);
          this.memoryMonitoringTimers.delete(jobId);
        }
      }
    }
  }

  /**
   * Queue a new transfer job
   *
   * @param type - Transfer operation type
   * @param files - Array of files to transfer
   * @param executor - Function to execute each file transfer
   * @param metadata - Optional metadata recorded on the job
   * @returns Job ID
   */
  queueJob(
    type: TransferType,
    files: Omit<TransferFileJob, 'loaded' | 'status'>[],
    executor: TransferExecutor,
    metadata?: TransferJobMetadata,
  ): string {
    const jobId = this.generateJobId();

    const job: TransferJob = {
      id: jobId,
      type,
      status: 'queued',
      files: files.map((f) => ({
        ...f,
        loaded: 0,
        status: 'queued' as TransferFileStatus,
      })),
      progress: this.calculateProgress([]),
      createdAt: new Date(),
      metadata,
      abortController: new AbortController(), // Create abort controller for this job
    };

    this.jobs.set(jobId, job);
    this.activeTransfers.add(jobId);
    this.emit('job-created', job);

    // Start processing files
    this.processFiles(jobId, executor);

    return jobId;
  }

  /**
   * Process all files in a job with concurrency control
   */
  private async processFiles(jobId: string, executor: TransferExecutor): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    // Start periodic memory monitoring for this job
    const memoryTimer = startPeriodicLogging(5000, `Transfer ${jobId}`);
    this.memoryMonitoringTimers.set(jobId, memoryTimer);
    logMemory(`Transfer ${jobId} - Job started - ${job.files.length} files queued`);

    // Process each file with concurrency limit
    const promises = job.files.map((file) => {
      return this.limiter(async () => {
        // Check if job was cancelled or aborted before starting
        if (job.status === 'cancelled' || job.abortController.signal.aborted) {
          // A file that had failed before the cancel stays failed
          file.cancelled ||= file.status !== 'error';
          file.status = 'error';
          file.error = 'Job cancelled';
          return;
        }

        const running = this.inFlight.get(jobId) ?? new Set<Promise<void>>();
        this.inFlight.set(jobId, running);
        let finished!: () => void;
        const transfer = new Promise<void>((resolve) => (finished = resolve));
        running.add(transfer);

        try {
          file.status = 'transferring';
          this.updateJob(jobId);

          // Execute transfer with progress callback and abort signal
          await executor(
            file,
            (loaded: number) => {
              file.loaded = loaded;
              this.updateJob(jobId);
            },
            job.abortController.signal,
          );

          file.status = 'completed';
          file.loaded = file.size;
        } catch (error: any) {
          file.status = 'error';
          // Check if error was due to abort
          if (error.name === 'AbortError' || job.abortController.signal.aborted) {
            file.error = 'Cancelled by user';
            file.cancelled = true;
          } else {
            file.error = fileSystemRefusal(error)?.message ?? asConfigured(error.message || 'Transfer failed');
          }
        } finally {
          running.delete(transfer);
          finished();
        }

        this.updateJob(jobId);
      });
    });

    await Promise.all(promises);

    // Stop periodic memory monitoring
    const timer = this.memoryMonitoringTimers.get(jobId);
    if (timer) {
      stopPeriodicLogging(timer);
      this.memoryMonitoringTimers.delete(jobId);
    }
    logMemory(`Transfer ${jobId} - Job finished`);
  }

  /**
   * Wait for the transfers of a job that are running now. A cancel only asks them to stop: until
   * then they can still write.
   *
   * @param timeoutMs - Proxies and OpenShift routes give up on a request after 30 seconds
   * @returns false if some are still running after the timeout
   */
  async waitForInFlight(jobId: string, timeoutMs = 10000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
    const settled = Promise.all(this.inFlight.get(jobId) ?? []).then(() => true);
    try {
      return await Promise.race([settled, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether no transfer of the job is running
   */
  isStopped(jobId: string): boolean {
    return !this.inFlight.get(jobId)?.size;
  }

  /**
   * Get job by ID
   */
  getJob(jobId: string): TransferJob | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * Cancel an active job
   * Aborts all in-progress transfers and cleans up resources
   *
   * @returns false if there is no such job, or it has ended: an ended job stays as it is
   */
  cancelJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || (job.status !== 'queued' && job.status !== 'active')) return false;

    // Abort all in-progress transfers
    // This triggers AbortSignal listeners in transfer functions
    // which will destroy streams and clean up intervals
    job.abortController.abort();

    job.status = 'cancelled';
    job.completedAt = new Date();
    this.activeTransfers.delete(jobId);

    // Mark all non-completed files as cancelled
    job.files.forEach((file) => {
      if (file.status !== 'completed' && file.status !== 'error') {
        file.status = 'error';
        file.error = 'Cancelled by user';
        file.cancelled = true;
      }
    });

    // Stop periodic memory monitoring immediately
    const timer = this.memoryMonitoringTimers.get(jobId);
    if (timer) {
      stopPeriodicLogging(timer);
      this.memoryMonitoringTimers.delete(jobId);
    }

    this.updateJob(jobId);
    return true;
  }

  /**
   * Get all active job IDs
   */
  getActiveJobIds(): string[] {
    return Array.from(this.activeTransfers);
  }

  /**
   * Get all jobs (for debugging)
   */
  getAllJobs(): TransferJob[] {
    return Array.from(this.jobs.values());
  }

  /**
   * Clean up old completed jobs (optional, for memory management)
   */
  cleanupOldJobs(maxAge = 3600000): void {
    const now = Date.now();
    for (const [jobId, job] of this.jobs.entries()) {
      if (
        (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') &&
        job.completedAt &&
        now - job.completedAt.getTime() > maxAge
      ) {
        this.jobs.delete(jobId);
      }
    }
  }

  /**
   * Update concurrency limit (useful for runtime configuration changes)
   */
  updateConcurrencyLimit(newLimit: number): void {
    this.limiter = pLimit(newLimit);
  }

  /**
   * Get the p-limit limiter for controlling concurrency
   * Allows other code to use the same concurrency limit for S3 operations
   */
  getLimiter(): ReturnType<typeof pLimit> {
    return this.limiter;
  }

  /**
   * Get the metadata limiter for lightweight S3 operations (HeadObject, ListObjects)
   * Uses higher concurrency since these don't consume significant memory.
   * IMPORTANT: Use this for metadata ops inside transfer executors to avoid deadlock
   * with the main transfer limiter.
   */
  getMetadataLimiter(): ReturnType<typeof pLimit> {
    return this.metadataLimiter;
  }
}

/**
 * Global singleton transfer queue instance
 * Shared across all transfer operations
 */
export const transferQueue = new TransferQueue(getMaxConcurrentTransfers());

/**
 * Update concurrency when config changes
 */
export function updateTransferQueueConcurrency(newLimit: number): void {
  transferQueue.updateConcurrencyLimit(newLimit);
}
