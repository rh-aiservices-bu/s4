/**
 * Object keys that are exactly `.` or `..` are refused as invalid. Real requests go
 * through the routes and the real S3 client to a fake server that records them.
 */
import http from 'http';
import { AddressInfo } from 'net';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import {
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import objectsRoutes from '../../../../routes/api/objects';
import transferRoutes from '../../../../routes/api/transfer';
import bucketRoutes from '../../../../routes/api/buckets';
import { getS3Config, updateS3Config } from '../../../../utils/config';

jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/rateLimit', () => ({
  checkRateLimit: jest.fn().mockReturnValue(false),
  getRateLimitResetTime: jest.fn().mockReturnValue(0),
}));

/** Every request received, as "METHOD /bucket/key" with the key decoded */
let received: string[] = [];
/** The keys named in bulk delete bodies */
let bulkDeleted: string[] = [];
/** What a listing returns */
let listed: string[] = [];

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const [path, query = ''] = (req.url as string).split('?');
    received.push(`${req.method} ${decodeURIComponent(path)}`);
    res.setHeader('ETag', '"etag"');
    if (query.includes('list-type=2')) {
      res.end(
        `<ListBucketResult>${listed.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`,
      );
    } else if (query.startsWith('delete')) {
      const body = Buffer.concat(chunks).toString();
      bulkDeleted.push(...[...body.matchAll(/<Key>(.*?)<\/Key>/g)].map((m) => m[1]));
      res.end('<DeleteResult/>');
    } else if (req.method === 'DELETE') {
      res.writeHead(204).end();
    } else {
      res.end('data');
    }
  });
});

const encode = (key: string) => encodeURIComponent(Buffer.from(key).toString('base64'));

const INVALID = ['.', '..'];
const VALID = ['../', './', 'a/..', 'a/.', '..a', '...', '/..'];

describe('object names that are relative path segments', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    updateS3Config('test', 'test', 'us-east-1', `http://127.0.0.1:${port}`, '');
    app = Fastify();
    await app.register(multipart);
    await app.register(objectsRoutes, { prefix: '/objects' });
    await app.register(transferRoutes, { prefix: '/transfer' });
    await app.register(bucketRoutes, { prefix: '/buckets' });
  });

  afterAll(async () => {
    await app.close();
    server.closeAllConnections();
    server.close();
  });

  beforeEach(() => {
    received = [];
    bulkDeleted = [];
    listed = [];
  });

  const upload = (key: string) =>
    app.inject({
      method: 'POST',
      url: `/objects/upload/bucket/${encode(key)}`,
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      payload: '--x\r\nContent-Disposition: form-data; name="file"; filename="f"\r\n\r\ndata\r\n--x--\r\n',
    });

  const transfer = (source: string, destination: string, item: string, conflictResolution = 'overwrite') =>
    app.inject({
      method: 'POST',
      url: '/transfer',
      payload: {
        source: { type: 's3', locationId: 'src', path: source },
        destination: { type: 's3', locationId: 'dst', path: destination },
        items: [{ path: item, type: 'file' }],
        conflictResolution,
      },
    });

  describe.each(INVALID)('the key "%s"', (key) => {
    it.each([
      ['GET', 'view'],
      ['GET', 'download'],
      ['GET', 'metadata'],
      ['GET', 'tags'],
      ['DELETE', 'tags'],
    ] as const)('is refused by %s %s', async (method, route) => {
      const response = await app.inject({ method, url: `/objects/${route}/bucket/${encode(key)}` });

      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe('RelativeObjectName');
      expect(received).toEqual([]);
    });

    it('is refused when setting tags, uploading and deleting', async () => {
      const responses = [
        await app.inject({ method: 'PUT', url: `/objects/tags/bucket/${encode(key)}`, payload: { tags: [] } }),
        await upload(key),
        await app.inject({ method: 'DELETE', url: `/objects/bucket/${encode(key)}` }),
      ];

      for (const response of responses) {
        expect(response.statusCode).toBe(400);
        expect(response.json().error).toBe('RelativeObjectName');
      }
      expect(received).toEqual([]);
    });

    it('is refused by the S3 client itself', async () => {
      const { s3Client } = getS3Config();
      const target = { Bucket: 'bucket', Key: key };
      const sends = [
        () => s3Client.send(new PutObjectCommand({ ...target, Body: 'data' })),
        () => s3Client.send(new CreateMultipartUploadCommand(target)),
        () => new Upload({ client: s3Client, params: { ...target, Body: Buffer.alloc(6 * 1024 * 1024) } }).done(),
        () => s3Client.send(new CopyObjectCommand({ ...target, CopySource: 'bucket/file' })),
        () => s3Client.send(new CopyObjectCommand({ Bucket: 'bucket', Key: 'file', CopySource: `bucket/${key}` })),
        () => s3Client.send(new DeleteObjectsCommand({ Bucket: 'bucket', Delete: { Objects: [{ Key: key }] } })),
      ];

      for (const send of sends) {
        await expect(send()).rejects.toMatchObject({ name: 'RelativeObjectName' });
      }
      expect(received).toEqual([]);
    });

    it.each(['overwrite', 'skip', 'rename'])('is refused as a transfer source (%s)', async (resolution) => {
      const response = await transfer('', 'folder', key, resolution);

      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe('RelativeObjectName');
      expect(received).toEqual([]);
    });
  });

  it.each([
    ['item alone', '', 'a/..'],
    ['prefix and name', 'a', 'b/../..'],
  ])('refuses a transfer whose joined key is "." (%s)', async (_label, path, item) => {
    const response = await transfer(path, '', item);

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('RelativeObjectName');
    // Only the size lookup of the longer, valid source key may have gone out
    expect(received.filter((r) => !r.startsWith('HEAD /src/a/'))).toEqual([]);
  });

  it('refuses a whole folder deletion if the listing holds such a key', async () => {
    listed = ['file', '..'];

    const response = await app.inject({ method: 'DELETE', url: '/objects/bucket/' + encode('f/') });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('RelativeObjectName');
    expect(received).toEqual(['GET /bucket/']);
    expect(bulkDeleted).toEqual([]);
  });

  it.each([
    ['source', '..', 'dst', 'file'],
    ['source', 'bucket/..', 'dst', 'directory'],
    ['destination', 'src', '..', 'file'],
  ])('answers 400 for an invalid %s bucket name "%s"', async (_side, from, to, type) => {
    const payload = {
      source: { type: 's3', locationId: from, path: '' },
      destination: { type: 's3', locationId: to, path: '' },
      items: [{ path: 'x', type }],
    };
    const responses = [
      await app.inject({ method: 'POST', url: '/transfer/check-conflicts', payload }),
      await app.inject({ method: 'POST', url: '/transfer', payload: { ...payload, conflictResolution: 'skip' } }),
    ];

    for (const response of responses) {
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe('InvalidBucketName');
    }
    expect(received.filter((r) => r.includes('..'))).toEqual([]);
  });

  it('answers 400 from the conflict check for such a key', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/transfer/check-conflicts',
      payload: {
        source: { type: 's3', locationId: 'src', path: '' },
        destination: { type: 's3', locationId: 'dst', path: '' },
        items: [{ path: '..', type: 'file' }],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('RelativeObjectName');
    expect(received).toEqual([]);
  });

  it.each(['.', '..', 'bucket/..'])('refuses the bucket name "%s"', async (bucket) => {
    const name = encodeURIComponent(bucket).replace(/\./g, '%2E');
    const response = await app.inject({ method: 'DELETE', url: `/buckets/${name}` });

    expect(response.statusCode).not.toBe(200);
    expect(received).toEqual([]);
    await expect(
      getS3Config().s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: 'file', Body: '' })),
    ).rejects.toMatchObject({ name: 'InvalidBucketName' });
    expect(received).toEqual([]);
  });

  it.each(VALID)('still sends the longer key "%s"', async (key) => {
    listed = [key];

    expect((await upload(key)).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/objects/view/bucket/${encode(key)}` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/objects/bucket/${encode(key)}` })).statusCode).toBe(200);

    expect(received).toContain(`PUT /bucket/${key}`);
    expect(received).toContain(`GET /bucket/${key}`);
    if (key.endsWith('/')) {
      expect(bulkDeleted).toEqual([key]);
    } else {
      expect(received).toContain(`DELETE /bucket/${key}`);
    }
  });
});
