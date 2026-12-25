/**
 * Local uploads against a real directory, the real configuration and real multipart
 * requests. The multipart plugin is registered without options, as server.ts does:
 * its default file size limit is Fastify's body limit (1 MiB).
 */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/rateLimit', () => ({
  checkRateLimit: jest.fn().mockReturnValue(false),
  getRateLimitResetTime: jest.fn().mockReturnValue(0),
}));

import { randomBytes, randomUUID } from 'crypto';
import fs from 'fs';
import http from 'http';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import FormData from 'form-data';
import { sendThenRead } from '../../../utils/rawUpload';
import localRoutes from '../../../../routes/api/local';
import { getMaxFileSizeGB, updateLocalStoragePaths, updateMaxFileSizeGB } from '../../../../utils/config';
import { listLocalDirectoryRecursive } from '../../../../utils/directoryListing';
import { publishNewFile } from '../../../../utils/localStorage';
import { getQuotaStatus, updateQuota } from '../../../../utils/quotaManager';

const MiB = 1024 * 1024;
const LIMIT = 2 * MiB;

describe('Local storage upload', () => {
  let app: FastifyInstance;
  let root: string;
  let dir: string;
  const originalLimitGB = getMaxFileSizeGB();

  const setLimit = (bytes: number) => updateMaxFileSizeGB(bytes / (1024 * MiB));
  const urlFor = (name: string) => `/api/local/files/local-0/${Buffer.from(name).toString('base64')}`;

  const upload = (name: string, content: Buffer) => {
    const form = new FormData();
    form.append('file', content, { filename: path.basename(name) });
    return app.inject({ method: 'POST', url: urlFor(name), headers: form.getHeaders(), payload: form.getBuffer() });
  };

  const waitFor = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(condition()).toBe(true);
  };

  beforeAll(async () => {
    app = Fastify();
    await app.register(multipart);
    await app.register(localRoutes, { prefix: '/api/local' });
    await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app.close();
    updateMaxFileSizeGB(originalLimitGB);
  });

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's4-upload-test-')));
    dir = path.join(root, 'data');
    fs.mkdirSync(dir);
    updateLocalStoragePaths([dir]);
    setLimit(LIMIT);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['small', 10, 10],
    ['large', 10, 16 * MiB],
    ['large, after a large first file', LIMIT, 16 * MiB],
  ])(
    'stores only the first of two files and answers when the second is %s',
    async (_label, size, extra) => {
      const { port } = app.server.address() as AddressInfo;

      expect(await sendThenRead(port, urlFor('two.bin'), size, extra)).toBe(200);
      expect(fs.readdirSync(dir)).toEqual(['two.bin']);
      expect(fs.statSync(path.join(dir, 'two.bin')).size).toBe(size);
    },
    20000,
  );

  it.each(['files', 'download', 'view'])('answers HEAD on the root of a location as GET does (%s)', async (route) => {
    const url = `/api/local/${route}/local-0/`;

    const get = await app.inject({ method: 'GET', url });
    const head = await app.inject({ method: 'HEAD', url });

    expect(head.statusCode).toBe(get.statusCode);
    expect(get.statusCode).toBe(route === 'files' ? 200 : 400);
  });

  it('frees as many files of the quota as a deleted folder held', async () => {
    const before = getQuotaStatus('local-0').currentFileCount;
    for (const name of ['kept.bin', 'folder/one.bin', 'folder/sub/two.bin']) {
      expect((await upload(name, Buffer.from('x'))).statusCode).toBe(200);
    }

    expect((await app.inject({ method: 'DELETE', url: urlFor('folder') })).statusCode).toBe(200);

    expect(getQuotaStatus('local-0').currentFileCount).toBe(before + 1);
  });

  it('counts a file once that went away without S4 and was uploaded through an outer location', async () => {
    const inner = path.join(dir, 'inner');
    fs.mkdirSync(inner);
    updateLocalStoragePaths([dir, inner]);
    const used = () => [0, 1].map((i) => getQuotaStatus(`local-${i}`).currentFileCount);
    const [outerBefore, innerBefore] = used();
    const send = async (location: number, name: string) => {
      const form = new FormData();
      form.append('file', Buffer.from('x'), { filename: 'twice.bin' });
      const url = `/api/local/files/local-${location}/${Buffer.from(name).toString('base64')}`;
      expect(
        (await app.inject({ method: 'POST', url, headers: form.getHeaders(), payload: form.getBuffer() })).statusCode,
      ).toBe(200);
    };

    await send(1, 'twice.bin');
    fs.rmSync(path.join(inner, 'twice.bin'));
    await send(0, 'inner/twice.bin');

    expect(used()).toEqual([outerBefore + 1, innerBefore]);
  });

  it('frees only what uploads have counted when files are deleted', async () => {
    const used = () => {
      const { currentFileCount, currentStorageBytes } = getQuotaStatus('local-0');
      return [currentFileCount, currentStorageBytes];
    };
    const [files, bytes] = used();
    const remove = async (name: string) =>
      expect((await app.inject({ method: 'DELETE', url: urlFor(name) })).statusCode).toBe(200);
    const send = async (name: string, size: number) =>
      expect((await upload(name, Buffer.alloc(size))).statusCode).toBe(200);

    await send('mine/a.bin', 3);
    await send('mine/b.bin', 5);
    fs.writeFileSync(path.join(dir, 'other.bin'), 'there before');
    fs.writeFileSync(path.join(dir, 'mine/other.bin'), 'there before');

    await remove('other.bin');
    expect(used()).toEqual([files + 2, bytes + 8]);

    // Written over by something else: what the upload counted is freed, not the new size
    fs.writeFileSync(path.join(dir, 'mine/a.bin'), Buffer.alloc(100));
    await remove('mine/a.bin');
    expect(used()).toEqual([files + 1, bytes + 5]);

    // Removed without S4 and uploaded again: counted once
    fs.rmSync(path.join(dir, 'mine/b.bin'));
    await send('mine/b.bin', 7);
    expect(used()).toEqual([files + 1, bytes + 7]);

    await remove('mine');
    expect(used()).toEqual([files, bytes]);
  });

  it.each([
    ['just over 1 MiB', MiB + 1],
    ['exactly at the limit', LIMIT],
  ])('stores every byte of a file %s', async (_label, size) => {
    const content = randomBytes(size);

    const response = await upload('nested/big.bin', content);

    expect(response.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(dir, 'nested/big.bin')).equals(content)).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'nested'))).toEqual(['big.bin']);
  });

  it('answers 413 and leaves nothing behind one byte over the limit', async () => {
    const response = await upload('big.bin', randomBytes(LIMIT + 1));

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: 'Payload Too Large', message: 'File too large. Maximum size is 2.00 MB' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('reads the maximum size on every request', async () => {
    const content = randomBytes(LIMIT + 1);
    expect((await upload('big.bin', content)).statusCode).toBe(413);

    setLimit(LIMIT + 1);

    expect((await upload('big.bin', content)).statusCode).toBe(200);
    expect(fs.statSync(path.join(dir, 'big.bin')).size).toBe(LIMIT + 1);
  });

  it('gives a new file the default permissions', async () => {
    fs.writeFileSync(path.join(root, 'reference'), '');

    await upload('file.bin', randomBytes(10));

    expect(fs.statSync(path.join(dir, 'file.bin')).mode).toBe(fs.statSync(path.join(root, 'reference')).mode);
  });

  it.each([
    ['within the limit', 10],
    ['over the limit', LIMIT + 1],
  ])('keeps an existing file when an upload %s has its name', async (_label, size) => {
    fs.writeFileSync(path.join(dir, 'file.bin'), 'original');

    const response = await upload('file.bin', randomBytes(size));

    expect(response.statusCode).toBe(409);
    expect(fs.readFileSync(path.join(dir, 'file.bin'), 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['file.bin']);
  });

  it('lets only one of two parallel uploads of the same name succeed', async () => {
    const contents = [randomBytes(MiB + 1), randomBytes(MiB + 2)];

    const responses = await Promise.all(contents.map((content) => upload('same.bin', content)));

    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const winner = contents[responses.findIndex((r) => r.statusCode === 200)];
    expect(fs.readFileSync(path.join(dir, 'same.bin')).equals(winner)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['same.bin']);
  });

  it('stores parallel uploads of different files in one directory', async () => {
    const contents = [randomBytes(MiB + 1), randomBytes(MiB + 2)];

    const responses = await Promise.all(contents.map((content, i) => upload(`${i}.bin`, content)));

    expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
    contents.forEach((content, i) => expect(fs.readFileSync(path.join(dir, `${i}.bin`)).equals(content)).toBe(true));
  });

  it('leaves nothing behind and shows nothing when the client aborts', async () => {
    const boundary = 's4boundary';
    const { port } = app.server.address() as AddressInfo;
    const request = http.request({
      port,
      host: '127.0.0.1',
      method: 'POST',
      path: urlFor('aborted.bin'),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': 2 * MiB },
    });
    request.on('error', () => undefined);
    request.write(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="aborted.bin"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    );
    request.write(randomBytes(1.5 * MiB));
    await waitFor(() => fs.readdirSync(dir).some((name) => fs.statSync(path.join(dir, name)).size > 0));

    // The upload in progress is not part of any listing
    const listing = await app.inject({ method: 'GET', url: '/api/local/files/local-0/' });
    expect(listing.json()).toMatchObject({ files: [], totalCount: 0 });
    expect((await listLocalDirectoryRecursive(dir, '')).files).toEqual([]);

    request.destroy();

    await waitFor(() => fs.readdirSync(dir).length === 0);
  });

  it.each([
    ['ENOSPC', 507, 'Insufficient Storage'],
    ['EIO', 500, 'Internal Server Error'],
  ])('leaves nothing behind when writing fails with %s', async (code, statusCode, error) => {
    jest.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
      fs.writeFileSync(file, 'partial');
      return new Writable({
        write: (_chunk, _encoding, callback) => callback(Object.assign(new Error(code), { code })),
      }) as fs.WriteStream;
    });

    const response = await upload('file.bin', randomBytes(MiB + 1));

    expect(response.statusCode).toBe(statusCode);
    expect(response.json().error).toBe(error);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('does not write through a symlink that points outside the location', async () => {
    fs.symlinkSync(path.join(root, 'outside.bin'), path.join(dir, 'link.bin'));

    const response = await upload('link.bin', randomBytes(10));

    expect(response.statusCode).not.toBe(200);
    expect(fs.existsSync(path.join(root, 'outside.bin'))).toBe(false);
  });

  it('hides only its own temporary files from listings', async () => {
    fs.writeFileSync(path.join(dir, `.s4-upload-${randomUUID()}.tmp`), '');
    fs.writeFileSync(path.join(dir, '.s4-upload-notes.tmp'), '');

    const listing = await app.inject({ method: 'GET', url: '/api/local/files/local-0/' });

    expect(listing.json().files.map((f: { name: string }) => f.name)).toEqual(['.s4-upload-notes.tmp']);
  });

  it.each([
    ['whose name is taken', 'file.bin', 409],
    ['of a blocked type', 'file.exe', 400],
    ['over the quota', 'other.bin', 413],
  ])(
    'answers an upload %s to a client that reads only after sending',
    async (_label, name, statusCode) => {
      fs.writeFileSync(path.join(dir, 'file.bin'), 'original');
      setLimit(64 * MiB);
      const quota = getQuotaStatus('local-0');
      const taken = statusCode === 413 ? quota.maxFileCount - quota.currentFileCount : 0;
      updateQuota('local-0', 0, taken);

      try {
        const { port } = app.server.address() as AddressInfo;
        expect(await sendThenRead(port, urlFor(name), 30 * MiB)).toBe(statusCode);
      } finally {
        updateQuota('local-0', 0, -taken);
      }
    },
    20000,
  );

  it('lets only one of two parallel uploads take the last room in the quota', async () => {
    const quota = getQuotaStatus('local-0');
    const taken = quota.maxFileCount - quota.currentFileCount - 1;
    updateQuota('local-0', 0, taken);

    try {
      const responses = await Promise.all(['a.bin', 'b.bin'].map((name) => upload(name, randomBytes(MiB + 1))));

      expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 413]);
      expect(fs.readdirSync(dir)).toHaveLength(1);
      expect(getQuotaStatus('local-0').currentFileCount).toBe(quota.maxFileCount);
    } finally {
      updateQuota('local-0', 0, -taken - 1);
    }
  });

  it('gives the quota back when the name is taken while the file arrives', async () => {
    const before = { ...getQuotaStatus('local-0') };

    await Promise.all([upload('same.bin', randomBytes(100)), upload('same.bin', randomBytes(100))]);

    expect(getQuotaStatus('local-0').currentFileCount).toBe(before.currentFileCount + 1);
    expect(getQuotaStatus('local-0').currentStorageBytes).toBe(before.currentStorageBytes + 100);
  });

  describe('on a filesystem without hard links', () => {
    beforeEach(() => {
      jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    });

    it('stores an uploaded file', async () => {
      const content = randomBytes(MiB + 1);

      expect((await upload('file.bin', content)).statusCode).toBe(200);

      expect(fs.readFileSync(path.join(dir, 'file.bin')).equals(content)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual(['file.bin']);
    });

    it('gives the name to only one of two files that finish together', async () => {
      const target = path.join(dir, 'file.bin');
      const temps = ['a', 'b'].map((content) => {
        fs.writeFileSync(path.join(dir, content), content);
        return path.join(dir, content);
      });

      const published = await Promise.all(temps.map((temp) => publishNewFile(temp, target)));

      expect([...published].sort()).toEqual([false, true]);
      expect(fs.readFileSync(target, 'utf8')).toBe(published[0] ? 'a' : 'b');
    });

    it('leaves no empty file behind when the rename fails', async () => {
      jest.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
      const before = getQuotaStatus('local-0').currentFileCount;

      expect((await upload('file.bin', randomBytes(100))).statusCode).toBe(500);

      expect(fs.readdirSync(dir)).toEqual([]);
      expect(getQuotaStatus('local-0').currentFileCount).toBe(before);
    });
  });

  it('counts the real file size against the quota, not the maximum', async () => {
    setLimit(200 * 1024 * MiB); // above the 100 GB default quota

    const response = await upload('small.bin', randomBytes(10));

    expect(response.statusCode).toBe(200);
  });
});
