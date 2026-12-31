/**
 * The connections of a Hugging Face import. A local server stands in for Hugging Face, over
 * plain HTTP: what Node's shared agent would do over HTTPS, it does the same way over HTTP.
 */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/rateLimit', () => ({ checkRateLimit: () => false, getRateLimitResetTime: () => 0 }));
jest.mock('axios');
// With a proxy from the environment, the download would be on the proxy's agent instead
jest.mock('../../../../utils/proxy', () => ({
  ...jest.requireActual('../../../../utils/proxy'),
  proxiesFor: () => ({}),
}));

let mockPort = 0;
jest.mock('https', () => ({
  ...jest.requireActual('https'),
  // Without a choice of agent, the download is on the shared one, as the model question is
  request: (options: any, onResponse: any) =>
    jest.requireActual('http').request({ ...options, hostname: '127.0.0.1', port: mockPort }, onResponse),
}));

import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import axios from 'axios';
import Fastify, { FastifyInstance } from 'fastify';
import { Server, ServerResponse } from 'http';
import { Socket, AddressInfo } from 'net';
import objectsRoutes from '../../../../routes/api/objects';
import { transferQueue } from '../../../../utils/transferQueue';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How the server answers each file */
const files: Record<string, (response: ServerResponse) => void> = {
  // Later than the idle limit of 2 s that the keep-alive header below leaves on a shared socket
  'late.bin': (response) => void setTimeout(() => response.end('weights'), 3000),
  'bad-redirect.bin': (response) => response.writeHead(302, { location: 'http://[bad' }).end(),
  // Answers whose own body never ends
  'endless-redirect.bin': (response) => response.writeHead(302, { location: '/model/plain.bin' }).write('moved'),
  'endless-error.bin': (response) => response.writeHead(503).write('busy'),
  'plain.bin': (response) => response.end('weights'),
};

describe('connections of a Hugging Face import', () => {
  const s3 = mockClient(S3Client);
  const open = new Set<Socket>();
  let server: Server;
  let app: FastifyInstance;

  beforeAll(async () => {
    server = jest.requireActual('http').createServer((request: any, response: ServerResponse): void => {
      const name = request.url.split('/').pop();
      if (name === 'question') return void response.end('{}');
      open.add(request.socket);
      request.socket.once('close', () => open.delete(request.socket));
      files[name](response);
    });
    server.keepAliveTimeout = 3000;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    mockPort = (server.address() as AddressInfo).port;
    app = Fastify();
    await app.register(objectsRoutes);
  });

  afterAll(async () => {
    await app.close();
    server.closeAllConnections();
    server.close();
  });

  beforeEach(() => {
    s3.reset();
    s3.on(HeadObjectCommand).rejects(Object.assign(new Error('NotFound'), { name: 'NotFound' }));
    s3.on(PutObjectCommand).resolves({ ETag: 'etag' });
  });

  /** Imports the file, as the transfer queue would */
  const download = async (name: string) => {
    (axios.get as jest.Mock).mockResolvedValue({ data: { gated: false, siblings: [{ rfilename: name }] } });
    const queued = jest.spyOn(transferQueue, 'queueJob').mockClear().mockReturnValue('job');
    await app.inject({ method: 'POST', url: '/huggingface-import', payload: { bucketName: 'b', modelId: 'org/m' } });
    const [, jobFiles, run] = queued.mock.calls[0];
    return run(jobFiles[0] as any, jest.fn(), new AbortController().signal);
  };

  it('waits for a file after axios has used a connection to the same server', async () => {
    // What the question about the model leaves behind: a pooled connection
    await jest.requireActual('axios').get(`http://127.0.0.1:${mockPort}/question`);

    await expect(download('late.bin')).resolves.toBeUndefined();
  }, 10000);

  it('fails the file whose redirect has an invalid address', async () => {
    await expect(download('bad-redirect.bin')).rejects.toThrow('invalid Location header');
  });

  it.each(['plain.bin', 'endless-redirect.bin', 'endless-error.bin'])(
    'leaves no connection open (%s)',
    async (name) => {
      await download(name).catch((): undefined => undefined);
      await wait(200);

      expect(open.size).toBe(0);
    },
  );
});
