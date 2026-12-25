import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, ButtonVariant, ModalProps, Modal as PatternFlyModal } from '@patternfly/react-core';
import RhMicronsCloseIcon from '@patternfly/react-icons/dist/esm/icons/rh-microns-close-icon';

let modalCount = 0;

/**
 * PatternFly's Modal, with its "X" button named in the language of the page: PatternFly always calls it
 * "Close". So a button like PatternFly's, with its icon and test id, is placed here, first in the box as
 * Modal places it, and Escape still closes the dialog.
 */
export const Modal: React.FunctionComponent<Omit<ModalProps, 'ref'>> = ({
  onClose,
  onEscapePress,
  ouiaId,
  children,
  ...props
}) => {
  const { t } = useTranslation('translation');
  // Not React.useId, which would renumber the ids of everything drawn after a closed dialog
  const [generatedId] = React.useState(() => `OUIA-Generated-Modal-${++modalCount}`);
  const id = ouiaId ?? generatedId;
  return (
    <PatternFlyModal {...props} ouiaId={id} onEscapePress={onEscapePress ?? (onClose && ((event) => onClose(event)))}>
      {onClose && (
        <div className="pf-v6-c-modal-box__close">
          <Button
            variant={ButtonVariant.plain}
            aria-label={t('common.actions.close')}
            onClick={(event) => onClose(event)}
            icon={<RhMicronsCloseIcon />}
            // The id that PatternFly gives its own button
            ouiaId={`${id}-ModalBoxCloseButton`}
          />
        </div>
      )}
      {children}
    </PatternFlyModal>
  );
};
