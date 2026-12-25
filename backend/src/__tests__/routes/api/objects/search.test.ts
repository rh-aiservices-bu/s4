/**
 * Searching a folder: names in any script, and every match exactly once however many requests it takes.
 */
import Fastify, { FastifyInstance } from 'fastify';
import { ListObjectsV2Command, ListObjectsV2CommandInput, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import objectsRoutes from '../../../../routes/api/objects';
import { getS3Config } from '../../../../utils/config';
import { clearAllRateLimits } from '../../../../utils/rateLimit';

jest.mock('../../../../utils/config', () => ({
  getS3Config: jest.fn(),
  getMaxFileSizeBytes: jest.fn().mockReturnValue(1024),
  getHFConfig: jest.fn(),
  getMaxConcurrentTransfers: jest.fn().mockReturnValue(2),
  getProxyConfig: jest.fn().mockReturnValue({}),
}));
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../plugins/auth', () => ({ authenticateUser: jest.fn() }));
jest.mock('../../../../utils/auditLog', () => ({ auditLog: jest.fn() }));

const s3Mock = mockClient(S3Client);

/** A bucket that lists like S3: in pages, the token being the last key of a page */
const holds = (keys: string[]) => {
  const sorted = [...keys].sort();
  s3Mock.on(ListObjectsV2Command).callsFake((input: ListObjectsV2CommandInput) => {
    const from = input.ContinuationToken ? sorted.indexOf(input.ContinuationToken) + 1 : 0;
    const page = sorted.slice(from, from + (input.MaxKeys ?? 1000));
    const truncated = from + page.length < sorted.length;
    return {
      Contents: page.map((Key) => ({ Key })),
      IsTruncated: truncated,
      NextContinuationToken: truncated ? page[page.length - 1] : undefined,
    };
  });
};

const numbered = (count: number, name: (index: number) => string) => Array.from({ length: count }, (_, i) => name(i));

describe('searching a bucket', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    s3Mock.reset();
    clearAllRateLimits();
    (getS3Config as jest.Mock).mockReturnValue({ s3Client: new S3Client({ region: 'us-east-1' }) });
    fastify = Fastify();
    await fastify.register(objectsRoutes);
  });

  const search = async (q: string, params: Record<string, string> = {}) => {
    const query = new URLSearchParams({ q, ...params });
    const response = await fastify.inject({ method: 'GET', url: `/test-bucket?${query}` });
    return { status: response.statusCode, body: response.json() };
  };

  /** Follows the tokens to the end of the folder */
  const all = async (q: string, params: Record<string, string> = {}) => {
    const found: string[] = [];
    let token: string | undefined;
    let requests = 0;
    do {
      clearAllRateLimits(); // a later minute
      const { status, body } = await search(q, token ? { ...params, continuationToken: token } : params);
      expect(status).toBe(200);
      found.push(...body.objects.map((object: { Key: string }) => object.Key));
      expect(body.isTruncated).toBe(!!body.nextContinuationToken);
      token = body.nextContinuationToken ?? undefined;
      requests += 1;
      // Never more than asked for, also when a page had to be cut to fit
      expect(body.objects.length).toBeLessThanOrEqual(Number(params.maxKeys ?? 500));
    } while (token && requests < 500);
    return found;
  };

  it('goes on past the 2,500 names of one request, to the last one', async () => {
    const keys = numbered(6000, (i) => `file-${String(i).padStart(4, '0')}`);
    holds(keys);

    const { body } = await search('file-59');
    expect(body.objects).toHaveLength(0);
    expect(body.isTruncated).toBe(true);
    expect(await all('file-59')).toEqual(keys.slice(5900));
  });

  it.each([
    ['the matches of one request are more than it may return', {}],
    ['few are asked for', { maxKeys: '7' }],
  ])('loses no match when %s', async (_label, params: Record<string, string>) => {
    // 300 of the first 500 match, and 500 of the next
    const keys = [
      ...numbered(500, (i) => `a-${String(i).padStart(4, '0')}${i < 300 ? '-hit' : ''}`),
      ...numbered(700, (i) => `b-${String(i).padStart(4, '0')}-hit`),
    ];
    holds(keys);

    expect(await all('hit', params)).toEqual(keys.filter((key) => key.endsWith('hit')));
  });

  const names = ['Отчёт ФАЙЛ.txt', '日本語のメモ.md', 'Caf\u00e9 (1).txt', 'cafe\u0301-2.txt', '100% +#.txt'];

  it.each([
    ['файл', ['Отчёт ФАЙЛ.txt']],
    ['本語の', ['日本語のメモ.md']],
    ['café', ['Caf\u00e9 (1).txt', 'cafe\u0301-2.txt']],
    ['CAFE\u0301', ['Caf\u00e9 (1).txt', 'cafe\u0301-2.txt']],
    ['cafe', []],
    ['0% +#', ['100% +#.txt']],
    [' (1)', ['Caf\u00e9 (1).txt']],
  ])('finds %j in any case and accent form', async (q, expected) => {
    holds(names);

    expect((await all(q)).sort()).toEqual([...expected].sort());
  });

  it('matches the start of a name the same way', async () => {
    holds(names);

    expect((await all('отч', { mode: 'startsWith' })).sort()).toEqual(['Отчёт ФАЙЛ.txt']);
    expect(await all('файл', { mode: 'startsWith' })).toEqual([]);
  });

  it.each([
    ['ΟΔΟΣ', 'οδοσ.txt'],
    ['οδοσ', 'ΟΔΟΣ.txt'],
    ['istanbul', 'İstanbul.txt'],
    ['İSTANBUL', 'istanbul.txt'],
    ['STRASSE', 'Straße.txt'],
    ['straße', 'STRASSE.txt'],
  ])('finds with %j the name %j', async (q, name) => {
    holds([name]);

    expect(await all(q)).toEqual([name]);
  });

  it('gives a subfolder once, when the engine sends it on two pages', async () => {
    s3Mock
      .on(ListObjectsV2Command)
      .resolvesOnce({ CommonPrefixes: [{ Prefix: 'hit-1/' }], IsTruncated: true, NextContinuationToken: 'hit-1/' })
      .resolvesOnce({ CommonPrefixes: [{ Prefix: 'hit-1/' }, { Prefix: 'hit-2/' }], IsTruncated: false });

    const { body } = await search('hit');

    expect(body.prefixes).toEqual([{ Prefix: 'hit-1/' }, { Prefix: 'hit-2/' }]);
  });

  it('compares names, not paths', async () => {
    holds(['docs/report.txt']);

    expect(await all('docs/rep')).toEqual([]);
    expect(await all('rep')).toEqual(['docs/report.txt']);
  });
});
