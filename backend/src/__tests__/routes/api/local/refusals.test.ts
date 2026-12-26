import { describe, it, expect, jest } from '@jest/globals';
import Fastify from 'fastify';
import { promises as fs } from 'fs';

jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/localStorage', () => ({
  ...(jest.requireActual('../../../../utils/localStorage') as object),
  validatePath: jest.fn(async () => '/srv/secret/location/x'),
  listDirectory: jest.fn(),
}));

import localRoutes from '../../../../routes/api/local';
import { TransferQueue } from '../../../../utils/transferQueue';
import { createDirectory, listDirectory, PermissionError, StorageError } from '../../../../utils/localStorage';
import { fileSystemRefusal } from '../../../../utils/fileSystemRefusals';

const fsError = (code: string) =>
  Object.assign(new Error(`${code}: refused, open '/srv/secret/location/.s4-upload-1.tmp'`), { code });

describe('what the file system refuses', () => {
  it.each([
    [fsError('EROFS'), 403, 'ReadOnlyLocation'],
    [
      new StorageError("Failed to delete: EROFS: read-only file system, unlink '/srv/secret/location/x'"),
      403,
      'ReadOnlyLocation',
    ],
    [fsError('EACCES'), 403, 'Permission Denied'],
    [new PermissionError('Permission denied: /srv/secret/location/x'), 403, 'Permission Denied'],
    [fsError('ENOSPC'), 507, 'Insufficient Storage'],
    [new StorageError('Disk full'), 507, 'Insufficient Storage'],
  ])('answers %s without paths of the server', async (error, status, name) => {
    const app = Fastify();
    await app.register(localRoutes);
    (listDirectory as jest.Mock<() => Promise<never>>).mockRejectedValueOnce(error as never);

    const response = await app.inject({ method: 'GET', url: '/files/local-0/' });

    expect(response.statusCode).toBe(status);
    expect(response.json().error).toBe(name);
    expect(response.payload).not.toMatch(/srv|tmp/);
    await app.close();
  });
});

describe('a folder that cannot be made', () => {
  it.each([
    ['EROFS', 'ReadOnlyLocation'],
    ['ENOSPC', 'Insufficient Storage'],
  ])('says why for %s, where a recursive mkdir only says ENOENT', async (code, name) => {
    const mkdir = jest.spyOn(fs, 'mkdir').mockImplementation(async (_path, options) => {
      throw fsError((options as { recursive?: boolean } | undefined)?.recursive ? 'ENOENT' : code);
    });

    const error = await createDirectory('/srv/secret/location/new').catch((reason) => reason);
    mkdir.mockRestore();

    expect(fileSystemRefusal(error)?.error).toBe(name);
  });
});

describe('the errors of the files of a job', () => {
  it.each([
    [new PermissionError('Permission denied: /srv/secret/location/x'), 'no permission'],
    [fsError('ENOSPC'), 'Disk full'],
    [new StorageError('Failed to create directory: EROFS: read-only file system, mkdir /srv/x'), 'read-only'],
  ])('words %s as the other answers do', async (error, words) => {
    const queue = new TransferQueue(1);
    const jobId = queue.queueJob('cross-storage', [{ sourcePath: 'a', destinationPath: 'b', size: 1 }], () =>
      Promise.reject(error),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(queue.getJob(jobId)!.files[0].error).toContain(words);
    expect(queue.getJob(jobId)!.files[0].error).not.toContain('srv');
  });
});
