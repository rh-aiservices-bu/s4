/**
 * Downloads through the assembled application, over a socket, from real files.
 * The route tests next to this file use an in-memory filesystem and did not read the body.
 */
import { FastifyInstance, fastify as createFastify } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import http from 'http';
import net from 'net';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';

// The built frontend is not available to tests
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  const isIndexHtml = (file: unknown) => String(file).endsWith('frontend/dist/index.html');
  return {
    ...actual,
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

jest.setTimeout(60000);

describe('GET /api/local/download/:locationId/* (assembled application, real files)', () => {
  let app: FastifyInstance;
  let dir: string;
  let localStorage: typeof import('../../../../utils/localStorage');
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's4-download-')));
    process.env.LOCAL_STORAGE_PATHS = dir;
    process.env.MAX_FILE_SIZE_GB = '1';

    const { initializeApp } = await import('../../../../app');
    localStorage = await import('../../../../utils/localStorage');

    app = createFastify({ maxParamLength: 1000 });
    await app.register(cors, { origin: true });
    await app.register(fastifyCookie, { secret: 'test-secret' });
    await app.register(helmet);
    await app.register(initializeApp);
    await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app?.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...originalEnv };
  });

  afterEach(() => jest.restoreAllMocks());

  const urlFor = (name: string, route = 'download') =>
    `/api/local/${route}/local-0/${Buffer.from(name).toString('base64')}`;

  const get = (name: string, route?: string) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; complete: boolean }>(
      (resolve, reject) => {
        const { port } = app.server.address() as AddressInfo;
        const req = http.get({ host: '127.0.0.1', port, path: urlFor(name, route), agent: false }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('error', () => undefined); // a cut connection shows as complete: false
          res.on('close', () =>
            resolve({
              status: res.statusCode as number,
              headers: res.headers,
              body: Buffer.concat(chunks),
              complete: res.complete,
            }),
          );
        });
        req.on('error', reject);
      },
    );

  it('sends the whole file with its headers', async () => {
    const content = randomBytes(3 * 1024 * 1024 + 17);
    fs.writeFileSync(path.join(dir, 'data.bin'), content);

    const response = await get('data.bin');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['content-length']).toBe(String(content.length));
    expect(response.headers['content-disposition']).toBe(`attachment; filename="data.bin"; filename*=UTF-8''data.bin`);
    expect(response.body.equals(content)).toBe(true);
  });

  it('sends an empty file', async () => {
    fs.writeFileSync(path.join(dir, 'empty'), '');

    const response = await get('empty');

    expect(response.status).toBe(200);
    expect(response.headers['content-length']).toBe('0');
    expect(response.body.length).toBe(0);
    expect(response.complete).toBe(true);
  });

  it.each([
    ['a "quoted"; name.txt', 'a _quoted__ name.txt'],
    ['two\r\nlines.txt', 'two__lines.txt'],
    ["r\u00e9sum\u00e9 \u6587\u4ef6 (it's *).txt", "r_sum_ __ (it's *).txt"],
  ])('keeps the name %j', async (name, fallback) => {
    fs.writeFileSync(path.join(dir, name), 'content');

    const response = await get(name);

    expect(response.status).toBe(200);
    expect(String(response.body)).toBe('content');
    const header = String(response.headers['content-disposition']);
    const [, ascii, encoded] = header.match(/^attachment; filename="([^"]*)"; filename\*=UTF-8''([^'()*; ]*)$/) ?? [];
    expect(ascii).toBe(fallback);
    expect(decodeURIComponent(encoded)).toBe(name);
  });

  it('answers 413 for a file above MAX_FILE_SIZE_GB', async () => {
    const file = path.join(dir, 'huge');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 1024 * 1024 * 1024 + 1); // sparse, takes no space

    for (const route of ['download', 'view']) {
      const response = await get('huge', route);
      expect(response.status).toBe(413);
      expect(JSON.parse(String(response.body)).error).toBe('Payload Too Large');
    }
  });

  it('answers 400 for a directory', async () => {
    fs.mkdirSync(path.join(dir, 'folder'));

    const response = await get('folder');

    expect(response.status).toBe(400);
    expect(JSON.parse(String(response.body)).message).toBe('Path is a directory');
  });

  it('cuts the connection when reading fails part-way, so the file cannot pass for complete', async () => {
    fs.writeFileSync(path.join(dir, 'broken'), Buffer.alloc(1024));
    jest.spyOn(localStorage, 'streamFileWithSize').mockImplementation(async () => {
      let reads = 0;
      const stream = new Readable({
        read() {
          if (reads++ === 0) this.push(Buffer.alloc(100));
          else setTimeout(() => this.destroy(new Error('EIO')), 50);
        },
      });
      return { stream, size: 1024 };
    });

    const response = await get('broken');

    expect(response.status).toBe(200);
    expect(response.body.length).toBe(100);
    expect(response.complete).toBe(false);
  });

  it('sends only the announced size when the file grows during the download', async () => {
    const size = 32 * 1024 * 1024;
    const file = path.join(dir, 'growing');
    fs.writeFileSync(file, Buffer.alloc(size, 'a'));

    // Both requests share one connection, so surplus bytes would land in front of the second response
    const { port } = app.server.address() as AddressInfo;
    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `GET ${urlFor('growing')} HTTP/1.1\r\nHost: localhost\r\n\r\n` +
            'GET /api HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
        );
      });
      socket.on('data', (chunk: Buffer) => {
        if (chunks.push(chunk) === 1) {
          // Stop reading so the server cannot have reached the end of the file yet
          socket.pause();
          fs.appendFileSync(file, Buffer.alloc(1024 * 1024, 'b'));
          socket.resume();
        }
      });
      socket.on('end', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });

    const bodyStart = received.indexOf('\r\n\r\n') + 4;
    expect(String(received.subarray(0, bodyStart))).toContain(`content-length: ${size}\r\n`);
    expect(received.subarray(bodyStart, bodyStart + size).equals(Buffer.alloc(size, 'a'))).toBe(true);
    expect(String(received.subarray(bodyStart + size, bodyStart + size + 15))).toBe('HTTP/1.1 200 OK');
  });

  it('closes the file when the client goes away', async () => {
    const file = path.join(dir, 'large');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 256 * 1024 * 1024);
    const openCount = () =>
      fs.readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`) === file;
        } catch {
          return false; // closed while listing
        }
      }).length;

    let openDuringDownload = 0;
    const { port } = app.server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: urlFor('large'), agent: false }, (res) => {
        res.once('data', () => {
          res.pause();
          openDuringDownload = openCount();
          req.destroy();
          resolve();
        });
      });
      req.on('error', reject);
    });

    expect(openDuringDownload).toBe(1);
    for (let i = 0; i < 100 && openCount() > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(openCount()).toBe(0);
  });
});
