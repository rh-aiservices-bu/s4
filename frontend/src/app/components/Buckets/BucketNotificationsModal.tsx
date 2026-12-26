import * as React from 'react';
import { useTranslation } from 'react-i18next';
import apiClient from '@app/utils/apiClient';
import { notifyError, notifySuccess } from '@app/utils/notifications';
import {
  AlertActionLink,
  Button,
  Content,
  EmptyState,
  EmptyStateBody,
  ExpandableSection,
  ModalBody,
  ModalFooter,
  Skeleton,
} from '@patternfly/react-core';
import { ModalHeader } from '@app/components/Modal/ModalHeader';
import { Alert } from '@app/components/Alert/Alert';
import { Modal } from '@app/components/Modal/Modal';
import { BellIcon } from '@patternfly/react-icons';
import NotificationRuleForm from './NotificationRuleForm';
import NotificationRulesTable from './NotificationRulesTable';
import useModalGuard from './useModalGuard';
import {
  NotificationRule,
  RuleFormValues,
  TestResult,
  emptyForm,
  endpointText,
  errorCode,
  explainError,
  failedTest,
  formFromRule,
  matchesForm,
  ruleState,
  sameValues,
  toSaveEntry,
} from './notificationRules';

interface BucketNotificationsModalProps {
  bucketName: string;
  isOpen: boolean;
  onClose: () => void;
}

const FORM_TOGGLE_ID = 'notification-form-toggle';
const CANCEL_DELETE_ID = 'notification-delete-cancel';
const KEEP_EDITING_ID = 'notification-discard-cancel';

/** A question cut off with an ellipsis, as PatternFly does on a phone, cannot be answered */
const wrappedTitle: React.CSSProperties = { whiteSpace: 'normal' };

const ignore = () => undefined;

/** The dialog of one bucket. Its state lasts as long as it is open */
const NotificationsDialog: React.FunctionComponent<Omit<BucketNotificationsModalProps, 'isOpen'>> = ({
  bucketName,
  onClose,
}) => {
  const { t } = useTranslation(['buckets', 'translation']);

  /** The stored rules as last read, or null before they are known */
  const [stored, setStored] = React.useState<{ rules: NotificationRule[]; revision: string } | null>(null);
  const [isLoading, setIsLoading] = React.useState(true);
  const [isExternal, setIsExternal] = React.useState(false);
  const [loadError, setLoadError] = React.useState<unknown>(null);
  const [deleteError, setDeleteError] = React.useState<unknown>(null);
  /** The rule whose removal is waiting to be confirmed */
  const [ruleToDelete, setRuleToDelete] = React.useState<NotificationRule | null>(null);

  const [form, setForm] = React.useState<RuleFormValues>(emptyForm);
  const [isFormExpanded, setIsFormExpanded] = React.useState(false);
  /** The rule being edited, as it was when the values were taken into the form */
  const [editing, setEditing] = React.useState<NotificationRule | null>(null);
  const [saveError, setSaveError] = React.useState<unknown>(null);
  const [isSaving, setIsSaving] = React.useState(false);
  const [isDeleting, setIsDeleting] = React.useState(false);
  const [isTesting, setIsTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<TestResult | null>(null);
  /** For screen readers, which cannot reach notifications behind an open dialog */
  const [announcement, setAnnouncement] = React.useState('');

  /** What to do once the user has agreed to lose what was typed */
  const [pendingDiscard, setPendingDiscard] = React.useState<{ run: () => void } | null>(null);
  const agreedDiscard = React.useRef<(() => void) | null>(null);
  const isBusy = isSaving || isDeleting;

  const isMounted = React.useRef(true);
  React.useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const loadNumber = React.useRef(0);
  const testNumber = React.useRef(0);
  const endpointRef = React.useRef<HTMLInputElement>(null);
  const saveErrorRef = React.useRef<HTMLDivElement>(null);
  const [focusTarget, setFocusTarget] = React.useState<'endpoint' | 'toggle' | 'saveError' | null>(null);

  React.useEffect(() => {
    // What is disabled cannot take the focus
    if (!focusTarget || isBusy) return;
    if (focusTarget === 'endpoint') endpointRef.current?.focus();
    if (focusTarget === 'toggle') document.getElementById(FORM_TOGGLE_ID)?.focus();
    if (focusTarget === 'saveError') saveErrorRef.current?.focus();
    setFocusTarget(null);
  }, [focusTarget, isBusy]);

  // Only after the confirmation has gone, and has put the focus back
  React.useEffect(() => {
    const run = agreedDiscard.current;
    if (pendingDiscard || !run) return;
    agreedDiscard.current = null;
    setTimeout(run, 0);
  }, [pendingDiscard]);

  const path = `/notifications/${bucketName}`;

  /** Resolves to the rules now stored, or null if they could not be read */
  const loadNotifications = React.useCallback(async (): Promise<NotificationRule[] | null> => {
    const number = ++loadNumber.current;
    let rules: NotificationRule[] | null = null;
    setIsLoading(true);
    try {
      const { data } = await apiClient.get(path);
      if (number !== loadNumber.current) return null;
      rules = data.notifications ?? [];
      setStored({ rules: rules!, revision: data.revision });
      setIsExternal(false);
      setLoadError(null);
    } catch (error) {
      if (number !== loadNumber.current) return null;
      if (errorCode(error) === 'NotificationsNotSupported') {
        setIsExternal(true);
      } else {
        console.error('Failed to load notifications:', error);
        setLoadError(error);
      }
    }
    setIsLoading(false);
    return rules;
  }, [path]);

  React.useEffect(() => {
    loadNotifications();
  }, [loadNotifications]);

  const rules = stored?.rules ?? [];

  // The edited rule as it is stored now: another tool may have changed or removed it
  const current = editing ? rules.find((rule) => rule.id === editing.id) : undefined;
  const isEditMode = current !== undefined && !current.readOnly;
  const isGone = editing !== null && !isEditMode;
  const changedElsewhere = isEditMode && ruleState(current) !== ruleState(editing!);
  /** Something was typed or chosen that is not stored */
  const isDirty = !isExternal && isFormExpanded && !sameValues(form, editing ? formFromRule(editing) : emptyForm());
  const alreadyStored = saveError !== null && !editing && rules.some((rule) => matchesForm(rule, form));

  const clearTest = () => {
    testNumber.current++;
    setTestResult(null);
    setIsTesting(false);
  };

  const resetForm = () => {
    clearTest();
    setForm(emptyForm());
    setEditing(null);
    setSaveError(null);
  };

  const changeForm = (changes: Partial<RuleFormValues>) => {
    // It was about what had been submitted
    setSaveError(null);
    if ('endpoint' in changes || 'verifySsl' in changes) {
      clearTest();
    }
    setForm((values) => ({ ...values, ...changes }));
  };

  const editRule = (rule: NotificationRule) => {
    resetForm();
    setForm(formFromRule(rule));
    setEditing(rule);
    setIsFormExpanded(true);
    setFocusTarget('endpoint');
  };

  const closeForm = () => {
    resetForm();
    setIsFormExpanded(false);
    setFocusTarget('toggle');
  };

  /** Do `run`, but ask first if that loses what was typed. While saving, it has been sent */
  const unlessDirty = (run: () => void) => {
    if (isDirty && !isSaving) {
      setPendingDiscard({ run });
    } else {
      run();
    }
  };

  const isAsking = pendingDiscard !== null || ruleToDelete !== null;

  /** Escape answers the question on top with "no", or else leaves the window */
  const escape = () => {
    if (pendingDiscard) setPendingDiscard(null);
    else if (ruleToDelete) setRuleToDelete(null);
    else unlessDirty(onClose);
  };
  const escapeRef = React.useRef(escape);
  escapeRef.current = escape;
  useModalGuard(React.useCallback(() => escapeRef.current(), []));

  const reportClosed = (title: string, error: unknown) =>
    notifyError(title, t('notifications.error.inBucket', { bucket: bucketName, message: explainError(t, error) }));

  const saveRule = async () => {
    if (!stored) return;
    // Every rule is sent: whatever is left out would be removed
    const entries: object[] = stored.rules.map((rule) => {
      if (rule.readOnly) return { id: rule.id, readOnly: true };
      const values = isEditMode && rule.id === current.id ? form : formFromRule(rule);
      return { id: rule.id, ...toSaveEntry(values) };
    });
    if (!isEditMode) {
      entries.push(toSaveEntry(form));
    }

    const submitted = form;
    const editedId = isEditMode ? current.id : undefined;
    const knownIds = new Set(stored.rules.map((rule) => rule.id));
    const succeeded = () => {
      const title = t(`notifications.success.${editedId ? 'updated' : 'created'}`);
      notifySuccess(title, t(`notifications.success.${editedId ? 'updatedMessage' : 'createdMessage'}`));
      setAnnouncement(title);
      closeForm();
    };

    setIsSaving(true);
    setSaveError(null);
    setDeleteError(null);
    setAnnouncement('');
    try {
      await apiClient.put(path, { revision: stored.revision, notifications: entries });
      succeeded();
      await loadNotifications();
    } catch (error) {
      console.error('Failed to save notification:', error);
      // The form is kept; the list shows what is stored now
      const latest = await loadNotifications();
      // The answer may have been lost, or someone else may have made the same change
      const isStored = latest?.some(
        (rule) => (editedId ? rule.id === editedId : !knownIds.has(rule.id)) && matchesForm(rule, submitted),
      );
      if (isStored) {
        succeeded();
      } else if (isMounted.current) {
        setSaveError(error);
        setFocusTarget('saveError');
      } else {
        reportClosed(t('notifications.error.saveFailed'), error);
      }
    } finally {
      setIsSaving(false);
    }
  };

  const deleteRule = async ({ id }: NotificationRule) => {
    setRuleToDelete(null);
    setIsDeleting(true);
    setDeleteError(null);
    setAnnouncement('');
    try {
      // IDs made with other tools can hold "/", "?", "#" or "%"
      await apiClient.delete(`${path}/${encodeURIComponent(id)}`);
      notifySuccess(t('notifications.success.deleted'), t('notifications.success.deletedMessage'));
      setAnnouncement(t('notifications.success.deleted'));
      // What was typed stays, and can be saved as a new rule
      if (editing?.id === id && !isDirty) {
        resetForm();
        setIsFormExpanded(false);
      }
    } catch (error) {
      console.error('Failed to remove notification:', error);
      setDeleteError(error);
      if (!isMounted.current) reportClosed(t('notifications.error.deleteFailed'), error);
    }
    await loadNotifications();
    setIsDeleting(false);
    // The button that had the focus was disabled, and may be gone
    setFocusTarget('toggle');
  };

  const testEndpoint = async () => {
    const number = ++testNumber.current;
    setIsTesting(true);
    setTestResult(null);
    let result: TestResult;
    try {
      const { endpoint, verifySsl } = toSaveEntry(form);
      const { data } = await apiClient.post('/notifications/test-endpoint', { endpoint, verifySsl });
      result = { reached: true, statusCode: data.statusCode, responseTimeMs: data.responseTimeMs };
    } catch (error) {
      result = failedTest(t, error);
    }
    if (number !== testNumber.current) return;
    setTestResult(result);
    setIsTesting(false);
  };

  const retry = <AlertActionLink onClick={loadNotifications}>{t('notifications.retry')}</AlertActionLink>;

  const renderList = () => {
    if (!stored) {
      return isLoading ? (
        <>
          <Skeleton width="100%" screenreaderText={t('translation:common.actions.loading')} />
          <br />
          <Skeleton width="100%" screenreaderText={t('translation:common.actions.loading')} />
        </>
      ) : null;
    }
    if (rules.length === 0) {
      return (
        <EmptyState headingLevel="h2" icon={BellIcon} titleText={t('notifications.emptyState.title')}>
          <EmptyStateBody>{t('notifications.emptyState.description')}</EmptyStateBody>
        </EmptyState>
      );
    }
    return (
      <NotificationRulesTable
        rules={rules}
        isBusy={isBusy}
        onEdit={(rule) => unlessDirty(() => editRule(rule))}
        onDelete={setRuleToDelete}
      />
    );
  };

  const formMessages = (
    <>
      {saveError !== null && (
        <div ref={saveErrorRef} tabIndex={-1}>
          <Alert
            variant={errorCode(saveError) === 'NotificationsChanged' ? 'warning' : 'danger'}
            title={t(
              errorCode(saveError) === 'NotificationsChanged'
                ? 'notifications.conflict.title'
                : 'notifications.error.saveFailed',
            )}
            isInline
            isLiveRegion
          >
            <p>{explainError(t, saveError)}</p>
            <p>{t(loadError === null ? 'notifications.conflict.kept' : 'notifications.conflict.keptStale')}</p>
            {alreadyStored && <p>{t('notifications.conflict.alreadyStored')}</p>}
          </Alert>
        </div>
      )}
      {changedElsewhere && (
        <Alert
          variant="warning"
          title={t('notifications.conflict.changedTitle')}
          isInline
          isLiveRegion
          actionLinks={
            <AlertActionLink onClick={() => editRule(current!)}>
              {t('notifications.conflict.useCurrent')}
            </AlertActionLink>
          }
        >
          {t('notifications.conflict.changed')}
        </Alert>
      )}
      {isGone && (
        <Alert variant="warning" title={t('notifications.conflict.goneTitle')} isInline isLiveRegion>
          {t(current ? 'notifications.conflict.nowReadOnly' : 'notifications.conflict.gone')}
        </Alert>
      )}
    </>
  );

  return (
    <>
      <Modal
        isOpen
        onClose={() => unlessDirty(onClose)}
        // Escape is handled by useModalGuard, for all three dialogs
        onEscapePress={ignore}
        aria-labelledby="bucket-notifications-modal-title"
        variant="large"
      >
        <ModalHeader
          labelId="bucket-notifications-modal-title"
          title={t('notifications.title')}
          description={`${bucketName} - ${t('notifications.description')}`}
        />
        <ModalBody>
          <div className="pf-v6-screen-reader" role="status">
            {announcement}
          </div>
          {isExternal ? (
            <EmptyState headingLevel="h2" icon={BellIcon} titleText={t('notifications.external.title')}>
              <EmptyStateBody>{t('notifications.external.description')}</EmptyStateBody>
            </EmptyState>
          ) : (
            <>
              <Content component="p">{t('notifications.info')}</Content>

              {loadError !== null && (
                <Alert
                  variant="danger"
                  title={t('notifications.error.loadFailed')}
                  isInline
                  isLiveRegion
                  actionLinks={retry}
                >
                  {explainError(t, loadError)}
                </Alert>
              )}
              {deleteError !== null && (
                <Alert variant="danger" title={t('notifications.error.deleteFailed')} isInline isLiveRegion>
                  {explainError(t, deleteError)}
                </Alert>
              )}

              {renderList()}

              {/* Disables the toggle and the whole form while a change is being made */}
              {stored && (
                <fieldset disabled={isBusy} style={{ display: 'contents' }}>
                  <ExpandableSection
                    toggleId={FORM_TOGGLE_ID}
                    toggleText={t(isEditMode ? 'notifications.form.editTitle' : 'notifications.form.addTitle')}
                    isExpanded={isFormExpanded}
                    onToggle={(_event, expanded) => {
                      if (expanded) {
                        setIsFormExpanded(true);
                        return;
                      }
                      unlessDirty(() => {
                        resetForm();
                        setIsFormExpanded(false);
                      });
                    }}
                    style={{ marginTop: 'var(--pf-t--global--spacer--md)' }}
                  >
                    <NotificationRuleForm
                      values={form}
                      onChange={changeForm}
                      isEditMode={isEditMode}
                      isSaving={isSaving}
                      canSave={!isLoading && !isDeleting}
                      isBlocked={isAsking}
                      isTesting={isTesting}
                      testResult={testResult}
                      endpointRef={endpointRef}
                      onSave={saveRule}
                      onTest={testEndpoint}
                      onCancel={() => unlessDirty(closeForm)}
                    >
                      {formMessages}
                    </NotificationRuleForm>
                  </ExpandableSection>
                </fieldset>
              )}
            </>
          )}
        </ModalBody>
      </Modal>
      {ruleToDelete && (
        <Modal
          className="standard-modal"
          isOpen
          onClose={() => setRuleToDelete(null)}
          onEscapePress={ignore}
          aria-labelledby="delete-notification-modal-title"
          aria-describedby="delete-notification-modal-body"
          elementToFocus={`#${CANCEL_DELETE_ID}`}
        >
          <ModalHeader
            labelId="delete-notification-modal-title"
            title={<span style={wrappedTitle}>{t('notifications.deleteConfirm.title')}</span>}
            titleIconVariant="warning"
          />
          <ModalBody id="delete-notification-modal-body">
            <Content component="p">{t('notifications.deleteConfirm.message')}</Content>
            <Content component="p" style={{ overflowWrap: 'anywhere' }}>
              <strong>{endpointText(t, ruleToDelete)}</strong>
              <br />
              {t('notifications.rule.id')} <code>{ruleToDelete.id}</code>
            </Content>
            {ruleToDelete.readOnly && <Content component="p">{t('notifications.deleteConfirm.readOnly')}</Content>}
          </ModalBody>
          <ModalFooter>
            <Button key="confirm" variant="danger" onClick={() => deleteRule(ruleToDelete)}>
              {t('translation:common.actions.delete')}
            </Button>
            <Button key="cancel" id={CANCEL_DELETE_ID} variant="secondary" onClick={() => setRuleToDelete(null)}>
              {t('translation:common.actions.cancel')}
            </Button>
          </ModalFooter>
        </Modal>
      )}
      {pendingDiscard && (
        <Modal
          className="standard-modal"
          isOpen
          onClose={() => setPendingDiscard(null)}
          onEscapePress={ignore}
          aria-labelledby="discard-notification-modal-title"
          aria-describedby="discard-notification-modal-body"
          elementToFocus={`#${KEEP_EDITING_ID}`}
        >
          <ModalHeader
            labelId="discard-notification-modal-title"
            title={<span style={wrappedTitle}>{t('notifications.discard.title')}</span>}
            titleIconVariant="warning"
          />
          <ModalBody id="discard-notification-modal-body">{t('notifications.discard.message')}</ModalBody>
          <ModalFooter>
            <Button
              key="confirm"
              variant="danger"
              onClick={() => {
                agreedDiscard.current = pendingDiscard.run;
                setPendingDiscard(null);
              }}
            >
              {t('notifications.discard.confirm')}
            </Button>
            <Button key="cancel" id={KEEP_EDITING_ID} variant="secondary" onClick={() => setPendingDiscard(null)}>
              {t('notifications.discard.keep')}
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </>
  );
};

const BucketNotificationsModal: React.FunctionComponent<BucketNotificationsModalProps> = ({ isOpen, ...props }) =>
  isOpen ? <NotificationsDialog key={props.bucketName} {...props} /> : null;

export default BucketNotificationsModal;
