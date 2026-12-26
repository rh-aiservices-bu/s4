import nodeFs from 'fs';
import { describe, it, expect, beforeAll, beforeEach, afterAll, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import { PassThrough, Readable } from 'stream';
import Fastify, { FastifyInstance } from 'fastify';
import {
  S3Client,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  NotFound,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import transferRoutes from '../../../../routes/api/transfer';
import objectRoutes from '../../../../routes/api/objects';
import { getS3Config, getLocalStoragePaths } from '../../../../utils/config';
import { transferQueue, TransferExecutor, TransferFileJob } from '../../../../utils/transferQueue';

jest.mock('../../../../utils/config', () => ({
  getS3Config: jest.fn(),
  getLocalStoragePaths: jest.fn(),
  getMaxConcurrentTransfers: jest.fn().mockReturnValue(1),
  getMaxFileSizeBytes: jest.fn().mockReturnValue(1024 * 1024 * 1024),
  getProxyConfig: jest.fn().mockReturnValue({ httpProxy: '', httpsProxy: '' }),
  getHFConfig: jest.fn().mockReturnValue(''),
}));
jest.mock('../../../../plugins/auth', () => ({ authenticateUser: jest.fn(), authorizeLocation: jest.fn() }));
jest.mock('../../../../utils/auditLog', () => ({ auditLog: jest.fn() }));
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/rateLimit', () => ({
  checkRateLimit: jest.fn().mockReturnValue(false),
  getRateLimitResetTime: jest.fn(),
}));

// Hugging Face: a model with the files in `hfFiles`, downloaded from a fake https
const hfFiles = new Map<string, () => Readable>();
jest.mock('axios', () => ({
  get: jest.fn(async () => ({
    data: { gated: false, siblings: [...hfFiles.keys()].map((rfilename) => ({ rfilename })) },
  })),
}));
jest.mock('https', () => ({
  ...(jest.requireActual('https') as object),
  request: jest.fn((options: any, callback: (res: any) => void) => {
    const req = new EventEmitter() as any;
    req.end = () => {
      const name = decodeURIComponent(options.path.split('/resolve/main/')[1]);
      const body = hfFiles.get(name)!() as any;
      body.statusCode = 200;
      body.headers = {};
      options.signal?.addEventListener('abort', () => body.destroy(new Error('aborted')));
      setImmediate(() => callback(body));
    };
    return req;
  }),
}));

interface StoredObject {
  body: Buffer;
  modified: Date;
}

/** An S3 that really stores objects */
const objects = new Map<string, StoredObject>();
const parts = new Map<string, Buffer[]>();
/** GetObject for these keys sends the content, then stays open until the request is cancelled */
const stalledReads = new Set<string>();
let clock = Date.parse('2026-01-01T00:00:00Z');

const s3Mock = mockClient(S3Client);
const etag = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`;
const put = (key: string, content: string | Buffer) => {
  clock += 1000;
  objects.set(key, { body: Buffer.from(content), modified: new Date(clock) });
};
const read = (key: string) => objects.get(key) && String(objects.get(key)!.body);
const notFound = () => new NotFound({ message: 'Not Found', $metadata: { httpStatusCode: 404 } });

function fakeS3(): void {
  s3Mock.reset();
  s3Mock.on(HeadObjectCommand).callsFake(async (input) => {
    const object = objects.get(`${input.Bucket}/${input.Key}`);
    if (!object) throw notFound();
    return { ContentLength: object.body.length, ETag: etag(object.body), LastModified: object.modified };
  });
  s3Mock.on(GetObjectCommand).callsFake(async (input) => {
    const key = `${input.Bucket}/${input.Key}`;
    const object = objects.get(key);
    if (!object) throw notFound();
    const stream = new PassThrough();
    stream.write(object.body);
    if (!stalledReads.has(key)) stream.end();
    return { Body: stream, ContentLength: object.body.length };
  });
  s3Mock.on(PutObjectCommand).callsFake(async (input) => {
    const body = Buffer.from(input.Body as string | Buffer);
    put(`${input.Bucket}/${input.Key}`, body);
    return { ETag: etag(body) };
  });
  s3Mock.on(DeleteObjectCommand).callsFake(async (input) => {
    objects.delete(`${input.Bucket}/${input.Key}`);
    return {};
  });
  s3Mock.on(CreateMultipartUploadCommand).callsFake(async (input) => {
    parts.set(`${input.Bucket}/${input.Key}`, []);
    return { UploadId: 'upload' };
  });
  s3Mock.on(UploadPartCommand).callsFake(async (input) => {
    parts.get(`${input.Bucket}/${input.Key}`)![input.PartNumber! - 1] = Buffer.from(input.Body as Buffer);
    return { ETag: `"part-${input.PartNumber}"` };
  });
  s3Mock.on(CompleteMultipartUploadCommand).callsFake(async (input) => {
    const key = `${input.Bucket}/${input.Key}`;
    const body = Buffer.concat(parts.get(key)!);
    put(key, body);
    return { ETag: etag(body) };
  });
  s3Mock.on(AbortMultipartUploadCommand).resolves({});
}

describe('cancel and cleanup', () => {
  let app: FastifyInstance;
  let root: string;
  const local = (name: string) => path.join(root, name);
  const readLocal = (name: string): Promise<string | undefined> =>
    fs.readFile(local(name), 'utf8').catch((): undefined => undefined);
  const writeLocal = async (name: string, content: string) => {
    await fs.mkdir(path.dirname(local(name)), { recursive: true });
    await fs.writeFile(local(name), content);
  };
  const listLocal = async (dir: string) => (await fs.readdir(local(dir)).catch(() => [] as string[])).sort();

  beforeAll(async () => {
    app = Fastify();
    await app.register(transferRoutes, { prefix: '/transfer' });
    await app.register(objectRoutes, { prefix: '/objects' });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    objects.clear();
    parts.clear();
    stalledReads.clear();
    hfFiles.clear();
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 's4-cleanup-')));
    (getLocalStoragePaths as jest.Mock).mockReturnValue([root]);
    fakeS3();
    const s3Client = new S3Client({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:1',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    });
    (getS3Config as jest.Mock).mockReturnValue({ s3Client });
  });

  type Kind = 's3' | 'local';
  const location = (kind: Kind, side: 'src' | 'dst') => ({
    type: kind,
    locationId: kind === 's3' ? 'bucket' : 'local-0',
    path: side,
  });
  const writeAt = async (kind: Kind, name: string, content: string) =>
    kind === 's3' ? put(`bucket/${name}`, content) : writeLocal(name, content);
  const readAt = async (kind: Kind, name: string) => (kind === 's3' ? read(`bucket/${name}`) : readLocal(name));

  const until = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 500; i++) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('condition not reached');
  };

  async function start(from: Kind, to: Kind, names: string[], conflictResolution: string): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/transfer',
      payload: {
        source: location(from, 'src'),
        destination: location(to, 'dst'),
        items: names.map((name) => ({ path: name, type: 'file' })),
        conflictResolution,
      },
    });
    expect(response.statusCode).toBe(200);
    return response.json().jobId;
  }

  const cancel = (jobId: string) => app.inject({ method: 'DELETE', url: `/transfer/${jobId}` });
  const cleanup = (jobId: string) => app.inject({ method: 'POST', url: `/transfer/${jobId}/cleanup` });
  const done = (jobId: string) =>
    until(() => transferQueue.getJob(jobId)!.files.every((f) => f.status === 'completed' || f.status === 'error'));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  const directions: [Kind, Kind][] = [
    ['s3', 's3'],
    ['s3', 'local'],
    ['local', 's3'],
    ['local', 'local'],
  ];

  describe.each(directions)('%s to %s', (from, to) => {
    const names = ['old.txt', 'new.txt'];
    const prepare = async () => {
      for (const name of names) await writeAt(from, `src/${name}`, `source ${name}`);
      await writeAt(to, 'dst/old.txt', 'was here before');
    };
    const run = async (mode: string) => {
      await prepare();
      const jobId = await start(from, to, names, mode);
      await done(jobId);
      // As if a further file were still on its way: only a job that has not ended can be cancelled
      transferQueue.getJob(jobId)!.status = 'active';
      await cancel(jobId);
      return jobId;
    };

    it('leaves a job that has completed as it is, and deletes none of its files', async () => {
      await prepare();
      const jobId = await start(from, to, names, 'overwrite');
      await done(jobId);

      expect((await cancel(jobId)).json()).toEqual({ cancelled: false });
      expect((await cleanup(jobId)).statusCode).toBe(400);
      expect(transferQueue.getJob(jobId)!.status).toBe('completed');
      expect(await readAt(to, 'dst/new.txt')).toBe('source new.txt');
    });

    it('keeps a skipped file', async () => {
      const jobId = await run('skip');
      const response = await cleanup(jobId);

      expect(await readAt(to, 'dst/old.txt')).toBe('was here before');
      expect(await readAt(to, 'dst/new.txt')).toBeUndefined();
      expect(response.json()).toMatchObject({ filesDeleted: 1, filesKept: 0 });
    });

    it('deletes the renamed copy, not the original', async () => {
      const jobId = await run('rename');
      expect(await readAt(to, 'dst/old-1.txt')).toBe('source old.txt');
      // What the web page lists before it asks
      const details = await app.inject({ method: 'GET', url: `/transfer/${jobId}` });
      expect(details.json().files[0]).toMatchObject({
        writtenPath: `${to}:${location(to, 'dst').locationId}/dst/old-1.txt`,
        cleanup: 'delete',
      });
      const response = await cleanup(jobId);

      expect(await readAt(to, 'dst/old.txt')).toBe('was here before');
      expect(await readAt(to, 'dst/old-1.txt')).toBeUndefined();
      expect(await readAt(to, 'dst/new.txt')).toBeUndefined();
      expect(response.json()).toMatchObject({ filesDeleted: 2, filesKept: 0 });
    });

    it('keeps a file that replaced an existing one', async () => {
      const jobId = await run('overwrite');
      const response = await cleanup(jobId);

      expect(await readAt(to, 'dst/old.txt')).toBe('source old.txt');
      expect(await readAt(to, 'dst/new.txt')).toBeUndefined();
      expect(response.json()).toMatchObject({ filesDeleted: 1, filesKept: 1 });
    });

    it('deletes nothing the second time, and nothing that was replaced since', async () => {
      const jobId = await run('skip');
      await writeAt(to, 'dst/new.txt', 'written by somebody else');
      expect((await cleanup(jobId)).json()).toMatchObject({ filesDeleted: 0, filesKept: 1 });
      expect(await readAt(to, 'dst/new.txt')).toBe('written by somebody else');

      const second = await start(from, to, ['new.txt'], 'rename');
      await done(second);
      transferQueue.getJob(second)!.status = 'active';
      await cancel(second);
      expect((await cleanup(second)).json()).toMatchObject({ filesDeleted: 1 });
      await writeAt(to, 'dst/new-1.txt', 'source new.txt');
      expect((await cleanup(second)).json()).toMatchObject({ filesDeleted: 0 });
      expect(await readAt(to, 'dst/new-1.txt')).toBe('source new.txt');
    });
  });

  describe('cancelling during a transfer', () => {
    it('leaves no temporary file when the cancel comes while the destination is checked', async () => {
      await writeLocal('src/a', 'weights');
      await fs.mkdir(local('dst'));
      const lstat = fs.lstat;
      let checks = 0;
      const spy = jest.spyOn(fs, 'lstat').mockImplementation((async (file: string) => {
        // The last check of the name before the temporary file is made
        if (file === local('dst/a') && ++checks === 2) transferQueue.cancelJob(jobId);
        return lstat(file);
      }) as typeof fs.lstat);

      // A slow disk: a file that is being created appears late
      const open = nodeFs.open;
      const slow = jest.spyOn(nodeFs, 'open').mockImplementation(((...args: Parameters<typeof nodeFs.open>) => {
        setTimeout(() => open(...args), 50);
      }) as typeof nodeFs.open);

      const jobId: string = await start('local', 'local', ['a'], 'overwrite');
      await until(() => transferQueue.getJob(jobId)!.status === 'cancelled');
      await transferQueue.waitForInFlight(jobId);
      // A file that was being opened would appear only now
      await new Promise((resolve) => setTimeout(resolve, 100));
      spy.mockRestore();
      slow.mockRestore();

      expect(checks).toBeGreaterThanOrEqual(2);
      expect(await listLocal('dst')).toEqual([]);
    });

    it.each(['s3', 'local'] as Kind[])(
      'from S3 to %s keeps files in progress and not started as they were',
      async (to) => {
        put('bucket/src/a.txt', 'first');
        put('bucket/src/b.txt', 'second');
        put('bucket/src/c.txt', 'third');
        await writeAt(to, 'dst/b.txt', 'old b');
        await writeAt(to, 'dst/c.txt', 'old c');
        stalledReads.add('bucket/src/b.txt');

        const jobId = await start('s3', to, ['a.txt', 'b.txt', 'c.txt'], 'overwrite');
        await until(() => transferQueue.getJob(jobId)!.files[1].status === 'transferring');
        await settle();
        await cancel(jobId);
        const response = await cleanup(jobId);
        await settle();

        expect(await readAt(to, 'dst/a.txt')).toBeUndefined();
        expect(await readAt(to, 'dst/b.txt')).toBe('old b');
        expect(await readAt(to, 'dst/c.txt')).toBe('old c');
        expect(response.json()).toMatchObject({ filesDeleted: 1 });
        if (to === 'local') expect(await listLocal('dst')).toEqual(['b.txt', 'c.txt']);
      },
    );

    it('leaves no partial local file that the job created', async () => {
      put('bucket/src/a.txt', 'partial content');
      stalledReads.add('bucket/src/a.txt');
      const jobId = await start('s3', 'local', ['a.txt'], 'overwrite');
      await until(async () => (await listLocal('dst')).length > 0);
      await cancel(jobId);
      await settle();

      expect(await listLocal('dst')).toEqual([]);
    });

    it('does not finish an upload from local storage after the cancel', async () => {
      await writeLocal('src/a.txt', 'source');
      put('bucket/dst/a.txt', 'was here before');
      // Cancel between the existence check and the upload
      let jobId = '';
      const realStat = fs.stat.bind(fs);
      const stat = jest.spyOn(fs, 'stat').mockImplementation((async (file: string) => {
        if (file === local('src/a.txt') && jobId) transferQueue.cancelJob(jobId);
        return realStat(file);
      }) as typeof fs.stat);
      const originalStart = transferQueue.queueJob.bind(transferQueue);
      const queue = jest
        .spyOn(transferQueue, 'queueJob')
        .mockImplementation((type, files, executor: TransferExecutor, metadata) =>
          originalStart(
            type,
            files,
            async (file: TransferFileJob, onProgress: (loaded: number) => void, signal: AbortSignal) => {
              await new Promise((resolve) => setImmediate(resolve));
              await executor(file, onProgress, signal);
            },
            metadata,
          ),
        );
      jobId = await start('local', 's3', ['a.txt'], 'overwrite');
      await settle();
      stat.mockRestore();
      queue.mockRestore();

      expect(transferQueue.getJob(jobId)!.status).toBe('cancelled');
      expect(read('bucket/dst/a.txt')).toBe('was here before');
    });
  });

  describe('a cancel that takes long', () => {
    it('says that the job has not stopped, and cleans up once it has', async () => {
      let store!: () => void;
      const stored = new Promise<void>((resolve) => (store = resolve));
      put('bucket/src/a.txt', 'slow');
      s3Mock.on(PutObjectCommand).callsFake(async (input) => {
        await stored;
        const body = Buffer.from(input.Body as Buffer);
        put(`${input.Bucket}/${input.Key}`, body);
        return { ETag: etag(body) };
      });
      const jobId = await start('s3', 's3', ['a.txt'], 'overwrite');
      await until(() => transferQueue.getJob(jobId)!.files[0].status === 'transferring');
      await settle();
      const realWait = transferQueue.waitForInFlight.bind(transferQueue);
      const wait = jest.spyOn(transferQueue, 'waitForInFlight').mockImplementation((id) => realWait(id, 20));

      expect((await cancel(jobId)).json()).toEqual({ cancelled: true, stopped: false });
      const details = () => app.inject({ method: 'GET', url: `/transfer/${jobId}` });
      expect((await details()).json().stopped).toBe(false);
      expect((await cleanup(jobId)).statusCode).toBe(409);

      store();
      wait.mockRestore();
      await until(() => transferQueue.isStopped(jobId));
      expect((await details()).json()).toMatchObject({ stopped: true, files: [{ cleanup: 'delete' }] });
      expect((await cleanup(jobId)).json()).toMatchObject({ filesDeleted: 1 });
      expect(read('bucket/dst/a.txt')).toBeUndefined();
    });
  });

  describe('a local destination that must not be replaced', () => {
    it.each(['a directory', 'read-only'])('that is %s is refused before the download', async (kind) => {
      put('bucket/src/a.txt', 'never downloaded');
      if (kind === 'a directory') await writeLocal('dst/a.txt/inside', 'x');
      else await writeLocal('dst/a.txt', 'old');
      const realAccess = fs.access.bind(fs);
      // The tests may run as root, which may write anything
      const access = jest.spyOn(fs, 'access').mockImplementation((async (file: string, mode?: number) => {
        if (kind === 'read-only' && file === local('dst/a.txt') && mode) throw new Error('EACCES');
        return realAccess(file, mode);
      }) as typeof fs.access);

      const jobId = await start('s3', 'local', ['a.txt'], 'overwrite');
      await done(jobId);
      access.mockRestore();

      expect(transferQueue.getJob(jobId)!.files[0].status).toBe('error');
      expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
      expect(await listLocal('dst')).toEqual(['a.txt']);
    });

    it('that becomes read-only during the download is kept', async () => {
      put('bucket/src/a.txt', 'new');
      await writeLocal('dst/a.txt', 'old');
      const realAccess = fs.access.bind(fs);
      const access = jest.spyOn(fs, 'access').mockImplementation((async (file: string, mode?: number) => {
        const downloading = (await listLocal('dst')).some((name) => name.endsWith('.tmp'));
        if (downloading && file === local('dst/a.txt') && mode) throw new Error('EACCES');
        return realAccess(file, mode);
      }) as typeof fs.access);

      const jobId = await start('s3', 'local', ['a.txt'], 'overwrite');
      await done(jobId);
      access.mockRestore();

      expect(transferQueue.getJob(jobId)!.files[0].status).toBe('error');
      expect(await readLocal('dst/a.txt')).toBe('old');
      expect(await listLocal('dst')).toEqual(['a.txt']);
    });
  });

  describe('Hugging Face import', () => {
    const stalled = () => {
      const stream = new PassThrough();
      stream.write('half');
      return stream;
    };

    it.each(['s3', 'local'] as Kind[])('to %s deletes only the files it added', async (to) => {
      hfFiles.set('had.json', () => Readable.from(['downloaded had']));
      hfFiles.set('added.json', () => Readable.from(['downloaded added']));
      hfFiles.set('current.bin', stalled);
      hfFiles.set('later.bin', () => Readable.from(['downloaded later']));
      const dir = to === 's3' ? 'models/org/m' : 'org/m';
      await writeAt(to, `${dir}/had.json`, 'old had');
      await writeAt(to, `${dir}/current.bin`, 'old current');
      await writeAt(to, `${dir}/later.bin`, 'old later');

      const started = await app.inject({
        method: 'POST',
        url: '/objects/huggingface-import',
        payload:
          to === 's3'
            ? { modelId: 'org/m', destinationType: 's3', bucketName: 'bucket', prefix: 'models' }
            : { modelId: 'org/m', destinationType: 'local', localLocationId: 'local-0', localPath: '' },
      });
      const { jobId } = started.json();
      await until(() => transferQueue.getJob(jobId)!.files[2].status === 'transferring');
      await settle();
      await cancel(jobId);
      const response = await cleanup(jobId);
      await settle();

      expect(await readAt(to, `${dir}/had.json`)).toBe('downloaded had');
      expect(await readAt(to, `${dir}/added.json`)).toBeUndefined();
      expect(await readAt(to, `${dir}/current.bin`)).toBe('old current');
      expect(await readAt(to, `${dir}/later.bin`)).toBe('old later');
      expect(response.json()).toMatchObject({ filesDeleted: 1, filesKept: 1 });
    });
  });
});
