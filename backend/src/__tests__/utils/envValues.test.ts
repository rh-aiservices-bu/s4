const originalEnv = { ...process.env };

const load = <T>(module: string, env: Record<string, string>): T => {
  let loaded!: T;
  jest.isolateModules(() => {
    process.env = { ...originalEnv, ...env };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require(module);
  });
  return loaded;
};
const config = (env: Record<string, string>) => load<typeof import('../../utils/config')>('../../utils/config', env);
const constants = (env: Record<string, string>) =>
  load<typeof import('../../utils/constants')>('../../utils/constants', env);

afterAll(() => {
  process.env = originalEnv;
});

it.each(['abc', '0', '-1', '2.5'])('uses 2 concurrent transfers for MAX_CONCURRENT_TRANSFERS=%s', (value) => {
  expect(config({ MAX_CONCURRENT_TRANSFERS: value }).getMaxConcurrentTransfers()).toBe(2);
});

it.each([
  ['0.05', 53687091],
  ['1.5', 1610612736],
  ['0,5', 20 * 1024 ** 3],
  ['Infinity', 20 * 1024 ** 3],
  ['100GB', 20 * 1024 ** 3],
  ['1e3', 20 * 1024 ** 3],
  [' 2 ', 2 * 1024 ** 3],
])('limits files with MAX_FILE_SIZE_GB=%s to %d bytes', (value, bytes) => {
  expect(config({ MAX_FILE_SIZE_GB: value }).getMaxFileSizeBytes()).toBe(bytes);
});

it('uses info for a LOG_LEVEL that there is not, and names the variable', () => {
  const { LOG_LEVEL, LOG_LEVEL_PROBLEM } = constants({ LOG_LEVEL: 'verbose' });

  expect(LOG_LEVEL).toBe('info');
  expect(LOG_LEVEL_PROBLEM).toContain('LOG_LEVEL is "verbose"');
  expect(constants({ LOG_LEVEL: 'DEBUG' })).toMatchObject({ LOG_LEVEL: 'debug', LOG_LEVEL_PROBLEM: null });
});

it.each(['abc', '0', '70000', '5000.5'])('refuses PORT=%s', (value) => {
  expect(constants({ PORT: value }).PORT_PROBLEM).toContain(`PORT is "${value}"`);
});

it('takes a good PORT', () => {
  expect(constants({ PORT: '5000' })).toMatchObject({ PORT: 5000, PORT_PROBLEM: null });
});

// As in the container image and the documentation; an empty value is no value
it.each([undefined, ''])('listens on 5000 with PORT=%j', (value) => {
  expect(constants({ PORT: value as string })).toMatchObject({ PORT: 5000, PORT_PROBLEM: null });
});
