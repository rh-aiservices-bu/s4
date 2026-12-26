/**
 * Which hosts see the user's Hugging Face token while a file is downloaded. A local server
 * stands in for every host: requests are sent to it instead of their address, so that
 * nothing leaves the machine.
 */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('axios');
jest.mock('../../../../utils/rateLimit', () => ({ checkRateLimit: () => false, getRateLimitResetTime: () => 0 }));

const mockSeen: { url: string; token?: string }[] = [];
let mockPort = 0;

// Set to make every request fail with this code, as a refused certificate does
let mockFailure: string | undefined;

// Shortens the time a request may be silent
let mockIdleMs: number | undefined;

const mockRequest = (protocol: string) => (options: any, onResponse: any) => {
  if (mockFailure) {
    const request = new (jest.requireActual('events').EventEmitter)();
    request.end = () => request.emit('error', Object.assign(new Error('refused'), { code: mockFailure }));
    return request;
  }
  return jest.requireActual('http').request(
    {
      ...options,
      timeout: mockIdleMs ?? options.timeout,
      agent: undefined,
      hostname: '127.0.0.1',
      port: mockPort,
      headers: {
        ...options.headers,
        'x-url': `${protocol}//${options.hostname}:${options.port}${options.path}`,
      },
    },
    onResponse,
  );
};

jest.mock('https', () => ({ ...jest.requireActual('https'), request: mockRequest('https:') }));
jest.mock('http', () => ({ ...jest.requireActual('http'), request: mockRequest('http:') }));

import { PutObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import axios from 'axios';
import Fastify from 'fastify';
import { Server } from 'http';
import { AddressInfo } from 'net';
import objectsRoutes from '../../../../routes/api/objects';
import { transferQueue } from '../../../../utils/transferQueue';

const TOKEN = 'hf_stand_in';

// Where each address redirects to; an address not listed here answers with the file
const REDIRECTS: Record<string, string> = {
  'https://huggingface.co:443/org/model/resolve/main/model.bin': '/api/resolve-cache/model.bin',
  'https://huggingface.co:443/api/resolve-cache/model.bin': 'https://cdn-lfs.huggingface.co/model.bin',
  'https://cdn-lfs.huggingface.co:443/model.bin': 'https://storage.example.com/model.bin?signature=x',
  'https://storage.example.com:443/model.bin?signature=x': 'http://huggingface.co/plain',
  'http://huggingface.co:80/plain': 'https://huggingface.co:8443/other-port',
  'https://huggingface.co:8443/other-port': 'https://huggingface.co/back',
  'https://huggingface.co:443/back': 'https://storage.example.com/last',
};

describe('Hugging Face token on redirects', () => {
  const s3 = mockClient(S3Client);
  let server: Server;

  beforeAll((done) => {
    server = jest.requireActual('http').createServer((req: any, res: any) => {
      const url = req.headers['x-url'];
      mockSeen.push({ url, token: req.headers.authorization });
      // A gated model: Hugging Face itself answers only with the token
      if (url.startsWith('https://huggingface.co:443/') && req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end();
      } else if (url.endsWith('/stall.bin')) {
        // Half of the file, then nothing
        res.writeHead(200, { 'content-length': '7' }).write('wei');
      } else if (REDIRECTS[url]) {
        res.writeHead(302, { location: REDIRECTS[url] }).end();
      } else {
        res.writeHead(200, { 'content-length': '7' }).end('weights');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      mockPort = (server.address() as AddressInfo).port;
      done();
    });
  });

  afterAll((done) => {
    server.closeAllConnections();
    server.close(done);
  });

  it('is sent over HTTPS to the Hugging Face host and nowhere else', async () => {
    (axios.get as jest.Mock).mockImplementation(async (url: string) => ({
      data: url.includes('whoami') ? {} : { gated: 'auto', siblings: [{ rfilename: 'model.bin' }] },
    }));
    s3.on(HeadObjectCommand).rejects(Object.assign(new Error('NotFound'), { name: 'NotFound' }));
    s3.on(PutObjectCommand).resolves({ ETag: 'etag' });
    const queued = jest.spyOn(transferQueue, 'queueJob').mockReturnValue('job');
    const app = Fastify();
    await app.register(objectsRoutes);

    const response = await app.inject({
      method: 'POST',
      url: '/huggingface-import',
      payload: { bucketName: 'bucket', modelId: 'org/model', hfToken: TOKEN },
    });
    expect(response.statusCode).toBe(200);
    const [, files, download] = queued.mock.calls[0];
    await download(files[0] as any, jest.fn(), new AbortController().signal);

    expect(mockSeen.map(({ url, token }) => [url, token !== undefined])).toEqual([
      ['https://huggingface.co:443/org/model/resolve/main/model.bin', true],
      ['https://huggingface.co:443/api/resolve-cache/model.bin', true],
      ['https://cdn-lfs.huggingface.co:443/model.bin', false],
      ['https://storage.example.com:443/model.bin?signature=x', false],
      ['http://huggingface.co:80/plain', false],
      ['https://huggingface.co:8443/other-port', false],
      ['https://huggingface.co:443/back', true],
      ['https://storage.example.com:443/last', false],
    ]);
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(1);
    await app.close();
  });

  it('logs the status and reason of a failed metadata call, without the token', async () => {
    const failure = Object.assign(new Error('Request failed with status code 401'), {
      response: { status: 401, data: { error: `Invalid credentials: ${TOKEN}` } },
    });
    (axios.get as jest.Mock).mockRejectedValue(failure);
    const logged: string[] = [];
    const app = Fastify({ logger: { level: 'error', stream: { write: (line: string) => logged.push(line) } } });
    await app.register(objectsRoutes);

    await app.inject({
      method: 'POST',
      url: '/huggingface-import',
      payload: { bucketName: 'bucket', modelId: 'org/model', hfToken: TOKEN },
    });

    expect(logged.join('')).toContain('"status":401');
    expect(logged.join('')).toContain('Invalid credentials: [REDACTED]');
    expect(logged.join('')).not.toContain(TOKEN);
    await app.close();
  });

  afterEach(() => {
    mockFailure = undefined;
    mockIdleMs = undefined;
  });

  it.each(['model info', 'token check'])('says that a certificate was refused (%s)', async (call) => {
    const refusal = Object.assign(new Error('refused'), { code: 'CERT_HAS_EXPIRED' });
    (axios.get as jest.Mock).mockImplementation(async (url: string) => {
      if (call === 'model info' || url.includes('whoami')) throw refusal;
      return { data: { gated: 'auto', siblings: [{ rfilename: 'model.bin' }] } };
    });
    const app = Fastify();
    await app.register(objectsRoutes);

    const response = await app.inject({
      method: 'POST',
      url: '/huggingface-import',
      payload: { bucketName: 'bucket', modelId: 'org/model', hfToken: TOKEN },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'CERT_HAS_EXPIRED', message: expect.stringContaining('it has expired') });
    await app.close();
  });

  it('says so on the file of an import whose download fails on a certificate', async () => {
    (axios.get as jest.Mock).mockResolvedValue({ data: { gated: false, siblings: [{ rfilename: 'model.bin' }] } });
    s3.on(HeadObjectCommand).rejects(Object.assign(new Error('NotFound'), { name: 'NotFound' }));
    const queued = jest.spyOn(transferQueue, 'queueJob').mockClear().mockReturnValue('job');
    const app = Fastify();
    await app.register(objectsRoutes);
    await app.inject({
      method: 'POST',
      url: '/huggingface-import',
      payload: { bucketName: 'b', modelId: 'org/model' },
    });
    const [, files, download] = queued.mock.calls[0];
    mockFailure = 'SELF_SIGNED_CERT_IN_CHAIN';

    await expect(download(files[0] as any, jest.fn(), new AbortController().signal)).rejects.toThrow(
      'SELF_SIGNED_CERT_IN_CHAIN',
    );

    await app.close();
  });

  it('fails a download that stops arriving', async () => {
    (axios.get as jest.Mock).mockResolvedValue({ data: { gated: false, siblings: [{ rfilename: 'stall.bin' }] } });
    s3.on(HeadObjectCommand).rejects(Object.assign(new Error('NotFound'), { name: 'NotFound' }));
    const queued = jest.spyOn(transferQueue, 'queueJob').mockClear().mockReturnValue('job');
    const app = Fastify();
    await app.register(objectsRoutes);
    await app.inject({
      method: 'POST',
      url: '/huggingface-import',
      payload: { bucketName: 'b', modelId: 'org/model', hfToken: TOKEN },
    });
    const [, files, download] = queued.mock.calls[0];
    mockIdleMs = 200;

    await expect(download(files[0] as any, jest.fn(), new AbortController().signal)).rejects.toThrow(
      'Hugging Face sent nothing for 5 minutes',
    );

    await app.close();
  }, 5000);
});
