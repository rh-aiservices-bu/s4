import { serverReason } from '@app/utils/serverReason';

const failed = (data: unknown) => ({ response: { data } });
const body = JSON.stringify({ error: 'Not Found', message: 'Broken link' });

describe('serverReason', () => {
  it('reads the message out of an answer that was asked for as a blob', async () => {
    const blob = new Blob([body]);
    // jsdom has no Blob.text()
    Object.defineProperty(blob, 'text', { value: async () => body });

    expect(await serverReason(failed(blob))).toBe('Broken link');
  });

  it('takes the message of a parsed answer, and nothing from other errors', async () => {
    expect(await serverReason(failed({ message: 'Broken link' }))).toBe('Broken link');
    expect(await serverReason(new Error('network'))).toBeUndefined();
  });
});
