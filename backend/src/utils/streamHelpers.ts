import { Readable, Transform } from 'stream';
import { Upload } from '@aws-sdk/lib-storage';

/**
 * Creates a throttled progress transform stream to prevent memory leaks.
 *
 * This prevents memory issues by:
 * 1. Throttling progress updates (only fires every `thresholdBytes`, not every chunk)
 * 2. Guaranteeing 100% completion via flush() handler
 * 3. Avoiding excessive event emissions that can cause EventEmitter bloat
 *
 * @param onProgress - Callback to invoke with current loaded bytes
 * @param thresholdBytes - Minimum bytes between progress updates (default: 1MB)
 * @returns Transform stream that reports throttled progress
 */
export function createProgressTransform(
  onProgress: (loaded: number) => void,
  thresholdBytes = 1024 * 1024, // 1MB default
): Transform {
  let loaded = 0;
  let lastReported = 0;

  return new Transform({
    transform(chunk, encoding, callback) {
      loaded += chunk.length;

      // Only report progress when threshold is reached
      if (loaded - lastReported >= thresholdBytes) {
        onProgress(loaded);
        lastReported = loaded;
      }

      callback(null, chunk);
    },
    flush(callback) {
      // Ensure final 100% progress is always reported
      if (loaded > lastReported) {
        onProgress(loaded);
      }
      callback();
    },
  });
}

/**
 * Reads and drops what is left of a request body before an upload is refused. A client that
 * is still sending would otherwise never see the answer.
 *
 * The body is taken away from the multipart parser first: the parser stops reading while
 * its file is not consumed.
 */
export function discardBody(body: Readable): void {
  body.unpipe();
  body.resume();
}

/**
 * Part size and concurrency of an SDK multipart upload for a body of up to `maxBytes`.
 *
 * S3 allows 10,000 parts, and the SDK cannot tell the length of most streams: with its
 * default 5 MiB parts such an upload fails at about 48.8 GiB. Every part in flight is held
 * in memory, so very large parts are sent fewer at a time.
 *
 * @param maxBytes - Largest size the body can have; 0 if unknown, which keeps the defaults
 */
export function multipartSettings(maxBytes: number): { partSize: number; queueSize: number } {
  const MiB = 1024 * 1024;
  const partSize = Math.max(5 * MiB, Math.ceil(maxBytes / 10000));
  const queueSize = Math.max(1, Math.min(4, Math.floor((256 * MiB) / partSize)));
  return { partSize, queueSize };
}

/**
 * Wraps AWS SDK Upload with automatic event listener cleanup to prevent memory leaks.
 *
 * The AWS SDK Upload class is an EventEmitter. Without proper cleanup, event listeners
 * remain attached after upload completion, causing memory leaks that accumulate with
 * each file transfer.
 *
 * This wrapper ensures:
 * 1. Event listeners are properly registered before upload
 * 2. Event listeners are removed in finally block (even if upload fails)
 * 3. No dangling references prevent garbage collection
 *
 * @param upload - AWS SDK Upload instance
 * @param onProgress - Optional callback for upload progress (receives bytes loaded)
 * @returns The ETag of the stored object, when the upload completes
 */
export async function uploadWithCleanup(
  upload: Upload,
  onProgress?: (loaded: number) => void,
): Promise<string | undefined> {
  const listener = onProgress
    ? (progress: { loaded?: number }) => {
        onProgress(progress.loaded || 0);
      }
    : undefined;

  try {
    if (listener) {
      upload.on('httpUploadProgress', listener);
    }
    return (await upload.done())?.ETag;
  } finally {
    // Critical: Remove event listener to prevent memory leak
    if (listener) {
      upload.removeAllListeners('httpUploadProgress');
    }
  }
}
