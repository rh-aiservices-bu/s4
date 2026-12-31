import { REDACTED_SECRET as R, maskProxyUrl, resolveProxyUrl } from '../../utils/secretRedaction';

describe('maskProxyUrl', () => {
  it.each([
    '',
    'http://proxy:8080',
    'https://proxy.example.com:8443/',
    'http://[::1]:3128',
    'proxy:8080',
    '10.0.0.1:8080',
    'proxy.example.com',
    'http://@proxy:8080',
  ])('shows "%s" unchanged, as it holds no credentials', (value) => {
    expect(maskProxyUrl(value)).toBe(value);
  });

  it.each([
    ['http://alice:s3cret@proxy:8080', `http://alice:${R}@proxy:8080`],
    ['HTTP://Alice:s3cret@Proxy:80/', `HTTP://Alice:${R}@Proxy:80/`],
    ['http://dom%5Calice:s3%40cret%3A@proxy:8080', `http://dom%5Calice:${R}@proxy:8080`],
    ['http://alice:s3:cr@et@proxy:8080', `http://alice:${R}@proxy:8080`],
    ['http://:s3cret@proxy:8080', `http://:${R}@proxy:8080`],
    ['socks5://alice:s3cret@proxy:1080', `socks5://alice:${R}@proxy:1080`],
    // A backslash ends the authority, as in `new URL()`
    ['http://alice:s3cret@proxy:8080\\path', `http://alice:${R}@proxy:8080\\path`],
    // A user name without a password may be an access token
    ['http://s3cret@proxy:8080', `http://${R}@proxy:8080`],
    ['http://s3cret:@proxy:8080', `http://${R}:@proxy:8080`],
  ])('masks "%s"', (value, shown) => {
    expect(maskProxyUrl(value)).toBe(shown);
    // and the shown form resolves back to exactly the saved value
    expect(resolveProxyUrl(shown, value)).toBe(value);
  });

  it.each([
    'alice:s3cret@proxy:8080',
    's3cret@proxy:8080',
    'http:alice:s3cret@proxy:8080',
    'http:///alice:s3cret@proxy:8080',
    'http://alice:s3/cret@proxy:8080',
    'http://alice:12/s3cret@proxy:8080',
    'http://alice:s3#cret@proxy:8080',
    'http://alice:s3?cret@proxy:8080',
    'http://alice:s3\\cret@proxy:8080',
    'http://alice:s3cret@proxy:8080\\@other.example.com',
    ' http://alice:s3cret@proxy:8080',
    'http://alice:s3cret@proxy:8080 ',
    'http://alice:s3cret',
    'http://alice:s3cret@[bad',
    'http://alice:s3cret@',
  ])('hides all of "%s", which cannot be split reliably', (value) => {
    expect(maskProxyUrl(value)).toBe(R);
    expect(resolveProxyUrl(R, value)).toBe(value);
  });
});

describe('resolveProxyUrl', () => {
  it('returns a value without the placeholder as it is', () => {
    expect(resolveProxyUrl('http://other:pw@host:1', 'http://alice:s3cret@proxy:8080')).toBe('http://other:pw@host:1');
  });

  it('allows the path to change, as it is not sent to the proxy', () => {
    expect(resolveProxyUrl(`http://alice:${R}@proxy:8080/`, 'http://alice:s3cret@proxy:8080')).toBe(
      'http://alice:s3cret@proxy:8080/',
    );
  });

  it('refuses to substitute a saved value that holds the placeholder itself', () => {
    const saved = `http://alice:${R}@proxy:8080`;
    expect(resolveProxyUrl(R, saved)).toBeNull();
    expect(resolveProxyUrl(saved, saved)).toBeNull();
  });

  it('refuses a second placeholder that would be left in the result', () => {
    expect(resolveProxyUrl(`http://alice:${R}@proxy:8080/${R}`, 'http://alice:s3cret@proxy:8080')).toBeNull();
  });

  it.each([
    [`http://${R}@evil:8080`, 'http://s3cret@proxy:8080'],
    [`http://${R}:pw@proxy:8080`, 'http://s3cret@proxy:8080'],
    [`http://${R}:@proxy:8080`, 'http://s3cret@proxy:8080'],
    [`http://alice:${R}@proxy:8080`, 'http://s3cret@proxy:8080'],
    [`http://${R}@proxy:8080`, 'http://alice:s3cret@proxy:8080'],
    [`http://alice:${R}@proxy:8080`, 'http://proxy:8080'],
    [`http://alice:${R}@proxy:8080`, 'alice:s3cret@proxy:8080'],
  ])('refuses "%s" against "%s"', (submitted, saved) => {
    expect(resolveProxyUrl(submitted, saved)).toBeNull();
  });
});
