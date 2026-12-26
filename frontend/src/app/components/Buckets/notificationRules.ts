import { TFunction } from 'i18next';

/** A rule as GET /notifications/:bucketName returns it */
export interface NotificationRule {
  id: string;
  topicArn: string;
  /** null when the rule's topic cannot be read */
  endpoint: string | null;
  verifySsl: boolean | null;
  events: string[];
  prefix?: string;
  suffix?: string;
  readOnly: boolean;
  readOnlyReasons?: string[];
}

export interface RuleFormValues {
  endpoint: string;
  verifySsl: boolean;
  events: string[];
  prefix: string;
  suffix: string;
}

export type TestResult =
  | { reached: true; statusCode: number; responseTimeMs: number }
  | { reached: false; title: string; message: string; detail?: string };

/** A webhook slower than this is reported, as every upload and delete waits for it */
export const SLOW_ENDPOINT_MS = 1000;

export const EVENT_GROUPS = [
  {
    wildcard: 's3:ObjectCreated:*',
    label: 'objectCreated',
    allLabel: 'allCreated',
    events: [
      { name: 's3:ObjectCreated:Put', label: 'put' },
      { name: 's3:ObjectCreated:Copy', label: 'copy' },
      { name: 's3:ObjectCreated:CompleteMultipartUpload', label: 'multipart' },
    ],
  },
  {
    wildcard: 's3:ObjectRemoved:*',
    label: 'objectRemoved',
    allLabel: 'allRemoved',
    events: [{ name: 's3:ObjectRemoved:Delete', label: 'delete' }],
  },
];

const EVENT_NAMES: Record<string, string> = {
  's3:ObjectCreated:*': 'allCreated',
  's3:ObjectCreated:Put': 'put',
  's3:ObjectCreated:Copy': 'copy',
  's3:ObjectCreated:CompleteMultipartUpload': 'multipart',
  's3:ObjectRemoved:*': 'allRemoved',
  's3:ObjectRemoved:Delete': 'delete',
};

/** For display only: creations before removals, events without a checkbox last */
export const inDisplayOrder = (events: string[]): string[] => {
  const order = Object.keys(EVENT_NAMES);
  const rank = (event: string) => (order.includes(event) ? order.indexOf(event) : order.length);
  return [...events].sort((a, b) => rank(a) - rank(b));
};

/** Events the form has a checkbox for. Any other event of a rule is kept as it is */
export const isFormEvent = (event: string): boolean => event in EVENT_NAMES;

/** The translated name of an event, or the event itself if S4 has none for it */
export const eventName = (t: TFunction, event: string): string =>
  isFormEvent(event) ? t(`notifications.eventNames.${EVENT_NAMES[event]}`) : event;

/** The longest ID the delete route takes: `maxParamLength` of the server */
const MAX_DELETABLE_ID_LENGTH = 2048;

/**
 * Whether S4 can remove the rule with this ID. The ID is part of the URL: "." and
 * ".." are rewritten on the way, and a very long one is refused. S4 also cannot
 * tell which of two rules with one ID to remove
 */
export const canDelete = ({ id, readOnlyReasons }: NotificationRule): boolean =>
  id !== '.' && id !== '..' && id.length <= MAX_DELETABLE_ID_LENGTH && !readOnlyReasons?.includes('duplicateId');

/** The endpoint of a rule, or why there is none to show */
export const endpointText = (t: TFunction, { endpoint }: NotificationRule): string => {
  if (endpoint === null) return t('notifications.rule.endpointUnknown');
  return endpoint || t('notifications.rule.noEndpoint');
};

export const emptyForm = (): RuleFormValues => ({
  endpoint: '',
  verifySsl: true,
  events: EVENT_GROUPS.map((group) => group.wildcard),
  prefix: '',
  suffix: '',
});

export const formFromRule = (rule: NotificationRule): RuleFormValues => ({
  endpoint: rule.endpoint ?? '',
  verifySsl: rule.verifySsl ?? true,
  events: [...rule.events],
  prefix: rule.prefix ?? '',
  suffix: rule.suffix ?? '',
});

export const isHttpUrl = (endpoint: string): boolean => /^https?:\/\/.+/i.test(endpoint);
export const isHttpsUrl = (endpoint: string): boolean => /^https:\/\//i.test(endpoint);

/** A rule as PUT takes it. A certificate setting only means something for https */
export const toSaveEntry = ({ endpoint, verifySsl, events, prefix, suffix }: RuleFormValues) => ({
  endpoint,
  verifySsl: isHttpsUrl(endpoint) ? verifySsl : true,
  events,
  prefix: prefix || undefined,
  suffix: suffix || undefined,
});

/** Whether two states of the form say the same */
export const sameValues = (a: RuleFormValues, b: RuleFormValues): boolean =>
  JSON.stringify({ ...a, events: [...a.events].sort() }) === JSON.stringify({ ...b, events: [...b.events].sort() });

/** Everything about a rule that the form can overwrite */
export const ruleState = (rule: NotificationRule): string =>
  JSON.stringify([rule.endpoint, rule.verifySsl, [...rule.events].sort(), rule.prefix ?? '', rule.suffix ?? '']);

const comparableUrl = (endpoint: string): string => {
  try {
    return new URL(endpoint).href.replace(/%40/g, '@');
  } catch {
    return endpoint;
  }
};

/** Whether a stored rule already does what the form describes */
export const matchesForm = (rule: NotificationRule, form: RuleFormValues): boolean => {
  const entry = toSaveEntry(form);
  return (
    !rule.readOnly &&
    comparableUrl(rule.endpoint ?? '') === comparableUrl(entry.endpoint) &&
    ruleState({ ...rule, endpoint: entry.endpoint }) === ruleState({ ...rule, ...entry })
  );
};

/** Error codes of the API that have an explanation of their own */
const EXPLAINED_ERRORS = [
  'NotificationsNotSupported',
  'NotificationsChanged',
  'ReadOnlyNotification',
  'AmbiguousNotificationId',
  'DuplicateNotificationId',
  'NotificationLimitReached',
  'UnsupportedEvent',
  'EndpointTooLong',
  'EndpointCredentialsNotSupported',
  'NotFound',
  'NoSuchBucket',
];

interface ApiErrorResponse {
  status?: number;
  data?: { error?: string; message?: string };
}

const responseOf = (error: unknown): ApiErrorResponse | undefined =>
  (error as { response?: ApiErrorResponse } | undefined)?.response;

export const errorCode = (error: unknown): string | undefined => responseOf(error)?.data?.error;

/** What went wrong, in words for the user */
export const explainError = (t: TFunction, error: unknown): string => {
  const response = responseOf(error);
  if (!response) {
    return t('notifications.errors.network');
  }
  const code = response.data?.error ?? String(response.status);
  const message = response.data?.message ?? '';
  if (EXPLAINED_ERRORS.includes(code)) {
    return t(`notifications.errors.${code}`);
  }
  // Refused by S4 itself: the request was invalid, or there were too many
  if (code === 'Bad Request' || response.status === 429) {
    return t('notifications.errors.rejected', { message });
  }
  return t((response.status ?? 500) >= 500 ? 'notifications.errors.engineFailed' : 'notifications.errors.refused', {
    code,
    message,
  });
};

/** Why the endpoint test says it failed, as far as S4 can tell */
const TEST_FAILURES = ['timeout', 'notFound', 'refused', 'certificate', 'reset'];

export const failedTest = (t: TFunction, error: unknown): TestResult => {
  const data = (responseOf(error)?.data ?? {}) as { success?: boolean; reason?: string; detail?: string };
  // S4 sent the event, and got no complete answer
  if (data.success === false) {
    const reason = TEST_FAILURES.includes(data.reason ?? '') ? data.reason! : 'other';
    const isTimeout = reason === 'timeout';
    return {
      reached: false,
      title: t(isTimeout ? 'notifications.test.timedOut' : 'notifications.error.testFailed'),
      message: t(`notifications.test.reasons.${reason}`),
      detail: isTimeout ? undefined : data.detail,
    };
  }
  // An error code means that S4 refused the URL or the request, and sent nothing
  const title = t(errorCode(error) ? 'notifications.test.refused' : 'notifications.test.noResult');
  return { reached: false, title, message: explainError(t, error) };
};
