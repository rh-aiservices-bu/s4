import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { AlertProps, Alert as PatternFlyAlert } from '@patternfly/react-core';

/**
 * PatternFly's Alert, with the words that a screen reader says before its title ("Info alert:") in the
 * language of the page.
 */
export const Alert: React.FunctionComponent<Omit<AlertProps, 'ref'>> = ({ variant = 'custom', ...props }) => {
  const { t } = useTranslation('translation');
  const status = variant === 'danger' ? 'error' : variant === 'custom' ? 'info' : variant;
  return (
    <PatternFlyAlert
      variant={variant}
      variantLabel={t('appFrame.alertLabel', { variant: t(`common.status.${status}`) })}
      {...props}
    />
  );
};
