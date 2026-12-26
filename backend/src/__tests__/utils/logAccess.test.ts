import fs from 'fs';
import os from 'os';
import path from 'path';
import { FastifyRequest } from 'fastify';

let mockDir: string;
jest.mock('../../utils/constants', () => ({
  get LOG_DIR() {
    return mockDir;
  },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { logAccess, getLastAccessLogEntry } = require('../../utils/logAccess');

const request = (url: string) => ({ raw: { url }, method: 'GET' }) as unknown as FastifyRequest;
const paths = (file: string) =>
  fs
    .readFileSync(path.join(mockDir, file), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).path);

beforeEach(() => {
  mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4-access-'));
});
afterEach(() => fs.rmSync(mockDir, { recursive: true, force: true }));

const log = () => path.join(mockDir, 'access.log');

it('keeps one older file of at most 10 MB, with the lines in order', () => {
  logAccess(request('/1'));
  fs.appendFileSync(log(), `${' '.repeat(10 * 1024 * 1024 - 250)}\n`);
  logAccess(request('/2'));
  logAccess(request('/3'));

  expect(fs.statSync(`${log()}.1`).size).toBeLessThanOrEqual(10 * 1024 * 1024);
  expect(fs.readFileSync(`${log()}.1`, 'utf8')).toContain('"path":"/1"');
  expect(paths('access.log')).toEqual(['/2', '/3']);
  expect(paths('access.log.1')[0]).toBe('/1');
});

it.each([
  ['longer than one read', `/${'ü'.repeat(3000)}`],
  ['short', '/a'],
])('reads a last line that is %s', async (_how, url) => {
  logAccess(request('/before'));
  logAccess(request(url));
  fs.appendFileSync(log(), '\n\n');

  expect((await getLastAccessLogEntry())[0].path).toBe(url);
});

it.each(['{"id":"s4","last_act', 'null', '7', '[]'])(
  'answers as for no entry when the last line is %s',
  async (line) => {
    logAccess(request('/a'));
    fs.appendFileSync(log(), line);

    expect(await getLastAccessLogEntry()).toEqual([expect.objectContaining({ execution_state: 'alive' })]);
  },
);
