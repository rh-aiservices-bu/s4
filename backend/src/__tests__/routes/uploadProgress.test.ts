/**
 * Upload progress streams and upload cancellation: every stream ends, nothing is kept for
 * good, and a cancelled upload stores nothing without touching any other.
 */
import { FastifyInstance, fastify as createFastify } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { request as httpRequest } from 'http';

// Lets a test hold the server between receiving a local file and publishing it
let mockBeforeStat: ((file: string) => Promise<void>) | undefined;

// The built frontend is not available to tests
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  const isIndexHtml = (file: unknown) => String(file).endsWith('frontend/dist/index.html');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      stat: async (file: string) => {
        await mockBeforeStat?.(file);
        return actual.promises.stat(file);
      },
    },
    existsSync: (file: string) => isIndexHtml(file) || actual.existsSync(file),
    readFileSync: (file: string, options: unknown) =>
      isIndexHtml(file) ? '<html lang="en"><base href="/"></html>' : actual.readFileSync(file, options),
  };
});

jest.mock('@fastify/static', () => {
  const plugin = async () => {};
  (plugin as any)[Symbol.for('skip-override')] = true;
  return { __esModule: true, default: plugin };
});

const s3Mock = mockClient(S3Client);
const originalEnv = { ...process.env };
let app: FastifyInstance;
let port: number;
let localRoot: string;

beforeAll(async () => {
  localRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 's4-progress-'));
  process.env.LOCAL_STORAGE_PATHS = localRoot;
  const { initializeApp } = await import('../../app');
  app = createFastify();
  await app.register(fastifyCookie, { secret: 'test-secret' });
  await app.register(fastifyMultipart);
  await app.register(initializeApp);
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  process.env = { ...originalEnv };
  await fsp.rm(localRoot, { recursive: true, force: true });
});

beforeEach(() => {
  s3Mock.reset();
  s3Mock.on(PutObjectCommand).resolves({});
});

afterEach(() => jest.useRealTimers());

const encode = (name: string) => Buffer.from(name).toString('base64url');

/** A promise and the function that settles it */
const gate = () => {
  let open: () => void = () => undefined;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { passed, open };
};

/** Sends a file and returns the answer and a way to leave before it comes */
const send = (url: string, content: Buffer, withheld = 0) => {
  const boundary = 'test-boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const request = httpRequest({
    port,
    host: '127.0.0.1',
    method: 'POST',
    path: url,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length + withheld },
  });
  const answer = new Promise<number | 'left'>((resolve) => {
    request.on('response', (response) => {
      response.resume();
      resolve(response.statusCode as number);
    });
    request.on('error', () => resolve('left'));
  });
  if (withheld) request.write(body.subarray(0, content.length));
  else request.end(body);
  return { answer, leave: () => request.destroy() };
};

const upload = (name: string, content = Buffer.from('content'), withheld = 0) =>
  send(`/api/objects/upload/bucket/${encode(name)}`, content, withheld);

/** Waits in real time, which the fake timers leave alone, and gives up instead of hanging */
const until = async (condition: () => boolean) => {
  const deadline = process.hrtime.bigint() + BigInt(5e9);
  while (!condition()) {
    if (process.hrtime.bigint() > deadline) throw new Error('Still waiting after 5 s');
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** Reads a progress stream to its end, which must come within `ms` of simulated time */
const readStream = async (name: string, ms: number) => {
  let body: string | undefined;
  let opened = false;
  const spy = jest.spyOn(global, 'setInterval').mockImplementationOnce((...args) => {
    opened = true;
    spy.mockRestore();
    return setInterval(...(args as Parameters<typeof setInterval>));
  });
  const reading = app.inject(`/api/objects/upload-progress/${encode(name)}`).then((response) => {
    body = response.body;
  });
  await until(() => opened);
  await jest.advanceTimersByTimeAsync(ms);
  await Promise.race([reading, new Promise((resolve) => setImmediate(resolve))]);
  await until(() => body !== undefined);
  return [...(body as string).matchAll(/data: (.*)/g)].map((match) => JSON.parse(match[1]).status);
};

const fakeTimers = () => jest.useFakeTimers({ doNotFake: ['hrtime', 'nextTick', 'setImmediate', 'queueMicrotask'] });

describe('upload progress streams', () => {
  it('ends the stream of an upload that never comes', async () => {
    fakeTimers();
    expect(await readStream('never', 60_000)).toEqual(['unknown']);
  });

  it('ends the stream of a finished upload, once', async () => {
    fakeTimers();
    expect(await upload('done').answer).toBe(200);
    expect(await readStream('done', 1000)).toEqual(['completed']);
    expect(await readStream('done', 60_000)).toEqual(['unknown']);
  });

  it('ends the stream of a failed upload', async () => {
    s3Mock.on(PutObjectCommand).rejects(new Error('boom'));
    fakeTimers();
    expect(await upload('broken').answer).toBe(500);
    expect(await readStream('broken', 1000)).toEqual(['failed']);
  });

  it('forgets an outcome that no one asked for', async () => {
    fakeTimers();
    expect(await upload('unwatched').answer).toBe(200);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(await readStream('unwatched', 60_000)).toEqual(['unknown']);
  });
});

describe('cancelling an upload', () => {
  it('through the abort route stops the uploads of that key only', async () => {
    const release = gate();
    s3Mock.on(PutObjectCommand).callsFake(async () => {
      await release.passed;
      return {};
    });
    const first = upload('first');
    const second = upload('second');
    await until(() => s3Mock.commandCalls(PutObjectCommand).length === 2);

    const abort = await app.inject(`/api/objects/abort-upload/${encode('first')}`);
    expect(abort.json()).toEqual({ message: 'Upload aborted' });
    expect(await first.answer).toBe(499);

    release.open();
    expect(await second.answer).toBe(200);
  });

  it('through the abort route removes the parts of a file that is still arriving', async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'id' });
    s3Mock.on(UploadPartCommand).resolves({ ETag: 'etag' });
    s3Mock.on(AbortMultipartUploadCommand).resolves({});
    // Announces more than it sends, so that the server is left waiting for the rest
    const client = upload('partial', Buffer.alloc(12 * 1024 * 1024), 1024);
    await until(() => s3Mock.commandCalls(UploadPartCommand).length === 2);

    await app.inject(`/api/objects/abort-upload/${encode('partial')}`);

    expect(await client.answer).toBe(499);
    await until(() => s3Mock.commandCalls(AbortMultipartUploadCommand).length === 1);
    client.leave();
  });

  it('by leaving stores nothing, even when the whole file has arrived', async () => {
    const release = gate();
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'id' });
    s3Mock.on(UploadPartCommand).callsFake(async () => {
      await release.passed;
      return { ETag: 'etag' };
    });
    s3Mock.on(AbortMultipartUploadCommand).resolves({});
    s3Mock.on(CompleteMultipartUploadCommand).resolves({});

    // Small enough to fit in the parts in flight, so that the server reads all of it
    const client = upload('left', Buffer.alloc(12 * 1024 * 1024));
    await until(() => s3Mock.commandCalls(UploadPartCommand).length === 3);
    client.leave();
    await client.answer;
    await new Promise((resolve) => setTimeout(resolve, 100));
    release.open();

    await until(() => s3Mock.commandCalls(AbortMultipartUploadCommand).length === 1);
    expect(s3Mock.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
  });

  it('of a local upload by leaving publishes no file', async () => {
    const release = gate();
    const reached = gate();
    mockBeforeStat = async (file) => {
      if (file.endsWith('.tmp')) {
        reached.open();
        await release.passed;
      }
    };

    const client = send(`/api/local/files/local-0/${encode('left.txt')}`, Buffer.from('content'));
    await reached.passed;
    client.leave();
    await client.answer;
    await new Promise((resolve) => setTimeout(resolve, 100));
    release.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    mockBeforeStat = undefined;

    expect(await fsp.readdir(localRoot)).toEqual([]);
  });
});
