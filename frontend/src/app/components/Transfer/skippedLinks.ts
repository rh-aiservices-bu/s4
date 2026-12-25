import { TFunction } from 'i18next';
import { SkippedLinks } from '@app/services/storageService';

/** How many links a transfer does not copy, and why, in one sentence each */
export const describeSkippedLinks = (t: TFunction<'transfer'>, skipped: SkippedLinks): string => {
  const reasons = (['folder', 'broken', 'loop', 'outside', 'unreadable'] as const)
    .filter((reason) => skipped[reason])
    .map((reason) => t(`skippedLinks.${reason}`, { count: skipped[reason] }));
  const total = Object.values(skipped).reduce((sum, count) => sum + count, 0);
  return `${t('skippedLinks.title', { count: total })}: ${reasons.join(', ')}`;
};
