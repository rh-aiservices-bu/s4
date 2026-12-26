/**
 * A server may refuse an upload from its headers alone, with a final response instead of
 * "100 Continue". The answer has to reach the client at once.
 */
import http from 'http';
import { AddressInfo } from 'net';
import { GetObjectTaggingCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getS3Config, updateS3Config } from '../../utils/config';

// Above the size from which the SDK asks, with "Expect: 100-continue", before it sends the body
const BODY = Buffer.alloc(5 * 1024 * 1024);

describe('S3 server that answers an upload before "100 Continue"', () => {
  let server: http.Server;
  let refusals = 0;

  beforeAll(async () => {
    const refuse: http.RequestListener = (_request, response) => {
      refusals += 1;
      response.writeHead(403, { 'content-type': 'application/xml', connection: 'close' });
      response.end('<Error><Code>AccessDenied</Code><Message>Not here</Message></Error>');
    };
    // Refused from the headers, whether or not the client asks before it sends the body
    server = http.createServer(refuse).on('checkContinue', refuse);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    updateS3Config('key', 'secret', 'us-east-1', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, '');
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('reports the refusal without waiting for the request to time out', async () => {
    const upload = getS3Config().s3Client.send(new PutObjectCommand({ Bucket: 'bucket', Key: 'key', Body: BODY }));

    await expect(upload).rejects.toMatchObject({ name: 'AccessDenied' });
    expect(refusals).toBe(1);
  }, 5000);
});

describe('requests that share an abort signal', () => {
  let server: http.Server;

  beforeAll(async () => {
    // Nothing is ever answered
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    updateS3Config('key', 'secret', 'us-east-1', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, '');
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('are all cut off by it', async () => {
    const cancellation = new AbortController();
    const sent = ['one', 'two', 'three'].map((Key) =>
      getS3Config().s3Client.send(new PutObjectCommand({ Bucket: 'bucket', Key, Body: 'x' }), {
        abortSignal: cancellation.signal,
      }),
    );
    let arrived = 0;
    await new Promise<void>((resolve) => server.on('request', () => ++arrived === sent.length && resolve()));

    cancellation.abort();

    const answers = await Promise.allSettled(sent);
    expect(answers.map((answer) => answer.status === 'rejected' && answer.reason.name)).toEqual(
      Array(3).fill('AbortError'),
    );
  }, 5000);

  it('still cuts off an answer that stops after its headers', async () => {
    server.removeAllListeners('request');
    server.on('request', (_request, response) =>
      response.writeHead(200, { 'content-length': '100' }).write('<Tagging>'),
    );
    const cancellation = new AbortController();
    const sent = getS3Config().s3Client.send(new GetObjectTaggingCommand({ Bucket: 'bucket', Key: 'one' }), {
      abortSignal: cancellation.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    cancellation.abort();

    await expect(sent).rejects.toThrow();
  }, 5000);
});
