/**
 * What a transfer job really wrote, so that the cleanup of a cancelled job deletes that and nothing else.
 *
 * Every write of a job goes through here: it notes on the file job the final name, whether something
 * had that name before, and how to recognize the written content later.
 */
import { promises as fs } from 'fs';
import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getS3Config } from './config';
import {
  leadsNowhere,
  NotFoundError,
  publishNewFile,
  uploadTempPath,
  removeTempFile,
  validateEntryPath,
} from './localStorage';
import type { TransferFileJob, WrittenFile } from './transferQueue';

const isNotFound = (error: any): boolean => error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404;

const headObject = (bucket: string, key: string) =>
  getS3Config().s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));

/** What has this key. 'unknown' if the server does not say, for example when the credentials may not read */
export async function s3ObjectState(bucket: string, key: string): Promise<'exists' | 'free' | 'unknown'> {
  try {
    await headObject(bucket, key);
    return 'exists';
  } catch (error: any) {
    return isNotFound(error) ? 'free' : 'unknown';
  }
}

/** Whether an object may have this key: only "not found" counts as no, so that cleanup keeps the key otherwise */
export async function s3ObjectExists(bucket: string, key: string): Promise<boolean> {
  return (await s3ObjectState(bucket, key)) !== 'free';
}

/** Note a completed S3 write. `replaced` is what s3ObjectExists said before the write */
export async function recordS3Write(
  fileJob: TransferFileJob,
  bucket: string,
  key: string,
  replaced: boolean,
  uploadEtag?: string,
): Promise<void> {
  const written: WrittenFile = { path: `s3:${bucket}/${key}`, replaced, etag: uploadEtag };
  fileJob.written = written;
  if (replaced) {
    return; // Cleanup keeps it whatever happens to it later
  }
  try {
    const head = await headObject(bucket, key);
    // Some servers leave out the quotes in the answer to a multipart upload
    const unquoted = (etag?: string) => etag?.replace(/"/g, '');
    if (!uploadEtag || unquoted(head.ETag) === unquoted(uploadEtag)) {
      written.etag = head.ETag;
      written.modified = head.LastModified?.getTime();
    }
  } catch {
    // The ETag of the upload is then all there is to compare
  }
}

/**
 * Refuse a destination that must not be replaced, a directory or a read-only file, before the
 * content is downloaded
 */
export async function assertReplaceable(absolutePath: string): Promise<void> {
  let stats;
  try {
    stats = await fs.stat(absolutePath);
  } catch (error: any) {
    if (leadsNowhere(error)) return;
    throw error;
  }
  if (stats.isDirectory()) {
    throw new Error(`Destination is a directory: ${absolutePath}`);
  }
  // Replacing a link leaves what it points to as it is
  if ((await fs.lstat(absolutePath)).isSymbolicLink()) return;
  await fs.access(absolutePath, fs.constants.W_OK);
}

/**
 * Write a local file through a temporary file, so that a cancelled or failed transfer leaves what had
 * the name before, and no partial file.
 *
 * @param destination - The destination as "local:locationId/path"
 * @param write - Writes the whole content to the path it is given
 */
export async function writeLocalFile(
  fileJob: TransferFileJob,
  destination: string,
  absolutePath: string,
  abortSignal: AbortSignal,
  write: (tempPath: string) => Promise<void>,
): Promise<void> {
  const tempPath = uploadTempPath(absolutePath);
  await assertReplaceable(absolutePath);
  try {
    await write(tempPath);
    abortSignal.throwIfAborted();

    const replaced = !(await publishNewFile(tempPath, absolutePath));
    if (replaced) {
      // Again: it may have appeared or become read-only during the download
      await assertReplaceable(absolutePath);
      // As when writing into the file, the permissions are kept. A link is replaced by the new file
      // itself, which has nothing to do with what the link pointed to
      const existing = await fs.lstat(absolutePath);
      if (!existing.isSymbolicLink()) {
        await fs.chmod(tempPath, existing.mode & 0o777);
      }
      await fs.rename(tempPath, absolutePath);
    }

    const { size, mtimeMs, ino } = await fs.stat(absolutePath);
    fileJob.written = { path: destination, replaced, size, modified: mtimeMs, inode: ino };
  } finally {
    await removeTempFile(tempPath);
  }
}

/**
 * Delete a written file, unless it has been changed or replaced since.
 *
 * S3 objects are compared by ETag and modification time (to the second), local files by size,
 * modification time and inode.
 */
export async function removeWritten(written: WrittenFile): Promise<'deleted' | 'changed' | 'gone'> {
  const [, type, locationId, filePath] = /^(s3|local):([^/]*)\/([\s\S]*)$/.exec(written.path)!;

  try {
    if (type === 's3') {
      const head = await headObject(locationId, filePath);
      const sameTime = written.modified === undefined || head.LastModified?.getTime() === written.modified;
      if (!written.etag || head.ETag !== written.etag || !sameTime) {
        return 'changed';
      }
      await getS3Config().s3Client.send(new DeleteObjectCommand({ Bucket: locationId, Key: filePath }));
    } else {
      // The entry itself: a link that has taken the place of the file is a change
      const absolutePath = await validateEntryPath(locationId, filePath);
      const stats = await fs.lstat(absolutePath);
      if (stats.size !== written.size || stats.mtimeMs !== written.modified || stats.ino !== written.inode) {
        return 'changed';
      }
      await fs.unlink(absolutePath);
    }
  } catch (error: any) {
    if (isNotFound(error) || error.code === 'ENOENT' || error instanceof NotFoundError) {
      return 'gone';
    }
    throw error;
  }
  return 'deleted';
}

/**
 * Destroy the streams of a transfer when its job is cancelled. They are destroyed with an error,
 * which ends the process if nothing listens, so each gets a listener here: its consumer may not
 * have come yet, or may be gone.
 *
 * @returns Removes the abort listener
 * @throws AbortError if the job is cancelled already
 */
export function destroyOnAbort(abortSignal: AbortSignal, ...streams: unknown[]): () => void {
  // SDK and HTTP bodies are Node streams at runtime, whatever their declared type
  const destroy = (error?: Error) => streams.forEach((stream: any) => stream?.destroy?.(error));
  streams.forEach((stream: any) => stream?.on?.('error', (): void => undefined));
  if (abortSignal.aborted) {
    destroy();
    abortSignal.throwIfAborted();
  }
  const onAbort = () => destroy(Object.assign(new Error('Transfer cancelled'), { name: 'AbortError' }));
  abortSignal.addEventListener('abort', onAbort, { once: true });
  return () => abortSignal.removeEventListener('abort', onAbort);
}
