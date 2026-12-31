import { randomUUID } from 'crypto';
import { promises as fs, Stats } from 'fs';
import type { FileHandle } from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { getLocalStoragePaths, getMaxFileSizeBytes } from './config';

/**
 * File or directory entry
 */
export interface FileEntry {
  name: string;
  path: string; // Relative to location root
  type: 'file' | 'directory' | 'symlink';
  size?: number; // Bytes
  modified?: string; // ISO 8601 timestamp
  target?: string; // Symlink target (relative path)
  targetType?: 'file' | 'directory'; // What a link leads to, if that is within the location
}

/**
 * Storage location descriptor
 */
export interface StorageLocation {
  id: string; // e.g., "local-0", "local-1"
  name: string; // Display name
  path: string; // Filesystem path
  type: 'local';
  available: boolean; // false if directory missing/inaccessible
}

/**
 * Custom errors for better error handling
 */
export class SecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityError';
  }
}

export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionError';
  }
}

export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageError';
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/** A name that is taken, or a file where a folder is needed */
export class ConflictError extends StorageError {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

/** The name of a folder that was to be new is taken */
export class FolderExistsError extends ConflictError {}

/** Something that cannot be done with what the path names, such as viewing a folder */
export class BadRequestError extends StorageError {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

const UPLOAD_TEMP_NAME = /^\.s4-upload-[0-9a-f-]{36}\.tmp$/;

/** Whether a file name is that of an upload in progress, which listings must leave out */
export const isUploadTempFile = (name: string): boolean => UPLOAD_TEMP_NAME.test(name);

/** A unique temporary path next to the destination, so that it can be moved there without copying */
export const uploadTempPath = (filePath: string): string => {
  const tempPath = path.join(path.dirname(filePath), `.s4-upload-${randomUUID()}.tmp`);
  tempsInUse.add(tempPath);
  return tempPath;
};

/** Temporary files that this process is writing, and those it could not remove */
const tempsInUse = new Set<string>();
const tempsLeft = new Set<string>();

/** How long a temporary file must have been left alone to be taken for one of a server that stopped */
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Remove a temporary file once it is not needed. Never fails: in a folder that has become read-only
 * the file stays, and is removed when the folder is next listed and allows it
 */
export async function removeTempFile(tempPath: string): Promise<void> {
  try {
    await fs.rm(tempPath, { force: true });
    tempsLeft.delete(tempPath);
  } catch (_error) {
    tempsLeft.add(tempPath);
  }
  tempsInUse.delete(tempPath);
}

/**
 * Remove a temporary file that nothing is going to finish: one that could not be removed, or one that
 * has not changed for a day, as a server that stopped leaves behind. Uploads and transfers cannot be
 * given such a name, so it is not a file of the user
 */
async function removeAbandonedTemp(tempPath: string): Promise<void> {
  if (tempsInUse.has(tempPath)) return;
  try {
    const stats = await fs.lstat(tempPath);
    if (stats.isFile() && (tempsLeft.has(tempPath) || Date.now() - stats.mtimeMs > ABANDONED_AFTER_MS)) {
      await removeTempFile(tempPath);
    }
  } catch (_error) {
    // Gone already, or not to be looked at
  }
}

/** The names of temporary files are not for anything else */
function assertNameNotReserved(filePath: string): void {
  if (isUploadTempFile(path.basename(filePath))) {
    throw new BadRequestError('This name is reserved for uploads in progress');
  }
}

/**
 * Give a completely written temporary file its final name, never replacing what is there.
 * The caller removes the temporary path afterwards.
 *
 * @returns false if something already has that name
 */
export async function publishNewFile(tempPath: string, filePath: string): Promise<boolean> {
  try {
    // Unlike rename, link fails if the destination exists
    await fs.link(tempPath, filePath);
  } catch (error: any) {
    if (error.code === 'EEXIST') {
      return false;
    }
    // Not every filesystem has hard links. Take the name with an exclusive create, which
    // only one of two uploads can do, then rename onto the empty file
    try {
      await fs.writeFile(filePath, '', { flag: 'wx' });
    } catch (reserveError: any) {
      if (reserveError.code === 'EEXIST') {
        return false;
      }
      throw reserveError;
    }
    try {
      await fs.rename(tempPath, filePath);
    } catch (renameError) {
      await fs.rm(filePath, { force: true });
      throw renameError;
    }
  }
  return true;
}

/**
 * For reading what may have been stored under the NFC form of a name: a part of the path
 * that does not exist as spelled, but does in NFC, is taken in NFC.
 */
async function existingSpelling(basePath: string, relativePath: string): Promise<string> {
  const exists = (parts: string[]) =>
    fs.lstat(path.join(basePath, ...parts)).then(
      () => true,
      () => false,
    );
  const parts = relativePath.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    const composed = [...parts.slice(0, i), parts[i].normalize('NFC')];
    if (composed[i] !== parts[i] && !(await exists(parts.slice(0, i + 1))) && (await exists(composed))) {
      parts[i] = composed[i];
    }
  }
  return parts.join(path.sep);
}

const isInside = (basePath: string, target: string): boolean =>
  target === basePath || target.startsWith(basePath.endsWith(path.sep) ? basePath : basePath + path.sep);

/** Whether an error of a call that follows links says that there is nothing at the end of the path */
export const leadsNowhere = (error: unknown): boolean =>
  ['ENOENT', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');

/** The configured folder of a location, without trailing or double slashes */
function locationBase(locationId: string): string {
  // 1. Parse location index from ID
  const match = locationId.match(/^local-(\d+)$/);
  if (!match) {
    throw new NotFoundError(`Invalid location ID: ${locationId}`);
  }

  const index = parseInt(match[1], 10);
  const allowedPaths = getLocalStoragePaths();

  // 2. Check if index is valid
  if (index < 0 || index >= allowedPaths.length) {
    throw new NotFoundError(`Location index out of bounds: ${index}`);
  }

  return path.resolve(allowedPaths[index]);
}

/** A location may itself be a link, or lie behind one: what is inside it is told from where it leads */
const realLocationRoot = (basePath: string): Promise<string> => fs.realpath(basePath).catch(() => basePath);

/** Nothing is ever created in place of a missing location, such as a volume that is not mounted */
async function assertLocationAvailable(locationId: string, basePath: string): Promise<void> {
  const available = await fs.stat(basePath).then(
    (stats) => stats.isDirectory(),
    (error) => {
      // It is there, but may not be looked at
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        throw new PermissionError(`Permission denied: ${basePath}`);
      }
      return false;
    },
  );
  if (!available) {
    throw new NotFoundError(`Storage location is not available: ${locationId}`);
  }
}

/** The same answer whether or not anything is there: what is outside the location is not told */
const outsideError = (relativePath: string) =>
  new SecurityError(`Path escapes allowed directory: ${relativePath} (through a link that leads outside)`);

/** Whether a path, followed as far as it goes, ends outside the root */
async function leadsOutside(root: string, absolutePath: string): Promise<boolean> {
  const pending = absolutePath.split(path.sep).filter(Boolean);
  let current = path.parse(absolutePath).root;
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === '.') continue;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    let target: string;
    try {
      if (!(await fs.lstat(next)).isSymbolicLink()) {
        current = next;
        continue;
      }
      if (++links > 40) break; // A loop: where it is tells
      target = await fs.readlink(next);
    } catch (_error) {
      // Nothing more can be followed: the rest is taken as written
      current = path.join(next, ...pending);
      break;
    }
    if (path.isAbsolute(target)) current = path.parse(target).root;
    pending.unshift(...target.split(path.sep).filter(Boolean));
  }
  return !isInside(root, current);
}

const isLink = (absolutePath: string): Promise<boolean> =>
  fs.lstat(absolutePath).then(
    (stats) => stats.isSymbolicLink(),
    () => false,
  );

/**
 * Refuse a ".." that comes after a link. The system would take it from where the link leads, and
 * path.normalize takes it from the name of the link: "folder/link-to-itself/.." is not "folder".
 * Paths that are joined before they are validated must be checked with this first.
 */
export async function assertNoParentOfLink(locationId: string, relativePath: string): Promise<void> {
  const basePath = locationBase(locationId);
  const parts: string[] = [];
  for (const part of relativePath.split('/')) {
    if (part !== '..') {
      if (part !== '' && part !== '.') parts.push(part);
      continue;
    }
    for (let i = 1; i <= parts.length; i++) {
      if (await isLink(path.join(basePath, ...parts.slice(0, i)))) {
        throw new SecurityError(`".." is not allowed after a link: ${relativePath}`);
      }
    }
    parts.pop();
  }
}

/** What a link leads to. Only what lies within the root is looked at. Never throws */
export async function followLink(
  root: string,
  linkPath: string,
): Promise<{ stats?: Stats; reason?: 'broken' | 'loop' | 'outside' | 'unreadable' }> {
  try {
    const target = await fs.realpath(linkPath);
    return isInside(root, target) ? { stats: await fs.stat(target) } : { reason: 'outside' };
  } catch (error: any) {
    if (await leadsOutside(root, linkPath)) return { reason: 'outside' };
    if (error.code === 'ELOOP') return { reason: 'loop' };
    return { reason: error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'broken' : 'unreadable' };
  }
}

/** Say so when a name is a link with nothing at its end */
export async function assertNotBrokenLink(absolutePath: string, relativePath: string): Promise<void> {
  if (!(await isLink(absolutePath))) return;
  try {
    await fs.stat(absolutePath);
  } catch (error: any) {
    if (error.code === 'ELOOP') {
      throw new NotFoundError(`Link leads back to itself: ${relativePath}`);
    }
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new NotFoundError(`Broken link, what it points to does not exist: ${relativePath}`);
    }
  }
}

/**
 * The checks of a path as written. They do not follow links: use one of validatePath,
 * validateEntryPath or createDirectoryInside.
 */
async function lexicalPath(locationId: string, relativePath: string) {
  const basePath = locationBase(locationId);

  // 3. Security: refuse a path that would be a traversal if URL-decoded. Only a check: the path
  // is a file name, not a URL, and a "%20" in it means those three characters.
  let decodedPath = relativePath;
  try {
    decodedPath = decodeURIComponent(relativePath);
  } catch (_error) {
    // Not valid percent-encoding: nothing to unmask
  }
  const unmasked = path.normalize(decodedPath);
  if (decodedPath !== relativePath && (path.isAbsolute(unmasked) || unmasked.split(path.sep)[0] === '..')) {
    throw new SecurityError(`Path escapes allowed directory: ${relativePath}`);
  }

  // 4. No Unicode normalization: NFC and NFD spellings are different files

  // 5. Security: Reject backslashes (Windows-style paths on Linux)
  if (relativePath.includes('\\')) {
    throw new SecurityError('Backslash characters not allowed in paths');
  }

  // 6. Security: Reject null bytes
  if (relativePath.includes('\0')) {
    throw new SecurityError('Null bytes not allowed in paths');
  }

  // 7. Normalize and join paths
  const normalizedBase = basePath;
  const normalizedRelative = path.normalize(relativePath || '.');

  // 7. Security check: reject absolute paths in relativePath
  if (path.isAbsolute(normalizedRelative)) {
    throw new SecurityError(`Absolute paths not allowed: ${relativePath}`);
  }

  // 8. Join and normalize
  const joinedPath = path.join(normalizedBase, normalizedRelative);

  // 9. Security: Pre-flight check - detect obvious traversal attempts before filesystem access
  // This catches cases like "../../../etc" before trying fs.realpath
  if (!isInside(normalizedBase, joinedPath)) {
    throw new SecurityError(`Path escapes allowed directory: ${relativePath}`);
  }

  await assertNoParentOfLink(locationId, relativePath);

  return { normalizedBase, normalizedRelative, joinedPath };
}

/**
 * Validate and resolve a path within a storage location
 *
 * SECURITY: This function prevents directory traversal attacks
 * by ensuring the resolved path stays within allowed boundaries
 *
 * Links are followed, so the result is what the path leads to: use it to read or write content.
 * To act on the name itself (delete), use validateEntryPath; to create folders, createDirectoryInside.
 * For a link that leads nowhere the result is the path of the link.
 *
 * @param locationId - Storage location ID (e.g., "local-0")
 * @param relativePath - Relative path within location
 * @param forReading - Accept the NFC form of a name that does not exist as spelled
 * @returns Validated absolute filesystem path
 * @throws SecurityError if path escapes bounds
 * @throws NotFoundError if location is invalid
 */
export async function validatePath(locationId: string, relativePath = '', forReading = false): Promise<string> {
  const { normalizedBase, normalizedRelative, joinedPath } = await lexicalPath(locationId, relativePath);
  const realBase = await realLocationRoot(normalizedBase);

  // 10. Only reads may look for another spelling: a write or delete must not reach a twin
  const targetPath = forReading
    ? path.join(normalizedBase, await existingSpelling(normalizedBase, normalizedRelative))
    : joinedPath;

  // 11. Resolve symlinks
  let resolvedPath: string;
  try {
    resolvedPath = await fs.realpath(targetPath);
  } catch (error: any) {
    await assertLocationAvailable(locationId, normalizedBase);
    // Before anything that depends on what is at the other end
    if (await leadsOutside(realBase, targetPath)) {
      throw outsideError(relativePath);
    }
    if (forReading && leadsNowhere(error)) {
      await assertNotBrokenLink(targetPath, relativePath);
      if (error.code === 'ENOTDIR') {
        // Also "file/": the folder above it exists, and must not be answered with the file
        throw new NotFoundError(`File not found: ${relativePath}`);
      }
    }
    // If path doesn't exist yet (e.g., for creation), check parent
    if (leadsNowhere(error)) {
      const parentPath = path.dirname(targetPath);
      try {
        const resolvedParent = await fs.realpath(parentPath);
        // Verify parent is within bounds
        if (!isInside(realBase, resolvedParent)) {
          throw new SecurityError(`Path escapes allowed directory: ${relativePath}`);
        }
        // Return the non-existent path (validated via parent)
        return path.join(resolvedParent, path.basename(targetPath));
      } catch (parentError: any) {
        if (parentError instanceof SecurityError) {
          throw parentError;
        }
        // If parent resolution also fails, it might be a traversal attempt
        // Check if the requested path is trying to escape
        if (!parentPath.startsWith(normalizedBase + path.sep) && parentPath !== normalizedBase) {
          throw new SecurityError(`Path escapes allowed directory: ${relativePath}`);
        }
        throw new NotFoundError(`Parent directory not found: ${parentPath}`);
      }
    }

    // Other filesystem errors
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${relativePath}`);
    }
    if (error.code === 'ENAMETOOLONG') {
      throw new BadRequestError('Name too long');
    }

    throw new StorageError(`Failed to resolve path: ${error.message}`);
  }

  // 11. Security check: ensure resolved path is within base path
  if (!isInside(realBase, resolvedPath)) {
    throw outsideError(relativePath);
  }

  return resolvedPath;
}

/**
 * Like validatePath, but the last part of the path is kept as it is: links are followed in the folders
 * above it only. Use it to act on the entry that has this name, so that deleting a link removes the
 * link and leaves what it points to. Never read or write through the result: it may be a link that
 * leads anywhere.
 */
export async function validateEntryPath(locationId: string, relativePath = ''): Promise<string> {
  const { normalizedBase, joinedPath } = await lexicalPath(locationId, relativePath);
  const inside = path.relative(normalizedBase, joinedPath);
  if (!inside) {
    return validatePath(locationId);
  }
  return path.join(await validatePath(locationId, path.dirname(inside)), path.basename(inside));
}

/** The deepest folder of the path that exists, resolved, and the names that are missing below it */
async function locateFolder(locationId: string, relativePath: string): Promise<{ folder: string; missing: string[] }> {
  const { normalizedBase, joinedPath } = await lexicalPath(locationId, relativePath);
  await assertLocationAvailable(locationId, normalizedBase);
  const realBase = await realLocationRoot(normalizedBase);

  let existing = joinedPath;
  const missing: string[] = [];
  while (existing !== normalizedBase && !(await entryExists(existing))) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }

  let folder: string;
  try {
    folder = await fs.realpath(existing);
  } catch (error: any) {
    if (await leadsOutside(realBase, existing)) {
      throw outsideError(relativePath);
    }
    if (leadsNowhere(error)) {
      const message = `Link leads nowhere: ${relativePath}`;
      throw missing.length > 0 ? new NotFoundError(message) : new ConflictError(message);
    }
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${relativePath}`);
    }
    throw new StorageError(`Failed to resolve path: ${error.message}`);
  }

  if (!isInside(realBase, folder)) {
    throw outsideError(relativePath);
  }
  if (!(await fs.stat(folder)).isDirectory()) {
    throw new ConflictError(`Not a folder, a file has this name or is on the way: ${relativePath}`);
  }
  return { folder, missing };
}

/**
 * Create a folder and the folders above it that are missing. Nothing is created unless all of it ends
 * up within the location, and the location itself and what is above it are never created.
 *
 * Folders are not removed again: another request may be using them.
 *
 * @returns The resolved folder
 */
export async function createDirectoryInside(locationId: string, relativePath: string): Promise<string> {
  const { folder, missing } = await locateFolder(locationId, relativePath);
  const target = path.join(folder, ...missing);
  if (missing.length > 0) {
    await createDirectory(target);
  }
  return target;
}

/**
 * Create the folders that a file is about to be written into, after checking the whole path. Call
 * validatePath on the file path afterwards.
 */
export async function createParentDirectories(locationId: string, filePath: string): Promise<void> {
  const { normalizedBase, joinedPath } = await lexicalPath(locationId, filePath);
  if (joinedPath !== normalizedBase) {
    await createDirectoryInside(locationId, path.relative(normalizedBase, path.dirname(joinedPath)));
  }
}

/**
 * Where a new file would go, without creating anything, so that it can be refused before there is a
 * folder for it.
 *
 * @returns The path of the file, the folder that exists now and in which it can be prepared, and
 *   whether something already has the name
 */
export async function planNewFile(
  locationId: string,
  filePath: string,
): Promise<{ filePath: string; existingFolder: string; taken: boolean }> {
  const { normalizedBase, joinedPath } = await lexicalPath(locationId, filePath);
  assertNameNotReserved(joinedPath);
  if (joinedPath === normalizedBase) {
    await assertLocationAvailable(locationId, normalizedBase);
    return { filePath: joinedPath, existingFolder: joinedPath, taken: true };
  }
  const parent = path.relative(normalizedBase, path.dirname(joinedPath));
  const { folder, missing } = await locateFolder(locationId, parent);
  const target = path.join(folder, ...missing, path.basename(joinedPath));
  const stats = missing.length > 0 ? undefined : await fs.lstat(target).catch((): undefined => undefined);
  if (stats?.isSymbolicLink()) {
    await validatePath(locationId, filePath); // Refuses a link that leads outside
  }
  return { filePath: target, existingFolder: folder, taken: !!stats };
}

/**
 * The path to write a new or replacing file to. A link that leads outside the location is refused.
 * A link that stays inside is itself the destination: the file takes its place, and what it pointed
 * to, which other names may share, stays as it is.
 */
export async function validateDestinationPath(locationId: string, relativePath: string): Promise<string> {
  const entryPath = await validateEntryPath(locationId, relativePath);
  assertNameNotReserved(entryPath);
  if (await isLink(entryPath)) {
    await validatePath(locationId, relativePath);
  }
  return entryPath;
}

/**
 * The entry that a path names, links in the folders followed by the system. Only for telling with
 * lstat whether two paths name the same entry: nothing is checked here
 */
export const entryAsWritten = (locationId: string, relativePath: string): string =>
  path.join(locationBase(locationId), relativePath);

/** The name of an entry as it is stored, which may be the composed form of the name that was asked for */
export async function nameOnDisk(locationId: string, relativePath: string): Promise<string> {
  const spelled = await existingSpelling(locationBase(locationId), path.normalize(relativePath));
  return path.basename(spelled);
}

/** Everything below a folder. Links are listed, never followed */
export async function listEntriesBelow(directory: string): Promise<{ path: string; isFile: boolean }[]> {
  const found: { path: string; isFile: boolean }[] = [];
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      found.push({ path: entryPath, isFile: entry.isFile() });
      if (entry.isDirectory()) {
        pending.push(entryPath);
      }
    }
  }
  return found;
}

/** Whether something has this name. A link has, wherever it leads and even if it leads nowhere */
const entryExists = (absolutePath: string): Promise<boolean> =>
  fs.lstat(absolutePath).then(
    () => true,
    () => false,
  );

/**
 * Get all configured storage locations with availability check
 *
 * @param logger - Optional Fastify logger for warnings
 * @returns Array of storage locations
 */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export async function getStorageLocations(logger?: any): Promise<StorageLocation[]> {
  const paths = getLocalStoragePaths();
  const locations: StorageLocation[] = [];

  for (let i = 0; i < paths.length; i++) {
    const dirPath = paths[i];
    let available = false;

    try {
      const stats = await fs.stat(dirPath);
      available = stats.isDirectory();

      if (!available && logger) {
        logger.warn(
          {
            path: dirPath,
            isFile: stats.isFile(),
            isSymlink: stats.isSymbolicLink(),
          },
          `Path exists but is not a directory: ${dirPath}`,
        );
      } else if (available && logger) {
        logger.debug(
          {
            path: dirPath,
            locationId: `local-${i}`,
          },
          `Local storage directory verified: ${dirPath}`,
        );
      }
    } catch (error: any) {
      if (logger) {
        const errorDetails: any = {
          path: dirPath,
          locationId: `local-${i}`,
          errorCode: error.code,
          errorMessage: error.message,
        };

        // Provide specific guidance based on error type
        if (error.code === 'ENOENT') {
          logger.warn(
            errorDetails,
            `Local storage path does not exist: ${dirPath} - Create this directory or update LOCAL_STORAGE_PATHS`,
          );
        } else if (error.code === 'EACCES') {
          logger.warn(errorDetails, `Local storage path permission denied: ${dirPath} - Check directory permissions`);
        } else {
          logger.warn(errorDetails, `Local storage path not accessible: ${dirPath} - ${error.message}`);
        }
      }
    }

    locations.push({
      id: `local-${i}`,
      name: path.basename(dirPath) || dirPath,
      path: dirPath,
      type: 'local',
      available,
    });
  }

  return locations;
}

/**
 * List files and directories at the given path
 *
 * @param absolutePath - Validated absolute path
 * @param limit - Maximum number of entries (for pagination)
 * @param offset - Skip this many entries (for pagination)
 * @param root - The resolved folder of the location: of links that lead outside it, only the stored
 *   target is told
 * @returns Array of file entries
 */
export async function listDirectory(
  absolutePath: string,
  limit?: number,
  offset = 0,
  root = absolutePath,
): Promise<{ files: FileEntry[]; totalCount: number }> {
  try {
    const entries = await fs.readdir(absolutePath, { withFileTypes: true });
    const files: FileEntry[] = [];

    for (const entry of entries) {
      if (isUploadTempFile(entry.name)) {
        await removeAbandonedTemp(path.join(absolutePath, entry.name));
        continue;
      }

      const entryPath = path.join(absolutePath, entry.name);
      const relativePath = entry.name;

      const fileEntry: FileEntry = {
        name: entry.name,
        path: relativePath,
        type: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file',
      };

      // Get metadata for files and symlinks
      if (entry.isFile() || entry.isSymbolicLink()) {
        try {
          if (entry.isSymbolicLink()) {
            fileEntry.target = await fs.readlink(entryPath);
          }

          const stats = entry.isFile() ? await fs.stat(entryPath) : (await followLink(root, entryPath)).stats;
          if (stats) {
            if (entry.isSymbolicLink()) {
              fileEntry.targetType = stats.isDirectory() ? 'directory' : 'file';
            }
            fileEntry.size = stats.isDirectory() ? undefined : stats.size;
            fileEntry.modified = stats.mtime.toISOString();
          }
        } catch (_error) {
          // Skip entries we can't read. A link stays, so that it can be deleted
          if (!entry.isSymbolicLink()) {
            continue;
          }
        }
      }

      files.push(fileEntry);
    }

    // Sort: directories and links to them first, then by name
    const isFolder = (file: FileEntry) => (file.targetType ?? file.type) === 'directory';
    files.sort((a, b) => {
      if (isFolder(a) && !isFolder(b)) return -1;
      if (!isFolder(a) && isFolder(b)) return 1;
      return a.name.localeCompare(b.name);
    });

    const totalCount = files.length;

    // Apply pagination if requested
    if (limit !== undefined) {
      return {
        files: files.slice(offset, offset + limit),
        totalCount,
      };
    }

    return { files, totalCount };
  } catch (error: any) {
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${absolutePath}`);
    }
    if (error.code === 'ENOTDIR') {
      throw new BadRequestError(`Not a directory: ${absolutePath}`);
    }
    if (error.code === 'ENOENT') {
      throw new NotFoundError(`Directory not found: ${absolutePath}`);
    }
    throw new StorageError(`Failed to list directory: ${error.message}`);
  }
}

/**
 * A recursive mkdir says ENOENT where the folder could not be made, on a read-only or a full disk.
 * Making the first missing folder on its own gives the reason
 */
async function makeFirstMissing(absolutePath: string): Promise<void> {
  try {
    await fs.mkdir(absolutePath);
  } catch (error: any) {
    const parent = path.dirname(absolutePath);
    if (error.code === 'ENOENT' && parent !== absolutePath) return makeFirstMissing(parent);
    if (error.code !== 'EEXIST') throw error;
  }
}

/**
 * Create a directory (mkdir -p behavior)
 *
 * @param absolutePath - Validated absolute path
 */
export async function createDirectory(absolutePath: string, exclusive = false): Promise<void> {
  try {
    await fs.mkdir(absolutePath, { recursive: !exclusive }).catch(async (error) => {
      if (exclusive || error.code !== 'ENOENT') throw error;
      await makeFirstMissing(absolutePath);
      await fs.mkdir(absolutePath, { recursive: true });
    });
  } catch (error: any) {
    if (exclusive && error.code === 'EEXIST') {
      throw new FolderExistsError('A file or folder with this name already exists');
    }
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${absolutePath}`);
    }
    if (error.code === 'ENAMETOOLONG') {
      throw new BadRequestError('Name too long');
    }
    if (error.code === 'ENOSPC') {
      throw new StorageError('Disk full');
    }
    if (error.code === 'EEXIST' || error.code === 'ENOTDIR') {
      throw new ConflictError(`Not a folder, a file has this name or is on the way: ${absolutePath}`);
    }
    throw new StorageError(`Failed to create directory: ${error.message}`);
  }
}

/**
 * Delete a file or directory (recursive for directories). A link is removed, never what it points to
 *
 * @param absolutePath - Path from validateEntryPath
 * @returns Number of items deleted
 */
export async function deleteFileOrDirectory(absolutePath: string): Promise<number> {
  try {
    // lstat looks at the name itself, stat would look at what a link points to
    const isLink = (await fs.lstat(absolutePath)).isSymbolicLink();

    if (!isLink && (await fs.stat(absolutePath)).isDirectory()) {
      // Count items before deletion
      const entries = await listEntriesBelow(absolutePath);
      const count = entries.length + 1; // +1 for the directory itself

      await fs.rm(absolutePath, { recursive: true, force: true });
      return count;
    } else {
      await fs.unlink(absolutePath);
      return 1;
    }
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new NotFoundError(`File not found: ${absolutePath}`);
    }
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${absolutePath}`);
    }
    throw new StorageError(`Failed to delete: ${error.message}`);
  }
}

/**
 * Get file metadata
 *
 * @param absolutePath - Validated absolute path
 * @returns File entry with metadata
 */
export async function getFileMetadata(absolutePath: string): Promise<FileEntry> {
  try {
    const stats = await fs.lstat(absolutePath);
    const name = path.basename(absolutePath);

    const entry: FileEntry = {
      name,
      path: name,
      type: stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'file',
      size: stats.size,
      modified: stats.mtime.toISOString(),
    };

    // Get symlink target
    if (stats.isSymbolicLink()) {
      entry.target = await fs.readlink(absolutePath);
    }

    return entry;
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new NotFoundError(`File not found: ${absolutePath}`);
    }
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${absolutePath}`);
    }
    throw new StorageError(`Failed to get metadata: ${error.message}`);
  }
}

/**
 * Create a readable stream for a file
 *
 * @param absolutePath - Validated absolute path
 * @returns Node.js Readable stream
 */
export async function streamFile(absolutePath: string): Promise<NodeJS.ReadableStream> {
  try {
    // Verify file exists and is readable
    await fs.access(absolutePath, fs.constants.R_OK);

    const { createReadStream } = await import('fs');
    return createReadStream(absolutePath, { highWaterMark: 64 * 1024 });
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new NotFoundError(`File not found: ${absolutePath}`);
    }
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${absolutePath}`);
    }
    throw new StorageError(`Failed to stream file: ${error.message}`);
  }
}

/**
 * Open a file once and stream exactly the size it has at that moment
 *
 * For responses that announce a Content-Length: a file that is being appended to must not send more.
 *
 * @param absolutePath - Validated absolute path of a file
 * @returns The stream, which closes the file when it ends or is destroyed, and the number of bytes to announce
 */
export async function streamFileWithSize(absolutePath: string): Promise<{ stream: Readable; size: number }> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(absolutePath, 'r');
    const { size } = await handle.stat();
    if (size === 0) {
      // `end` cannot express an empty range
      await handle.close();
      return { stream: Readable.from([]), size };
    }
    return { stream: handle.createReadStream({ end: size - 1, highWaterMark: 64 * 1024 }), size };
  } catch (error: any) {
    await handle?.close();
    if (error.code === 'ENOENT') {
      throw new NotFoundError(`File not found: ${absolutePath}`);
    }
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${absolutePath}`);
    }
    throw new StorageError(`Failed to stream file: ${error.message}`);
  }
}

/**
 * Check if file size is within limits
 *
 * @param absolutePath - Validated absolute path
 * @throws StorageError if file exceeds size limit
 */
export async function checkFileSize(absolutePath: string): Promise<void> {
  try {
    const stats = await fs.stat(absolutePath);
    if (stats.isDirectory()) {
      throw new BadRequestError('Path is a directory');
    }
    const maxSize = getMaxFileSizeBytes();

    if (stats.size > maxSize) {
      const sizeGB = (stats.size / (1024 * 1024 * 1024)).toFixed(2);
      const limitGB = (maxSize / (1024 * 1024 * 1024)).toFixed(2);
      // The routes answer 413 for messages containing "File too large"
      throw new StorageError(`File too large: ${sizeGB}GB exceeds limit of ${limitGB}GB`);
    }
  } catch (error: any) {
    if (error instanceof StorageError) {
      throw error;
    }
    if (leadsNowhere(error)) {
      throw new NotFoundError(`File not found: ${absolutePath}`);
    }
    throw new StorageError(`Failed to check file size: ${error.message}`);
  }
}
