import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, ButtonVariant, ModalProps, Modal as PatternFlyModal } from '@patternfly/react-core';
import { TimesIcon } from '@patternfly/react-icons';

/**
 * PatternFly's Modal, with its "X" button named in the language of the page: PatternFly always calls it
 * "Close". So the button is drawn here, first in the box like theirs, and Escape still closes the dialog.
 */
export const Modal: React.FunctionComponent<Omit<ModalProps, 'ref'>> = ({
  onClose,
  onEscapePress,
  children,
  ...props
}) => {
  const { t } = useTranslation('translation');
  return (
    <PatternFlyModal {...props} onEscapePress={onEscapePress ?? (onClose && ((event) => onClose(event)))}>
      {onClose && (
        <div className="pf-v6-c-modal-box__close">
          <Button
            variant={ButtonVariant.plain}
            aria-label={t('common.actions.close')}
            onClick={(event) => onClose(event)}
            icon={<TimesIcon />}
          />
        </div>
      )}
      {children}
    </PatternFlyModal>
  );
};
