/**
 * Notifications against the real RGW image: what is delivered, and what native
 * changes do to rules made with other tools.
 */
import {
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  Event,
  GetBucketNotificationConfigurationCommand,
  ListBucketsCommand,
  PutBucketNotificationConfigurationCommand,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { CreateTopicCommand, DeleteTopicCommand } from '@aws-sdk/client-sns';
import { ChildProcess, execFileSync, spawn } from 'child_process';
import Fastify, { FastifyInstance } from 'fastify';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import bucketsRoutes from '../../routes/api/buckets';
import notificationsRoutes from '../../routes/api/notifications';
import { getS3Config } from '../../utils/config';
import { migrateNotifications } from '../../utils/notificationMigration';
import {
  deleteNotification,
  importNotification,
  listNotifications,
  saveNotifications,
} from '../../utils/rgwNotifications';
import { NotificationSaveEntry, StoredNotification } from '../../types';

// Writes to a log directory that only a started server creates
jest.mock('../../utils/logAccess', () => ({ logAccess: jest.fn() }));

const REPOSITORY = path.resolve(__dirname, '../../../..');
const CONTAINER = `s4-integration-${process.pid}`;
const CREATED = ['s3:ObjectCreated:*'];

/** What the container runs: the minimum of docker/entrypoint.sh */
const START_RGW = `
set -e
D=/var/lib/ceph/radosgw
mkdir -p $D/buckets $D/db/rgw_posix_lmdbs /var/run/ceph
rgw-standalone-admin -c /etc/ceph/ceph.conf user create --uid s4admin --display-name S4 \\
  --access-key s4admin --secret-key s4secret >/dev/null 2>&1 || true
exec rgw-standalone -c /etc/ceph/ceph.conf --cluster ceph --default-log-to-stderr=true --err-to-stderr=true \\
  --default-log-to-file=false --foreground -n client.rgw --no-mon-config --rgw-frontends "beast port=7480"
`;

/** The base image of docker/Dockerfile, so the version is bumped in one place */
const baseImage = (): string => {
  const dockerfile = fs.readFileSync(path.join(REPOSITORY, 'docker/Dockerfile'), 'utf8');
  const froms = [...dockerfile.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)/gm)];
  return froms[froms.length - 1][1];
};

const containerRuntime = (): string => {
  const candidates = process.env.CONTAINER_RUNTIME ? [process.env.CONTAINER_RUNTIME] : ['docker', 'podman'];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['info'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // try the next one
    }
  }
  throw new Error(`No working container runtime found (tried ${candidates.join(', ')})`);
};

/** Fetch the image beforehand: a first pull takes long, and interrupting it leaves no container */
const pullImage = (runtime: string, image: string): void => {
  try {
    execFileSync(runtime, ['image', 'inspect', image], { stdio: 'ignore' });
  } catch {
    execFileSync(runtime, ['pull', image], { stdio: ['ignore', 'ignore', 'inherit'] });
  }
};

/**
 * Jest skips `afterAll` when it is interrupted, and signal handlers set here
 * never fire. So a detached shell, in its own process group, waits for its
 * input to close, which happens however this process ends, then cleans up. It
 * tries more than once in case `run` was still creating the container.
 */
const cleanUpOnExit = (runtime: string, container: string, directory: string): ChildProcess => {
  const script =
    'cat >/dev/null; rm -rf "$2"; for i in 1 2 3 4 5 6 7 8 9 10; do "$0" rm -f "$1" >/dev/null 2>&1; sleep 3; done';
  const child = spawn('sh', ['-c', script, runtime, container, directory], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.unref();
  (child.stdin as net.Socket).unref();
  return child;
};

const assertPortFree = async (port: number): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () =>
      reject(new Error(`Port ${port} is in use. Stop whatever listens there (a running S4?) and try again.`)),
    );
    probe.listen(port, '0.0.0.0', () => probe.close(() => resolve()));
  });
};

interface Delivery {
  path: string;
  record: any;
}

const deliveries: Delivery[] = [];

const receive = (req: http.IncomingMessage, res: http.ServerResponse): void => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    for (const record of JSON.parse(body).Records) {
      deliveries.push({ path: req.url!, record });
    }
    res.end();
  });
};

const listen = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

/** Delivery is synchronous: everything has arrived when the write returns */
const putObject = async (bucket: string, key: string): Promise<Delivery[]> => {
  deliveries.length = 0;
  await getS3Config().s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: 'x' }));
  return [...deliveries];
};

const createBucket = async (bucket: string): Promise<string> => {
  await getS3Config().s3Client.send(new CreateBucketCommand({ Bucket: bucket }));
  return bucket;
};

const userTopic = async (name: string, endpoint: string, more: Record<string, string> = {}): Promise<string> => {
  const { snsClient } = getS3Config();
  const command = new CreateTopicCommand({ Name: name, Attributes: { 'push-endpoint': endpoint, ...more } });
  return (await snsClient.send(command)).TopicArn!;
};

/** PUT a hand-written configuration: the SDK cannot express metadata and tag filters */
const putXml = async (bucket: string, xml: string): Promise<void> => {
  const command = new PutBucketNotificationConfigurationCommand({ Bucket: bucket, NotificationConfiguration: {} });
  command.middlewareStack.add(
    (next) => (args) => {
      const request = args.request as { body: string; headers: Record<string, string> };
      request.body = xml;
      request.headers['content-length'] = String(Buffer.byteLength(xml));
      return next(args);
    },
    { step: 'build', priority: 'low', name: 'testRawXml' },
  );
  await getS3Config().s3Client.send(command);
};

/** The stored XML of each rule, by ID */
const storedXml = async (bucket: string): Promise<Record<string, string>> => {
  const { s3Client } = getS3Config();
  const command = new GetBucketNotificationConfigurationCommand({ Bucket: bucket });
  let xml = '';
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const response = result.response as { body: unknown };
      const body = await s3Client.config.streamCollector(response.body);
      xml = new TextDecoder().decode(body);
      response.body = body;
      return result;
    },
    { step: 'deserialize', priority: 'low', name: 'testRawXml' },
  );
  await s3Client.send(command);
  const blocks = xml.match(/<TopicConfiguration>[\s\S]*?<\/TopicConfiguration>/g) ?? [];
  return Object.fromEntries(blocks.map((block) => [/<Id>([\s\S]*?)<\/Id>/.exec(block)![1], block]));
};

const list = async (bucket: string): Promise<StoredNotification[]> => (await listNotifications(bucket)).notifications;
const ids = async (bucket: string): Promise<string[]> => (await list(bucket)).map((rule) => rule.id).sort();

describe('native RGW notifications', () => {
  let runtime: string;
  let started = false;
  let hook: string;
  let secureHook: string;
  const servers: http.Server[] = [];
  let certificates: string | undefined;
  let watchdog: ChildProcess | undefined;

  beforeAll(async () => {
    runtime = containerRuntime();
    await assertPortFree(7480);
    const image = baseImage();
    pullImage(runtime, image);

    certificates = fs.mkdtempSync(path.join(os.tmpdir(), 's4-integration-'));
    watchdog = cleanUpOnExit(runtime, CONTAINER, certificates);
    const key = path.join(certificates, 'key.pem');
    const cert = path.join(certificates, 'cert.pem');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1'].concat([
        '-subj',
        '/CN=localhost',
      ]),
      { stdio: 'ignore' },
    );
    const sink = http.createServer(receive);
    const secureSink = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, receive);
    servers.push(sink, secureSink);
    hook = `http://127.0.0.1:${await listen(sink)}`;
    secureHook = `https://localhost:${await listen(secureSink)}`;

    started = true;
    const config = path.join(REPOSITORY, 'docker/config');
    execFileSync(
      runtime,
      ['run', '-d', '--pull=never', '--name', CONTAINER, '--network', 'host', '--user', '0'].concat([
        '-v',
        `${config}:/etc/ceph/ceph.conf:ro,z`,
        '--entrypoint',
        'bash',
        image,
        '-c',
        START_RGW,
      ]),
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );

    const deadline = Date.now() + 90000;
    for (;;) {
      try {
        await getS3Config().s3Client.send(new ListBucketsCommand({}));
        break;
      } catch (error) {
        if (Date.now() > deadline) {
          const logs = execFileSync(runtime, ['logs', '--tail', '50', CONTAINER], { encoding: 'utf8' });
          throw new Error(`RGW did not become ready: ${(error as Error).message}\n${logs}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    // Pulling the image on a fresh machine takes a while
  }, 600000);

  afterAll(async () => {
    // Ending its input makes the watchdog run too, which is harmless
    watchdog?.stdin!.end();
    if (started) {
      execFileSync(runtime, ['rm', '-f', CONTAINER], { stdio: 'ignore' });
    }
    getS3Config().s3Client.destroy();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    if (certificates) {
      fs.rmSync(certificates, { recursive: true, force: true });
    }
  }, 60000);

  it('should deliver events over HTTP and HTTPS for rules it created', async () => {
    const bucket = await createBucket('it-deliver');

    await saveNotifications(bucket, [
      { id: 'plain', endpoint: `${hook}/plain`, events: CREATED, prefix: 'in/', suffix: '.csv' },
      { id: 'unverified', endpoint: `${secureHook}/unverified`, verifySsl: false, events: ['s3:ObjectCreated:Put'] },
      { id: 'verified', endpoint: `${secureHook}/verified`, events: CREATED },
    ]);

    const received = await putObject(bucket, 'in/data.csv');
    // Not "verified": the certificate is self-signed
    expect(received.map((delivery) => delivery.path).sort()).toEqual(['/plain', '/unverified']);
    expect(received.find((delivery) => delivery.path === '/plain')!.record).toMatchObject({
      eventVersion: '2.2',
      eventSource: 'ceph:s3',
      eventName: 's3:ObjectCreated:Put',
      s3: { configurationId: 'plain', bucket: { name: bucket }, object: { key: 'in/data.csv', size: 1 } },
    });
    expect((await putObject(bucket, 'out/data.csv')).map((delivery) => delivery.path)).toEqual(['/unverified']);

    expect(await list(bucket)).toEqual([
      expect.objectContaining({ id: 'plain', prefix: 'in/', suffix: '.csv', verifySsl: true, readOnly: false }),
      expect.objectContaining({ id: 'unverified', verifySsl: false, readOnly: false }),
      expect.objectContaining({ id: 'verified', verifySsl: true, readOnly: false }),
    ]);
  });

  it('should store and deliver to an endpoint with an "@" after the host', async () => {
    const bucket = await createBucket('it-at-sign');

    await saveNotifications(bucket, [{ id: 'at', endpoint: `${hook}/a:b@c?to=x@y`, events: CREATED }]);

    expect(await list(bucket)).toEqual([expect.objectContaining({ endpoint: `${hook}/a:b%40c?to=x%40y` })]);
    expect((await putObject(bucket, 'k')).map((delivery) => delivery.path)).toEqual(['/a:b%40c?to=x%40y']);
  });

  it('should edit a rule in place, and stop using the old endpoint when it changes', async () => {
    const bucket = await createBucket('it-edit');
    await saveNotifications(bucket, [{ id: 'r', endpoint: `${hook}/old`, events: CREATED, prefix: 'a/' }]);

    await saveNotifications(bucket, [{ id: 'r', endpoint: `${hook}/old`, events: ['s3:ObjectCreated:Put'] }]);
    expect((await list(bucket))[0]).not.toHaveProperty('prefix');
    expect((await putObject(bucket, 'b/1')).map((delivery) => delivery.path)).toEqual(['/old']);

    await saveNotifications(bucket, [{ id: 'r', endpoint: `${hook}/new`, events: CREATED }]);
    expect((await putObject(bucket, 'b/2')).map((delivery) => delivery.path)).toEqual(['/new']);

    await saveNotifications(bucket, []);
    expect(await putObject(bucket, 'b/3')).toEqual([]);
  });

  it('should keep regex, metadata and tag rules byte for byte across a save', async () => {
    const bucket = await createBucket('it-preserve');
    const topic = await userTopic('it-preserve', `${hook}/mine`);
    const filterRule = (name: string, value: string) =>
      `<FilterRule><Name>${name}</Name><Value>${value}</Value></FilterRule>`;
    const rule = (id: string, filter: string) =>
      `<TopicConfiguration><Id>${id}</Id><Topic>${topic}</Topic><Event>s3:ObjectCreated:*</Event>` +
      `<Filter>${filter}</Filter></TopicConfiguration>`;
    await putXml(
      bucket,
      '<NotificationConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        rule('regex', `<S3Key>${filterRule('regex', '.*log$')}</S3Key>`) +
        rule('metadata', `<S3Metadata>${filterRule('x-amz-meta-c', 'red')}</S3Metadata>`) +
        rule('tags', `<S3Tags>${filterRule('t', 'v')}</S3Tags>`) +
        '</NotificationConfiguration>',
    );
    const before = await storedXml(bucket);
    const listed = await list(bucket);
    expect(listed.map((stored) => stored.readOnlyReasons)).toEqual([['filter'], ['filter'], ['filter']]);

    const keep: NotificationSaveEntry[] = listed.map(({ id }) => ({ id, readOnly: true }));
    await saveNotifications(bucket, [...keep, { id: 'new', endpoint: `${hook}/new`, events: CREATED }]);
    await saveNotifications(bucket, [{ id: 'new', endpoint: `${hook}/other`, events: CREATED }]);
    await saveNotifications(bucket, []);

    expect(before.metadata).toContain('<S3Metadata>');
    expect(before.tags).toContain('<S3Tags>');
    expect(await storedXml(bucket)).toEqual(before);
  });

  it('should report Kafka and missing-topic rules as read-only', async () => {
    const bucket = await createBucket('it-readonly');
    const { s3Client, snsClient } = getS3Config();
    const kafka = await userTopic('it-kafka', 'kafka://127.0.0.1:9092');
    const gone = await userTopic('it-gone', `${hook}/gone`);
    await s3Client.send(
      new PutBucketNotificationConfigurationCommand({
        Bucket: bucket,
        NotificationConfiguration: {
          TopicConfigurations: [
            { Id: 'kafka', TopicArn: kafka, Events: ['s3:ObjectRemoved:*'] },
            { Id: 'gone', TopicArn: gone, Events: ['s3:ObjectRemoved:*'] },
          ],
        },
      }),
    );
    await snsClient.send(new DeleteTopicCommand({ TopicArn: gone }));

    expect(await list(bucket)).toEqual([
      expect.objectContaining({ id: 'gone', endpoint: null, readOnlyReasons: ['topicUnavailable'] }),
      expect.objectContaining({ id: 'kafka', endpoint: 'kafka://127.0.0.1:9092', readOnlyReasons: ['endpoint'] }),
    ]);
  });

  it('should delete only the rule with a special-character ID', async () => {
    const bucket = await createBucket('it-delete');
    const id = 'a b/c?d=e&f+%2F "<x>" é';
    await saveNotifications(bucket, [
      { id, endpoint: `${hook}/a`, events: CREATED },
      { id: 'keep', endpoint: `${hook}/b`, events: CREATED },
    ]);

    await deleteNotification(bucket, id);

    expect(await ids(bucket)).toEqual(['keep']);
    await expect(deleteNotification(bucket, id)).rejects.toMatchObject({ code: 'NotFound' });
    await expect(deleteNotification(bucket, '')).rejects.toMatchObject({ code: 'NotFound' });
    expect(await ids(bucket)).toEqual(['keep']);
  });

  it('should lose nothing when changes to one bucket run in parallel', async () => {
    const bucket = await createBucket('it-parallel');
    // Few enough to fit in one bucket on any filesystem (see the limit test below)
    const names = Array.from({ length: 6 }, (_, i) => `r${i}`);
    const entry = (id: string) => ({ id, endpoint: `${hook}/${id}`, events: CREATED });

    await Promise.all(names.map((id) => importNotification(bucket, entry(id))));
    expect(await ids(bucket)).toEqual(names);

    await Promise.all(names.slice(0, 3).map((id) => deleteNotification(bucket, id)));
    expect(await ids(bucket)).toEqual(names.slice(3));

    // Each save replaces the list, so the last one wins and none fails
    await Promise.all(names.map((id) => saveNotifications(bucket, [entry(id)])));
    expect(await ids(bucket)).toEqual(['r5']);
  });

  it('should leave a rule with an event RGW cannot take back alone', async () => {
    const bucket = await createBucket('it-unknown-event');
    const topic = await userTopic('it-unknown', `${hook}/cli`);
    await getS3Config().s3Client.send(
      new PutBucketNotificationConfigurationCommand({
        Bucket: bucket,
        NotificationConfiguration: {
          TopicConfigurations: [
            { Id: 'cli', TopicArn: topic, Events: ['s3:ObjectLifecycle:Expiration:AbortMultipartUpload' as Event] },
          ],
        },
      }),
    );
    const before = await storedXml(bucket);
    expect(before.cli).toContain('<Event>s3:UnknownEvent</Event>');
    expect(await list(bucket)).toEqual([expect.objectContaining({ readOnly: true, readOnlyReasons: ['event'] })]);

    await expect(
      saveNotifications(bucket, [{ id: 'cli', endpoint: `${hook}/new`, events: CREATED }]),
    ).rejects.toMatchObject({ code: 'ReadOnlyNotification' });
    await expect(
      saveNotifications(bucket, [
        { endpoint: `${hook}/a`, events: ['s3:ObjectLifecycle:Expiration:AbortMultipartUpload'] },
      ]),
    ).rejects.toMatchObject({ code: 'UnsupportedEvent' });
    await saveNotifications(bucket, [{ endpoint: `${hook}/new`, events: CREATED }]);
    await saveNotifications(bucket, []);

    expect(await storedXml(bucket)).toEqual(before);
    await deleteNotification(bucket, 'cli');
    expect(await list(bucket)).toEqual([]);
  });

  // How many rules fit depends on the filesystem: about 4 KB on ext4, far more
  // elsewhere. Fill the bucket until the limit, or until it is clearly generous.
  it('should handle the number of rules that fit in a bucket cleanly', async () => {
    const bucket = await createBucket('it-limit');
    const entry = (i: number) => ({ endpoint: `${hook}/${'p'.repeat(200)}/${i}`, events: CREATED });
    const fitting: ReturnType<typeof entry>[] = [];
    let limit: unknown;
    while (!limit && fitting.length < 30) {
      const next = entry(fitting.length);
      const stored = (await list(bucket)).map(({ id }) => ({ id, readOnly: true as const }));
      try {
        await saveNotifications(bucket, [...stored, next]);
        fitting.push(next);
      } catch (error) {
        limit = error;
      }
    }
    if (limit) {
      expect(limit).toMatchObject({ code: 'NotificationLimitReached', statusCode: 507 });
    }
    const endpoints = async () => (await list(bucket)).map((rule) => rule.endpoint).sort();
    const expected = fitting.map((rule) => rule.endpoint).sort();
    expect(fitting.length).toBeGreaterThan(1);
    expect(await endpoints()).toEqual(expected);

    // Without IDs every rule is new: old and new need not fit together
    await saveNotifications(bucket, fitting);
    await saveNotifications(bucket, fitting);
    expect(await endpoints()).toEqual(expected);

    // Moving rules to longer and shorter URLs: fits, but not one rule at a time
    const [first, second, ...others] = fitting;
    const reshaped = [
      { ...first, endpoint: `${hook}/${'p'.repeat(320)}/a` },
      { ...second, endpoint: `${hook}/b` },
      ...others,
    ];
    await saveNotifications(
      bucket,
      fitting.map((rule, i) => ({ ...rule, id: `r${i}` })),
    );
    await saveNotifications(
      bucket,
      reshaped.map((rule, i) => ({ ...rule, id: `r${i}` })),
    );
    expect(await endpoints()).toEqual(reshaped.map((rule) => rule.endpoint).sort());
    await saveNotifications(bucket, fitting);

    if (limit) {
      const before = await storedXml(bucket);
      const tooMany = [...fitting, entry(100), entry(101)];
      await expect(saveNotifications(bucket, tooMany)).rejects.toMatchObject({ code: 'NotificationLimitReached' });
      expect(await storedXml(bucket)).toEqual(before);
    }
  });

  it('should pass on the errors of RGW', async () => {
    await expect(listNotifications('it-missing')).rejects.toMatchObject({ name: 'NoSuchBucket' });
    const bucket = await createBucket('it-errors');
    await expect(
      saveNotifications(bucket, [{ endpoint: 'http://user:pw@127.0.0.1:1/', events: CREATED }]),
    ).rejects.toMatchObject({ code: 'EndpointCredentialsNotSupported' });
    // RGW refuses them too, so S4 only says so sooner and more clearly
    await expect(userTopic('it-credentials', 'http://user:pw@127.0.0.1:1/')).rejects.toMatchObject({
      name: 'InvalidArgument',
      $metadata: { httpStatusCode: 400 },
    });
    await expect(
      saveNotifications(bucket, [{ endpoint: `${hook}/a`, events: ['s3:ObjectCreated:Bogus'] }]),
    ).rejects.toMatchObject({ name: 'InvalidArgument' });
    expect(await list(bucket)).toEqual([]);
  });

  it('should accept the events RGW stores under another letter case', async () => {
    const bucket = await createBucket('it-events');
    const events = ['s3:ObjectLifecycle:Expiration:Noncurrent', 's3:ObjectRemoved:DeleteMarkerCreated'];

    await saveNotifications(bucket, [{ id: 'r', endpoint: `${hook}/a`, events }]);

    expect((await list(bucket))[0].events).toContain('s3:ObjectLifecycle:Expiration:NonCurrent');
  });

  it('should import the former notification file once RGW is up', async () => {
    const bucket = await createBucket('it-migration');
    const store = path.join(certificates!, 'notifications.json');
    const old = [
      { id: '6f1c0d9e-old', endpoint: `${hook}/old-store`, events: CREATED, prefix: 'in/' },
      { id: 'with-password', endpoint: 'http://user:pw@127.0.0.1:1/', events: CREATED },
    ];
    // Texts that only deliver once they are normalized
    const odd = await createBucket('it-migration-urls');
    const oddEntries = [`${hook}/trailing `, `${hook} `, `${hook}/a b`, `${hook}?a=1&b=2`, `${hook}/é/日本`].map(
      (endpoint) => ({ endpoint, events: CREATED }),
    );
    fs.writeFileSync(
      store,
      JSON.stringify({ buckets: { [bucket]: old, [odd]: oddEntries, 'it-migration-gone': old } }),
    );
    process.env.NOTIFICATION_STORE_PATH = store;
    const messages: string[] = [];
    const record = (message: unknown): void => {
      messages.push(String(message));
    };
    const options = {
      logger: { debug: record, info: record, warn: record, error: record },
      delaysMs: new Array(120).fill(500),
    };

    execFileSync(runtime, ['stop', '-t', '10', CONTAINER], { stdio: 'ignore' });
    try {
      const migration = migrateNotifications(options);
      while (!messages.some((message) => message.includes('trying again'))) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      execFileSync(runtime, ['start', CONTAINER], { stdio: 'ignore' });
      await migration;
    } finally {
      execFileSync(runtime, ['start', CONTAINER], { stdio: 'ignore' });
      delete process.env.NOTIFICATION_STORE_PATH;
    }

    expect((await putObject(bucket, 'in/a')).map((delivery) => delivery.path)).toEqual(['/old-store']);
    expect(fs.existsSync(store)).toBe(false);
    expect(fs.existsSync(`${store}.migrated`)).toBe(true);
    expect(await list(bucket)).toEqual([expect.objectContaining({ verifySsl: true, readOnly: false })]);
    expect((await putObject(odd, 'x')).map((delivery) => delivery.path).sort()).toEqual(
      ['/trailing', '/', '/a%20b', '/?a=1&b=2', '/%C3%A9/%E6%97%A5%E6%9C%AC'].sort(),
    );
  }, 180000);

  describe('a topic changed with the CLI while the rules are open', () => {
    /** What `aws sns create-topic` and `put-bucket-notification-configuration` do */
    const putAgain = async (bucket: string, topicArn: string) => {
      const configuration = { TopicConfigurations: [{ Id: 'cli', TopicArn: topicArn, Events: CREATED as Event[] }] };
      await getS3Config().s3Client.send(
        new PutBucketNotificationConfigurationCommand({ Bucket: bucket, NotificationConfiguration: configuration }),
      );
    };
    const changes = [
      ['endpoint', 'http', {}],
      ['verify-ssl', 'https', { 'verify-ssl': 'false' }],
    ] as const;
    const edits = ['adding an unrelated rule', 'editing that rule'] as const;

    it.each(changes.flatMap((change) => edits.map((edit) => [...change, edit] as const)))(
      'should refuse to save over a changed %s (%s), %s',
      async (what, scheme, more, edit) => {
        const base = scheme === 'http' ? hook : secureHook;
        const name = `it-rev-${what}-${edits.indexOf(edit)}`;
        const bucket = await createBucket(name);
        await putAgain(bucket, await userTopic(name, `${base}/old`));
        const { notifications, revision } = await listNotifications(bucket);
        const stored = await storedXml(bucket);

        const endpoint = what === 'endpoint' ? `${base}/new` : `${base}/old`;
        await putAgain(bucket, await userTopic(name, endpoint, more));
        // The XML does not show the change
        expect(await storedXml(bucket)).toEqual(stored);

        const [rule] = notifications;
        const same = { id: rule.id, endpoint: rule.endpoint!, verifySsl: rule.verifySsl!, events: rule.events };
        const entries =
          edit === 'editing that rule'
            ? [{ ...same, suffix: '.x' }]
            : [same, { id: 'ui', endpoint: `${hook}/ui`, events: CREATED }];
        await expect(saveNotifications(bucket, entries, revision)).rejects.toMatchObject({
          code: 'NotificationsChanged',
        });

        const after = await listNotifications(bucket);
        expect(after.revision).not.toBe(revision);
        expect(after.notifications).toEqual([
          expect.objectContaining({ id: 'cli', endpoint, verifySsl: what === 'endpoint' }),
        ]);
        expect((await putObject(bucket, 'k')).map((delivery) => delivery.path)).toEqual([new URL(endpoint).pathname]);
      },
    );

    it('should keep the revision while nothing changes', async () => {
      const bucket = await createBucket('it-rev-same');
      await putAgain(bucket, await userTopic('it-rev-same', `${hook}/same`, { OpaqueData: 'o' }));
      const { revision } = await listNotifications(bucket);

      await putAgain(bucket, await userTopic('it-rev-same', `${hook}/same`, { OpaqueData: 'o' }));

      expect((await listNotifications(bucket)).revision).toBe(revision);
    });

    it('should add a rule for the endpoint of a deleted S4 topic', async () => {
      const bucket = await createBucket('it-rev-deleted');
      const endpoint = `${hook}/deleted`;
      await saveNotifications(bucket, [{ id: 'first', endpoint, events: CREATED }]);
      const [{ topicArn }] = await list(bucket);
      await getS3Config().snsClient.send(new DeleteTopicCommand({ TopicArn: topicArn }));
      const { revision } = await listNotifications(bucket);

      await saveNotifications(
        bucket,
        [
          { id: 'first', readOnly: true },
          { id: 'second', endpoint, events: CREATED },
        ],
        revision,
      );

      expect(await ids(bucket)).toEqual(['first', 'second']);
    });

    it('should refuse when a recreated topic is changed again during the save', async () => {
      const bucket = await createBucket('it-rev-race');
      const endpoint = `${hook}/race`;
      await saveNotifications(bucket, [{ id: 'first', endpoint, events: CREATED }]);
      const [{ topicArn }] = await list(bucket);
      const { snsClient } = getS3Config();
      await snsClient.send(new DeleteTopicCommand({ TopicArn: topicArn }));
      const { revision } = await listNotifications(bucket);

      // Someone else gets in right after the save has made the topic
      let done = false;
      snsClient.middlewareStack.add(
        (next: any, context: any) => async (args: any) => {
          const result = await next(args);
          if (!done && context.commandName === 'CreateTopicCommand') {
            done = true;
            await userTopic(topicArn.split(':').pop()!, `${hook}/theirs`);
          }
          return result;
        },
        { step: 'initialize', name: 'testRepoint' },
      );
      try {
        const entries = [
          { id: 'first', readOnly: true as const },
          { id: 'second', endpoint, events: CREATED },
        ];
        await expect(saveNotifications(bucket, entries, revision)).rejects.toMatchObject({
          code: 'NotificationsChanged',
        });
      } finally {
        snsClient.middlewareStack.remove('testRepoint');
      }

      expect(done).toBe(true);
      expect(await ids(bucket)).toEqual(['first']);
    });

    it('should not write over an S4 topic that was changed with the CLI', async () => {
      const bucket = await createBucket('it-rev-s4');
      const endpoint = `${hook}/s4-old`;
      await saveNotifications(bucket, [{ id: 'first', endpoint, events: CREATED }]);
      const [{ topicArn }] = await list(bucket);
      await userTopic(topicArn.split(':').pop()!, `${hook}/s4-repointed`);

      const { notifications, revision } = await listNotifications(bucket);
      const [first] = notifications;
      await saveNotifications(
        bucket,
        [
          { id: first.id, endpoint: first.endpoint!, events: first.events },
          { id: 'second', endpoint, events: CREATED },
        ],
        revision,
      );

      expect(await list(bucket)).toEqual([
        expect.objectContaining({ id: 'first', endpoint: `${hook}/s4-repointed`, topicArn }),
        expect.objectContaining({ id: 'second', endpoint, topicArn: `${topicArn}-2` }),
      ]);
    });
  });

  describe('through the API', () => {
    let app: FastifyInstance;

    beforeAll(async () => {
      app = Fastify();
      app.register(notificationsRoutes, { prefix: '/notifications' });
      app.register(bucketsRoutes, { prefix: '/buckets' });
      await app.ready();
    });

    afterAll(async () => {
      await app.close();
    });

    const get = async (bucket: string) => (await app.inject({ method: 'GET', url: `/notifications/${bucket}` })).json();
    const put = async (bucket: string, payload: object) => {
      const response = await app.inject({ method: 'PUT', url: `/notifications/${bucket}`, payload });
      expect([response.statusCode, response.json()]).toEqual([
        200,
        { message: 'Notification configuration updated successfully' },
      ]);
    };
    /** Path and event name of what arrives while `change` runs */
    const eventsOf = async (change: () => Promise<unknown>) => {
      deliveries.length = 0;
      await change();
      return deliveries.map(({ path, record }) => `${path} ${record.eventName} ${record.s3.object.key}`).sort();
    };
    const send = (command: any) => getS3Config().s3Client.send(command);
    const deleteObject = (Bucket: string, Key: string) => () => send(new DeleteObjectCommand({ Bucket, Key }));

    it('should deliver create and delete events over HTTP and HTTPS, with filters', async () => {
      const bucket = await createBucket('it-api-deliver');
      const events = ['s3:ObjectCreated:*', 's3:ObjectRemoved:*'];
      await put(bucket, {
        notifications: [
          { id: 'plain', endpoint: `${hook}/plain`, events, prefix: 'in/', suffix: '.csv' },
          { id: 'secure', endpoint: `${secureHook}/secure`, verifySsl: false, events, suffix: '.csv' },
        ],
      });

      expect((await putObject(bucket, 'in/a.csv')).map(({ record }) => record.eventName)).toEqual([
        's3:ObjectCreated:Put',
        's3:ObjectCreated:Put',
      ]);
      expect(await eventsOf(deleteObject(bucket, 'in/a.csv'))).toEqual([
        '/plain s3:ObjectRemoved:Delete in/a.csv',
        '/secure s3:ObjectRemoved:Delete in/a.csv',
      ]);
      expect((await putObject(bucket, 'in/b.csv')).map(({ path }) => path).sort()).toEqual(['/plain', '/secure']);
      expect((await putObject(bucket, 'out/b.csv')).map(({ path }) => path)).toEqual(['/secure']);
      expect(await putObject(bucket, 'in/b.txt')).toEqual([]);
    });

    it('should name multipart, copy and bulk delete events', async () => {
      const Bucket = await createBucket('it-api-names');
      await put(Bucket, {
        notifications: [
          {
            endpoint: `${hook}/names`,
            events: ['s3:ObjectCreated:CompleteMultipartUpload', 's3:ObjectCreated:Copy', 's3:ObjectRemoved:Delete'],
          },
        ],
      });

      const multipart = async () => {
        const { UploadId } = await send(new CreateMultipartUploadCommand({ Bucket, Key: 'big' }));
        const part = { Bucket, Key: 'big', UploadId, PartNumber: 1 };
        const { ETag } = await send(new UploadPartCommand({ ...part, Body: 'x' }));
        await send(
          new CompleteMultipartUploadCommand({
            Bucket,
            Key: 'big',
            UploadId,
            MultipartUpload: { Parts: [{ ETag, PartNumber: 1 }] },
          }),
        );
      };
      expect(await eventsOf(multipart)).toEqual(['/names s3:ObjectCreated:CompleteMultipartUpload big']);
      expect(
        await eventsOf(() => send(new CopyObjectCommand({ Bucket, Key: 'copy', CopySource: `${Bucket}/big` }))),
      ).toEqual(['/names s3:ObjectCreated:Copy copy']);
      expect(
        await eventsOf(() =>
          send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key: 'big' }, { Key: 'copy' }] } })),
        ),
      ).toEqual(['/names s3:ObjectRemoved:Delete big', '/names s3:ObjectRemoved:Delete copy']);
    });

    it('should deliver to endpoints given with spaces and non-ASCII characters', async () => {
      const bucket = await createBucket('it-api-urls');
      await put(bucket, {
        notifications: [
          { endpoint: `${hook}/a b/é `, events: CREATED },
          { endpoint: `${hook}?q=1`, events: CREATED },
        ],
      });

      expect((await putObject(bucket, 'x')).map((delivery) => delivery.path).sort()).toEqual([
        '/?q=1',
        '/a%20b/%C3%A9',
      ]);
    });

    it('should edit and delete without touching a rule made with another tool', async () => {
      const bucket = await createBucket('it-api-edit');
      const topic = await userTopic('it-api-cli', `${hook}/cli`);
      await getS3Config().s3Client.send(
        new PutBucketNotificationConfigurationCommand({
          Bucket: bucket,
          NotificationConfiguration: {
            TopicConfigurations: [{ Id: 'cli', TopicArn: topic, Events: ['s3:ObjectCreated:Put'] }],
          },
        }),
      );
      const before = (await storedXml(bucket)).cli;
      const paths = async (key: string) => (await putObject(bucket, key)).map(({ path }) => path).sort();

      // What a client does: add to what it got
      const listed = await get(bucket);
      await put(bucket, {
        ...listed,
        notifications: [...listed.notifications, { id: 'ui', endpoint: `${hook}/old`, events: CREATED }],
      });
      expect(await paths('1')).toEqual(['/cli', '/old']);

      const current = await get(bucket);
      await put(bucket, current);
      expect(await get(bucket)).toEqual(current);

      await put(bucket, {
        ...current,
        notifications: current.notifications.map((rule: StoredNotification) =>
          rule.id === 'ui' ? { ...rule, endpoint: `${hook}/new` } : rule,
        ),
      });
      expect(await paths('2')).toEqual(['/cli', '/new']);

      const response = await app.inject({ method: 'DELETE', url: `/notifications/${bucket}/ui` });
      expect(response.statusCode).toBe(200);
      expect(await paths('3')).toEqual(['/cli']);
      expect(await storedXml(bucket)).toEqual({ cli: before });
    });

    it('should find no rules in a bucket that was deleted and created again', async () => {
      const bucket = await createBucket('it-api-again');
      await put(bucket, { notifications: [{ endpoint: `${hook}/gone`, events: CREATED }] });

      expect((await app.inject({ method: 'DELETE', url: `/buckets/${bucket}` })).statusCode).toBe(200);
      const missing = await app.inject({ method: 'GET', url: `/notifications/${bucket}` });
      expect(missing.json()).toEqual({ error: 'NoSuchBucket', message: expect.any(String) });
      await createBucket(bucket);

      expect((await get(bucket)).notifications).toEqual([]);
      expect(await putObject(bucket, 'a')).toEqual([]);
    });
  });
});
