jest.mock('../../utils/logAccess', () => ({ logAccess: jest.fn() }));

import { AddressInfo } from 'net';
import http from 'http';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { mockClient } from 'aws-sdk-client-mock';
import FormData from 'form-data';
import Fastify from 'fastify';
import { getAllowedOrigins, getCorsConfig } from '../../config/cors';
import objectsRoutes from '../../routes/api/objects';
import transferRoutes from '../../routes/api/transfer';

describe('ALLOWED_ORIGINS', () => {
  const original = process.env.ALLOWED_ORIGINS;
  let listening: ReturnType<typeof Fastify> | undefined;

  // Also after a failed test, or an open server keeps jest from ending
  afterEach(async () => {
    listening?.server.closeAllConnections();
    await listening?.close();
    listening = undefined;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = original;
  });

  const allowedFor = async (value: string | undefined, origin: string, method: 'GET' | 'OPTIONS' = 'GET') => {
    if (value === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = value;
    const app = Fastify();
    await app.register(cors, getCorsConfig());
    app.get('/x', async () => 'ok');
    const response = await app.inject({
      method,
      url: '/x',
      headers: { origin, ...(method === 'OPTIONS' && { 'access-control-request-method': 'GET' }) },
    });
    await app.close();
    return response.headers['access-control-allow-origin'];
  };

  it.each([undefined, '', ' , ', '*', 'https://a.example.com,*'])('allows every origin with %j', async (value) => {
    expect(await allowedFor(value, 'https://other.example.org')).toBe('https://other.example.org');
  });

  it.each(['GET', 'OPTIONS'] as const)('allows only the listed origins on %s', async (method) => {
    const value = 'https://A.example.com:443/, http://localhost:9000';

    expect(await allowedFor(value, 'https://a.example.com', method)).toBe('https://a.example.com');
    expect(await allowedFor(value, 'http://localhost:9000', method)).toBe('http://localhost:9000');
    expect(await allowedFor(value, 'http://a.example.com', method)).toBeUndefined();
    expect(await allowedFor(value, 'https://other.example.org', method)).toBeUndefined();
  });

  it.each([undefined, 'https://a.example.com'])('lets other origins read the download file name with %j', (value) => {
    if (value === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = value;

    expect(getCorsConfig()).toMatchObject({ exposedHeaders: ['Content-Disposition'], credentials: true });
  });

  it('allows nothing for an entry that is not an origin', async () => {
    const value = 'localhost:9000,https://a.example.com/path,https://a.example.com?x';

    expect(getAllowedOrigins(value)).toEqual({ origins: [], invalid: value.split(',') });
    expect(await allowedFor(value, 'https://a.example.com')).toBeUndefined();
  });

  // The progress streams write their own headers, past those of the plugin
  it.each([
    [undefined, 'https://other.example.org', '*'],
    ['https://a.example.com', 'https://a.example.com', 'https://a.example.com'],
    ['https://a.example.com', 'https://other.example.org', undefined],
  ])('applies to the upload progress stream (%j, %s)', async (value, origin, expected) => {
    if (value === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = value;
    const app = Fastify();
    mockClient(S3Client).on(PutObjectCommand).resolves({ ETag: 'etag' });
    await app.register(cors, getCorsConfig());
    await app.register(multipart);
    await app.register(objectsRoutes);
    await app.listen({ port: 0, host: '127.0.0.1' });
    listening = app;
    const { port } = app.server.address() as AddressInfo;
    const key = Buffer.from('a').toString('base64');
    // An upload that has finished, so that the stream has something to send at once
    const form = new FormData();
    form.append('file', Buffer.from('a'), { filename: 'a' });
    await app.inject({
      method: 'POST',
      url: `/upload/bucket/${key}`,
      headers: form.getHeaders(),
      payload: form.getBuffer(),
    });

    const header = await new Promise((resolve, reject) => {
      const req = http.get({ port, path: `/upload-progress/${key}`, headers: { origin }, agent: false }, (res) => {
        resolve(res.headers['access-control-allow-origin']);
        req.destroy();
      });
      req.on('error', reject);
    });
    expect(header).toBe(expected);
  });

  it('does not take a wildcard host for an origin', () => {
    expect(getAllowedOrigins('https://*.example.com')).toEqual({ origins: [], invalid: ['https://*.example.com'] });
  });

  it.each([
    [undefined, 'https://other.example.org', '*'],
    ['https://a.example.com', 'https://a.example.com', 'https://a.example.com'],
    ['https://a.example.com', 'https://other.example.org', undefined],
  ])('applies to the transfer progress stream (%j, %s)', async (value, origin, expected) => {
    if (value === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = value;
    const app = Fastify();
    await app.register(cors, getCorsConfig());
    await app.register(transferRoutes);

    // An unknown job: the stream says so and ends
    const response = await app.inject({ method: 'GET', url: '/progress/none', headers: { origin } });
    await app.close();

    expect(response.headers['access-control-allow-origin']).toBe(expected);
  });
});
