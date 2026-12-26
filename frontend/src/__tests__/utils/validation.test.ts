import { folderPath, getFolderNameProblem, validateS3ObjectName } from '@app/utils/validation';

describe('a name for a new folder', () => {
  it.each(['файл', '日本語', 'café', 'cafe\u0301', 'two words', ' ', "( ) % + # ? & = ' !", 'a/b', '...', '..a'])(
    'can be %j',
    (name) => {
      expect(getFolderNameProblem(name, 's3')).toBeNull();
      expect(getFolderNameProblem(name, 'local')).toBeNull();
      expect(validateS3ObjectName(name)).toBe(true);
    },
  );

  it.each([
    ['.', 'relative'],
    ['a/../b', 'relative'],
    ['', 'emptyPart'],
    ['/a', 'emptyPart'],
    ['a//b', 'emptyPart'],
    ['a\0b', 'unsupported'],
    ['a\uD800', 'unsupported'],
  ])('cannot be %j', (name, problem) => {
    expect(getFolderNameProblem(name, 's3')).toBe(problem);
    expect(getFolderNameProblem(name, 'local')).toBe(problem);
  });

  it('follows the rules of local storage there', () => {
    expect(getFolderNameProblem('a\\b', 's3')).toBeNull();
    expect(getFolderNameProblem('a\\b', 'local')).toBe('backslash');
    expect(getFolderNameProblem('%2e%2e', 'local')).toBe('encoded');
    expect(getFolderNameProblem('%2fabs', 'local')).toBe('encoded');
    expect(getFolderNameProblem('%2e%2e', 'local', 'sub/')).toBeNull();
    expect(getFolderNameProblem('я'.repeat(127), 'local')).toBeNull();
    expect(getFolderNameProblem('я'.repeat(128), 'local')).toBe('tooLong');
  });

  it.each(['%2f/.% ', '%2fa/b% ', '%2e%2e/%zz', 'a/%2f'])(
    'follows the check that local storage makes of each level, as for %j',
    (name) => {
      // The last one is refused as a whole path only if it leads out
      expect(getFolderNameProblem(name, 'local')).toBe(name === 'a/%2f' ? null : 'encoded');
      expect(getFolderNameProblem(name, 's3')).toBeNull();
    },
  );

  it('is limited in a bucket by the length of the whole key, in bytes', () => {
    expect(getFolderNameProblem('a'.repeat(1016), 's3')).toBeNull();
    expect(getFolderNameProblem('a'.repeat(1017), 's3')).toBe('tooLong');
    expect(getFolderNameProblem('a'.repeat(1015), 's3', 'sub/')).toBe('tooLong');
  });

  it('is joined to its folder with one slash', () => {
    expect([folderPath('', 'a/'), folderPath('p', 'a'), folderPath('p/', 'a')]).toEqual(['a', 'p/a', 'p/a']);
  });
});
