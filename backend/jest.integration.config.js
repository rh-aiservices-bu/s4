/**
 * Integration tests against the real RGW image: `npm run test:integration`.
 *
 * Needs docker or podman, openssl, and a free port 7480. The files end in
 * `.integration.ts` so that the unit test run does not pick them up.
 */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/integration/**/*.integration.ts'],
  setupFiles: ['<rootDir>/src/__tests__/integration/env.ts'],
  testTimeout: 60000,
  maxWorkers: 1,
};
