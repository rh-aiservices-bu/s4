import { copyText } from '@app/utils/clipboard';

// jsdom defines neither navigator.clipboard nor document.execCommand; these
// named views let each case install and remove the globals it needs.
const navWithClipboard = window.navigator as { clipboard?: unknown };
const docWithExecCommand = document as unknown as { execCommand?: unknown };

describe('copyText', () => {
  afterEach(() => {
    delete navWithClipboard.clipboard;
    delete docWithExecCommand.execCommand;
  });

  it('resolves true and writes the text when navigator.clipboard is available', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
      writable: true,
    });

    await expect(copyText('/ibm/ibm-granite/')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('/ibm/ibm-granite/');
  });

  it('falls back to execCommand and removes the textarea when clipboard is absent', async () => {
    delete navWithClipboard.clipboard;
    const execCommand = jest.fn(() => true);
    docWithExecCommand.execCommand = execCommand;

    await expect(copyText('/ibm/ibm-granite/')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('resolves false when execCommand reports failure', async () => {
    delete navWithClipboard.clipboard;
    docWithExecCommand.execCommand = jest.fn(() => false);

    await expect(copyText('/ibm/ibm-granite/')).resolves.toBe(false);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('resolves false without throwing when neither API exists', async () => {
    delete navWithClipboard.clipboard;
    delete docWithExecCommand.execCommand;

    await expect(copyText('/ibm/ibm-granite/')).resolves.toBe(false);
  });
});
