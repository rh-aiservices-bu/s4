import * as React from 'react';

/**
 * PatternFly's focus trap turns itself off on Escape, and on a press outside
 * the dialog (the backdrop, a toast, a tooltip), through its own listeners on the
 * document. After that Tab leaves the dialog, and a question opened by the same
 * key press never gets the focus.
 *
 * While the calling component is mounted, both are stopped on their way down,
 * before the listeners of PatternFly see them. Listeners in the capture phase of
 * the document, such as those of tooltips, still do.
 *
 * @param onEscape - What Escape does instead. Not called during an IME
 *   composition, where the key belongs to the input method
 */
const useModalGuard = (onEscape: () => void): void => {
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      // 229: how some browsers report a key that the input method takes
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat) onEscape();
    };
    const onPress = (event: Event) => {
      const target = event.target as Element;
      if (target.closest('[role="dialog"]')) return;
      // The click still happens
      event.stopPropagation();
      // Keeps the focus where it is. Text, for example of a toast, stays selectable
      if (event.type === 'mousedown' && target.closest('.pf-v6-c-backdrop, button, a')) event.preventDefault();
    };

    const { body } = document;
    body.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPress, true);
    window.addEventListener('touchstart', onPress, true);
    return () => {
      body.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPress, true);
      window.removeEventListener('touchstart', onPress, true);
    };
  }, [onEscape]);
};

export default useModalGuard;
