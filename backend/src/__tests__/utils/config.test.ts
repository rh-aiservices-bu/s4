import { inspect } from 'util';
import {
  getLocalStoragePaths,
  getMaxFileSizeGB,
  getMaxFileSizeBytes,
  updateLocalStoragePaths,
  updateMaxFileSizeGB,
  isFileSizeValid,
  formatFileSize,
  getMaxConcurrentTransfers,
  getS3Config,
  updateS3Config,
  getHFConfig,
  updateHFConfig,
  getProxyConfig,
  updateProxyConfig,
  updateMaxConcurrentTransfers,
  isMd5Available,
  isLocalRgwEndpoint,
} from '../../utils/config';

describe('Configuration', () => {
  describe('Local Storage Paths', () => {
    it('should return empty array when LOCAL_STORAGE_PATHS not set', () => {
      const paths = getLocalStoragePaths();
      expect(paths).toEqual([]);
    });

    it('should parse comma-separated paths from environment', () => {
      const originalValue = process.env.LOCAL_STORAGE_PATHS;
      process.env.LOCAL_STORAGE_PATHS = '/path1,/path2,/path3';

      // Re-import to pick up new env var
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getLocalStoragePaths: getPathsFresh } = require('../../utils/config');

      const paths = getPathsFresh();
      expect(paths).toEqual(['/path1', '/path2', '/path3']);

      process.env.LOCAL_STORAGE_PATHS = originalValue;
      jest.resetModules();
    });

    it('should trim whitespace from paths', () => {
      const originalValue = process.env.LOCAL_STORAGE_PATHS;
      process.env.LOCAL_STORAGE_PATHS = ' /path1 , /path2 , /path3 ';

      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getLocalStoragePaths: getPathsFresh } = require('../../utils/config');

      const paths = getPathsFresh();
      expect(paths).toEqual(['/path1', '/path2', '/path3']);

      process.env.LOCAL_STORAGE_PATHS = originalValue;
      jest.resetModules();
    });

    it('should filter out empty paths', () => {
      updateLocalStoragePaths(['/path1', '', '/path2', '   ']);
      const paths = getLocalStoragePaths();
      expect(paths).toEqual(['/path1', '/path2']);
    });

    it('should update paths at runtime', () => {
      updateLocalStoragePaths(['/new/path1', '/new/path2']);
      const paths = getLocalStoragePaths();
      expect(paths).toEqual(['/new/path1', '/new/path2']);
    });

    it('should return copy to prevent mutation', () => {
      updateLocalStoragePaths(['/path1', '/path2']);
      const paths1 = getLocalStoragePaths();
      paths1.push('/path3');
      const paths2 = getLocalStoragePaths();
      expect(paths2).toEqual(['/path1', '/path2']);
    });

    it('should handle empty array gracefully', () => {
      updateLocalStoragePaths([]);
      const paths = getLocalStoragePaths();
      expect(paths).toEqual([]);
    });

    it('should return copy of empty array to prevent mutation', () => {
      updateLocalStoragePaths([]);
      const paths1 = getLocalStoragePaths();
      paths1.push('/new/path');
      const paths2 = getLocalStoragePaths();
      expect(paths2).toEqual([]);
    });
  });

  describe('Max File Size', () => {
    it('should return default 20GB when MAX_FILE_SIZE_GB not set', () => {
      const sizeGB = getMaxFileSizeGB();
      expect(sizeGB).toBe(20);
    });

    it('should parse MAX_FILE_SIZE_GB from environment', () => {
      const originalValue = process.env.MAX_FILE_SIZE_GB;
      process.env.MAX_FILE_SIZE_GB = '50';

      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getMaxFileSizeGB: getSizeFresh } = require('../../utils/config');

      expect(getSizeFresh()).toBe(50);

      process.env.MAX_FILE_SIZE_GB = originalValue;
      jest.resetModules();
    });

    it('should convert GB to bytes correctly', () => {
      updateMaxFileSizeGB(1);
      const bytes = getMaxFileSizeBytes();
      expect(bytes).toBe(1 * 1024 * 1024 * 1024);
    });

    it('should update max file size at runtime', () => {
      updateMaxFileSizeGB(100);
      expect(getMaxFileSizeGB()).toBe(100);
    });

    it('should throw error for invalid file size', () => {
      expect(() => updateMaxFileSizeGB(-1)).toThrow();
      expect(() => updateMaxFileSizeGB(0)).toThrow();
      expect(() => updateMaxFileSizeGB(NaN)).toThrow();
    });
  });

  describe('File Size Validation', () => {
    beforeEach(() => {
      updateMaxFileSizeGB(1); // 1GB limit for testing
    });

    it('should validate file size within limit', () => {
      const halfGB = 0.5 * 1024 * 1024 * 1024;
      expect(isFileSizeValid(halfGB)).toBe(true);
    });

    it('should reject file size over limit', () => {
      const twoGB = 2 * 1024 * 1024 * 1024;
      expect(isFileSizeValid(twoGB)).toBe(false);
    });

    it('should accept file size exactly at limit', () => {
      const oneGB = 1 * 1024 * 1024 * 1024;
      expect(isFileSizeValid(oneGB)).toBe(true);
    });
  });

  describe('File Size Formatting', () => {
    it('should format GB correctly', () => {
      const size = 2.5 * 1024 * 1024 * 1024;
      expect(formatFileSize(size)).toBe('2.50 GB');
    });

    it('should format MB correctly', () => {
      const size = 512 * 1024 * 1024;
      expect(formatFileSize(size)).toBe('512.00 MB');
    });

    it('should format KB correctly', () => {
      const size = 256 * 1024;
      expect(formatFileSize(size)).toBe('256.00 KB');
    });

    it('should format small sizes in KB', () => {
      const size = 1500;
      expect(formatFileSize(size)).toMatch(/KB$/);
    });
  });

  describe('Max Concurrent Transfers', () => {
    it('should return value from environment variable', () => {
      const limit = getMaxConcurrentTransfers();
      // The value will be whatever was set at initialization (default: 2)
      expect(typeof limit).toBe('number');
    });

    it('should update max concurrent transfers at runtime', () => {
      updateMaxConcurrentTransfers(10);
      expect(getMaxConcurrentTransfers()).toBe(10);
      // Reset to default
      updateMaxConcurrentTransfers(2);
    });
  });

  describe('S3 Configuration', () => {
    it('should get S3 configuration', () => {
      const config = getS3Config();
      expect(config).toHaveProperty('accessKeyId');
      expect(config).toHaveProperty('secretAccessKey');
      expect(config).toHaveProperty('region');
      expect(config).toHaveProperty('endpoint');
      expect(config).toHaveProperty('defaultBucket');
      expect(config).toHaveProperty('s3Client');
    });

    it('should update S3 configuration', () => {
      updateS3Config('newKeyId', 'newSecret', 'us-west-2', 'https://new-endpoint.com', 'new-bucket');
      const config = getS3Config();
      expect(config.accessKeyId).toBe('newKeyId');
      expect(config.secretAccessKey).toBe('newSecret');
      expect(config.region).toBe('us-west-2');
      expect(config.endpoint).toBe('https://new-endpoint.com');
      expect(config.defaultBucket).toBe('new-bucket');
    });
  });

  describe('SNS client', () => {
    const settingsOf = async () => {
      const { snsClient, s3Client } = getS3Config();
      return {
        endpoint: await snsClient.config.endpoint(),
        region: await snsClient.config.region(),
        credentials: await snsClient.config.credentials(),
        sharesHandler: snsClient.config.requestHandler === s3Client.config.requestHandler,
      };
    };

    it('should follow updateS3Config', async () => {
      updateS3Config('snsKey', 'snsSecret', 'eu-west-1', 'http://sns.example.com:9000', '');

      expect(await settingsOf()).toMatchObject({
        endpoint: { hostname: 'sns.example.com', port: 9000 },
        region: 'eu-west-1',
        credentials: { accessKeyId: 'snsKey', secretAccessKey: 'snsSecret' },
        sharesHandler: true,
      });
    });

    it('should be rebuilt with the S3 client when the proxy changes', async () => {
      const before = getS3Config().snsClient;

      updateProxyConfig('', '');

      expect(getS3Config().snsClient).not.toBe(before);
      expect((await settingsOf()).sharesHandler).toBe(true);
    });
  });

  describe('isLocalRgwEndpoint', () => {
    it.each([
      'http://localhost:7480',
      'http://localhost:7480/',
      'HTTP://LocalHost:7480',
      'http://127.0.0.1:7480',
      'http://127.8.9.10:7480',
      'http://[::1]:7480',
    ])('should accept %s', (url) => {
      expect(isLocalRgwEndpoint(url)).toBe(true);
    });

    it.each([
      'https://localhost:7480',
      'http://localhost',
      'http://localhost:9000',
      'http://s4:7480',
      'http://s4.svc.cluster.local:7480',
      'http://10.0.0.1:7480',
      'http://127.0.0.1.example.com:7480',
      'http://localhost.example.com:7480',
      'http://[::2]:7480',
      'http://user:pw@localhost:7480',
      'http://localhost:7480/path',
      'http://localhost:7480?x=1',
      'localhost:7480',
      'not a url',
      '',
    ])('should reject "%s"', (url) => {
      expect(isLocalRgwEndpoint(url)).toBe(false);
    });
  });

  describe('HuggingFace Configuration', () => {
    it('should get HF token', () => {
      const token = getHFConfig();
      expect(typeof token).toBe('string');
    });

    it('should update HF token', () => {
      updateHFConfig('hf_newtesttoken');
      expect(getHFConfig()).toBe('hf_newtesttoken');
    });
  });

  describe('Proxy Configuration', () => {
    it('should get proxy configuration', () => {
      const config = getProxyConfig();
      expect(config).toHaveProperty('httpProxy');
      expect(config).toHaveProperty('httpsProxy');
    });

    it('should update proxy configuration', () => {
      updateProxyConfig('http://proxy1:3128', 'http://proxy2:3128');
      const config = getProxyConfig();
      expect(config.httpProxy).toBe('http://proxy1:3128');
      expect(config.httpsProxy).toBe('http://proxy2:3128');
    });
  });

  describe('MD5 capability probe', () => {
    const unsupportedError = () =>
      Object.assign(new Error('error:0308010C:digital envelope routines::unsupported'), {
        code: 'ERR_OSSL_EVP_UNSUPPORTED',
      });

    const countContentMd5Warns = (calls: unknown[][]): number =>
      calls.filter((args) => args.some((arg) => String(arg).includes('Content-MD5'))).length;

    class WorkingMd5 {
      update(_data: string | Uint8Array): void {
        // A working hasher accepts input without throwing.
      }
    }

    class ThrowingConstructorMd5 {
      constructor() {
        throw unsupportedError();
      }

      update(_data: string | Uint8Array): void {
        // Never reached: construction fails first.
      }
    }

    class ThrowingUpdateMd5 {
      update(_data: string | Uint8Array): void {
        throw unsupportedError();
      }
    }

    it('should report MD5 available when the hasher can be constructed and updated', () => {
      expect(isMd5Available(WorkingMd5)).toBe(true);
    });

    it('should report MD5 unavailable without throwing when the hasher constructor throws', () => {
      expect(() => isMd5Available(ThrowingConstructorMd5)).not.toThrow();
      expect(isMd5Available(ThrowingConstructorMd5)).toBe(false);
    });

    it('should report MD5 unavailable without throwing when update throws', () => {
      expect(() => isMd5Available(ThrowingUpdateMd5)).not.toThrow();
      expect(isMd5Available(ThrowingUpdateMd5)).toBe(false);
    });

    it('should install the Content-MD5 middleware when the client hasher works', () => {
      updateS3Config('k', 's', 'us-east-1', 'http://localhost:7480', '');
      const { s3Client } = getS3Config();

      expect(isMd5Available(s3Client.config.md5)).toBe(true);
      const names: string[] = s3Client.middlewareStack.identify();
      expect(names.some((name: string) => name.startsWith('applyMd5BodyChecksumMiddleware'))).toBe(true);
    });

    it('should skip the Content-MD5 middleware and warn once when the client hasher cannot be constructed', () => {
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation();

      try {
        // The SDK picks its MD5 hasher at load time from this module; forcing it to throw
        // reproduces a runtime where no MD5 implementation can be constructed at all.
        jest.doMock('@smithy/core/checksum', () => {
          const actual = jest.requireActual('@smithy/core/checksum');
          class ThrowingMd5 {
            constructor() {
              throw unsupportedError();
            }
          }
          return { ...actual, Md5: ThrowingMd5 };
        });
        jest.resetModules();

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fresh = require('../../utils/config');

        expect(fresh.isMd5Available(fresh.getS3Config().s3Client.config.md5)).toBe(false);
        const names: string[] = fresh.getS3Config().s3Client.middlewareStack.identify();
        expect(names.some((name: string) => name.startsWith('applyMd5BodyChecksumMiddleware'))).toBe(false);

        // Count only this warn: unrelated startup warnings are not ours.
        expect(countContentMd5Warns(consoleWarnSpy.mock.calls)).toBe(1);
        expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringMatching(/Content-MD5/));

        fresh.updateS3Config('k2', 's2', 'us-east-1', 'http://localhost:7480', '');
        expect(countContentMd5Warns(consoleWarnSpy.mock.calls)).toBe(1);
      } finally {
        jest.dontMock('@smithy/core/checksum');
        jest.resetModules();
        consoleWarnSpy.mockRestore();
      }
    });
  });

  describe('Environment variable parsing edge cases', () => {
    it('should handle invalid MAX_FILE_SIZE_GB', () => {
      const originalValue = process.env.MAX_FILE_SIZE_GB;
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation();

      process.env.MAX_FILE_SIZE_GB = 'invalid';
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getMaxFileSizeGB: getSizeFresh } = require('../../utils/config');

      expect(getSizeFresh()).toBe(20);
      expect(consoleWarnSpy).toHaveBeenCalled();

      consoleWarnSpy.mockRestore();
      process.env.MAX_FILE_SIZE_GB = originalValue;
      jest.resetModules();
    });

    it('should handle negative MAX_FILE_SIZE_GB', () => {
      const originalValue = process.env.MAX_FILE_SIZE_GB;
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation();

      process.env.MAX_FILE_SIZE_GB = '-5';
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getMaxFileSizeGB: getSizeFresh } = require('../../utils/config');

      expect(getSizeFresh()).toBe(20);
      expect(consoleWarnSpy).toHaveBeenCalled();

      consoleWarnSpy.mockRestore();
      process.env.MAX_FILE_SIZE_GB = originalValue;
      jest.resetModules();
    });

    it('should filter empty paths from LOCAL_STORAGE_PATHS environment', () => {
      const originalValue = process.env.LOCAL_STORAGE_PATHS;
      process.env.LOCAL_STORAGE_PATHS = '/path1,,/path2,  ,/path3';

      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getLocalStoragePaths: getPathsFresh } = require('../../utils/config');

      const paths = getPathsFresh();
      expect(paths).toEqual(['/path1', '/path2', '/path3']);

      process.env.LOCAL_STORAGE_PATHS = originalValue;
      jest.resetModules();
    });
  });

  describe('Invalid proxy URL', () => {
    it('does not write the URL, which may hold a password, to the log', () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      // A NO_PROXY of the shell would keep the proxy agent from being created
      const { no_proxy, NO_PROXY } = process.env;
      delete process.env.no_proxy;
      delete process.env.NO_PROXY;
      try {
        updateProxyConfig('http://user:http-pw@[bad', 'http://user:https-pw@[bad');
        updateS3Config('key', 'secret', 'us-east-1', 'http://s3.example.test', '');
        expect(spy).toHaveBeenCalled();
        // util.inspect, unlike JSON.stringify, shows the `input` property of a URL error
        expect(inspect(spy.mock.calls, { depth: null })).not.toMatch(/http-pw|https-pw/);
      } finally {
        updateProxyConfig('', '');
        spy.mockRestore();
        Object.assign(process.env, { ...(no_proxy && { no_proxy }), ...(NO_PROXY && { NO_PROXY }) });
      }
    });
  });
});
