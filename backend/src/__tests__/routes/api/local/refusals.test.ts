import { describe, it, expect, jest } from '@jest/globals';
import Fastify from 'fastify';

jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/localStorage', () => ({
  ...(jest.requireActual('../../../../utils/localStorage') as object),
  validatePath: jest.fn(async () => '/srv/secret/location/x'),
  listDirectory: jest.fn(),
}));

import localRoutes from '../../../../routes/api/local';
import { listDirectory, PermissionError, StorageError } from '../../../../utils/localStorage';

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
