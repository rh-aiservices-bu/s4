import * as React from 'react';
import apiClient from '@app/utils/apiClient';
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';

/** How often the job is asked for while the import dialog is closed */
export const IMPORT_POLL_MS = 3000;

const MAX_RECONNECT_ATTEMPTS = 5;

export interface ImportFileProgress {
  file: string;
  loaded?: number;
  total?: number;
  status?: string;
  error?: string;
}

interface JobState {
  error?: string | null;
  status?: string;
  files?: (ImportFileProgress & { destinationPath?: string })[];
}

export type ImportEnd = 'completed' | 'failed' | 'cancelled';

export interface ImportProgressHandlers {
  onFiles: (files: ImportFileProgress[]) => void;
  /** endedUnseen: the job had ended while the dialog was closed, and the dialog has just been opened again */
  onEnd: (status: ImportEnd, endedUnseen: boolean) => void;
  /** The server does not know the job (any more) */
  onGone: (reason: string) => void;
  /** The progress stream cannot be had: the job is asked for now and then instead */
  onConnectionLost: () => void;
}

/**
 * Follows an import job: over a progress stream while its dialog is open, and by asking for it now and then
 * while the dialog is closed, so that its end is still reported. Nothing is asked after the job's end,
 * or once the dialog or the page is gone.
 */
export function useImportProgress(
  jobId: string | null,
  isDialogOpen: boolean,
  isPaused: boolean,
  handlers: ImportProgressHandlers,
): void {
  const latest = React.useRef(handlers);
  latest.current = handlers;
  // Kept for the job, however often the dialog is opened and closed
  const job = React.useRef({ id: '', wasClosed: false, attempts: 0, ended: false });

  React.useEffect(() => {
    if (!jobId || isPaused) return;
    if (job.current.id !== jobId) job.current = { id: jobId, wasClosed: false, attempts: 0, ended: false };
    // A cancelled job keeps its id: its end has been reported, and is not asked for again
    if (job.current.ended) return;

    let stopped = false;
    let source: EventSource | null = null;
    let timer: number | undefined;
    let isFirstState = true;

    const stop = () => {
      stopped = true;
      window.clearTimeout(timer);
      source?.close();
      source = null;
    };

    const handle = (state: JobState) => {
      // An error without a status is the stream's answer for a job that is not there
      if (!state.status && state.error) {
        stop();
        latest.current.onGone(state.error);
        return;
      }
      const endedUnseen = isDialogOpen && isFirstState && job.current.wasClosed;
      isFirstState = false;
      if (state.files) {
        latest.current.onFiles(state.files.map((f) => ({ ...f, file: f.file ?? f.destinationPath })));
      }
      const { status } = state;
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        stop();
        job.current.ended = true;
        latest.current.onEnd(status, endedUnseen);
      }
    };

    const poll = () => {
      timer = window.setTimeout(() => {
        apiClient
          .get(`/transfer/${jobId}`)
          .then((response) => {
            if (stopped) return;
            // Only the end matters while nobody is watching
            const state = response.data as JobState;
            if (isDialogOpen || (state.status !== 'queued' && state.status !== 'active')) handle(state);
            if (!stopped) poll();
          })
          .catch((error) => {
            if (stopped) return;
            if (error?.response?.status === 404) handle({ error: 'Job not found' });
            else poll();
          });
      }, IMPORT_POLL_MS);
    };

    // One failure says little. After several, the job is followed without a stream
    const reconnect = () => {
      if (job.current.attempts < MAX_RECONNECT_ATTEMPTS) {
        timer = window.setTimeout(connect, Math.min(1000 * 2 ** job.current.attempts++, 30000));
      } else {
        latest.current.onConnectionLost();
        poll();
      }
    };

    const connect = () => {
      createAuthenticatedEventSource(jobId, 'transfer')
        .then((eventSource) => {
          // The dialog or the page may have gone while the ticket was asked for
          if (stopped) {
            eventSource.close();
            return;
          }
          source = eventSource;
          eventSource.onmessage = (event) => {
            if (!stopped) handle(JSON.parse(event.data));
          };
          eventSource.onerror = () => {
            eventSource.close();
            if (!stopped) reconnect();
          };
        })
        .catch((error) => {
          if (stopped) return;
          console.error('[useImportProgress] Failed to create the progress stream:', error);
          reconnect();
        });
    };

    if (isDialogOpen) {
      connect();
    } else {
      job.current.wasClosed = true;
      poll();
    }
    return stop;
  }, [jobId, isDialogOpen, isPaused]);
}

/** Follows one job: there can be several, and a hook cannot be called for each */
export const ImportFollower = ({
  jobId,
  isDialogOpen,
  isPaused,
  handlers,
}: {
  jobId: string;
  isDialogOpen: boolean;
  isPaused: boolean;
  handlers: ImportProgressHandlers;
}): null => {
  useImportProgress(jobId, isDialogOpen, isPaused, handlers);
  return null;
};
