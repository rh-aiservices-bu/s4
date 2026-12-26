/**
 * A small in-process imitation of RGW's notification behaviour, over HTTP.
 *
 * Used instead of aws-sdk-client-mock, which replaces `send()`: the middleware
 * that reads the raw XML and issues the DELETE extension would never run.
 */
import http from 'http';
import { AddressInfo } from 'net';

export interface FakeRule {
  id: string;
  topicArn: string;
  events: string[];
  /** Inner XML of <Filter>, verbatim */
  filter: string;
}

export interface FakeRequest {
  op: 'GetConfig' | 'PutConfig' | 'DeleteNotification' | 'CreateTopic' | 'GetTopicAttributes';
  bucket?: string;
  /** DeleteNotification: the notification ID */
  id?: string;
  /** PutConfig: a rule had no <Id> element */
  missingId?: boolean;
  /** PutConfig: the rules sent */
  rules?: FakeRule[];
  /** CreateTopic: name. GetTopicAttributes: ARN */
  topic?: string;
  attributes?: Record<string, string>;
}

export interface FakeFailure {
  status: number;
  code: string;
  message?: string;
  /** Apply the change anyway, if RGW would accept it: it is only reported as failed */
  applied?: boolean;
}

export interface FakeTopic {
  endpoint: string;
  args: string;
  opaqueData?: string;
}

const ARN_PREFIX = 'arn:aws:sns:default::';

/** The events the real RGW accepts */
const EVENTS = new Set(
  Object.entries({
    ObjectCreated: ['*', 'Put', 'Post', 'Copy', 'CompleteMultipartUpload'],
    ObjectRemoved: ['*', 'Delete', 'DeleteMarkerCreated'],
    ObjectLifecycle: ['*'],
    'ObjectLifecycle:Expiration': ['*', 'Current', 'NonCurrent', 'Noncurrent', 'DeleteMarker', 'AbortMultipartUpload'],
    'ObjectLifecycle:Transition': ['*', 'Current', 'NonCurrent', 'Noncurrent'],
    LifecycleExpiration: ['*', 'Delete', 'DeleteMarkerCreated'],
    ObjectSynced: ['*', 'Create', 'Delete'],
    Replication: ['*', 'Create', 'Delete'],
    ObjectRestore: ['*', 'Post', 'Completed', 'Delete'],
  }).flatMap(([group, names]) => names.map((name) => `s3:${group}:${name}`)),
);

/** How RGW stores an accepted event */
const storedEvent = (event: string): string =>
  event === 's3:ObjectLifecycle:Expiration:AbortMultipartUpload'
    ? 's3:UnknownEvent'
    : event.replace(/:Noncurrent$/, ':NonCurrent');

/** Why RGW refuses a push endpoint, if it does */
const endpointError = (endpoint: string): string | undefined => {
  const printable = !/[^ -~]/.test(endpoint);
  // Anything shaped like "user:password@" counts, wherever in the URL it is
  if (printable && /^[a-z]+:\/\/[^:]+:[^@]+@./i.test(endpoint)) {
    return 'Topic contains secrets that must be transmitted over a secure transport';
  }
  // A host, then optionally a port and a path. No IPv6 literals, no query without a path
  if (!printable || !/^[a-z]+:\/\/(?=[^/])[a-z0-9.-]*(:[^/?#@]*)?(\/.*)?$/i.test(endpoint)) {
    return 'Malformed URL for push-endpoint';
  }
  return undefined;
};

const unescapeXml = (text: string): string =>
  text
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

export const escapeXml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const elements = (xml: string, name: string): string[] =>
  [...xml.matchAll(new RegExp(`<${name}(?: [^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))].map((match) => match[1]);

export class FakeRgw {
  buckets = new Map<string, FakeRule[]>();
  topics = new Map<string, FakeTopic>();
  requests: FakeRequest[] = [];
  /** Requests the code under test must never send. Tests assert that this stays empty */
  violations: string[] = [];
  /** Room for one bucket's rules, in bytes of IDs, ARNs, endpoints, filters and events */
  capacity = Infinity;
  /**
   * Runs before each request is applied; return a failure to reject it, or
   * 'ignore' to report success without applying a change
   */
  hook?: (request: FakeRequest) => FakeFailure | 'ignore' | void | Promise<FakeFailure | 'ignore' | void>;
  url = '';

  private server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      this.handle(req, res, body).catch((error) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
  });

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  reset(): void {
    this.buckets.clear();
    this.topics.clear();
    this.requests = [];
    this.violations = [];
    this.capacity = Infinity;
    this.hook = undefined;
  }

  addTopic(name: string, endpoint: string, args = '', opaqueData = ''): string {
    this.topics.set(name, { endpoint, args, opaqueData });
    return `${ARN_PREFIX}${name}`;
  }

  addRule(bucket: string, id: string, topicArn: string, rule: Partial<FakeRule> = {}): void {
    this.merge(bucket, { id, topicArn, events: ['s3:ObjectCreated:*'], filter: '', ...rule });
  }

  rules(bucket: string): FakeRule[] {
    return this.buckets.get(bucket) ?? [];
  }

  size(rules: FakeRule[]): number {
    return rules.reduce((total, rule) => {
      const endpoint = this.topics.get(rule.topicArn.slice(ARN_PREFIX.length))?.endpoint ?? '';
      return total + [rule.id, rule.topicArn, endpoint, rule.filter, ...rule.events].join('').length;
    }, 0);
  }

  /** Requests that change something */
  writes(): FakeRequest[] {
    return this.requests.filter(({ op }) => op === 'PutConfig' || op === 'DeleteNotification' || op === 'CreateTopic');
  }

  private merged(existing: FakeRule[], rule: FakeRule): FakeRule[] {
    const rules = existing.filter((other) => other.id !== rule.id || other.topicArn !== rule.topicArn);
    rules.push(rule);
    const key = (r: FakeRule) => `${r.id}\n${r.topicArn}`;
    rules.sort((a, b) => (key(a) < key(b) ? -1 : 1));
    return rules;
  }

  private merge(bucket: string, rule: FakeRule): void {
    this.buckets.set(bucket, this.merged(this.rules(bucket), rule));
  }

  private parse(req: http.IncomingMessage, body: string): FakeRequest {
    const url = new URL(req.url!, this.url);
    if (req.method === 'POST' && url.pathname === '/') {
      const form = new URLSearchParams(body);
      if (form.get('Action') === 'GetTopicAttributes') {
        return { op: 'GetTopicAttributes', topic: form.get('TopicArn')! };
      }
      const attributes: Record<string, string> = {};
      for (let i = 1; form.has(`Attributes.entry.${i}.key`); i++) {
        attributes[form.get(`Attributes.entry.${i}.key`)!] = form.get(`Attributes.entry.${i}.value`)!;
      }
      return { op: 'CreateTopic', topic: form.get('Name')!, attributes };
    }

    const bucket = url.pathname.split('/')[1];
    if (req.method === 'GET') {
      return { op: 'GetConfig', bucket };
    }
    if (req.method === 'DELETE' && url.searchParams.has('notification')) {
      return { op: 'DeleteNotification', bucket, id: url.searchParams.get('notification')! };
    }
    if (req.method === 'PUT') {
      const rules = elements(body, 'TopicConfiguration').map((xml) => ({
        id: unescapeXml(elements(xml, 'Id')[0] ?? ''),
        topicArn: elements(xml, 'Topic')[0],
        events: elements(xml, 'Event'),
        filter: elements(xml, 'Filter')[0] ?? '',
      }));
      const missingId = elements(body, 'TopicConfiguration').some((xml) => !/<Id[ />]|<Id>/.test(xml));
      return { op: 'PutConfig', bucket, rules, missingId };
    }
    throw new Error(`Unexpected request ${req.method} ${req.url}`);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): Promise<void> {
    const request = this.parse(req, body);
    this.requests.push(request);
    const sns = request.op === 'CreateTopic' || request.op === 'GetTopicAttributes';

    const send = (status: number, xml = '') => {
      res.writeHead(status, { 'content-type': 'application/xml' });
      res.end(xml);
    };
    const fail = ({ status, code, message = `fake ${code}` }: FakeFailure) => {
      const error = `<Code>${code}</Code><Message>${message}</Message>`;
      send(status, sns ? `<ErrorResponse><Error>${error}</Error></ErrorResponse>` : `<Error>${error}</Error>`);
    };

    const failure = await this.hook?.(request);
    if (failure === 'ignore') {
      return send(200);
    }
    if (failure && !failure.applied) {
      return fail(failure);
    }
    /** The answer to a change that was applied */
    const done = () => (failure ? fail(failure) : send(200));
    const invalid = (message: string) => fail({ status: 400, code: 'InvalidArgument', message });

    if (request.op === 'CreateTopic') {
      const { 'push-endpoint': endpoint = '', ...others } = request.attributes!;
      if (Buffer.byteLength(endpoint, 'utf8') > 512) {
        const violation = 'CreateTopic with an endpoint over 512 bytes';
        this.violations.push(violation);
        return invalid(violation);
      }
      const refused = endpoint && endpointError(endpoint);
      if (refused) {
        return invalid(refused);
      }
      const args = Object.entries(others).map(([key, value]) => `${key}=${value}`);
      const arn = this.addTopic(request.topic!, endpoint, args.join('&'));
      return send(
        200,
        `<CreateTopicResponse><CreateTopicResult><TopicArn>${arn}</TopicArn></CreateTopicResult></CreateTopicResponse>`,
      );
    }

    if (request.op === 'GetTopicAttributes') {
      const name = request.topic!.slice(ARN_PREFIX.length);
      const topic = this.topics.get(name);
      if (!topic) {
        return fail({ status: 404, code: 'NotFound' });
      }
      const endPoint = JSON.stringify({
        EndpointAddress: topic.endpoint,
        EndpointArgs: ['Version=2010-03-31', topic.args].filter(Boolean).join('&'),
        EndpointTopic: name,
      });
      const entries = Object.entries({ Name: name, EndPoint: endPoint, OpaqueData: topic.opaqueData ?? '' })
        .map(([key, value]) => `<entry><key>${key}</key><value>${escapeXml(value)}</value></entry>`)
        .join('');
      return send(
        200,
        `<GetTopicAttributesResponse><GetTopicAttributesResult><Attributes>${entries}</Attributes>` +
          '</GetTopicAttributesResult></GetTopicAttributesResponse>',
      );
    }

    const bucket = request.bucket!;
    if (!this.buckets.has(bucket)) {
      return fail({ status: 404, code: 'NoSuchBucket' });
    }

    if (request.op === 'GetConfig') {
      const blocks = this.rules(bucket).map(
        (rule) =>
          `<TopicConfiguration><Id>${escapeXml(rule.id)}</Id><Topic>${rule.topicArn}</Topic>` +
          (rule.filter ? `<Filter>${rule.filter}</Filter>` : '') +
          rule.events.map((event) => `<Event>${event}</Event>`).join('') +
          '</TopicConfiguration>',
      );
      return send(200, `<NotificationConfiguration>${blocks.join('')}</NotificationConfiguration>`);
    }

    if (request.op === 'DeleteNotification') {
      const rules = this.rules(bucket);
      // Like RGW: an empty ID removes everything, otherwise only the first match goes
      const index = rules.findIndex((rule) => rule.id === request.id);
      const remaining = request.id ? rules.filter((_, i) => i !== index) : [];
      this.buckets.set(bucket, remaining);
      return done();
    }

    // PutConfig: all or nothing
    if (request.missingId) {
      return fail({ status: 400, code: 'MalformedXML' });
    }
    if (request.rules!.some((rule) => !rule.id)) {
      return invalid('Missing required element Id');
    }
    if (request.rules!.some((rule) => rule.events.some((event) => !EVENTS.has(event)))) {
      return invalid('Unknown Event type');
    }
    if (request.rules!.some((rule) => !this.topics.has(rule.topicArn.slice(ARN_PREFIX.length)))) {
      return fail({ status: 404, code: 'NoSuchKey' });
    }
    let rules = request.rules!.length === 0 ? [] : this.rules(bucket);
    for (const rule of request.rules!) {
      const events = rule.events.length > 0 ? rule.events : ['s3:ObjectCreated:*', 's3:ObjectRemoved:*'];
      rules = this.merged(rules, { ...rule, events: events.map(storedEvent) });
    }
    if (this.size(rules) > this.capacity) {
      return fail({ status: 507, code: 'InsufficientCapacity' });
    }
    this.buckets.set(bucket, rules);
    return done();
  }
}
