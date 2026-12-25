import { base64Decode, base64Encode } from '@app/utils/encoding';

// Node's encoders, as the reference
/* eslint-disable no-restricted-syntax */
const urlSafe = (value: string) => Buffer.from(value).toString('base64url');
const standard = (value: string) => Buffer.from(value).toString('base64');
/* eslint-enable no-restricted-syntax */

// Their standard base64 contains "/", "+" or "="
const NAMES = [
  'so?.txt',
  'a>b~c?.txt',
  'folder/sub/ф.bin',
  '日本語のファイル.txt',
  '中文/报告?.txt',
  '50% + 1.txt',
  '🚀.md',
];

describe('base64Encode', () => {
  it.each(NAMES)('writes %s with nothing that has a meaning in a URL', (name) => {
    expect(base64Encode(name)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(base64Encode(name)).toBe(urlSafe(name));
    expect(base64Decode(base64Encode(name))).toBe(name);
  });

  it('is exercised by names that differ in the two alphabets', () => {
    for (const char of ['/', '+', '=']) {
      expect(NAMES.map(standard).join(' ')).toContain(char);
    }
  });

  it('keeps an invisible byte order mark at the start of a name', () => {
    const name = '\uFEFFreport.txt';
    expect(base64Decode(base64Encode(name))).toBe(name);
  });

  it('round-trips many random Unicode names', () => {
    for (let i = 0; i < 2000; i++) {
      const name = Array.from({ length: 1 + (i % 40) }, () => {
        const code = Math.floor(Math.random() * 0x2ffff);
        // Surrogates are not characters
        return String.fromCodePoint(code >= 0xd800 && code <= 0xdfff ? 0x3f : code || 1);
      }).join('');
      expect(base64Encode(name)).toBe(urlSafe(name));
      expect(base64Decode(base64Encode(name))).toBe(name);
    }
  });
});

describe('base64Decode', () => {
  it.each(NAMES)('still reads %s in standard base64, as in an old bookmark', (name) => {
    expect(base64Decode(standard(name))).toBe(name);
  });
});
