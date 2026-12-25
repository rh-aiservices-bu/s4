/**
 * Routes that need a name refuse an empty one, and a segment that is not base64.
 * Real requests go to a fake S3 server and to a temporary local storage location.
 */
import http from 'http';
import { AddressInfo } from 'net';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import objectsRoutes from '../../../../routes/api/objects';
import localRoutes from '../../../../routes/api/local';
import { updateLocalStoragePaths, updateS3Config } from '../../../../utils/config';

jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/rateLimit', () => ({
  checkRateLimit: jest.fn().mockReturnValue(false),
  getRateLimitResetTime: jest.fn().mockReturnValue(0),
}));

let received: string[] = [];

const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const [url, query = ''] = (req.url as string).split('?');
    received.push(`${req.method} ${decodeURIComponent(url)}`);
    res.setHeader('ETag', '"etag"');
    if (query.includes('list-type=2')) {
      res.end('<ListBucketResult><Contents><Key>keep</Key></Contents></ListBucketResult>');
    } else if (query.startsWith('delete')) {
      res.end('<DeleteResult/>');
    } else {
      res.end('data');
    }
  });
});

/** Segments that hold no name: empty, or not base64 */
const UNUSABLE = ['', '!!!!', '%20', '====', 'a', '@@@@', 'a.txt', 'YQ=', 'YWJj!'];

const form = {
  headers: { 'content-type': 'multipart/form-data; boundary=x' },
  payload: '--x\r\nContent-Disposition: form-data; name="file"; filename="f.txt"\r\n\r\ndata\r\n--x--\r\n',
};

describe('empty and undecodable names', () => {
  let app: FastifyInstance;
  let root: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    updateS3Config('test', 'test', 'us-east-1', `http://127.0.0.1:${port}`, '');
    app = Fastify();
    await app.register(multipart);
    await app.register(objectsRoutes, { prefix: '/objects' });
    await app.register(localRoutes, { prefix: '/local' });
  });

  afterAll(async () => {
    await app.close();
    server.closeAllConnections();
    server.close();
  });

  beforeEach(async () => {
    received = [];
    root = await fs.mkdtemp(path.join(os.tmpdir(), 's4-names-'));
    await fs.writeFile(path.join(root, 'keep.txt'), 'keep');
    updateLocalStoragePaths([root]);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  describe.each(UNUSABLE)('the segment "%s"', (segment) => {
    it.each([
      ['DELETE', ''],
      ['GET', 'view/'],
      ['GET', 'download/'],
      ['GET', 'metadata/'],
      ['GET', 'tags/'],
      ['PUT', 'tags/'],
      ['DELETE', 'tags/'],
      ['POST', 'upload/'],
    ] as const)('is refused by %s %s', async (method, route) => {
      const response = await app.inject({
        method,
        url: `/objects/${route}bucket/${segment}`,
        ...(method === 'POST' ? form : method === 'PUT' ? { payload: { tags: [] } } : {}),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe('InvalidObjectName');
      expect(received).toEqual([]);
    });

    it.each([
      ['DELETE', 'files'],
      ['GET', 'view'],
      ['GET', 'download'],
      ['POST', 'files'],
    ] as const)('is refused by local %s %s', async (method, route) => {
      const response = await app.inject({
        method,
        url: `/local/${route}/local-0/${segment}`,
        ...(method === 'POST' ? form : {}),
      });

      expect(response.statusCode).toBe(400);
      expect(await fs.readdir(root)).toEqual(['keep.txt']);
    });
  });

  // Each of these names the location itself
  it.each(['.', './', 'a/..'])('does not delete a whole local location named "%s"', async (name) => {
    const response = await app.inject({
      method: 'DELETE',
      url: `/local/files/local-0/${Buffer.from(name).toString('base64')}`,
    });

    expect(response.statusCode).toBe(400);
    expect(await fs.readdir(root)).toEqual(['keep.txt']);
  });

  it.each([
    ['standard, padded', 'Pj4+Pw==', '>>>?'],
    ['standard, unpadded', 'Pj4+Pw', '>>>?'],
    ['URL-safe, padded', 'Pj4-Pw==', '>>>?'],
    ['URL-safe, unpadded', 'Pj4-Pw', '>>>?'],
    ['with a slash', 'YT8/', 'a??'],
    ['URL-safe underscore', 'YT8_', 'a??'],
  ])('accepts base64 that is %s', async (_label, segment, key) => {
    const response = await app.inject({
      method: 'GET',
      url: `/objects/view/bucket/${encodeURIComponent(segment)}`,
    });

    expect(response.statusCode).toBe(200);
    expect(received).toEqual([`GET /bucket/${key}`]);
  });

  it('still lists the root of a local location', async () => {
    const response = await app.inject({ method: 'GET', url: '/local/files/local-0/' });

    expect(response.statusCode).toBe(200);
    expect(response.json().files).toHaveLength(1);
  });
});
