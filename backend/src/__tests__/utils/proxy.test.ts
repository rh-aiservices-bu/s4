import { engineProxyFor, proxiesFor, shouldBypassProxy } from '../../utils/proxy';

describe('shouldBypassProxy', () => {
  const original = { lower: process.env.no_proxy, upper: process.env.NO_PROXY };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  beforeEach(() => {
    delete process.env.no_proxy;
    delete process.env.NO_PROXY;
  });

  afterAll(() => {
    restore('no_proxy', original.lower);
    restore('NO_PROXY', original.upper);
  });

  it.each([
    'http://localhost:7480',
    'http://LOCALHOST.:7480',
    'https://127.0.0.1',
    'http://127.255.0.9:80/path',
    'http://127.1:7480',
    'http://[::1]:7480',
    'http://[::ffff:127.0.0.1]:7480',
  ])('always skips the proxy for loopback %s', (url) => {
    expect(shouldBypassProxy(url)).toBe(true);
  });

  it.each([
    'http://example.com',
    'http://localhost.example.com',
    'http://128.0.0.1',
    'http://10.0.0.1',
    'http://[::2]',
    'not a url',
  ])('uses the proxy for %s without NO_PROXY', (url) => {
    expect(shouldBypassProxy(url)).toBe(false);
  });

  it.each([
    ['example.com', 'http://example.com', true],
    ['example.com', 'https://a.b.EXAMPLE.com.', true],
    ['.example.com', 'http://example.com', true],
    ['.example.com', 'http://a.example.com', true],
    ['*.example.com', 'http://a.example.com', true],
    ['EXAMPLE.com.', 'http://a.example.com', true],
    ['example.com', 'http://badexample.com', false],
    ['a.example.com', 'http://example.com', false],
    ['other, example.com ,more', 'http://example.com', true],
    ['other example.com', 'http://example.com', true],
    ['*', 'https://anything.test', true],
    ['other,*', 'https://anything.test', true],
    ['example.com:8080', 'http://example.com:8080', true],
    ['example.com:8080', 'http://example.com:8081', false],
    ['example.com:80', 'http://example.com', true],
    ['example.com:443', 'https://example.com', true],
    ['example.com:443', 'http://example.com', false],
    ['10.1.2.3', 'http://10.1.2.3', true],
    ['10.1.2.3:9000', 'http://10.1.2.3:9000', true],
    ['10.1.2.3:9000', 'http://10.1.2.3', false],
    ['1.2.3', 'http://10.1.2.3', false],
    ['.2.3', 'http://10.1.2.3', false],
    ['10.0.0.0/8', 'http://10.200.0.1', true],
    ['10.0.0.0/8', 'http://11.0.0.1', false],
    ['10.0.0.0/8', 'http://ten.example.com', false],
    ['10.0.0.0/33', 'http://10.0.0.1', false],
    ['10.0.0.0/', 'http://10.0.0.1', false],
    ['fd00::1', 'http://[fd00:0:0::1]', true],
    ['[fd00::1]', 'http://[fd00::1]:9000', true],
    ['[fd00::1]:9000', 'http://[fd00::1]:9000', true],
    ['[fd00::1]:9000', 'http://[fd00::1]:9001', false],
    ['fd00::/8', 'http://[fd12::5]', true],
    ['fd00::/8', 'http://[fe80::5]', false],
  ])('NO_PROXY=%s and %s', (noProxy, url, expected) => {
    process.env.NO_PROXY = noProxy;
    expect(shouldBypassProxy(url)).toBe(expected);
  });

  it('reads no_proxy before NO_PROXY, on every call', () => {
    process.env.NO_PROXY = 'upper.test';
    expect(shouldBypassProxy('http://upper.test')).toBe(true);
    process.env.no_proxy = 'lower.test';
    expect(shouldBypassProxy('http://lower.test')).toBe(true);
    expect(shouldBypassProxy('http://upper.test')).toBe(false);
  });

  it('empties both proxies for a bypassed URL only', () => {
    const proxies = { httpProxy: 'http://a:1', httpsProxy: 'http://b:2' };
    expect(proxiesFor('http://localhost:7480', proxies)).toEqual({ httpProxy: '', httpsProxy: '' });
    expect(proxiesFor('https://example.com', proxies)).toBe(proxies);
  });
});

describe('engineProxyFor', () => {
  const NAMES = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap((n) => [n, n.toUpperCase()]);
  const original = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  const clear = () => NAMES.forEach((name) => delete process.env[name]);

  beforeEach(clear);

  afterAll(() => {
    clear();
    for (const [name, value] of Object.entries(original)) {
      if (value !== undefined) process.env[name] = value;
    }
  });

  const hostOf = (url: string): string | false => {
    const proxy = engineProxyFor(url);
    return proxy && proxy.host;
  };

  it.each<[Record<string, string>, string, string | false]>([
    [{}, 'http://example.com', false],
    [{ HTTP_PROXY: 'http://upper:1' }, 'http://example.com', false],
    [{ http_proxy: 'http://lower:1' }, 'http://localhost:9000', 'lower'],
    [{ http_proxy: 'http://lower:1' }, 'https://example.com', false],
    [{ HTTPS_PROXY: 'http://upper:1' }, 'https://localhost', 'upper'],
    [{ HTTPS_PROXY: 'http://upper:1', https_proxy: 'http://lower:1' }, 'https://example.com', 'lower'],
    [{ all_proxy: 'http://all:1', HTTP_PROXY: 'http://upper:1' }, 'http://example.com', 'all'],
    [{ ALL_PROXY: 'http://all:1' }, 'https://example.com', 'all'],
  ])('%j sends %s through %s', (env, url, expected) => {
    Object.assign(process.env, env);
    expect(hostOf(url)).toBe(expected);
  });

  // Each row was checked against the libcurl of the storage engine image (8.12.1)
  it.each<[string, string, boolean]>([
    ['*', 'http://a.test', true],
    ['x,*', 'http://a.test', false],
    ['*,x', 'http://a.test', false],
    ['example.test', 'http://a.example.test', true],
    ['.example.test', 'http://example.test', true],
    ['*.example.test', 'http://a.example.test', false],
    ['EXAMPLE.test.', 'http://a.example.test.', true],
    ['x, example.test', 'http://example.test', true],
    ['x example.test', 'http://example.test', false],
    ['example.test x', 'http://example.test', true],
    ['example.test:80', 'http://example.test', false],
    ['localhost', 'http://localhost:1', true],
    ['127.0.0.1', 'http://localhost:1', false],
    ['localhost', 'http://127.0.0.1:1', false],
    ['127.0.0.0/8', 'http://127.0.0.1:1', true],
    ['127.0.0.1:1', 'http://127.0.0.1:1', false],
    ['10.0.0.0/0', 'http://127.0.0.1:1', false],
    ['127.0.0.0/33', 'http://127.0.0.1:1', false],
    ['127.0.0.1/-1', 'http://127.0.0.1:1', false],
    ['127.0.0.1/0', 'http://127.0.0.1:1', true],
    ['127.0.0.0/8x', 'http://127.0.0.1:1', true],
  ])('with NO_PROXY=%s, reaches %s directly: %s', (noProxy, url, direct) => {
    Object.assign(process.env, { http_proxy: 'http://p:1', NO_PROXY: noProxy });
    expect(engineProxyFor(url) === false).toBe(direct);
  });

  it.each([
    'http://user:s3cr@t@proxy.test:3128',
    'user:s3cr@t@proxy.test:3128',
    'http://user:s3cret@proxy.test:3128\n',
    'http://user:s3cret@proxy.test:3128\r\n',
    'http://user:s3cret@proxy.test:3128 ',
    ' http://user:s3cret@proxy.test:3128',
    'http://user:s3 cret@proxy.test:3128',
    'http://user:s3cr\x01t@proxy.test:3128',
    'http://user:s3/cret@proxy.test:3128',
    'http://user:s3?cret@proxy.test:3128',
    'http://user:s3#cret@proxy.test:3128',
    'http://user:12/s3cret@proxy.test:3128',
    'http://us/er:s3cret@proxy.test:3128',
  ])('refuses %j, as libcurl does, without repeating any of it', (value) => {
    process.env.http_proxy = value;
    expect(() => engineProxyFor('http://example.com')).toThrow(
      /^The proxy variable of the container is not a valid URL: [a-z ,-]+$/i,
    );
  });

  it.each(['50%', 'a%zz', 'a%4', 'p%w%', 'a\\b', 'p:w;=,&', 'p<w>^|{}"', 'pässw', 'a\u00a0b'])(
    'takes the password %j as written, as libcurl does',
    (password) => {
      process.env.http_proxy = `http://user:${password}@proxy.test:3128`;
      expect(engineProxyFor('http://example.com')).toMatchObject({
        host: 'proxy.test',
        auth: { username: 'user', password },
      });
    },
  );

  it('takes the port and the decoded credentials from the variable', () => {
    process.env.http_proxy = 'user:p%40ss@proxy.test:3128';
    expect(engineProxyFor('http://example.com')).toEqual({
      protocol: 'http:',
      host: 'proxy.test',
      port: 3128,
      auth: { username: 'user', password: 'p@ss' },
    });
    process.env.http_proxy = 'http://proxy.test';
    expect(engineProxyFor('http://example.com')).toMatchObject({ port: 1080 });
    process.env.http_proxy = 'http://proxy.test:80';
    expect(engineProxyFor('http://example.com')).toMatchObject({ port: 80 });
  });
});
