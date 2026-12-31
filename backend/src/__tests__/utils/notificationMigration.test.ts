import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as config from '../../utils/config';
import { Logger } from '../../utils/logger';
import { MIGRATION_DELAYS_MS, migrateNotifications } from '../../utils/notificationMigration';
import { topicNameFor } from '../../utils/rgwNotifications';
import { FakeRequest, FakeRgw } from './fakeRgw';

const HOOK = 'http://hooks.example.com/secret-path';
const SECURE = 'https://hooks.example.com/b?token=secret-query';
const CREATED = ['s3:ObjectCreated:*'];
const REMOVED = ['s3:ObjectRemoved:*'];

const rgw = new FakeRgw();
let directory: string;
let store: string;
let lines: { level: string; text: string }[];

const record =
  (level: string) =>
  (text: unknown): void => {
    lines.push({ level, text: String(text) });
  };
const logger = {
  debug: record('debug'),
  info: record('info'),
  warn: record('warn'),
  error: record('error'),
} as Logger;

const logged = (level: string) => lines.filter((line) => line.level === level).map((line) => line.text);

const writeStore = (content: unknown) =>
  fs.writeFile(store, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));
const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );
const isMigrated = async () => !(await exists(store)) && (await exists(`${store}.migrated`));

const idFor = (bucket: string, entry: unknown) =>
  createHash('sha256')
    .update(JSON.stringify([bucket, entry]))
    .digest('hex')
    .slice(0, 8);

const migrate = (passes = 1) => migrateNotifications({ logger, delaysMs: new Array(passes - 1).fill(1) });

const storedIds = (bucket: string) => rgw.rules(bucket).map((rule) => rule.id);
const endpointsOf = (bucket: string) =>
  rgw
    .rules(bucket)
    .map((rule) => rgw.topics.get(rule.topicArn.split(':').pop()!)!.endpoint)
    .sort();
const puts = () => rgw.requests.filter(({ op }) => op === 'PutConfig');

describe('notification migration', () => {
  const originalPath = process.env.NOTIFICATION_STORE_PATH;

  beforeAll(async () => {
    await rgw.start();
    config.updateProxyConfig('', '');
    config.updateS3Config('key', 'secret', 'us-east-1', rgw.url, '');
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 's4-migration-'));
    store = path.join(directory, 'notifications.json');
    process.env.NOTIFICATION_STORE_PATH = store;
  });

  afterAll(async () => {
    if (originalPath === undefined) {
      delete process.env.NOTIFICATION_STORE_PATH;
    } else {
      process.env.NOTIFICATION_STORE_PATH = originalPath;
    }
    await rgw.stop();
    await fs.rm(directory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    for (const file of [store, `${store}.migrated`, `${store}.tmp`, `${store}.migrated.tmp`]) {
      await fs.rm(file, { recursive: true, force: true });
    }
    lines = [];
    rgw.reset();
    rgw.buckets.set('one', []);
    rgw.buckets.set('two', []);
    // The fake listens on a random port; the real rule is tested with config.ts
    jest.spyOn(config, 'isLocalRgwEndpoint').mockReturnValue(true);
  });

  afterEach(() => {
    expect(rgw.violations).toEqual([]);
    // Paths and queries can carry secrets
    expect(lines.map((line) => line.text).join('\n')).not.toMatch(/secret-|user:password/);
    jest.restoreAllMocks();
  });

  it('should wait 2 seconds, doubling to 30, for at most 20 passes', () => {
    expect(MIGRATION_DELAYS_MS.slice(0, 6)).toEqual([2000, 4000, 8000, 16000, 30000, 30000]);
    expect(MIGRATION_DELAYS_MS).toHaveLength(19);
  });

  it('should do nothing and say nothing without a file', async () => {
    await migrate();

    expect(rgw.requests).toEqual([]);
    expect(lines).toEqual([]);
  });

  it.each([
    ['invalid JSON', `{"buckets": {"one": [{"endpoint": "${HOOK}"`],
    ['a list', '[]'],
    ['null', 'null'],
    ['an object without buckets', JSON.stringify({ one: [{ endpoint: HOOK, events: CREATED }] })],
  ])('should keep a file holding %s', async (_name, content) => {
    await writeStore(content);

    await migrate();

    expect(await fs.readFile(store, 'utf8')).toBe(content);
    expect(logged('error')).toEqual([expect.stringContaining('is not a notification store')]);
    expect(rgw.requests).toEqual([]);
  });

  it('should import every rule, keep the existing ones and rename the file', async () => {
    const first = { id: 'a1111111-old', endpoint: HOOK, events: CREATED, prefix: 'in/', suffix: '.csv' };
    const second = { id: 'b2222222-old', endpoint: SECURE, events: [...CREATED, ...REMOVED], prefix: '', suffix: '' };
    const third = { endpoint: HOOK, events: REMOVED };
    rgw.addRule('one', 'cli', rgw.addTopic('mine', 'http://mine.example.com/'));
    await writeStore({ buckets: { one: [first, second], two: [third] } });
    const content = await fs.readFile(store, 'utf8');

    await migrate();

    expect(storedIds('one').sort()).toEqual(['cli', idFor('one', first), idFor('one', second)].sort());
    expect(rgw.rules('one').find((rule) => rule.id === idFor('one', first))).toMatchObject({
      topicArn: `arn:aws:sns:default::${topicNameFor(HOOK)}`,
      events: CREATED,
      filter: expect.stringContaining('<Value>in/</Value>'),
    });
    // Certificates are verified, as they were before
    expect(rgw.topics.get(topicNameFor(SECURE))!.args).toBe('');
    expect(storedIds('two')).toEqual([idFor('two', third)]);
    expect(await isMigrated()).toBe(true);
    expect(await fs.readFile(`${store}.migrated`, 'utf8')).toBe(content);
    expect(logged('error')).toEqual([]);
    expect(logged('info')).toEqual([expect.stringContaining('3 imported, 0 already present')]);
  });

  it('should add nothing when run again, and overwrite an older .migrated file', async () => {
    const buckets = { one: [{ id: 'old', endpoint: HOOK, events: CREATED }] };
    await writeStore({ buckets });
    await migrate();
    await migrate();
    expect(puts()).toHaveLength(1);

    // The same file again, as after a stop between import and rename
    await writeStore({ buckets });
    await fs.writeFile(`${store}.migrated`, 'older');
    await migrate();

    expect(puts()).toHaveLength(1);
    expect(rgw.rules('one')).toHaveLength(1);
    expect(await isMigrated()).toBe(true);
    expect(await fs.readFile(`${store}.migrated`, 'utf8')).not.toBe('older');
    expect(logged('info').pop()).toContain('0 imported, 1 already present');
  });

  it('should wait until RGW answers', async () => {
    await writeStore({ buckets: { one: [{ endpoint: HOOK, events: CREATED }] } });
    let refusals = 3;
    rgw.hook = () => (refusals-- > 0 ? { status: 403, code: 'InvalidAccessKeyId' } : undefined);

    await migrate(5);

    expect(rgw.rules('one')).toHaveLength(1);
    expect(await isMigrated()).toBe(true);
    expect(logged('info').filter((text) => text.includes('trying again'))).toHaveLength(3);
    expect(logged('error')).toEqual([]);
  });

  it('should leave the file after a server error, and finish at the next start', async () => {
    const failing = { id: 'old-1', endpoint: HOOK, events: CREATED };
    const working = { id: 'old-2', endpoint: SECURE, events: CREATED };
    await writeStore({ buckets: { one: [failing], two: [working] } });
    rgw.hook = (request: FakeRequest) =>
      request.op === 'PutConfig' && request.bucket === 'one' ? { status: 500, code: 'UnknownError' } : undefined;

    await migrate(3);

    expect(await readJson(store)).toEqual({ buckets: { one: [failing] }, partial: true });
    expect(await readJson(`${store}.migrated`)).toEqual({ buckets: { one: [failing], two: [working] } });
    expect(rgw.rules('one')).toEqual([]);
    expect(storedIds('two')).toEqual([idFor('two', working)]);
    // What was stored is not sent again by later passes
    expect(puts().filter((request) => request.bucket === 'two')).toHaveLength(1);
    expect(logged('error')).toEqual([
      expect.stringMatching(
        /bucket "one", old ID "old-1", endpoint http:\/\/hooks\.example\.com.*UnknownError \(HTTP 500\)/,
      ),
      expect.stringContaining('giving up with 1'),
    ]);

    rgw.hook = undefined;
    await migrate();

    expect(storedIds('one')).toEqual([idFor('one', failing)]);
    expect(rgw.rules('two')).toHaveLength(1);
    expect(await isMigrated()).toBe(true);
  });

  describe('when entries are left over', () => {
    const failing = { id: 'old-fail', endpoint: HOOK, events: CREATED };
    const working = { id: 'old-ok', endpoint: SECURE, events: CREATED };
    const refused = { id: 'old-refused', endpoint: HOOK, events: [] as string[] };
    const orphan = { id: 'old-orphan', endpoint: HOOK, events: CREATED };
    const content = { buckets: { one: [failing], two: [working, refused], gone: [orphan] } };
    const left = { buckets: { one: [failing] }, partial: true };
    /** What a full bucket answers on XFS */
    const failOne = () => {
      rgw.hook = (request) =>
        request.op === 'PutConfig' && request.bucket === 'one' ? { status: 500, code: 'UnknownError' } : undefined;
    };

    beforeEach(async () => {
      await writeStore(content);
      failOne();
    });

    it('should never look at a done entry again, nor bring back a deleted rule', async () => {
      const original = await fs.readFile(store);
      await migrate(2);
      expect(storedIds('two')).toEqual([idFor('two', working)]);

      // The user removes the imported rule, and the server restarts, more than once
      rgw.buckets.set('two', []);
      lines = [];
      rgw.requests = [];
      await migrate(2);
      await migrate(2);

      expect(rgw.rules('two')).toEqual([]);
      expect(rgw.requests.filter((request) => request.bucket && request.bucket !== 'one')).toEqual([]);
      expect(lines.map((line) => line.text).join('\n')).not.toMatch(/old-ok|old-refused|old-orphan/);
      expect(await readJson(store)).toEqual(left);
      expect(await fs.readFile(`${store}.migrated`)).toEqual(original);

      rgw.hook = undefined;
      await migrate();

      expect(storedIds('one')).toEqual([idFor('one', failing)]);
      expect(rgw.rules('two')).toEqual([]);
      expect(await exists(store)).toBe(false);
      expect(await fs.readFile(`${store}.migrated`)).toEqual(original);
    });

    it('should replace the backup of an earlier upgrade, once', async () => {
      const original = await fs.readFile(store);
      await fs.writeFile(`${store}.migrated`, 'from an earlier upgrade');

      await migrate(2);
      await migrate(2);

      expect(await fs.readFile(`${store}.migrated`)).toEqual(original);
    });

    it('should update the file again when more entries are done later', async () => {
      const second = { id: 'old-second', endpoint: SECURE, events: REMOVED };
      await writeStore({ buckets: { one: [failing], two: [second] } });
      const original = await fs.readFile(store);
      let refusals = 1;
      rgw.hook = (request) => {
        if (request.op === 'PutConfig' && request.bucket === 'one') {
          return { status: 500, code: 'UnknownError' };
        }
        return request.bucket === 'two' && refusals-- > 0 ? { status: 403, code: 'AccessDenied' } : undefined;
      };

      await migrate(3);

      expect(await readJson(store)).toEqual(left);
      expect(await fs.readFile(`${store}.migrated`)).toEqual(original);
    });

    it('should keep every entry if the backup cannot be written', async () => {
      const original = await fs.readFile(store);
      await fs.mkdir(path.join(`${store}.migrated`, 'occupied'), { recursive: true });

      await expect(migrate(3)).resolves.toBeUndefined();

      expect(await fs.readFile(store)).toEqual(original);
      expect(await exists(`${store}.migrated.tmp`)).toBe(false);
      expect(logged('error').filter((text) => text.includes('cannot update'))).toHaveLength(1);
      expect(rgw.rules('two')).toHaveLength(1);
    });

    it('should keep every entry if the file cannot be rewritten, and try again', async () => {
      const original = await fs.readFile(store);
      await fs.mkdir(`${store}.tmp`);

      await migrate(2);

      expect(await fs.readFile(store)).toEqual(original);
      expect(await fs.readFile(`${store}.migrated`)).toEqual(original);
      expect(logged('error').filter((text) => text.includes('cannot update'))).toHaveLength(1);

      // The obstacle goes away between two passes
      let attempts = 0;
      rgw.hook = async (request) => {
        if (request.op === 'PutConfig' && request.bucket === 'one') {
          if (attempts++ > 0) {
            await fs.rm(`${store}.tmp`, { recursive: true, force: true });
          }
          return { status: 403, code: 'AccessDenied' };
        }
      };
      await migrate(3);

      expect(await readJson(store)).toEqual(left);
      expect(await fs.readFile(`${store}.migrated`)).toEqual(original);
    });

    it('should recover from a stop between the backup and the rewrite', async () => {
      const original = await fs.readFile(store);
      await fs.writeFile(`${store}.migrated`, original);
      await fs.writeFile(`${store}.tmp`, '{"buck');

      await migrate(2);

      expect(await readJson(store)).toEqual(left);
      expect(await fs.readFile(`${store}.migrated`)).toEqual(original);
      expect(await exists(`${store}.tmp`)).toBe(false);
    });
  });

  it('should not add a rule twice if it was stored although reported as failed', async () => {
    await writeStore({ buckets: { one: [{ endpoint: HOOK, events: CREATED }] } });
    rgw.hook = (request) =>
      request.op === 'PutConfig' ? { status: 403, code: 'AccessDenied', applied: true } : undefined;

    await migrate(2);

    expect(rgw.rules('one')).toHaveLength(1);
    expect(await isMigrated()).toBe(true);
  });

  it('should skip the entries of a bucket that no longer exists', async () => {
    await writeStore({
      buckets: {
        gone: [
          { id: 'old-1', endpoint: HOOK, events: CREATED },
          { id: 'old-2', endpoint: HOOK, events: REMOVED },
        ],
        one: [{ endpoint: HOOK, events: CREATED }],
      },
    });

    await migrate();

    expect(rgw.rules('one')).toHaveLength(1);
    expect(await isMigrated()).toBe(true);
    expect(logged('warn')).toEqual([
      expect.stringContaining('bucket "gone", old ID "old-1"'),
      expect.stringContaining('bucket "gone", old ID "old-2"'),
    ]);
  });

  it('should import endpoints as the former client sent them', async () => {
    const endpoints = [
      'http://hooks.example.com/hook ',
      'http://hooks.example.com ',
      'http://hooks.example.com/a b',
      'http://hooks.example.com?a=1&b=2',
      'http://hooks.example.com/é/日本',
      'http://@hooks.example.com/empty-user',
    ];
    const entries = endpoints.map((endpoint) => ({ endpoint, events: CREATED }));
    await writeStore({ buckets: { one: entries } });

    await migrate();

    expect(logged('error')).toEqual([]);
    expect(endpointsOf('one')).toEqual(endpoints.map((endpoint) => new URL(endpoint).href).sort());
    // The ID comes from the entry as it was in the file
    expect(storedIds('one').sort()).toEqual(entries.map((entry) => idFor('one', entry)).sort());
  });

  it('should check credentials and length on the URL that would be stored', async () => {
    // Short enough as text, too long once encoded
    const long = `http://hooks.example.com/${'é'.repeat(100)}`;
    await writeStore({
      buckets: {
        one: [
          { id: 'long', endpoint: long, events: CREATED },
          { id: 'user', endpoint: ' http://user:password@hooks.example.com/x', events: CREATED },
        ],
      },
    });

    await migrate();

    expect(logged('error')).toEqual([
      expect.stringContaining('EndpointTooLong'),
      expect.stringContaining('EndpointCredentialsNotSupported'),
    ]);
    expect(rgw.writes()).toEqual([]);
  });

  it('should try again after a 400 that is not about the entry', async () => {
    await writeStore({ buckets: { one: [{ endpoint: HOOK, events: CREATED }] } });
    // What RGW answers to every request made with a malformed access key
    let refusals = 2;
    rgw.hook = () => (refusals-- > 0 ? { status: 400, code: 'InvalidArgument' } : undefined);

    await migrate(5);

    expect(logged('error')).toEqual([]);
    expect(rgw.rules('one')).toHaveLength(1);
    expect(await isMigrated()).toBe(true);
  });

  it('should keep the mode of the file in the backup and the rewritten file', async () => {
    const modeOf = async (file: string) => (await fs.stat(file)).mode & 0o777;
    const entries = {
      one: [{ endpoint: HOOK, events: CREATED }],
      two: [{ endpoint: HOOK, events: CREATED }],
    };
    rgw.hook = (request) => (request.bucket === 'one' ? { status: 403, code: 'AccessDenied' } : undefined);
    for (const mode of [0o600, 0o640, 0o666]) {
      await writeStore({ buckets: entries });
      await fs.chmod(store, mode);
      // Left by an earlier run, with another mode
      await fs.writeFile(`${store}.tmp`, 'stale', { mode: 0o604 });
      await fs.writeFile(`${store}.migrated.tmp`, 'stale', { mode: 0o604 });

      await migrate(2);

      expect(await readJson(store)).toMatchObject({ partial: true });
      expect([await modeOf(store), await modeOf(`${store}.migrated`)]).toEqual([mode, mode]);
    }
  });

  it('should report entries that can never be imported, and import the rest', async () => {
    const good = { id: 'good', endpoint: HOOK, events: CREATED };
    const long = `http://hooks.example.com/secret-${'x'.repeat(520)}`;
    await writeStore({
      buckets: {
        one: [
          { id: 'credentials', endpoint: 'http://user:password@hooks.example.com/x', events: CREATED },
          { id: 'long', endpoint: long, events: CREATED },
          { id: 'lossy', endpoint: HOOK, events: ['s3:ObjectLifecycle:Expiration:AbortMultipartUpload'] },
          { id: 'malformed', endpoint: 'http://[::1]/secret-x', events: CREATED },
          { id: 'unknown-event', endpoint: HOOK, events: ['s3:Bogus'] },
          good,
        ],
      },
    });

    await migrate(3);

    expect(storedIds('one')).toEqual([idFor('one', good)]);
    expect(await isMigrated()).toBe(true);
    const errors = logged('error');
    expect(errors).toEqual(
      [
        ['credentials', 'EndpointCredentialsNotSupported'],
        ['long', 'EndpointTooLong'],
        ['lossy', 'UnsupportedEvent'],
        ['malformed', 'InvalidArgument'],
        ['unknown-event', 'InvalidArgument'],
      ].map(([id, reason]) => expect.stringMatching(new RegExp(`bucket "one", old ID "${id}".*${reason}`))),
    );
    errors.forEach((text) => expect(text).toContain(`stays in ${store}.migrated`));
    expect(logged('info')).toEqual([expect.stringContaining('1 imported, 0 already present')]);
  });

  it('should import in file order what fits in a bucket, and name the rest', async () => {
    const entries = [1, 2, 3, 4].map((i) => ({ id: `old-${i}`, endpoint: `${HOOK}/${i}`, events: CREATED }));
    await writeStore({ buckets: { one: entries, two: [entries[0]] } });
    rgw.capacity = 250;

    await migrate(3);

    const fitting = rgw.rules('one').length;
    expect(fitting).toBeGreaterThan(0);
    expect(fitting).toBeLessThan(4);
    expect(endpointsOf('one')).toEqual(entries.slice(0, fitting).map((entry) => entry.endpoint));
    expect(rgw.rules('two')).toHaveLength(1);
    expect(logged('error')).toEqual(
      entries.slice(fitting).map(({ id }) => expect.stringMatching(new RegExp(`"${id}".*NotificationLimitReached`))),
    );
    expect(await isMigrated()).toBe(true);
  });

  it('should not let odd entries stop the others', async () => {
    const numbers = { id: 7, endpoint: HOOK, events: CREATED, prefix: 12, suffix: 0, extra: true };
    const good = { endpoint: SECURE, events: CREATED };
    await writeStore({
      buckets: {
        one: [
          null,
          'text',
          { id: 'no-endpoint', events: CREATED },
          { id: 'ftp', endpoint: 'ftp://hooks.example.com/secret-x', events: CREATED },
          { id: 'no-events', endpoint: HOOK },
          { id: 'empty-events', endpoint: HOOK, events: [] },
          { id: 'odd-events', endpoint: HOOK, events: [1] },
          { id: 'odd-prefix', endpoint: HOOK, events: CREATED, prefix: { a: 1 } },
          numbers,
        ],
        broken: { endpoint: HOOK },
        '': [good],
        '..': [good],
        Upper_Case: [good],
        ['x'.repeat(300)]: [good],
        two: [good],
      },
    });

    await migrate();

    expect(storedIds('one')).toEqual([idFor('one', numbers)]);
    expect(rgw.rules('one')[0].filter).toContain('<Value>12</Value>');
    expect(rgw.rules('one')[0].filter).not.toContain('suffix');
    expect(storedIds('two')).toEqual([idFor('two', good)]);
    expect(logged('error')).toHaveLength(13);
    expect(rgw.requests.filter(({ bucket }) => bucket && bucket !== 'one' && bucket !== 'two')).toEqual([]);
    expect(await isMigrated()).toBe(true);
  });

  it('should rename a file without any notifications', async () => {
    await writeStore({ buckets: {} });

    await migrate();

    expect(rgw.requests).toEqual([]);
    expect(await isMigrated()).toBe(true);
  });

  it('should leave the file while connected to an external server', async () => {
    jest.restoreAllMocks();
    await writeStore({ buckets: { one: [{ endpoint: HOOK, events: CREATED }] } });

    await migrate(3);

    expect(rgw.requests).toEqual([]);
    expect(await exists(store)).toBe(true);
    expect(logged('warn')).toEqual([expect.stringContaining('not connected to the built-in storage engine')]);
    expect(logged('warn')[0]).toContain('runs at the next start that uses the built-in engine');
  });

  it('should stop retrying when the settings move to an external server', async () => {
    await writeStore({ buckets: { one: [{ endpoint: HOOK, events: CREATED }] } });
    jest.spyOn(config, 'isLocalRgwEndpoint').mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    rgw.hook = () => ({ status: 403, code: 'AccessDenied' });

    await migrate(5);

    expect(rgw.requests).toHaveLength(1);
    expect(await exists(store)).toBe(true);
  });

  it('should not throw if the file cannot be read', async () => {
    await fs.mkdir(store);

    await expect(migrate()).resolves.toBeUndefined();

    expect(logged('error')).toEqual([expect.stringContaining('cannot read')]);
  });

  it('should not throw if the file cannot be renamed', async () => {
    await writeStore({ buckets: { one: [{ endpoint: HOOK, events: CREATED }] } });
    await fs.mkdir(path.join(`${store}.migrated`, 'occupied'), { recursive: true });

    await expect(migrate()).resolves.toBeUndefined();

    expect(rgw.rules('one')).toHaveLength(1);
    expect(logged('error')).toEqual([expect.stringContaining('cannot rename')]);
  });

  it('should not throw on an unforeseen error', async () => {
    await writeStore({ buckets: {} });
    jest.spyOn(config, 'isLocalRgwEndpoint').mockImplementation(() => {
      throw new Error('boom');
    });

    await expect(migrate()).resolves.toBeUndefined();

    expect(logged('error')).toEqual([expect.stringContaining('Notification migration failed')]);
  });
});
