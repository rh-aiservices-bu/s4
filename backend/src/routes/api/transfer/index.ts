import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { setStreamCorsHeaders } from '../../../config/cors';
import { pipeline } from 'stream/promises';
import { Transform, Readable } from 'stream';
import { promises as fs } from 'fs';
import path from 'path';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getS3Config } from '../../../utils/config';
import { CopyNotes, keptHeaders, newCopyNotes, readTags, writeTags } from '../../../utils/s3Copy';
import {
  assertNoParentOfLink,
  assertNotBrokenLink,
  createParentDirectories,
  entryAsWritten,
  validateDestinationPath,
  validateEntryPath,
  validatePath,
} from '../../../utils/localStorage';
import {
  transferQueue,
  TransferFileJob,
  TransferJob,
  TransferStatus,
  TransferType,
} from '../../../utils/transferQueue';
import {
  listTransferJobs,
  getTransferJob,
  toHistoryRecord,
  TransferHistoryRecord,
} from '../../../utils/transferHistoryStore';
import { uploadWithCleanup, multipartSettings } from '../../../utils/streamHelpers';
import { abortableParts } from '../../../utils/cancellableUpload';
import {
  invalidBucketNameError,
  isInvalidBucketSegment,
  isInvalidNameError,
  isInvalidObjectName,
  relativeNameError,
} from '../../../utils/objectNames';
import { authenticateUser, authorizeLocation } from '../../../plugins/auth';
import { auditLog } from '../../../utils/auditLog';
import { checkRateLimit, getRateLimitResetTime } from '../../../utils/rateLimit';
import { logMemory } from '../../../utils/memoryProfiler';
import {
  listS3DirectoryRecursive,
  listLocalDirectoryRecursive,
  FileInfo,
  DirectoryListing,
  SkippedLinkReason,
} from '../../../utils/directoryListing';
import {
  destroyOnAbort,
  recordS3Write,
  removeWritten,
  assertReplaceable,
  s3ObjectExists,
  s3ObjectState,
  writeLocalFile,
} from '../../../utils/transferWrites';
import { sanitizeError, sanitizeErrorForLogging } from '../../../utils/errorLogging';
import { formatBytes } from '../../../utils/formatting';
import { transferRequestSchema, conflictCheckRequestSchema } from '../../../schemas';
import { HttpStatus } from '../../../utils/httpStatus';
import { createLogger } from '../../../utils/logger';
import { explainLongName } from '../../../utils/longName';
import { asConfigured } from '../../../utils/locationPaths';

// Module-level logger for helper functions outside route context
const logger = createLogger(undefined, '[Transfer]');

/**
 * Represents an item (file or directory) to be transferred
 *
 * Path Format Examples:
 * - User navigates to: /bucket/datasets/
 * - User selects folder: "models/" → { path: "models", type: "directory" }
 * - User selects file: "readme.txt" → { path: "readme.txt", type: "file" }
 *
 * When "models" folder is expanded, child files become:
 * - { path: "models/config.json", type: "file" }
 * - { path: "models/weights/layer1.bin", type: "file" }
 */
interface TransferItem {
  /** Relative path from source.path (no leading slash) */
  path: string;
  /** Type of item - file or directory */
  type: 'file' | 'directory';
}

/**
 * Request body for transfer initiation
 * Updated to support both files and directories via items array
 */
interface TransferRequest {
  source: {
    type: 'local' | 's3';
    locationId: string;
    path: string;
  };
  destination: {
    type: 'local' | 's3';
    locationId: string;
    path: string;
  };
  items: TransferItem[];
  conflictResolution: 'overwrite' | 'skip' | 'rename';
}

/**
 * Request body for conflict check
 * Updated to support both files and directories via items array
 */
interface ConflictCheckRequest {
  source: {
    type: 'local' | 's3';
    locationId: string;
    path: string;
  };
  destination: {
    type: 'local' | 's3';
    locationId: string;
    path: string;
  };
  items: TransferItem[];
}

/**
 * Response from conflict check endpoint
 * Provides smart conflict resolution data and large folder warnings
 */
interface ConflictCheckResponse {
  /** Files that exist in both source and destination (user must decide) */
  conflicts: string[];
  /** Files that only exist in source (will be auto-copied without prompt) */
  nonConflicting: string[];
  /** Warning for large folders (>= 1000 files OR >= 10GB) */
  warning?: {
    type: 'large_folder';
    fileCount: number;
    totalSize: number;
    message: string;
  };
  /** Links and unreadable subfolders in the selected folders that will not be copied */
  skippedLinks?: SkippedLinks;
}

/**
 * Thresholds for large folder warnings
 * Warns users when folders exceed EITHER threshold (file count OR total size)
 */
const LARGE_FOLDER_FILE_THRESHOLD = 1000; // Number of files
const LARGE_FOLDER_SIZE_THRESHOLD = 10 * 1024 * 1024 * 1024; // 10GB in bytes

/** How many links of the selected folders are not copied, by reason, and how many subfolders */
type SkippedLinks = Partial<Record<SkippedLinkReason | 'unreadableFolders', number>>;

const skippedLinksOf = (skippedLinks: SkippedLinks) =>
  Object.keys(skippedLinks).length > 0 ? { skippedLinks } : undefined;

/** Errors that are about the request, and the status each is answered with */
const REFUSALS: Record<string, { status: number; error: string }> = {
  BadRequestError: { status: HttpStatus.BAD_REQUEST, error: 'Bad Request' },
  SecurityError: { status: HttpStatus.FORBIDDEN, error: 'Forbidden' },
  PermissionError: { status: HttpStatus.FORBIDDEN, error: 'Permission Denied' },
  NotFoundError: { status: HttpStatus.NOT_FOUND, error: 'Not Found' },
  ConflictError: { status: HttpStatus.CONFLICT, error: 'Conflict' },
};

const refusal = (name: keyof typeof REFUSALS, message: string): Error => Object.assign(new Error(message), { name });

/**
 * Parse transfer path format: "type:locationId/path"
 */
function parseTransferPath(transferPath: string): [string, string, string] {
  const colonIndex = transferPath.indexOf(':');
  if (colonIndex === -1) {
    throw new Error(`Invalid transfer path format: ${transferPath}`);
  }

  const type = transferPath.substring(0, colonIndex);
  const remainder = transferPath.substring(colonIndex + 1);
  const slashIndex = remainder.indexOf('/');

  if (slashIndex === -1) {
    throw new Error(`Invalid transfer path format: ${transferPath}`);
  }

  const locationId = remainder.substring(0, slashIndex);
  const filePath = remainder.substring(slashIndex + 1);

  return [type, locationId, filePath];
}

/**
 * Note: All S3 operations (metadata and data transfers) now share the same
 * concurrency limiter from transferQueue to prevent overwhelming S3 endpoints.
 * This ensures total concurrent S3 operations never exceed MAX_CONCURRENT_TRANSFERS.
 */

/**
 * What is at the given location. 'unknown' if it cannot be told, which counts as not existing for
 * conflict resolution, but never as free for cleanup
 */
async function checkDestination(type: string, locationId: string, filePath: string) {
  try {
    if (type === 'local') {
      // Any entry takes the name, also a link that leads nowhere
      await fs.lstat(await validateEntryPath(locationId, filePath));
      return 'exists';
    } else if (type === 's3') {
      return await transferQueue.getMetadataLimiter()(() => s3ObjectState(locationId, filePath));
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Find a non-conflicting filename by appending -1, -2, etc.
 */
async function findNonConflictingName(type: string, locationId: string, filePath: string) {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const baseName = path.basename(filePath, ext);

  let counter = 1;
  let testPath = filePath;
  let state = await checkDestination(type, locationId, testPath);

  while (state === 'exists') {
    testPath = path.join(dir, `${baseName}-${counter}${ext}`);
    counter++;
    state = await checkDestination(type, locationId, testPath);
  }

  return { path: testPath, state };
}

/**
 * Retry helper for network operations with exponential backoff
 * Retries network errors (ECONNREFUSED, ETIMEDOUT, ENOTFOUND, EAI_AGAIN)
 * @param operation - Async function to retry
 * @param operationName - Name for logging
 * @param maxRetries - Maximum number of retries (default: 3)
 * @param abortSignal - Optional abort signal to cancel the operation
 * @returns Result of the operation
 */
async function retryNetworkOperation<T>(
  operation: () => Promise<T>,
  operationName: string,
  maxRetries = 3,
  abortSignal?: AbortSignal,
): Promise<T> {
  const retryableErrorCodes = ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET'];

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Check if operation was aborted before attempting
    if (abortSignal?.aborted) {
      const abortError = new Error('Transfer cancelled by user');
      abortError.name = 'AbortError';
      throw abortError;
    }

    try {
      return await operation();
    } catch (error: any) {
      // Check if this is an abort error from the SDK
      if (error.name === 'AbortError' || abortSignal?.aborted) {
        throw error;
      }

      const isRetryable = retryableErrorCodes.includes(error.code);
      const isLastAttempt = attempt === maxRetries;

      if (!isRetryable || isLastAttempt) {
        // Not a retryable error or exhausted retries - throw
        throw error;
      }

      // Calculate backoff delay: 1s, 2s, 4s
      const delayMs = 1000 * Math.pow(2, attempt);
      logger.warn(
        {
          operationName,
          errorCode: error.code,
          attempt: attempt + 1,
          maxRetries,
          delayMs,
        },
        'Retrying failed operation',
      );

      // Wait before retrying, but check abort signal during delay
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(resolve, delayMs);

        // If aborted during delay, cancel timeout and reject
        if (abortSignal) {
          const abortHandler = () => {
            clearTimeout(timeout);
            const abortError = new Error('Transfer cancelled by user');
            abortError.name = 'AbortError';
            reject(abortError);
          };

          abortSignal.addEventListener('abort', abortHandler, { once: true });

          // Clean up listener when timeout completes normally
          setTimeout(() => abortSignal.removeEventListener('abort', abortHandler), delayMs);
        }
      });
    }
  }

  // Should never reach here, but TypeScript doesn't know that
  throw new Error('Unexpected retry loop exit');
}

/** An empty .s3keep object, which S3 needs to keep a folder that has nothing in it */
const isFolderMarker = (key: string, size: number | undefined): boolean => path.basename(key) === '.s3keep' && !size;

/**
 * Transfer S3 → Local
 *
 * Note: an empty .s3keep marker becomes its folder, not a file. One with content is a file like any other.
 */
async function transferS3ToLocal(
  bucket: string,
  key: string,
  locationId: string,
  destPath: string,
  fileJob: TransferFileJob,
  onProgress: (loaded: number) => void,
  abortSignal: AbortSignal,
): Promise<void> {
  // Memory profiling: Start of S3→Local transfer
  const fileName = path.basename(key);
  logMemory(`[S3→Local] Start: ${fileName}`);

  const { s3Client } = getS3Config();

  // Create parent directory structure BEFORE validatePath
  await createParentDirectories(locationId, destPath);

  // NOW validate the full path (parent exists, so validation succeeds)
  const absolutePath = await validateDestinationPath(locationId, destPath);
  await assertReplaceable(absolutePath);

  let response;
  try {
    // Wrap GetObject in retry logic for network errors
    response = await retryNetworkOperation(
      async () => {
        const command = new GetObjectCommand({ Bucket: bucket, Key: key });
        return await s3Client.send(command, { abortSignal });
      },
      `GetObject: ${key}`,
      3, // Retry up to 3 times
      abortSignal, // Pass abort signal to retry logic
    );
  } catch (error: any) {
    // Throw a sanitized error without AWS SDK internals (socket/agent references with certificates)
    throw sanitizeError(error);
  }

  if (!response.Body) {
    throw new Error('S3 response body is empty');
  }

  // Get file size from response
  fileJob.size = response.ContentLength || 0;

  // The folder that the marker stands for was made above
  if (isFolderMarker(key, fileJob.size)) {
    (response.Body as Readable).destroy?.();
    onProgress(0);
    return;
  }

  // Memory profiling: Metadata received
  const sizeInMB = (fileJob.size / (1024 * 1024)).toFixed(2);
  logMemory(`[S3→Local] Metadata received: ${fileName} (${sizeInMB} MB)`);

  // Progress throttling: only report every 1MB to reduce event frequency
  const PROGRESS_THRESHOLD = 1024 * 1024; // 1MB
  let loaded = 0;
  let lastReported = 0;
  const progressTransform = new Transform({
    transform(chunk, encoding, callback) {
      loaded += chunk.length;
      // Only report progress every 1MB
      if (loaded - lastReported >= PROGRESS_THRESHOLD) {
        onProgress(loaded);
        lastReported = loaded;
      }
      callback(null, chunk);
    },
    flush(callback) {
      // Ensure final progress is always reported (100%)
      if (loaded > lastReported) {
        onProgress(loaded);
      }
      callback();
    },
  });

  // Memory profiling: Before pipeline
  logMemory(`[S3→Local] Before pipeline: ${fileName}`);

  const { createWriteStream } = await import('fs');
  const destination = `local:${locationId}/${destPath}`;
  await writeLocalFile(fileJob, destination, absolutePath, abortSignal, async (tempPath) => {
    const release = destroyOnAbort(abortSignal, response.Body, progressTransform);
    try {
      await pipeline(response.Body as Readable, progressTransform, createWriteStream(tempPath));
    } finally {
      release();
    }
    // The body is not left open when the file cannot be written at all
  }).finally(() => (response.Body as Readable).destroy?.());

  // Memory profiling: Transfer complete
  logMemory(`[S3→Local] Complete: ${fileName}`);
}

/**
 * Transfer Local → S3
 */
async function transferLocalToS3(
  locationId: string,
  sourcePath: string,
  bucket: string,
  key: string,
  fileJob: TransferFileJob,
  onProgress: (loaded: number) => void,
  abortSignal: AbortSignal,
  knownReplaced?: boolean,
): Promise<void> {
  const { s3Client } = getS3Config();

  // NOTE: S3 doesn't need directory creation - object keys preserve structure
  // The key itself can contain '/' characters which act as virtual directories

  // A marker for an empty folder. A .s3keep file of the source is uploaded like any other
  if (fileJob.isMarker) {
    // Create empty .s3keep marker in S3
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: '',
      ContentLength: 0,
    });

    const replaced = knownReplaced ?? (await s3ObjectExists(bucket, key));
    abortSignal.throwIfAborted();
    const { ETag } = await s3Client.send(command);
    await recordS3Write(fileJob, bucket, key, replaced, ETag);
    fileJob.size = 0;
    onProgress(0);
    return;
  }

  // Memory profiling: Start of Local→S3 transfer
  const fileName = path.basename(sourcePath);
  logMemory(`[Local→S3] Start: ${fileName}`);

  // Otherwise, proceed with normal file upload
  const absolutePath = await validatePath(locationId, sourcePath);

  // Get file size
  const stats = await fs.stat(absolutePath);
  fileJob.size = stats.size;
  const sizeInMB = (fileJob.size / (1024 * 1024)).toFixed(2);

  // Memory profiling: File size obtained
  logMemory(`[Local→S3] File size: ${fileName} (${sizeInMB} MB)`);

  const replaced = knownReplaced ?? (await s3ObjectExists(bucket, key));

  const { createReadStream } = await import('fs');
  abortSignal.throwIfAborted();
  const fileStream = createReadStream(absolutePath);

  const upload = new Upload({
    client: abortableParts(s3Client, abortSignal),
    params: { Bucket: bucket, Key: key, Body: fileStream },
  });

  // Throttled progress tracking to prevent memory leaks
  const PROGRESS_THRESHOLD = 1024 * 1024; // 1MB
  let lastReported = 0;

  const throttledProgress = (loaded: number) => {
    // Only update progress every 1MB
    if (loaded - lastReported >= PROGRESS_THRESHOLD) {
      onProgress(loaded);
      lastReported = loaded;
    }
  };

  // Memory profiling: Before upload
  logMemory(`[Local→S3] Before upload: ${fileName}`);

  // Use uploadWithCleanup to ensure event listeners are removed. A cancel destroys the source
  // rather than the upload, so that the upload only fails if nothing was stored
  const release = destroyOnAbort(abortSignal, fileStream);
  let etag: string | undefined;
  try {
    etag = await uploadWithCleanup(upload, throttledProgress);
  } finally {
    release();
  }
  await recordS3Write(fileJob, bucket, key, replaced, etag);

  // Ensure 100% progress is reported at completion
  if (fileJob.size > lastReported) {
    onProgress(fileJob.size);
  }

  // Memory profiling: Upload complete
  logMemory(`[Local→S3] Complete: ${fileName}`);
}

/**
 * Transfer Local → Local
 */
async function transferLocalToLocal(
  sourceLoc: string,
  sourcePath: string,
  destLoc: string,
  destPath: string,
  fileJob: TransferFileJob,
  onProgress: (loaded: number) => void,
  abortSignal: AbortSignal,
): Promise<void> {
  // Memory profiling: Start of Local→Local transfer
  const fileName = path.basename(sourcePath);
  logMemory(`[Local→Local] Start: ${fileName}`);

  const sourceAbsolute = await validatePath(sourceLoc, sourcePath);

  // Create parent directory structure BEFORE validatePath
  await createParentDirectories(destLoc, destPath);

  // NOW validate the full path (parent exists, so validation succeeds)
  const destAbsolute = await validateDestinationPath(destLoc, destPath);

  // Get file size
  const stats = await fs.stat(sourceAbsolute);
  fileJob.size = stats.size;

  // A file that is its own source stays as it is: rewriting it would turn a link into a copy
  // Inode numbers can be too large to be told apart as JavaScript numbers
  const [from, to] = await Promise.all(
    [entryAsWritten(sourceLoc, sourcePath), destAbsolute].map((entry) =>
      fs.lstat(entry, { bigint: true }).catch((): undefined => undefined),
    ),
  );
  if (from && to && from.ino === to.ino && from.dev === to.dev) {
    onProgress(fileJob.size);
    return;
  }

  // Memory profiling: File size obtained
  const sizeInMB = (fileJob.size / (1024 * 1024)).toFixed(2);
  logMemory(`[Local→Local] File size: ${fileName} (${sizeInMB} MB)`);

  // Progress throttling: only report every 1MB to reduce event frequency
  const PROGRESS_THRESHOLD = 1024 * 1024; // 1MB
  let loaded = 0;
  let lastReported = 0;
  const progressTransform = new Transform({
    transform(chunk, encoding, callback) {
      loaded += chunk.length;
      // Only report progress every 1MB
      if (loaded - lastReported >= PROGRESS_THRESHOLD) {
        onProgress(loaded);
        lastReported = loaded;
      }
      callback(null, chunk);
    },
    flush(callback) {
      // Ensure final progress is always reported (100%)
      if (loaded > lastReported) {
        onProgress(loaded);
      }
      callback();
    },
  });

  // Memory profiling: Before pipeline
  logMemory(`[Local→Local] Before pipeline: ${fileName}`);

  const { createReadStream, createWriteStream } = await import('fs');
  await writeLocalFile(fileJob, `local:${destLoc}/${destPath}`, destAbsolute, abortSignal, async (tempPath) => {
    // A stream destroyed while its file is being opened creates the file after it was removed
    abortSignal.throwIfAborted();
    const readStream = createReadStream(sourceAbsolute);
    const writeStream = createWriteStream(tempPath);
    const release = destroyOnAbort(abortSignal, readStream, progressTransform, writeStream);
    try {
      await pipeline(readStream, progressTransform, writeStream);
    } finally {
      release();
    }
  });

  // Memory profiling: Transfer complete
  logMemory(`[Local→Local] Complete: ${fileName}`);
}

/**
 * Transfer S3 → S3
 *
 * Note: .s3keep marker files are transferred normally to preserve empty directories.
 * S3 doesn't have real directories, so .s3keep files maintain the structure.
 */
async function transferS3ToS3(
  sourceBucket: string,
  sourceKey: string,
  destBucket: string,
  destKey: string,
  fileJob: TransferFileJob,
  onProgress: (loaded: number) => void,
  abortSignal: AbortSignal,
  notes: CopyNotes,
  knownReplaced?: boolean,
): Promise<void> {
  // Memory profiling: Start of S3→S3 transfer
  const fileName = path.basename(sourceKey);
  logMemory(`[S3→S3] Start: ${fileName}`);

  const { s3Client } = getS3Config();

  // NOTE: S3 doesn't need directory creation - object keys preserve structure
  // .s3keep files are copied as regular objects to preserve empty directories

  // Get source object size (limit concurrent HEAD requests)
  const headCommand = new HeadObjectCommand({
    Bucket: sourceBucket,
    Key: sourceKey,
  });
  const headResponse = await transferQueue.getMetadataLimiter()(() => s3Client.send(headCommand));
  fileJob.size = headResponse.ContentLength || 0;

  // Memory profiling: File size obtained
  const sizeInMB = (fileJob.size / (1024 * 1024)).toFixed(2);
  logMemory(`[S3→S3] File size: ${fileName} (${sizeInMB} MB)`);

  const replaced = knownReplaced ?? (await s3ObjectExists(destBucket, destKey));

  // Stream from source bucket via GetObject (with retry + abort support)
  let response;
  try {
    response = await retryNetworkOperation(
      async () => {
        const command = new GetObjectCommand({ Bucket: sourceBucket, Key: sourceKey });
        return await s3Client.send(command, { abortSignal });
      },
      `GetObject: ${sourceKey}`,
      3,
      abortSignal,
    );
  } catch (error: any) {
    throw sanitizeError(error);
  }

  if (!response.Body) {
    throw new Error('S3 response body is empty');
  }

  // Memory profiling: Before upload
  logMemory(`[S3→S3] Before upload: ${fileName}`);

  // Before anything is written: the source may change, and may be the destination itself
  const tags = await readTags(sourceBucket, sourceKey, response, notes, abortSignal).catch((error) => {
    (response.Body as Readable).destroy?.();
    throw error;
  });
  if (abortSignal.aborted) {
    (response.Body as Readable).destroy?.();
    abortSignal.throwIfAborted();
  }

  // Upload to destination bucket using stream-through pattern
  const upload = new Upload({
    client: abortableParts(s3Client, abortSignal),
    params: {
      Bucket: destBucket,
      Key: destKey,
      Body: response.Body as Readable,
      ...keptHeaders(response, notes, sourceKey),
    },
    ...multipartSettings(fileJob.size),
  });

  // Throttled progress tracking to prevent memory leaks
  const PROGRESS_THRESHOLD = 1024 * 1024; // 1MB
  let lastReported = 0;

  const throttledProgress = (loaded: number) => {
    if (loaded - lastReported >= PROGRESS_THRESHOLD) {
      onProgress(loaded);
      lastReported = loaded;
    }
  };

  const release = destroyOnAbort(abortSignal, response.Body);
  let etag: string | undefined;
  try {
    etag = await uploadWithCleanup(upload, throttledProgress);
  } finally {
    release();
    // Not read to its end when the upload failed
    (response.Body as Readable).destroy?.();
  }
  await recordS3Write(fileJob, destBucket, destKey, replaced, etag);
  await writeTags(destBucket, destKey, tags, notes, abortSignal);

  // Ensure 100% progress is reported at completion
  if (fileJob.size > lastReported) {
    onProgress(fileJob.size);
  }

  // Memory profiling: Transfer complete
  logMemory(`[S3→S3] Complete: ${fileName}`);
}

/**
 * Execute transfer based on source and destination types
 */
async function executeTransfer(
  fileJob: TransferFileJob,
  source: TransferRequest['source'],
  destination: TransferRequest['destination'],
  conflictResolution: string,
  onProgress: (loaded: number) => void,
  abortSignal: AbortSignal,
  notes: CopyNotes,
): Promise<void> {
  // Parse source and destination paths
  const [sourceType, sourceLoc, sourcePath] = parseTransferPath(fileJob.sourcePath);
  const [destType, destLoc, destPath] = parseTransferPath(fileJob.destinationPath);

  // Handle conflict resolution
  let finalDestPath = destPath;
  // Whether something has the final name, if conflict resolution has looked it up already
  let replaced: boolean | undefined;
  // A marker never replaces anything, and needs no second name: what has its name keeps the folder
  if (conflictResolution === 'skip' || fileJob.isMarker || isFolderMarker(sourcePath, fileJob.size)) {
    const state = await checkDestination(destType, destLoc, destPath);
    if (state === 'exists') {
      // Skip this file - mark as completed
      fileJob.skipped = true;
      fileJob.size = 0;
      return;
    }
    replaced = state !== 'free';
  } else if (conflictResolution === 'rename') {
    const found = await findNonConflictingName(destType, destLoc, destPath);
    finalDestPath = found.path;
    replaced = found.state !== 'free';
  }

  // An empty folder: there is no file at the source to read
  if (fileJob.isMarker && destType === 'local') {
    await createParentDirectories(destLoc, finalDestPath);
    fileJob.size = 0;
    onProgress(0);
    return;
  }

  // Execute transfer based on source/destination types
  if (sourceType === 's3' && destType === 'local') {
    await transferS3ToLocal(sourceLoc, sourcePath, destLoc, finalDestPath, fileJob, onProgress, abortSignal);
  } else if (destType === 's3' && (sourceType === 'local' || fileJob.isMarker)) {
    await transferLocalToS3(sourceLoc, sourcePath, destLoc, finalDestPath, fileJob, onProgress, abortSignal, replaced);
  } else if (sourceType === 'local' && destType === 'local') {
    await transferLocalToLocal(sourceLoc, sourcePath, destLoc, finalDestPath, fileJob, onProgress, abortSignal);
  } else if (sourceType === 's3' && destType === 's3') {
    await transferS3ToS3(
      sourceLoc,
      sourcePath,
      destLoc,
      finalDestPath,
      fileJob,
      onProgress,
      abortSignal,
      notes,
      replaced,
    );
  } else {
    throw new Error(`Unsupported transfer combination: ${sourceType} → ${destType}`);
  }
}

/**
 * Expands transfer items (files and directories) into a flat list of files with sizes
 * Calculates file sizes upfront for accurate progress tracking
 *
 * @param items - Array of items to transfer (files and/or directories)
 * @param source - Source location configuration
 * @param destination - Destination location configuration (for .s3keep marker detection)
 * @param logger - Fastify logger for warnings
 * @param skippedLinks - Counts the links in folders that are not copied, by reason
 * @returns Array of FileInfo objects with paths and sizes
 */
async function expandItemsToFiles(
  items: TransferItem[],
  source: TransferRequest['source'],
  destination: TransferRequest['destination'],
  logger: any,
  skippedLinks: SkippedLinks = {},
): Promise<FileInfo[]> {
  const allFiles: FileInfo[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];

    // Checked before the parts are joined, which would lose a ".." that follows a link
    for (const side of [source, destination]) {
      const written = [side.path, item.path].filter(Boolean).join('/');
      if (side.type === 'local' && written.split('/').includes('..')) {
        await assertNoParentOfLink(side.locationId, written);
      }
    }

    if (item.type === 'file') {
      // Individual file - get size upfront for accurate progress tracking
      let size = 0;

      if (source.type === 's3') {
        const { s3Client } = getS3Config();

        // S3 always uses forward slashes (POSIX paths) regardless of OS
        const key = source.path ? path.posix.join(source.path, item.path) : item.path;

        try {
          // Limit concurrent HEAD requests to prevent overwhelming S3 endpoint
          const response = await transferQueue.getMetadataLimiter()(async () => {
            return await s3Client.send(
              new HeadObjectCommand({
                Bucket: source.locationId,
                Key: key,
              }),
            );
          });

          size = response.ContentLength || 0;
        } catch (error: any) {
          if (isInvalidNameError(error)) {
            throw error;
          }
          if (error instanceof S3ServiceException) {
            const statusCode = error.$metadata?.httpStatusCode || 500;
            if (error.name === 'NotFound' || error.name === 'NoSuchKey' || statusCode === 404) {
              throw new Error(`File not found in S3: ${key}`);
            }
            if (error.name === 'AccessDenied' || error.name === 'Forbidden' || statusCode === 403) {
              throw new Error(`Access denied to S3 file: ${key} in bucket ${source.locationId}`);
            }
            if (error.name === 'NoSuchBucket') {
              throw new Error(`S3 bucket not found: ${source.locationId}`);
            }
            throw new Error(`S3 error accessing file ${key}: ${error.message} (HTTP ${statusCode})`);
          }
          throw new Error(`Failed to get file size for ${key}: ${error.message}`);
        }
      } else {
        // Local storage
        const fullPath = await validatePath(source.locationId, path.join(source.path, item.path));
        await assertNotBrokenLink(fullPath, item.path);

        try {
          const stats = await fs.stat(fullPath);

          if (!stats.isFile()) {
            throw refusal('BadRequestError', `Path is not a file: ${item.path}`);
          }
          size = stats.size;
        } catch (error: any) {
          if (error.code === 'ENOENT') {
            throw refusal('NotFoundError', `File not found in local storage: ${item.path}`);
          }
          if (error.code === 'EACCES' || error.code === 'EPERM') {
            throw refusal('PermissionError', `Permission denied accessing file: ${item.path}`);
          }
          if (error.code === 'EISDIR') {
            throw refusal('BadRequestError', `Path is a directory, not a file: ${item.path}`);
          }
          if (error.name in REFUSALS) {
            throw error;
          }
          if (error.code === 'ENOTDIR') {
            throw refusal('NotFoundError', `File not found in local storage: ${item.path}`);
          }
          throw new Error(`Filesystem error accessing ${item.path}: ${error.message}`);
        }
      }

      allFiles.push({ path: item.path, size });
    } else if (item.type === 'directory') {
      // Directory - expand to file list with sizes
      let dirListing: DirectoryListing;

      if (source.type === 's3') {
        const { s3Client } = getS3Config();
        // S3 always uses forward slashes (POSIX paths) regardless of OS
        const prefix = source.path ? path.posix.join(source.path, item.path) : item.path;

        try {
          dirListing = await listS3DirectoryRecursive(
            s3Client,
            source.locationId,
            prefix,
            transferQueue.getMetadataLimiter(),
          );
        } catch (error: any) {
          if (isInvalidNameError(error)) {
            throw error;
          }
          if (error instanceof S3ServiceException) {
            const statusCode = error.$metadata?.httpStatusCode || 500;
            if (error.name === 'NoSuchBucket') {
              throw new Error(`S3 bucket not found: ${source.locationId}`);
            }
            if (error.name === 'AccessDenied' || error.name === 'Forbidden' || statusCode === 403) {
              throw new Error(`Access denied to S3 directory: ${prefix} in bucket ${source.locationId}`);
            }
            throw new Error(`S3 error listing directory ${prefix}: ${error.message} (HTTP ${statusCode})`);
          }
          throw new Error(`Failed to list S3 directory ${prefix}: ${error.message}`);
        }

        // Make paths relative to source.path
        // S3 keys come back as full paths, need to strip source.path prefix
        // Remove any trailing slashes before adding one to avoid double slashes
        const normalizedSourcePath = source.path?.replace(/\/+$/, '') || '';
        const sourcePrefix = normalizedSourcePath ? `${normalizedSourcePath}/` : '';
        dirListing.emptyDirectories = dirListing.emptyDirectories.map((folder) =>
          folder.substring(sourcePrefix.length),
        );
        dirListing.files = dirListing.files.map((f) => {
          if (sourcePrefix && !f.path.startsWith(sourcePrefix)) {
            throw new Error(`Unexpected S3 path format: "${f.path}" doesn't start with prefix "${sourcePrefix}"`);
          }
          return {
            ...f,
            path: sourcePrefix ? f.path.substring(sourcePrefix.length) : f.path,
          };
        });
      } else {
        // Local storage - use OS-specific separators (handled by path.join)
        const relativePath = path.join(source.path, item.path);

        // Listing follows a link given as the folder, so check where it leads first
        await assertNotBrokenLink(await validatePath(source.locationId, relativePath), item.path);

        try {
          const basePath = await validatePath(source.locationId, '');
          dirListing = await listLocalDirectoryRecursive(basePath, relativePath, { followFileLinks: true });
        } catch (error: any) {
          // The listing puts what went wrong into its message
          if (error.message?.startsWith('Directory not found')) {
            throw refusal('NotFoundError', `Directory not found in local storage: ${item.path}`);
          }
          if (error.message?.startsWith('Permission denied')) {
            throw refusal('PermissionError', `Permission denied accessing directory: ${item.path}`);
          }
          if (error.message?.includes('ENOTDIR')) {
            throw refusal('BadRequestError', `Path is not a directory: ${item.path}`);
          }
          throw new Error(`Filesystem error listing directory ${item.path}: ${error.message}`);
        }

        // Make paths relative to source.path
        // Remove any trailing slashes before adding one to avoid double slashes
        const normalizedSourcePath = source.path?.replace(/\/+$/, '') || '';
        const sourcePrefix = normalizedSourcePath ? `${normalizedSourcePath}/` : '';
        dirListing.files = dirListing.files.map((f) => {
          if (sourcePrefix && !f.path.startsWith(sourcePrefix)) {
            throw new Error(`Unexpected local path format: "${f.path}" doesn't start with prefix "${sourcePrefix}"`);
          }
          return {
            ...f,
            path: sourcePrefix ? f.path.substring(sourcePrefix.length) : f.path,
          };
        });

        // Relative to source.path, like the files
        // In local storage a folder whose links are all left out is not made: with nothing else to copy, the
        // answer says why
        if (destination.type === 'local') {
          const linkOnly = new Set(dirListing.linkOnlyDirectories);
          dirListing.emptyDirectories = dirListing.emptyDirectories.filter((dir) => !linkOnly.has(dir));
        }
        dirListing.emptyDirectories = dirListing.emptyDirectories.map((emptyDir) => {
          if (sourcePrefix && !emptyDir.startsWith(sourcePrefix)) {
            throw new Error(
              `Unexpected empty dir path format: "${emptyDir}" doesn't start with prefix "${sourcePrefix}"`,
            );
          }
          return emptyDir.substring(sourcePrefix.length);
        });

        for (const [reason, count] of Object.entries(dirListing.skippedLinks ?? {})) {
          if (count > 0) {
            skippedLinks[reason as SkippedLinkReason] = (skippedLinks[reason as SkippedLinkReason] ?? 0) + count;
          }
        }

        if (dirListing.unreadableFolders) {
          skippedLinks.unreadableFolders = (skippedLinks.unreadableFolders ?? 0) + dirListing.unreadableFolders;
        }

        // Log warning about skipped symlinks if any
        if (dirListing.skippedSymlinks.length > 0) {
          logger.warn(
            `Skipped ${dirListing.skippedSymlinks.length} symbolic links in ${
              item.path
            }: ${dirListing.skippedSymlinks.slice(0, 5).join(', ')}${
              dirListing.skippedSymlinks.length > 5 ? '...' : ''
            }`,
          );
        }
      }

      // Add all files from directory
      allFiles.push(...dirListing.files);
      // A marker stands for each empty folder: a .s3keep object in a bucket, the folder itself in local storage
      for (const emptyDir of dirListing.emptyDirectories) {
        allFiles.push({ path: path.posix.join(emptyDir, '.s3keep'), size: 0, isMarker: true });
      }
    }
  }

  return allFiles;
}

/**
 * Which of the source files already have something at their place in a local destination. Each folder
 * is read the way the transfer would reach it, so also through a link to a folder
 */
async function findLocalConflicts(
  destination: ConflictCheckRequest['destination'],
  sourcePaths: string[],
): Promise<string[]> {
  const folders = new Map<string, Promise<Set<string>>>();
  const namesIn = async (folder: string): Promise<Set<string>> => {
    try {
      const entries = await fs.readdir(await validatePath(destination.locationId, folder), { withFileTypes: true });
      return new Set(entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name));
    } catch (error: any) {
      // Not there yet, or a place that the transfer will refuse: nothing to overwrite
      if (
        ['SecurityError', 'NotFoundError'].includes(error.name) ||
        ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)
      ) {
        return new Set();
      }
      throw error;
    }
  };

  // Refuses a destination outside the location
  await validatePath(destination.locationId, destination.path);

  const found: string[] = [];
  for (const sourcePath of sourcePaths) {
    const target = path.join(destination.path, sourcePath);
    const folder = path.dirname(target);
    if (!folders.has(folder)) {
      folders.set(folder, namesIn(folder));
    }
    if ((await folders.get(folder))!.has(path.basename(target))) {
      found.push(sourcePath);
    }
  }
  return found;
}

/**
 * Lists the files at the destination path that conflict detection compares with
 *
 * @param destination - Destination location configuration
 * @param sourcePaths - Files that are about to be transferred, relative to the source path
 * @returns Array of file paths (relative to destination.path)
 */
async function listDestinationFiles(
  destination: ConflictCheckRequest['destination'],
  sourcePaths: string[],
): Promise<string[]> {
  const { s3Client } = getS3Config();

  const files: string[] = [];

  if (destination.type === 's3') {
    // List all objects at destination path
    let continuationToken: string | undefined;
    // Normalize prefix - ensure it ends with '/' if non-empty, but avoid double slashes
    const prefix = destination.path ? (destination.path.endsWith('/') ? destination.path : `${destination.path}/`) : '';

    do {
      const response = await transferQueue.getMetadataLimiter()(async () => {
        return await s3Client.send(
          new ListObjectsV2Command({
            Bucket: destination.locationId,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
      });

      for (const obj of response.Contents || []) {
        // Remove prefix to get relative path
        const relativePath = obj.Key!.substring(prefix.length);
        if (relativePath) {
          files.push(relativePath);
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);
  } else {
    // Local or PVC storage
    return findLocalConflicts(destination, sourcePaths);
  }

  return files;
}

/**
 * Transfer routes plugin
 */
export default async (fastify: FastifyInstance): Promise<void> => {
  // 🔐 SECURITY: Rate limiting for expensive operations
  const RATE_LIMIT_TRANSFER = 10; // requests per minute
  const RATE_LIMIT_WINDOW_MS = 60000; // 1 minute

  /**
   * Authentication hook - authenticates all requests to /api/transfer/*
   */
  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    await authenticateUser(request, reply);
  });

  /**
   * Authorization hook - checks locationId access for transfer routes
   * Validates both source and destination locationIds
   */
  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return;
    }

    const body = request.body as Partial<TransferRequest & ConflictCheckRequest>;

    // For transfer POST requests, check both source and destination
    const isTransferRoute =
      request.method === 'POST' && request.routeOptions.url === '/' && body.source && body.destination;

    if (isTransferRoute) {
      try {
        // Check source location access
        if (body.source.type === 'local') {
          authorizeLocation(request.user, body.source.locationId);
        }
        // Check destination location access
        if (body.destination.type === 'local') {
          authorizeLocation(request.user, body.destination.locationId);
        }
      } catch (error: any) {
        const resource = `transfer:${body.source.type}:${body.source.locationId} -> ${body.destination.type}:${body.destination.locationId}`;
        auditLog(request.user, 'transfer', resource, 'denied', error.message);
        return reply.code(HttpStatus.FORBIDDEN).send({
          error: 'Forbidden',
          message: error.message,
        });
      }
    }

    // For conflict check requests, check destination
    const isConflictCheckRoute =
      request.method === 'POST' && request.routeOptions.url === '/check-conflicts' && body.destination;

    if (isConflictCheckRoute) {
      try {
        if (body.destination.type === 'local') {
          authorizeLocation(request.user, body.destination.locationId);
        }
      } catch (error: any) {
        const resource = `conflict-check:${body.destination.type}:${body.destination.locationId}`;
        auditLog(request.user, 'conflict-check', resource, 'denied', error.message);
        return reply.code(HttpStatus.FORBIDDEN).send({
          error: 'Forbidden',
          message: error.message,
        });
      }
    }
  });

  /**
   * Audit logging hook - logs all requests after completion
   */
  fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.user) {
      const body = request.body as Partial<TransferRequest & ConflictCheckRequest>;
      let resource = 'transfer:unknown';

      if (body?.source && body?.destination) {
        resource = `transfer:${body.source.type}:${body.source.locationId} -> ${body.destination.type}:${body.destination.locationId}`;
      } else if (body?.destination) {
        resource = `conflict-check:${body.destination.type}:${body.destination.locationId}`;
      }

      const status = reply.statusCode >= 200 && reply.statusCode < 300 ? 'success' : 'failure';
      const action = request.method.toLowerCase();
      auditLog(request.user, action, resource, status);
    }
  });

  /**
   * POST /
   * Initiate cross-storage transfer
   */
  fastify.post<{ Body: TransferRequest }>('/', { schema: transferRequestSchema }, async (request, reply) => {
    // 🔐 SECURITY: Rate limiting for transfer requests (expensive operation)
    const clientIp = request.ip || 'unknown';
    const rateLimitKey = `transfer:${clientIp}`;

    if (checkRateLimit(rateLimitKey, RATE_LIMIT_TRANSFER, RATE_LIMIT_WINDOW_MS)) {
      const retryAfter = getRateLimitResetTime(rateLimitKey);
      return reply.code(HttpStatus.TOO_MANY_REQUESTS).send({
        error: 'RateLimitExceeded',
        message: `Too many transfer requests. Maximum ${RATE_LIMIT_TRANSFER} per minute.`,
        retryAfter,
      });
    }

    const { source, destination, items, conflictResolution } = request.body;

    try {
      // Validate request
      if (!source || !destination || !items || !conflictResolution) {
        return reply.code(HttpStatus.BAD_REQUEST).send({ error: 'Missing required fields' });
      }

      if (items.length === 0) {
        return reply.code(HttpStatus.BAD_REQUEST).send({
          error: 'Bad Request',
          message: 'At least one item (file or directory) must be specified',
        });
      }

      // Expand items (files and directories) to flat file list with sizes
      const skippedLinks: SkippedLinks = {};
      const allFilesWithSizes = await expandItemsToFiles(items, source, destination, fastify.log, skippedLinks);

      // 🔐 SECURITY: Validate that no paths attempt directory traversal
      for (const fileInfo of allFilesWithSizes) {
        // Normalize path and check for traversal attempts
        const normalizedPath = path.normalize(fileInfo.path);
        if (normalizedPath.startsWith('..') || path.isAbsolute(normalizedPath)) {
          return reply.code(HttpStatus.BAD_REQUEST).send({
            error: 'Bad Request',
            message: `Invalid file path detected (path traversal attempt): ${fileInfo.path}`,
          });
        }
      }

      // Check if expansion resulted in no files
      if (allFilesWithSizes.length === 0) {
        return reply.code(HttpStatus.BAD_REQUEST).send({
          error: 'Bad Request',
          message: 'Selected items contain no files to transfer',
          ...skippedLinksOf(skippedLinks),
        });
      }

      // Create transfer jobs with actual file sizes
      const transferJobs = allFilesWithSizes.map((fileInfo) => ({
        sourcePath: `${source.type}:${source.locationId}/${path.join(source.path, fileInfo.path)}`,
        destinationPath: `${destination.type}:${destination.locationId}/${path.join(destination.path, fileInfo.path)}`,
        size: fileInfo.size, // Now populated with actual file size
        isMarker: fileInfo.isMarker, // Propagate marker flag for .s3keep files
      }));

      if (destination.type === 's3' && isInvalidBucketSegment(destination.locationId)) {
        throw invalidBucketNameError();
      }

      // Checked on the final paths: joining can reduce "a/.." to "."
      const isInvalid = (type: string, transferPath: string) =>
        type === 's3' && isInvalidObjectName(parseTransferPath(transferPath)[2]);
      if (
        transferJobs.some(
          (job) => isInvalid(source.type, job.sourcePath) || isInvalid(destination.type, job.destinationPath),
        )
      ) {
        throw relativeNameError();
      }

      // Queue job
      const notes = newCopyNotes();
      const jobId = transferQueue.queueJob(
        'cross-storage',
        transferJobs,
        async (fileJob, onProgress, abortSignal) => {
          await executeTransfer(fileJob, source, destination, conflictResolution, onProgress, abortSignal, notes).catch(
            explainLongName(fileJob.destinationPath),
          );
        },
        {
          userId: request.user?.id,
          // For the transfer history. A single item is named, several by the folder that they are in
          sourceType: source.type,
          source: source.locationId,
          sourcePath: [source.path, items.length === 1 ? items[0].path : '']
            .map((part) => part.replace(/\/+$/, ''))
            .filter(Boolean)
            .join('/'),
          destinationType: destination.type,
          destination: destination.locationId,
          path: destination.path,
        },
      );

      return reply.code(HttpStatus.OK).send({
        jobId,
        sseUrl: `/transfer/progress/${jobId}`,
        fileCount: transferJobs.length,
        totalSize: allFilesWithSizes.reduce((sum, f) => sum + f.size, 0),
        ...skippedLinksOf(skippedLinks),
      });
    } catch (error: any) {
      fastify.log.error(sanitizeErrorForLogging(error));
      if (isInvalidNameError(error)) {
        return reply.code(HttpStatus.BAD_REQUEST).send({ error: error.name, message: error.message });
      }
      const message = asConfigured(error.message || 'Transfer failed');
      return reply.code(REFUSALS[error.name]?.status ?? HttpStatus.INTERNAL_SERVER_ERROR).send({ error: message });
    }
  });

  /**
   * GET /progress/:jobId
   * SSE endpoint for real-time progress updates
   *
   * AUTHENTICATION:
   * - One-time ticket via query parameter (?ticket=...)
   *   Request ticket via POST /api/auth/sse-ticket with { resource: jobId, resourceType: 'transfer' }
   *
   * SECURITY:
   * - Tickets are single-use and expire after 60 seconds
   * - Tickets are scoped to specific jobId (cannot be reused for different jobs)
   * - EventSource cannot set custom headers, so authentication is via query parameter
   */
  fastify.get<{ Params: { jobId: string } }>('/progress/:jobId', (request, reply) => {
    const { jobId } = request.params;

    setStreamCorsHeaders(reply);

    // Set SSE headers
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');

    const sendEvent = (data: any) => {
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Get initial job state
    const job = transferQueue.getJob(jobId);
    if (!job) {
      sendEvent({ error: 'Job not found' });
      reply.raw.end();
      return;
    }

    // Send initial state
    sendEvent({
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      files: job.files.map((f) => ({
        file: f.destinationPath,
        loaded: f.loaded,
        total: f.size,
        status: f.status,
        error: f.error,
        skipped: f.skipped,
      })),
    });

    // Close stream immediately if job is already in terminal state
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      reply.raw.end();
      return;
    }

    // Send keepalive comments every 15 seconds to prevent proxy timeouts
    const keepaliveInterval = setInterval(() => {
      if (!reply.raw.destroyed) {
        reply.raw.write(': keepalive\n\n');
      } else {
        clearInterval(keepaliveInterval);
      }
    }, 15000);

    // Listen for job updates
    const updateListener = (updatedJob: TransferJob) => {
      if (updatedJob.id === jobId) {
        sendEvent({
          jobId: updatedJob.id,
          status: updatedJob.status,
          progress: updatedJob.progress,
          files: updatedJob.files.map((f) => ({
            file: f.destinationPath,
            loaded: f.loaded,
            total: f.size,
            status: f.status,
            error: f.error,
            skipped: f.skipped,
          })),
        });

        // Close stream when job complete
        if (updatedJob.status === 'completed' || updatedJob.status === 'failed' || updatedJob.status === 'cancelled') {
          clearInterval(keepaliveInterval);
          transferQueue.off('job-updated', updateListener);
          reply.raw.end();
        }
      }
    };

    transferQueue.on('job-updated', updateListener);

    // Clean up on connection close
    request.raw.on('close', () => {
      clearInterval(keepaliveInterval);
      transferQueue.off('job-updated', updateListener);
    });
  });

  // Allowed values for the transfer history filters (keys double as the message list)
  const VALID_TYPES: Record<TransferType, boolean> = {
    's3-upload': true,
    's3-download': true,
    'local-upload': true,
    'cross-storage': true,
    huggingface: true,
  };
  const VALID_STATUSES: Record<TransferStatus, boolean> = {
    queued: true,
    active: true,
    completed: true,
    failed: true,
    cancelled: true,
  };

  /**
   * GET /jobs
   * List persisted transfer history merged with live queue jobs
   *
   * Declared before GET /:jobId so the literal segment can never be shadowed.
   */
  fastify.get<{ Querystring: { limit?: string; offset?: string; type?: string; status?: string } }>(
    '/jobs',
    async (request, reply) => {
      try {
        const { limit: limitRaw, offset: offsetRaw, type, status } = request.query;

        let limit = 20;
        if (limitRaw !== undefined) {
          // A plain digit string only: Number.parseInt would accept '20abc'
          const parsed = /^\d+$/.test(limitRaw) ? Number.parseInt(limitRaw, 10) : NaN;
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
            return reply.code(HttpStatus.BAD_REQUEST).send({
              error: 'Bad Request',
              message: 'limit must be an integer between 1 and 100',
            });
          }
          limit = parsed;
        }

        let offset = 0;
        if (offsetRaw !== undefined) {
          const parsed = /^\d+$/.test(offsetRaw) ? Number.parseInt(offsetRaw, 10) : NaN;
          if (!Number.isInteger(parsed) || parsed < 0) {
            return reply.code(HttpStatus.BAD_REQUEST).send({
              error: 'Bad Request',
              message: 'offset must be a non-negative integer',
            });
          }
          offset = parsed;
        }

        // Own properties only: plain indexing would accept 'constructor' via Object.prototype
        if (type !== undefined && !Object.prototype.hasOwnProperty.call(VALID_TYPES, type)) {
          return reply.code(HttpStatus.BAD_REQUEST).send({
            error: 'Bad Request',
            message: `type must be one of: ${Object.keys(VALID_TYPES).join(', ')}`,
          });
        }
        if (status !== undefined && !Object.prototype.hasOwnProperty.call(VALID_STATUSES, status)) {
          return reply.code(HttpStatus.BAD_REQUEST).send({
            error: 'Bad Request',
            message: `status must be one of: ${Object.keys(VALID_STATUSES).join(', ')}`,
          });
        }

        // Unfiltered store read: dedupe against live jobs first, filter after
        const { records: stored } = await listTransferJobs({ limit: Number.MAX_SAFE_INTEGER, offset: 0 });
        const byId = new Map<string, TransferHistoryRecord>(stored.map((record) => [record.id, record]));
        transferQueue.getAllJobs().forEach((job) => {
          // A live job wins: it carries the current status of a running transfer and
          // prevents the same job from appearing twice.
          byId.set(job.id, toHistoryRecord(job));
        });

        let merged = Array.from(byId.values());
        if (type !== undefined) {
          merged = merged.filter((record) => record.type === type);
        }
        if (status !== undefined) {
          merged = merged.filter((record) => record.status === status);
        }
        merged.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));

        const total = merged.length;
        const jobs = merged.slice(offset, offset + limit).map((record) => ({
          jobId: record.id,
          type: record.type,
          status: record.status,
          metadata: record.metadata,
          progress: record.progress,
          createdAt: record.createdAt,
          startedAt: record.startedAt,
          completedAt: record.completedAt,
          error: record.error,
        }));

        return reply.code(HttpStatus.OK).send({ jobs, total });
      } catch (error: any) {
        fastify.log.error(sanitizeErrorForLogging(error));
        return reply
          .code(HttpStatus.INTERNAL_SERVER_ERROR)
          .send({ error: error.message || 'Failed to list transfer history' });
      }
    },
  );

  /**
   * GET /jobs/:jobId
   * Get one transfer history entry (live job if still in the queue, otherwise stored)
   */
  fastify.get<{ Params: { jobId: string } }>('/jobs/:jobId', async (request, reply) => {
    const { jobId } = request.params;

    try {
      const liveJob = transferQueue.getJob(jobId);
      const record = liveJob ? toHistoryRecord(liveJob) : await getTransferJob(jobId);

      if (!record) {
        return reply.code(HttpStatus.NOT_FOUND).send({ error: 'Job not found' });
      }

      return reply.code(HttpStatus.OK).send({
        jobId: record.id,
        type: record.type,
        status: record.status,
        metadata: record.metadata,
        progress: record.progress,
        createdAt: record.createdAt,
        startedAt: record.startedAt,
        completedAt: record.completedAt,
        error: record.error,
        files: record.files ?? [],
      });
    } catch (error: any) {
      fastify.log.error(sanitizeErrorForLogging(error));
      return reply
        .code(HttpStatus.INTERNAL_SERVER_ERROR)
        .send({ error: error.message || 'Failed to get transfer history entry' });
    }
  });

  /**
   * GET /:jobId
   * Get transfer job details
   */
  fastify.get<{ Params: { jobId: string } }>('/:jobId', async (request, reply) => {
    const { jobId } = request.params;

    try {
      const job = transferQueue.getJob(jobId);
      if (!job) {
        return reply.code(HttpStatus.NOT_FOUND).send({ error: 'Job not found' });
      }

      return reply.code(HttpStatus.OK).send({
        jobId: job.id,
        type: job.type,
        status: job.status,
        progress: job.progress,
        files: job.files.map((f) => ({
          sourcePath: f.sourcePath,
          destinationPath: f.destinationPath,
          size: f.size,
          loaded: f.loaded,
          status: f.status,
          error: f.error,
          // What a cleanup does with what this job wrote; absent if it wrote nothing
          writtenPath: f.written?.path,
          cleanup: f.written && (f.written.replaced ? 'keep' : 'delete'),
        })),
        // false while a cancelled job can still write
        stopped: job.status === 'cancelled' ? transferQueue.isStopped(jobId) : undefined,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        error: job.error,
      });
    } catch (error: any) {
      fastify.log.error(sanitizeErrorForLogging(error));
      return reply.code(HttpStatus.INTERNAL_SERVER_ERROR).send({ error: error.message || 'Failed to get job details' });
    }
  });

  /**
   * DELETE /:jobId
   * Cancel transfer
   */
  fastify.delete<{ Params: { jobId: string } }>('/:jobId', async (request, reply) => {
    const { jobId } = request.params;

    try {
      const cancelled = transferQueue.cancelJob(jobId);
      // Waits, so that what the job has written is known when this answers
      const stopped = cancelled ? await transferQueue.waitForInFlight(jobId) : undefined;
      return reply.code(HttpStatus.OK).send({ cancelled, stopped });
    } catch (error: any) {
      fastify.log.error(sanitizeErrorForLogging(error));
      return reply.code(HttpStatus.INTERNAL_SERVER_ERROR).send({ error: error.message || 'Cancel failed' });
    }
  });

  /**
   * POST /:jobId/cleanup
   * Delete the files a cancelled job added. Files it replaced, and files changed since, are kept
   */
  fastify.post<{ Params: { jobId: string } }>('/:jobId/cleanup', async (request, reply) => {
    const { jobId } = request.params;

    try {
      const job = transferQueue.getJob(jobId);
      if (!job) {
        return reply.code(HttpStatus.NOT_FOUND).send({ error: 'Job not found' });
      }

      if (job.status !== 'cancelled') {
        return reply.code(HttpStatus.BAD_REQUEST).send({
          error: 'InvalidStatus',
          message: 'Job must be cancelled to cleanup files',
        });
      }

      if (!(await transferQueue.waitForInFlight(jobId))) {
        return reply.code(HttpStatus.CONFLICT).send({
          error: 'JobStillStopping',
          message: 'Transfers of this job are still stopping, try again later',
        });
      }

      let filesDeleted = 0;
      let filesKept = 0;
      const errors: string[] = [];
      for (const file of job.files) {
        const { written } = file;
        if (!written) {
          continue;
        }
        if (written.replaced) {
          filesKept++;
          continue;
        }
        // Taken before the first await: a second call must not delete or count it again
        file.written = undefined;
        try {
          const result = await removeWritten(written);
          if (result === 'deleted') filesDeleted++;
          if (result === 'changed') filesKept++;
        } catch (error: any) {
          file.written = written;
          fastify.log.error(sanitizeErrorForLogging(error), `Failed to delete file ${written.path}:`);
          errors.push(`${written.path}: ${error.message}`);
        }
      }

      if (errors.length > 0) {
        return reply.code(HttpStatus.MULTI_STATUS).send({
          message: 'Cleanup completed with errors',
          filesDeleted,
          filesKept,
          errors,
        });
      }

      return reply.code(HttpStatus.OK).send({ message: 'Cleanup completed', filesDeleted, filesKept });
    } catch (error: any) {
      fastify.log.error(sanitizeErrorForLogging(error));
      return reply.code(HttpStatus.INTERNAL_SERVER_ERROR).send({ error: error.message || 'Cleanup failed' });
    }
  });

  /**
   * POST /check-conflicts
   * Pre-flight conflict check with smart conflict resolution and large folder warnings
   */
  fastify.post<{ Body: ConflictCheckRequest }>(
    '/check-conflicts',
    { schema: conflictCheckRequestSchema },
    async (request, reply) => {
      const { source, destination, items } = request.body;

      try {
        // Validate request
        if (!source || !destination || !items) {
          return reply.code(HttpStatus.BAD_REQUEST).send({ error: 'Missing required fields' });
        }

        if (items.length === 0) {
          return reply.code(HttpStatus.BAD_REQUEST).send({
            error: 'Bad Request',
            message: 'At least one item (file or directory) must be specified',
          });
        }

        // Expand items to full file list with sizes
        const skippedLinks: SkippedLinks = {};
        const sourceFiles = await expandItemsToFiles(items, source, destination, fastify.log, skippedLinks);

        // List destination files
        const destFiles = await listDestinationFiles(
          destination,
          sourceFiles.map((f) => f.path),
        );

        // Create set for O(1) lookup
        const destFileSet = new Set(destFiles);

        // Separate conflicting from non-conflicting files
        const conflicts: string[] = [];
        const nonConflicting: string[] = [];

        for (const sourceFile of sourceFiles) {
          // Skip .s3keep markers from conflict detection
          if (sourceFile.isMarker || isFolderMarker(sourceFile.path, sourceFile.size)) {
            continue;
          }

          if (destFileSet.has(sourceFile.path)) {
            conflicts.push(sourceFile.path);
          } else {
            nonConflicting.push(sourceFile.path);
          }
        }

        // Calculate totals for warning check
        const totalFileCount = sourceFiles.length;
        const totalSize = sourceFiles.reduce((sum, f) => sum + f.size, 0);

        // Check for large folder warning
        let warning: ConflictCheckResponse['warning'] = undefined;

        if (totalFileCount >= LARGE_FOLDER_FILE_THRESHOLD || totalSize >= LARGE_FOLDER_SIZE_THRESHOLD) {
          warning = {
            type: 'large_folder',
            fileCount: totalFileCount,
            totalSize: totalSize,
            message: `This operation will transfer ${totalFileCount} files (${formatBytes(
              totalSize,
            )}). This may take significant time.`,
          };
        }

        const response: ConflictCheckResponse = {
          conflicts,
          nonConflicting,
          warning,
          ...skippedLinksOf(skippedLinks),
        };

        return reply.code(HttpStatus.OK).send(response);
      } catch (error: any) {
        fastify.log.error(sanitizeErrorForLogging(error));
        if (isInvalidNameError(error)) {
          return reply.code(HttpStatus.BAD_REQUEST).send({ error: error.name, message: error.message });
        }
        const refused = REFUSALS[error.name];
        return reply.code(refused?.status ?? HttpStatus.INTERNAL_SERVER_ERROR).send({
          error: refused?.error ?? 'Internal Server Error',
          message: asConfigured(error.message),
        });
      }
    },
  );
};
