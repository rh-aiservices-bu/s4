/**
 * Sends an upload again when the server answers "429 Too Many Requests", after the time it
 * names. The pause is shared, so that one refusal holds back every upload still to be sent.
 */

export interface UploadPause {
  /** Time (ms since the epoch) before which nothing is to be sent */
  until: number;
}

const DEFAULT_WAIT_SECONDS = 60; // The server's rate limit window
const MAX_WAIT_SECONDS = 300;
/** A file refused this many times fails, so that no upload waits for ever */
export const MAX_REFUSALS = 30;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const waitMilliseconds = (error: any): number => {
  const seconds = Number(error.response.data?.retryAfter ?? error.response.headers?.['retry-after'] ?? NaN);
  return 1000 * (Number.isFinite(seconds) ? Math.min(Math.max(seconds, 1), MAX_WAIT_SECONDS) : DEFAULT_WAIT_SECONDS);
};

const sleep = (milliseconds: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener('abort', done);
  });

/**
 * Calls `send` once no pause is in force, and again after each 429. Aborting `signal` ends
 * the wait with an error, and nothing more is sent.
 */
export async function uploadWhenAllowed(
  send: () => Promise<void>,
  { pause, signal, onWaiting }: { pause: UploadPause; signal: AbortSignal; onWaiting: (waiting: boolean) => void },
): Promise<void> {
  let refusals = 0;
  for (;;) {
    while (!signal.aborted && pause.until > Date.now()) {
      onWaiting(true);
      await sleep(pause.until - Date.now(), signal);
    }
    if (signal.aborted) throw new Error('Upload cancelled');
    onWaiting(false);
    try {
      return await send();
    } catch (error) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (signal.aborted || (error as any).response?.status !== 429 || ++refusals >= MAX_REFUSALS) throw error;
      pause.until = Math.max(pause.until, Date.now() + waitMilliseconds(error));
    }
  }
}
