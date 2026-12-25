import { TFunction } from 'i18next';
import { SkippedLinks } from '@app/services/storageService';

/** What a transfer does not copy: links, with the reasons, and subfolders that may not be read */
export const describeSkippedLinks = (t: TFunction<'transfer'>, skipped: SkippedLinks): string => {
  const reasons = (['folder', 'broken', 'loop', 'outside', 'unreadable'] as const)
    .filter((reason) => skipped[reason])
    .map((reason) => t(`skippedLinks.${reason}`, { count: skipped[reason] }));
  const sentences: string[] = [];
  const links = Object.entries(skipped).reduce((sum, [key, n]) => (key === 'unreadableFolders' ? sum : sum + n), 0);
  if (links > 0) {
    sentences.push(`${t('skippedLinks.title', { count: links })}: ${reasons.join(', ')}`);
  }
  if (skipped.unreadableFolders) {
    sentences.push(t('skippedLinks.unreadableFolders', { count: skipped.unreadableFolders }));
  }
  return sentences.join('. ');
};
