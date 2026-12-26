/**
 * S3 uploads with real multipart requests and the real multipart upload of the SDK.
 * Only the calls to the S3 endpoint are mocked.
 */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));

import { randomBytes } from 'crypto';
import { AddressInfo } from 'net';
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
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import FormData from 'form-data';
import { sendThenRead } from '../../../utils/rawUpload';
import objectsRoutes from '../../../../routes/api/objects';
import { getMaxFileSizeGB, updateMaxFileSizeGB } from '../../../../utils/config';

const MiB = 1024 * 1024;
const LIMIT = 8 * MiB; // above the 5 MiB part size, so that a multipart upload is used

describe('S3 upload size limit', () => {
  const s3 = mockClient(S3Client);
  const originalLimitGB = getMaxFileSizeGB();
  let app: FastifyInstance;

  const upload = (content: Buffer) => {
    const form = new FormData();
    form.append('file', content, { filename: 'big.bin' });
    return app.inject({
      method: 'POST',
      url: `/upload/bucket/${Buffer.from('big.bin').toString('base64')}`,
      headers: form.getHeaders(),
      payload: form.getBuffer(),
    });
  };
  const bytesSent = () =>
    [...s3.commandCalls(PutObjectCommand), ...s3.commandCalls(UploadPartCommand)].reduce(
      (total, call) => total + (call.args[0].input.Body as Buffer).length,
      0,
    );

  beforeAll(async () => {
    app = Fastify();
    await app.register(multipart);
    await app.register(objectsRoutes);
    await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app.close();
    updateMaxFileSizeGB(originalLimitGB);
  });

  beforeEach(() => {
    s3.reset();
    s3.on(PutObjectCommand).resolves({ ETag: 'etag' });
    s3.on(CreateMultipartUploadCommand).resolves({ UploadId: 'id' });
    s3.on(UploadPartCommand).resolves({ ETag: 'etag' });
    s3.on(CompleteMultipartUploadCommand).resolves({});
    s3.on(AbortMultipartUploadCommand).resolves({});
    updateMaxFileSizeGB(LIMIT / (1024 * MiB));
  });

  it.each([
    ['over 1 MiB', MiB + 1],
    ['exactly at the limit', LIMIT],
  ])('sends every byte of a file %s', async (_label, size) => {
    const response = await upload(randomBytes(size));

    expect(response.statusCode).toBe(200);
    expect(bytesSent()).toBe(size);
  });

  it('answers 413 and never completes the multipart upload one byte over the limit', async () => {
    const response = await upload(randomBytes(LIMIT + 1));

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: 'PayloadTooLarge', message: 'File too large. Maximum size is 8.00 MB' });
    expect(s3.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
  });

  it('uses parts large enough to stay within 10,000 up to the maximum size', async () => {
    updateMaxFileSizeGB(100);

    expect((await upload(randomBytes(12 * MiB))).statusCode).toBe(200);

    const sizes = s3.commandCalls(UploadPartCommand).map((call) => (call.args[0].input.Body as Buffer).length);
    expect(sizes[0]).toBe(Math.ceil((100 * 1024 * MiB) / 10000));
    expect(bytesSent()).toBe(12 * MiB);
  });

  it.each([
    ['the bucket is missing', 64 * MiB, 404],
    ['the file is over the limit', LIMIT, 413],
  ])(
    'answers when %s to a client that reads only after sending',
    async (_label, limit, statusCode) => {
      updateMaxFileSizeGB(limit / (1024 * MiB));
      const missing = Object.assign(new Error('NoSuchBucket'), { name: 'NoSuchBucket' });
      if (statusCode === 404) {
        s3.on(CreateMultipartUploadCommand).rejects(
          new S3ServiceException({ ...missing, $fault: 'client', $metadata: { httpStatusCode: 404 } }),
        );
      }
      const { port } = app.server.address() as AddressInfo;

      expect(await sendThenRead(port, `/upload/bucket/${Buffer.from('big.bin').toString('base64')}`, 30 * MiB)).toBe(
        statusCode,
      );
    },
    20000,
  );

  it.each([
    ['small', 10, 10],
    ['large', 10, 30 * MiB],
    ['large, after a multipart first file', LIMIT, 30 * MiB],
  ])(
    'stores only the first of two files and answers when the second is %s',
    async (_label, size, extra) => {
      const { port } = app.server.address() as AddressInfo;

      expect(await sendThenRead(port, `/upload/bucket/${Buffer.from('big.bin').toString('base64')}`, size, extra)).toBe(
        200,
      );
      expect(bytesSent()).toBe(size);
    },
    20000,
  );

  it('stores nothing when a small file is over the limit', async () => {
    updateMaxFileSizeGB(MiB / (1024 * MiB));

    const response = await upload(randomBytes(MiB + 1));

    expect(response.statusCode).toBe(413);
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
});
