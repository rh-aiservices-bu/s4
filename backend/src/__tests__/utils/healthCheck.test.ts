type HealthCheck = typeof import('../../utils/healthCheck').isHealthCheckRequest;

describe.each([
  ['without NB_PREFIX', ''],
  ['with NB_PREFIX', '/notebook/ns'],
])('isHealthCheckRequest %s', (_name, prefix) => {
  const originalPrefix = process.env.NB_PREFIX;
  let isHealthCheckRequest: HealthCheck;

  beforeAll(async () => {
    jest.resetModules();
    process.env.NB_PREFIX = prefix;
    ({ isHealthCheckRequest } = await import('../../utils/healthCheck'));
  });

  afterAll(() => {
    if (originalPrefix === undefined) {
      delete process.env.NB_PREFIX;
    } else {
      process.env.NB_PREFIX = originalPrefix;
    }
  });

  it('matches GET on the probe and idle culler routes', () => {
    for (const path of ['/api', '/api/kernels', '/api/terminals']) {
      expect(isHealthCheckRequest(`${prefix}${path}`, 'GET', `${prefix}${path}`)).toBe(true);
    }
  });

  it('matches unprefixed probes that reach no route', () => {
    for (const path of ['/api', '/api/kernels', '/api/terminals']) {
      expect(isHealthCheckRequest(undefined, 'GET', path)).toBe(true);
    }
  });

  it('does not match requests that only end like a probe', () => {
    expect(isHealthCheckRequest(`${prefix}/api/settings/s3`, 'GET', `${prefix}/api/settings/s3?a=/api`)).toBe(false);
    for (const url of ['/foo/api', '/x?a=/api', '/api?a=/api', '/%61pi/settings/s3?a=/api', 'http://host/api']) {
      expect(isHealthCheckRequest(undefined, 'GET', url)).toBe(false);
    }
  });

  it('does not match other methods', () => {
    expect(isHealthCheckRequest(`${prefix}/api`, 'POST', `${prefix}/api`)).toBe(false);
    expect(isHealthCheckRequest(undefined, 'POST', '/api')).toBe(false);
  });
});
