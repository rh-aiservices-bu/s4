import React from 'react';
import { act, render, screen } from '@testing-library/react';
import DocumentRenderer from '@app/components/DocumentRenderer/DocumentRenderer';

jest.mock('@patternfly/react-code-editor', () => ({
  CodeEditor: ({ code, isDarkTheme }: { code: string; isDarkTheme?: boolean }) => (
    <pre data-testid="code" data-dark={isDarkTheme}>
      {code}
    </pre>
  ),
  Language: {},
}));

const preview = (fileName: string, bytes: number[]) => {
  render(<DocumentRenderer fileName={fileName} fileData={btoa(String.fromCharCode(...bytes))} />);
};
// eslint-disable-next-line no-restricted-syntax
const utf8 = (text: string) => Array.from(Buffer.from(text, 'utf8'));
const shown = () => screen.getByTestId('code').textContent;
/** With bytes that UTF-8 cannot hold at these places */
const damaged = (bytes: number[], places: number[]) => bytes.map((byte, i) => (places.includes(i) ? 0xff : byte));
const punctuation: Record<string, number> = { '„': 0x84, '“': 0x93, '’': 0x92 };
const windows1252 = (text: string) => Array.from(text, (c) => punctuation[c] ?? c.charCodeAt(0));

describe('the preview of a text file', () => {
  it.each([
    ['UTF-8', utf8('ж 日本 café'), 'ж 日本 café'],
    ['UTF-8 with a byte order mark', [0xef, 0xbb, 0xbf, ...utf8('ж')], 'ж'],
    ['UTF-16', [0xff, 0xfe, 0x36, 0x04], 'ж'],
    ['UTF-16, big end first', [0xfe, 0xff, 0x04, 0x36], 'ж'],
    ['an older Western encoding', [0x63, 0x61, 0x66, 0xe9], 'café'],
    ['an older Western encoding with many accents', [0xe9, 0x74, 0xe9, 0x20, 0xe0, 0x20, 0x66, 0xea], 'été à fê'],
    ['UTF-8 with one bad byte', [...utf8('журнал '), 0xff, ...utf8(' ok')], 'журнал \ufffd ok'],
    ['UTF-8 cut in the middle of a character', utf8('日本').slice(0, 5), '日\ufffd'],
    ['short German with a bad byte', [...utf8('Grüße aus '), 0xff, ...utf8('Köln')], 'Grüße aus \ufffdKöln'],
    ['short German with a damaged letter', damaged(utf8('Grüße aus Köln'), [3]), 'Gr\ufffd\ufffdße aus Köln'],
    [
      'ten Japanese characters with a damaged byte',
      damaged(utf8('日本語の文章ですよね'), [1]),
      '\ufffd\ufffd\ufffd本語の文章ですよね',
    ],
  ])('reads %s', (_label, bytes, text) => {
    preview('a.txt', bytes);

    expect(shown()).toBe(text);
  });

  it('reads long German text with many damaged bytes as UTF-8', () => {
    const sentence = 'Die Straßen in Köln sind für Fußgänger schön und ruhig. ';
    const bytes = utf8(sentence.repeat(23));
    preview(
      'a.txt',
      damaged(
        bytes,
        Array.from({ length: 20 }, (_, i) => 30 + i * 61),
      ),
    );

    expect(shown()).toContain('Die Straßen in Köln sind für Fußgänger schön');
  });

  const western = [
    'Grüße aus Köln',
    'Äpfel, Öl und Übermut: die Straße führt „zurück“.',
    'Déjà vu à l’été, où ça ? « Très bien », répondit-il.',
    '¿Qué pasó mañana? ¡Niño, ven aquí! Información útil.',
    'ÉTÉ À PÂQUES',
    'é',
  ].flatMap((text) => [text, `${text} `.repeat(40)]);

  it.each(western)('reads the Windows-1252 text %#', (text) => {
    preview('a.txt', windows1252(text));

    expect(shown()).toBe(text);
  });

  it('shows a .bash file', () => {
    preview('a.bash', utf8('echo'));

    expect(shown()).toBe('echo');
  });
});

describe('the preview of an image', () => {
  it.each([
    ['logo.svg', 'image/svg+xml'],
    ['a,b.png', 'image/png'],
    ['photo #1.jpg', 'image/jpeg'],
    ['icon.ico', 'image/x-icon'],
  ])('shows %s as %s, in an image element', (fileName, type) => {
    preview(fileName, [1, 2, 3]);
    expect(screen.getByRole('img', { name: fileName })).toHaveAttribute('src', `data:${type};base64,AQID`);
  });
});

describe('the preview editor and the theme', () => {
  afterEach(() => document.documentElement.classList.remove('pf-v6-theme-dark'));

  it('follows the theme, also while it is open', async () => {
    document.documentElement.classList.add('pf-v6-theme-dark');
    preview('a.txt', [97]);
    expect(screen.getByTestId('code')).toHaveAttribute('data-dark', 'true');
    await act(async () => document.documentElement.classList.remove('pf-v6-theme-dark'));
    expect(screen.getByTestId('code')).toHaveAttribute('data-dark', 'false');
  });
});
