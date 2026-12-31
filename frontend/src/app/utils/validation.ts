/**
 * Validates S3 bucket names according to AWS naming rules
 *
 * Bucket names must:
 * - Be between 3 and 63 characters long
 * - Start and end with a letter or number
 * - Contain only lowercase letters, numbers, dots (.), and hyphens (-)
 * - Not contain consecutive periods
 * - Not be formatted as an IP address (e.g., 192.168.1.1)
 *
 * @param name - Bucket name to validate
 * @param existingBuckets - Optional list of existing bucket names to check for duplicates
 * @returns true if valid, false otherwise
 *
 * @example
 * ```ts
 * validateS3BucketName('my-bucket-123'); // true
 * validateS3BucketName('My-Bucket'); // false (uppercase not allowed)
 * validateS3BucketName('ab'); // false (too short)
 * validateS3BucketName('my-bucket', ['my-bucket', 'other-bucket']); // false (duplicate)
 * ```
 */
export const validateS3BucketName = (name: string, existingBuckets?: string[]): boolean => {
  // Check length (3-63 characters)
  if (name.length < 3 || name.length > 63) {
    return false;
  }

  // Check if name already exists
  if (existingBuckets && existingBuckets.includes(name)) {
    return false;
  }

  // Must start and end with a letter or number
  if (!/^[a-z0-9]/.test(name) || !/[a-z0-9]$/.test(name)) {
    return false;
  }

  // Can only contain lowercase letters, numbers, dots, and hyphens
  if (!/^[a-z0-9.-]+$/.test(name)) {
    return false;
  }

  // Cannot contain consecutive periods
  if (/\.\./.test(name)) {
    return false;
  }

  // Cannot be formatted as an IP address
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) {
    return false;
  }

  return true;
};

/** Why a folder name cannot be used; the message is `createFolder.problems.<problem>` */
export type FolderNameProblem = 'relative' | 'encoded' | 'emptyPart' | 'unsupported' | 'backslash' | 'tooLong';

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The path of a folder of this name in `parent`, which may or may not end in a slash */
export const folderPath = (parent: string, name: string): string => {
  const folder = name.replace(/\/+$/, '');
  return parent ? `${parent.replace(/\/$/, '')}/${folder}` : folder;
};

/** Local storage refuses a path that leads out of it, or is absolute, once URL-decoded */
const decodesToTraversal = (path: string): boolean => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  if (decoded === path) return false;
  let depth = 0;
  for (const part of decoded.split('/')) {
    if (part === '..') depth -= 1;
    else if (part !== '' && part !== '.') depth += 1;
    if (depth < 0) return true;
  }
  return decoded.startsWith('/');
};

/**
 * Checks a name for a new folder. A name may be in any script and hold spaces and special
 * characters; "/" makes folders inside folders. Refused is what the server does not accept.
 *
 * @param name - The name as typed
 * @param storageType - Local storage has rules of its own
 * @param parent - Path of the folder it is created in, which counts towards the length
 * @returns null if the name can be used
 */
export const getFolderNameProblem = (
  name: string,
  storageType?: 's3' | 'local',
  parent = '',
): FolderNameProblem | null => {
  // A null character, or half of a character pair
  if (name.includes('\0') || /\p{Surrogate}/u.test(name)) return 'unsupported';

  const parts = name.replace(/\/+$/, '').split('/');
  if (parts.some((part) => part === '')) return 'emptyPart';
  if (parts.some((part) => part === '.' || part === '..')) return 'relative';

  const path = folderPath(parent, name);
  if (storageType === 'local') {
    if (name.includes('\\')) return 'backslash';
    // Folders are made one level at a time, and the server checks each path on the way
    const levels = path.split('/').filter(Boolean);
    if (levels.some((_, depth) => decodesToTraversal(levels.slice(0, depth + 1).join('/')))) return 'encoded';
    // The longest file name of the usual file systems
    if (parts.some((part) => byteLength(part) > 255)) return 'tooLong';
  } else if (byteLength(`${path}/.s3keep`) > 1024) {
    // The longest key of S3. The folder is made by uploading this object.
    return 'tooLong';
  }

  return null;
};

/**
 * Validates S3 object (file/folder) names, see getFolderNameProblem
 *
 * @example
 * ```ts
 * validateS3ObjectName('folder/файл (1).txt'); // true
 * validateS3ObjectName(''); // false (empty)
 * validateS3ObjectName('../file.txt'); // false (relative)
 * ```
 */
export const validateS3ObjectName = (name: string, storageType?: 's3' | 'local'): boolean =>
  getFolderNameProblem(name, storageType) === null;

/**
 * Gets human-readable validation rules for S3 bucket names
 *
 * @returns Array of validation rule strings
 *
 * @example
 * ```tsx
 * const rules = getBucketNameRules();
 * return (
 *   <ul>
 *     {rules.map(rule => <li key={rule}>{rule}</li>)}
 *   </ul>
 * );
 * ```
 */
export const getBucketNameRules = (): string[] => [
  'buckets:createModal.rules.length',
  'buckets:createModal.rules.characters',
  'buckets:createModal.rules.startEnd',
  'buckets:createModal.rules.noPeriods',
  'buckets:createModal.rules.noIp',
  'buckets:createModal.rules.unique',
];

/**
 * Gets human-readable validation rules for S3 object names
 *
 * @returns Array of validation rule strings
 *
 * @example
 * ```tsx
 * const rules = getObjectNameRules();
 * return (
 *   <FormHelperText>
 *     <HelperText>
 *       <HelperTextItem>
 *         <ul>
 *           {rules.map(rule => <li key={rule}>{rule}</li>)}
 *         </ul>
 *       </HelperTextItem>
 *     </HelperText>
 *   </FormHelperText>
 * );
 * ```
 */
export const getObjectNameRules = (): string[] => [
  'Object names cannot be empty',
  'Object names cannot contain null characters',
  'Object names cannot be . or ..',
  'Object names should not start with ../',
];
