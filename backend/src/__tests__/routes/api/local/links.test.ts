/**
 * Symbolic links and new folders in local storage, on a real directory and through the routes.
 * Every test that changes something compares the whole tree, inside and outside the location.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import FormData from 'form-data';
import {
  S3Client,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  NotFound,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import localRoutes from '../../../../routes/api/local';
import transferRoutes from '../../../../routes/api/transfer';
import objectRoutes from '../../../../routes/api/objects';
import { getS3Config, getLocalStoragePaths, getMaxFileSizeBytes } from '../../../../utils/config';
import { transferQueue } from '../../../../utils/transferQueue';
import { getQuotaStatus, updateQuota } from '../../../../utils/quotaManager';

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

// Hugging Face: a model with one file, downloaded from a fake https
jest.mock('axios', () => ({
  get: jest.fn(async () => ({ data: { gated: false, siblings: [{ rfilename: 'sub/weights.bin' }] } })),
}));
jest.mock('https', () => ({
  ...(jest.requireActual('https') as object),
  request: jest.fn((_options: any, callback: (res: any) => void) => {
    const req = new EventEmitter() as any;
    req.end = () => {
      const body = Readable.from([Buffer.from('weights')]) as any;
      body.statusCode = 200;
      body.headers = {};
      setImmediate(() => callback(body));
    };
    return req;
  }),
}));

type Tree = Record<string, string>;

describe('symbolic links in local storage', () => {
  let app: FastifyInstance;
  let root: string;
  let data: string;
  const at = (name: string) => path.join(root, name);

  /** Everything below the temporary directory, links not followed */
  const tree = (dir = root, found: Tree = {}): Tree => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const name = path.relative(root, full);
      if (entry.isSymbolicLink()) found[name] = `link ${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) {
        found[name] = 'folder';
        tree(full, found);
      } else found[name] = `file ${fs.readFileSync(full, 'utf8')}`;
    }
    return found;
  };
  const without = (before: Tree, ...names: string[]): Tree =>
    Object.fromEntries(
      Object.entries(before).filter(([key]) => !names.some((n) => key === n || key.startsWith(`${n}/`))),
    );

  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), content);
  };
  const link = (name: string, target: string) => fs.symlinkSync(target, at(name));
  const url = (route: string, name: string) => `/api/local/${route}/local-0/${Buffer.from(name).toString('base64')}`;
  const get = (route: string, name: string) => app.inject({ method: 'GET', url: url(route, name) });
  const remove = (name: string) => app.inject({ method: 'DELETE', url: url('files', name) });
  const mkdir = (name: string) => app.inject({ method: 'POST', url: url('directories', name) });
  const upload = (name: string, content = 'uploaded') => {
    const form = new FormData();
    form.append('file', Buffer.from(content), { filename: 'f.txt' });
    return app.inject({
      method: 'POST',
      url: url('files', name),
      headers: form.getHeaders(),
      payload: form.getBuffer(),
    });
  };

  const s3Mock = mockClient(S3Client);

  beforeAll(async () => {
    app = Fastify();
    await app.register(multipart);
    await app.register(localRoutes, { prefix: '/api/local' });
    await app.register(transferRoutes, { prefix: '/transfer' });
    await app.register(objectRoutes, { prefix: '/objects' });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's4-links-')));
    data = at('data');
    (getLocalStoragePaths as jest.Mock).mockReturnValue([data]);

    write('outside/secret.txt', 'secret');
    write('data/file.txt', 'content');
    write('data/dir/inner.txt', 'inner');
    write('data/dir/nested/deep.txt', 'deep');
    write('data/holder/own.txt', 'own');
    write('data/src/f.txt', 'source');
    link('data/to-file', 'file.txt');
    link('data/to-dir', 'dir');
    link('data/out-file', '../outside/secret.txt');
    link('data/out-dir', at('outside'));
    link('data/broken', 'gone');
    link('data/broken-out', at('outside/never-created'));
    link('data/loop', 'loop');
    link('data/holder/to-file', '../file.txt');
    link('data/holder/to-dir', '../dir');
    link('data/holder/out-dir', '../../outside');
    link('data/holder/broken-out', '../../outside/never-created');
    link('data/holder/self', '.');

    s3Mock.reset();
    s3Mock.on(HeadObjectCommand).callsFake(async (input) => {
      if (input.Bucket !== 'source') throw new NotFound({ message: 'Not Found', $metadata: { httpStatusCode: 404 } });
      return { ContentLength: 6 };
    });
    s3Mock.on(GetObjectCommand).callsFake(async () => ({
      Body: Readable.from([Buffer.from('source')]),
      ContentLength: 6,
    }));
    const s3Client = new S3Client({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:1',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    });
    (getS3Config as jest.Mock).mockReturnValue({ s3Client });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const links = ['to-file', 'to-dir', 'out-file', 'out-dir', 'broken', 'broken-out', 'loop', 'holder/to-dir'];

  it('lists every link, also one that leads nowhere', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/local/files/local-0/' });

    const listed = response.json().files.filter((f: any) => f.type === 'symlink');
    expect(listed.map((f: any) => f.name).sort()).toEqual([
      'broken',
      'broken-out',
      'loop',
      'out-dir',
      'out-file',
      'to-dir',
      'to-file',
    ]);
  });

  describe('delete', () => {
    it.each(links)('removes the link %s only', async (name) => {
      const before = tree();

      const response = await remove(name);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ deleted: true, itemCount: 1 });
      expect(tree()).toEqual(without(before, `data/${name}`));
    });

    it('removes a folder with links, not what they point to', async () => {
      const before = tree();
      await upload('holder/new.txt', 'four');
      const used = getQuotaStatus('local-0');
      const bytes = used.currentStorageBytes;
      const count = used.currentFileCount;

      const response = await remove('holder');

      expect(response.statusCode).toBe(200);
      expect(response.json().itemCount).toBe(8);
      expect(tree()).toEqual(without(before, 'data/holder'));
      // The uploaded file: links free nothing
      expect(getQuotaStatus('local-0').currentStorageBytes).toBe(bytes - 4);
      expect(getQuotaStatus('local-0').currentFileCount).toBe(count - 1);
    });

    it('removes several links one after the other', async () => {
      const before = tree();

      for (const name of links) expect((await remove(name)).statusCode).toBe(200);

      expect(tree()).toEqual(without(before, ...links.map((name) => `data/${name}`)));
    });

    it('removes an entry reached through a linked folder that stays inside', async () => {
      const before = tree();

      expect((await remove('to-dir/inner.txt')).statusCode).toBe(200);

      expect(tree()).toEqual(without(before, 'data/dir/inner.txt'));
    });

    it.each([
      ['out-dir/secret.txt', 403],
      ['out-dir/missing', 403],
      ['holder/out-dir/secret.txt', 403],
      ['../outside/secret.txt', 403],
      ['to-dir/..', 403],
      ['holder/self/..', 403],
      ['holder/to-dir/../holder', 403],
      ['dir/..', 400],
      ['loop/x', 404],
    ])('refuses %s', async (name, status) => {
      const before = tree();

      expect((await remove(name)).statusCode).toBe(status);

      expect(tree()).toEqual(before);
    });
  });

  describe('reading', () => {
    it.each(['view', 'download'])('%s follows a link that stays inside', async (route) => {
      expect((await get(route, 'to-file')).payload).toBe('content');
      expect((await get(route, 'to-dir/inner.txt')).payload).toBe('inner');
    });

    it('names a download after the link', async () => {
      expect((await get('download', 'to-file')).headers['content-disposition']).toContain('to-file');
    });

    it.each([
      ['out-file', 403],
      ['out-dir/secret.txt', 403],
      ['broken', 404],
      ['broken-out', 403],
      ['loop', 404],
    ])('does not read %s', async (name, status) => {
      expect((await get('view', name)).statusCode).toBe(status);
      expect((await get('download', name)).statusCode).toBe(status);
    });
  });

  // [name, status of an upload or a new folder below it]
  const leaving = (): [string, number][] => [
    ['../evil/deep/f.txt', 403],
    ['dir/../../evil/deep/f.txt', 403],
    ['%2e%2e/evil/f.txt', 403],
    [at('outside/abs/f.txt'), 403],
    ['out-dir/new/f.txt', 403],
    ['holder/out-dir/new/deeper/f.txt', 403],
    ['broken-out/new/f.txt', 403],
    ['loop/new/f.txt', 404],
  ];

  describe('upload and new folder', () => {
    it('create nothing for a path that leaves the location', async () => {
      const before = tree();

      for (const [name, status] of leaving()) {
        expect([name, (await upload(name)).statusCode]).toEqual([name, status]);
        expect([name, (await mkdir(name)).statusCode]).toEqual([name, status]);
      }

      expect(tree()).toEqual(before);
    });

    it('create missing folders, also through a link that stays inside', async () => {
      const before = tree();

      expect((await upload('to-dir/new/deeper/f.txt')).statusCode).toBe(200);
      expect((await mkdir('a/b/c')).statusCode).toBe(200);
      expect((await mkdir('to-dir/x/y')).statusCode).toBe(200);

      expect(tree()).toEqual({
        ...before,
        'data/dir/new': 'folder',
        'data/dir/new/deeper': 'folder',
        'data/dir/new/deeper/f.txt': 'file uploaded',
        'data/a': 'folder',
        'data/a/b': 'folder',
        'data/a/b/c': 'folder',
        'data/dir/x': 'folder',
        'data/dir/x/y': 'folder',
      });
    });

    it.each([
      ['broken', 409],
      ['broken-out', 403],
      ['loop', 409],
      ['to-file', 409],
      ['out-file', 403],
    ])('an upload to the link %s writes nothing', async (kind, status) => {
      // A name with an extension that uploads accept
      const name = `${kind}.txt`;
      fs.renameSync(at(`data/${kind}`), at(`data/${name}`));
      const before = tree();

      expect((await upload(name)).statusCode).toBe(status);

      expect(tree()).toEqual(before);
    });

    it.each([
      ['broken', 409],
      ['broken-out', 403],
      ['loop', 409],
    ])('a new folder named like the link %s is refused', async (name, status) => {
      const before = tree();

      expect((await mkdir(name)).statusCode).toBe(status);

      expect(tree()).toEqual(before);
    });
  });

  const run = async (jobId: string) => {
    for (let i = 0; i < 500; i++) {
      const files = transferQueue.getJob(jobId)!.files;
      if (files.every((f) => f.status === 'completed' || f.status === 'error')) return files;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('transfer did not end');
  };

  const sources = {
    s3: { type: 's3', locationId: 'source', path: '' },
    local: { type: 'local', locationId: 'local-0', path: 'src' },
  };
  const transfer = (from: 's3' | 'local', to: string, names: string[], conflictResolution = 'overwrite') =>
    app.inject({
      method: 'POST',
      url: '/transfer',
      payload: {
        source: sources[from],
        destination: { type: 'local', locationId: 'local-0', path: to },
        items: names.map((name) => ({ path: name, type: 'file' })),
        conflictResolution,
      },
    });

  describe.each(['s3', 'local'] as const)('transfer from %s', (from) => {
    it.each(['overwrite', 'skip', 'rename'])('with %s creates nothing outside the location', async (mode) => {
      const before = tree();

      for (const to of ['../evil/deep', at('outside/abs'), 'out-dir/new', 'holder/out-dir', 'broken-out/new']) {
        const response = await transfer(from, to, ['f.txt'], mode);
        expect(response.statusCode).toBe(200);
        const [file] = await run(response.json().jobId);
        expect([to, file.status]).toEqual([to, 'error']);
      }

      expect(tree()).toEqual(before);
    });

    it('overwrite refuses a broken link that points outside, as any link that leads outside', async () => {
      write('data/in/.keep', '');
      fs.renameSync(at('data/broken-out'), at('data/in/f.txt'));
      const before = tree();

      const response = await transfer(from, 'in', ['f.txt']);
      const [file] = await run(response.json().jobId);

      expect(file.error).toContain('leads outside');
      expect(tree()).toEqual(before);
    });

    describe.each(['broken', 'loop'])('onto the link %s', (name) => {
      const prepare = () => {
        write(`data/in/.keep`, '');
        fs.renameSync(at(`data/${name}`), at('data/in/f.txt'));
        return tree();
      };
      const copy = async (mode: string) => {
        const response = await transfer(from, 'in', ['f.txt'], mode);
        const [file] = await run(response.json().jobId);
        expect(file.error).toBeUndefined();
      };

      it('overwrite replaces the link itself', async () => {
        const before = prepare();
        await copy('overwrite');
        expect(tree()).toEqual({ ...before, 'data/in/f.txt': 'file source' });
      });

      it('skip leaves it', async () => {
        const before = prepare();
        await copy('skip');
        expect(tree()).toEqual(before);
      });

      it('rename writes next to it', async () => {
        const before = prepare();
        await copy('rename');
        expect(tree()).toEqual({ ...before, 'data/in/f-1.txt': 'file source' });
      });
    });

    it('creates missing folders through a link that stays inside', async () => {
      const response = await transfer(from, 'to-dir/new/deeper', ['f.txt']);
      const [file] = await run(response.json().jobId);

      expect(file.error).toBeUndefined();
      expect(fs.readFileSync(at('data/dir/new/deeper/f.txt'), 'utf8')).toBe('source');
    });

    it('"delete added files" keeps a link that took the place of a written file', async () => {
      const response = await transfer(from, 'to-dir', ['f.txt']);
      const { jobId } = response.json();
      await run(jobId);
      fs.renameSync(at('data/dir/f.txt'), at('data/moved.txt'));
      link('data/dir/f.txt', '../moved.txt');
      const before = tree();
      // As if a further file were still on its way: only a job that has not ended can be cancelled
      transferQueue.getJob(jobId)!.status = 'active';
      await app.inject({ method: 'DELETE', url: `/transfer/${jobId}` });

      const cleanup = await app.inject({ method: 'POST', url: `/transfer/${jobId}/cleanup` });

      expect(cleanup.json()).toMatchObject({ filesDeleted: 0, filesKept: 1 });
      expect(tree()).toEqual(before);
    });
  });

  it('copies a file through a link that stays inside, and no other', async () => {
    for (const [name, status] of [
      ['to-file', 'completed'],
      ['holder/to-dir/inner.txt', 'completed'],
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/transfer',
        payload: {
          source: { type: 'local', locationId: 'local-0', path: '' },
          destination: { type: 'local', locationId: 'local-0', path: 'copies' },
          items: [{ path: name, type: 'file' }],
          conflictResolution: 'overwrite',
        },
      });
      const [file] = await run(response.json().jobId);
      expect(file.status).toBe(status);
    }
    expect(fs.readFileSync(at('data/copies/to-file'), 'utf8')).toBe('content');

    const before = tree();
    for (const item of [
      { path: 'out-file', type: 'file' },
      { path: 'out-dir', type: 'directory' },
      { path: 'holder/out-dir', type: 'directory' },
      { path: 'broken', type: 'file' },
      { path: 'loop', type: 'file' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/transfer',
        payload: {
          source: { type: 'local', locationId: 'local-0', path: '' },
          destination: { type: 'local', locationId: 'local-0', path: 'copies' },
          items: [item],
          conflictResolution: 'overwrite',
        },
      });
      expect([item.path, response.statusCode >= 400]).toEqual([item.path, true]);
    }
    expect(tree()).toEqual(before);
  });

  it('reports a link at the destination as a conflict', async () => {
    write('data/in/.keep', '');
    link('data/in/f.txt', '../file.txt');

    const response = await app.inject({
      method: 'POST',
      url: '/transfer/check-conflicts',
      payload: {
        source: sources.local,
        destination: { type: 'local', locationId: 'local-0', path: 'in' },
        items: [{ path: 'f.txt', type: 'file' }],
      },
    });

    expect(response.json().conflicts).toEqual(['f.txt']);
  });

  describe('Hugging Face import', () => {
    const importInto = (localPath: string) =>
      app.inject({
        method: 'POST',
        url: '/objects/huggingface-import',
        payload: { destinationType: 'local', localLocationId: 'local-0', localPath, modelId: 'org/model' },
      });

    it('creates nothing outside the location through a linked folder', async () => {
      write('data/models/.keep', '');
      link('data/models/org', at('outside'));
      const before = tree();

      const response = await importInto('models');
      const [file] = await run(response.json().jobId);

      expect(file.status).toBe('error');
      expect(tree()).toEqual(before);
    });

    it.each(['../evil', 'out-dir/new'])('refuses the destination %s', async (localPath) => {
      const before = tree();

      expect((await importInto(localPath)).statusCode).toBe(400);
      expect(tree()).toEqual(before);
    });

    it('imports through a link that stays inside', async () => {
      const response = await importInto('to-dir');
      const [file] = await run(response.json().jobId);

      expect(file.error).toBeUndefined();
      expect(fs.readFileSync(at('data/dir/org/model/sub/weights.bin'), 'utf8')).toBe('weights');
    });
  });

  const post = (address: string, payload: object) => app.inject({ method: 'POST', url: address, payload });
  const between = (from: string, to: string, items: object[], conflictResolution = 'overwrite') => ({
    source: { type: 'local', locationId: 'local-0', path: from },
    destination: { type: 'local', locationId: 'local-0', path: to },
    items,
    conflictResolution,
  });
  const file = (name: string) => ({ path: name, type: 'file' });
  const folder = (name: string) => ({ path: name, type: 'directory' });

  describe('empty folders', () => {
    const run_ = async (payload: object) => {
      const response = await post('/transfer', payload);
      expect(response.statusCode).toBe(200);
      const files = await run(response.json().jobId);
      expect(files.map((f) => f.error)).toEqual(files.map((): undefined => undefined));
      return response.json().jobId as string;
    };
    const emptyFolders = () => {
      write('data/src/model/weights.bin', 'w');
      fs.mkdirSync(at('data/src/model/empty/deeper'), { recursive: true });
      fs.mkdirSync(at('data/src/bare'));
    };

    it('are copied from local to local storage, and cleanup leaves them', async () => {
      emptyFolders();

      const jobId = await run_(between('src', 'copy', [folder('model'), folder('bare')]));

      expect(fs.readdirSync(at('data/copy/model/empty/deeper'))).toEqual([]);
      expect(fs.readdirSync(at('data/copy/bare'))).toEqual([]);
      // As if a further file were still on its way: only a job that has not ended can be cancelled
      transferQueue.getJob(jobId)!.status = 'active';
      await app.inject({ method: 'DELETE', url: `/transfer/${jobId}` });
      const cleanup = await app.inject({ method: 'POST', url: `/transfer/${jobId}/cleanup` });
      expect(cleanup.json()).toMatchObject({ filesDeleted: 1 });
      expect(fs.readdirSync(at('data/copy/bare'))).toEqual([]);
    });

    it('are not counted as conflicts when they exist', async () => {
      emptyFolders();
      await run_(between('src', 'copy', [folder('model')]));

      const response = await post('/transfer/check-conflicts', between('src', 'copy', [folder('model')]));

      expect(response.json()).toMatchObject({ conflicts: ['model/weights.bin'], nonConflicting: [] });
    });

    it('fail where a file has the name', async () => {
      emptyFolders();
      write('data/copy/bare', 'file');

      const response = await post('/transfer', between('src', 'copy', [folder('bare')]));

      const [marker] = await run(response.json().jobId);
      expect(marker.status).toBe('error');
      expect(fs.readFileSync(at('data/copy/bare'), 'utf8')).toBe('file');
    });

    // As some tools make folders: an object "name/" with nothing under it
    const objects = () =>
      s3Mock.on(ListObjectsV2Command).callsFake(async (input) => ({
        Contents: ['tree/', 'tree/a.txt', 'tree/empty/', 'tree/full/', 'tree/full/b.txt']
          .filter((key) => key.startsWith(input.Prefix ?? ''))
          .map((Key) => ({ Key, Size: Key.endsWith('/') ? 0 : 6 })),
      }));

    it('that are only a folder object in a bucket are copied to local storage', async () => {
      objects();

      await run_({ ...between('', 'copy', [folder('tree')]), source: sources.s3 });

      expect(fs.readdirSync(at('data/copy/tree')).sort()).toEqual(['a.txt', 'empty', 'full']);
      expect(fs.readdirSync(at('data/copy/tree/empty'))).toEqual([]);
    });

    it('that are only a folder object in a bucket are copied to another bucket', async () => {
      objects();
      s3Mock.on(PutObjectCommand).resolves({ ETag: '"e"' });
      s3Mock.on(HeadObjectCommand).rejects(new NotFound({ message: 'Not Found', $metadata: { httpStatusCode: 404 } }));

      await run_({
        source: sources.s3,
        destination: { type: 's3', locationId: 'target', path: '' },
        items: [folder('tree/empty')],
        conflictResolution: 'overwrite',
      });

      const stored = s3Mock.commandCalls(PutObjectCommand).map((call) => call.args[0].input);
      expect(stored).toEqual([expect.objectContaining({ Bucket: 'target', Key: 'tree/empty/.s3keep' })]);
    });
  });

  it('says of an item that is gone that there is nothing left, but not of a location that is', async () => {
    expect((await remove('nothing')).json()).toMatchObject({ gone: true });
    expect((await remove('nowhere/nothing')).json()).toMatchObject({ gone: true });

    fs.rmSync(data, { recursive: true });
    const response = await remove('file.txt');

    expect(response.statusCode).toBe(404);
    expect(response.json().gone).toBeUndefined();
  });

  it('does not say that an item is gone when the folder of the location has become a file', async () => {
    fs.rmSync(data, { recursive: true });
    fs.writeFileSync(data, 'not a folder');

    const response = await remove('file.txt');

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.json().gone).toBeUndefined();
  });

  describe.each(['s3', 'local'] as const)('transfer from %s onto a link that stays inside', (from) => {
    // Two snapshots name the same blob, as in a Hugging Face cache
    const prepare = () => {
      write('data/cache/blobs/abc', 'blob');
      write('data/cache/one/.keep', '');
      write('data/cache/two/.keep', '');
      link('data/cache/one/f.txt', '../blobs/abc');
      link('data/cache/two/f.txt', '../blobs/abc');
      return tree();
    };
    const copy = async (mode: string, names = ['f.txt']) => {
      const response = await transfer(from, 'cache/one', names, mode);
      const files = await run(response.json().jobId);
      expect(files.map((f) => f.error)).toEqual(names.map((): undefined => undefined));
      return response.json().jobId as string;
    };

    it('overwrite replaces the link itself and keeps what other names share', async () => {
      const before = prepare();
      await copy('overwrite');
      expect(tree()).toEqual({ ...before, 'data/cache/one/f.txt': 'file source' });
    });

    it('skip leaves the link', async () => {
      const before = prepare();
      await copy('skip');
      expect(tree()).toEqual(before);
    });

    it('rename writes next to the link', async () => {
      const before = prepare();
      await copy('rename');
      expect(tree()).toEqual({ ...before, 'data/cache/one/f-1.txt': 'file source' });
    });

    it('"delete added files" keeps what replaced a link and removes what is new', async () => {
      const before = prepare();
      write('data/src/g.txt', 'source');
      const jobId = await copy('overwrite', ['f.txt', 'g.txt']);
      // As if a further file were still on its way: only a job that has not ended can be cancelled
      transferQueue.getJob(jobId)!.status = 'active';
      await app.inject({ method: 'DELETE', url: `/transfer/${jobId}` });

      const cleanup = await app.inject({ method: 'POST', url: `/transfer/${jobId}/cleanup` });

      expect(cleanup.json()).toMatchObject({ filesDeleted: 1, filesKept: 1 });
      expect(tree()).toEqual({ ...before, 'data/src/g.txt': 'file source', 'data/cache/one/f.txt': 'file source' });
    });
  });

  it('an import replaces a link and keeps what it pointed to', async () => {
    write('data/blob', 'old');
    write('data/org/model/sub/.keep', '');
    link('data/org/model/sub/weights.bin', '../../../blob');
    const before = tree();

    const response = await post('/objects/huggingface-import', {
      destinationType: 'local',
      localLocationId: 'local-0',
      localPath: '',
      modelId: 'org/model',
    });
    await run(response.json().jobId);

    expect(tree()).toEqual({ ...before, 'data/org/model/sub/weights.bin': 'file weights' });
  });

  describe('a link that leads outside', () => {
    it('is listed with its stored target only', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/local/files/local-0/' });
      const entry = (name: string) => response.json().files.find((f: any) => f.name === name);

      for (const name of ['out-file', 'out-dir', 'broken-out']) {
        expect(Object.keys(entry(name)).sort()).toEqual(['name', 'path', 'target', 'type']);
      }
      expect(entry('to-file')).toMatchObject({ type: 'symlink', targetType: 'file', size: 7 });
      expect(entry('to-dir')).toMatchObject({ type: 'symlink', targetType: 'directory' });
    });

    it('does not say where it leads when refused', async () => {
      for (const route of ['view', 'download', 'files']) {
        const response = await get(route, 'out-file');
        expect(response.statusCode).toBeGreaterThanOrEqual(403);
        expect(response.payload).not.toContain(at('outside'));
      }
      expect((await upload('out-file')).payload).not.toContain(at('outside'));
    });
  });

  it.each([
    ['broken', 'Broken link'],
    ['loop', 'leads back to itself'],
    ['out-file', 'leads outside'],
  ])('says why the link %s cannot be read or copied', async (name, reason) => {
    expect((await get('view', name)).json().message).toContain(reason);
    expect((await get('download', name)).json().message).toContain(reason);
    const response = await post('/transfer/check-conflicts', between('', 'holder', [file(name)]));
    expect(response.json().message).toContain(reason);
  });

  describe('a folder with links', () => {
    const skippedLinks = { folder: 1, broken: 1, loop: 1, outside: 1 };
    const prepare = () => {
      write('data/cache/blobs/abc', 'weights');
      write('data/cache/snap/.keep', '');
      link('data/cache/snap/model.bin', '../blobs/abc');
      link('data/cache/snap/blobs', '../blobs');
      link('data/cache/snap/broken', 'nothing');
      link('data/cache/snap/loop', 'loop');
      link('data/cache/snap/out', '../../../outside/secret.txt');
    };

    it('copies links to files as files, and says what it skips', async () => {
      prepare();
      const before = tree();
      const request = between('cache', 'copy', [folder('snap')]);

      const check = await post('/transfer/check-conflicts', request);
      const response = await post('/transfer', request);
      await run(response.json().jobId);

      expect(check.json().skippedLinks).toEqual(skippedLinks);
      expect(check.json().nonConflicting.sort()).toEqual(['snap/.keep', 'snap/model.bin']);
      expect(response.json()).toMatchObject({ fileCount: 2, totalSize: 7, skippedLinks });
      expect(tree()).toEqual({
        ...before,
        'data/copy': 'folder',
        'data/copy/snap': 'folder',
        'data/copy/snap/.keep': 'file ',
        'data/copy/snap/model.bin': 'file weights',
      });
    });

    it('copies a link to a file to S3', async () => {
      prepare();
      s3Mock.on(PutObjectCommand).resolves({ ETag: '"e"' });

      const response = await post('/transfer', {
        ...between('cache', '', [folder('snap')]),
        destination: { type: 's3', locationId: 'bucket', path: '' },
      });
      const files = await run(response.json().jobId);

      expect(files.map((f) => f.destinationPath).sort()).toEqual(['s3:bucket/snap/.keep', 's3:bucket/snap/model.bin']);
      expect(response.json().skippedLinks).toEqual(skippedLinks);
    });

    it('says why when there is nothing else to copy', async () => {
      write('data/only/.keep', '');
      fs.rmSync(at('data/only/.keep'));
      link('data/only/broken', 'nothing');

      const response = await post('/transfer', between('', 'copy', [folder('only')]));

      expect(response.statusCode).toBe(400);
      expect(response.json().skippedLinks).toEqual({ broken: 1 });
    });

    it('transfers a link to a folder like the folder', async () => {
      const response = await post('/transfer', between('', 'copy', [folder('to-dir')]));
      await run(response.json().jobId);

      expect(fs.readFileSync(at('data/copy/to-dir/nested/deep.txt'), 'utf8')).toBe('deep');
    });
  });

  describe('".." after a link', () => {
    it('is refused wherever a path is given', async () => {
      const before = tree();
      const name = 'holder/to-dir/../own.txt';

      expect((await get('view', name)).statusCode).toBe(403);
      expect((await upload(name)).statusCode).toBe(403);
      expect((await mkdir('holder/self/../new')).statusCode).toBe(403);
      expect((await remove('holder/self/..')).statusCode).toBe(403);
      for (const request of [
        between('holder/self/..', 'copy', [file('file.txt')]),
        between('', 'copy', [file('holder/self/../file.txt')]),
        between('src', 'holder/self/..', [file('f.txt')]),
      ]) {
        expect((await post('/transfer', request)).payload).toContain('after a link');
        expect((await post('/transfer/check-conflicts', request)).payload).toContain('after a link');
      }
      const imported = await post('/objects/huggingface-import', {
        destinationType: 'local',
        localLocationId: 'local-0',
        localPath: 'holder/self/..',
        modelId: 'org/model',
      });
      expect(imported.statusCode).toBe(400);

      expect(tree()).toEqual(before);
    });

    it('is not refused after a folder', async () => {
      expect((await get('view', 'dir/nested/../inner.txt')).payload).toBe('inner');
    });
  });

  describe.each([
    ['has a trailing slash', () => `${data}/`],
    ['has double slashes', () => `${root}//data//`],
    [
      'is a link',
      () => {
        link('alias', 'data');
        return at('alias');
      },
    ],
    [
      'lies behind a link',
      () => {
        link('alias', '.');
        return at('alias/data/');
      },
    ],
  ])('a location that %s', (_name, configure) => {
    beforeEach(() => {
      (getLocalStoragePaths as jest.Mock).mockReturnValue([configure()]);
    });

    it('works, and nothing leaves it', async () => {
      const before = tree();

      const listed = await app.inject({ method: 'GET', url: '/api/local/files/local-0/' });
      expect(listed.json().files.find((f: any) => f.name === 'to-file')).toMatchObject({ size: 7 });
      expect((await get('view', 'to-dir/inner.txt')).payload).toBe('inner');
      expect((await get('download', 'file.txt')).payload).toBe('content');
      expect((await upload('new/deep/f.txt')).statusCode).toBe(200);
      expect((await mkdir('made/here')).statusCode).toBe(200);
      expect((await remove('out-dir')).statusCode).toBe(200);
      expect((await remove('dir/inner.txt')).statusCode).toBe(200);
      const response = await post('/transfer', between('src', 'copy', [file('f.txt')]));
      expect((await run(response.json().jobId))[0].error).toBeUndefined();
      expect((await get('view', 'out-file')).statusCode).toBe(403);
      expect((await mkdir('../evil')).statusCode).toBe(403);
      expect((await remove('to-dir/..')).statusCode).toBe(403);
      expect((await remove('dir/..')).statusCode).toBe(400);

      const after = without(before, 'data/out-dir', 'data/dir/inner.txt');
      expect(tree()).toEqual({
        ...after,
        'data/new': 'folder',
        'data/new/deep': 'folder',
        'data/new/deep/f.txt': 'file uploaded',
        'data/made': 'folder',
        'data/made/here': 'folder',
        'data/copy': 'folder',
        'data/copy/f.txt': 'file source',
      });
    });
  });

  describe('a rejected upload', () => {
    const limit = getMaxFileSizeBytes as jest.Mock;
    afterEach(() => {
      limit.mockReturnValue(1024 * 1024 * 1024);
    });

    it.each(['new/deeper/f.exe', 'new/deeper/noextension', 'dir/new/noextension'])(
      'for its type leaves no folder of %s',
      async (name) => {
        const before = tree();

        expect((await upload(name)).statusCode).toBe(400);

        expect(tree()).toEqual(before);
      },
    );

    it('for its size leaves no folder', async () => {
      limit.mockReturnValue(4);
      const before = tree();

      expect((await upload('new/deeper/f.txt')).statusCode).toBe(413);

      expect(tree()).toEqual(before);
    });

    it('for the quota leaves no folder', async () => {
      const count = getQuotaStatus('local-0').currentFileCount;
      updateQuota('local-0', 0, 1e12);
      const before = tree();

      const response = await upload('new/deeper/f.txt');
      updateQuota('local-0', 0, count - getQuotaStatus('local-0').currentFileCount);

      expect(response.statusCode).toBe(413);
      expect(tree()).toEqual(before);
    });

    it('without a file leaves no folder', async () => {
      const before = tree();

      const response = await app.inject({ method: 'POST', url: url('files', 'new/deeper/f.txt') });

      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(tree()).toEqual(before);
    });

    it('keeps a folder that something else has been put into meanwhile', async () => {
      limit.mockImplementation(() => {
        write('data/new/other.txt', 'other');
        return 4;
      });
      const before = tree();

      expect((await upload('new/deeper/f.txt')).statusCode).toBe(413);

      expect(tree()).toEqual({ ...before, 'data/new': 'folder', 'data/new/other.txt': 'file other' });
    });
  });

  describe('parallel requests', () => {
    it('lose no upload into a new folder when others are rejected or ask for the folder', async () => {
      for (let round = 0; round < 25; round++) {
        const names = ['a.txt', 'LICENSE', 'b.txt', 'Makefile', 'c.txt', 'd.txt'].map((n) => `p${round}/src/${n}`);
        const answers = await Promise.all([...names.map((name) => upload(name)), mkdir(`p${round}/src`)]);

        expect(answers.map((a) => a.statusCode)).toEqual([200, 400, 200, 400, 200, 200, 200]);
        expect(fs.readdirSync(at(`data/p${round}/src`)).sort()).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
      }
    });

    it('keep a new folder that an upload in the same folder is rejected from', async () => {
      for (let round = 0; round < 50; round++) {
        const [, created] = await Promise.all([upload(`m${round}/LICENSE`), mkdir(`m${round}`)]);

        expect(created.statusCode).toBe(200);
        expect(fs.existsSync(at(`data/m${round}`))).toBe(true);
      }
    });
  });

  describe('a location that does not exist', () => {
    beforeEach(() => {
      (getLocalStoragePaths as jest.Mock).mockReturnValue([data, at('not/mounted'), at('gone')]);
    });
    const request = (method: 'GET' | 'POST' | 'DELETE', route: string, location: number, name: string) =>
      app.inject({ method, url: url(route, name).replace('local-0', `local-${location}`) });

    it.each([1, 2])('is not created by anything, location %d', async (location) => {
      const before = tree();
      const form = new FormData();
      form.append('file', Buffer.from('x'), { filename: 'f.txt' });

      for (const name of ['f.txt', 'new/f.txt']) {
        const uploaded = await app.inject({
          method: 'POST',
          url: url('files', name).replace('local-0', `local-${location}`),
          headers: form.getHeaders(),
          payload: form.getBuffer(),
        });
        expect(uploaded.statusCode).toBe(404);
        expect((await request('POST', 'directories', location, name)).statusCode).toBe(404);
        expect((await request('DELETE', 'files', location, name)).statusCode).toBe(404);
      }
      expect((await request('POST', 'directories', location, '.')).statusCode).toBe(404);

      for (const [to, from] of [
        ['', 'local'],
        ['new', 's3'],
      ] as const) {
        const response = await app.inject({
          method: 'POST',
          url: '/transfer',
          payload: {
            source: sources[from],
            destination: { type: 'local', locationId: `local-${location}`, path: to },
            items: [file('f.txt')],
            conflictResolution: 'overwrite',
          },
        });
        const [copied] = await run(response.json().jobId);
        expect(copied.status).toBe('error');
      }
      expect(tree()).toEqual(before);
    });
  });

  const copy = (from: string, to: string, items: object[]) =>
    app.inject({
      method: 'POST',
      url: '/transfer',
      payload: {
        source: { type: 'local', locationId: 'local-0', path: from },
        destination: { type: 'local', locationId: 'local-0', path: to },
        items,
        conflictResolution: 'overwrite',
      },
    });
  const check = (from: string, to: string, items: object[]) =>
    app.inject({
      method: 'POST',
      url: '/transfer/check-conflicts',
      payload: {
        source: { type: 'local', locationId: 'local-0', path: from },
        destination: { type: 'local', locationId: 'local-0', path: to },
        items,
      },
    });

  describe('a link whose target cannot be read', () => {
    const realpath = fs.promises.realpath;
    afterEach(() => jest.restoreAllMocks());

    it.each(['EACCES', 'EIO'])('is skipped and counted in a folder transfer, on %s', async (code) => {
      write('data/pack/own.txt', 'own');
      link('data/pack/locked', '../file.txt');
      link('data/pack/below-a-file', '../file.txt/x');
      jest.spyOn(fs.promises, 'realpath').mockImplementation((async (target: string) => {
        if (target.endsWith('locked')) throw Object.assign(new Error(`${code}: ${target}`), { code });
        return realpath(target);
      }) as any);

      const checked = await check('', 'copies', [folder('pack')]);
      expect(checked.statusCode).toBe(200);
      expect(checked.json().skippedLinks).toEqual({ unreadable: 1, broken: 1 });
      expect(checked.body).not.toContain(root);

      const response = await copy('', 'copies', [folder('pack')]);
      expect((await run(response.json().jobId)).map((f) => f.status)).toEqual(['completed']);
      expect(fs.readdirSync(at('data/copies/pack'))).toEqual(['own.txt']);
    });
  });

  describe('a link as the name of an upload or download', () => {
    it('answers that the name is taken, whatever the target is called', async () => {
      write('data/blob', 'blob');
      link('data/model.json', 'blob');
      const before = tree();

      expect((await upload('model.json')).statusCode).toBe(409);
      expect(tree()).toEqual(before);
    });

    it('checks the type of the name that the file would get', async () => {
      link('data/run.sh', 'file.txt');
      const before = tree();

      expect((await upload('run.sh')).statusCode).toBe(400);
      expect((await upload('new.sh')).statusCode).toBe(400);
      expect((await upload('to-dir/new.sh/.')).statusCode).toBe(400);
      expect(tree()).toEqual(before);
    });

    it('gives a download the name as it is stored', async () => {
      const composed = 'caf\u00e9.txt';
      write(`data/${composed}`, 'x');

      const response = await get('download', composed.normalize('NFD'));

      expect(response.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent(composed)}`);
    });
  });

  describe('a folder copied onto itself', () => {
    it.each(['', 'self-of-root'])('keeps its links, to %j', async (to) => {
      link('data/self-of-root', '.');
      link('data/dir/to-inner', 'inner.txt');
      link('data/dir/nested/up', '../inner.txt');
      const before = tree();

      const response = await copy('', to, [folder('dir'), file('to-file')]);
      const files = await run(response.json().jobId);

      expect(files.map((f) => f.status)).toEqual(files.map(() => 'completed'));
      expect(files).toHaveLength(5);
      expect(tree()).toEqual(before);
    });
  });

  describe('conflict check', () => {
    it('finds files behind a link to a folder at the destination', async () => {
      write('data/from/linkdir/inner.txt', 'new');
      write('data/from/linkdir/nested/deep.txt', 'new');
      write('data/from/linkdir/other.txt', 'new');
      write('data/to/.keep', '');
      link('data/to/linkdir', '../dir');

      const response = await check('from', 'to', [folder('linkdir')]);

      expect(response.json().conflicts.sort()).toEqual(['linkdir/inner.txt', 'linkdir/nested/deep.txt']);
      expect(response.json().nonConflicting).toEqual(['linkdir/other.txt']);
    });
  });

  describe('a plain mistake', () => {
    it.each([
      ['a new folder where a file is', () => mkdir('file.txt'), 409],
      ['a new folder below a file', () => mkdir('file.txt/x'), 409],
      ['an upload below a file', () => upload('file.txt/x.txt'), 409],
      ['listing a file', () => get('files', 'file.txt'), 400],
      ['listing what is not there', () => get('files', 'nothing'), 404],
      ['viewing a folder', () => get('view', 'dir'), 400],
      ['downloading a folder', () => get('download', 'dir'), 400],
      ['viewing below a file', () => get('view', 'file.txt/x'), 404],
      ['deleting below a file', () => remove('file.txt/x'), 404],
      ['viewing a file as a folder', () => get('view', 'file.txt/'), 404],
      ['a transfer of a looping link as a folder', () => copy('', 'copies', [folder('loop')]), 404],
      ['a check of a looping destination', () => check('', 'loop', [file('file.txt')]), 200],
      ['a transfer of a missing file', () => copy('', 'copies', [file('nothing')]), 404],
      ['a transfer of a missing folder', () => copy('', 'copies', [folder('nothing')]), 404],
      ['a transfer of a file as a folder', () => copy('', 'copies', [folder('file.txt')]), 400],
      ['a transfer of a folder as a file', () => copy('', 'copies', [file('dir')]), 400],
      ['a transfer from outside', () => copy('', 'copies', [file('out-file')]), 403],
      ['a transfer of a broken link', () => copy('', 'copies', [file('broken')]), 404],
      ['a check of a destination outside', () => check('', 'out-dir', [file('file.txt')]), 403],
    ])('is answered as such: %s', async (_what, request, status) => {
      const before = tree();

      expect((await request()).statusCode).toBe(status);
      expect(tree()).toEqual(before);
    });
  });

  describe('what lies outside', () => {
    beforeEach(() => {
      link('data/there.txt', '../outside/secret.txt');
      link('data/absent.txt', '../outside/nothing.txt');
    });
    const requests: [string, (name: string) => Promise<{ statusCode: number; body: string }>][] = [
      ['view', (name) => get('view', name)],
      ['download', (name) => get('download', name)],
      ['list', (name) => get('files', name)],
      ['upload', (name) => upload(name)],
      ['new folder', (name) => mkdir(name)],
      ['transfer', (name) => copy('', 'copies', [file(name)])],
    ];

    it.each(requests)('answers %s the same whether the target exists or not', async (_route, request) => {
      for (const [there, absent] of [
        ['there.txt', 'absent.txt'],
        ['out-dir/secret.txt', 'out-dir/nothing.txt'],
        ['out-dir/secret.txt/x.txt', 'out-dir/nothing/x.txt'],
      ]) {
        const first = await request(there);
        const second = await request(absent);
        expect([there, first.statusCode]).toEqual([there, 403]);
        expect(second.statusCode).toBe(403);
        expect(second.body.replace(/nothing(\.txt)?/g, 'secret.txt').replace('absent', 'there')).toBe(first.body);
      }
    });

    it('counts a link that leads outside as such in a folder transfer', async () => {
      link('data/holder/absent', '../../outside/nothing');

      const response = await check('', 'copies', [folder('holder')]);

      expect(response.json().skippedLinks.outside).toBe(3);
      expect(response.json().skippedLinks.broken).toBeUndefined();
    });
  });

  describe('a location that is a link', () => {
    it('is not named by where it leads in messages', async () => {
      link('alias', 'data');
      (getLocalStoragePaths as jest.Mock).mockReturnValue([at('alias')]);

      const listed = await get('files', 'file.txt');

      expect(listed.statusCode).toBe(400);
      expect(listed.json().message).toBe(`Not a directory: ${at('alias/file.txt')}`);
    });
  });

  describe('empty S3 folders and their markers', () => {
    // A folder with a file, an empty subfolder, and a subfolder whose .s3keep has content
    const objects: Record<string, string> = {
      'models/a.txt': 'aaa',
      'models/empty/.s3keep': '',
      'models/deep/er/.s3keep': '',
      'models/notes/.s3keep': 'kept',
      'bare/.s3keep': '',
    };
    beforeEach(() => {
      s3Mock.on(ListObjectsV2Command).callsFake(async (input) => ({
        Contents: Object.entries(objects)
          .filter(([key]) => key.startsWith(input.Prefix ?? ''))
          .map(([Key, body]) => ({ Key, Size: body.length })),
      }));
      s3Mock.on(HeadObjectCommand).callsFake(async (input) => {
        if (input.Key in objects) return { ContentLength: objects[input.Key].length };
        throw new NotFound({ message: 'Not Found', $metadata: { httpStatusCode: 404 } });
      });
      s3Mock.on(GetObjectCommand).callsFake(async (input) => ({
        Body: Readable.from(objects[input.Key] ? [Buffer.from(objects[input.Key])] : []),
        ContentLength: objects[input.Key].length,
      }));
    });
    const request = (url: string, names: string[], to: string, mode = 'overwrite') =>
      app.inject({
        method: 'POST',
        url,
        payload: {
          source: sources.s3,
          destination: { type: 'local', locationId: 'local-0', path: to },
          items: names.map(folder),
          ...(url === '/transfer' && { conflictResolution: mode }),
        },
      });

    it('become folders in local storage, and a .s3keep with content stays a file', async () => {
      const before = tree();

      const response = await request('/transfer', ['models', 'bare'], 'got');
      const files = await run(response.json().jobId);

      expect(files.map((f) => f.status)).toEqual(files.map(() => 'completed'));
      expect(tree()).toEqual({
        ...before,
        'data/got': 'folder',
        'data/got/bare': 'folder',
        'data/got/models': 'folder',
        'data/got/models/a.txt': 'file aaa',
        'data/got/models/deep': 'folder',
        'data/got/models/deep/er': 'folder',
        'data/got/models/empty': 'folder',
        'data/got/models/notes': 'folder',
        'data/got/models/notes/.s3keep': 'file kept',
      });
      expect(files.filter((f) => f.written).map((f) => f.written!.path.split('got/')[1])).toEqual([
        'models/a.txt',
        'models/notes/.s3keep',
      ]);
    });

    it.each(['overwrite', 'skip', 'rename'])('never replace what is there, nor get a second name, %s', async (mode) => {
      write('data/got/bare/.s3keep', 'mine');
      const before = tree();

      const response = await request('/transfer', ['bare'], 'got', mode);
      const [file] = await run(response.json().jobId);

      expect(file.status).toBe('completed');
      expect(tree()).toEqual(before);
    });

    it('are not conflicts, but a .s3keep with content is', async () => {
      write('data/got/models/notes/.s3keep', 'mine');
      write('data/got/models/empty/.s3keep', 'mine');

      const response = await request('/transfer/check-conflicts', ['models'], 'got');

      expect(response.json().conflicts).toEqual(['models/notes/.s3keep']);
      expect(response.json().nonConflicting).toEqual(['models/a.txt']);
    });

    it('a .s3keep file of local storage is uploaded with its content', async () => {
      write('data/pack/.s3keep', 'kept');
      fs.mkdirSync(at('data/pack/empty'));
      const bodies: Record<string, number> = {};
      s3Mock.on(PutObjectCommand).callsFake(async (input) => {
        let size = 0;
        if (typeof input.Body === 'string') size = input.Body.length;
        else if (Buffer.isBuffer(input.Body)) size = input.Body.length;
        else for await (const chunk of input.Body) size += chunk.length;
        bodies[input.Key] = size;
        return { ETag: '"x"' };
      });

      const response = await app.inject({
        method: 'POST',
        url: '/transfer',
        payload: {
          source: { type: 'local', locationId: 'local-0', path: '' },
          destination: { type: 's3', locationId: 'source', path: 'up' },
          items: [folder('pack')],
          conflictResolution: 'overwrite',
        },
      });
      await run(response.json().jobId);

      expect(bodies).toEqual({ 'up/pack/.s3keep': 4, 'up/pack/empty/.s3keep': 0 });
    });
  });

  describe('a subfolder that may not be read', () => {
    const { readdir, stat } = fs.promises;
    afterEach(() => jest.restoreAllMocks());
    const denied = () => Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });

    it.each(['listed', 'entered'])('is left out and counted when it cannot be %s', async (how) => {
      write('data/pack/own.txt', 'own');
      write('data/pack/locked/a.txt', 'a');
      write('data/pack/locked/b.txt', 'b');
      write('data/pack/open/c.txt', 'c');
      const locked = `${path.sep}locked`;
      if (how === 'listed') {
        jest.spyOn(fs.promises, 'readdir').mockImplementation((async (target: string, options: any) => {
          if (target.endsWith(locked)) throw denied();
          return readdir(target, options);
        }) as any);
      } else {
        jest.spyOn(fs.promises, 'stat').mockImplementation((async (target: string) => {
          if (target.includes(`${locked}${path.sep}`)) throw denied();
          return stat(target);
        }) as any);
      }

      const checked = await check('', 'copies', [folder('pack')]);
      expect(checked.json().skippedLinks).toEqual({ unreadableFolders: 1 });
      const response = await copy('', 'copies', [folder('pack')]);
      const files = await run(response.json().jobId);
      jest.restoreAllMocks();

      expect(files.map((f) => f.status)).toEqual(['completed', 'completed']);
      expect(fs.readdirSync(at('data/copies/pack')).sort()).toEqual(['open', 'own.txt']);
    });
  });

  describe('temporary files', () => {
    const temp = '.s4-upload-00000000-0000-4000-8000-000000000000.tmp';
    const temps = () => fs.readdirSync(at('data/dir')).filter((name) => name.endsWith('.tmp'));
    afterEach(() => jest.restoreAllMocks());

    it('that could not be removed are removed by the next listing', async () => {
      const { rm } = fs.promises;
      jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      jest.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      jest.spyOn(fs.promises, 'rm').mockImplementation((async (target: string, options: any) => {
        if (target.endsWith('.tmp')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return rm(target, options);
      }) as any);

      expect((await upload('dir/new.txt')).statusCode).toBe(403);
      expect(temps()).toHaveLength(1);
      jest.restoreAllMocks();
      await get('files', 'dir');

      expect(temps()).toEqual([]);
    });

    it('of a stopped server are removed a day later, and not before', async () => {
      write(`data/dir/${temp}`, 'half');
      await get('files', 'dir');
      expect(temps()).toEqual([temp]);

      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      fs.utimesSync(at(`data/dir/${temp}`), old, old);
      await get('files', 'dir');

      expect(temps()).toEqual([]);
    });

    it('have names that nothing else can be given', async () => {
      const before = tree();

      expect((await upload(`dir/${temp}`)).statusCode).toBe(400);
      write(`data/src/${temp}`, 'x');
      const response = await copy('src', 'dir', [file(temp)]);
      const [copied] = await run(response.json().jobId);

      expect(copied.status).toBe('error');
      expect(tree()).toEqual({ ...before, [`data/src/${temp}`]: 'file x' });
    });

    it('of an upload into a folder that moved to another file system give a conflict', async () => {
      const exdev = Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      jest.spyOn(fs.promises, 'link').mockRejectedValue(exdev);
      jest.spyOn(fs.promises, 'rename').mockRejectedValue(exdev);
      const before = tree();

      expect((await upload('dir/new.txt')).statusCode).toBe(409);
      expect(tree()).toEqual(before);
    });
  });

  describe('a name that is too long', () => {
    const long = 'x'.repeat(300);
    it.each([
      ['mkdir', () => mkdir(long)],
      ['mkdir below new folders', () => mkdir(`a/${long}/b`)],
      ['view', () => get('view', `${long}.txt`)],
      ['download', () => get('download', `${long}.txt`)],
      ['list', () => get('files', long)],
      ['upload', () => upload(`${long}.txt`)],
      ['delete', () => remove(long)],
    ])('is answered 400 by %s', async (_route, request) => {
      expect((await request()).statusCode).toBe(400);
    });
  });

  describe('answers', () => {
    afterEach(() => jest.restoreAllMocks());

    it('use the same words for conflict checks as the local routes', async () => {
      expect((await check('', 'out-dir', [file('file.txt')])).json().error).toBe('Forbidden');
      expect((await check('', 'copies', [file('nothing')])).json().error).toBe('Not Found');
    });

    it('say that permission is denied for a location that may not be accessed', async () => {
      const { stat } = fs.promises;
      jest.spyOn(fs.promises, 'stat').mockImplementation((async (target: string) => {
        if (target === data) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return stat(target);
      }) as any);

      expect((await mkdir('new')).statusCode).toBe(403);
    });

    it('tells two files apart whose inode numbers are the same as JavaScript numbers', async () => {
      write('data/copies/file.txt', 'old');
      const { lstat } = fs.promises;
      jest.spyOn(fs.promises, 'lstat').mockImplementation((async (target: string, options: any) => {
        const inos: Record<string, bigint> = {
          [at('data/file.txt')]: BigInt('9007199254740992'),
          [at('data/copies/file.txt')]: BigInt('9007199254740993'),
        };
        const stats: any = await lstat(target, options);
        if (target in inos) {
          stats.ino = options?.bigint ? inos[target] : Number(inos[target]);
          stats.dev = options?.bigint ? BigInt(1) : 1;
        }
        return stats;
      }) as any);

      const response = await copy('', 'copies', [file('file.txt')]);
      await run(response.json().jobId);

      expect(fs.readFileSync(at('data/copies/file.txt'), 'utf8')).toBe('content');
    });
  });
});
