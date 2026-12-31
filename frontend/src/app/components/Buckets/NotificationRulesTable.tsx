import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Content, ContentVariants, HelperText, HelperTextItem, Label, Tooltip } from '@patternfly/react-core';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { PencilAltIcon, TrashIcon } from '@patternfly/react-icons';
import { NotificationRule, canDelete, endpointText, eventName, inDisplayOrder, isHttpsUrl } from './notificationRules';

interface NotificationRulesTableProps {
  rules: NotificationRule[];
  /** While a change is being made */
  isBusy: boolean;
  onEdit: (rule: NotificationRule) => void;
  onDelete: (rule: NotificationRule) => void;
}

const breakAnywhere: React.CSSProperties = { overflowWrap: 'anywhere' };

const NotificationRulesTable: React.FunctionComponent<NotificationRulesTableProps> = ({
  rules,
  isBusy,
  onEdit,
  onDelete,
}) => {
  const { t } = useTranslation(['buckets', 'translation']);

  const filters = (rule: NotificationRule) => {
    const lines = [
      rule.prefix && t('notifications.rule.prefix', { value: rule.prefix }),
      rule.suffix && t('notifications.rule.suffix', { value: rule.suffix }),
      rule.readOnlyReasons?.includes('filter') && t('notifications.rule.otherFilters'),
    ].filter(Boolean) as string[];
    return lines.length > 0 ? lines.map((line) => <div key={line}>{line}</div>) : '-';
  };

  return (
    <Table aria-label={t('notifications.title')} variant="compact" gridBreakPoint="grid-md">
      <Thead>
        <Tr>
          <Th width={50}>{t('notifications.table.endpoint')}</Th>
          <Th width={25}>{t('notifications.table.events')}</Th>
          <Th>{t('notifications.table.filters')}</Th>
          <Th screenReaderText={t('notifications.table.actions')} />
        </Tr>
      </Thead>
      <Tbody>
        {rules.map((rule, index) => (
          // Rules made with other tools can share an ID
          <Tr key={`${index}-${rule.id}`}>
            <Td dataLabel={t('notifications.table.endpoint')}>
              <div style={breakAnywhere}>
                <div>{endpointText(t, rule)}</div>
                {rule.readOnly && (
                  <Label color="blue" isCompact>
                    {t('notifications.rule.readOnly')}
                  </Label>
                )}
                {/* Not a label: those cut long text off on narrow screens */}
                {rule.verifySsl === false && isHttpsUrl(rule.endpoint ?? '') && (
                  <HelperText>
                    <HelperTextItem variant="warning">{t('notifications.rule.unverified')}</HelperTextItem>
                  </HelperText>
                )}
                {rule.readOnly && (
                  <Content component={ContentVariants.small} style={{ marginBlockEnd: 0 }}>
                    {!rule.endpoint && <span>{t('notifications.rule.mayDeliver')} </span>}
                    {rule.readOnlyReasons?.map((reason) => (
                      <span key={reason}>{t(`notifications.readOnly.${reason}`, { defaultValue: reason })} </span>
                    ))}
                  </Content>
                )}
                {/* Rules sharing an ID say so among their reasons */}
                {!canDelete(rule) && !rule.readOnlyReasons?.includes('duplicateId') && (
                  <Content component={ContentVariants.small} style={{ marginBlockEnd: 0 }}>
                    {t('notifications.rule.cannotDelete')}
                  </Content>
                )}
                <Content component={ContentVariants.small}>
                  {t('notifications.rule.id')} <code>{rule.id}</code>
                  <br />
                  {t('notifications.rule.topic')} <code>{rule.topicArn}</code>
                </Content>
              </div>
            </Td>
            <Td dataLabel={t('notifications.table.events')}>
              <div style={breakAnywhere}>
                {inDisplayOrder(rule.events).map((event) => (
                  <div key={event}>{eventName(t, event)}</div>
                ))}
              </div>
            </Td>
            <Td dataLabel={t('notifications.table.filters')}>
              <div style={breakAnywhere}>{filters(rule)}</div>
            </Td>
            <Td>
              <div style={{ display: 'flex', gap: 'var(--pf-t--global--spacer--xs)' }}>
                {!rule.readOnly && (
                  <Tooltip content={<div>{t('tooltips.editNotification')}</div>}>
                    <Button
                      variant="plain"
                      aria-label={t('notifications.rule.editLabel', { id: rule.id })}
                      onClick={() => onEdit(rule)}
                      isDisabled={isBusy}
                    >
                      <PencilAltIcon />
                    </Button>
                  </Tooltip>
                )}
                {canDelete(rule) && (
                  <Tooltip content={<div>{t('tooltips.deleteNotification')}</div>}>
                    <Button
                      variant="plain"
                      aria-label={t('notifications.rule.deleteLabel', { id: rule.id })}
                      onClick={() => onDelete(rule)}
                      isDisabled={isBusy}
                    >
                      <TrashIcon />
                    </Button>
                  </Tooltip>
                )}
              </div>
            </Td>
          </Tr>
        ))}
      </Tbody>
    </Table>
  );
};

export default NotificationRulesTable;
