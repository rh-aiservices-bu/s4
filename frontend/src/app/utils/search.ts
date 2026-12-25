/**
 * Names are compared whatever their case, and whether an accent is one character or two. The server's
 * search does the same.
 */
export const foldName = (name: string): string => name.toLowerCase().normalize('NFC');
