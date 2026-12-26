/**
 * Where requests really go: a recording proxy and recording servers, all local.
 *
 * 0.0.0.0 stands for an external host. It reaches this machine, but is not a
 * loopback address, so the proxy applies to it.
 */
import { ListBucketsCommand } from '@aws-sdk/client-s3';
import { CreateTopicCommand } from '@aws-sdk/client-sns';
import axios from 'axios';
import Fastify, { FastifyInstance } from 'fastify';
import fs from 'fs/promises';
import http from 'http';
import https from 'https';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import githubRoutes from '../../routes/api/github';
import notificationRoutes from '../../routes/api/notifications';
import objectRoutes from '../../routes/api/objects';
import settingsRoutes from '../../routes/api/settings';
import * as config from '../../utils/config';
import { Logger } from '../../utils/logger';
import { migrateNotifications } from '../../utils/notificationMigration';
import { transferQueue, TransferFileJob } from '../../utils/transferQueue';
import { FakeRgw } from './fakeRgw';

jest.mock('../../utils/logAccess', () => ({ logAccess: jest.fn() }));

const PROXY_VARIABLES = ['http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'].flatMap((name) => [
  name,
  name.toUpperCase(),
]);
const originalEnv = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, process.env[name]]));
const clearProxyEnv = () => PROXY_VARIABLES.forEach((name) => delete process.env[name]);

const BUCKETS = '<ListAllMyBucketsResult><Owner><ID>o</ID></Owner><Buckets></Buckets></ListAllMyBucketsResult>';

/** Requests seen, as "METHOD url" */
const proxied: string[] = [];
const proxyAuth: (string | undefined)[] = [];
const served: string[] = [];

/** A forwarding proxy. CONNECT is recorded and refused, so no TLS server is needed */
const proxy = http.createServer((req, res) => {
  proxied.push(`${req.method} ${req.url}`);
  proxyAuth.push(req.headers['proxy-authorization']);
  const { port, pathname, search } = new URL(req.url!);
  const forward = http.request(
    { host: '127.0.0.1', port, path: pathname + search, method: req.method, headers: req.headers },
    (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    },
  );
  forward.on('error', () => res.writeHead(502).end());
  req.pipe(forward);
});
proxy.on('connect', (req, socket: net.Socket) => {
  proxied.push(`CONNECT ${req.url}`);
  proxyAuth.push(req.headers['proxy-authorization']);
  socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
});

/** Paths that the server answers with a redirect */
const redirects = new Map<string, string>();

const server = http.createServer((req, res) => {
  served.push(`${req.method} ${req.url}`);
  req.resume();
  const location = redirects.get(new URL(req.url!, 'http://server').pathname);
  if (location) {
    res.writeHead(302, { Location: location }).end();
    return;
  }
  req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/xml' }).end(BUCKETS));
});

const listen = (target: http.Server, host?: string) =>
  new Promise<number>((resolve) => target.listen(0, host, () => resolve((target.address() as AddressInfo).port)));
const close = (target: http.Server) =>
  new Promise((resolve) => {
    target.closeAllConnections();
    target.close(resolve);
  });

let proxyUrl: string;
let port: number;

const useEndpoint = (endpoint: string) => config.updateS3Config('key', 'secret', 'us-east-1', endpoint, '');
const listBuckets = () => config.getS3Config().s3Client.send(new ListBucketsCommand({}));

beforeAll(async () => {
  clearProxyEnv();
  proxyUrl = `http://127.0.0.1:${await listen(proxy, '127.0.0.1')}`;
  // No host: IPv4 and IPv6, as "localhost" may resolve to either
  port = await listen(server);
});

beforeEach(() => {
  clearProxyEnv();
  proxied.length = 0;
  redirects.clear();
  proxyAuth.length = 0;
  served.length = 0;
});

afterAll(async () => {
  clearProxyEnv();
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value !== undefined) process.env[name] = value;
  }
  config.updateProxyConfig('', '');
  await Promise.all([close(proxy), close(server)]);
});

describe('storage engine clients', () => {
  it.each(['127.0.0.1', 'localhost'])('reach %s directly with HTTP_PROXY set at startup', async (host) => {
    process.env.HTTP_PROXY = proxyUrl;
    process.env.AWS_S3_ENDPOINT = `http://${host}:${port}`;
    let fresh!: typeof config;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      fresh = require('../../utils/config');
    });
    delete process.env.AWS_S3_ENDPOINT;

    expect(fresh.getProxyConfig().httpProxy).toBe(proxyUrl);
    await fresh.getS3Config().s3Client.send(new ListBucketsCommand({}));

    expect(served).toHaveLength(1);
    expect(proxied).toEqual([]);
  });

  it('reach loopback directly with a proxy saved at runtime, for S3 and SNS', async () => {
    useEndpoint(`http://127.0.0.1:${port}`);
    config.updateProxyConfig(proxyUrl, proxyUrl);

    await listBuckets();
    await config
      .getS3Config()
      .snsClient.send(new CreateTopicCommand({ Name: 'topic' }))
      .catch((): void => undefined);

    expect(served.length).toBeGreaterThanOrEqual(2);
    expect(proxied).toEqual([]);
  });

  it('use the proxy for other hosts, following endpoint changes at once', async () => {
    config.updateProxyConfig(proxyUrl, '');

    useEndpoint(`http://127.0.0.1:${port}`);
    await listBuckets();
    expect(proxied).toEqual([]);

    useEndpoint(`http://0.0.0.0:${port}`);
    await listBuckets();
    expect(proxied).toEqual([expect.stringContaining(`GET http://0.0.0.0:${port}/`)]);

    useEndpoint(`http://127.0.0.1:${port}`);
    await listBuckets();
    expect(proxied).toHaveLength(1);
    expect(served).toHaveLength(3);
  });

  it.each(['NO_PROXY', 'no_proxy'])('reach a host listed in %s directly', async (name) => {
    process.env[name] = `example.com,0.0.0.0:${port}`;
    useEndpoint(`http://0.0.0.0:${port}`);
    config.updateProxyConfig(proxyUrl, proxyUrl);

    await listBuckets();

    expect(served).toHaveLength(1);
    expect(proxied).toEqual([]);
  });

  it('send the proxy credentials for an external HTTPS endpoint', async () => {
    useEndpoint('https://s3.example.test');
    config.updateProxyConfig('', proxyUrl.replace('//', '//user:pass@'));

    await expect(listBuckets()).rejects.toBeDefined();

    expect(proxied).toEqual(['CONNECT s3.example.test:443']);
    expect(proxyAuth).toEqual([`Basic ${Buffer.from('user:pass').toString('base64')}`]);
  });
});

describe('notification import', () => {
  const rgw = new FakeRgw();
  const originalStore = process.env.NOTIFICATION_STORE_PATH;
  let directory: string;

  beforeAll(async () => {
    await rgw.start();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 's4-proxy-'));
    process.env.NOTIFICATION_STORE_PATH = path.join(directory, 'notifications.json');
  });

  afterAll(async () => {
    if (originalStore === undefined) delete process.env.NOTIFICATION_STORE_PATH;
    else process.env.NOTIFICATION_STORE_PATH = originalStore;
    await rgw.stop();
    await fs.rm(directory, { recursive: true, force: true });
  });

  afterEach(() => jest.restoreAllMocks());

  it('stores the old rules in the storage engine with a proxy set', async () => {
    rgw.reset();
    rgw.buckets.set('one', []);
    const entry = { id: 'old', endpoint: 'http://hooks.example.com/a', events: ['s3:ObjectCreated:*'] };
    await fs.writeFile(process.env.NOTIFICATION_STORE_PATH!, JSON.stringify({ buckets: { one: [entry] } }));
    // The fake listens on a random port; the real rule is tested with config.ts
    jest.spyOn(config, 'isLocalRgwEndpoint').mockReturnValue(true);
    config.updateProxyConfig(proxyUrl, proxyUrl);
    useEndpoint(rgw.url);
    const silent = (): void => undefined;

    await migrateNotifications({
      logger: { debug: silent, info: silent, warn: silent, error: silent } as Logger,
      delaysMs: [],
    });

    expect(rgw.rules('one')).toHaveLength(1);
    expect(proxied).toEqual([]);
  });
});

describe('requests to fixed external hosts', () => {
  let app: FastifyInstance;
  /** Connections opened without a proxy, as "host:port". None leaves this machine */
  let direct: string[];

  beforeAll(async () => {
    app = Fastify();
    await app.register(settingsRoutes, { prefix: '/settings' });
    await app.register(objectRoutes, { prefix: '/objects' });
    await app.register(githubRoutes, { prefix: '/github' });
  });

  afterAll(() => app.close());

  beforeEach(() => {
    direct = [];
    jest.spyOn(https.globalAgent as any, 'createConnection').mockImplementation((options: any) => {
      direct.push(`${options.host}:${options.port}`);
      const socket = new net.Socket();
      process.nextTick(() => socket.destroy(new Error('not connecting')));
      return socket;
    });
    config.updateProxyConfig(proxyUrl, proxyUrl);
  });

  afterEach(() => jest.restoreAllMocks());

  const importModel = () =>
    app.inject({
      method: 'POST',
      url: '/objects/huggingface-import',
      payload: { modelId: 'org/model', bucketName: 'bucket' },
    });

  it.each([
    ['GitHub stars', 'api.github.com', () => app.inject({ method: 'GET', url: '/github/repo-info' })],
    [
      'Hugging Face test',
      'huggingface.co',
      () => app.inject({ method: 'POST', url: '/settings/test-huggingface', payload: { hfToken: 't' } }),
    ],
    ['Hugging Face model information', 'huggingface.co', importModel],
  ])('%s: through the proxy, or directly if in NO_PROXY', async (_name, host, send) => {
    await send();
    expect(proxied).toEqual([`CONNECT ${host}:443`]);
    expect(direct).toEqual([]);

    proxied.length = 0;
    process.env.NO_PROXY = host;
    await send();
    expect(proxied).toEqual([]);
    expect(direct).toEqual([`${host}:443`]);
  });

  it('decides again for each redirect of a Hugging Face download', async () => {
    useEndpoint(`http://127.0.0.1:${port}`);
    jest.spyOn(axios, 'get').mockResolvedValueOnce({ data: { gated: false, siblings: [{ rfilename: 'f' }] } });
    const queue = jest.spyOn(transferQueue, 'queueJob').mockReturnValue('job');
    expect((await importModel()).statusCode).toBe(200);
    const [, [file], download] = queue.mock.calls[0];

    // "external" redirects to loopback, which redirects to "external" again
    const external = `http://0.0.0.0:${port}`;
    redirects.set('/start', `http://127.0.0.1:${port}/inside`);
    redirects.set('/inside', `${external}/end`);
    await download(
      { ...file, sourcePath: `${external}/start` } as TransferFileJob,
      () => undefined,
      new AbortController().signal,
    );

    // The lookup of the destination object comes first, and is no part of the download
    const downloads = served.filter((line) => !line.startsWith('HEAD '));
    expect(downloads.slice(0, 3).map((line) => line.replace(/http:\/\/[^/]+/, ''))).toEqual([
      'GET /start',
      'GET /inside',
      'GET /end',
    ]);
    expect(proxied).toEqual([`GET ${external}/start`, `GET ${external}/end`]);
  });
});

describe('routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(settingsRoutes, { prefix: '/settings' });
    await app.register(notificationRoutes, { prefix: '/notifications' });
  });

  afterAll(() => app.close());

  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });

  it('test-s3 reaches loopback directly', async () => {
    config.updateProxyConfig(proxyUrl, proxyUrl);

    const response = await post('/settings/test-s3', {
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(200);
    expect(served).toHaveLength(1);
    expect(proxied).toEqual([]);
  });

  it.each([
    ['a loopback URL', '127.0.0.1', ''],
    ['a URL in NO_PROXY', '0.0.0.0', '0.0.0.0'],
  ])('test-proxy says that the proxy is not used for %s', async (_name, host, noProxy) => {
    process.env.NO_PROXY = noProxy;

    const response = await post('/settings/test-proxy', {
      httpProxy: proxyUrl,
      httpsProxy: '',
      testUrl: `http://${host}:${port}/`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'ProxyNotUsed', message: expect.stringContaining('NO_PROXY') });
    expect([...served, ...proxied]).toEqual([]);
  });

  it('test-proxy goes through the proxy for other URLs', async () => {
    const response = await post('/settings/test-proxy', {
      httpProxy: proxyUrl,
      httpsProxy: '',
      testUrl: `http://0.0.0.0:${port}/`,
    });

    expect(response.statusCode).toBe(200);
    expect(proxied).toEqual([`GET http://0.0.0.0:${port}/`]);
  });

  it.each<[string, Record<string, string>, boolean]>([
    ['with http_proxy, loopback included', { http_proxy: 'PROXY' }, true],
    ['with all_proxy, whatever HTTP_PROXY says', { ALL_PROXY: 'PROXY', HTTP_PROXY: 'http://127.0.0.1:1' }, true],
    ['not with HTTP_PROXY only', { HTTP_PROXY: 'PROXY' }, false],
    ['not for a host in NO_PROXY', { http_proxy: 'PROXY', NO_PROXY: '127.0.0.1' }, false],
    ['with a NO_PROXY entry that only the web server reads', { http_proxy: 'PROXY', NO_PROXY: 'x,*' }, true],
  ])('the endpoint test goes the way of the storage engine: %s', async (_name, env, viaProxy) => {
    for (const [name, value] of Object.entries(env)) process.env[name] = value.replace('PROXY', proxyUrl);
    const endpoint = `http://127.0.0.1:${port}/hook`;

    const response = await post('/notifications/test-endpoint', { endpoint });

    expect(response.json()).toMatchObject({ success: true, statusCode: 200 });
    expect(served).toEqual([expect.stringMatching(/^POST .*\/hook$/)]);
    expect(proxied).toEqual(viaProxy ? [`POST ${endpoint}`] : []);
  });

  it('the endpoint test fails, saying why, for a proxy variable that libcurl refuses', async () => {
    process.env.http_proxy = `${proxyUrl.replace('//', '//user:s3cret@')}\n`;

    const response = await post('/notifications/test-endpoint', { endpoint: `http://127.0.0.1:${port}/hook` });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      success: false,
      detail: expect.stringContaining('proxy variable of the container'),
    });
    expect(response.payload).not.toContain('s3cret');
    expect([...served, ...proxied]).toEqual([]);
  });

  it('the endpoint test tunnels an HTTPS loopback URL through HTTPS_PROXY, with its credentials', async () => {
    process.env.HTTPS_PROXY = proxyUrl.replace('//', '//user:pass@');

    await post('/notifications/test-endpoint', { endpoint: 'https://localhost:9443/hook' });

    expect(proxied).toEqual(['CONNECT localhost:9443']);
    expect(proxyAuth).toEqual([`Basic ${Buffer.from('user:pass').toString('base64')}`]);
  });
});
