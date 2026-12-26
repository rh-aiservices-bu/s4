import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { ModalHeaderProps, ModalHeader as PatternFlyModalHeader } from '@patternfly/react-core';

/**
 * PatternFly's ModalHeader, with the words that a screen reader says before a title with an icon
 * ("Warning alert:") in the language of the page.
 */
export const ModalHeader: React.FunctionComponent<ModalHeaderProps> = (props) => {
  const { t } = useTranslation('translation');
  const variant = props.titleIconVariant;
  const label =
    variant === 'warning' || variant === 'info'
      ? t('appFrame.alertLabel', { variant: t(`common.status.${variant}`) })
      : undefined;
  return <PatternFlyModalHeader titleScreenReaderText={label} {...props} />;
};
