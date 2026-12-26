/** Spanish, French and Italian have a third plural form, for millions: without it, English is shown */
import fs from 'fs';
import path from 'path';

const locales = path.join(__dirname, '../../i18n/locales');
const keys = (value: object, prefix = ''): string[] =>
  Object.entries(value).flatMap(([key, child]) =>
    typeof child === 'string' ? [prefix + key] : keys(child, `${prefix}${key}.`),
  );

describe.each(['es', 'fr', 'it'])('the plurals in "%s"', (language) => {
  it.each(fs.readdirSync(path.join(locales, language)))('are complete in %s', (file) => {
    const all = keys(JSON.parse(fs.readFileSync(path.join(locales, language, file), 'utf8')));
    const missing = all.filter((key) => key.endsWith('_other') && !all.includes(key.replace(/_other$/, '_many')));
    expect(missing).toEqual([]);
  });
});
