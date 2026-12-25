import * as React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Checkbox,
  Flex,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  TextInput,
} from '@patternfly/react-core';
import { Alert } from '@app/components/Alert/Alert';
import {
  EVENT_GROUPS,
  RuleFormValues,
  SLOW_ENDPOINT_MS,
  TestResult,
  eventName,
  isFormEvent,
  isHttpUrl,
  isHttpsUrl,
} from './notificationRules';

interface NotificationRuleFormProps {
  values: RuleFormValues;
  onChange: (changes: Partial<RuleFormValues>) => void;
  isEditMode: boolean;
  isSaving: boolean;
  /** False while the stored rules are not known well enough to be replaced */
  canSave: boolean;
  /** While a question is open over the form */
  isBlocked: boolean;
  isTesting: boolean;
  testResult: TestResult | null;
  endpointRef: React.Ref<HTMLInputElement>;
  onSave: () => void;
  onTest: () => void;
  onCancel: () => void;
  /** Messages about the last save, shown next to the buttons */
  children?: React.ReactNode;
}

const TestResultAlert: React.FunctionComponent<{ result: TestResult }> = ({ result }) => {
  const { t } = useTranslation('buckets');

  if (!result.reached) {
    return (
      <Alert variant="danger" title={result.title} isInline isLiveRegion>
        <p>{result.message}</p>
        {result.detail && (
          <p style={{ overflowWrap: 'anywhere' }}>{t('notifications.test.detail', { detail: result.detail })}</p>
        )}
      </Alert>
    );
  }

  const isSuccess = result.statusCode >= 200 && result.statusCode < 300;
  const isSlow = result.responseTimeMs > SLOW_ENDPOINT_MS;
  return (
    <Alert
      variant={isSuccess && !isSlow ? 'success' : 'warning'}
      title={t(isSuccess ? 'notifications.success.testSuccess' : 'notifications.test.errorStatus')}
      isInline
      isLiveRegion
    >
      <p>
        {t('notifications.success.testSuccessMessage', { statusCode: result.statusCode })}{' '}
        {t('notifications.test.responseTime', { ms: result.responseTimeMs })}
      </p>
      {isSlow && <p>{t('notifications.test.slow')}</p>}
    </Alert>
  );
};

const NotificationRuleForm: React.FunctionComponent<NotificationRuleFormProps> = ({
  values,
  onChange,
  isEditMode,
  isSaving,
  canSave,
  isBlocked,
  isTesting,
  testResult,
  endpointRef,
  onSave,
  onTest,
  onCancel,
  children,
}) => {
  const { t } = useTranslation('buckets');
  const { endpoint, verifySsl, events, prefix, suffix } = values;

  const endpointValid = isHttpUrl(endpoint);
  const endpointError = endpoint !== '' && !endpointValid;
  const isValid = endpointValid && events.length > 0;
  const otherEvents = events.filter((event) => !isFormEvent(event));

  /** Adds or removes this one event, so that the others stay */
  const setEvent = (event: string, checked: boolean) =>
    onChange({ events: checked ? [...events, event] : events.filter((other) => other !== event) });

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    // Not through `canSave`: disabling the button would lose the focus to return to
    if (isValid && canSave && !isSaving && !isBlocked) {
      onSave();
    }
  };

  return (
    <Form onSubmit={submit} noValidate>
      <FormGroup label={t('notifications.form.endpointLabel')} isRequired fieldId="notification-endpoint">
        <TextInput
          ref={endpointRef}
          isRequired
          type="url"
          id="notification-endpoint"
          placeholder={t('notifications.form.endpointPlaceholder')}
          value={endpoint}
          onChange={(_event, value) => onChange({ endpoint: value })}
          validated={endpointError ? 'error' : 'default'}
          aria-describedby="notification-endpoint-help"
        />
        <FormHelperText>
          <HelperText id="notification-endpoint-help">
            <HelperTextItem variant={endpointError ? 'error' : 'default'}>
              {t(endpointError ? 'notifications.error.endpointInvalid' : 'notifications.form.endpointHelperText')}
            </HelperTextItem>
          </HelperText>
        </FormHelperText>
      </FormGroup>

      {isHttpsUrl(endpoint) && (
        <FormGroup fieldId="notification-verify">
          <Checkbox
            label={t('notifications.form.verifyLabel')}
            id="notification-verify"
            isChecked={verifySsl}
            onChange={(_event, checked) => onChange({ verifySsl: checked })}
          />
          {!verifySsl && (
            <Alert variant="warning" title={t('notifications.form.unverifiedTitle')} isInline isLiveRegion>
              {t('notifications.form.unverifiedWarning')}
            </Alert>
          )}
        </FormGroup>
      )}

      <FormGroup label={t('notifications.form.eventsLabel')} isRequired isStack role="group">
        {EVENT_GROUPS.map((group) => {
          const all = events.includes(group.wildcard);
          return (
            <div key={group.wildcard} role="group" aria-label={t(`notifications.form.${group.label}`)}>
              <Checkbox
                label={t(`notifications.form.${group.allLabel}`)}
                id={`event-${group.label}`}
                isChecked={all}
                onChange={(_event, checked) => setEvent(group.wildcard, checked)}
              />
              <div style={{ paddingInlineStart: 'var(--pf-t--global--spacer--lg)' }}>
                {group.events.map((event) => (
                  <Checkbox
                    key={event.name}
                    label={t(`notifications.form.${event.label}`)}
                    id={`event-${event.label}`}
                    isChecked={all || events.includes(event.name)}
                    isDisabled={all}
                    onChange={(_event, checked) => setEvent(event.name, checked)}
                  />
                ))}
              </div>
            </div>
          );
        })}
        {otherEvents.length > 0 && (
          <div style={{ overflowWrap: 'anywhere' }}>
            {t('notifications.form.otherEvents')} {otherEvents.map((event) => eventName(t, event)).join(', ')}
          </div>
        )}
        <FormHelperText>
          <HelperText>
            {events.length === 0 ? (
              <HelperTextItem variant="error">{t('notifications.error.eventsRequired')}</HelperTextItem>
            ) : (
              <HelperTextItem>{t('notifications.form.multipartHint')}</HelperTextItem>
            )}
          </HelperText>
        </FormHelperText>
      </FormGroup>

      <FormGroup label={t('notifications.form.prefixLabel')} fieldId="notification-prefix">
        <TextInput
          type="text"
          id="notification-prefix"
          placeholder={t('notifications.form.prefixPlaceholder')}
          value={prefix}
          onChange={(_event, value) => onChange({ prefix: value })}
        />
      </FormGroup>

      <FormGroup label={t('notifications.form.suffixLabel')} fieldId="notification-suffix">
        <TextInput
          type="text"
          id="notification-suffix"
          placeholder={t('notifications.form.suffixPlaceholder')}
          value={suffix}
          onChange={(_event, value) => onChange({ suffix: value })}
        />
      </FormGroup>

      {testResult && <TestResultAlert result={testResult} />}
      {children}

      <HelperText>
        <HelperTextItem>{t('notifications.test.note')}</HelperTextItem>
      </HelperText>
      <Flex gap={{ default: 'gapSm' }}>
        <Button
          variant="secondary"
          onClick={onTest}
          isLoading={isTesting}
          spinnerAriaValueText={t('translation:common.actions.loading')}
          isDisabled={!endpointValid || isTesting}
        >
          {t('notifications.form.testButton')}
        </Button>
        <Button
          type="submit"
          variant="primary"
          isLoading={isSaving}
          spinnerAriaValueText={t('translation:common.actions.loading')}
          isDisabled={!isValid || !canSave || isSaving}
        >
          {t(isEditMode ? 'notifications.form.saveButton' : 'notifications.form.addButton')}
        </Button>
        {isEditMode && (
          <Button variant="link" onClick={onCancel}>
            {t('notifications.form.cancelButton')}
          </Button>
        )}
      </Flex>
    </Form>
  );
};

export default NotificationRuleForm;
