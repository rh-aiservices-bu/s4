/** What the connection tests say when a certificate is the reason of a failure */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));
jest.mock('axios');

import { ListBucketsCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import axios from 'axios';
import Fastify from 'fastify';
import settingsRoutes from '../../../../routes/api/settings';

const refusal = (code: string) =>
  Object.assign(new Error('refused http://user:password@proxy.example.com'), { code, request: {} });

describe('certificate errors in the connection tests', () => {
  const s3 = mockClient(S3Client);

  it.each([
    [
      '/test-s3',
      'SELF_SIGNED_CERT_IN_CHAIN',
      { accessKeyId: 'a', secretAccessKey: 'b', region: 'r', endpoint: 'https://s3.example.com' },
    ],
    [
      '/test-proxy',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      { httpProxy: '', httpsProxy: 'http://user:password@proxy.example.com', testUrl: 'https://s3.example.com' },
    ],
    ['/test-huggingface', 'CERT_HAS_EXPIRED', { hfToken: 'hf_stand_in' }],
  ])('%s names %s in plain words', async (url, code, payload) => {
    s3.on(ListBucketsCommand).rejects(refusal(code));
    (axios.get as jest.Mock).mockRejectedValue(refusal(code));
    const app = Fastify();
    await app.register(settingsRoutes);

    const response = await app.inject({ method: 'POST', url, payload });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: code, message: expect.stringContaining(`was refused`) });
    expect(response.payload).not.toContain('password');
    await app.close();
  });
});
