/**
 * What a deletion removes. Real requests go through the route and the real S3 client to a
 * fake server that stores keys, so the tests see which objects are left afterwards.
 */
import http from 'http';
import { AddressInfo } from 'net';
import Fastify, { FastifyInstance } from 'fastify';
import objectsRoutes from '../../../../routes/api/objects';
import { updateS3Config } from '../../../../utils/config';

jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));

let stored = new Set<string>();
/** Keys that a bulk delete answers with an error */
let locked = new Set<string>();
let code = 'AccessDenied';
let listings = 0;
/** Bulk delete requests answered so far, and the one from which they fail as a whole */
let batches = 0;
let failingBatch = Infinity;
/** Smaller than a folder, so that listings are paged */
const PAGE = 2;

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const url = new URL(req.url as string, 'http://localhost');
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    if (url.searchParams.get('list-type') === '2') {
      listings++;
      const prefix = url.searchParams.get('prefix') ?? '';
      const after = url.searchParams.get('continuation-token') ?? '';
      const matches = [...stored].sort().filter((k) => k.startsWith(prefix) && k > after);
      const page = matches.slice(0, PAGE);
      const next = matches.length > PAGE ? `<NextContinuationToken>${page[PAGE - 1]}</NextContinuationToken>` : '';
      res.end(
        `<ListBucketResult>${page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}${next}</ListBucketResult>`,
      );
    } else if (url.searchParams.has('delete') && ++batches >= failingBatch) {
      res.writeHead(403).end('<Error><Code>AccessDenied</Code><Message>no</Message></Error>');
    } else if (url.searchParams.has('delete')) {
      const errors: string[] = [];
      for (const [, k] of Buffer.concat(chunks)
        .toString()
        .matchAll(/<Key>(.*?)<\/Key>/g)) {
        if (locked.has(k)) {
          errors.push(`<Error><Key>${k}</Key>${code ? `<Code>${code}</Code>` : ''}</Error>`);
        } else {
          stored.delete(k);
        }
      }
      res.end(`<DeleteResult>${errors.join('')}</DeleteResult>`);
    } else if (req.method === 'DELETE') {
      stored.delete(key);
      res.writeHead(204).end();
    } else {
      res.writeHead(501).end();
    }
  });
});

const BUCKET = [
  'report',
  'report.pdf',
  'report-2025/a.txt',
  'folder/',
  'folder/.s3keep',
  'folder/a.txt',
  'folder/sub/b.txt',
  'folder2/c.txt',
  'folder.txt',
  'my file',
  'my file (copy).txt',
  'отчёт',
  'отчёт за год.pdf',
  '报告',
  '报告/一.txt',
];

describe('what deleting an object or a folder removes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    updateS3Config('test', 'test', 'us-east-1', `http://127.0.0.1:${port}`, '');
    app = Fastify();
    await app.register(objectsRoutes, { prefix: '/objects' });
  });

  beforeEach(() => {
    stored = new Set(BUCKET);
    locked = new Set();
    listings = 0;
    batches = 0;
    failingBatch = Infinity;
    code = 'AccessDenied';
  });

  afterAll(async () => {
    await app.close();
    server.closeAllConnections();
    server.close();
  });

  const remove = (key: string) =>
    app.inject({
      method: 'DELETE',
      url: `/objects/bucket/${encodeURIComponent(Buffer.from(key).toString('base64'))}`,
    });
  const without = (...keys: string[]) => BUCKET.filter((k) => !keys.includes(k)).sort();

  it.each(['report', 'my file', 'отчёт', '报告', 'folder.txt', 'folder/a.txt'])(
    'deletes only "%s", without listing',
    async (key) => {
      const response = await remove(key);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ message: 'Object deleted successfully', count: 1 });
      expect([...stored].sort()).toEqual(without(key));
      expect(listings).toBe(0);
    },
  );

  it.each(['rep', 'folder', 'folder2', 'missing'])('answers success and keeps everything for "%s"', async (key) => {
    expect((await remove(key)).statusCode).toBe(200);
    expect([...stored].sort()).toEqual(without());
  });

  it('deletes a folder with its marker, and nothing beside it', async () => {
    const response = await remove('folder/');

    expect(response.json()).toEqual({ message: 'Successfully deleted 4 object(s)', count: 4 });
    expect([...stored].sort()).toEqual(without('folder/', 'folder/.s3keep', 'folder/a.txt', 'folder/sub/b.txt'));
  });

  it('answers an error with the number deleted if part of a folder could not be deleted', async () => {
    locked = new Set(['folder/a.txt']);

    const response = await remove('folder/');

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: 'DeleteIncomplete',
      message: 'Deleted 3 object(s), but 1 could not be deleted (AccessDenied)',
      count: 3,
    });
    expect([...stored].sort()).toEqual(without('folder/', 'folder/.s3keep', 'folder/sub/b.txt'));
  });

  it('answers count 0 for a folder with nothing in it', async () => {
    expect((await remove('missing/')).json()).toEqual({ message: 'Successfully deleted 0 object(s)', count: 0 });
  });

  it('says that the reason is unknown if the engine gives no error code', async () => {
    locked = new Set(['folder/a.txt']);
    code = '';

    const response = await remove('folder/');

    expect(response.json().message).toBe('Deleted 3 object(s), but 1 could not be deleted (unknown error)');
  });

  describe('with more than one batch', () => {
    const many = Array.from({ length: 1001 }, (_, i) => `many/${String(i).padStart(4, '0')}`);

    beforeEach(() => {
      stored = new Set(many);
    });

    it('answers the number deleted if a later request fails as a whole', async () => {
      failingBatch = 2;

      const response = await remove('many/');

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: 'DeleteIncomplete',
        message: 'Deleted 1000 object(s), but 1 could not be deleted (AccessDenied)',
        count: 1000,
      });
      expect([...stored]).toEqual(['many/1000']);
    });

    it('passes the error on if nothing was deleted', async () => {
      failingBatch = 1;

      const response = await remove('many/');

      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe('AccessDenied');
    });
  });
});
