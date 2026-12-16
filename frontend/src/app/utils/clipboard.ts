/**
 * Copy text to the clipboard, working outside secure contexts.
 *
 * Prefers the async Clipboard API and falls back to the deprecated
 * document.execCommand('copy') trick when navigator.clipboard is
 * unavailable (plain HTTP) or refuses the write.
 *
 * @param text - The text to copy
 * @returns Resolves true when the text was copied, false otherwise.
 *          Never rejects.
 */
export const copyText = async (text: string): Promise<boolean> => {
  const clipboard = navigator.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Clipboard API exists but refused (e.g. no transient activation):
      // fall through to the legacy path.
    }
  }

  if (typeof document.execCommand !== 'function') {
    // jsdom and very old browsers expose no execCommand; fail visibly, don't throw.
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  document.body.appendChild(textarea);
  try {
    textarea.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
};
