import crypto from 'crypto';
import { FastifyReply } from 'fastify';
import { PutBucketNotificationConfigurationCommand } from '@aws-sdk/client-s3';
import { CreateTopicCommand, GetTopicAttributesCommand } from '@aws-sdk/client-sns';
import * as config from '../../utils/config';
import { handleS3Error } from '../../utils/errorHandler';
import {
  deleteNotification,
  importNotification,
  listNotifications,
  NotificationError,
  restoreSettings,
  saveNotifications,
  topicNameFor,
} from '../../utils/rgwNotifications';
import { NotificationSaveEntry, StoredNotification } from '../../types';
import { FakeFailure, FakeRequest, FakeRgw } from './fakeRgw';

const BUCKET = 'my-bucket';
const HOOK = 'http://hooks.example.com/a';
const OTHER = 'https://hooks.example.com/b';
const CREATED = ['s3:ObjectCreated:*'];

const key = (name: string, value: string) =>
  `<S3Key><FilterRule><Name>${name}</Name><Value>${value}</Value></FilterRule></S3Key>`;

const rgw = new FakeRgw();

/** Store a rule that points at an S4 topic, as S4 would have written it */
const addS4Rule = (id: string, endpoint: string, extra: Parameters<FakeRgw['addRule']>[3] = {}, verifySsl = true) => {
  const args = verifySsl ? '' : 'verify-ssl=false';
  const arn = rgw.addTopic(topicNameFor(endpoint, verifySsl), endpoint, args);
  rgw.addRule(BUCKET, id, arn, extra);
  return arn;
};

/** The same rule as a client would send it back */
const asInput = ({ id, endpoint, verifySsl, events, prefix, suffix, readOnly }: StoredNotification) =>
  (readOnly
    ? { id, readOnly }
    : { id, endpoint: endpoint!, verifySsl: verifySsl!, events, prefix, suffix }) as NotificationSaveEntry;

const list = async () => (await listNotifications(BUCKET)).notifications;
const byId = async (id: string) => (await list()).find((rule) => rule.id === id)!;

const describeRequest = ({ op, id, rules, topic }: FakeRequest): string => {
  if (op === 'PutConfig') {
    return `PUT ${rules!.map((rule) => rule.id).join(',')}`;
  }
  return op === 'DeleteNotification' ? `DELETE ${id}` : `${op} ${topic}`;
};
const writes = () => rgw.writes().map(describeRequest);

/** Fail the matching requests */
const failWhen = (matches: (request: FakeRequest) => boolean, failure: FakeFailure) => {
  rgw.hook = (request) => (matches(request) ? failure : undefined);
};

const BAD_REQUEST = { status: 400, code: 'InvalidArgument' };

describe('rgwNotifications', () => {
  const { pausesMs } = restoreSettings;

  beforeAll(async () => {
    await rgw.start();
    config.updateProxyConfig('', '');
    config.updateS3Config('key', 'secret', 'us-east-1', rgw.url, '');
  });

  afterAll(async () => {
    restoreSettings.pausesMs = pausesMs;
    await rgw.stop();
  });

  beforeEach(() => {
    restoreSettings.pausesMs = pausesMs.map(() => 0);
    rgw.reset();
    rgw.buckets.set(BUCKET, []);
    // The fake listens on a random port; the real rule is tested with config.ts
    jest.spyOn(config, 'isLocalRgwEndpoint').mockReturnValue(true);
  });

  afterEach(() => {
    expect(rgw.violations).toEqual([]);
    jest.restoreAllMocks();
  });

  describe('topicNameFor', () => {
    const hash = (text: string) => `s4-${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}`;

    it('should derive the name from the certificate setting and the exact endpoint', () => {
      expect(topicNameFor(OTHER)).toBe(hash(`true\n${OTHER}`));
      expect(topicNameFor(OTHER, false)).toBe(hash(`false\n${OTHER}`));
      expect(topicNameFor(`${OTHER}/`)).not.toBe(topicNameFor(OTHER));
    });

    it('should ignore the certificate setting for http', () => {
      expect(topicNameFor(HOOK, false)).toBe(topicNameFor(HOOK, true));
      expect(topicNameFor('HTTP://x', false)).toBe(topicNameFor('HTTP://x', true));
    });
  });

  describe('external S3 server', () => {
    it.each([
      ['list', () => listNotifications(BUCKET)],
      ['save', () => saveNotifications(BUCKET, [])],
      ['delete', () => deleteNotification(BUCKET, 'a')],
      ['import', () => importNotification(BUCKET, { id: 'a', endpoint: HOOK, events: CREATED })],
    ])('should refuse to %s without sending a request', async (_name, operation) => {
      jest.restoreAllMocks();

      await expect(operation()).rejects.toMatchObject({ code: 'NotificationsNotSupported', statusCode: 501 });
      expect(rgw.requests).toEqual([]);
    });
  });

  describe('listNotifications', () => {
    it('should describe editable rules and return a revision of the raw XML', async () => {
      const arn = addS4Rule('a', OTHER, {
        events: ['s3:ObjectCreated:Put'],
        filter:
          '<S3Key><FilterRule><Name>prefix</Name><Value>in/&amp;&lt;x&gt;</Value></FilterRule>' +
          '<FilterRule><Name>suffix</Name><Value>.csv</Value></FilterRule></S3Key>',
      });
      addS4Rule('b', HOOK);

      const { notifications, revision } = await listNotifications(BUCKET);

      expect(notifications).toEqual([
        {
          id: 'a',
          topicArn: arn,
          endpoint: OTHER,
          verifySsl: true,
          events: ['s3:ObjectCreated:Put'],
          prefix: 'in/&<x>',
          suffix: '.csv',
          readOnly: false,
        },
        {
          id: 'b',
          topicArn: expect.any(String),
          endpoint: HOOK,
          verifySsl: true,
          events: CREATED,
          readOnly: false,
        },
      ]);
      expect(revision).toMatch(/^[0-9a-f]{32}$/);
      expect((await listNotifications(BUCKET)).revision).toBe(revision);
      addS4Rule('c', HOOK);
      expect((await listNotifications(BUCKET)).revision).not.toBe(revision);
    });

    it('should return an empty list', async () => {
      expect(await list()).toEqual([]);
    });

    it('should look up each topic once', async () => {
      addS4Rule('a', HOOK);
      addS4Rule('b', HOOK);

      await list();

      expect(rgw.requests.filter(({ op }) => op === 'GetTopicAttributes')).toHaveLength(1);
    });

    it.each([
      ['a regex filter', key('regex', '.*log$')],
      [
        'a metadata filter',
        '<S3Metadata><FilterRule><Name>x-amz-meta-c</Name><Value>r</Value></FilterRule></S3Metadata>',
      ],
      ['a tag filter', '<S3Tags><FilterRule><Name>t</Name><Value>v</Value></FilterRule></S3Tags>'],
      ['a tag filter next to a prefix', `${key('prefix', 'p/')}<S3Tags></S3Tags>`],
    ])('should mark a rule with %s as read-only', async (_name, filter) => {
      addS4Rule('a', HOOK, { filter });

      expect(await byId('a')).toMatchObject({ readOnly: true, readOnlyReasons: ['filter'] });
    });

    it('should not mistake escaped text for a filter element', async () => {
      addS4Rule('<S3Tags>', HOOK, { filter: key('prefix', '&lt;S3Metadata&gt;') });

      expect(await byId('<S3Tags>')).toMatchObject({ prefix: '<S3Metadata>', readOnly: false });
    });

    it.each(['kafka://broker:9092', 'amqp://broker:5672', 'ftp://x/y', ''])(
      'should mark the endpoint "%s" as read-only',
      async (endpoint) => {
        rgw.addRule(BUCKET, 'a', rgw.addTopic('mine', endpoint));

        expect(await byId('a')).toMatchObject({
          endpoint,
          verifySsl: true,
          readOnly: true,
          readOnlyReasons: ['endpoint'],
        });
      },
    );

    it('should accept the http and https schemes in any letter case', async () => {
      rgw.addRule(BUCKET, 'a', rgw.addTopic('mine', 'HTTPS://x/y'));

      expect(await byId('a')).toMatchObject({ readOnly: false });
    });

    it.each([
      ['an extra argument', 'cloudevents=true', ''],
      ['opaque data', '', 'zz'],
    ])('should mark a topic with %s as read-only', async (_name, args, opaqueData) => {
      rgw.addRule(BUCKET, 'a', rgw.addTopic('mine', HOOK, args, opaqueData));

      expect(await byId('a')).toMatchObject({ readOnly: true, readOnlyReasons: ['topicSettings'] });
    });

    it('should mark a rule whose topic is gone as read-only with an unknown endpoint', async () => {
      rgw.addRule(BUCKET, 'a', 'arn:aws:sns:default::gone');

      expect(await byId('a')).toMatchObject({
        endpoint: null,
        verifySsl: null,
        readOnly: true,
        readOnlyReasons: ['topicUnavailable'],
      });
    });

    it('should fail, not mark rules read-only, when the topic lookup gets a server error', async () => {
      addS4Rule('a', HOOK);
      failWhen(({ op }) => op === 'GetTopicAttributes', { status: 500, code: 'InternalError' });

      await expect(list()).rejects.toMatchObject({ $metadata: { httpStatusCode: 500 } });
    });

    it('should mark every rule sharing an ID as read-only and report all reasons', async () => {
      addS4Rule('a', HOOK, { filter: key('regex', 'x') });
      rgw.addRule(BUCKET, 'a', rgw.addTopic('mine', 'kafka://b'));

      const rules = await list();

      expect(rules.map((rule) => rule.readOnlyReasons).sort()).toEqual([
        ['endpoint', 'duplicateId'],
        ['filter', 'duplicateId'],
      ]);
    });

    it.each([
      ['false', false],
      ['False', false],
      ['FALSE', false],
      ['0', true],
      ['no', true],
      ['', true],
      ['true', true],
    ])('should read verify-ssl=%s as %s', async (value, expected) => {
      rgw.addRule(BUCKET, 'a', rgw.addTopic('mine', OTHER, `verify-ssl=${value}`));

      expect(await byId('a')).toMatchObject({ verifySsl: expected, readOnly: false });
    });

    it('should report verifySsl true for http endpoints', async () => {
      rgw.addRule(BUCKET, 'a', rgw.addTopic('mine', HOOK, 'verify-ssl=false'));

      expect((await byId('a')).verifySsl).toBe(true);
    });

    it('should pass on NoSuchBucket', async () => {
      await expect(listNotifications('missing')).rejects.toMatchObject({
        name: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      });
    });
  });

  describe('saveNotifications', () => {
    it('should create a topic and a rule, and assign an ID', async () => {
      await saveNotifications(BUCKET, [{ endpoint: OTHER, verifySsl: false, events: CREATED, prefix: 'p/' }]);

      const [rule] = await list();
      expect(rule.id).toMatch(/^[0-9a-f]{8}$/);
      expect(rule).toMatchObject({ endpoint: OTHER, verifySsl: false, prefix: 'p/', readOnly: false });
      expect(writes()).toEqual([`CreateTopic ${topicNameFor(OTHER, false)}`, `PUT ${rule.id}`]);
      expect(rgw.writes()[0].attributes).toEqual({ 'push-endpoint': OTHER, 'verify-ssl': 'false' });
    });

    it('should not reuse an ID taken by a stored rule or by the request', async () => {
      addS4Rule('11111111', HOOK);
      const next = ['11111111', '22222222', '33333333', '33333333', '44444444'];
      jest.spyOn(crypto, 'randomUUID').mockImplementation(() => `${next.shift()!}-0000-4000-8000-000000000000`);

      await saveNotifications(BUCKET, [
        { id: '11111111', endpoint: HOOK, events: CREATED },
        { endpoint: HOOK, events: CREATED },
        { id: '22222222', endpoint: HOOK, events: CREATED },
        { endpoint: HOOK, events: CREATED },
      ]);

      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['11111111', '22222222', '33333333', '44444444']);
    });

    it.each([
      ['prefix only', { prefix: 'b', suffix: 's' }],
      ['suffix only', { prefix: 'p', suffix: 'b' }],
      ['removal of the prefix', { suffix: 's' }],
      ['removal of the suffix', { prefix: 'p' }],
    ])('should write a change of the %s', async (_name, filter) => {
      await saveNotifications(BUCKET, [{ id: 'a', endpoint: HOOK, events: CREATED, prefix: 'p', suffix: 's' }]);
      rgw.requests = [];

      await saveNotifications(BUCKET, [{ id: 'a', endpoint: HOOK, events: CREATED, ...filter }]);

      expect(writes()).toEqual(['PUT a']);
      const [rule] = await list();
      expect({ prefix: rule.prefix, suffix: rule.suffix }).toEqual(filter);
    });

    it.each([
      [HOOK, false],
      [OTHER, true],
    ])('should not send verify-ssl for %s with verifySsl %s', async (endpoint, verifySsl) => {
      await saveNotifications(BUCKET, [{ endpoint, verifySsl, events: CREATED }]);

      expect(rgw.writes()[0].attributes).toEqual({ 'push-endpoint': endpoint });
    });

    it('should edit a rule in place when its topic does not change, keeping a user topic', async () => {
      const arn = rgw.addTopic('mine', HOOK);
      rgw.addRule(BUCKET, 'a', arn);

      await saveNotifications(BUCKET, [{ id: 'a', endpoint: HOOK, events: ['s3:ObjectRemoved:*'], suffix: '.x' }]);

      expect(writes()).toEqual(['PUT a']);
      expect(await list()).toEqual([
        expect.objectContaining({ topicArn: arn, events: ['s3:ObjectRemoved:*'], suffix: '.x' }),
      ]);
    });

    it.each([
      ['endpoint', { endpoint: OTHER }, OTHER, true],
      ['certificate setting', { endpoint: OTHER, verifySsl: false }, OTHER, false],
    ])('should delete and re-add a rule whose %s changes', async (_name, change, endpoint, verifySsl) => {
      addS4Rule('a', verifySsl ? HOOK : OTHER);

      await saveNotifications(BUCKET, [{ id: 'a', events: CREATED, ...change }]);

      expect(writes()).toEqual([`CreateTopic ${topicNameFor(endpoint, verifySsl)}`, 'DELETE a', 'PUT a']);
      expect(await list()).toEqual([expect.objectContaining({ id: 'a', endpoint, verifySsl })]);
    });

    it('should remove rules missing from the request', async () => {
      addS4Rule('a', HOOK);
      addS4Rule('b', HOOK);

      await saveNotifications(BUCKET, [{ id: 'a', endpoint: HOOK, events: CREATED }]);

      expect(writes()).toEqual(['DELETE b']);
      expect((await list()).map((rule) => rule.id)).toEqual(['a']);
    });

    it('should add first, then delete, then move', async () => {
      addS4Rule('gone', HOOK);
      addS4Rule('moved', HOOK);

      await saveNotifications(BUCKET, [
        { id: 'moved', endpoint: OTHER, events: CREATED },
        { id: 'new', endpoint: HOOK, events: CREATED },
      ]);

      expect(writes().filter((write) => !write.startsWith('CreateTopic'))).toEqual([
        'PUT new',
        'DELETE gone',
        'DELETE moved',
        'PUT moved',
      ]);
    });

    it('should send nothing when the listed rules are sent back unchanged', async () => {
      addS4Rule('a', HOOK, { events: ['s3:ObjectCreated:Put', 's3:ObjectCreated:Copy'], filter: key('prefix', 'p') });
      addS4Rule('b', OTHER, {}, false);
      addS4Rule('n', HOOK, { events: ['s3:ObjectLifecycle:Expiration:NonCurrent'] });
      addS4Rule('regex', HOOK, { filter: key('regex', 'x') });
      addS4Rule('dup', HOOK);
      addS4Rule('dup', OTHER);
      const entries = (await list()).map(asInput);
      // Event order and the letter case of events do not matter
      Object.assign(
        entries.find((entry) => entry.id === 'a')!,
        {
          events: ['s3:ObjectCreated:Copy', 's3:ObjectCreated:Put'],
        },
      );
      Object.assign(
        entries.find((entry) => entry.id === 'n')!,
        {
          events: ['s3:ObjectLifecycle:Expiration:Noncurrent'],
        },
      );

      await saveNotifications(BUCKET, entries);

      expect(writes()).toEqual([]);
    });

    it('should never send, change or remove read-only rules', async () => {
      addS4Rule('regex', HOOK, { filter: key('regex', 'x') });
      rgw.addRule(BUCKET, 'kafka', rgw.addTopic('mine', 'kafka://b'));
      const before = rgw.rules(BUCKET);

      await saveNotifications(BUCKET, [{ endpoint: HOOK, events: CREATED }]);

      expect(rgw.rules(BUCKET)).toEqual(expect.arrayContaining(before));
      expect(writes().filter((write) => write.startsWith('DELETE'))).toEqual([]);
      expect(rgw.writes().find(({ op }) => op === 'PutConfig')!.rules).toHaveLength(1);
    });

    it('should leave an editable rule alone when it is listed as readOnly, and ignore unknown ones', async () => {
      addS4Rule('a', HOOK);

      await saveNotifications(BUCKET, [
        { id: 'a', readOnly: true },
        { id: 'unknown', readOnly: true },
      ]);

      expect(writes()).toEqual([]);
    });

    it('should refuse to change a read-only rule', async () => {
      addS4Rule('a', HOOK, { filter: key('regex', 'x') });

      await expect(
        saveNotifications(BUCKET, [
          { endpoint: HOOK, events: CREATED },
          { id: 'a', endpoint: HOOK, events: CREATED },
        ]),
      ).rejects.toMatchObject({ code: 'ReadOnlyNotification', statusCode: 409 });
      expect(writes()).toEqual([]);
    });

    it.each([
      ['used by two rules', { id: 'x', endpoint: OTHER, events: CREATED }],
      ['also listed as readOnly', { id: 'x', readOnly: true as const }],
    ])('should refuse an ID %s', async (_name, second) => {
      await expect(
        saveNotifications(BUCKET, [{ id: 'x', endpoint: HOOK, events: CREATED }, second]),
      ).rejects.toMatchObject({ code: 'DuplicateNotificationId', statusCode: 400 });
      expect(writes()).toEqual([]);
    });

    it('should accept the current revision and refuse a stale one', async () => {
      const { revision } = await listNotifications(BUCKET);
      addS4Rule('cli', HOOK);

      await expect(saveNotifications(BUCKET, [], revision)).rejects.toMatchObject({
        code: 'NotificationsChanged',
        statusCode: 409,
      });
      expect(writes()).toEqual([]);

      await saveNotifications(BUCKET, [], (await listNotifications(BUCKET)).revision);
      expect(await list()).toEqual([]);
    });

    it('should change nothing when the first PUT fails', async () => {
      addS4Rule('gone', HOOK);
      addS4Rule('moved', HOOK);
      failWhen(({ op }) => op === 'PutConfig', BAD_REQUEST);

      await expect(
        saveNotifications(BUCKET, [
          { id: 'moved', endpoint: OTHER, events: CREATED },
          { id: 'new', endpoint: HOOK, events: CREATED },
        ]),
      ).rejects.toMatchObject({ name: 'InvalidArgument' });

      expect(writes().filter((write) => write.startsWith('DELETE'))).toEqual([]);
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['gone', 'moved']);
    });

    it('should change nothing when a topic cannot be created', async () => {
      addS4Rule('a', HOOK);
      failWhen(({ op }) => op === 'CreateTopic', BAD_REQUEST);

      await expect(saveNotifications(BUCKET, [{ endpoint: OTHER, events: CREATED }])).rejects.toMatchObject({
        name: 'InvalidArgument',
      });
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['a']);
    });

    it("should let handleS3Error report RGW's SNS errors with their code and status", async () => {
      failWhen(({ op }) => op === 'CreateTopic', BAD_REQUEST);
      const error = await saveNotifications(BUCKET, [{ endpoint: HOOK, events: CREATED }]).catch((e) => e);
      const reply = { code: jest.fn().mockReturnThis(), send: jest.fn() };

      await handleS3Error(error, reply as unknown as FastifyReply, { error: jest.fn() });

      expect(reply.code).toHaveBeenCalledWith(400);
      expect(reply.send).toHaveBeenCalledWith({ error: 'InvalidArgument', message: 'fake InvalidArgument' });
    });

    it('should put the previous rule back when re-adding it fails', async () => {
      const arn = addS4Rule('a', HOOK, { filter: key('prefix', 'p/') });
      const before = rgw.rules(BUCKET);
      failWhen(({ op, rules }) => op === 'PutConfig' && rules![0].topicArn !== arn, BAD_REQUEST);

      await expect(saveNotifications(BUCKET, [{ id: 'a', endpoint: OTHER, events: CREATED }])).rejects.toMatchObject({
        name: 'InvalidArgument',
      });

      expect(writes().slice(1)).toEqual(['DELETE a', 'PUT a', 'PUT a']);
      expect(rgw.rules(BUCKET)).toEqual(before);
    });

    it('should report the first error when the previous rule cannot be put back either', async () => {
      addS4Rule('a', HOOK);
      let puts = 0;
      rgw.hook = ({ op }) =>
        op === 'PutConfig' ? { status: 400, code: ++puts === 1 ? 'FirstError' : 'SecondError' } : undefined;
      const log = jest.spyOn(console, 'error').mockImplementation();

      await expect(saveNotifications(BUCKET, [{ id: 'a', endpoint: OTHER, events: CREATED }])).rejects.toMatchObject({
        name: 'FirstError',
      });
      expect(log).toHaveBeenCalled();
    });

    it.each([
      ['another client adds a rule', () => addS4Rule('cli', HOOK)],
      ['another client removes a rule', () => rgw.buckets.set(BUCKET, [])],
      [
        'another client changes an untouched rule',
        () => (rgw.rules(BUCKET).find((rule) => rule.id === 'a')!.events = ['s3:ObjectRemoved:*']),
      ],
    ])('should report a conflict if %s during the save', async (_name, interfere) => {
      addS4Rule('a', HOOK);
      rgw.hook = ({ op }) => {
        if (op === 'PutConfig') {
          // Applied just after this PUT, before the verification read
          setImmediate(interfere);
        }
      };

      await expect(
        saveNotifications(BUCKET, [
          { id: 'a', endpoint: HOOK, events: CREATED },
          { id: 'b', endpoint: HOOK, events: CREATED },
        ]),
      ).rejects.toMatchObject({ code: 'NotificationsChanged', statusCode: 409 });
    });

    const changeAfterPut = (change: object) => () => {
      setImmediate(() => Object.assign(rgw.rules(BUCKET)[0], change));
    };
    const ownWriteProblems: [string, () => 'ignore' | void][] = [
      ['was not stored', () => 'ignore'],
      ['was stored with other events', changeAfterPut({ events: ['s3:ObjectRemoved:*'] })],
      ['was stored with another prefix', changeAfterPut({ filter: key('prefix', 'other') })],
      ['was stored with another suffix', changeAfterPut({ filter: key('suffix', 'other') })],
      ['was stored with another topic', changeAfterPut({ topicArn: 'arn:aws:sns:default::other' })],
    ];

    it.each(ownWriteProblems)('should report a conflict if its own write %s', async (_name, interfere) => {
      rgw.hook = ({ op }) => (op === 'PutConfig' ? interfere() : undefined);

      await expect(saveNotifications(BUCKET, [{ id: 'a', endpoint: HOOK, events: CREATED }])).rejects.toMatchObject({
        code: 'NotificationsChanged',
      });
    });

    it.each([
      's3:ObjectLifecycle:Expiration:AbortMultipartUpload',
      's3:objectlifecycle:expiration:abortmultipartupload',
    ])('should refuse the event %s before sending anything', async (event) => {
      addS4Rule('a', HOOK);

      for (const save of [
        () => saveNotifications(BUCKET, [{ id: 'a', endpoint: OTHER, events: [event] }]),
        () => importNotification(BUCKET, { id: 'b', endpoint: HOOK, events: [event] }),
      ]) {
        await expect(save()).rejects.toMatchObject({ code: 'UnsupportedEvent', statusCode: 400 });
      }
      expect(writes()).toEqual([]);
    });

    it('should treat a rule with an unknown event as read-only and leave it alone', async () => {
      const arn = rgw.addTopic('mine', HOOK);
      rgw.addRule(BUCKET, 'cli', arn, { events: ['s3:UnknownEvent', 's3:ObjectCreated:Put'] });
      const before = rgw.rules(BUCKET)[0];
      expect(await byId('cli')).toMatchObject({ readOnly: true, readOnlyReasons: ['event'] });

      await expect(saveNotifications(BUCKET, [{ id: 'cli', endpoint: OTHER, events: CREATED }])).rejects.toMatchObject({
        code: 'ReadOnlyNotification',
      });
      await saveNotifications(BUCKET, []);
      expect(rgw.rules(BUCKET)).toEqual([before]);

      await deleteNotification(BUCKET, 'cli');
      expect(rgw.rules(BUCKET)).toEqual([]);
    });

    describe('with a full bucket', () => {
      const rules = (from: number, count: number, path = '') =>
        Array.from({ length: count }, (_, i) => ({ endpoint: `${HOOK}/${path}${from + i}`, events: CREATED }));
      const endpoints = async () => (await list()).map((rule) => rule.endpoint).sort();

      beforeEach(async () => {
        await saveNotifications(BUCKET, rules(0, 4));
        rgw.capacity = rgw.size(rgw.rules(BUCKET));
        rgw.requests = [];
      });

      it('should report the limit and keep the rules', async () => {
        const before = rgw.rules(BUCKET);
        const keep = (await list()).map(asInput);

        await expect(saveNotifications(BUCKET, [...keep, ...rules(9, 1)])).rejects.toMatchObject({
          code: 'NotificationLimitReached',
          statusCode: 507,
        });
        expect(rgw.rules(BUCKET)).toEqual(before);
        expect(writes().filter((write) => write.startsWith('DELETE'))).toEqual([]);
      });

      it('should replace all rules by removing the old ones first', async () => {
        await saveNotifications(BUCKET, rules(4, 4));

        expect(await endpoints()).toEqual(rules(4, 4).map((rule) => rule.endpoint));
        expect(writes().map((write) => write.split(' ')[0])).toEqual([
          ...Array(4).fill('CreateTopic'),
          'PUT',
          ...Array(4).fill('DELETE'),
          'PUT',
        ]);
      });

      it('should accept the same list without IDs again and again', async () => {
        await saveNotifications(BUCKET, rules(0, 4));
        await saveNotifications(BUCKET, rules(0, 4));

        expect(await endpoints()).toEqual(rules(0, 4).map((rule) => rule.endpoint));
      });

      it('should put the removed rules back if the new ones still do not fit', async () => {
        const before = rgw.rules(BUCKET);
        jest.spyOn(console, 'error').mockImplementation();

        await expect(saveNotifications(BUCKET, rules(4, 5))).rejects.toMatchObject({
          code: 'NotificationLimitReached',
        });
        expect(rgw.rules(BUCKET)).toEqual(before);
      });

      it('should put rules back if a removal fails, and report the limit', async () => {
        const before = rgw.rules(BUCKET);
        jest.spyOn(console, 'error').mockImplementation();
        let deletes = 0;
        rgw.hook = ({ op }) => (op === 'DeleteNotification' && ++deletes === 2 ? BAD_REQUEST : undefined);

        await expect(saveNotifications(BUCKET, rules(4, 4))).rejects.toMatchObject({
          code: 'NotificationLimitReached',
        });
        expect(rgw.rules(BUCKET)).toEqual(before);
      });

      it('should restore a rule whose longer URL does not fit', async () => {
        const before = rgw.rules(BUCKET);
        const [first, ...others] = (await list()).map(asInput);

        await expect(
          saveNotifications(BUCKET, [{ ...first, endpoint: `${HOOK}/${'z'.repeat(100)}` } as never, ...others]),
        ).rejects.toMatchObject({ code: 'NotificationLimitReached' });
        expect(rgw.rules(BUCKET)).toEqual(before);
      });

      it('should report the limit when importing', async () => {
        await expect(importNotification(BUCKET, { id: 'old', endpoint: HOOK, events: CREATED })).rejects.toMatchObject({
          code: 'NotificationLimitReached',
        });
      });
    });

    describe('maximum endpoint length', () => {
      const ofBytes = (bytes: number, unit = 'p') => {
        const start = 'http://h/';
        const units = Math.floor((bytes - start.length) / Buffer.byteLength(unit));
        const rest = bytes - start.length - units * Buffer.byteLength(unit);
        return start + unit.repeat(units) + 'p'.repeat(rest);
      };

      it('should accept an endpoint of 512 bytes', async () => {
        await saveNotifications(BUCKET, [{ endpoint: ofBytes(512), events: CREATED }]);

        expect(await list()).toHaveLength(1);
      });

      it.each([
        ['513 bytes', ofBytes(513)],
        ['fewer characters but more bytes', ofBytes(514, 'é')],
      ])('should refuse %s before writing anything', async (_name, endpoint) => {
        addS4Rule('a', HOOK);

        for (const save of [
          () =>
            saveNotifications(BUCKET, [
              { endpoint: OTHER, events: CREATED },
              { endpoint, events: CREATED },
            ]),
          () => saveNotifications(BUCKET, [{ id: 'a', endpoint, events: CREATED }]),
          () => importNotification(BUCKET, { id: 'b', endpoint, events: CREATED }),
        ]) {
          await expect(save()).rejects.toMatchObject({ code: 'EndpointTooLong', statusCode: 400 });
        }
        expect(writes()).toEqual([]);
      });

      it('should not apply to rules that keep their topic', async () => {
        const endpoint = ofBytes(600);
        rgw.addRule(BUCKET, 'cli', rgw.addTopic('mine', endpoint));

        await saveNotifications(BUCKET, [{ id: 'cli', endpoint, events: CREATED }]);
        expect(writes()).toEqual([]);
        await saveNotifications(BUCKET, [{ id: 'cli', endpoint, events: CREATED, prefix: 'p' }]);
        expect(writes()).toEqual(['PUT cli']);
      });
    });

    /** IDs and what they do, ignoring order */
    const state = () =>
      rgw
        .rules(BUCKET)
        .map((rule) => JSON.stringify(rule))
        .sort();

    describe('making room', () => {
      const rule = (id: string, length: number, path = id) => ({
        id,
        endpoint: `${HOOK}/${path}/`.padEnd(length, 'p'),
        events: CREATED,
      });
      const initial = [0, 1, 2, 3, 4].map((i) => rule(`r${i}`, 300));
      const stored = async () => (await list()).map((r) => `${r.id} ${r.endpoint}`).sort();

      beforeEach(async () => {
        await saveNotifications(BUCKET, initial);
        rgw.capacity = rgw.size(rgw.rules(BUCKET));
      });

      it.each([
        ['shortens one URL and adds a rule', [rule('r0', 40, 's'), ...initial.slice(1), rule('new', 150)]],
        ['lengthens one URL, then shortens another', [rule('r0', 500, 'l'), rule('r1', 60, 's'), ...initial.slice(2)]],
        ['shortens one URL, then lengthens another', [rule('r1', 60, 's'), rule('r0', 500, 'l'), ...initial.slice(2)]],
        ['removes, shortens and adds a bigger rule', [rule('r1', 40, 's'), ...initial.slice(2), rule('new', 500)]],
        ['shortens all and adds two', [...initial.map((r) => rule(r.id, 45, 's')), rule('n1', 45), rule('n2', 300)]],
      ])('should save a list that fits when it %s', async (_name, wanted) => {
        await saveNotifications(BUCKET, wanted);

        expect(await stored()).toEqual(wanted.map((r) => `${r.id} ${r.endpoint}`).sort());
      });
    });

    // One rule of each kind: kept, removed, edited in place, moved and added
    describe.each([
      ['with room to spare', false],
      ['when the bucket has to make room', true],
    ])('a failing request %s', (_name, full) => {
      const at = (path: string) => `${HOOK}/${path.padEnd(40, 'p')}`;
      const entry = (id: string, path = id, extra = {}) => ({ id, endpoint: at(path), events: CREATED, ...extra });
      const wanted = [
        entry('kept'),
        entry('edited', 'edited', { prefix: 'p' }),
        entry('moved', 'elsewhere'),
        entry('new1'),
        entry('new2'),
      ];
      let former: string[];
      let target: string[];
      let requests: number;

      /** Fail the changes with these numbers, counted from 1 */
      const failChanges = (failures: Record<number, FakeFailure>) => {
        let changes = 0;
        rgw.hook = ({ op }) => (op === 'PutConfig' || op === 'DeleteNotification' ? failures[++changes] : undefined);
      };
      const prepare = async () => {
        rgw.reset();
        rgw.buckets.set(BUCKET, []);
        await saveNotifications(
          BUCKET,
          ['kept', 'gone', 'edited', 'moved'].map((id) => entry(id)),
        );
        former = state();
        // Room for the wanted list, but not for old and new rules together
        const arns = wanted.map((w) => rgw.addTopic(topicNameFor(w.endpoint), w.endpoint));
        const size = rgw.size(wanted.map((w, i) => ({ id: w.id, topicArn: arns[i], events: w.events, filter: '' })));
        rgw.capacity = full ? size + 100 : Infinity;
        rgw.requests = [];
      };
      const changes = () => rgw.writes().filter(({ op }) => op !== 'CreateTopic').length;
      const outcome = (): Promise<'saved' | 'refused'> =>
        saveNotifications(BUCKET, wanted).then(
          () => 'saved' as const,
          () => 'refused' as const,
        );

      beforeEach(async () => {
        jest.spyOn(console, 'error').mockImplementation();
        await prepare();
        await saveNotifications(BUCKET, wanted);
        target = state();
        requests = changes();
        await prepare();
      });

      const lost = (applied: boolean): FakeFailure => ({ status: 400, code: 'Ambiguous', applied });

      it.each([
        ['not applied', false],
        ['applied', true],
      ])('should leave the former rules, whichever request fails, %s', async (_how, applied) => {
        for (let n = 1; n <= requests; n++) {
          await prepare();
          failChanges({ [n]: lost(applied) });

          // RGW cannot apply the first PUT to a full bucket: it answers 507, and room is made
          const succeeds = full && n === 1 && applied;
          expect([n, await outcome()]).toEqual([n, succeeds ? 'saved' : 'refused']);
          expect([n, state()]).toEqual([n, succeeds ? target : former]);
        }
      });

      it('should still restore them when a request made to restore them fails too', async () => {
        for (let first = 1; first <= requests; first++) {
          for (let second = first + 1; second <= first + 8; second++) {
            for (const [a, b] of [
              [false, false],
              [false, true],
              [true, false],
              [true, true],
            ]) {
              await prepare();
              failChanges({ [first]: lost(a), [second]: lost(b) });

              // The second failure may never be reached
              const result = await outcome();
              expect([first, second, a, b, state()]).toEqual([
                first,
                second,
                a,
                b,
                result === 'saved' ? target : former,
              ]);
            }
          }
        }
      }, 30000); // Hundreds of saves: too slow for the default limit on a busy machine

      // Only a PUT can report this: a DELETE frees room
      it('should make room whichever PUT is the first to report a full bucket', async () => {
        await saveNotifications(BUCKET, wanted);
        const putCount = rgw.writes().filter(({ op }) => op === 'PutConfig').length;

        for (let n = 1; n <= putCount; n++) {
          await prepare();
          let puts = 0;
          rgw.hook = ({ op }) =>
            op === 'PutConfig' && ++puts === n ? { status: 507, code: 'InsufficientCapacity' } : undefined;

          // With a full bucket, a 507 after the first one comes from making room, which is tried once
          const fails = full && n > 1;
          expect([n, await outcome()]).toEqual([n, fails ? 'refused' : 'saved']);
          expect([n, state()]).toEqual([n, fails ? former : target]);
        }
        expect(putCount).toBeGreaterThan(1);
      });
    });

    it('should not store an ID twice when a rule cannot be removed during a restore', async () => {
      addS4Rule('a', HOOK);
      jest.spyOn(console, 'error').mockImplementation();
      // The move is applied but reported as failed, and from then on every DELETE fails
      let puts = 0;
      let deletes = 0;
      rgw.hook = ({ op }) => {
        const fails = (op === 'PutConfig' && ++puts === 1) || (op === 'DeleteNotification' && ++deletes > 1);
        return fails ? { ...BAD_REQUEST, applied: op === 'PutConfig' } : undefined;
      };

      await expect(saveNotifications(BUCKET, [{ id: 'a', endpoint: OTHER, events: CREATED }])).rejects.toBeDefined();

      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['a']);
    });

    it('should pause longer before each new attempt to restore, about 5 seconds in all', () => {
      expect(pausesMs).toEqual([...pausesMs].sort((a, b) => a - b));
      expect(pausesMs[0]).toBeGreaterThan(0);
      expect(pausesMs.reduce((total, pause) => total + pause, 0)).toBe(5000);
    });

    it('should wait between the attempts to restore', async () => {
      restoreSettings.pausesMs = [20, 40, 60];
      addS4Rule('a', HOOK);
      jest.spyOn(console, 'error').mockImplementation();
      const attempts: number[] = [];
      rgw.hook = ({ op }) => {
        if (op !== 'PutConfig') {
          return undefined;
        }
        attempts.push(Date.now());
        return BAD_REQUEST;
      };

      await expect(saveNotifications(BUCKET, [{ id: 'a', endpoint: OTHER, events: CREATED }])).rejects.toBeDefined();

      // The save itself, then one attempt to restore per round
      expect(attempts).toHaveLength(4);
      expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(15);
      expect(attempts[3] - attempts[2]).toBeGreaterThanOrEqual(35);
    });

    // The rule is stored as it was, but a second rule now has its ID
    it('should remove a duplicate of the rule it restores', async () => {
      addS4Rule('a', HOOK);
      const before = rgw.rules(BUCKET);
      const duplicate = rgw.addTopic('zz-other', OTHER);
      let puts = 0;
      rgw.hook = ({ op }) => {
        if (op === 'PutConfig' && ++puts === 1) {
          rgw.addRule(BUCKET, 'a', duplicate);
          return BAD_REQUEST;
        }
        return undefined;
      };

      await expect(
        saveNotifications(BUCKET, [{ id: 'a', endpoint: HOOK, events: CREATED, prefix: 'p' }]),
      ).rejects.toMatchObject({ name: 'InvalidArgument' });

      expect(rgw.rules(BUCKET)).toEqual(before);
    });

    /** What was logged as lost, parsed */
    const lostRules = (log: jest.SpyInstance) =>
      log.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('Lost notification rule'))
        .map((message) => JSON.parse(message.slice(message.indexOf('{'))));

    it('should log in full only the rules that are lost, without anything secret of the URL', async () => {
      const topic = rgw.addTopic('mine', 'http://user:hunter2@hooks.example.com:8080/path-s3cret?token=qu3ry');
      rgw.addRule(BUCKET, 'gone', topic, { events: ['s3:ObjectRemoved:*'], filter: key('prefix', 'in/') });
      addS4Rule('kept', OTHER);
      const log = jest.spyOn(console, 'error').mockImplementation();
      // Removing "gone" works, removing "kept" does not, and nothing can be written back
      let deletes = 0;
      rgw.hook = ({ op }) =>
        op === 'PutConfig' || (op === 'DeleteNotification' && ++deletes === 2) ? BAD_REQUEST : undefined;

      await expect(saveNotifications(BUCKET, [])).rejects.toBeDefined();

      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['kept']);
      expect(lostRules(log)).toEqual([
        {
          id: 'gone',
          topicArn: topic,
          endpoint: 'http://hooks.example.com:8080',
          events: ['s3:ObjectRemoved:*'],
          filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'in/' }] } },
        },
      ]);
      const logged = log.mock.calls.flat().join(' ');
      expect(logged).not.toMatch(/hunter2|s3cret|qu3ry/);
      expect(logged).toContain(`bucket "${BUCKET}"`);
    });

    it('should log every rule as possibly lost when the bucket cannot be read', async () => {
      addS4Rule('a', HOOK);
      const log = jest.spyOn(console, 'error').mockImplementation();
      let failed = false;
      rgw.hook = ({ op }) => {
        failed ||= op === 'PutConfig';
        return failed && (op === 'PutConfig' || op === 'GetConfig') ? BAD_REQUEST : undefined;
      };

      await expect(saveNotifications(BUCKET, [{ id: 'a', endpoint: OTHER, events: CREATED }])).rejects.toBeDefined();

      expect(lostRules(log)).toEqual([expect.objectContaining({ id: 'a', endpoint: 'http://hooks.example.com' })]);
      expect(log.mock.calls.flat().join(' ')).toContain('could not be read');
    });

    it.each([
      'http://user:pw@hooks.example.com/a',
      'https://user@hooks.example.com/a',
      'HTTPS://:pw@hooks.example.com',
    ])('should refuse %s before sending any request', async (endpoint) => {
      for (const save of [
        () =>
          saveNotifications(BUCKET, [
            { endpoint: HOOK, events: CREATED },
            { endpoint, events: CREATED },
          ]),
        () => importNotification(BUCKET, { id: 'old', endpoint, events: CREATED }),
      ]) {
        await expect(save()).rejects.toMatchObject({ code: 'EndpointCredentialsNotSupported', statusCode: 400 });
      }
      expect(rgw.requests).toEqual([]);
    });

    it('should accept an at sign after the host', async () => {
      await saveNotifications(BUCKET, [{ endpoint: 'http://hooks.example.com/a@b', events: CREATED }]);

      expect(await list()).toHaveLength(1);
    });

    it('should pass on other server errors from a PUT without removing anything', async () => {
      addS4Rule('a', HOOK);
      failWhen(({ op }) => op === 'PutConfig', { status: 500, code: 'UnknownError' });

      await expect(saveNotifications(BUCKET, [{ endpoint: OTHER, events: CREATED }])).rejects.toMatchObject({
        name: 'UnknownError',
      });
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['a']);
    });

    it('should run saves on the same bucket one at a time, also after a failure', async () => {
      const order: string[] = [];
      rgw.hook = async ({ op }) => {
        order.push(op);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return undefined;
      };
      const save = (id: string, revision?: string) =>
        saveNotifications(BUCKET, [{ id, endpoint: HOOK, events: CREATED }], revision);

      const results = await Promise.allSettled([save('a', 'stale'), save('b'), save('c')]);

      expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
      // A save looks for its topic before making it, and at it again before writing
      const look = 'GetTopicAttributes';
      const save2 = ['GetConfig', look, 'CreateTopic', look, 'PutConfig', 'GetConfig'];
      const readAndReuse = ['GetConfig', look, look, look];
      const save3 = [...readAndReuse, 'PutConfig', 'DeleteNotification', 'GetConfig'];
      expect(order).toEqual(['GetConfig', ...save2, ...save3]);
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['c']);
    });
  });

  describe('revision and topic changes', () => {
    const CLI = 'http://cli.example.com/old';
    const revisionNow = async () => (await listNotifications(BUCKET)).revision;
    /** A rule on a user's topic, and one on an S4 topic */
    const addRules = () => {
      rgw.addRule(BUCKET, 'cli', rgw.addTopic('mine', CLI));
      addS4Rule('s4', OTHER);
    };
    const ruleWrites = () => writes().filter((write) => !write.startsWith('CreateTopic'));

    it.each([
      ['endpoint', () => rgw.addTopic('mine', `${CLI}-new`)],
      ['certificate setting', () => rgw.addTopic('mine', CLI, 'verify-ssl=false')],
      ['opaque data', () => rgw.addTopic('mine', CLI, '', 'note')],
      ['other settings', () => rgw.addTopic('mine', CLI, 'persistent=true')],
      ['deletion', () => rgw.topics.delete('mine')],
    ])('should change with the %s of a topic, without a change of the XML', async (_name, change) => {
      addRules();
      const before = await revisionNow();

      change();

      expect(await revisionNow()).not.toBe(before);
    });

    it('should tell a topic that cannot be read from one that is missing', async () => {
      addRules();
      const present = await revisionNow();
      const answer = async (status: number, code: string) => {
        failWhen(({ op, topic }) => op === 'GetTopicAttributes' && topic!.endsWith(':mine'), { status, code });
        return revisionNow();
      };

      const unreadable = await answer(403, 'AuthorizationError');
      const missing = await answer(404, 'NotFound');

      expect(new Set([present, unreadable, missing]).size).toBe(3);
      expect(await answer(403, 'AuthorizationError')).toBe(unreadable);
    });

    it('should not depend on the order of settings or of topic answers', async () => {
      rgw.addRule(BUCKET, 'a', rgw.addTopic('mine', CLI, 'x=1&y=2'));
      addS4Rule('b', OTHER);
      const before = await revisionNow();

      rgw.addTopic('mine', CLI, 'y=2&x=1');
      // The first topic answers last
      rgw.hook = async ({ topic }) => {
        if (topic?.endsWith(':mine')) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };

      expect(await revisionNow()).toBe(before);
    });

    it.each([
      ['adding an unrelated rule', (rules: NotificationSaveEntry[]) => [...rules, { endpoint: HOOK, events: CREATED }]],
      [
        'editing that rule',
        (rules: NotificationSaveEntry[]) => rules.map((rule) => ({ ...rule, suffix: rule.id === 'cli' ? '.x' : '' })),
      ],
    ])('should refuse a save when the endpoint changed elsewhere, %s', async (_name, edit) => {
      addRules();
      const { notifications, revision } = await listNotifications(BUCKET);
      rgw.addTopic('mine', `${CLI}-new`);
      rgw.requests = [];

      await expect(saveNotifications(BUCKET, edit(notifications.map(asInput)), revision)).rejects.toMatchObject({
        code: 'NotificationsChanged',
        statusCode: 409,
      });
      expect(writes()).toEqual([]);
      expect(rgw.topics.get('mine')!.endpoint).toBe(`${CLI}-new`);
    });

    it.each([
      [500, 'InternalError'],
      [503, 'ServiceUnavailable'],
      [429, 'TooManyRequests'],
      [408, 'RequestTimeout'],
    ])(
      'should fail, rather than report a conflict or write, while a topic answers %i',
      async (status, code) => {
        addRules();
        const { notifications, revision } = await listNotifications(BUCKET);
        const entries = [...notifications.map(asInput), { id: 'new', endpoint: HOOK, events: CREATED }];
        failWhen(({ op }) => op === 'GetTopicAttributes', { status, code });
        rgw.requests = [];

        const answered = { $metadata: { httpStatusCode: status } };
        await expect(listNotifications(BUCKET)).rejects.toMatchObject(answered);
        await expect(saveNotifications(BUCKET, entries, revision)).rejects.toMatchObject(answered);
        expect(writes()).toEqual([]);

        // The same revision is good again afterwards
        rgw.hook = undefined;
        await saveNotifications(BUCKET, entries, revision);
        expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['cli', 'new', 's4']);
      },
      90000,
    );

    it('should look again before writing, so that a change made meanwhile is not lost', async () => {
      addRules();
      const { notifications, revision } = await listNotifications(BUCKET);
      rgw.hook = ({ op }) => {
        if (op === 'CreateTopic') {
          rgw.addTopic('mine', `${CLI}-new`);
        }
      };
      rgw.requests = [];

      const entries = [...notifications.map(asInput), { endpoint: HOOK, events: CREATED }];
      await expect(saveNotifications(BUCKET, entries, revision)).rejects.toMatchObject({
        code: 'NotificationsChanged',
      });
      expect(ruleWrites()).toEqual([]);
    });

    it('should add a rule for the endpoint of a deleted S4 topic without a false conflict', async () => {
      const arn = addS4Rule('old', HOOK);
      rgw.topics.clear();
      const { notifications, revision } = await listNotifications(BUCKET);

      await saveNotifications(
        BUCKET,
        [...notifications.map(asInput), { id: 'new', endpoint: HOOK, events: CREATED }],
        revision,
      );

      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['new', 'old']);
      expect(await byId('new')).toMatchObject({ topicArn: arn, endpoint: HOOK });
    });

    it('should still see another change made while it recreates a deleted S4 topic', async () => {
      addS4Rule('old', HOOK);
      rgw.addRule(BUCKET, 'cli', rgw.addTopic('mine', CLI));
      rgw.topics.delete(topicNameFor(HOOK));
      const { notifications, revision } = await listNotifications(BUCKET);
      rgw.hook = ({ op }) => {
        if (op === 'CreateTopic') {
          rgw.addTopic('mine', `${CLI}-new`);
        }
      };
      rgw.requests = [];

      const entries = [...notifications.map(asInput), { endpoint: HOOK, events: CREATED }];
      await expect(saveNotifications(BUCKET, entries, revision)).rejects.toMatchObject({
        code: 'NotificationsChanged',
      });
      expect(ruleWrites()).toEqual([]);
    });

    describe.each([
      ['a deleted topic that it recreates', true],
      ['a topic for a new endpoint', false],
    ])('when %s is changed during the save', (_name, recreated) => {
      it.each([
        ['another endpoint', CLI, '', ''],
        ['opaque data', HOOK, '', 'note'],
        ['another setting', HOOK, 'persistent=true', ''],
      ])('should refuse with %s', async (_change, endpoint, args, opaqueData) => {
        if (recreated) {
          addS4Rule('old', HOOK);
          rgw.topics.clear();
        }
        const { notifications, revision } = await listNotifications(BUCKET);
        rgw.hook = ({ op }) => {
          // Right after S4 has made it: before the next request is looked at
          if (op !== 'CreateTopic' && rgw.requests.some((request) => request.op === 'CreateTopic')) {
            rgw.addTopic(topicNameFor(HOOK), endpoint, args, opaqueData);
          }
        };
        const entries = [...notifications.map(asInput), { id: 'new', endpoint: HOOK, events: CREATED }];

        for (const given of [revision, undefined]) {
          rgw.topics.clear();
          rgw.requests = [];
          const current = given && (await listNotifications(BUCKET)).revision;
          rgw.requests = [];
          await expect(saveNotifications(BUCKET, entries, current)).rejects.toMatchObject({
            code: 'NotificationsChanged',
          });
          expect(ruleWrites()).toEqual([]);
        }
      });
    });

    it('should refuse when the certificate setting of a recreated topic is changed during the save', async () => {
      addS4Rule('old', OTHER);
      rgw.topics.clear();
      const { notifications, revision } = await listNotifications(BUCKET);
      rgw.hook = ({ op }) => {
        if (op === 'GetConfig' && rgw.topics.has(topicNameFor(OTHER))) {
          rgw.addTopic(topicNameFor(OTHER), OTHER, 'verify-ssl=false');
        }
      };
      const entries = [...notifications.map(asInput), { id: 'new', endpoint: OTHER, events: CREATED }];

      await expect(saveNotifications(BUCKET, entries, revision)).rejects.toMatchObject({
        code: 'NotificationsChanged',
      });
      expect(ruleWrites()).toEqual([]);
    });

    it('should leave an S4 topic that was changed elsewhere alone, and use another name', async () => {
      const arn = addS4Rule('cli', HOOK);
      rgw.addTopic(topicNameFor(HOOK), CLI);
      const rules = (await list()).map(asInput);

      await saveNotifications(BUCKET, [...rules, { id: 'new', endpoint: HOOK, events: CREATED }]);

      expect(rgw.topics.get(topicNameFor(HOOK))!.endpoint).toBe(CLI);
      expect(rgw.rules(BUCKET).find((rule) => rule.id === 'cli')!.topicArn).toBe(arn);
      expect(await byId('new')).toMatchObject({ endpoint: HOOK, topicArn: `${arn}-2` });

      // And again: the second name is used as it is
      rgw.requests = [];
      await saveNotifications(BUCKET, [...(await list()).map(asInput), { endpoint: HOOK, events: CREATED }]);
      expect(rgw.requests.filter(({ op }) => op === 'CreateTopic')).toEqual([]);
    });

    it('should give up without a write when every name is taken', async () => {
      const name = topicNameFor(HOOK);
      [name, `${name}-2`, `${name}-3`, `${name}-4`, `${name}-5`].forEach((taken) => rgw.addTopic(taken, CLI));

      await expect(saveNotifications(BUCKET, [{ endpoint: HOOK, events: CREATED }])).rejects.toThrow('No free topic');
      expect(writes()).toEqual([]);
    });
  });

  describe('fake RGW', () => {
    // Directly, as the module refuses some of these itself
    const createTopic = (endpoint: string) =>
      config
        .getS3Config()
        .snsClient.send(new CreateTopicCommand({ Name: 't', Attributes: { 'push-endpoint': endpoint } }));

    it.each([
      ['http://', 'Malformed URL'],
      ['http://h a/', 'Malformed URL'],
      ['http://h/é', 'Malformed URL'],
      ['http://u@h/', 'Malformed URL'],
      ['https://u:p@h', 'secrets'],
      ['http://h/a:b@c', 'secrets'],
      ['http://h/#u:p@x', 'secrets'],
      ['http://h?x=a@b', 'Malformed URL'],
      ['http://[::1]:80/', 'Malformed URL'],
    ])('should refuse the push endpoint "%s" like RGW', async (endpoint, message) => {
      await expect(createTopic(endpoint)).rejects.toMatchObject({
        name: 'InvalidArgument',
        message: expect.stringContaining(message),
      });
    });

    it.each(['http://h/a:b', 'http://h/a@b:c', 'http://h/a:@b', 'http://h/a?u=a@b', 'http://:80/', 'http://h/a b'])(
      'should accept the push endpoint "%s" like RGW',
      async (endpoint) => {
        await expect(saveNotifications(BUCKET, [{ endpoint, events: CREATED }])).resolves.toBeUndefined();
      },
    );

    it('should refuse unknown events like RGW', async () => {
      await expect(
        saveNotifications(BUCKET, [{ endpoint: HOOK, events: ['s3:ObjectCreated:Bogus'] }]),
      ).rejects.toMatchObject({ name: 'InvalidArgument' });
    });

    it('should refuse a rule without an ID like RGW', async () => {
      const arn = rgw.addTopic('mine', HOOK);
      const command = new PutBucketNotificationConfigurationCommand({
        Bucket: BUCKET,
        NotificationConfiguration: { TopicConfigurations: [{ TopicArn: arn, Events: ['s3:ObjectCreated:*'] }] },
      });

      await expect(config.getS3Config().s3Client.send(command)).rejects.toMatchObject({ name: 'MalformedXML' });
    });

    it('should name the missing-topic error like RGW', async () => {
      const command = new GetTopicAttributesCommand({ TopicArn: 'arn:aws:sns:default::nope' });

      await expect(config.getS3Config().snsClient.send(command)).rejects.toMatchObject({ name: 'NotFoundException' });
    });

    it('should store a Noncurrent event under its other name', async () => {
      await saveNotifications(BUCKET, [{ endpoint: HOOK, events: ['s3:ObjectLifecycle:Expiration:Noncurrent'] }]);

      expect((await list())[0].events).toEqual(['s3:ObjectLifecycle:Expiration:NonCurrent']);
    });
  });

  describe('deleteNotification', () => {
    it.each(['a', 'a b/c?d=e&f+%2F"<x>é', '   '])('should delete the rule "%s" only', async (id) => {
      addS4Rule(id, HOOK);
      addS4Rule('keep', HOOK);

      await deleteNotification(BUCKET, id);

      expect(writes()).toEqual([`DELETE ${id}`]);
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['keep']);
    });

    it('should delete a read-only rule', async () => {
      addS4Rule('a', HOOK, { filter: key('regex', 'x') });

      await deleteNotification(BUCKET, 'a');

      expect(rgw.rules(BUCKET)).toEqual([]);
    });

    it.each(['', 'unknown'])('should report "%s" as not found without sending a DELETE', async (id) => {
      addS4Rule('a', HOOK);

      await expect(deleteNotification(BUCKET, id)).rejects.toMatchObject({ code: 'NotFound', statusCode: 404 });
      expect(writes()).toEqual([]);
    });

    it('should refuse an ID used by several rules', async () => {
      addS4Rule('a', HOOK);
      addS4Rule('a', OTHER);

      await expect(deleteNotification(BUCKET, 'a')).rejects.toMatchObject({
        code: 'AmbiguousNotificationId',
        statusCode: 409,
      });
      expect(writes()).toEqual([]);
    });

    it('should report a DELETE that was applied but failed, and then not find the rule', async () => {
      addS4Rule('a', HOOK);
      addS4Rule('keep', HOOK);
      failWhen(({ op }) => op === 'DeleteNotification', { ...BAD_REQUEST, applied: true });

      await expect(deleteNotification(BUCKET, 'a')).rejects.toMatchObject({ name: 'InvalidArgument' });
      rgw.hook = undefined;

      await expect(deleteNotification(BUCKET, 'a')).rejects.toMatchObject({ code: 'NotFound' });
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['keep']);
    });

    it('should report a conflict if the rule is still there afterwards', async () => {
      const arn = addS4Rule('a', HOOK);
      rgw.hook = ({ op }) => {
        if (op === 'DeleteNotification') {
          setImmediate(() => rgw.addRule(BUCKET, 'a', arn));
        }
      };

      await expect(deleteNotification(BUCKET, 'a')).rejects.toBeInstanceOf(NotificationError);
    });
  });

  describe('importNotification', () => {
    it('should report a PUT that was applied but failed, and then find the rule', async () => {
      const entry = { id: 'old', endpoint: HOOK, events: CREATED };
      failWhen(({ op }) => op === 'PutConfig', { ...BAD_REQUEST, applied: true });

      await expect(importNotification(BUCKET, entry)).rejects.toMatchObject({ name: 'InvalidArgument' });
      rgw.hook = undefined;

      expect(await importNotification(BUCKET, entry)).toBe('exists');
      expect(rgw.rules(BUCKET)).toHaveLength(1);
    });

    it('should add a rule with certificate verification on', async () => {
      addS4Rule('keep', HOOK);

      const result = await importNotification(BUCKET, { id: 'old', endpoint: OTHER, events: CREATED, prefix: '' });

      expect(result).toBe('imported');
      expect(writes()).toEqual([`CreateTopic ${topicNameFor(OTHER)}`, 'PUT old']);
      expect(rgw.rules(BUCKET).map((rule) => rule.id)).toEqual(['keep', 'old']);
    });

    it('should skip an ID that is already stored', async () => {
      addS4Rule('old', HOOK);

      expect(await importNotification(BUCKET, { id: 'old', endpoint: OTHER, events: CREATED })).toBe('exists');
      expect(writes()).toEqual([]);
    });

    it('should require an ID', async () => {
      await expect(importNotification(BUCKET, { id: '', endpoint: HOOK, events: CREATED })).rejects.toThrow('ID');
      expect(rgw.requests).toEqual([]);
    });

    it('should report a conflict if the rule was not stored', async () => {
      rgw.hook = ({ op }) => {
        if (op === 'PutConfig') {
          setImmediate(() => rgw.buckets.set(BUCKET, []));
        }
      };

      await expect(importNotification(BUCKET, { id: 'old', endpoint: HOOK, events: CREATED })).rejects.toMatchObject({
        code: 'NotificationsChanged',
      });
    });
  });
});
