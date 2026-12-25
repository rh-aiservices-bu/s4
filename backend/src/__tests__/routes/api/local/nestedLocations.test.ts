/** Locations configured inside one another, with real directories */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));

import fs from 'fs';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import localRoutes from '../../../../routes/api/local';
import { updateLocalStoragePaths } from '../../../../utils/config';
import { findNestedLocations } from '../../../../utils/nestedLocations';

describe('Local storage locations inside one another', () => {
  let app: FastifyInstance;
  let root: string;
  let outer: string;

  const remove = (location: string, name: string) =>
    app.inject({ method: 'DELETE', url: `/files/${location}/${Buffer.from(name).toString('base64')}` });

  beforeAll(async () => {
    app = Fastify();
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

  it('reports each pair', async () => {
    const paths = [path.join(outer, 'sub'), outer, `${outer}-other`, outer];

    expect(await findNestedLocations(paths)).toEqual([
      { outer: paths[1], inner: paths[0] },
      { outer: paths[3], inner: paths[0] },
      { outer: paths[1], inner: paths[3] },
    ]);
  });
});
