/** What the file system refuses is answered without its message, which holds paths of the server */
import { HttpStatus } from './httpStatus';

interface Refusal {
  status: number;
  error: string;
  message: string;
}

const fileSystemRefusals: Record<string, Refusal> = {
  EROFS: { status: HttpStatus.FORBIDDEN, error: 'ReadOnlyLocation', message: 'This storage location is read-only' },
  EACCES: {
    status: HttpStatus.FORBIDDEN,
    error: 'Permission Denied',
    message: 'The server has no permission to do this: check the permissions of the storage location',
  },
  ENOSPC: { status: HttpStatus.INSUFFICIENT_STORAGE, error: 'Insufficient Storage', message: 'Disk full' },
};
fileSystemRefusals.EPERM = fileSystemRefusals.EACCES;
fileSystemRefusals.EDQUOT = fileSystemRefusals.ENOSPC;

/** The refusal behind an error, also one that localStorage has wrapped in an error of its own */
export const fileSystemRefusal = (error: unknown): Refusal | undefined => {
  const { code: ownCode, name, message = '' } = (error ?? {}) as { code?: string; name?: string; message?: string };
  let code = ownCode;
  if (name === 'PermissionError') code = 'EACCES';
  if (name === 'StorageError') {
    code =
      message === 'Disk full' ? 'ENOSPC' : /^Failed to [^:]+: (EROFS|EACCES|EPERM|ENOSPC|EDQUOT)\b/.exec(message)?.[1];
  }
  return fileSystemRefusals[code ?? ''];
};
