import fs from 'fs';
import path from 'path';

const locales = path.join(__dirname, '../../i18n/locales');

describe('licence named in the disclaimer', () => {
  it('matches LICENSE.md', () => {
    const licence = fs.readFileSync(path.join(__dirname, '../../../../LICENSE.md'), 'utf-8');
    expect(licence).toMatch(/Apache License\s+Version 2\.0/);
  });

  it.each(fs.readdirSync(locales))('is Apache 2.0 in %s', (locale) => {
    const { disclaimer } = JSON.parse(fs.readFileSync(path.join(locales, locale, 'translation.json'), 'utf-8'));

    expect(disclaimer.message).toContain('Apache');
    expect(disclaimer.message).toContain('2.0');
  });
});
