import * as React from 'react';
import { LocationFailures } from '@app/utils/locationFailures';
import { useTranslation } from 'react-i18next';
import { Button } from '@patternfly/react-core';
import { Alert } from '@app/components/Alert/Alert';

interface LocationsErrorProps {
  failures: LocationFailures;
  onRetry: () => void;
  className?: string;
}

/** Says which storage locations could not be loaded, and offers to ask again */
export const LocationsError: React.FC<LocationsErrorProps> = ({ failures, onRetry, className }) => {
  const { t } = useTranslation('translation');
  return (
    <Alert variant="danger" isInline title={t('storageStatus.incomplete.title')} className={className}>
      {'s3' in failures && <p>{t('storageStatus.incomplete.s3', { reason: failures.s3 })}</p>}
      {'local' in failures && <p>{t('storageStatus.incomplete.local', { reason: failures.local })}</p>}
      <Button variant="link" isInline onClick={onRetry}>
        {t('storageStatus.incomplete.retry')}
      </Button>
    </Alert>
  );
};
