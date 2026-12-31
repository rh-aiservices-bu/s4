/**
 * Object and file names through the assembled application: every name must reach the route
 * it was sent to, and an address that reaches none must not look like success.
 *
 * Requests go over a socket to the app as server.ts configures it, with a mocked S3 client
 * and a real local storage directory.
 */
import { FastifyInstance, fastify as createFastify } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import {
  DeleteObjectCommand,
  DeleteObjectTaggingCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { Readable } from 'stream';
import { MAX_PARAM_LENGTH } from '../../utils/constants';

// The built frontend is not available to tests
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  const isIndexHtml = (file: unknown) => String(file).endsWith('frontend/dist/index.html');
  return {
    ...actual,
    existsSync: (file: string) => isIndexHtml(file) || actual.existsSync(file),
    readFileSync: (file: string, options: unknown) =>
      isIndexHtml(file) ? '<html lang="en"><base href="/"></html>' : actual.readFileSync(file, options),
  };
});

jest.mock('@fastify/static', () => {
  const plugin = async (): Promise<void> => undefined;
  (plugin as any)[Symbol.for('skip-override')] = true;
  return { __esModule: true, default: plugin };
});

jest.mock('../../utils/rateLimit', () => ({
  ...jest.requireActual('../../utils/rateLimit'),
  checkRateLimit: () => false,
}));

jest.setTimeout(60000);

const NAMES = [
  'so?.txt',
  'a>b~c?.txt',
  'folder/sub/ф.bin',
  'отчёт за год.txt',
  '日本語のファイル.txt',
  '中文/报告?.txt',
  '50% + 1 #2 &a=b;.txt',
  '🚀 launch/🎉?.md',
  'x'.repeat(200) + '/' + 'я'.repeat(400),
];
/* eslint-disable no-restricted-syntax -- base64 is what is under test */
const standard = (name: string) => Buffer.from(name).toString('base64');
const ENCODINGS: [string, (name: string) => string][] = [
  ['URL-safe base64', (name) => Buffer.from(name).toString('base64url')],
  ['standard base64, percent-encoded', (name) => encodeURIComponent(standard(name))],
];
/* eslint-enable no-restricted-syntax */

let app: FastifyInstance;
let origin: string;
let localRoot: string;
const s3Mock = mockClient(S3Client);
const originalEnv = { ...process.env };

async function startApp(env: Record<string, string>) {
  // Modules read the environment when loaded. Without any, keep them: s3Mock patches this S3Client
  if (Object.keys(env).length) jest.resetModules();
  Object.assign(process.env, env);
  const { initializeApp } = await import('../../app');
  app = createFastify({ maxParamLength: MAX_PARAM_LENGTH });
  await app.register(fastifyCookie, { secret: 'test-secret' });
  await app.register(fastifyMultipart);
  await app.register(initializeApp);
  await app.listen({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

async function stopApp() {
  await app?.close();
  process.env = { ...originalEnv };
}

async function call(method: string, url: string, body?: FormData | object) {
  const json = body !== undefined && !(body instanceof FormData);
  const response = await fetch(`${origin}${url}`, {
    method,
    headers: json ? { 'content-type': 'application/json' } : {},
    body: json ? JSON.stringify(body) : (body as FormData | undefined),
  });
  return {
    status: response.status,
    type: response.headers.get('content-type') || '',
    disposition: response.headers.get('content-disposition'),
    text: await response.text(),
  };
}

/** The name a Content-Disposition header gives the downloaded file */
const downloadName = (disposition: string | null) => {
  const exact = disposition?.split("filename*=UTF-8''")[1];
  return exact ? decodeURIComponent(exact) : disposition?.match(/filename="(.*)"/)?.[1];
};

const fileForm = (content: string) => {
  const form = new FormData();
  form.append('file', new Blob([content]), 'upload.bin');
  return form;
};

describe('the test names', () => {
  it('cover every character in which standard and URL-safe base64 differ', () => {
    for (const char of ['/', '+', '=']) {
      expect(NAMES.map(standard).join(' ')).toContain(char);
    }
  });
});

describe('names in S3 routes', () => {
  beforeAll(() => startApp({}));
  afterAll(stopApp);

  beforeEach(() => {
    s3Mock.reset();
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 1 });
    s3Mock.on(GetObjectCommand).callsFake(() => ({ Body: Readable.from([Buffer.from('content')]) as any }));
    s3Mock.on(ListObjectsV2Command).resolves({});
    s3Mock.on(DeleteObjectCommand).resolves({});
    s3Mock.on(GetObjectTaggingCommand).resolves({ TagSet: [] });
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    s3Mock.on(DeleteObjectTaggingCommand).resolves({});
  });

  const sentKeys = (command: any) => s3Mock.commandCalls(command).map((c) => (c.args[0].input as any).Key);

  describe.each(ENCODINGS)('in %s', (_encoding, encode) => {
    it.each([
      ['POST', 'upload', PutObjectCommand],
      ['GET', 'view', GetObjectCommand],
      ['GET', 'metadata', HeadObjectCommand],
      ['GET', 'tags', GetObjectTaggingCommand],
      ['PUT', 'tags', PutObjectTaggingCommand],
      ['DELETE', 'tags', DeleteObjectTaggingCommand],
    ])('%s /objects/%s/:bucketName/:encodedKey', async (method, route, command) => {
      const body = (): FormData | object | undefined => {
        if (route === 'upload') return fileForm('content');
        return method === 'PUT' ? { tags: [] } : undefined;
      };
      for (const name of NAMES) {
        const response = await call(method, `/api/objects/${route}/bucket/${encode(name)}`, body());
        expect([name, response.status, response.type]).toEqual([name, 200, expect.not.stringContaining('html')]);
      }
      expect(sentKeys(command as any)).toEqual(NAMES);
    });

    it('GET /objects/download/:bucketName/:encodedKey', async () => {
      for (const name of NAMES) {
        const response = await call('GET', `/api/objects/download/bucket/${encode(name)}`);
        expect([response.status, response.text, downloadName(response.disposition)]).toEqual([
          200,
          'content',
          path.basename(name),
        ]);
      }
      expect(sentKeys(GetObjectCommand)).toEqual(NAMES);
    });

    it('DELETE /objects/:bucketName/:encodedKey', async () => {
      for (const name of NAMES) {
        expect((await call('DELETE', `/api/objects/bucket/${encode(name)}`)).status).toBe(200);
      }
      expect(sentKeys(DeleteObjectCommand)).toEqual(NAMES);
    });

    it('GET /objects/:bucketName/:encodedPrefix', async () => {
      const prefixes = NAMES.map((name) => `${name}/`);
      for (const prefix of prefixes) {
        const response = await call('GET', `/api/objects/bucket/${encode(prefix)}?q=a+b&mode=startsWith`);
        expect([prefix, response.status]).toEqual([prefix, 200]);
      }
      expect(s3Mock.commandCalls(ListObjectsV2Command).map((c) => c.args[0].input.Prefix)).toEqual(prefixes);
    });

    it('reports upload progress and accepts an abort under the same encoded key', async () => {
      await Promise.all(
        NAMES.map(async (name) => {
          const key = encode(name);
          expect((await call('POST', `/api/objects/upload/bucket/${key}`, fileForm('content'))).status).toBe(200);
          const progress = await call('GET', `/api/objects/upload-progress/${key}`);
          expect([name, progress.text]).toEqual([name, expect.stringContaining('"status":"completed"')]);
          const abort = await call('GET', `/api/objects/abort-upload/${key}`);
          expect([name, abort.status, abort.type]).toEqual([name, 200, expect.stringContaining('json')]);
        }),
      );
    });
  });

  it('passes back to S3 any continuation token it was given', async () => {
    const tokens = [
      'm/ sp',
      'a+b &c=d#e%20f?.txt',
      'é',
      'отчёт.txt',
      '中文/报告',
      '🚀',
      'tab\there\r\n\u0001',
      'я'.repeat(512),
    ];
    let next = '';
    s3Mock.on(ListObjectsV2Command).callsFake(() => ({ IsTruncated: true, NextContinuationToken: next }));

    for (const token of tokens) {
      next = token;
      const page = await call('GET', '/api/objects/bucket?maxKeys=2');
      const { nextContinuationToken } = JSON.parse(page.text);
      expect(nextContinuationToken).toBe(token);
      // As the UI encodes it, and as curl --data-urlencode does
      const query = String(new URLSearchParams({ continuationToken: nextContinuationToken }));
      for (const encoded of [query, `continuationToken=${encodeURIComponent(token)}`]) {
        const response = await call('GET', `/api/objects/bucket?maxKeys=2&${encoded}`);
        expect([token, response.status]).toEqual([token, 200]);
        expect(s3Mock.commandCalls(ListObjectsV2Command).pop()?.args[0].input.ContinuationToken).toBe(token);
      }
    }
  });

  it('matches the route for many random names', async () => {
    const ranges = [
      [0x20, 0x7e],
      [0xa0, 0x24f],
      [0x400, 0x4ff],
      [0x3040, 0x30ff],
      [0x4e00, 0x9fff],
      [0x1f300, 0x1f5ff],
    ];
    // Seeded, so that a failure can be repeated
    let seed = 1;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const names = Array.from({ length: 400 }, (_, i) => {
      const chars = Array.from({ length: 1 + random(30) }, () => {
        const [from, to] = ranges[random(ranges.length)];
        return String.fromCodePoint(from + random(to - from + 1));
      });
      return `n${i} ${chars.join('')}`;
    });

    for (const name of names) {
      const response = await call('GET', `/api/objects/metadata/bucket/${ENCODINGS[0][1](name)}`);
      expect([name, response.status]).toEqual([name, 200]);
    }
    expect(sentKeys(HeadObjectCommand)).toEqual(names);
  });

  it('gives an SSE URL that works for a key in standard base64', async () => {
    const resource = standard('so?.txt');
    const ticket = await call('POST', '/api/auth/sse-ticket', { resource, resourceType: 'upload' });
    expect(JSON.parse(ticket.text).sseUrl).toContain(`/objects/upload-progress/${encodeURIComponent(resource)}?`);
  });

  it('answers a raw "/" in a key with an error that says what to send instead', async () => {
    const response = await call('POST', `/api/objects/upload/bucket/${standard('so?.txt')}`, fileForm('content'));
    expect(response.status).toBe(404);
    expect(JSON.parse(response.text).message).toContain('%2F');
    expect(s3Mock.calls()).toHaveLength(0);
  });
});

describe('names in local storage routes', () => {
  let location: string;

  beforeAll(async () => {
    localRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 's4-names-'));
    await startApp({ LOCAL_STORAGE_PATHS: localRoot });
    location = `local-0`;
  });
  afterAll(async () => {
    await stopApp();
    await fsp.rm(localRoot, { recursive: true, force: true });
  });

  // A single path segment may not exceed 255 bytes on disk
  const names = NAMES.slice(0, -1);

  // Local storage routes are wildcards, so raw standard base64 works there as well
  describe.each([...ENCODINGS, ['raw standard base64', standard] as (typeof ENCODINGS)[number]])(
    'in %s',
    (_encoding, encode) => {
      it('creates, lists, views and deletes folders and files', async () => {
        for (const name of names) {
          const folder = `${name}?dir`;
          // Creating a directory needs its parent
          await fsp.mkdir(path.dirname(path.join(localRoot, folder)), { recursive: true });
          const file = `${folder}/${path.basename(name)}`;
          const check = async (method: string, route: string, target: string, body?: FormData) => {
            const response = await call(method, `/api/local/${route}/${location}/${encode(target)}`, body);
            expect([name, method, route, response.status, response.status === 200 ? '' : response.text]).toEqual([
              name,
              method,
              route,
              200,
              '',
            ]);
            return response;
          };

          await check('POST', 'directories', folder);
          await check('POST', 'files', file, fileForm('content'));
          expect(await fsp.readFile(path.join(localRoot, file), 'utf-8')).toBe('content');
          const listing = JSON.parse((await check('GET', 'files', folder)).text);
          expect(listing.files.map((entry: any) => entry.path)).toEqual([file]);
          expect((await check('GET', 'view', file)).text).toBe('content');
          await check('DELETE', 'files', folder);
          await expect(fsp.access(path.join(localRoot, folder))).rejects.toThrow();
        }
      });

      it('downloads the file of that name', async () => {
        for (const name of names) {
          await fsp.mkdir(path.dirname(path.join(localRoot, name)), { recursive: true });
          await fsp.writeFile(path.join(localRoot, name), 'content');
          const response = await call('GET', `/api/local/download/${location}/${encode(name)}`);
          expect([response.status, response.text, downloadName(response.disposition)]).toEqual([
            200,
            'content',
            path.basename(name),
          ]);
        }
      });
    },
  );

  const local = (method: string, route: string, name: string, body?: FormData) =>
    call(method, `/api/local/${route}/${location}/${ENCODINGS[0][1](name)}`, body);
  const onDisk = (name: string) => fsp.readFile(path.join(localRoot, name), 'utf-8');

  describe('with "a%20b.txt" next to "a b.txt"', () => {
    const files = { 'a%20b.txt': 'percent', 'a b.txt': 'a space' };

    beforeEach(async () => {
      for (const [name, content] of Object.entries(files)) {
        await fsp.writeFile(path.join(localRoot, name), content);
      }
    });

    it.each(Object.entries(files))('views and downloads "%s" itself', async (name, content) => {
      expect((await local('GET', 'view', name)).text).toBe(content);
      const download = await local('GET', 'download', name);
      expect([download.status, download.text, downloadName(download.disposition)]).toEqual([200, content, name]);
    });

    it.each(Object.keys(files))('deletes "%s" and leaves the other', async (name) => {
      expect((await local('DELETE', 'files', name)).status).toBe(200);
      const remaining = await fsp.readdir(localRoot);
      for (const other of Object.keys(files)) {
        expect([other, remaining.includes(other)]).toEqual([other, other !== name]);
      }
    });

    it.each(Object.keys(files))('refuses to overwrite "%s", and stores it when absent', async (name) => {
      expect((await local('POST', 'files', name, fileForm('new'))).status).toBe(409);
      expect(await onDisk(name)).toBe(files[name as keyof typeof files]);

      await fsp.rm(path.join(localRoot, name));
      expect((await local('POST', 'files', name, fileForm('new'))).status).toBe(200);
      expect(await onDisk(name)).toBe('new');
      for (const [other, content] of Object.entries(files)) {
        if (other !== name) expect(await onDisk(other)).toBe(content);
      }
    });
  });

  it('takes "%2e%2e%2f" within a path as characters of a name', async () => {
    const name = 'inside/%2e%2e%2fescape.txt';
    expect((await local('POST', 'files', name, fileForm('content'))).status).toBe(200);
    expect(await fsp.readdir(path.join(localRoot, 'inside'))).toEqual(['%2e%2e%2fescape.txt']);
    expect((await local('GET', 'view', name)).text).toBe('content');
    await expect(fsp.access(path.join(localRoot, 'escape.txt'))).rejects.toThrow();
  });

  it.each(['%2e%2e%2fescape.txt', '..%2F..%2Fescape.txt', '%2e%2e', '%2fetc%2fpasswd'])(
    'refuses "%s", which decodes to a path outside the location',
    async (name) => {
      expect((await local('POST', 'files', name, fileForm('content'))).status).toBe(403);
      expect((await local('GET', 'view', name)).status).toBe(403);
      await expect(fsp.access(path.join(localRoot, '..', 'escape.txt'))).rejects.toThrow();
    },
  );

  describe('with decomposed Unicode', () => {
    const composed = 'caf\u00e9.txt';
    const decomposed = composed.normalize('NFD');

    it('tells apart two files that differ only in normalization', async () => {
      await fsp.writeFile(path.join(localRoot, composed), 'composed');
      await fsp.writeFile(path.join(localRoot, decomposed), 'decomposed');
      expect((await local('GET', 'view', decomposed)).text).toBe('decomposed');
      expect((await local('GET', 'view', composed)).text).toBe('composed');
      expect((await local('DELETE', 'files', decomposed)).status).toBe(200);
      expect(await onDisk(composed)).toBe('composed');
      await fsp.rm(path.join(localRoot, composed));
    });

    it('finds a file made by another program, in a folder also so named', async () => {
      const folder = 'ё й'.normalize('NFD');
      await fsp.mkdir(path.join(localRoot, folder));
      await fsp.writeFile(path.join(localRoot, folder, decomposed), 'content');
      expect((await local('GET', 'view', `${folder}/${decomposed}`)).text).toBe('content');
    });

    const exists = (name: string) =>
      fsp.access(path.join(localRoot, name)).then(
        () => true,
        () => false,
      );

    it('keeps two new names that differ only in normalization apart', async () => {
      for (const folder of ['\u00e9 new', '\u00e9 new'.normalize('NFD')]) {
        for (const name of [composed, decomposed]) {
          const file = `${folder}/${name}`;
          expect((await local('POST', 'files', file, fileForm(file))).status).toBe(200);
        }
        expect((await fsp.readdir(path.join(localRoot, folder))).sort()).toEqual([composed, decomposed].sort());
        for (const name of [composed, decomposed]) {
          expect(await onDisk(`${folder}/${name}`)).toBe(`${folder}/${name}`);
        }
      }
    });

    it('does not delete the composed twin when a delete is repeated', async () => {
      await fsp.writeFile(path.join(localRoot, composed), 'composed');
      await fsp.writeFile(path.join(localRoot, decomposed), 'decomposed');
      expect((await local('DELETE', 'files', decomposed)).status).toBe(200);
      expect((await local('DELETE', 'files', decomposed)).status).toBe(404);
      expect(await onDisk(composed)).toBe('composed');
      await fsp.rm(path.join(localRoot, composed));
    });

    it('reads, but does not write or delete, a composed name asked for in decomposed form', async () => {
      await fsp.writeFile(path.join(localRoot, composed), 'composed');
      expect((await local('GET', 'view', decomposed)).text).toBe('composed');
      expect((await local('GET', 'download', decomposed)).text).toBe('composed');
      expect((await local('DELETE', 'files', decomposed)).status).toBe(404);
      expect((await local('POST', 'files', decomposed, fileForm('new'))).status).toBe(200);
      expect(await onDisk(composed)).toBe('composed');
      expect(await onDisk(decomposed)).toBe('new');
    });

    it('uploads into a new folder with such a name', async () => {
      const name = `${'が й'.normalize('NFD')}/file.txt`;
      expect((await local('POST', 'files', name, fileForm('content'))).status).toBe(200);
      expect((await local('GET', 'view', name)).text).toBe('content');
      expect(await exists(name)).toBe(true);
      expect(await exists(name.normalize('NFC'))).toBe(false);
    });
  });
});

describe.each([
  ['without NB_PREFIX', ''],
  ['with NB_PREFIX', '/notebook/ns'],
])('unknown addresses %s', (_name, prefix) => {
  beforeAll(() => startApp({ NB_PREFIX: prefix }));
  afterAll(stopApp);

  it('give GET the same hint about "/" as other methods', async () => {
    for (const method of ['GET', 'POST']) {
      const response = await call(method, `${prefix}/api/objects/view/bucket/a/b`);
      expect([method, response.status, JSON.parse(response.text).message]).toEqual([
        method,
        404,
        expect.stringContaining('%2F'),
      ]);
    }
  });

  it.each(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])('answer %s under /api with 404 JSON', async (method) => {
    for (const url of ['/api/nothing', '/api/objects/upload/bucket/a/b', '/%61pi/nothing?x=/', '/api//buckets']) {
      const response = await call(method, `${prefix}${url}`);
      expect([url, response.status, response.type]).toEqual([url, 404, expect.stringContaining('json')]);
    }
    if (prefix) {
      expect((await call(method, '/api/nothing')).status).toBe(404);
    }
  });

  it('serve the web page for GET anywhere else', async () => {
    for (const url of ['/browse/bucket/abc', '/apis', '/settings?next=/api/nothing']) {
      const response = await call('GET', `${prefix}${url}`);
      expect([url, response.status, response.text]).toEqual([url, 200, expect.stringContaining('<html')]);
    }
  });
});
