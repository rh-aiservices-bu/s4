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

it('keeps one older file of at most 10 MB, with the lines in order', async () => {
  const long = (n: number) => `/${n}/${'x'.repeat(3 * 1024 * 1024)}`;
  for (let n = 1; n <= 7; n++) logAccess(request(long(n)));

  const numbers = (file: string) => paths(file).map((p: string) => p.split('/')[1]);
  expect(numbers('access.log.1')).toEqual(['4', '5', '6']);
  expect(numbers('access.log')).toEqual(['7']);
  expect(fs.statSync(path.join(mockDir, 'access.log.1')).size).toBeLessThanOrEqual(10 * 1024 * 1024);
  expect((await getLastAccessLogEntry())[0].path).toBe(long(7));
});
