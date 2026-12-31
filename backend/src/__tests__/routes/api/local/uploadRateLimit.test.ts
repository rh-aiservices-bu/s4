/** The local upload limit, with the real rate limiter */
jest.mock('../../../../utils/logAccess', () => ({ logAccess: jest.fn() }));

import fs from 'fs';
import os from 'os';
import path from 'path';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import FormData from 'form-data';
import localRoutes from '../../../../routes/api/local';
import { updateLocalStoragePaths } from '../../../../utils/config';
import { clearAllRateLimits } from '../../../../utils/rateLimit';

describe('Local upload rate limit', () => {
  it('takes 1000 files a minute and then says how long to wait', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's4-rate-test-')));
    updateLocalStoragePaths([dir]);
    clearAllRateLimits();
    const app = Fastify();
    await app.register(multipart);
    await app.register(localRoutes, { prefix: '/api/local' });

    const upload = (index: number) => {
      const form = new FormData();
      form.append('file', Buffer.from('x'), { filename: 'f.bin' });
      const url = `/api/local/files/local-0/${Buffer.from(`f${index}.bin`).toString('base64')}`;
      return app.inject({ method: 'POST', url, headers: form.getHeaders(), payload: form.getBuffer() });
    };

    const statuses = new Set<number>();
    for (let i = 0; i < 1000; i++) statuses.add((await upload(i)).statusCode);
    const refused = await upload(1000);

    expect([...statuses]).toEqual([200]);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().retryAfter).toBeGreaterThan(0);
    expect(refused.json().retryAfter).toBeLessThanOrEqual(60);

    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});
