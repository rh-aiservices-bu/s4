import { ClientRequest, IncomingMessage } from 'http';

export interface SilenceWatch {
  /** Watch the body of this answer from now on */
  answered: (response: IncomingMessage) => void;
  stop: () => void;
}

/**
 * Tells when a download has been silent for too long while data was awaited.
 *
 * A socket timeout cannot do this: it also counts the time in which the download is held back
 * because the destination has not taken what has arrived. Here that time does not count, and
 * the full limit starts again when the download goes on.
 *
 * @param onSilent - Called once, when nothing has arrived for limitMs, headers included
 */
export function watchSilence(request: ClientRequest, limitMs: number, onSilent: () => void): SilenceWatch {
  let response: IncomingMessage | undefined;
  let received: number | undefined;
  let since = Date.now();

  const timer = setInterval(
    () => {
      // Everything has arrived, or nothing more will
      if (response?.complete || response?.destroyed) return stop();

      const bytes = request.socket?.bytesRead ?? 0;
      const held = response && (response.isPaused() || response.readableLength >= response.readableHighWaterMark);
      if (held || bytes !== received) {
        received = bytes;
        since = Date.now();
      } else if (Date.now() - since >= limitMs) {
        stop();
        onSilent();
      }
    },
    Math.min(1000, limitMs / 5),
  );
  const stop = () => clearInterval(timer);

  return {
    answered: (answer) => {
      response = answer;
      since = Date.now();
    },
    stop,
  };
}
