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
import { S3Client, HeadObjectCommand, GetObjectCommand, NotFound } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import localRoutes from '../../../../routes/api/local';
import transferRoutes from '../../../../routes/api/transfer';
import objectRoutes from '../../../../routes/api/objects';
import { getS3Config, getLocalStoragePaths } from '../../../../utils/config';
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
      updateQuota('local-0', 1000, 100);
      const used = getQuotaStatus('local-0');
      const bytes = used.currentStorageBytes;
      const count = used.currentFileCount;

      const response = await remove('holder');

      expect(response.statusCode).toBe(200);
      expect(response.json().itemCount).toBe(7);
      expect(tree()).toEqual(without(before, 'data/holder'));
      // Its one file and the folder itself: links free nothing
      expect(getQuotaStatus('local-0').currentStorageBytes).toBe(bytes - 3);
      expect(getQuotaStatus('local-0').currentFileCount).toBe(count - 2);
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
      ['to-dir/..', 400],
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
      ['broken-out', 404],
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
    ['broken-out/new/f.txt', 404],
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
      ['broken-out', 409],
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

    it.each(['broken', 'broken-out', 'loop'])('a new folder named like the link %s is refused', async (name) => {
      const before = tree();

      expect((await mkdir(name)).statusCode).toBe(404);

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

    describe.each(['broken', 'broken-out', 'loop'])('onto the link %s', (name) => {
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
});
