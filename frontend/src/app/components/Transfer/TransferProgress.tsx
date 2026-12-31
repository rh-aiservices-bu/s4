import {
  Button,
  Card,
  CardBody,
  CardTitle,
  Flex,
  FlexItem,
  Label,
  ModalBody,
  ModalFooter,
  Progress,
} from '@patternfly/react-core';
import { ModalHeader } from '@app/components/Modal/ModalHeader';
import { Alert } from '@app/components/Alert/Alert';
import { Modal } from '@app/components/Modal/Modal';
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { storageService } from '@app/services/storageService';
import { notifyError, notifyInfo, notifySuccess } from '@app/utils/notifications';
import { formatBytes } from '@app/utils/format';
import { SkippedLinks } from '@app/services/storageService';
import { describeSkippedLinks } from './skippedLinks';
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';

// Interface for individual transfer items
interface TransferItem {
  path: string;
  type: 'file' | 'directory';
}

interface TransferProgressProps {
  isOpen: boolean;
  jobId: string | null;
  sseUrl: string | null;
  onClose: () => void;
  originalItems?: TransferItem[];
  skippedLinks?: SkippedLinks;
}

// Interface for the SSE event data from backend (job-level updates)
interface JobProgressEvent {
  jobId: string;
  status: 'active' | 'completed' | 'failed' | 'cancelled';
  progress: {
    totalFiles: number;
    completedFiles: number;
    failedFiles: number;
    percentage: number;
  };
  files: Array<{
    file: string; // destinationPath
    loaded: number;
    total: number;
    status: 'queued' | 'transferring' | 'completed' | 'error';
    error?: string;
    skipped?: boolean;
  }>;
}

// Pauses between the questions about a job whose progress stream broke; the last one repeats
const RECHECK_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];

type JobStatus = 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';

/** The files that were on the way when a job ended without a word on them */
const settle = (transfers: Map<string, TransferEvent>, status: 'completed' | 'unknown') =>
  new Map(
    Array.from(transfers, ([key, transfer]) => [
      key,
      transfer.status === 'queued' || transfer.status === 'transferring'
        ? // A file that is done has all its bytes, whatever the last word from the stream was
          { ...transfer, status, loaded: status === 'completed' ? transfer.total : transfer.loaded }
        : transfer,
    ]),
  );

// What the server says of a file that a cancel left out, which has not failed
const isCancelled = (transfer: { error?: string }) =>
  transfer.error === 'Cancelled by user' || transfer.error === 'Job cancelled';

// Interface for individual file transfer state (used in component state)
interface TransferEvent {
  file: string;
  // 'unknown' for a file of a job that ended, or was lost, without saying how this file did
  status: 'queued' | 'transferring' | 'completed' | 'error' | 'unknown';
  loaded?: number;
  total?: number;
  error?: string;
  // Left as it was, because the destination had it already
  skipped?: boolean;
}

export const TransferProgress: React.FC<TransferProgressProps> = ({
  isOpen,
  jobId,
  sseUrl: _sseUrl,
  onClose,
  originalItems = [],
  skippedLinks,
}) => {
  const { t } = useTranslation('transfer');
  const [transfers, setTransfers] = React.useState<Map<string, TransferEvent>>(new Map());
  const [jobStatus, setJobStatus] = React.useState<JobStatus>('active');
  const [jobError, setJobError] = React.useState<string>();
  const [isReconnecting, setIsReconnecting] = React.useState(false);
  // Asks about the job now instead of at the end of the current pause
  const checkNowRef = React.useRef<() => void>(() => {});
  const [showCancelConfirmation, setShowCancelConfirmation] = React.useState(false);

  // Read when the stream needs them: a new function from the parent must not open another stream
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  const tRef = React.useRef(t);
  tRef.current = t;

  // Calculate selection summary with expanded file count
  // Uses React.useMemo to recalculate when transfers update (reactive to SSE events)
  const selectionSummary = React.useMemo(() => {
    const folderCount = originalItems.filter((item) => item.type === 'directory').length;
    const fileCount = originalItems.filter((item) => item.type === 'file').length;

    const selected: string[] = [];
    if (folderCount > 0) {
      selected.push(t('storage-browser:selection.folders', { count: folderCount }));
    }
    if (fileCount > 0) {
      selected.push(t('storage-browser:selection.files', { count: fileCount }));
    }
    const parts = selected.length > 0 ? [selected.join(', ')] : [];

    // Add expanded total file count if available and different from selection
    // transfers.size represents the expanded count (all files from folders + individual files)
    const expandedCount = transfers.size;
    if (expandedCount > 0 && (folderCount > 0 || expandedCount !== fileCount)) {
      parts.push(t('progress.totalFiles', { count: expandedCount }));
    }

    return parts.join(' → ');
  }, [originalItems, transfers.size, t]);

  React.useEffect(() => {
    if (!jobId) return;

    let eventSource: EventSource | null = null;
    let isLeft = false;
    let isOver = false;
    let autoClose: number | undefined;
    let recheck: number | undefined;
    let attempt = 0;
    const translate = (key: string, options?: Record<string, unknown>) => tRef.current(key, options ?? {});

    setJobStatus('active');
    setJobError(undefined);
    setIsReconnecting(false);
    setTransfers(new Map());

    // Files that the job left alone, as far as its stream has said
    const skippedFiles = new Set<string>();

    const finish = (
      status: Exclude<JobStatus, 'active'>,
      completedCount: number,
      failedCount: number,
      skippedCount = 0,
    ) => {
      isOver = true;
      window.clearTimeout(recheck);
      eventSource?.close();
      setIsReconnecting(false);
      setJobStatus(status);

      // Emit notification for job completion
      if (status === 'completed') {
        const skipped = Math.max(skippedFiles.size, skippedCount);
        const copied = Math.max(0, completedCount - skipped);
        let message = translate('progress.notifications.completed.message', { count: copied });
        if (skipped > 0) {
          message =
            copied === 0
              ? translate('progress.notifications.completed.allSkipped', { count: skipped })
              : `${message}. ${translate('progress.notifications.completed.skipped', { count: skipped })}`;
        }
        notifySuccess(translate('progress.notifications.completed.title'), message);

        // Auto-close modal on successful completion (all files transferred, no failures)
        // With links left out, it stays open to say so
        if (failedCount === 0 && !skippedLinks) {
          autoClose = window.setTimeout(() => onCloseRef.current(), 2000);
        }
      } else if (status === 'failed') {
        notifyError(
          translate('progress.notifications.failed.title'),
          // A job that was cut off, as by a restart, has no file that failed
          failedCount > 0
            ? translate('progress.notifications.failed.message', { count: failedCount })
            : translate('progress.notifications.failed.stopped'),
        );
      }
    };

    // The stream is gone, which says nothing about the job: ask the server what became of it
    const ask = () => {
      window.clearTimeout(recheck);
      eventSource?.close();
      eventSource = null;
      setIsReconnecting(true);
      const delay = RECHECK_DELAYS_MS[Math.min(attempt, RECHECK_DELAYS_MS.length - 1)];
      attempt += 1;
      recheck = window.setTimeout(check, delay);
    };

    const check = async () => {
      window.clearTimeout(recheck);
      if (isOver) return;
      try {
        const job = await storageService.getTransferJob(jobId);
        if (isLeft || isOver) return;
        if (job.status === 'active' || job.status === 'queued') {
          connect();
          return;
        }
        setJobError(job.error);
        // A job fails once every file is done: with all that failed in the record, the others are complete
        const allSettled =
          job.status === 'completed' ||
          (job.status === 'failed' && !!job.progress.failedFiles && job.files?.length === job.progress.failedFiles);
        setTransfers((prev) => {
          const next = settle(prev, allSettled ? 'completed' : 'unknown');
          job.files?.forEach((file) => {
            const known = next.get(file.destinationPath);
            if (known && file.error) next.set(file.destinationPath, { ...known, status: 'error', error: file.error });
          });
          return next;
        });
        finish(
          job.status as Exclude<JobStatus, 'active' | 'unknown'>,
          job.progress.completedFiles,
          job.progress.failedFiles,
          job.progress.skippedFiles,
        );
      } catch (error) {
        if (isLeft || isOver) return;
        if ((error as { response?: { status?: number } }).response?.status === 404) {
          setTransfers((prev) => settle(prev, 'unknown'));
          finish('unknown', 0, 0);
        } else {
          ask();
        }
      }
    };

    // Use one-time ticket for SSE authentication (secure, prevents URL logging)
    const connect = () => {
      createAuthenticatedEventSource(jobId, 'transfer')
        .then((es) => {
          // The dialog or the page may have gone while the ticket was asked for
          if (isLeft || isOver) {
            es.close();
            return;
          }
          eventSource = es;

          es.onmessage = (event) => {
            try {
              const data: JobProgressEvent & { error?: string } = JSON.parse(event.data);

              // The server's answer for a job that it does not have, as after a restart
              if (data.error && !data.files) {
                ask();
                return;
              }

              attempt = 0;
              setIsReconnecting(false);

              // Update all files from the job update
              setTransfers((prev) => {
                const newTransfers = new Map(prev);
                data.files.forEach((fileData) => {
                  if (fileData.skipped) skippedFiles.add(fileData.file);
                  newTransfers.set(fileData.file, {
                    file: fileData.file,
                    status: fileData.status,
                    loaded: fileData.loaded,
                    total: fileData.total,
                    error: fileData.error,
                    skipped: fileData.skipped,
                  });
                });
                return newTransfers;
              });

              // Close connection when job reaches terminal state
              if (data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled') {
                finish(data.status, data.progress.completedFiles, data.progress.failedFiles);
              }
            } catch (error) {
              console.error('[TransferProgress] Failed to parse SSE message:', error, 'Raw data:', event.data);
            }
          };

          es.onerror = () => {
            if (!isOver) ask();
          };
        })
        .catch((error) => {
          if (isLeft || isOver) return;
          console.error('[TransferProgress] Failed to create SSE connection:', error);
          ask();
        });
    };

    checkNowRef.current = () => void check();
    connect();

    return () => {
      isLeft = true;
      window.clearTimeout(autoClose);
      window.clearTimeout(recheck);
      eventSource?.close();
    };
  }, [jobId, skippedLinks]);

  const handleCancelClick = () => {
    setShowCancelConfirmation(true);
  };

  const handleCancelConfirm = async () => {
    setShowCancelConfirmation(false);
    // Only attempt to cancel if job is still active
    if (jobId && jobStatus === 'active') {
      try {
        const { cancelled } = await storageService.cancelTransfer(jobId);
        if (!cancelled) {
          // It had ended already: stay, and show how
          notifyInfo(t('progress.notifications.notCancelled.title'), t('progress.notifications.notCancelled.message'));
          checkNowRef.current();
          return;
        }
        notifyInfo(t('progress.notifications.cancelled.title'), t('progress.notifications.cancelled.message'));
      } catch (error) {
        console.error('Failed to cancel transfer:', error);
        notifyError(
          t('progress.notifications.cancelError'),
          error instanceof Error ? error.message : t('errors.unknown'),
        );
        // The copy goes on: the dialog stays, to show it and to try again
        return;
      }
    }
    onClose();
  };

  const handleClose = () => {
    // For completed/failed/cancelled jobs, just close
    onClose();
  };

  // Calculate transfer statistics (memoized for performance)
  const transferStats = React.useMemo(() => {
    const transfersArray = Array.from(transfers.values());

    // Single reduce for bytes and file counts
    const stats = transfersArray.reduce(
      (acc, transfer) => ({
        totalBytes: acc.totalBytes + (transfer.total || 0),
        transferredBytes: acc.transferredBytes + (transfer.loaded || 0),
        completedFiles: acc.completedFiles + (transfer.status === 'completed' ? 1 : 0),
        failedFiles: acc.failedFiles + (transfer.status === 'error' && !isCancelled(transfer) ? 1 : 0),
      }),
      {
        totalBytes: 0,
        transferredBytes: 0,
        completedFiles: 0,
        failedFiles: 0,
      },
    );

    return {
      ...stats,
      totalFiles: transfers.size,
      percentageComplete: stats.totalBytes > 0 ? Math.round((stats.transferredBytes / stats.totalBytes) * 100) : 0,
    };
  }, [transfers]);

  // Destructure for use in JSX
  const { totalBytes, transferredBytes, percentageComplete, completedFiles, totalFiles, failedFiles } = transferStats;

  return (
    <Modal variant="large" isOpen={isOpen} onClose={onClose} aria-labelledby="transfer-progress-modal">
      <ModalHeader
        title={selectionSummary ? t('progress.titleWithSummary', { summary: selectionSummary }) : t('progress.title')}
      />
      <ModalBody>
        {skippedLinks && (
          <Alert
            variant="warning"
            isInline
            title={describeSkippedLinks(t, skippedLinks)}
            className="pf-u-margin-bottom-md"
          />
        )}
        {isReconnecting && (
          <Alert variant="warning" isInline title={t('progress.reconnecting.title')} className="pf-v6-u-mb-md">
            {t('progress.reconnecting.message')}
          </Alert>
        )}
        {jobStatus === 'unknown' && (
          <Alert variant="warning" isInline title={t('progress.unknown.title')} className="pf-v6-u-mb-md">
            {t('progress.unknown.message')}
          </Alert>
        )}
        {jobStatus === 'failed' && (
          <Alert variant="danger" isInline title={t('progress.notifications.failed.title')} className="pf-v6-u-mb-md">
            {jobError}
          </Alert>
        )}
        {jobStatus === 'cancelled' && (
          <Alert
            variant="info"
            isInline
            title={t('progress.notifications.cancelled.title')}
            className="pf-v6-u-mb-md"
          />
        )}
        {/* Progress overview */}
        <Card isCompact className="pf-u-margin-bottom-md">
          <CardBody>
            <Progress
              value={percentageComplete}
              title={`${formatBytes(transferredBytes)} / ${formatBytes(totalBytes)}`}
            />
            <div className="pf-u-margin-top-sm pf-u-flex-space-between">
              <span>
                {t('progress.fileCount', { completed: completedFiles, total: totalFiles })}
                {failedFiles > 0 && (
                  <Label color="red" className="pf-u-margin-left-sm">
                    {t('progress.failedCount', { count: failedFiles })}
                  </Label>
                )}
              </span>
              <span>{percentageComplete}%</span>
            </div>
          </CardBody>
        </Card>

        {/* Detailed file transfers */}
        {Array.from(transfers.values()).map((transfer) => (
          <Card key={transfer.file} isCompact className="pf-u-margin-bottom-md">
            <CardTitle>
              <Flex justifyContent={{ default: 'justifyContentSpaceBetween' }}>
                <FlexItem>{transfer.file}</FlexItem>
                <FlexItem>
                  {isCancelled(transfer) ? (
                    <Label color="grey">{t('progress.status.cancelled')}</Label>
                  ) : transfer.status === 'error' ? (
                    <Label color="red">{t('progress.status.error')}</Label>
                  ) : transfer.skipped ? (
                    <Label color="grey">{t('progress.status.skipped')}</Label>
                  ) : transfer.status === 'completed' ? (
                    <Label color="green">{t('progress.status.complete')}</Label>
                  ) : transfer.status === 'unknown' ? (
                    <Label color="orange">{t('progress.status.unknown')}</Label>
                  ) : transfer.status === 'queued' ? (
                    <Label color="grey">{t('progress.status.queued')}</Label>
                  ) : (
                    <Label color="blue">{t('progress.status.transferring')}</Label>
                  )}
                </FlexItem>
              </Flex>
            </CardTitle>
            <CardBody>
              {transfer.status === 'transferring' && transfer.loaded && transfer.total && (
                <Progress
                  value={(transfer.loaded / transfer.total) * 100}
                  title={`${formatBytes(transfer.loaded)} / ${formatBytes(transfer.total)}`}
                />
              )}
              {transfer.error && !isCancelled(transfer) && (
                <Alert variant="danger" title={t('progress.errorAlert')} isInline>
                  {transfer.error}
                </Alert>
              )}
            </CardBody>
          </Card>
        ))}

        {transfers.size === 0 && jobStatus === 'active' && !isReconnecting && (
          <Alert variant="info" title={t('progress.noTransfers.title')} isInline>
            {t('progress.noTransfers.message')}
          </Alert>
        )}
      </ModalBody>
      <ModalFooter>
        {jobStatus === 'active' ? (
          <Button variant="danger" onClick={handleCancelClick}>
            {t('actions.cancelTransfer')}
          </Button>
        ) : (
          <Button variant="primary" onClick={handleClose}>
            {t('actions.close')}
          </Button>
        )}
      </ModalFooter>
      <Modal
        variant="small"
        isOpen={showCancelConfirmation}
        onClose={() => setShowCancelConfirmation(false)}
        aria-labelledby="cancel-transfer-confirmation"
      >
        <ModalHeader title={t('confirmCancel.title')} titleIconVariant="warning" />
        <ModalBody>{t('confirmCancel.message')}</ModalBody>
        <ModalFooter>
          <Button variant="danger" onClick={handleCancelConfirm}>
            {t('actions.cancelTransfer')}
          </Button>
          <Button variant="secondary" onClick={() => setShowCancelConfirmation(false)}>
            {t('actions.continueTransfer')}
          </Button>
        </ModalFooter>
      </Modal>
    </Modal>
  );
};
