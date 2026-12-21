import { Minimatch } from 'minimatch';

/**
 * Result of applying include/exclude glob filters to a list of files
 */
export interface HfFileSelection<T> {
  selected: T[];
  excludedCount: number;
}

/**
 * Compile every pattern exactly once. Negation (`nonegate`) and brace expansion
 * (`nobrace`) are disabled because callers reject `!` and `{}` patterns up front;
 * `braceExpandMax` stays as a cap should expansion ever be re-enabled.
 */
function compilePatterns(patterns?: string[]): Minimatch[] {
  return (patterns ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => new Minimatch(p, { dot: true, nonegate: true, nobrace: true, braceExpandMax: 100 }));
}

/**
 * Select the files of a HuggingFace repository that match the requested filters
 *
 * Patterns are matched against the full repo-relative `rfilename`, case-sensitively,
 * with dot matching enabled. `include` absent/empty selects everything; `exclude`
 * always wins over `include`. Negation (`!` prefix) and brace expansion (`{a,b}`)
 * are not accepted by the API and are treated literally here.
 *
 * @param files - Repository files (each carrying an `rfilename`)
 * @param include - Optional glob patterns; a file is kept when any pattern matches
 * @param exclude - Optional glob patterns; a file is dropped when any pattern matches
 * @returns The selected files and how many were excluded
 */
export function selectHfFiles<T extends { rfilename: string }>(
  files: T[],
  include?: string[],
  exclude?: string[],
): HfFileSelection<T> {
  const includeMatchers = compilePatterns(include);
  const excludeMatchers = compilePatterns(exclude);

  const selected = files.filter(
    (file) =>
      (includeMatchers.length === 0 || includeMatchers.some((m) => m.match(file.rfilename))) &&
      !excludeMatchers.some((m) => m.match(file.rfilename)),
  );

  return { selected, excludedCount: files.length - selected.length };
}
