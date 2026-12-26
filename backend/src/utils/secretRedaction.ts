/**
 * Masking of saved secrets in the settings API.
 *
 * A saved secret is never returned to a client. The client receives
 * REDACTED_SECRET in its place and sends it back to mean "keep the saved value".
 */

export const REDACTED_SECRET = '***REDACTED***';

/**
 * Resolve a submitted secret (S3 secret key, HuggingFace token).
 *
 * @returns the value to use, or null when the placeholder was sent and there is
 * no saved secret to put in its place
 */
export const resolveSecret = (submitted: string, saved: string): string | null => {
  if (submitted !== REDACTED_SECRET) return submitted;
  if (!saved || saved === REDACTED_SECRET) return null;
  return saved;
};

interface ProxyUrlParts {
  scheme: string;
  /** undefined when the URL has no user-info part */
  user?: string;
  /** undefined when the user-info part has no ':' */
  password?: string;
  hostPort: string;
  rest: string;
}

// The URL is taken apart as text, not with `new URL()`, so that a value is shown
// and stored exactly as entered (no lower-casing, re-encoding or added slash).
// The authority ends at the first / \ ? or #.
const SCHEME_URL = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\\?#]*)([\s\S]*)$/;
const HOST_PORT = /^(\[[0-9A-Fa-f:.]+\]|[^@:[\]\\\s%]+)(:\d*)?$/;
const BARE_HOST_PORT = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:\d{1,5})?\/?$/;

/**
 * Split a proxy URL into its parts.
 *
 * @returns null when the value is not understood well enough to tell where a
 * secret could be, in which case no part of it may be shown
 */
const parseProxyUrl = (value: string): ProxyUrlParts | null => {
  const match = SCHEME_URL.exec(value);
  if (!match) return null;
  const [, scheme, authority, rest] = match;

  const at = authority.lastIndexOf('@');
  const userInfo = at === -1 ? undefined : authority.slice(0, at);
  const hostPort = authority.slice(at + 1);

  // An '@' after the authority usually is an unencoded '/', '?' or '#' in a password
  if (rest.includes('@') || !HOST_PORT.test(hostPort)) return null;
  try {
    new URL(value);
  } catch {
    return null;
  }

  if (userInfo === undefined) return { scheme, hostPort, rest };
  const colon = userInfo.indexOf(':');
  return colon === -1
    ? { scheme, user: userInfo, hostPort, rest }
    : { scheme, user: userInfo.slice(0, colon), password: userInfo.slice(colon + 1), hostPort, rest };
};

const buildProxyUrl = ({ scheme, user, password, hostPort, rest }: ProxyUrlParts): string => {
  if (user === undefined) return `${scheme}${hostPort}${rest}`;
  const userInfo = password === undefined ? user : `${user}:${password}`;
  return `${scheme}${userInfo}@${hostPort}${rest}`;
};

/**
 * Which part of the user-info is secret: the password, or, when there is none,
 * the user name (some proxies take an access token there).
 */
const secretSlot = ({ user, password }: ProxyUrlParts): 'password' | 'user' | null => {
  if (password) return 'password';
  return user ? 'user' : null;
};

/**
 * Form of a saved proxy URL that is safe to return to a client.
 *
 * - `scheme://user:password@host:port` - only the password is replaced
 * - `scheme://token@host:port` - the user name is replaced
 * - no credentials - returned unchanged
 * - anything that cannot be taken apart reliably - replaced as a whole
 */
export const maskProxyUrl = (value: string): string => {
  if (!value) return '';
  if (!value.includes('@') && BARE_HOST_PORT.test(value)) return value;

  const parts = parseProxyUrl(value);
  if (!parts) return REDACTED_SECRET;

  const slot = secretSlot(parts);
  return slot ? buildProxyUrl({ ...parts, [slot]: REDACTED_SECRET }) : value;
};

/**
 * Resolve a submitted proxy URL against the saved value of the same proxy.
 *
 * The saved secret is put back only when the scheme, user name, host and port are
 * exactly those of the saved URL. Otherwise a caller could have it sent to a
 * proxy of their choosing.
 *
 * @returns the URL to use, or null when the placeholder cannot be resolved
 */
export const resolveProxyUrl = (submitted: string, saved: string): string | null => {
  if (!submitted.includes(REDACTED_SECRET)) return submitted;
  if (!saved || saved.includes(REDACTED_SECRET)) return null;
  // The whole saved value goes back where it already is
  if (submitted === REDACTED_SECRET) return saved;

  const next = parseProxyUrl(submitted);
  const current = parseProxyUrl(saved);
  if (!next || !current) return null;

  const slot = secretSlot(current);
  if (!slot || next[slot] !== REDACTED_SECRET) return null;

  const sameTarget =
    next.scheme === current.scheme &&
    next.hostPort === current.hostPort &&
    (slot === 'user'
      ? (next.password === undefined) === (current.password === undefined) && !next.password
      : next.user === current.user);
  if (!sameTarget) return null;

  const resolved = buildProxyUrl({ ...next, [slot]: current[slot] });
  return resolved.includes(REDACTED_SECRET) ? null : resolved;
};
