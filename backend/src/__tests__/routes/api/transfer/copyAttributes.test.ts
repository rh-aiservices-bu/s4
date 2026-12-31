/**
 * Copies between buckets against a server on the wire: what arrives there is compared byte for byte, and each
 * request's signature is checked over those bytes, as S3 does it.
 */
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import http, { IncomingMessage, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import transferRoutes from '../../../../routes/api/transfer';
import { updateS3Config } from '../../../../utils/config';
import { transferQueue } from '../../../../utils/transferQueue';

jest.mock('../../../../utils/rateLimit', () => ({ checkRateLimit: () => false, getRateLimitResetTime: () => 0 }));

/** Header bytes, one character each, as Node reads and writes them */
// eslint-disable-next-line no-restricted-syntax -- bytes, not an error
const bytes = (text: string) => Buffer.from(text, 'utf8').toString('latin1');

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  signed: boolean;
}

let server: http.Server;
let app: FastifyInstance;
let seen: Seen[];
let sourceHeaders: Record<string, string>;
let size: number;
let hangParts: boolean;
let tagging: 'ok' | 'hang' | 501 | 503;

const hmac = (key: crypto.BinaryLike, value: string) => crypto.createHmac('sha256', key).update(value).digest();

function isSigned(request: IncomingMessage): boolean {
  const [, date, region, names, signature] =
    /Credential=[^/]+\/(\d+)\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=(\w+)/.exec(
      request.headers.authorization!,
    )!;
  const [path, query = ''] = request.url!.split('?');
  const canonical = [
    request.method,
    path,
    query
      .split('&')
      .filter(Boolean)
      .map((pair) => (pair.includes('=') ? pair : `${pair}=`))
      .sort()
      .join('&'),
    ...names.split(';').map((name) => `${name}:${String(request.headers[name]).trim().replace(/ +/g, ' ')}`),
    '',
    names,
    request.headers['x-amz-content-sha256'],
  ].join('\n');
  const toSign = [
    'AWS4-HMAC-SHA256',
    request.headers['x-amz-date'],
    `${date}/${region}/s3/aws4_request`,
    crypto.createHash('sha256').update(canonical, 'latin1').digest('hex'),
  ].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4secret', date), region), 's3'), 'aws4_request');
  // eslint-disable-next-line no-restricted-syntax -- bytes, not an error
  return hmac(key, toSign).toString('hex') === signature;
}

function answer(request: IncomingMessage, response: ServerResponse): void {
  const url = request.url!;
  const signed = isSigned(request);
  seen.push({ method: request.method!, url, headers: request.headers, signed });
  const send = (status: number, headers: Record<string, string> = {}, body = '') => {
    // A Buffer, so that Node writes the headers as the bytes they stand for
    response.writeHead(status, { ...headers, 'content-length': String(Buffer.byteLength(body)) });
    response.end(Buffer.from(body));
  };
  request.resume();
  request.on('end', () => {
    if (!signed) return send(403, {}, '<Error><Code>SignatureDoesNotMatch</Code></Error>');
    if (/[?&]tagging/.test(url)) {
      if (tagging === 'hang') return;
      if (tagging !== 'ok') return send(tagging, {}, '<Error><Code>No</Code></Error>');
      return send(200, {}, '<Tagging><TagSet><Tag><Key>k</Key><Value>v</Value></Tag></TagSet></Tagging>');
    }
    if (url.startsWith('/source/')) {
      const headers = { etag: '"s"', ...sourceHeaders };
      if (request.method === 'HEAD') {
        response.writeHead(200, { 'content-length': String(size) });
        return response.end();
      }
      response.writeHead(200, { ...headers, 'content-length': String(size) });
      return response.end(Buffer.alloc(size, 'x'));
    }
    if (hangParts && url.includes('partNumber=')) return;
    if (request.method === 'HEAD') return send(404);
    if (url.includes('uploads')) {
      return send(200, {}, '<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>');
    }
    if (url.includes('CompleteMultipartUpload') || (request.method === 'POST' && url.includes('uploadId'))) {
      return send(200, {}, '<CompleteMultipartUploadResult><ETag>"d"</ETag></CompleteMultipartUploadResult>');
    }
    send(200, { etag: '"d"' });
  });
}

beforeAll(async () => {
  server = http.createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  app = Fastify();
  await app.register(transferRoutes, { prefix: '/transfer' });
});

afterAll(async () => {
  await app.close();
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  seen = [];
  size = 6;
  sourceHeaders = {};
  tagging = 'ok';
  hangParts = false;
  // A new client for each test: what one has learned of the service is not kept
  updateS3Config('key', 'secret', 'us-east-1', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, '');
});

const start = async (names: string[]) => {
  const response = await app.inject({
    method: 'POST',
    url: '/transfer',
    payload: {
      source: { type: 's3', locationId: 'source', path: '' },
      destination: { type: 's3', locationId: 'target', path: '' },
      items: names.map((name) => ({ path: name, type: 'file' })),
      conflictResolution: 'overwrite',
    },
  });
  return response.json().jobId as string;
};

const copy = async (names = ['a']) => {
  const jobId = await start(names);
  for (let i = 0; i < 1500; i++) {
    const files = transferQueue.getJob(jobId)!.files;
    if (files.every((f) => f.status === 'completed' || f.status === 'error')) {
      expect(files.map((f) => f.error)).toEqual(files.map((): undefined => undefined));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('transfer did not end');
};

const stored = () =>
  seen.filter((r) => r.url.startsWith('/target/') && !r.url.includes('tagging') && r.method !== 'HEAD');
const tagRequests = () => seen.filter((r) => r.url.includes('tagging'));

describe.each([
  ['in one request', 6],
  ['in parts', 6 * 1024 * 1024],
])('a copy %s', (_how, bytesOfObject) => {
  const kept = {
    'x-amz-meta-utf8': bytes('Zoë 日本'),
    'x-amz-meta-word': '=?UTF-8?B?w6TDtg==?=',
    'x-amz-meta-long': bytes('ä'.repeat(1000)),
    'x-amz-meta-plain': 'two words',
    'content-type': 'text/html',
    'content-disposition': bytes('attachment; filename="Grüße.html"'),
    'content-encoding': 'gzip',
    'content-language': 'de',
    'cache-control': 'max-age=60',
    expires: 'Wed, 18 May 2033 03:33:20 GMT',
  };

  it('keeps the headers and metadata byte for byte, and leaves out what cannot be sent', async () => {
    size = bytesOfObject;
    sourceHeaders = { ...kept, 'x-amz-meta-latin': '\xe4\xf6', 'x-amz-meta-tab': 'a\tb' };

    await copy();

    expect(seen.every((r) => r.signed)).toBe(true);
    const [first] = stored();
    expect(first.headers).toMatchObject(kept);
    expect(first.headers).not.toHaveProperty('x-amz-meta-latin');
    expect(first.headers).not.toHaveProperty('x-amz-meta-tab');
  });

  it.each(['0', '-1'])('makes no date of an Expires of "%s"', async (expires) => {
    size = bytesOfObject;
    sourceHeaders = { expires };

    await copy();

    expect(stored()[0].headers).not.toHaveProperty('expires');
  });
});

describe('tags', () => {
  it('are read before the copy is written, and then set', async () => {
    await copy();

    const order = seen.map((r) => `${r.method} ${r.url.includes('tagging') ? 'tags ' : ''}${r.url.split('/')[1]}`);
    expect(order.indexOf('GET tags source')).toBeLessThan(order.indexOf('PUT target'));
    expect(order).toContain('PUT tags target');
  });

  it('are not asked for once the service has shown that it counts them', async () => {
    sourceHeaders = { 'x-amz-tagging-count': '1' };
    await copy(['a']);
    sourceHeaders = {};
    seen = [];

    await copy(['b']);

    expect(tagRequests()).toEqual([]);
  });

  it('are given up after one answer that they are not supported', async () => {
    tagging = 501;

    await copy(['a', 'b', 'c', 'd', 'e', 'f']);

    // Two files are copied at a time, so both may have asked
    expect(tagRequests().length).toBeLessThanOrEqual(2);
  });

  it('are asked for once each, and given up, when the service is too busy', async () => {
    tagging = 503;

    await copy(['a', 'b', 'c', 'd', 'e', 'f']);

    expect(tagRequests().length).toBeLessThanOrEqual(3);
  });

  it('do not hold up copies when the service does not answer', async () => {
    tagging = 'hang';
    const before = Date.now();

    await copy(['a', 'b', 'c', 'd', 'e', 'f']);

    expect(Date.now() - before).toBeLessThan(9000);
    expect(tagRequests().length).toBeLessThanOrEqual(3);
  }, 30000);

  it('end at once when the transfer is cancelled, and the next one starts', async () => {
    tagging = 'hang';
    const jobId = await start(['a', 'b']);
    while (tagRequests().length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    const before = Date.now();

    await app.inject({ method: 'DELETE', url: `/transfer/${jobId}` });
    tagging = 'ok';
    await copy(['c']);

    expect(Date.now() - before).toBeLessThan(2000);
  }, 30000);
});

describe('Cancelling a copy whose parts are not answered', () => {
  it('cuts the parts off and removes the upload at once', async () => {
    size = 7 * 1024 * 1024;
    hangParts = true;
    const jobId = await start(['a']);
    const sent = (test: (request: Seen) => boolean) =>
      new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (!seen.some(test)) return;
          clearInterval(poll);
          resolve();
        }, 20);
        poll.unref();
      });
    await sent(({ url }) => url.includes('partNumber=2'));

    await app.inject({ method: 'DELETE', url: `/transfer/${jobId}` });

    await sent(({ method, url }) => method === 'DELETE' && url.includes('uploadId=u'));
  }, 5000);
});
