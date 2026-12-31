import { TFunction } from 'i18next';
import { describeSkippedLinks } from '@app/components/Transfer/skippedLinks';
import en from '../../../../i18n/locales/en/transfer.json';

/** The English text of a key, as i18next would give it */
const t = ((key: string, { count }: { count: number }) => {
  const [group, name] = key.split('.');
  const texts = (en as unknown as Record<string, Record<string, string>>)[group];
  return (texts[`${name}_${count === 1 ? 'one' : 'other'}`] ?? texts[name]).replace('{{count}}', String(count));
}) as unknown as TFunction<'transfer'>;

describe('describeSkippedLinks', () => {
  it('names folders that cannot be read apart from links', () => {
    expect(describeSkippedLinks(t, { unreadableFolders: 1 })).toBe('1 folder not copied because it cannot be read');
    expect(describeSkippedLinks(t, { broken: 2, unreadableFolders: 3 })).toBe(
      '2 link(s) not copied: 2 broken. 3 folders not copied because they cannot be read',
    );
  });
});
