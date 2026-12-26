import * as React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Card,
  Content,
  ContentVariants,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  EmptyState,
  EmptyStateBody,
  Flex,
  FlexItem,
  Label,
  ModalBody,
  ModalFooter,
  ModalHeader,
  PageSection,
  Skeleton,
  Spinner,
} from '@patternfly/react-core';
import { Alert } from '@app/components/Alert/Alert';
import { Modal } from '@app/components/Modal/Modal';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { SyncIcon } from '@patternfly/react-icons';
import { storageService } from '@app/services/storageService';
import type { TransferHistoryJob, TransferHistoryStatus } from '@app/services/storageService';
import { ResponsiveTableWrapper } from '@app/components/ResponsiveTable';
import { useStorageLocations } from '@app/hooks';
import { TransferProgress } from '@app/components/Transfer/TransferProgress';

const STATUS_COLORS: Record<TransferHistoryStatus, 'green' | 'red' | 'grey' | 'blue'> = {
  queued: 'blue',
  active: 'blue',
  completed: 'green',
  failed: 'red',
  cancelled: 'grey',
};

/**
 * Read a string field from a job's free-form metadata block
 */
const metaString = (job: TransferHistoryJob, key: string): string | undefined => {
  const value = job.metadata?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/**
 * Format an ISO timestamp for display, falling back to the raw value when unparsable
 */
const formatTimestamp = (value: string | undefined): string => {
  if (!value) return '-';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return value;
  }
};

/**
 * Render a completed transfer duration as `42s` / `2m 5s`, `-` while unfinished
 */
const formatDuration = (job: TransferHistoryJob): string => {
  if (!job.startedAt || !job.completedAt) return '-';
  const started = Date.parse(job.startedAt);
  const completed = Date.parse(job.completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) return '-';
  const totalSeconds = Math.round((completed - started) / 1000);
  return totalSeconds < 60 ? `${totalSeconds}s` : `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
};

const Transfers: React.FunctionComponent = () => {
  const { t } = useTranslation(['transfer', 'translation']);

  const [jobs, setJobs] = React.useState<TransferHistoryJob[]>([]);
  const [total, setTotal] = React.useState(0);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  const [selectedJobId, setSelectedJobId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<TransferHistoryJob | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);

  const [watchJobId, setWatchJobId] = React.useState<string | null>(null);

  // Local locations are shown by their names, as everywhere
  const { locations } = useStorageLocations({ suppressNotifications: true });

  /** `location/folder` out of the three metadata fields of one side of a job; `-` for a record without them */
  const sideLabel = (job: TransferHistoryJob, typeKey: string, idKey: string, pathKey: string): string => {
    const id = metaString(job, idKey);
    if (!id) return '-';
    const type = metaString(job, typeKey);
    const name = locations.find((location) => location.id === id && location.type === type)?.name ?? id;
    const path = metaString(job, pathKey)?.replace(/^\/+|\/+$/g, '');
    return path ? `${name}/${path}` : name;
  };
  const sourceLabel = (job: TransferHistoryJob): string =>
    metaString(job, 'modelId') ?? sideLabel(job, 'sourceType', 'source', 'sourcePath');
  const destinationLabel = (job: TransferHistoryJob): string =>
    sideLabel(job, 'destinationType', 'destination', 'path');
  const typeLabel = (job: TransferHistoryJob): string => t(`history.type.${job.type}`, { defaultValue: job.type });

  const load = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await storageService.getTransferJobs({ limit: 50, offset: 0 });
      setJobs(response.jobs);
      setTotal(response.total);
    } catch (error) {
      console.error('Failed to load transfer history:', error);
      setLoadError(t('history.loadError'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const openDetail = async (jobId: string) => {
    setSelectedJobId(jobId);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const job = await storageService.getTransferJob(jobId);
      setDetail(job);
    } catch (error) {
      console.error(`Failed to load transfer job ${jobId}:`, error);
      setDetailError(t('history.loadError'));
    } finally {
      setDetailLoading(false);
    }
  };

  const closeDetail = () => {
    setSelectedJobId(null);
    setDetail(null);
    setDetailError(null);
  };

  // Stable identity: TransferProgress re-subscribes to its SSE stream when onClose changes
  const closeWatch = React.useCallback(() => setWatchJobId(null), []);

  const renderFilesCell = (job: TransferHistoryJob) => (
    <Flex
      alignItems={{ default: 'alignItemsCenter' }}
      spaceItems={{ default: 'spaceItemsSm' }}
      flexWrap={{ default: 'nowrap' }}
    >
      <FlexItem>
        {t('history.files.progress', { completed: job.progress.completedFiles, total: job.progress.totalFiles })}
      </FlexItem>
      {!!job.progress.skippedFiles && (
        <FlexItem>
          <Label color="grey">{t('history.files.skipped', { count: job.progress.skippedFiles })}</Label>
        </FlexItem>
      )}
      {job.progress.failedFiles > 0 && (
        <FlexItem>
          <Label color="red">{t('history.files.failed', { count: job.progress.failedFiles })}</Label>
        </FlexItem>
      )}
    </Flex>
  );

  const renderRow = (job: TransferHistoryJob) => (
    <Tr key={job.jobId} className="transfer-row">
      <Td dataLabel={t('history.columns.type')} className="transfer-column">
        <Button variant="link" onClick={() => void openDetail(job.jobId)}>
          {typeLabel(job)}
        </Button>
      </Td>
      <Td dataLabel={t('history.columns.source')} className="transfer-column s4-wrap-anywhere">
        {sourceLabel(job)}
      </Td>
      <Td dataLabel={t('history.columns.destination')} className="transfer-column s4-wrap-anywhere">
        {destinationLabel(job)}
      </Td>
      <Td dataLabel={t('history.columns.status')} className="transfer-column">
        <Label color={STATUS_COLORS[job.status]}>{t(`history.status.${job.status}`)}</Label>
      </Td>
      <Td dataLabel={t('history.columns.files')} className="transfer-column">
        {renderFilesCell(job)}
      </Td>
      <Td dataLabel={t('history.columns.started')} className="transfer-column">
        {formatTimestamp(job.startedAt ?? job.createdAt)}
      </Td>
      <Td dataLabel={t('history.columns.duration')} className="transfer-column">
        {formatDuration(job)}
      </Td>
      <Td isActionCell className="transfer-column align-right">
        {(job.status === 'queued' || job.status === 'active') && (
          <Button variant="secondary" onClick={() => setWatchJobId(job.jobId)}>
            {t('history.actions.watch')}
          </Button>
        )}
      </Td>
    </Tr>
  );

  const renderDetailBody = () => {
    if (detailLoading) {
      return <Spinner aria-label={t('history.detail.loading')} />;
    }
    if (detailError) {
      return <Alert variant="danger" isInline title={detailError} />;
    }
    if (!detail) {
      return null;
    }

    const errorFiles = detail.files ?? [];
    const jobError = typeof detail.error === 'string' && detail.error.trim().length > 0 ? detail.error : undefined;

    return (
      <>
        {jobError && (
          <Alert variant="danger" isInline title={t('history.detail.error')} className="pf-v6-u-mb-md">
            {jobError}
          </Alert>
        )}
        <DescriptionList>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('history.detail.metadata')}</DescriptionListTerm>
            <DescriptionListDescription>
              {`${typeLabel(detail)} · ${t(`history.status.${detail.status}`)}`}
            </DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('history.columns.source')}</DescriptionListTerm>
            <DescriptionListDescription>{sourceLabel(detail)}</DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('history.columns.destination')}</DescriptionListTerm>
            <DescriptionListDescription>{destinationLabel(detail)}</DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('history.columns.files')}</DescriptionListTerm>
            <DescriptionListDescription>{renderFilesCell(detail)}</DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('history.columns.started')}</DescriptionListTerm>
            <DescriptionListDescription>
              {formatTimestamp(detail.startedAt ?? detail.createdAt)}
            </DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('history.columns.duration')}</DescriptionListTerm>
            <DescriptionListDescription>{formatDuration(detail)}</DescriptionListDescription>
          </DescriptionListGroup>
        </DescriptionList>
        <Content component={ContentVariants.h4}>{t('history.detail.errorsTitle')}</Content>
        {errorFiles.length === 0 ? (
          <Content component={ContentVariants.p}>{t('history.detail.noErrors')}</Content>
        ) : (
          <ul>
            {errorFiles.map((file) => (
              <li key={`${file.sourcePath}->${file.destinationPath}`}>
                {`${file.destinationPath}: ${file.error ?? '-'}`}
              </li>
            ))}
          </ul>
        )}
      </>
    );
  };

  return (
    <div className="transfers-list">
      <PageSection hasBodyWrapper={false}>
        <Content>
          <Content component={ContentVariants.h1}>{t('history.title')}</Content>
          <Content component={ContentVariants.p}>{t('history.description')}</Content>
        </Content>
      </PageSection>
      <PageSection hasBodyWrapper={false}>
        <Flex>
          <FlexItem flex={{ default: 'flex_1' }}>
            {!(loadError && jobs.length === 0) && (
              <Content component={ContentVariants.small}>
                {t('translation:common.pagination.showing', {
                  start: jobs.length === 0 ? 0 : 1,
                  end: jobs.length,
                  total,
                })}
              </Content>
            )}
          </FlexItem>
          <FlexItem>
            <Button
              variant="secondary"
              onClick={() => void load()}
              isLoading={loading}
              spinnerAriaValueText={t('translation:common.actions.loading')}
              isDisabled={loading}
              icon={<SyncIcon />}
              aria-label={t('history.refresh')}
            >
              {t('history.refresh')}
            </Button>
          </FlexItem>
        </Flex>
      </PageSection>
      <PageSection hasBodyWrapper={false}>
        <Card component="div">
          {loadError && !loading && (
            <Alert variant="danger" isInline title={loadError} className="pf-v6-u-m-md">
              <Button variant="link" isInline onClick={() => void load()}>
                {t('history.retry')}
              </Button>
            </Alert>
          )}
          {loading ? (
            <div className="transfers-table">
              <ResponsiveTableWrapper ariaLabel={t('history.title')}>
                <Table aria-label={t('history.title')} isStickyHeader>
                  <Thead>
                    <Tr>
                      <Th width={15}>{t('history.columns.type')}</Th>
                      <Th width={20} className="s4-name-column">
                        {t('history.columns.source')}
                      </Th>
                      <Th width={20} className="s4-name-column">
                        {t('history.columns.destination')}
                      </Th>
                      <Th width={10}>{t('history.columns.status')}</Th>
                      <Th width={10}>{t('history.columns.files')}</Th>
                      <Th width={15}>{t('history.columns.started')}</Th>
                      <Th width={10}>{t('history.columns.duration')}</Th>
                      <Th width={10} screenReaderText={t('translation:common.labels.actions')} />
                    </Tr>
                  </Thead>
                  <Tbody>
                    {[1, 2, 3].map((i) => (
                      <Tr key={i}>
                        {Array.from({ length: 8 }).map((_unused, columnIndex) => (
                          <Td key={columnIndex}>
                            <Skeleton width="60%" screenreaderText={t('translation:common.actions.loading')} />
                          </Td>
                        ))}
                      </Tr>
                    ))}
                  </Tbody>
                </Table>
              </ResponsiveTableWrapper>
            </div>
          ) : loadError && jobs.length === 0 ? null : jobs.length === 0 ? (
            <EmptyState headingLevel="h4" titleText={t('history.emptyState.title')}>
              <EmptyStateBody>{t('history.emptyState.description')}</EmptyStateBody>
            </EmptyState>
          ) : (
            <div className="transfers-table">
              <ResponsiveTableWrapper ariaLabel={t('history.title')}>
                <Table aria-label={t('history.title')} isStickyHeader>
                  <Thead>
                    <Tr>
                      <Th width={15}>{t('history.columns.type')}</Th>
                      <Th width={20} className="s4-name-column">
                        {t('history.columns.source')}
                      </Th>
                      <Th width={20} className="s4-name-column">
                        {t('history.columns.destination')}
                      </Th>
                      <Th width={10}>{t('history.columns.status')}</Th>
                      <Th width={10}>{t('history.columns.files')}</Th>
                      <Th width={15}>{t('history.columns.started')}</Th>
                      <Th width={10}>{t('history.columns.duration')}</Th>
                      <Th width={10} screenReaderText={t('translation:common.labels.actions')} />
                    </Tr>
                  </Thead>
                  <Tbody>{jobs.map(renderRow)}</Tbody>
                </Table>
              </ResponsiveTableWrapper>
            </div>
          )}
        </Card>
      </PageSection>
      <Modal
        className="standard-modal"
        isOpen={selectedJobId !== null}
        onClose={closeDetail}
        ouiaId="TransferDetailModal"
        aria-labelledby="transfer-detail-modal-title"
      >
        <ModalHeader
          labelId="transfer-detail-modal-title"
          title={t('history.detail.title', { jobId: selectedJobId ?? '' })}
        />
        <ModalBody>{renderDetailBody()}</ModalBody>
        <ModalFooter>
          <Button key="close" variant="secondary" onClick={closeDetail}>
            {t('translation:common.actions.close')}
          </Button>
        </ModalFooter>
      </Modal>
      {/* key: remount per job so progress state from a previous job cannot leak in */}
      <TransferProgress
        key={watchJobId ?? 'none'}
        isOpen={watchJobId !== null}
        jobId={watchJobId}
        sseUrl={null}
        onClose={closeWatch}
      />
    </div>
  );
};

export default Transfers;
