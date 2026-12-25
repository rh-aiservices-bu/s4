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
  S3ServiceException,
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
  const plugin = async (): Promise<void> => undefined;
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

// eslint-disable-next-line no-restricted-syntax -- the API takes keys in this form
const encode = (name: string) => Buffer.from(name).toString('base64url');

const refusal = () =>
  new S3ServiceException({ name: 'AccessDenied', $fault: 'client', $metadata: { httpStatusCode: 403, attempts: 1 } });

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
  if (withheld) request.write(body.subarray(0, body.length - `\r\n--${boundary}--\r\n`.length));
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
const readStream = async (name: string, ms: number, query = '') => {
  let body: string | undefined;
  let opened = false;
  const spy = jest.spyOn(global, 'setInterval').mockImplementationOnce((...args) => {
    opened = true;
    spy.mockRestore();
    return setInterval(...(args as Parameters<typeof setInterval>));
  });
  const reading = app.inject(`/api/objects/upload-progress/${encode(name)}${query}`).then((response) => {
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
    s3Mock.on(PutObjectCommand).rejects(refusal());
    fakeTimers();
    expect(await upload('broken').answer).toBe(403);
    expect(await readStream('broken', 1000)).toEqual(['failed']);
  });

  it('does not claim a failure when the storage never answered', async () => {
    s3Mock.on(PutObjectCommand).rejects(new Error('socket hang up'));
    fakeTimers();
    expect(await upload('cut off').answer).toBe(500);
    expect(await readStream('cut off', 1000)).toEqual(['unknown']);
  });

  it.each(['constructor', '__proto__', 'toString'])('treats %s as any other name', async (name) => {
    fakeTimers();
    expect(await readStream(name, 60_000)).toEqual(['unknown']);
    jest.useRealTimers();
    fakeTimers();
    expect(await upload(name).answer).toBe(200);

    expect(await readStream(name, 1000)).toEqual(['completed']);
  });

  it('forgets an outcome that no one asked for', async () => {
    fakeTimers();
    expect(await upload('unwatched').answer).toBe(200);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(await readStream('unwatched', 60_000)).toEqual(['unknown']);
  });
});

describe('uploads of one name to two buckets', () => {
  const uploadTo = (bucket: string, withheld = 0) =>
    send(`/api/objects/upload/${bucket}/${encode('same')}`, Buffer.from('content'), withheld);
  const abort = (query = '') => app.inject(`/api/objects/abort-upload/${encode('same')}${query}`);

  it('have a progress each', async () => {
    const waiting = uploadTo('one', 1024);
    await new Promise((resolve) => setTimeout(resolve, 200));
    fakeTimers();
    expect(await uploadTo('two').answer).toBe(200);

    expect(await readStream('same', 1000, '?bucket=two')).toEqual(['completed']);
    jest.useRealTimers();
    expect((await abort('?bucket=one')).json()).toEqual({ message: 'Upload aborted' });
    expect(await waiting.answer).toBe(499);
    fakeTimers();
    expect(await readStream('same', 1000, '?bucket=one')).toEqual(['failed']);
    waiting.leave();
  });

  it('are aborted one bucket at a time when the bucket is named', async () => {
    const one = uploadTo('one', 1024);
    const two = uploadTo('two', 1024);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect((await abort('?bucket=two')).json()).toEqual({ message: 'Upload aborted' });
    expect(await two.answer).toBe(499);
    expect((await abort('?bucket=two')).json()).toEqual({ message: 'No upload to abort' });
    expect((await abort('?bucket=one')).json()).toEqual({ message: 'Upload aborted' });
    expect(await one.answer).toBe(499);
    one.leave();
    two.leave();
  });

  it('are all aborted when no bucket is named, as before', async () => {
    const one = uploadTo('one', 1024);
    const two = uploadTo('two', 1024);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect((await abort()).json()).toEqual({ message: 'Upload aborted' });
    expect(await one.answer).toBe(499);
    expect(await two.answer).toBe(499);
    one.leave();
    two.leave();
  });
});

describe('cancelling an upload', () => {
  const abort = (name: string, encodedKey = encode(name)) => app.inject(`/api/objects/abort-upload/${encodedKey}`);

  it('through the abort route stops the uploads of that key only, however it is encoded', async () => {
    // Both wait for the rest of their file
    const first = upload('first?', Buffer.from('content'), 1024);
    const second = upload('second', Buffer.from('content'));
    expect(await second.answer).toBe(200);
    const puts = s3Mock.commandCalls(PutObjectCommand).length;

    // eslint-disable-next-line no-restricted-syntax -- the other base64 form is what is under test
    const standard = encodeURIComponent(Buffer.from('first?').toString('base64'));
    // Time for the server to take the request
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await abort('first?', standard)).json()).toEqual({ message: 'Upload aborted' });
    expect(await first.answer).toBe(499);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(puts);
    first.leave();
  });

  it('through the abort route finds an upload whose file has yet to arrive', async () => {
    const request = httpRequest({
      port,
      host: '127.0.0.1',
      method: 'POST',
      path: `/api/objects/upload/bucket/${encode('headers only')}`,
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
    });
    const answer = new Promise<number | undefined>((resolve) =>
      request.on('response', (response) => resolve(response.resume().statusCode)),
    );
    request.flushHeaders();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect((await abort('headers only')).json()).toEqual({ message: 'Upload aborted' });
    request.end('--b\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\ncontent\r\n--b--\r\n');

    expect(await answer).toBe(499);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  /** Holds the answer of a request that stores an object */
  const heldPut = () => {
    const release = gate();
    s3Mock.on(PutObjectCommand).callsFake(async () => {
      await release.passed;
      return {};
    });
    return release;
  };

  it('that comes too late says that the object was stored', async () => {
    const release = heldPut();
    const client = upload('late');
    await until(() => s3Mock.commandCalls(PutObjectCommand).length === 1);

    let answered = false;
    const aborting = abort('late').then((response) => ((answered = true), response));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Not before the storage has said what happened
    expect(answered).toBe(false);
    release.open();

    const response = await aborting;
    expect([response.statusCode, response.json().error]).toEqual([409, 'UploadCompleted']);
    expect(await client.answer).toBe(200);
    fakeTimers();
    expect(await readStream('late', 1000)).toEqual(['completed']);
  });

  it.each([
    ['refused after all', () => refusal(), 200, 403],
    ['never answered', () => new Error('socket hang up'), 502, 500],
  ])('of a storing request that is then %s answers %#', async (_label, error, abortStatus, uploadStatus) => {
    const release = gate();
    s3Mock.on(PutObjectCommand).callsFake(async () => {
      await release.passed;
      throw error();
    });
    const client = upload('failing');
    await until(() => s3Mock.commandCalls(PutObjectCommand).length === 1);

    const aborting = abort('failing');
    await new Promise((resolve) => setTimeout(resolve, 50));
    release.open();

    expect((await aborting).statusCode).toBe(abortStatus);
    expect(await client.answer).toBe(uploadStatus);
  });

  it('of a multipart upload being completed says that the object was stored', async () => {
    const release = gate();
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'id' });
    s3Mock.on(UploadPartCommand).resolves({ ETag: 'etag' });
    s3Mock.on(CompleteMultipartUploadCommand).callsFake(async () => {
      await release.passed;
      return {};
    });
    const client = upload('completing', Buffer.alloc(12 * 1024 * 1024));
    await until(() => s3Mock.commandCalls(CompleteMultipartUploadCommand).length === 1);

    const aborting = abort('completing');
    await new Promise((resolve) => setTimeout(resolve, 50));
    release.open();

    expect((await aborting).statusCode).toBe(409);
    expect(await client.answer).toBe(200);
  });

  it('cannot let the cancelled file overwrite the next one under its key', async () => {
    const release = gate();
    const stored: number[] = [];
    s3Mock.on(PutObjectCommand).callsFake(async (input) => {
      const size = input.Body.length;
      if (size === 1) await release.passed;
      stored.push(size);
      return {};
    });
    const first = upload('same', Buffer.alloc(1));
    await until(() => s3Mock.commandCalls(PutObjectCommand).length === 1);
    first.leave();
    await first.answer;

    const second = upload('same', Buffer.alloc(2));
    await new Promise((resolve) => setTimeout(resolve, 100));
    release.open();

    expect(await second.answer).toBe(200);
    expect(stored).toEqual([1, 2]);
  });

  describe('while the storage does not answer for an object', () => {
    /** Holds the first request that stores, and counts how many were sent */
    const hang = () => {
      const release = gate();
      let sent = 0;
      s3Mock.on(PutObjectCommand).callsFake(async () => {
        if (++sent === 1) await release.passed;
        return {};
      });
      return { release: release.open, sent: () => sent };
    };
    /** Time for the server to get the file of an upload as far as it can */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
    /** Fake timers, set before the request whose timeout is to be run */
    const skippable = () =>
      jest.useFakeTimers({ doNotFake: ['hrtime', 'nextTick', 'setImmediate', 'queueMicrotask', 'setInterval'] });
    /** Lets real input and output happen while time is simulated */
    const turns = async () => {
      const deadline = process.hrtime.bigint() + BigInt(2e8);
      while (process.hrtime.bigint() < deadline) await new Promise((resolve) => setImmediate(resolve));
    };

    it('gives up on a later upload after 30 seconds with 503, without sending it', async () => {
      const storage = hang();
      const first = upload('hung');
      await until(() => storage.sent() === 1);
      skippable();
      const second = app.inject({
        method: 'POST',
        url: `/api/objects/upload/bucket/${encode('hung')}`,
        headers: { 'content-type': 'multipart/form-data; boundary=b' },
        payload: '--b\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\nx\r\n--b--\r\n',
      });
      let answered = false;
      const answer = second.then((response) => {
        answered = true;
        return response;
      });
      await turns();
      await jest.advanceTimersByTimeAsync(29_000);
      await turns();
      expect(answered).toBe(false);

      await jest.advanceTimersByTimeAsync(1_000);

      expect((await answer).statusCode).toBe(503);
      expect((await answer).json()).toMatchObject({ error: 'EarlierUploadPending' });
      expect(storage.sent()).toBe(1);
      storage.release();
      expect(await first.answer).toBe(200);
    });

    it.each(['the abort route', 'leaving'])('ends the wait of a later upload at once by %s', async (how) => {
      const storage = hang();
      const first = upload(`hung ${how}`);
      await until(() => storage.sent() === 1);
      const second = upload(`hung ${how}`);
      await settle();
      if (how === 'leaving') {
        second.leave();
        await settle();
      } else {
        skippable();
        const aborted = abort(`hung ${how}`).then((response) => response);
        await turns();
        // The waiting one ends at once; the one in flight is waited for
        expect(await second.answer).toBe(499);
        await jest.advanceTimersByTimeAsync(10_000);
        expect((await aborted).statusCode).toBe(502);
        jest.useRealTimers();
      }
      // A third one still waits for the first, whoever has given up meanwhile
      const third = upload(`hung ${how}`);
      await settle();
      expect(storage.sent()).toBe(1);
      storage.release();

      expect(await first.answer).toBe(200);
      expect(await third.answer).toBe(200);
      expect(storage.sent()).toBe(2);
    });

    it('sends the uploads that wait one at a time, in the order they came', async () => {
      const release = gate();
      const stored: string[] = [];
      let open = 0;
      let mostOpen = 0;
      s3Mock.on(PutObjectCommand).callsFake(async (input) => {
        mostOpen = Math.max(mostOpen, ++open);
        const content = String(input.Body);
        if (content === 'first') await release.passed;
        // The earlier it came, the slower it is stored
        else await new Promise((resolve) => setTimeout(resolve, 150 - 50 * Number(content)));
        stored.push(content);
        open--;
        return {};
      });
      const answers = [];
      for (const content of ['first', '0', '1', '2']) {
        answers.push(upload('queued', Buffer.from(content)).answer);
        await settle();
      }

      release.open();

      expect(await Promise.all(answers)).toEqual([200, 200, 200, 200]);
      expect(stored).toEqual(['first', '0', '1', '2']);
      expect(mostOpen).toBe(1);
    });

    it('does not delay other objects', async () => {
      const storage = hang();
      const first = upload('hung one');
      await until(() => storage.sent() === 1);

      expect(await upload('another').answer).toBe(200);

      storage.release();
      expect(await first.answer).toBe(200);
    });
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
