import * as React from 'react';
import {
  Button,
  FormHelperText,
  HelperText,
  HelperTextItem,
  TextInputGroup,
  TextInputGroupMain,
  TextInputGroupUtilities,
} from '@patternfly/react-core';
import { EyeIcon, EyeSlashIcon } from '@patternfly/react-icons';
import { useTranslation } from 'react-i18next';

/** Sent by the backend in place of a saved secret, and sent back to keep it. */
export const REDACTED_SECRET = '***REDACTED***';

interface SecretInputProps {
  id: string;
  label: string;
  /** What will be submitted: REDACTED_SECRET keeps the saved secret, '' means none */
  value: string;
  /** Whether the backend holds a secret for this field */
  isSaved: boolean;
  onChange: (value: string) => void;
  showLabel: string;
  hideLabel: string;
  /** Offer to remove the saved secret */
  isRemovable?: boolean;
  /**
   * Set while saving, so that nothing typed then gets lost. The controls are made
   * read-only or aria-disabled, not disabled, so that the focus stays on them.
   */
  isBusy?: boolean;
  /** Id of a helper text the caller renders for this field */
  helperId?: string;
}

/**
 * Write-only field for a secret. A saved secret is never available to the page:
 * the field stays empty, and only newly typed text can be shown.
 */
const SecretInput: React.FunctionComponent<SecretInputProps> = ({
  id,
  label,
  value,
  isSaved,
  onChange,
  showLabel,
  hideLabel,
  isRemovable = false,
  isBusy = false,
  helperId,
}) => {
  const { t } = useTranslation('settings');
  const [isShown, setIsShown] = React.useState(false);

  const isKept = value === REDACTED_SECRET;
  const typed = isKept ? '' : value;

  React.useEffect(() => {
    if (!typed) setIsShown(false);
  }, [typed]);

  let status = '';
  if (isSaved) {
    if (isKept) status = t('secret.savedHelper');
    else status = typed ? t('secret.replaceHelper') : t('secret.removeHelper');
  }

  const statusId = `${id}-status`;
  const describedBy = [helperId, status && statusId].filter(Boolean).join(' ');

  return (
    <>
      <TextInputGroup className="form-settings">
        <TextInputGroupMain
          inputId={id}
          name={id}
          aria-label={label}
          inputProps={{ 'aria-describedby': describedBy || undefined, readOnly: isBusy }}
          value={typed}
          placeholder={isKept ? t('secret.savedPlaceholder') : ''}
          type={isShown ? 'text' : 'password'}
          autoComplete="new-password"
          // Emptying the field keeps the saved secret; removing it takes the button
          onChange={(_event, next) => onChange(next === '' && isSaved ? REDACTED_SECRET : next)}
        />
        {typed && (
          <TextInputGroupUtilities>
            <Button
              icon={isShown ? <EyeSlashIcon /> : <EyeIcon />}
              variant="plain"
              aria-label={isShown ? hideLabel : showLabel}
              onClick={() => setIsShown(!isShown)}
            />
          </TextInputGroupUtilities>
        )}
      </TextInputGroup>
      {status && (
        <FormHelperText>
          <HelperText>
            <HelperTextItem id={statusId}>{status}</HelperTextItem>
          </HelperText>
        </FormHelperText>
      )}
      {isSaved && isRemovable && (
        <div>
          <Button
            variant="link"
            isInline
            isAriaDisabled={isBusy}
            onClick={() => onChange(value === '' ? REDACTED_SECRET : '')}
          >
            {value === '' ? t('secret.keep') : t('secret.remove')}
          </Button>
        </div>
      )}
    </>
  );
};

export default SecretInput;
