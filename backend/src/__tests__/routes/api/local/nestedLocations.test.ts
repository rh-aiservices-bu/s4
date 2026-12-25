/** Locations configured inside one another, with real directories */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));

import fs from 'fs';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import FormData from 'form-data';
import localRoutes from '../../../../routes/api/local';
import { updateLocalStoragePaths } from '../../../../utils/config';
import { findNestedLocations } from '../../../../utils/nestedLocations';
import { getQuotaStatus } from '../../../../utils/quotaManager';

describe('Local storage locations inside one another', () => {
  let app: FastifyInstance;
  let root: string;
  let outer: string;

  const remove = (location: string, name: string) =>
    app.inject({ method: 'DELETE', url: `/files/${location}/${Buffer.from(name).toString('base64')}` });

  beforeAll(async () => {
    app = Fastify();
    await app.register(multipart);
    await app.register(localRoutes);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's4-nested-test-')));
    outer = path.join(root, 'data');
    for (const dir of ['sub', 'a/b/c', 'a/other', 'sub-2']) {
      fs.mkdirSync(path.join(outer, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(outer, 'sub/file'), 'x');
    updateLocalStoragePaths([outer, path.join(outer, 'sub'), path.join(outer, 'a/b')]);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['is another location', 'sub', 'local-1'],
    ['contains another location', 'a', 'local-2'],
  ])('keeps a folder that %s', async (_label, name, held) => {
    const response = await remove('local-0', name);

    expect(response.statusCode).toBe(400);
    expect(response.json().message).toContain(held);
    expect(fs.existsSync(path.join(outer, 'sub/file'))).toBe(true);
    expect(fs.existsSync(path.join(outer, 'a/b/c'))).toBe(true);
  });

  it.each([
    ['local-0', 'a/other'],
    ['local-0', 'a/b/c'],
    ['local-0', 'sub/file'],
    ['local-0', 'sub-2'],
    ['local-1', 'file'],
  ])('still deletes what holds no other location (%s, %s)', async (location, name) => {
    expect((await remove(location, name)).statusCode).toBe(200);
  });

  it('keeps a folder through which a location is reached by a link that leads elsewhere', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(outer, 'linked'));
    const link = path.join(outer, 'linked/l');
    fs.symlinkSync(elsewhere, link);
    updateLocalStoragePaths([outer, link]);

    const response = await remove('local-0', 'linked');

    expect(response.statusCode).toBe(400);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(await findNestedLocations([outer, link])).toEqual([{ outer, inner: link }]);
  });

  describe('with links', () => {
    // A location configured through a link in the outer one, which leads out of it
    const prepare = () => {
      const elsewhere = path.join(root, 'elsewhere');
      fs.mkdirSync(path.join(elsewhere, 'sub'), { recursive: true });
      fs.mkdirSync(path.join(outer, 'linked/deeper'), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(outer, 'linked/deeper/l'));
      fs.symlinkSync(path.join(outer, 'linked/deeper/l'), path.join(root, 'alias'));
      fs.symlinkSync('sub', path.join(outer, 'to-sub'));
      return elsewhere;
    };
    const tree = () => fs.readdirSync(root, { recursive: true }).sort();

    it.each([
      ['the link that a location is configured as', 'linked/deeper/l', 'linked/deeper/l'],
      ['a link on the way to a location', 'linked/deeper/l', 'linked/deeper/l/sub'],
      ['a folder above a link on the way', 'linked', 'linked/deeper/l/sub'],
      ['a link in the chain of a location that is a link', 'linked/deeper/l', '../alias'],
    ])('keeps %s', async (_what, name, location) => {
      prepare();
      updateLocalStoragePaths([outer, path.join(outer, location)]);
      const before = tree();

      const response = await remove('local-0', name);

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('local-1');
      expect(tree()).toEqual(before);
    });

    it('deletes a link to a location, which is not on the way to it', async () => {
      prepare();

      expect((await remove('local-0', 'to-sub')).statusCode).toBe(200);
      expect(fs.existsSync(path.join(outer, 'sub/file'))).toBe(true);
    });
  });

  describe('the quota of uploaded files', () => {
    const count = () => getQuotaStatus('local-0').currentFileCount + getQuotaStatus('local-1').currentFileCount;
    const upload = (location: string, name: string) => {
      const form = new FormData();
      form.append('file', Buffer.from('content'), { filename: 'f.txt' });
      return app.inject({
        method: 'POST',
        url: `/files/${location}/${Buffer.from(name).toString('base64')}`,
        headers: form.getHeaders(),
        payload: form.getBuffer(),
      });
    };

    beforeEach(() => {
      fs.symlinkSync(outer, path.join(root, 'alias'));
      fs.symlinkSync('a/other', path.join(outer, 'shortcut'));
      // local-0 is a link to the outer folder, local-1 lies behind a link to a folder in it
      updateLocalStoragePaths([path.join(root, 'alias'), path.join(outer, 'shortcut')]);
    });

    it.each([
      ['local-0', 'a/other/n/f.txt', 'local-1', 'n/f.txt'],
      ['local-1', 'f.txt', 'local-0', 'a/other/f.txt'],
      ['local-0', 'shortcut/f.txt', 'local-0', 'a/other/f.txt'],
      ['local-1', 'n/f.txt', 'local-0', 'shortcut/n'],
      ['local-0', 'a/other/f.txt', 'local-0', 'a'],
    ])('is freed: uploaded to %s %s, deleted as %s %s', async (to, name, from, deleted) => {
      // local-1 must not be on the way of what is deleted
      if (deleted === 'a') updateLocalStoragePaths([path.join(root, 'alias'), outer]);
      const before = count();

      expect((await upload(to, name)).statusCode).toBe(200);
      expect(count()).toBe(before + 1);
      expect((await remove(from, deleted)).statusCode).toBe(200);
      expect(count()).toBe(before);
    });

    it('stays when only a link to the folder is deleted', async () => {
      updateLocalStoragePaths([path.join(root, 'alias')]);
      await upload('local-0', 'a/other/f.txt');
      const before = count();

      expect((await remove('local-0', 'shortcut')).statusCode).toBe(200);
      expect(count()).toBe(before);
    });
  });

  it('reports each pair', async () => {
    const paths = [path.join(outer, 'sub'), outer, `${outer}-other`, outer];

    expect(await findNestedLocations(paths)).toEqual([
      { outer: paths[1], inner: paths[0] },
      { outer: paths[3], inner: paths[0] },
      { outer: paths[1], inner: paths[3] },
    ]);
  });
});
