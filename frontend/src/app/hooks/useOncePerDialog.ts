import * as React from 'react';

/**
 * One request at a time for each showing of a dialog, so that a second click or Enter sends nothing more.
 * A dialog that has been closed and opened again is another one: it can send its own request, and the
 * answer to the old one must not touch it.
 */
export const useOncePerDialog = (isOpen: boolean) => {
  const dialog = React.useRef(0);
  const running = React.useRef<number | null>(null);
  const [isRunning, setIsRunning] = React.useState(false);

  React.useEffect(() => {
    if (isOpen) return;
    dialog.current += 1;
    setIsRunning(false);
  }, [isOpen]);

  /** `isSameDialog` tells the request whether the dialog that sent it is still the one that is shown */
  const run = React.useCallback(async (request: (isSameDialog: () => boolean) => Promise<void>) => {
    const own = dialog.current;
    if (running.current === own) return;
    running.current = own;
    setIsRunning(true);
    const isSameDialog = () => own === dialog.current;
    try {
      await request(isSameDialog);
    } finally {
      if (isSameDialog()) {
        running.current = null;
        setIsRunning(false);
      }
    }
  }, []);

  return { isRunning, run };
};
