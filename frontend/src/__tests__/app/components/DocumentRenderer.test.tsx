import React from 'react';
import { render, screen } from '@testing-library/react';
import DocumentRenderer from '@app/components/DocumentRenderer/DocumentRenderer';

jest.mock('@patternfly/react-code-editor', () => ({
  CodeEditor: ({ code }: { code: string }) => <pre data-testid="code">{code}</pre>,
  Language: {},
}));

const preview = (fileName: string, bytes: number[]) => {
  render(<DocumentRenderer fileName={fileName} fileData={btoa(String.fromCharCode(...bytes))} />);
};
// eslint-disable-next-line no-restricted-syntax
const utf8 = (text: string) => Array.from(Buffer.from(text, 'utf8'));
const shown = () => screen.getByTestId('code').textContent;

describe('the preview of a text file', () => {
  it.each([
    ['UTF-8', utf8('ж 日本 café'), 'ж 日本 café'],
    ['UTF-8 with a byte order mark', [0xef, 0xbb, 0xbf, ...utf8('ж')], 'ж'],
    ['UTF-16', [0xff, 0xfe, 0x36, 0x04], 'ж'],
    ['UTF-16, big end first', [0xfe, 0xff, 0x04, 0x36], 'ж'],
    ['an older Western encoding', [0x63, 0x61, 0x66, 0xe9], 'café'],
  ])('reads %s', (_label, bytes, text) => {
    preview('a.txt', bytes);

    expect(shown()).toBe(text);
  });

  it('shows a .bash file', () => {
    preview('a.bash', utf8('echo'));

    expect(shown()).toBe('echo');
  });
});
