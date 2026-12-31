import Fastify, { FastifyInstance } from 'fastify';
import {
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  NotFound,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  UploadPartCommand,
  CreateMultipartUploadCommand,
  CompleteMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { Readable } from 'stream';
import transferRoutes from '../../../../routes/api/transfer';
import { transferQueue } from '../../../../utils/transferQueue';

jest.mock('../../../../utils/rateLimit', () => ({ checkRateLimit: () => false, getRateLimitResetTime: () => 0 }));

const s3Mock = mockClient(S3Client);
let app: FastifyInstance;
let size: number;

beforeAll(async () => {
  app = Fastify();
  await app.register(transferRoutes, { prefix: '/transfer' });
});
afterAll(() => app.close());

beforeEach(() => {
  size = 6;
  s3Mock.reset();
  s3Mock.on(HeadObjectCommand).callsFake(async (input) => {
    if (input.Bucket !== 'source') throw new NotFound({ message: 'Not Found', $metadata: { httpStatusCode: 404 } });
    return { ContentLength: size };
  });
  s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'dir/a.html', Size: 6 }] });
  s3Mock.on(GetObjectCommand).callsFake(async () => ({
    Body: Readable.from([Buffer.alloc(size, 'x')]),
    ContentLength: size,
    ContentType: 'text/html',
    Metadata: { owner: 'me' },
  }));
  s3Mock.on(PutObjectCommand).resolves({ ETag: '"e"' });
  s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'u' });
  s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
  s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"e"' });
  s3Mock.on(GetObjectTaggingCommand).resolves({ TagSet: [{ Key: 'kind', Value: 'page' }] });
  s3Mock.on(PutObjectTaggingCommand).resolves({});
});

const copy = async (path: string, type: 'file' | 'directory') => {
  const response = await app.inject({
    method: 'POST',
    url: '/transfer',
    payload: {
      source: { type: 's3', locationId: 'source', path: '' },
      destination: { type: 's3', locationId: 'target', path: '' },
      items: [{ path, type }],
      conflictResolution: 'overwrite',
    },
  });
  const { jobId } = response.json();
  for (let i = 0; i < 500; i++) {
    const files = transferQueue.getJob(jobId)!.files;
    if (files.every((f) => f.status === 'completed' || f.status === 'error')) return files;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('transfer did not end');
};

const kept = { ContentType: 'text/html', Metadata: { owner: 'me' } };
const tagged = () => s3Mock.commandCalls(PutObjectTaggingCommand).map((call) => call.args[0].input);

it.each([
  ['a.html', 'file'],
  ['dir', 'directory'],
] as const)('keeps content type, metadata and tags of %s', async (path, type) => {
  const [file] = await copy(path, type);

  expect(file.status).toBe('completed');
  expect(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input).toMatchObject(kept);
  expect(tagged()).toEqual([
    expect.objectContaining({ Bucket: 'target', Tagging: { TagSet: [{ Key: 'kind', Value: 'page' }] } }),
  ]);
});

it('keeps content type and metadata of a copy in parts', async () => {
  size = 12 * 1024 * 1024;

  const [file] = await copy('a.html', 'file');

  expect(file.status).toBe('completed');
  expect(s3Mock.commandCalls(CreateMultipartUploadCommand)[0].args[0].input).toMatchObject(kept);
});

it.each([
  ['read', GetObjectTaggingCommand],
  ['set', PutObjectTaggingCommand],
])('does not fail a copy when the tags cannot be %s', async (_what, command) => {
  s3Mock.on(command as typeof GetObjectTaggingCommand).rejects(new Error('AccessDenied'));

  const [file] = await copy('a.html', 'file');

  expect(file).toMatchObject({ status: 'completed' });
  expect(file.written).toBeDefined();
});
