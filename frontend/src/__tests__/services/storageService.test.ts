import { TransferItem, TransferRequest, storageService } from '@app/services/storageService';

// Mock apiClient instead of raw axios - storageService uses apiClient, not axios directly
jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  },
  getAuthToken: jest.fn(() => null),
}));

// What the backend's routes are addressed with
// eslint-disable-next-line no-restricted-syntax
const urlSafe = (value: string) => Buffer.from(value).toString('base64url');

// Import the mocked apiClient
import apiClient from '@app/utils/apiClient';
const mockedApiClient = apiClient as jest.Mocked<typeof apiClient>;

describe('StorageService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Clear the locations cache to ensure tests are isolated
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (storageService as any).clearLocations();
  });

  describe('getLocations', () => {
    it('should fetch and normalize both S3 and local locations', async () => {
      const s3Buckets = {
        data: {
          buckets: [
            { Name: 'bucket1', Region: 'us-east-1', CreationDate: '2024-01-01' },
            { Name: 'bucket2', Region: 'us-west-2', CreationDate: '2024-01-02' },
          ],
        },
      };

      const localLocations = {
        data: {
          locations: [
            { id: 'local-0', name: 'Data Storage', type: 'local', available: true, path: '/mnt/data' },
            { id: 'local-1', name: 'Model Storage', type: 'local', available: false, path: '/mnt/models' },
          ],
        },
      };

      mockedApiClient.get.mockResolvedValueOnce(s3Buckets).mockResolvedValueOnce(localLocations);

      const { locations } = await storageService.getLocations();

      expect(mockedApiClient.get).toHaveBeenCalledTimes(2);
      expect(mockedApiClient.get).toHaveBeenCalledWith(`/buckets`);
      expect(mockedApiClient.get).toHaveBeenCalledWith(`/local/locations`);

      expect(locations).toHaveLength(4);

      // Check S3 locations
      expect(locations[0]).toEqual({
        id: 'bucket1',
        name: 'bucket1',
        type: 's3',
        available: true,
        region: 'us-east-1',
      });

      expect(locations[1]).toEqual({
        id: 'bucket2',
        name: 'bucket2',
        type: 's3',
        available: true,
        region: 'us-west-2',
      });

      // Check local locations
      expect(locations[2]).toEqual({
        id: 'local-0',
        name: 'Data Storage',
        type: 'local',
        available: true,
        path: '/mnt/data',
      });

      expect(locations[3]).toEqual({
        id: 'local-1',
        name: 'Model Storage',
        type: 'local',
        available: false,
        path: '/mnt/models',
      });
    });

    it('should return only S3 locations if local storage fails', async () => {
      const s3Buckets = {
        data: {
          buckets: [{ Name: 'bucket1', Region: 'us-east-1', CreationDate: '2024-01-01' }],
        },
      };

      mockedApiClient.get
        .mockResolvedValueOnce(s3Buckets)
        .mockRejectedValueOnce(new Error('Local storage unavailable'));

      const { locations } = await storageService.getLocations();

      expect(locations).toHaveLength(1);
      expect(locations[0]).toEqual({
        id: 'bucket1',
        name: 'bucket1',
        type: 's3',
        available: true,
        region: 'us-east-1',
      });
    });

    it('should return only local locations if S3 fails', async () => {
      const localLocations = {
        data: {
          locations: [{ id: 'local-0', name: 'Data Storage', type: 'local', available: true, path: '/mnt/data' }],
        },
      };

      mockedApiClient.get
        .mockRejectedValueOnce(new Error('S3 connection failed'))
        .mockResolvedValueOnce(localLocations);

      const { locations } = await storageService.getLocations();

      expect(locations).toHaveLength(1);
      expect(locations[0]).toEqual({
        id: 'local-0',
        name: 'Data Storage',
        type: 'local',
        available: true,
        path: '/mnt/data',
      });
    });

    it('should return empty array if both S3 and local storage fail', async () => {
      mockedApiClient.get
        .mockRejectedValueOnce(new Error('S3 connection failed'))
        .mockRejectedValueOnce(new Error('Local storage unavailable'));

      const { locations } = await storageService.getLocations();

      expect(locations).toHaveLength(0);
    });

    it('should log warnings when storage sources fail', async () => {
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();

      mockedApiClient.get.mockRejectedValueOnce(new Error('S3 error')).mockRejectedValueOnce(new Error('Local error'));

      await storageService.getLocations();

      expect(consoleWarnSpy).toHaveBeenCalledWith('S3 storage unavailable:', expect.anything());
      expect(consoleWarnSpy).toHaveBeenCalledWith('Local storage unavailable:', expect.anything());
      expect(consoleErrorSpy).toHaveBeenCalledWith('All storage sources failed to load');

      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    });
  });

  describe('listFiles', () => {
    beforeEach(() => {
      // Mock getLocation for all listFiles tests
      const s3Locations = {
        data: {
          buckets: [{ Name: 'bucket1', Region: 'us-east-1' }],
        },
      };

      const localLocations = {
        data: {
          locations: [{ id: 'local-0', name: 'Data Storage', type: 'local', available: true }],
        },
      };

      mockedApiClient.get.mockResolvedValueOnce(s3Locations).mockResolvedValueOnce(localLocations);
    });

    it('should list S3 files and normalize them', async () => {
      const s3Objects = {
        data: {
          objects: [
            { Key: 'file1.txt', Size: 1024, LastModified: '2024-01-01T00:00:00Z' },
            { Key: 'folder/', Size: 0, LastModified: '2024-01-02T00:00:00Z' },
          ],
          totalCount: 2,
        },
      };

      mockedApiClient.get.mockResolvedValueOnce(s3Objects);

      const result = await storageService.listFiles('bucket1', 'path/to/');

      // S3 uses base64-encoded path in URL
      const encodedPath = urlSafe('path/to/');
      expect(mockedApiClient.get).toHaveBeenCalledWith(`/objects/bucket1/${encodedPath}`, {
        params: { continuationToken: undefined, maxKeys: undefined, q: undefined, mode: undefined },
      });

      expect(result.files).toHaveLength(2);

      expect(result.files[0]).toEqual({
        name: 'file1.txt',
        path: 'file1.txt',
        type: 'file',
        size: 1024,
        modified: new Date('2024-01-01T00:00:00Z'),
      });

      expect(result.files[1]).toEqual({
        name: 'folder',
        path: 'folder/',
        type: 'directory',
        size: 0,
        modified: new Date('2024-01-02T00:00:00Z'),
      });
    });

    it('should not list the empty marker of a folder, but should list a .s3keep file with content', async () => {
      mockedApiClient.get.mockResolvedValueOnce({
        data: {
          objects: [
            { Key: 'new/.s3keep', Size: 0 },
            { Key: 'new/a.s3keep', Size: 0 },
          ],
          prefixes: [],
        },
      });
      const marked = await storageService.listFiles('bucket1', 'new/');
      expect(marked.files.map((f) => f.name)).toEqual(['a.s3keep']);
      expect(marked.totalCount).toBe(1);

      mockedApiClient.get.mockResolvedValueOnce({ data: { objects: [{ Key: '.s3keep', Size: 12 }] } });
      const written = await storageService.listFiles('bucket1', '');
      expect(written.files.map((f) => f.name)).toEqual(['.s3keep']);
    });

    it('should list local files and normalize them with base64-encoded path', async () => {
      const localFiles = {
        data: {
          files: [
            {
              name: 'file1.txt',
              path: 'path/to/file1.txt',
              type: 'file',
              size: 2048,
              modified: '2024-01-01T00:00:00Z',
            },
            {
              name: 'link',
              path: 'path/to/link',
              type: 'symlink',
              target: '../target',
            },
          ],
          totalCount: 2,
        },
      };

      // beforeEach already mocked locations, just add the files response
      mockedApiClient.get.mockResolvedValueOnce(localFiles);

      const result = await storageService.listFiles('local-0', 'path/to/');

      // Local storage requires base64-encoded paths
      const encodedPath = urlSafe('path/to/');
      expect(mockedApiClient.get).toHaveBeenCalledWith(`/local/files/local-0/${encodedPath}`, {
        params: { limit: undefined, offset: undefined, q: undefined, mode: undefined },
      });

      expect(result.files).toHaveLength(2);
      expect(result.totalCount).toBe(2);

      expect(result.files[0]).toEqual({
        name: 'file1.txt',
        path: 'path/to/file1.txt',
        type: 'file',
        size: 2048,
        modified: new Date('2024-01-01T00:00:00Z'),
        target: undefined,
      });

      expect(result.files[1]).toEqual({
        name: 'link',
        path: 'path/to/link',
        type: 'symlink',
        size: undefined,
        modified: undefined,
        target: '../target',
      });
    });

    it("leaves a folder's own marker object out of the folder", async () => {
      mockedApiClient.get.mockResolvedValueOnce({
        data: {
          objects: [
            { Key: 'm/', Size: 0 },
            { Key: 'm/a.txt', Size: 1 },
          ],
          prefixes: [{ Prefix: 'm/sub/' }],
        },
      });

      const result = await storageService.listFiles('bucket1', 'm/');

      expect(result.files.map((f) => f.path)).toEqual(['m/sub/', 'm/a.txt']);
      expect(result.totalCount).toBe(2);
    });

    it('should throw error if location not found', async () => {
      await expect(storageService.listFiles('nonexistent', '')).rejects.toThrow('Location not found: nonexistent');
    });
  });

  describe('uploadFile', () => {
    beforeEach(() => {
      const s3Locations = {
        data: {
          buckets: [{ Name: 'bucket1', Region: 'us-east-1' }],
        },
      };

      const localLocations = {
        data: {
          locations: [{ id: 'local-0', name: 'Data Storage', type: 'local', available: true }],
        },
      };

      mockedApiClient.get.mockResolvedValueOnce(s3Locations).mockResolvedValueOnce(localLocations);
    });

    it('should upload file to S3', async () => {
      mockedApiClient.post.mockResolvedValueOnce({ data: { message: 'Object uploaded successfully' } });

      const file = new File(['content'], 'test.txt', { type: 'text/plain' });

      await storageService.uploadFile('bucket1', 'path/to/test.txt', file);

      const encodedPath = urlSafe('path/to/test.txt');
      expect(mockedApiClient.post).toHaveBeenCalledWith(
        `/objects/upload/bucket1/${encodedPath}`,
        expect.any(FormData),
        {
          headers: {
            'Content-Type': 'multipart/form-data',
          },
        },
      );
    });

    it('should upload file to local storage with base64-encoded path', async () => {
      mockedApiClient.post.mockResolvedValueOnce({ data: { uploaded: true } });

      const file = new File(['content'], 'test.txt', { type: 'text/plain' });

      await storageService.uploadFile('local-0', 'path/to/test.txt', file);

      // Local storage requires base64-encoded paths
      const encodedPath = urlSafe('path/to/test.txt');
      expect(mockedApiClient.post).toHaveBeenCalledWith(`/local/files/local-0/${encodedPath}`, expect.any(FormData), {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      });
    });

    it.each(['bucket1', 'local-0'])(
      'treats an answer that does not confirm the upload to %s as a failure',
      async (id) => {
        // What a request that reached no route used to get: the web page, with status 200
        mockedApiClient.post.mockResolvedValueOnce({ status: 200, data: '<!doctype html><html></html>' });
        jest.spyOn(console, 'error').mockImplementationOnce(() => {});

        await expect(storageService.uploadFile(id, 'so?.txt', new File(['content'], 'so?.txt'))).rejects.toThrow(
          'may not have been stored',
        );
      },
    );
  });

  describe('deleteFile', () => {
    beforeEach(() => {
      const s3Locations = {
        data: {
          buckets: [{ Name: 'bucket1', Region: 'us-east-1' }],
        },
      };

      const localLocations = {
        data: {
          locations: [{ id: 'local-0', name: 'Data Storage', type: 'local', available: true }],
        },
      };

      mockedApiClient.get.mockResolvedValueOnce(s3Locations).mockResolvedValueOnce(localLocations);
    });

    it('should delete S3 file', async () => {
      mockedApiClient.delete.mockResolvedValueOnce({ data: { deleted: true } });

      await storageService.deleteFile('bucket1', 'path/to/file.txt');

      const encodedPath = urlSafe('path/to/file.txt');
      expect(mockedApiClient.delete).toHaveBeenCalledWith(`/objects/bucket1/${encodedPath}`);
    });

    it('should delete local file with base64-encoded path', async () => {
      mockedApiClient.delete.mockResolvedValueOnce({ data: { deleted: true } });

      await storageService.deleteFile('local-0', 'path/to/file.txt');

      // Local storage requires base64-encoded paths
      const encodedPath = urlSafe('path/to/file.txt');
      expect(mockedApiClient.delete).toHaveBeenCalledWith(`/local/files/local-0/${encodedPath}`);
    });
  });

  describe('createDirectory', () => {
    beforeEach(() => {
      const s3Locations = {
        data: {
          buckets: [{ Name: 'bucket1', Region: 'us-east-1' }],
        },
      };

      const localLocations = {
        data: {
          locations: [{ id: 'local-0', name: 'Data Storage', type: 'local', available: true }],
        },
      };

      mockedApiClient.get.mockResolvedValueOnce(s3Locations).mockResolvedValueOnce(localLocations);
    });

    it('asks the server to create an S3 folder, which never replaces an object', async () => {
      mockedApiClient.post.mockResolvedValueOnce({ data: { message: 'Folder created' } });

      await storageService.createDirectory('bucket1', 'path/to/folder');

      expect(mockedApiClient.post.mock.calls).toEqual([[`/objects/folder/bucket1/${urlSafe('path/to/folder')}`]]);
    });

    it('should create local directory with base64-encoded path', async () => {
      mockedApiClient.post.mockResolvedValueOnce({ data: { created: true } });

      await storageService.createDirectory('local-0', 'path/to/folder');

      // Local storage requires base64-encoded paths
      const encodedPath = urlSafe('path/to/folder');
      expect(mockedApiClient.post).toHaveBeenCalledWith(`/local/directories/local-0/${encodedPath}?exclusive=true`);
    });
  });

  describe('createDirectory below folders that do not exist yet', () => {
    it('creates local folders one level at a time', async () => {
      mockedApiClient.get.mockResolvedValueOnce({ data: { buckets: [] } }).mockResolvedValueOnce({
        data: { locations: [{ id: 'local-0', name: 'data', type: 'local', available: true }] },
      });
      mockedApiClient.post.mockResolvedValue({ data: { created: true } });

      await storageService.createDirectory('local-0', 'a/b/c');

      expect(mockedApiClient.post.mock.calls.map(([url]) => url)).toEqual(
        ['a', 'a/b', 'a/b/c'].map(
          (path) => `/local/directories/local-0/${urlSafe(path)}${path === 'a/b/c' ? '?exclusive=true' : ''}`,
        ),
      );
    });
  });

  describe('checkConflicts', () => {
    beforeEach(() => {
      // Mock getLocation for checkConflicts tests
      const s3Locations = {
        data: {
          buckets: [{ Name: 'src', Region: 'us-east-1' }],
        },
      };

      const localLocations = {
        data: {
          locations: [{ id: 'local-0', name: 'Data Storage', type: 'local', available: true }],
        },
      };

      mockedApiClient.get.mockResolvedValueOnce(s3Locations).mockResolvedValueOnce(localLocations);
    });

    it('should check for file conflicts', async () => {
      mockedApiClient.post.mockResolvedValueOnce({
        data: {
          conflicts: ['file1.txt', 'file2.txt'],
          nonConflicting: ['file3.txt'],
        },
      });

      const items: TransferItem[] = [
        { path: 'file1.txt', type: 'file' },
        { path: 'file2.txt', type: 'file' },
        { path: 'file3.txt', type: 'file' },
      ];

      const response = await storageService.checkConflicts('src', 'source/', items, 'local-0', 'dest/');

      expect(mockedApiClient.post).toHaveBeenCalledWith(`/transfer/check-conflicts`, {
        source: { type: 's3', locationId: 'src', path: 'source/' },
        destination: { type: 'local', locationId: 'local-0', path: 'dest/' },
        items,
      });

      expect(response.conflicts).toEqual(['file1.txt', 'file2.txt']);
      expect(response.nonConflicting).toEqual(['file3.txt']);
    });
  });

  describe('initiateTransfer', () => {
    it('should initiate cross-storage transfer', async () => {
      mockedApiClient.post.mockResolvedValueOnce({
        data: {
          jobId: 'job-123',
          sseUrl: '/api/transfer/progress/job-123',
        },
      });

      const request: TransferRequest = {
        source: { type: 's3' as const, locationId: 'bucket1', path: 'source/' },
        destination: { type: 'local' as const, locationId: 'local-0', path: 'dest/' },
        items: [
          { path: 'file1.txt', type: 'file' },
          { path: 'file2.txt', type: 'file' },
        ],
        conflictResolution: 'rename' as const,
      };

      const response = await storageService.initiateTransfer(request);

      expect(mockedApiClient.post).toHaveBeenCalledWith(`/transfer`, request);

      expect(response).toEqual({
        jobId: 'job-123',
        sseUrl: '/api/transfer/progress/job-123',
      });
    });
  });

  describe('cancelTransfer', () => {
    it('should cancel transfer job', async () => {
      mockedApiClient.delete.mockResolvedValueOnce({ data: { cancelled: true } });

      await storageService.cancelTransfer('job-123');

      expect(mockedApiClient.delete).toHaveBeenCalledWith(`/transfer/job-123`);
    });
  });

  describe('local links', () => {
    it('lists a link to a folder as a folder and leaves other links as links', async () => {
      mockedApiClient.get.mockReset();
      mockedApiClient.get.mockResolvedValueOnce({ data: { buckets: [] } });
      mockedApiClient.get.mockResolvedValueOnce({
        data: { locations: [{ id: 'local-0', name: 'Data', type: 'local', available: true }] },
      });
      mockedApiClient.get.mockResolvedValueOnce({
        data: {
          files: [
            { name: 'to-dir', path: 'to-dir', type: 'symlink', targetType: 'directory' },
            { name: 'to-file', path: 'to-file', type: 'symlink', targetType: 'file' },
            { name: 'broken', path: 'broken', type: 'symlink' },
          ],
        },
      });

      const { files } = await storageService.listFiles('local-0', '');

      expect(files.map((f) => f.type)).toEqual(['directory', 'symlink', 'symlink']);
      expect(files.map((f) => f.isLink)).toEqual([true, undefined, undefined]);
    });
  });

  it('does not wait a second time limit right after one has run out, but asks again on request', async () => {
    storageService.clearLocations();
    mockedApiClient.get.mockReset();
    mockedApiClient.get.mockImplementation((url: string) =>
      url === '/buckets'
        ? Promise.reject(Object.assign(new Error('timeout of 20000ms exceeded'), { code: 'ECONNABORTED' }))
        : Promise.resolve({ data: { locations: [] } }),
    );
    const asked = () => mockedApiClient.get.mock.calls.filter(([url]) => url === '/buckets').length;

    await storageService.getLocations();
    expect((await storageService.getLocations()).s3Status.success).toBe(false);
    expect(asked()).toBe(1);
    await storageService.refreshLocations();
    expect(asked()).toBe(2);
  });

  describe('an answer to a question asked before the cache was cleared', () => {
    const buckets = (name: string) => ({ data: { buckets: [{ Name: name }] } });
    let settle!: { resolve: (value: unknown) => void; reject: (reason: unknown) => void };

    const ask = () => {
      storageService.clearLocations();
      mockedApiClient.get.mockReset();
      let first = true;
      mockedApiClient.get.mockImplementation((url: string) => {
        if (url !== '/buckets') return Promise.resolve({ data: { locations: [] } });
        if (!first) return Promise.resolve(buckets('new'));
        first = false;
        return new Promise((resolve, reject) => (settle = { resolve, reject }));
      });
      return storageService.getLocations();
    };
    const names = async () => (await storageService.getLocations()).locations.map((location) => location.name);

    it('is not used, and does not replace the newer list', async () => {
      const old = ask();
      storageService.clearLocations();
      expect(await names()).toEqual(['new']);
      settle.resolve(buckets('old'));
      expect((await old).locations.map((location) => location.name)).toEqual(['new']);
      expect(await names()).toEqual(['new']);
    });

    it('is not remembered when it ran out of time', async () => {
      const old = ask();
      storageService.clearLocations();
      settle.reject(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));
      expect((await old).s3Status.success).toBe(true);
      expect(await names()).toEqual(['new']);
    });

    it('is not asked again when the session has expired, which clears the cache itself', async () => {
      storageService.clearLocations();
      mockedApiClient.get.mockReset();
      mockedApiClient.get.mockImplementation((url: string) => {
        // Ends the test instead of running on for good
        if (mockedApiClient.get.mock.calls.length > 20)
          return Promise.resolve({ data: { buckets: [], locations: [] } });
        storageService.clearLocations();
        return Promise.reject(Object.assign(new Error(url), { response: { status: 401 } }));
      });

      const { s3Status, localStatus } = await storageService.getLocations();

      expect([s3Status.success, localStatus.success]).toEqual([false, false]);
      expect(mockedApiClient.get).toHaveBeenCalledTimes(2);
    });
  });
});
