/**
 * Which outgoing requests skip the proxy: loopback hosts always, and the hosts
 * listed in no_proxy / NO_PROXY. The supported entries are described in
 * docs/deployment/configuration.md.
 *
 * The one exception is the webhook endpoint test, which has to take the route of
 * the storage engine (libcurl) instead: see engineProxyFor.
 */
import type { AxiosProxyConfig } from 'axios';
import { BlockList, isIP } from 'net';

export interface ProxyUrls {
  httpProxy: string;
  httpsProxy: string;
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** Lower case, without the brackets of an IPv6 literal or a trailing dot */
const normalizeHost = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');

const ipType = (host: string): 'ipv4' | 'ipv6' | null => (isIP(host) === 4 ? 'ipv4' : isIP(host) === 6 ? 'ipv6' : null);

/** Whether an IP address is the one, or inside the CIDR block, that an entry names */
const matchesAddress = (pattern: string, address: string, type: 'ipv4' | 'ipv6'): boolean => {
  const [, base, prefix] = /^([^/]*)(?:\/(\d{1,3}))?$/.exec(pattern) ?? [];
  const network = normalizeHost(base ?? '');
  const networkType = ipType(network);
  if (!networkType) return false;

  const bits = networkType === 'ipv4' ? 32 : 128;
  const length = prefix === undefined ? bits : Number(prefix);
  if (length > bits) return false;

  const list = new BlockList();
  list.addSubnet(network, length, networkType);
  return list.check(address, type);
};

const matchesEntry = (entry: string, hostname: string, port: number): boolean => {
  // [ipv6], [ipv6]:port or host:port. A bare IPv6 address has no port
  const withPort = /^(\[[^\]]*\])(?::(\d+))?$/.exec(entry) ?? /^([^:]*):(\d+)$/.exec(entry);
  const [pattern, entryPort] = withPort ? [withPort[1], withPort[2]] : [entry, undefined];
  if (entryPort && Number(entryPort) !== port) return false;
  if (pattern === '*') return true;

  const type = ipType(hostname);
  if (type) return matchesAddress(pattern, hostname, type);

  const domain = normalizeHost(pattern).replace(/^\*?\./, '');
  return hostname === domain || hostname.endsWith(`.${domain}`);
};

/**
 * Tell whether a request to this URL must be sent directly, without a proxy
 *
 * @param url - Target URL
 * @returns false if the URL cannot be parsed
 */
export const shouldBypassProxy = (url: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const hostname = normalizeHost(parsed.hostname);
  const type = ipType(hostname);
  if (hostname === 'localhost' || (type && loopback.check(hostname, type))) return true;

  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  // Read on every call, lower case first, as curl does
  return (process.env.no_proxy || process.env.NO_PROXY || '')
    .split(/[,\s]+/)
    .some((entry) => entry !== '' && matchesEntry(entry, hostname, port));
};

/** The proxies to use for a request to `url`: none if it must be sent directly */
export const proxiesFor = (url: string, proxies: ProxyUrls): ProxyUrls =>
  shouldBypassProxy(url) ? { httpProxy: '', httpsProxy: '' } : proxies;

/**
 * no_proxy / NO_PROXY as libcurl reads it. Unlike the rules above, loopback hosts
 * are not exempt, `*` counts only as the whole value, ports and `*.` are not
 * understood, and a blank that no comma follows ends the list
 */
const engineReachesDirectly = (hostname: string): boolean => {
  const list = process.env.no_proxy || process.env.NO_PROXY || '';
  if (list === '*') return true;

  const type = ipType(hostname);
  for (const part of list.split(',')) {
    const [entry, ...rest] = part.trim().split(/[ \t]+/);
    if (entry && type) {
      const [network, prefix] = entry.split('/');
      const bits = type === 'ipv4' ? 32 : 128;
      // libcurl reads the prefix as C's atoi does, and takes 0, or none, to mean the address itself
      const length = parseInt(prefix ?? '', 10) || bits;
      if (ipType(network) === type && length > 0 && length <= bits) {
        const block = new BlockList();
        block.addSubnet(network, length, type);
        if (block.check(hostname, type)) return true;
      }
    } else if (entry) {
      const domain = normalizeHost(entry).replace(/^\./, '');
      if (hostname === domain || hostname.endsWith(`.${domain}`)) return true;
    }
    if (rest.length) break;
  }
  return false;
};

/**
 * The proxy through which the storage engine delivers to a webhook. It reads the
 * variables of the container, not the proxy settings of the web UI
 *
 * @param url - Webhook URL, http or https
 * @returns the proxy in the form axios takes, or false for a direct connection
 * @throws if the URL or the proxy variable cannot be parsed. The message never holds
 * any part of the variable, which may contain a password
 */
export const engineProxyFor = (url: string): AxiosProxyConfig | false => {
  const target = new URL(url);
  const { env } = process;
  // For http, only the lower case name counts
  const value =
    (target.protocol === 'https:' ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy) ||
    env.all_proxy ||
    env.ALL_PROXY;
  if (!value || engineReachesDirectly(normalizeHost(target.hostname))) return false;

  // libcurl refuses these, but URL accepts them or reads part of a password as the host
  const rest = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f]|@.*@|[/?#].*@/.test(rest)) {
    throw new Error(
      'The proxy variable of the container is not a valid URL: remove spaces and line breaks, and percent-encode its user name and password',
    );
  }
  // libcurl takes these literally, but URL does not
  const escaped = value.replace(/%(?![0-9a-f]{2})/gi, '%25').replace(/\\/g, '%5C');

  const withScheme = escaped.includes('://') ? escaped : `http://${escaped}`;
  const proxy = new URL(withScheme);
  // libcurl's default port is 1080. URL drops an explicit 80 or 443, so look for it
  const defaultPort = proxy.protocol === 'https:' ? 443 : /:80\/?$/.test(withScheme) ? 80 : 1080;
  return {
    protocol: proxy.protocol,
    host: proxy.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: Number(proxy.port) || defaultPort,
    ...((proxy.username || proxy.password) && {
      auth: { username: decodeURIComponent(proxy.username), password: decodeURIComponent(proxy.password) },
    }),
  };
};
