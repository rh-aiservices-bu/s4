import { foldName } from '@app/utils/search';

describe('names as they are compared', () => {
  it.each([
    ['ΟΔΟΣ', 'οδοσ'],
    ['οδοσ', 'ΟΔΟΣ'],
    ['istanbul', 'İstanbul'],
    ['İ', 'istanbul'],
    ['STRASSE', 'Straße'],
    ['straße', 'STRASSE'],
    ['caf\u00e9', 'CAFE\u0301'],
  ])('finds %j in %j', (query, name) => {
    expect(foldName(name)).toContain(foldName(query));
  });
});
