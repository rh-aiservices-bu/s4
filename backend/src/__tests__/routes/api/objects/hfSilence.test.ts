/**
 * A Hugging Face download ends when the server stays silent for too long, and only then: the
 * time in which the download is held back by a slow destination does not count. The limit is
 * shortened from 5 minutes, and a local server stands in for Hugging Face.
 */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('../../../../utils/rateLimit', () => ({ checkRateLimit: () => false, getRateLimitResetTime: () => 0 }));
jest.mock('axios');

const LIMIT_MS = 500;
jest.mock('../../../../utils/silenceWatch', () => {
  const real = jest.requireActual('../../../../utils/silenceWatch');
  return {
    watchSilence: (request: unknown, _limit: number, onSilent: () => void) => real.watchSilence(request, 500, onSilent),
  };
});

let mockPort = 0;
jest.mock('https', () => ({
  ...jest.requireActual('https'),
  request: (options: any, onResponse: any) =>
    jest
      .requireActual('http')
      .request({ ...options, agent: undefined, hostname: '127.0.0.1', port: mockPort }, onResponse),
}));

import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import axios from 'axios';
import Fastify, { FastifyInstance } from 'fastify';
import { Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import objectsRoutes from '../../../../routes/api/objects';
import { transferQueue } from '../../../../utils/transferQueue';

const BIG = 30 * 1024 * 1024;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How the server answers each file */
const files: Record<string, (response: ServerResponse) => void> = {
  'stops.bin': (response) => response.writeHead(200, { 'content-length': '7' }).write('wei'),
  'silent.bin': () => undefined,
  'steady.bin': async (response) => {
    response.writeHead(200, { 'content-length': '12' });
    // Longer than the limit in all, never silent for as long
    for (let i = 0; i < 12; i++) {
      await wait(LIMIT_MS / 5);
      response.write('x');
    }
    response.end();
  },
  'big.bin': (response) => response.writeHead(200, { 'content-length': String(BIG) }).end(Buffer.alloc(BIG)),
};

describe('silence of a Hugging Face download', () => {
  const s3 = mockClient(S3Client);
  let server: Server;
  let app: FastifyInstance;

  beforeAll(async () => {
    server = jest.requireActual('http').createServer((request: any, response: ServerResponse) => {
      files[request.url.split('/').pop()](response);
    });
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
    s3.on(CreateMultipartUploadCommand).resolves({ UploadId: 'u' });
    s3.on(CompleteMultipartUploadCommand).resolves({ ETag: 'etag' });
    s3.on(UploadPartCommand).resolves({ ETag: 'part' });
  });

  /** Imports the file, as the transfer queue would */
  const download = async (name: string, signal = new AbortController().signal) => {
    (axios.get as jest.Mock).mockResolvedValue({ data: { gated: false, siblings: [{ rfilename: name }] } });
    const queued = jest.spyOn(transferQueue, 'queueJob').mockClear().mockReturnValue('job');
    await app.inject({ method: 'POST', url: '/huggingface-import', payload: { bucketName: 'b', modelId: 'org/m' } });
    const [, jobFiles, run] = queued.mock.calls[0];
    return run(jobFiles[0] as any, jest.fn(), signal);
  };

  it.each([
    ['stops after some data', 'stops.bin'],
    ['never answers', 'silent.bin'],
  ])(
    'fails a download that %s',
    async (_how, name) => {
      await expect(download(name)).rejects.toThrow('Hugging Face sent nothing for 5 minutes');
    },
    5000,
  );

  it('lets a slow but steady download finish', async () => {
    await expect(download('steady.bin')).resolves.toBeUndefined();
  });

  it('does not count the time in which the destination holds the download back', async () => {
    s3.on(UploadPartCommand).callsFake(async () => {
      await wait(LIMIT_MS * 3);
      return { ETag: 'part' };
    });

    await expect(download('big.bin')).resolves.toBeUndefined();
  }, 30000);

  it.each(['stops.bin', 'silent.bin'])('leaves no timer behind a cancel (%s)', async (name) => {
    const started = jest.spyOn(global, 'setInterval');
    const stopped = jest.spyOn(global, 'clearInterval');
    const cancellation = new AbortController();

    const downloading = expect(download(name, cancellation.signal)).rejects.toThrow();
    await wait(LIMIT_MS / 2);
    cancellation.abort();
    await downloading;
    await wait(10);

    const watches = started.mock.calls.flatMap(([, ms], call) =>
      ms === LIMIT_MS / 5 ? [started.mock.results[call].value] : [],
    );
    expect(watches).toHaveLength(1);
    expect(stopped.mock.calls.map(([timer]) => timer)).toContain(watches[0]);
    started.mockRestore();
    stopped.mockRestore();
  });
});
