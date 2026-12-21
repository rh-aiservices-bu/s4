import { selectHfFiles } from '../../utils/hfFileFilter';

describe('selectHfFiles', () => {
  const files = [
    { rfilename: 'config.json' },
    { rfilename: 'model.safetensors' },
    { rfilename: 'pytorch_model.bin' },
    { rfilename: '.gitattributes' },
    { rfilename: 'sub/model.safetensors' },
  ];

  it('returns all files when include and exclude are absent or empty', () => {
    const absent = selectHfFiles(files, undefined, undefined);
    expect(absent.selected.map((f) => f.rfilename)).toEqual(files.map((f) => f.rfilename));
    expect(absent.excludedCount).toBe(0);

    const empty = selectHfFiles(files, [], []);
    expect(empty.selected.map((f) => f.rfilename)).toEqual(files.map((f) => f.rfilename));
    expect(empty.excludedCount).toBe(0);
  });

  it('keeps only files matching an include pattern', () => {
    const result = selectHfFiles(files, ['*.json']);
    expect(result.selected.map((f) => f.rfilename)).toEqual(['config.json']);
    expect(result.excludedCount).toBe(4);
  });

  it('drops files matching an exclude pattern', () => {
    const result = selectHfFiles(files, undefined, ['*.bin']);
    expect(result.selected.map((f) => f.rfilename)).toEqual([
      'config.json',
      'model.safetensors',
      '.gitattributes',
      'sub/model.safetensors',
    ]);
    expect(result.excludedCount).toBe(1);
  });

  it('exclude wins over include', () => {
    // `*` only matches root files, so sub/model.safetensors is not included either
    const result = selectHfFiles(files, ['*'], ['*.bin']);
    expect(result.selected.map((f) => f.rfilename)).toEqual(['config.json', 'model.safetensors', '.gitattributes']);
    expect(result.excludedCount).toBe(2);
  });

  it('* does not cross directory boundaries', () => {
    const result = selectHfFiles(files, ['*.safetensors']);
    expect(result.selected.map((f) => f.rfilename)).toEqual(['model.safetensors']);
    expect(result.excludedCount).toBe(4);
  });

  it('** matches files at any depth', () => {
    const result = selectHfFiles(files, ['**/*.safetensors']);
    expect(result.selected.map((f) => f.rfilename)).toEqual(['model.safetensors', 'sub/model.safetensors']);
    expect(result.excludedCount).toBe(3);
  });

  it('matches dotfiles because dot matching is enabled', () => {
    // A bare `*` only selects `.gitattributes` when `dot: true` is in effect
    const bare = selectHfFiles(files, ['*']);
    expect(bare.selected.map((f) => f.rfilename)).toContain('.gitattributes');

    const explicit = selectHfFiles(files, ['.git*']);
    expect(explicit.selected.map((f) => f.rfilename)).toEqual(['.gitattributes']);
    expect(explicit.excludedCount).toBe(4);

    // A suffix-specific pattern still only matches that suffix
    const suffix = selectHfFiles(files, ['*.json']);
    expect(suffix.selected.map((f) => f.rfilename)).toEqual(['config.json']);
  });

  it('treats brace syntax literally (the API rejects brace patterns)', () => {
    // `{a,b}` is not a supported syntax: the route rejects it before the scan, and
    // brace expansion is disabled here so a brace pattern can never fan out.
    const braced = selectHfFiles(files, ['*.{json,bin}']);
    expect(braced.selected).toEqual([]);
    expect(braced.excludedCount).toBe(files.length);

    const literal = selectHfFiles(
      [{ rfilename: 'x5y' }, { rfilename: 'x{0..99999999}y' }],
      ['x{0..99999999}y'],
    );
    expect(literal.selected.map((f) => f.rfilename)).toEqual(['x{0..99999999}y']);
  });

  it('returns an empty selection when nothing matches', () => {
    const result = selectHfFiles(files, ['*.xyz']);
    expect(result.selected).toEqual([]);
    expect(result.excludedCount).toBe(5);
  });

  it('trims whitespace around pattern entries', () => {
    const trimmed = selectHfFiles(files, [' *.json ']);
    const plain = selectHfFiles(files, ['*.json']);
    expect(trimmed.selected).toEqual(plain.selected);
    expect(trimmed.excludedCount).toBe(plain.excludedCount);
  });
});
