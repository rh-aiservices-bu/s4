/**
 * Names are compared whatever their case, and whether an accent is one character or two. The server's
 * search does the same.
 *
 * Upper then lower case also matches "ß" with "SS". The two Greek lower-case sigmas count as one, and
 * the dot that lower-casing "İ" leaves on the "i" is dropped.
 */
export const foldName = (name: string): string =>
  name
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .replace(/ς/g, 'σ')
    .normalize('NFD')
    .replace(/i\u0307/g, 'i')
    .normalize('NFC');
