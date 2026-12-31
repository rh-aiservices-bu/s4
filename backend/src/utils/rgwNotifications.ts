/**
 * Bucket notifications on S4's built-in RGW, through the native S3 and SNS APIs.
 *
 * RGW is the only source of truth, and other S3 tools share the configuration.
 * RGW differs from AWS in ways that shape this module:
 * - PutBucketNotificationConfiguration merges by (rule ID, topic); it does not replace.
 * - A single rule is removed with `DELETE /<bucket>?notification=<id>`, which
 *   the SDK does not offer. An empty ID removes every rule.
 * - Concurrent changes to one bucket can be lost, so writes are serialized here.
 * - The SDK drops metadata and tag filters, so the raw XML is inspected and
 *   rules that S4 cannot fully represent are never sent back.
 * - A rule keeps a copy of its topic's settings, taken when the rule is stored.
 *   So a topic can change without the rules' XML changing.
 * - All rules of a bucket share one extended attribute of the filesystem, which
 *   on ext4 holds only a handful of them. Topic names and IDs are kept short.
 */
import {
  GetBucketNotificationConfigurationCommand,
  PutBucketNotificationConfigurationCommand,
  S3Client,
  TopicConfiguration,
  Event as S3Event,
} from '@aws-sdk/client-s3';
import { CreateTopicCommand, GetTopicAttributesCommand, SNSClient } from '@aws-sdk/client-sns';
import { createHash, randomUUID } from 'crypto';
import {
  NotificationEntry,
  NotificationKeepInput,
  NotificationList,
  NotificationReadOnlyReason,
  NotificationRuleInput,
  NotificationSaveEntry,
  StoredNotification,
} from '../types';
import { getS3Config, isLocalRgwEndpoint } from './config';
import { sanitizeErrorForLogging } from './errorLogging';
import { HttpStatus } from './httpStatus';
import { createLogger } from './logger';

const logger = createLogger(undefined, '[Notifications]');

export type NotificationErrorCode =
  | 'NotificationsNotSupported'
  | 'NotificationsChanged'
  | 'ReadOnlyNotification'
  | 'AmbiguousNotificationId'
  | 'DuplicateNotificationId'
  | 'NotificationLimitReached'
  | 'UnsupportedEvent'
  | 'EndpointTooLong'
  | 'EndpointCredentialsNotSupported'
  | 'NotFound';

/** RGW accepts this event, but stores it as `s3:UnknownEvent` */
const LOSSY_EVENT = 's3:ObjectLifecycle:Expiration:AbortMultipartUpload';
/** RGW refuses to take this back, so a rule containing it can never be rewritten */
const UNKNOWN_EVENT = 's3:UnknownEvent';

/** The longest endpoint URL S4 supports, in bytes of UTF-8 */
export const MAX_ENDPOINT_BYTES = 512;
/** A user name or password in the authority part of a URL */
const URL_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

/**
 * A failed save tries to bring the rules back to their former state once, and
 * again after each of these pauses. Tests shorten them
 */
export const restoreSettings = { pausesMs: [250, 500, 1250, 3000] };

export class NotificationError extends Error {
  constructor(
    public readonly code: NotificationErrorCode,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = code;
  }
}

interface Clients {
  s3: S3Client;
  sns: SNSClient;
}

/** A stored rule before its topic has been looked up */
interface RawRule {
  id: string;
  topicArn: string;
  events: string[];
  prefix?: string;
  suffix?: string;
  /** Has a filter other than prefix and suffix */
  unsupportedFilter: boolean;
  /** As parsed by the SDK. Complete only if `unsupportedFilter` is false */
  config: TopicConfiguration;
  /** The rule's XML exactly as stored */
  xml: string;
}

interface TopicInfo {
  endpoint: string | null;
  verifySsl: boolean | null;
  reasons: NotificationReadOnlyReason[];
  /** Everything that can be read about the topic, in a canonical order. For the revision */
  state: unknown;
}

/** A rule to write, normalized */
interface DesiredRule {
  id: string;
  endpoint: string;
  verifySsl: boolean;
  events: string[];
  prefix?: string;
  suffix?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Clients for the current settings. Refuses external S3 servers, so that no
 * request is ever sent to them.
 */
const getClients = (): Clients => {
  const { endpoint, s3Client, snsClient } = getS3Config();
  if (!isLocalRgwEndpoint(endpoint)) {
    throw new NotificationError(
      'NotificationsNotSupported',
      HttpStatus.NOT_IMPLEMENTED,
      'Bucket notifications are only supported with the built-in S4 storage engine',
    );
  }
  return { s3: s3Client, sns: snsClient };
};

const bucketLocks = new Map<string, Promise<unknown>>();

/** Run `task` after every earlier task for the same bucket has finished */
const withBucketLock = <T>(bucket: string, task: () => Promise<T>): Promise<T> => {
  const result = (bucketLocks.get(bucket) ?? Promise.resolve()).then(task);
  const release = (): void => {
    if (bucketLocks.get(bucket) === settled) {
      bucketLocks.delete(bucket);
    }
  };
  // Never rejects, so a failed task does not block the next one
  const settled: Promise<void> = result.then(release, release);
  bucketLocks.set(bucket, settled);
  return result;
};

/** The certificate setting only means something for https (and unknown) schemes */
const effectiveVerifySsl = (endpoint: string, verifySsl: boolean): boolean => /^http:/i.test(endpoint) || verifySsl;

const assertEndpointLength = (endpoint: string): void => {
  if (Buffer.byteLength(endpoint, 'utf8') > MAX_ENDPOINT_BYTES) {
    throw new NotificationError(
      'EndpointTooLong',
      HttpStatus.BAD_REQUEST,
      `The endpoint URL is longer than ${MAX_ENDPOINT_BYTES} bytes, the maximum S4 supports`,
    );
  }
};

/**
 * An endpoint as it may be written to a log: only scheme, host and port. User,
 * password, path and query can all carry a secret
 */
export const loggableEndpoint = (endpoint: string): string => {
  try {
    const { protocol, host } = new URL(endpoint);
    return `${protocol}//${host}`;
  } catch {
    return '(unparsable URL)';
  }
};

const assertNoCredentials = (endpoint: string): void => {
  if (URL_CREDENTIALS.test(endpoint)) {
    throw new NotificationError(
      'EndpointCredentialsNotSupported',
      HttpStatus.BAD_REQUEST,
      'Endpoint URLs with a user name or password are not supported. Put a secret token in the URL path instead.',
    );
  }
};

/** Scheme and authority of a URL, then everything after the host */
const URL_PARTS = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)([\s\S]*)$/i;

/**
 * The URL as HTTP clients send it, for example with spaces and non-ASCII
 * characters encoded. RGW uses the text as it is given, and some such texts it
 * accepts but never delivers to. It also refuses an "@" after the host, taking
 * it for a password, so that is encoded too. An "@" before the host is left
 * alone: credentials stay refused. Unparsable text is returned unchanged
 */
export const normalizeEndpoint = (endpoint: string): string => {
  let href: string;
  try {
    href = new URL(endpoint).href;
  } catch {
    return endpoint;
  }
  return href.replace(URL_PARTS, (_url, authority: string, rest: string) => authority + rest.replace(/@/g, '%40'));
};

/** Refuse an endpoint that no rule can be saved with, whatever else the rule says */
export const assertSupportedEndpoint = (endpoint: string): void => {
  const normalized = normalizeEndpoint(endpoint);
  assertNoCredentials(normalized);
  assertEndpointLength(normalized);
};

/**
 * Name of the S4 topic for an endpoint and certificate setting. Deterministic,
 * so creating it again is harmless and S4 never overwrites a user's topic.
 */
export const topicNameFor = (endpoint: string, verifySsl = true): string => {
  const key = `${effectiveVerifySsl(endpoint, verifySsl)}\n${endpoint}`;
  return `s4-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
};

/** A short random ID that is not in `used`, and is added to it */
const newId = (used: Set<string>): string => {
  let id: string;
  do {
    id = randomUUID().slice(0, 8);
  } while (used.has(id));
  used.add(id);
  return id;
};

const assertSupportedEvents = (events: string[]): void => {
  if (events.some((event) => event.toLowerCase() === LOSSY_EVENT.toLowerCase())) {
    throw new NotificationError(
      'UnsupportedEvent',
      HttpStatus.BAD_REQUEST,
      `The storage engine cannot store the event "${LOSSY_EVENT}"`,
    );
  }
};

/** A request that may well succeed if repeated, as opposed to one about something that is not there */
const isAnswerAboutTopic = (status: number | undefined): status is number =>
  status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;

const putTopic = async (sns: SNSClient, name: string, endpoint: string, verifySsl: boolean): Promise<string> => {
  const attributes: Record<string, string> = { 'push-endpoint': endpoint };
  if (!effectiveVerifySsl(endpoint, verifySsl)) {
    attributes['verify-ssl'] = 'false';
  }
  const { TopicArn } = await sns.send(new CreateTopicCommand({ Name: name, Attributes: attributes }));
  if (!TopicArn) {
    throw new Error('CreateTopic returned no topic ARN');
  }
  return TopicArn;
};

/** The same value with the keys of every object sorted */
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
};

const describeTopic = async (sns: SNSClient, topicArn: string): Promise<TopicInfo> => {
  let attributes: Record<string, string>;
  try {
    attributes = (await sns.send(new GetTopicAttributesCommand({ TopicArn: topicArn }))).Attributes ?? {};
  } catch (error: any) {
    const status = error?.$metadata?.httpStatusCode;
    // Anything else is thrown: a revision made without knowing the topic would be wrong
    if (isAnswerAboutTopic(status)) {
      const state = status === HttpStatus.NOT_FOUND ? 'missing' : 'unreadable';
      return { endpoint: null, verifySsl: null, reasons: ['topicUnavailable'], state };
    }
    throw error;
  }

  const details = JSON.parse(attributes.EndPoint || '{}');
  const endpoint: string = details.EndpointAddress ?? '';
  let verifySsl = true;
  let hasExtraSettings = Boolean(attributes.OpaqueData);
  for (const argument of String(details.EndpointArgs ?? '').split('&')) {
    const [key, ...value] = argument.split('=');
    if (key === 'verify-ssl') {
      // RGW disables verification for "false" only, in any letter case
      verifySsl = value.join('=').toLowerCase() !== 'false';
    } else if (key && key !== 'Version') {
      hasExtraSettings = true;
    }
  }

  const reasons: NotificationReadOnlyReason[] = [];
  if (!/^https?:\/\//i.test(endpoint)) {
    reasons.push('endpoint');
  }
  if (hasExtraSettings) {
    reasons.push('topicSettings');
  }
  const state = canonical({
    ...attributes,
    EndPoint: {
      ...details,
      EndpointArgs: String(details.EndpointArgs ?? '')
        .split('&')
        .sort(),
    },
  });
  return { endpoint, verifySsl: effectiveVerifySsl(endpoint, verifySsl), reasons, state };
};

/** The ARN RGW gives a topic. The built-in storage engine has one zonegroup, "default" */
const topicArnFor = (name: string): string => `arn:aws:sns:default::${name}`;

/** How many names are tried for the topic of one endpoint */
const TOPIC_NAMES_TRIED = 5;

/** Whether a topic says what S4 writes for this endpoint and certificate setting, and nothing else */
const isAsWritten = (topic: TopicInfo, endpoint: string, verifySsl: boolean): boolean =>
  topic.endpoint === endpoint &&
  topic.verifySsl === effectiveVerifySsl(endpoint, verifySsl) &&
  topic.reasons.every((reason) => reason === 'endpoint') &&
  !(topic.state as Record<string, unknown>).Policy;

/**
 * The S4 topic for an endpoint and certificate setting. A topic is created only
 * under a name that is free. One that exists with these settings is used as it
 * is, and one that was changed by someone else is left alone: writing it again
 * would undo that change, so the next name is taken.
 */
const createTopic = async (
  sns: SNSClient,
  endpoint: string,
  verifySsl: boolean,
): Promise<{ arn: string; created: boolean }> => {
  const baseName = topicNameFor(endpoint, verifySsl);
  for (let attempt = 1; attempt <= TOPIC_NAMES_TRIED; attempt++) {
    const name = attempt === 1 ? baseName : `${baseName}-${attempt}`;
    const existing = await describeTopic(sns, topicArnFor(name));
    if (existing.endpoint === null && existing.state === 'missing') {
      return { arn: await putTopic(sns, name, endpoint, verifySsl), created: true };
    }
    if (isAsWritten(existing, endpoint, verifySsl)) {
      return { arn: topicArnFor(name), created: false };
    }
  }
  throw new Error(`No free topic name: "${baseName}" and its variants were all changed by someone else`);
};

const toRawRule = (config: TopicConfiguration, xml: string): RawRule => {
  const filter = /<Filter>([\s\S]*?)<\/Filter>/.exec(xml)?.[1] ?? '';
  const rule: RawRule = {
    id: config.Id ?? '',
    topicArn: config.TopicArn ?? '',
    events: config.Events ?? [],
    unsupportedFilter: filter.replace(/<S3Key>[\s\S]*?<\/S3Key>|<S3Key\s*\/>/g, '').trim() !== '',
    config,
    xml,
  };
  for (const { Name, Value } of config.Filter?.Key?.FilterRules ?? []) {
    const name = Name?.toLowerCase();
    if (name === 'prefix' || name === 'suffix') {
      rule[name] = Value || undefined;
    } else {
      rule.unsupportedFilter = true;
    }
  }
  return rule;
};

/** Read the bucket's rules together with their raw XML */
const readConfig = async (s3: S3Client, bucket: string): Promise<{ rules: RawRule[]; xml: string }> => {
  const command = new GetBucketNotificationConfigurationCommand({ Bucket: bucket });
  let xml = '';
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const response = result.response as { body: unknown };
      const body = await s3.config.streamCollector(response.body);
      xml = new TextDecoder().decode(body);
      response.body = body; // the stream is consumed: hand the bytes to the SDK parser
      return result;
    },
    { step: 'deserialize', priority: 'low', name: 's4CaptureNotificationXml' },
  );
  const parsed = (await s3.send(command)).TopicConfigurations ?? [];

  // RGW escapes all text, so these tags cannot occur inside a value
  const blocks = xml.match(/<TopicConfiguration>[\s\S]*?<\/TopicConfiguration>/g) ?? [];
  if (blocks.length !== parsed.length) {
    throw new Error(`Unexpected notification configuration XML: ${blocks.length} blocks for ${parsed.length} rules`);
  }

  return {
    rules: parsed.map((config, index) => toRawRule(config, blocks[index])),
    xml,
  };
};

/** `topicStates` is in the order of the ARNs */
const revisionOf = (xml: string, topicStates: Map<string, unknown>): string =>
  createHash('sha256')
    .update(JSON.stringify([xml, [...topicStates]]))
    .digest('hex')
    .slice(0, 32);

/**
 * Read the rules and look up each distinct topic once. The revision covers the
 * rules and their topics, since either can change without the other.
 */
const readRules = async (
  { s3, sns }: Clients,
  bucket: string,
): Promise<{ rules: ReadRule[]; revision: string; xml: string; topicStates: Map<string, unknown> }> => {
  const { rules, xml } = await readConfig(s3, bucket);

  const arns = [...new Set(rules.map((rule) => rule.topicArn))].sort();
  const topics = new Map(await Promise.all(arns.map(async (arn) => [arn, await describeTopic(sns, arn)] as const)));
  const topicStates = new Map(arns.map((arn) => [arn, topics.get(arn)!.state]));

  return {
    revision: revisionOf(xml, topicStates),
    xml,
    topicStates,
    rules: rules.map((rule) => {
      const topic = topics.get(rule.topicArn)!;
      const reasons: NotificationReadOnlyReason[] = [
        ...(rule.unsupportedFilter ? (['filter'] as const) : []),
        ...topic.reasons,
        ...(rule.events.includes(UNKNOWN_EVENT) ? (['event'] as const) : []),
        ...(rules.filter((other) => other.id === rule.id).length > 1 ? (['duplicateId'] as const) : []),
      ];
      return {
        ...rule,
        notification: {
          id: rule.id,
          topicArn: rule.topicArn,
          endpoint: topic.endpoint,
          verifySsl: topic.verifySsl,
          events: rule.events,
          ...(rule.prefix && { prefix: rule.prefix }),
          ...(rule.suffix && { suffix: rule.suffix }),
          readOnly: reasons.length > 0,
          ...(reasons.length > 0 && { readOnlyReasons: reasons }),
        },
      };
    }),
  };
};

const isKeepEntry = (entry: NotificationSaveEntry): entry is NotificationKeepInput => entry.readOnly === true;

const toDesiredRule = (entry: NotificationRuleInput & { id: string }): DesiredRule => ({
  id: entry.id,
  endpoint: entry.endpoint,
  verifySsl: effectiveVerifySsl(entry.endpoint, entry.verifySsl !== false),
  events: [...new Set(entry.events)],
  prefix: entry.prefix || undefined,
  suffix: entry.suffix || undefined,
});

const toTopicConfiguration = (rule: DesiredRule, topicArn: string): TopicConfiguration => {
  const filterRules = [
    ...(rule.prefix ? [{ Name: 'prefix' as const, Value: rule.prefix }] : []),
    ...(rule.suffix ? [{ Name: 'suffix' as const, Value: rule.suffix }] : []),
  ];
  return {
    Id: rule.id,
    TopicArn: topicArn,
    Events: rule.events as S3Event[],
    ...(filterRules.length > 0 && { Filter: { Key: { FilterRules: filterRules } } }),
  };
};

/** RGW can change the letter case of an event (Noncurrent is stored as NonCurrent) */
const eventKey = (events: string[]): string =>
  JSON.stringify([...new Set(events.map((event) => event.toLowerCase()))].sort());

/** Events and key filter of two rules are the same */
const sameSelection = (a: RawRule | DesiredRule, b: RawRule | DesiredRule): boolean =>
  eventKey(a.events) === eventKey(b.events) && a.prefix === b.prefix && a.suffix === b.suffix;

const putRules = async (s3: S3Client, bucket: string, configs: TopicConfiguration[]): Promise<void> => {
  try {
    await s3.send(
      new PutBucketNotificationConfigurationCommand({
        Bucket: bucket,
        NotificationConfiguration: { TopicConfigurations: configs },
      }),
    );
  } catch (error: any) {
    // ext4 answers 507 when full. XFS answers a plain 500, which is passed on
    if (error?.$metadata?.httpStatusCode === HttpStatus.INSUFFICIENT_STORAGE) {
      throw new NotificationError(
        'NotificationLimitReached',
        HttpStatus.INSUFFICIENT_STORAGE,
        "This bucket's storage for notification rules is full. Remove rules or shorten their URLs.",
      );
    }
    throw error;
  }
};

/**
 * Remove one rule with RGW's `DELETE /<bucket>?notification=<id>` extension, by
 * redirecting a signed GET. It is deliberately not built on DeleteBucketCommand:
 * if the rewrite ever failed, that would delete the bucket.
 */
const sendDelete = async (s3: S3Client, bucket: string, id: string): Promise<void> => {
  if (!id) {
    throw new Error('Refusing to delete a notification with an empty ID: RGW would remove every rule');
  }
  const command = new GetBucketNotificationConfigurationCommand({ Bucket: bucket });
  command.middlewareStack.add(
    (next) => (args) => {
      const request = args.request as { method: string; query: Record<string, string> };
      request.method = 'DELETE';
      request.query = { notification: id };
      return next(args);
    },
    { step: 'build', name: 's4DeleteBucketNotification' },
  );
  await s3.send(command);
};

/** A stored rule together with what S4 reports about it */
type ReadRule = RawRule & { notification: StoredNotification };

/** What a rule does, apart from its ID */
const ruleState = (rule: RawRule): string =>
  JSON.stringify([rule.topicArn, eventKey(rule.events), rule.prefix, rule.suffix]);

/**
 * Bring the rules touched by a failed save back to their former state. Any DELETE
 * or PUT, including those made here, may have been applied although it was
 * reported as failed, so each round starts from what is actually stored. An ID is
 * cleared before its rule is put back, so that it never ends up stored twice.
 *
 * Does not throw: the caller reports the error that made the save fail. Rules
 * that could not be put back are logged, the only record left of them. Their
 * topic ARN leads to the full endpoint, which is not logged.
 *
 * @param previous - The rules that were to be removed or rewritten, as they were
 * @param added - IDs that did not exist before
 */
const restoreRules = async (s3: S3Client, bucket: string, previous: ReadRule[], added: string[]): Promise<void> => {
  const { pausesMs } = restoreSettings;
  const former = new Map(previous.map((rule) => [rule.id, rule]));
  let failure: unknown;
  /** What was stored at the last look, or undefined if it could not be read */
  let current: RawRule[] | undefined;
  let wrong = new Set<string>();

  for (let round = 0; round <= pausesMs.length; round++) {
    if (round > 0) {
      await new Promise((resolve) => setTimeout(resolve, pausesMs[round - 1]));
    }
    try {
      current = (await readConfig(s3, bucket)).rules;
    } catch (error) {
      failure = error;
      current = undefined;
      continue;
    }
    const stored = current;
    wrong = new Set(
      [...former.keys(), ...added].filter((id) => {
        const found = stored.filter((rule) => rule.id === id);
        const before = former.get(id);
        return before ? found.length !== 1 || ruleState(found[0]) !== ruleState(before) : found.length > 0;
      }),
    );
    if (wrong.size === 0) {
      return;
    }
    if (round === pausesMs.length) {
      break;
    }

    const notCleared = new Set<string>();
    for (const { id } of current.filter((rule) => wrong.has(rule.id))) {
      try {
        await sendDelete(s3, bucket, id);
      } catch (error) {
        failure = error;
        notCleared.add(id);
      }
    }
    // One at a time, so that one rule RGW refuses does not keep the others out
    for (const rule of previous.filter(({ id }) => wrong.has(id) && !notCleared.has(id))) {
      try {
        await putRules(s3, bucket, [rule.config]);
      } catch (error) {
        failure = error;
      }
    }
  }

  logFailedRestore(bucket, previous, current, wrong, failure);
};

/**
 * Log each rule that is no longer stored as it was, on one line so that nothing
 * is cut off
 */
const logFailedRestore = (
  bucket: string,
  previous: ReadRule[],
  current: RawRule[] | undefined,
  wrong: Set<string>,
  failure: unknown,
): void => {
  // If the bucket cannot be read, any of them may be missing
  const lost = previous.filter(
    (before) => !current?.some((rule) => rule.id === before.id && ruleState(rule) === ruleState(before)),
  );
  const summary = current
    ? `IDs to check: ${JSON.stringify([...wrong])}`
    : 'The bucket could not be read, so the rules listed as lost may still be there';
  logger.error(
    `Failed to restore notification rules of bucket "${bucket}" after a failed save. ${summary}. ` +
      `Last error: ${JSON.stringify(sanitizeErrorForLogging(failure).message)}`,
  );
  for (const { notification, config } of lost) {
    const { id, topicArn, endpoint, events } = notification;
    const rule = { id, topicArn, endpoint: endpoint && loggableEndpoint(endpoint), events, filter: config.Filter };
    logger.error(`Lost notification rule of bucket "${bucket}": ${JSON.stringify(rule)}`);
  }
};

const changedError = (): NotificationError =>
  new NotificationError(
    'NotificationsChanged',
    HttpStatus.CONFLICT,
    'The notification configuration of this bucket was changed by someone else. Reload it and try again.',
  );

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** All notification rules of a bucket, including those made with other tools */
export const listNotifications = async (bucket: string): Promise<NotificationList> => {
  const { rules, revision } = await readRules(getClients(), bucket);
  return { notifications: rules.map((rule) => rule.notification), revision };
};

/**
 * Replace the bucket's editable rules with `entries`. Read-only rules are never
 * sent, changed or removed.
 *
 * New and edited rules are written before others are removed, and a rule that
 * moves to another topic is replaced on its own, to keep the time without it
 * short. If the bucket has no room for that, all rules being removed or changed
 * are deleted first and the new ones written together.
 *
 * New and changed endpoint URLs are stored normalized (`normalizeEndpoint`). An
 * endpoint sent back as it was read is never rewritten.
 *
 * Not atomic. If a request fails, the rules it touched are put back as they
 * were. Should that fail too it is logged, and rules may be missing: repeating
 * the request does not necessarily repair this. An error from the final check
 * leaves the changes in place.
 *
 * @param bucket - Bucket name
 * @param entries - The wanted rules; `readOnly: true` entries leave that ID alone
 * @param revision - If given, fail unless the rules and their topics still have
 *   this revision, both at the start and right before the first write
 */
export const saveNotifications = (bucket: string, entries: NotificationSaveEntry[], revision?: string): Promise<void> =>
  withBucketLock(bucket, async () => {
    const clients = getClients();
    const { s3, sns } = clients;
    for (const entry of entries) {
      if (!isKeepEntry(entry)) {
        assertSupportedEvents(entry.events);
        assertNoCredentials(normalizeEndpoint(entry.endpoint));
      }
    }

    const stored = await readRules(clients, bucket);
    if (revision !== undefined && revision !== stored.revision) {
      throw changedError();
    }

    // Validate everything before changing anything
    const keep = new Set<string>();
    const inputs: NotificationRuleInput[] = [];
    for (const entry of entries) {
      if (isKeepEntry(entry)) {
        keep.add(entry.id);
      } else {
        inputs.push(entry);
      }
    }
    const inputIds = new Set<string>();
    for (const { id } of inputs) {
      if (!id) {
        continue;
      }
      // Repeated `readOnly` entries are fine: that is how rules sharing an ID are listed
      if (inputIds.has(id) || keep.has(id)) {
        throw new NotificationError(
          'DuplicateNotificationId',
          HttpStatus.BAD_REQUEST,
          `Notification ID "${id}" is used more than once`,
        );
      }
      inputIds.add(id);
      if (stored.rules.some((rule) => rule.id === id && rule.notification.readOnly)) {
        throw new NotificationError(
          'ReadOnlyNotification',
          HttpStatus.CONFLICT,
          `Notification "${id}" is read-only and cannot be changed`,
        );
      }
    }

    const editable = new Map(stored.rules.filter((rule) => !rule.notification.readOnly).map((rule) => [rule.id, rule]));
    const removed = [...editable.keys()].filter((id) => !inputIds.has(id) && !keep.has(id));

    // Work out what to write
    const usedIds = new Set([...stored.rules.map((rule) => rule.id), ...inputIds, ...keep]);
    const changes: { rule: DesiredRule; previous?: ReadRule; keptTopic?: string }[] = [];
    for (const input of inputs) {
      const id = input.id || newId(usedIds);
      const previous = editable.get(id);
      const endpoint =
        input.endpoint === previous?.notification.endpoint ? input.endpoint : normalizeEndpoint(input.endpoint);
      const rule = toDesiredRule({ ...input, id, endpoint });
      const sameTopic =
        previous !== undefined &&
        previous.notification.endpoint === rule.endpoint &&
        previous.notification.verifySsl === rule.verifySsl;
      if (sameTopic && sameSelection(previous, rule)) {
        continue;
      }
      changes.push({ rule, previous, keptTopic: sameTopic ? previous.topicArn : undefined });
    }
    changes.filter(({ keptTopic }) => !keptTopic).forEach(({ rule }) => assertEndpointLength(rule.endpoint));

    // All topics are created before any rule changes
    const writes: { rule: DesiredRule; topicArn: string; previous?: ReadRule }[] = [];
    const topicArns = new Map<string, string>();
    /** The S4 topics the changed rules are to use, and whether this save made them */
    const usedTopics = new Map<string, { rule: DesiredRule; created: boolean }>();
    for (const { rule, previous, keptTopic } of changes) {
      let topicArn = keptTopic;
      if (!topicArn) {
        const name = topicNameFor(rule.endpoint, rule.verifySsl);
        topicArn = topicArns.get(name);
        if (!topicArn) {
          const { arn, created } = await createTopic(sns, rule.endpoint, rule.verifySsl);
          usedTopics.set(arn, { rule, created });
          topicArns.set(name, (topicArn = arn));
        }
      }
      writes.push({ rule, topicArn, previous });
    }
    if (writes.length === 0 && removed.length === 0) {
      return;
    }
    // Creating topics takes a while, so look again right before the first write.
    // RGW has no conditional write, so a change made from here on can be missed
    const now = revision === undefined ? undefined : await readRules(clients, bucket);
    // A rule would copy whatever its topic says by now
    for (const [arn, { rule, created }] of usedTopics) {
      if (!isAsWritten(await describeTopic(sns, arn), rule.endpoint, rule.verifySsl)) {
        throw changedError();
      }
      // A rule's topic that had been deleted is back because this save made it.
      // That is no change by someone else
      if (created && stored.topicStates.has(arn) && now?.topicStates.has(arn)) {
        now.topicStates.set(arn, stored.topicStates.get(arn));
      }
    }
    if (now && revision !== revisionOf(now.xml, now.topicStates)) {
      throw changedError();
    }

    const toConfigs = (list: typeof writes) => list.map(({ rule, topicArn }) => toTopicConfiguration(rule, topicArn));
    // A rule changing topic must be removed before it is added, or RGW would keep both
    const moved = writes.filter(({ previous, topicArn }) => previous && previous.topicArn !== topicArn);
    const inPlace = writes.filter((write) => !moved.includes(write));
    /** The rules about to be removed or rewritten, as they are now */
    const before = [
      ...removed.map((id) => editable.get(id)!),
      ...writes.filter(({ previous }) => previous).map(({ previous }) => previous!),
    ];
    const added = writes.filter(({ previous }) => !previous).map(({ rule }) => rule.id);

    const applyWithSmallestGap = async (): Promise<void> => {
      if (inPlace.length > 0) {
        await putRules(s3, bucket, toConfigs(inPlace));
      }
      for (const id of removed) {
        await sendDelete(s3, bucket, id);
      }
      for (const write of moved) {
        await sendDelete(s3, bucket, write.rule.id);
        await putRules(s3, bucket, toConfigs([write]));
      }
    };
    // Whether this fits depends only on the wanted list, not on the order of its entries
    const applyAfterMakingRoom = async (): Promise<void> => {
      for (const { id } of before) {
        await sendDelete(s3, bucket, id);
      }
      if (writes.length > 0) {
        await putRules(s3, bucket, toConfigs(writes));
      }
    };

    try {
      try {
        await applyWithSmallestGap();
      } catch (error) {
        if (error.code !== 'NotificationLimitReached' || before.length === 0) {
          throw error;
        }
        try {
          await applyAfterMakingRoom();
        } catch (retryError) {
          logger.error(
            { bucket, error: sanitizeErrorForLogging(retryError) },
            'Failed to save notification rules after making room',
          );
          throw error;
        }
      }
    } catch (error) {
      await restoreRules(s3, bucket, before, added);
      throw error;
    }

    // RGW loses concurrent changes without reporting it, so check the result
    const result = (await readConfig(s3, bucket)).rules;
    const written = new Set(writes.map(({ rule }) => rule.id));
    const untouched = stored.rules.filter((rule) => !written.has(rule.id) && !removed.includes(rule.id));
    const asExpected =
      result.length === untouched.length + writes.length &&
      untouched.every((rule) => result.some((other) => other.xml === rule.xml)) &&
      writes.every(({ rule, topicArn }) =>
        result.some((other) => other.id === rule.id && other.topicArn === topicArn && sameSelection(other, rule)),
      );
    if (!asExpected) {
      throw changedError();
    }
  });

/**
 * Remove one rule, whoever created it
 */
export const deleteNotification = (bucket: string, id: string): Promise<void> =>
  withBucketLock(bucket, async () => {
    const { s3 } = getClients();
    const matches = (await readConfig(s3, bucket)).rules.filter((rule) => rule.id === id);
    if (!id || matches.length === 0) {
      throw new NotificationError('NotFound', HttpStatus.NOT_FOUND, 'Notification not found');
    }
    if (matches.length > 1) {
      throw new NotificationError(
        'AmbiguousNotificationId',
        HttpStatus.CONFLICT,
        `Several notifications share the ID "${id}", so S4 cannot tell which one to remove`,
      );
    }
    await sendDelete(s3, bucket, id);
    if ((await readConfig(s3, bucket)).rules.some((rule) => rule.id === id)) {
      throw changedError();
    }
  });

/**
 * Add a rule from S4's former notification store, unless its ID already exists.
 * Certificate verification is on, as it was when S4 delivered the events itself,
 * and the endpoint is normalized, as the client S4 used then did.
 *
 * @returns 'exists' if a rule with this ID was already there, else 'imported'
 * @throws An error with `refusesEntry: true` if RGW refuses what the entry says
 */
export const importNotification = (
  bucket: string,
  entry: NotificationEntry & { id: string },
): Promise<'imported' | 'exists'> =>
  withBucketLock(bucket, async () => {
    const { s3, sns } = getClients();
    if (!entry.id) {
      throw new Error('Cannot import a notification without an ID');
    }
    assertSupportedEvents(entry.events);
    assertSupportedEndpoint(entry.endpoint);
    if ((await readConfig(s3, bucket)).rules.some((rule) => rule.id === entry.id)) {
      return 'exists';
    }
    const rule = toDesiredRule({ ...entry, endpoint: normalizeEndpoint(entry.endpoint), verifySsl: true });
    let topicArn: string;
    try {
      ({ arn: topicArn } = await createTopic(sns, rule.endpoint, rule.verifySsl));
      await putRules(s3, bucket, [toTopicConfiguration(rule, topicArn)]);
    } catch (error: any) {
      // RGW answers 400 to a malformed access key too, but the same clients have
      // just read the bucket, so here a 400 is about what was sent
      if (error?.$metadata?.httpStatusCode === HttpStatus.BAD_REQUEST) {
        error.refusesEntry = true;
      }
      throw error;
    }
    if (!(await readConfig(s3, bucket)).rules.some((other) => other.id === rule.id && other.topicArn === topicArn)) {
      throw changedError();
    }
    return 'imported';
  });
