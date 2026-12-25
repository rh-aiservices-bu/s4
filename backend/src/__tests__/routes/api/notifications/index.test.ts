import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import notificationsRoutes from '../../../../routes/api/notifications';
import * as config from '../../../../utils/config';
import { auditLogExtended } from '../../../../utils/auditLog';
import { restoreSettings, topicNameFor } from '../../../../utils/rgwNotifications';
import { FakeRgw } from '../../../utils/fakeRgw';

jest.mock('../../../../utils/logAccess', () => ({
  logAccess: jest.fn(),
}));

jest.mock('../../../../utils/auditLog', () => ({
  ...jest.requireActual('../../../../utils/auditLog'),
  auditLogExtended: jest.fn(),
}));

const BUCKET = 'test-bucket';
const HOOK = 'http://hooks.example.com/a';
const CREATED = ['s3:ObjectCreated:*'];
const ARN = 'arn:aws:sns:default::';

const rgw = new FakeRgw();

/** The endpoint test reads these, so a proxy of the shell would take its requests */
const PROXY_VARIABLES = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap((name) => [
  name,
  name.toUpperCase(),
]);

/** A rule as S4 writes it */
const addS4Rule = (id: string, endpoint: string, extra: Parameters<FakeRgw['addRule']>[3] = {}, verifySsl = true) =>
  rgw.addRule(
    BUCKET,
    id,
    rgw.addTopic(topicNameFor(endpoint, verifySsl), endpoint, verifySsl ? '' : 'verify-ssl=false'),
    extra,
  );

describe('Notification Routes', () => {
  let app: FastifyInstance;
  /** Everything the server logs */
  let logs: string[];
  const originalEnv = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, process.env[name]]));

  beforeAll(async () => {
    PROXY_VARIABLES.forEach((name) => delete process.env[name]);
    await rgw.start();
    config.updateProxyConfig('', '');
    config.updateS3Config('key', 'secret', 'us-east-1', rgw.url, '');
    restoreSettings.pausesMs = [0];
  });

  afterAll(async () => {
    await rgw.stop();
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value !== undefined) process.env[name] = value;
    }
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    rgw.reset();
    rgw.buckets.set(BUCKET, []);
    // The fake listens on a random port; the real rule is tested with config.ts
    jest.spyOn(config, 'isLocalRgwEndpoint').mockReturnValue(true);

    logs = [];
    app = Fastify({ logger: { level: 'trace', stream: { write: (line: string) => logs.push(line) } } });
    // Audit events are only written for a known user
    app.addHook('onRequest', async (req) => {
      req.user = { id: 'u1', username: 'tester' } as never;
    });
    app.register(notificationsRoutes);
    await app.ready();
  });

  afterEach(async () => {
    expect(rgw.violations).toEqual([]);
    await app.close();
    jest.restoreAllMocks();
  });

  const get = async () => (await app.inject({ method: 'GET', url: `/${BUCKET}` })).json();
  const put = (payload: object) => app.inject({ method: 'PUT', url: `/${BUCKET}`, payload });
  const remove = (id: string) => app.inject({ method: 'DELETE', url: `/${BUCKET}/${encodeURIComponent(id)}` });
  const entry = (extra = {}) => ({ endpoint: HOOK, events: CREATED, ...extra });

  describe('external S3 server', () => {
    it.each([
      ['GET', `/${BUCKET}`, undefined],
      ['PUT', `/${BUCKET}`, { notifications: [{ endpoint: HOOK, events: CREATED }] }],
      ['DELETE', `/${BUCKET}/some-id`, undefined],
    ] as const)('should answer %s with 501 and send no request', async (method, url, payload) => {
      jest.restoreAllMocks();

      const response = await app.inject({ method, url, payload });

      expect(response.statusCode).toBe(501);
      expect(response.json()).toEqual({
        error: 'NotificationsNotSupported',
        message: expect.stringContaining('built-in S4 storage engine'),
      });
      expect(rgw.requests).toEqual([]);
      expect(auditLogExtended).not.toHaveBeenCalled();
    });
  });

  describe('GET /:bucketName', () => {
    it('should return an empty list and a revision', async () => {
      expect(await get()).toEqual({ notifications: [], revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
    });

    it('should describe every rule, including read-only ones', async () => {
      addS4Rule('a', HOOK, {
        events: ['s3:ObjectCreated:Put'],
        filter:
          '<S3Key><FilterRule><Name>prefix</Name><Value>in/</Value></FilterRule>' +
          '<FilterRule><Name>suffix</Name><Value>.csv</Value></FilterRule></S3Key>',
      });
      rgw.addRule(BUCKET, 'b', rgw.addTopic('kafka', 'kafka://broker:9092'));
      rgw.addRule(BUCKET, 'c', `${ARN}gone`);

      expect(await get()).toEqual({
        revision: expect.any(String),
        notifications: [
          {
            id: 'a',
            topicArn: `${ARN}${topicNameFor(HOOK)}`,
            endpoint: HOOK,
            verifySsl: true,
            events: ['s3:ObjectCreated:Put'],
            prefix: 'in/',
            suffix: '.csv',
            readOnly: false,
          },
          {
            id: 'b',
            topicArn: `${ARN}kafka`,
            endpoint: 'kafka://broker:9092',
            verifySsl: true,
            events: CREATED,
            readOnly: true,
            readOnlyReasons: ['endpoint'],
          },
          {
            id: 'c',
            topicArn: `${ARN}gone`,
            endpoint: null,
            verifySsl: null,
            events: CREATED,
            readOnly: true,
            readOnlyReasons: ['topicUnavailable'],
          },
        ],
      });
    });

    it('should report a missing bucket with a message', async () => {
      const response = await app.inject({ method: 'GET', url: '/no-such-bucket' });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'NoSuchBucket', message: 'The bucket does not exist' });
    });

    it('should reject invalid bucket names', async () => {
      const response = await app.inject({ method: 'GET', url: '/INVALID_BUCKET' });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('PUT /:bucketName', () => {
    it('should create a rule and audit it', async () => {
      const response = await put({ notifications: [entry({ prefix: 'uploads/', verifySsl: false })] });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ message: 'Notification configuration updated successfully' });
      expect((await get()).notifications).toEqual([
        expect.objectContaining({ endpoint: HOOK, verifySsl: true, prefix: 'uploads/', readOnly: false }),
      ]);
      expect(auditLogExtended).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'notification.create', resource: `notification:${BUCKET}` }),
      );
    });

    it.each([
      ['with revision', true],
      ['without revision', false],
    ])('should change nothing when the GET response is sent back %s', async (_name, withRevision) => {
      addS4Rule('a', HOOK, { events: ['s3:ObjectCreated:Put'] });
      addS4Rule('b', 'https://hooks.example.com/b', {}, false);
      rgw.addRule(BUCKET, 'c', rgw.addTopic('mine', 'HTTP://Hooks.example.com/c'), {
        events: ['s3:ObjectLifecycle:Expiration:NonCurrent', 's3:ObjectRestore:*'],
      });
      rgw.addRule(BUCKET, 'd', rgw.addTopic('kafka', 'kafka://broker:9092'));
      rgw.addRule(BUCKET, 'e', `${ARN}gone`);
      rgw.addRule(BUCKET, 'f', `${ARN}gone`, { events: ['s3:UnknownEvent'] });
      const before = rgw.rules(BUCKET);
      const { notifications, revision } = await get();

      const response = await put({ notifications, ...(withRevision && { revision }) });

      expect(response.statusCode).toBe(200);
      expect(rgw.rules(BUCKET)).toEqual(before);
      expect(rgw.writes()).toEqual([]);
    });

    it.each([
      's3:ObjectCreated:Put',
      's3:ObjectCreated:CompleteMultipartUpload',
      's3:ObjectRemoved:DeleteMarkerCreated',
      's3:ObjectLifecycle:Expiration:Current',
    ])('should accept the event %s', async (event) => {
      const response = await put({ notifications: [entry({ events: [event] })] });

      expect(response.statusCode).toBe(200);
      expect((await get()).notifications[0].events).toEqual([event]);
    });

    it.each(['s3:InvalidEvent', 'ObjectCreated:Put', 's3:ObjectCreated:', 's3:Object*:Put', 's3:UnknownEvent'])(
      'should reject the malformed event %s',
      async (event) => {
        const response = await put({ notifications: [entry({ events: [event] })] });

        expect(response.statusCode).toBe(400);
        expect(response.json().message).toContain('events/0');
        expect(rgw.requests).toEqual([]);
      },
    );

    it.each([
      ['an endpoint that is not HTTP', entry({ endpoint: 'ftp://invalid.com' })],
      ['no events', entry({ events: [] })],
      ['no endpoint', { events: CREATED }],
      ['a null certificate setting', entry({ verifySsl: null })],
      ['a read-only entry without an ID', { readOnly: true }],
      ['a read-only entry with an empty ID', { id: '', readOnly: true }],
    ])('should reject %s', async (_name, notification) => {
      const response = await put({ notifications: [notification] });

      expect(response.statusCode).toBe(400);
      expect(rgw.requests).toEqual([]);
    });

    const failures: [string, () => object, number, string, string][] = [
      [
        'an outdated revision',
        () => ({ notifications: [], revision: 'outdated' }),
        409,
        'NotificationsChanged',
        'Reload',
      ],
      [
        'a change to a read-only rule',
        () => ({ notifications: [entry({ id: 'ro' })] }),
        409,
        'ReadOnlyNotification',
        'ro',
      ],
      [
        'an ID used twice',
        () => ({ notifications: [entry({ id: 'x' }), entry({ id: 'x' })] }),
        400,
        'DuplicateNotificationId',
        '"x"',
      ],
      [
        'credentials in the URL',
        () => ({ notifications: [entry({ endpoint: 'http://u:hunter2@hooks.example.com/' })] }),
        400,
        'EndpointCredentialsNotSupported',
        'token',
      ],
      [
        'an endpoint over 512 bytes',
        () => ({ notifications: [entry({ endpoint: `${HOOK}/${'p'.repeat(500)}` })] }),
        400,
        'EndpointTooLong',
        '512 bytes',
      ],
      [
        'an event that cannot be stored',
        () => ({ notifications: [entry({ events: ['s3:ObjectLifecycle:Expiration:AbortMultipartUpload'] })] }),
        400,
        'UnsupportedEvent',
        'AbortMultipartUpload',
      ],
      [
        'an event RGW does not know',
        () => ({ notifications: [entry({ events: ['s3:ObjectCreated:Bogus'] })] }),
        400,
        'InvalidArgument',
        'Event',
      ],
    ];

    it.each(failures)('should refuse %s', async (_name, payload, status, code, hint) => {
      rgw.addRule(BUCKET, 'ro', rgw.addTopic('kafka', 'kafka://broker:9092'));
      const before = rgw.rules(BUCKET);

      const response = await put(payload());

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({ error: code, message: expect.stringContaining(hint) });
      expect(rgw.rules(BUCKET)).toEqual(before);
      expect(auditLogExtended).not.toHaveBeenCalled();
      expect(logs.join('')).not.toContain('hunter2');
    });

    it('should keep secrets of the URL out of the logs when a save fails', async () => {
      const endpoint = 'http://hooks.example.com/path-s3cret?token=qu3ry';
      addS4Rule('a', endpoint);
      // Nothing can be written: RGW's error, the failed restore and the lost rule are all logged
      rgw.hook = ({ op }) => (op === 'PutConfig' ? { status: 400, code: 'InvalidArgument' } : undefined);
      const console = jest.spyOn(global.console, 'error').mockImplementation();

      const response = await put({ notifications: [entry({ id: 'a', endpoint: `${endpoint}-new` })] });
      await put({ notifications: [entry({ endpoint, events: ['bad'] })] });

      expect(response.statusCode).toBe(400);
      const logged = `${logs.join('')}${console.mock.calls.flat().join(' ')}`;
      expect(logged).toContain('Lost notification rule');
      expect(logged).not.toMatch(/s3cret|qu3ry/);
      expect(JSON.stringify((auditLogExtended as jest.Mock).mock.calls)).not.toMatch(/s3cret|qu3ry/);
    });

    it('should report a full bucket with 507', async () => {
      addS4Rule('a', HOOK);
      rgw.capacity = rgw.size(rgw.rules(BUCKET));

      const response = await put({ notifications: [entry({ id: 'a' }), entry({ id: 'b' })] });

      expect(response.statusCode).toBe(507);
      expect(response.json()).toEqual({
        error: 'NotificationLimitReached',
        message: expect.stringContaining('full'),
      });
    });

    it('should pass on a server error of RGW', async () => {
      rgw.hook = ({ op }) => (op === 'PutConfig' ? { status: 500, code: 'UnknownError' } : undefined);

      const response = await put({ notifications: [entry()] });

      expect(response.statusCode).toBe(500);
      expect(response.json().error).toBe('UnknownError');
    }, 30000);
  });

  describe('endpoint URLs that need encoding', () => {
    const RAW = 'http://hooks.example.com/a b/é?q=1 ';
    const STORED = 'http://hooks.example.com/a%20b/%C3%A9?q=1';
    const endpoints = async () =>
      (await get()).notifications.map((rule: { id: string; endpoint: string }) => [rule.id, rule.endpoint]);

    it('should store a new or changed endpoint as HTTP clients send it', async () => {
      await put({ notifications: [entry({ id: 'r', endpoint: RAW })] });
      expect(await endpoints()).toEqual([['r', STORED]]);

      await put({ notifications: [entry({ id: 'r', endpoint: 'http://hooks.example.com?x=2' })] });
      expect(await endpoints()).toEqual([['r', 'http://hooks.example.com/?x=2']]);

      // The same URL written differently changes nothing
      rgw.requests = [];
      await put({ notifications: [entry({ id: 'r', endpoint: 'HTTP://Hooks.example.com:80?x=2' })] });
      expect(rgw.writes()).toEqual([]);
    });

    it('should not rewrite the endpoint of a rule made with another tool unless it is changed', async () => {
      const raw = 'http://hooks.example.com/a b';
      rgw.addRule(BUCKET, 'cli', rgw.addTopic('mine', raw));
      const listed = await get();

      rgw.requests = [];
      expect((await put(listed)).statusCode).toBe(200);
      expect(rgw.writes()).toEqual([]);

      // Other fields changed: the rule keeps the user's topic and text
      await put({ notifications: [{ ...listed.notifications[0], prefix: 'in/' }] });
      expect(rgw.rules(BUCKET)[0].topicArn).toBe(`${ARN}mine`);
      expect(await endpoints()).toEqual([['cli', raw]]);

      await put({ notifications: [{ ...listed.notifications[0], endpoint: `${raw}/c` }] });
      expect(await endpoints()).toEqual([['cli', 'http://hooks.example.com/a%20b/c']]);
    });

    it('should encode an "@" after the host, but never accept one before it', async () => {
      await put({ notifications: [entry({ id: 'r', endpoint: 'http://hooks.example.com:8080/a:b@c?to=x@y#@' })] });

      expect(await endpoints()).toEqual([['r', 'http://hooks.example.com:8080/a:b%40c?to=x%40y#%40']]);

      rgw.requests = [];
      for (const endpoint of ['http://user@hooks.example.com/a@b', 'http://u:p@ss@hooks.example.com']) {
        const response = await put({ notifications: [entry({ endpoint })] });
        expect(response.json().error).toBe('EndpointCredentialsNotSupported');
      }
      expect(rgw.requests).toEqual([]);
    });

    it.each([
      ['save', (endpoint: string) => put({ notifications: [entry({ endpoint })] })],
      ['test', (endpoint: string) => app.inject({ method: 'POST', url: '/test-endpoint', payload: { endpoint } })],
    ])('should measure the encoded URL on %s', async (_name, send) => {
      const response = await send(`http://hooks.example.com/${'é'.repeat(100)}`);

      expect(response.json()).toMatchObject({ error: 'EndpointTooLong' });
      expect(rgw.requests.filter(({ op }) => op === 'CreateTopic')).toEqual([]);
    });
  });

  describe('DELETE /:bucketName/:notificationId', () => {
    it('should remove the rule and audit it', async () => {
      const id = 'a b/c?d=%2F';
      addS4Rule(id, HOOK);
      addS4Rule('keep', HOOK);

      const response = await remove(id);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ message: 'Notification removed successfully' });
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['keep']);
      expect(auditLogExtended).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'notification.delete' }));
    });

    it('should answer 404 for an unknown ID', async () => {
      const response = await remove('nonexistent');

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'NotFound', message: 'Notification not found' });
    });

    it('should refuse an ID that several rules use', async () => {
      addS4Rule('x', HOOK);
      addS4Rule('x', 'http://hooks.example.com/b');

      const response = await remove('x');

      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe('AmbiguousNotificationId');
      expect(rgw.rules(BUCKET)).toHaveLength(2);
    });
  });

  describe('POST /test-endpoint', () => {
    let certificates: string;
    let url: string;
    let secureUrl: string;
    const servers: http.Server[] = [];
    let received: { url: string; body: any }[];

    const receive: http.RequestListener = (req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({ url: req.url!, body: JSON.parse(body) });
        if (req.url === '/slow') {
          return; // never answers
        }
        if (req.url === '/drip') {
          // Starts to answer, and then never finishes
          res.writeHead(200);
          const drip = setInterval(() => res.write('.'), 500);
          res.on('close', () => clearInterval(drip));
          return;
        }
        if (req.url === '/huge') {
          // Far more than is read, and no end
          res.writeHead(200);
          res.write(Buffer.alloc(1024 * 1024));
          return;
        }
        const status = req.url === '/redirect' ? 302 : req.url === '/broken' ? 500 : 200;
        res.writeHead(status, status === 302 ? { location: '/elsewhere' } : {});
        res.end();
      });
    };

    const listen = async (server: http.Server) => {
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return (server.address() as AddressInfo).port;
    };

    beforeAll(async () => {
      certificates = fs.mkdtempSync(path.join(os.tmpdir(), 's4-test-'));
      const key = path.join(certificates, 'key.pem');
      const cert = path.join(certificates, 'cert.pem');
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1'].concat([
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=DNS:localhost',
        ]),
        { stdio: 'ignore' },
      );
      url = `http://127.0.0.1:${await listen(http.createServer(receive))}`;
      const secure = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, receive);
      secureUrl = `https://localhost:${await listen(secure)}`;
    });

    afterAll(() => {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
      fs.rmSync(certificates, { recursive: true, force: true });
    });

    beforeEach(() => {
      received = [];
    });

    const test = (payload: object) => app.inject({ method: 'POST', url: '/test-endpoint', payload });

    it('should send a record shaped like a native one and report the response time', async () => {
      const response = await test({ endpoint: `${url}/hook` });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        statusCode: 200,
        responseTimeMs: expect.any(Number),
        message: 'Endpoint responded with status 200',
      });
      expect(received).toHaveLength(1);
      expect(received[0].body.Records[0]).toMatchObject({
        eventVersion: '2.2',
        eventSource: 'ceph:s3',
        eventTime: '0.000000',
        eventName: 's3:TestEvent',
        s3: { configurationId: 'test', bucket: { name: 'test-bucket' }, object: { key: 'test-object.txt' } },
      });
      expect(rgw.requests).toEqual([]);
    });

    it('should work while connected to an external S3 server', async () => {
      jest.restoreAllMocks();

      expect((await test({ endpoint: `${url}/hook` })).statusCode).toBe(200);
    });

    it('should warn about a non-success status', async () => {
      const response = await test({ endpoint: `${url}/broken` });

      expect(response.json()).toMatchObject({ success: true, statusCode: 500 });
      expect(response.json().warning).toContain('non-success status');
    });

    it('should not follow a redirect', async () => {
      const response = await test({ endpoint: `${url}/redirect` });

      expect(response.json()).toMatchObject({ success: true, statusCode: 302 });
      expect(response.json().warning).toContain('302');
      expect(received.map((request) => request.url)).toEqual(['/redirect']);
    });

    it('should verify the certificate unless told otherwise', async () => {
      // As in development, where it must not hide a bad certificate
      const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      try {
        for (const payload of [{}, { verifySsl: true }]) {
          const response = await test({ endpoint: `${secureUrl}/hook`, ...payload });

          expect(response.statusCode).toBe(400);
          expect(response.json()).toEqual({
            success: false,
            responseTimeMs: expect.any(Number),
            message: expect.stringContaining('self-signed certificate'),
            reason: 'certificate',
            detail: expect.stringContaining('self-signed certificate'),
          });
        }
        expect(received).toEqual([]);

        const response = await test({ endpoint: `${secureUrl}/hook`, verifySsl: false });
        expect(response.json()).toMatchObject({ success: true, statusCode: 200 });
      } finally {
        if (previous === undefined) {
          delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        } else {
          process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
        }
      }
    });

    it('should give up after 10 seconds, not before', async () => {
      const response = await test({ endpoint: `${url}/slow` });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('timeout');
      expect(response.json().reason).toBe('timeout');
      expect(response.json().responseTimeMs).toBeGreaterThanOrEqual(9900);
    }, 20000);

    it('should name the reason when nothing listens', async () => {
      const response = await test({ endpoint: 'http://127.0.0.1:1/' });

      expect(response.json()).toMatchObject({ success: false, reason: 'refused' });
      expect(response.json().detail).toContain('ECONNREFUSED');
    });

    it('should give up after 10 seconds on an answer that trickles in', async () => {
      const response = await test({ endpoint: `${url}/drip` });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('timeout');
      expect(response.json().reason).toBe('timeout');
      expect(response.json().responseTimeMs).toBeGreaterThanOrEqual(9900);
      expect(response.json().responseTimeMs).toBeLessThan(12000);
    }, 20000);

    it('should count an oversized answer as reachable without reading all of it', async () => {
      const response = await test({ endpoint: `${url}/huge` });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, statusCode: 200 });
      expect(response.json().responseTimeMs).toBeLessThan(5000);
    });

    it('should report an unreachable endpoint', async () => {
      const response = await test({ endpoint: 'http://127.0.0.1:1/hook' });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('ECONNREFUSED');
    });

    it.each([
      ['a user and password', (at: string) => at.replace('//', '//user:hunter2@'), 'EndpointCredentialsNotSupported'],
      ['a user only', (at: string) => at.replace('//', '//hunter2@'), 'EndpointCredentialsNotSupported'],
      ['more than 512 bytes', (at: string) => `${at}/${'p'.repeat(520)}`, 'EndpointTooLong'],
      ['more than 512 bytes of fewer characters', (at: string) => `${at}/${'é'.repeat(260)}`, 'EndpointTooLong'],
    ])('should refuse a URL with %s without sending anything', async (_name, change, code) => {
      const response = await test({ endpoint: change(`${url}/hook`) });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: code, message: expect.any(String) });
      expect(received).toEqual([]);
      expect(auditLogExtended).not.toHaveBeenCalled();
      expect(logs.join('')).not.toContain('hunter2');
    });

    it('should send to a URL of 512 bytes', async () => {
      const endpoint = `${url}/`.padEnd(512, 'p');

      expect((await test({ endpoint })).json()).toMatchObject({ success: true });
    });

    it('should keep secrets of the URL out of the logs', async () => {
      await test({ endpoint: `${url}/path-s3cret?token=qu3ry` });
      await test({ endpoint: 'http://127.0.0.1:1/path-s3cret?token=qu3ry' });
      await test({ endpoint: 'http://user:hunter2@127.0.0.1:1/path-s3cret?token=qu3ry' });
      // Refused by the schema, and a body that is not JSON
      await test({ endpoint: 'ftp://host/path-s3cret', verifySsl: 'qu3ry' });
      await app.inject({
        method: 'POST',
        url: '/test-endpoint',
        headers: { 'content-type': 'application/json' },
        payload: '{"endpoint": "http://h/path-s3cret?token=qu3ry", nonsense',
      });

      const audited = JSON.stringify((auditLogExtended as jest.Mock).mock.calls);
      expect((auditLogExtended as jest.Mock).mock.calls).toHaveLength(2);
      expect(audited).toContain(url);
      expect(`${audited}${logs.join('')}`).not.toMatch(/hunter2|s3cret|qu3ry/);
    });

    it.each(['not-a-url', 'ftp://host'])('should reject the endpoint %s', async (endpoint) => {
      expect((await test({ endpoint })).statusCode).toBe(400);
    });
  });
});
