import i18n from '../../i18n/config';

it('tells the browser which language the page is in', async () => {
  for (const language of ['de', 'ja', 'en']) {
    await i18n.changeLanguage(language);
    expect(document.documentElement.lang).toBe(language);
  }
});
