import { HttpStatus } from './httpStatus';

// The far side's refusal of the credentials that S4 sent is not a refusal of the request to S4: passed on, a 401
// logs the user out of the web UI, and a browser makes a network error of a 407
const FOREIGN_AUTH_STATUSES = [401, 407];

/** Status for S4's own answer to a request that another server has refused with `status` */
export const ownStatus = (status: number): number => (FOREIGN_AUTH_STATUSES.includes(status) ? 502 : status);

/** For the connection tests, where a 403 too says something about the far side only */
export const testFailureStatus = (status: number): number =>
  status === HttpStatus.FORBIDDEN ? 502 : ownStatus(status);

export const proxyRefused = {
  error: 'ProxyAuthenticationFailed',
  message: 'The proxy refused the user name or password (407)',
};

/** How long a connection test waits for an answer */
export const CONNECTION_TEST_TIMEOUT_MS = 15000;

export const connectionTimedOut = {
  error: 'ConnectionTimeout',
  message: `No answer within ${CONNECTION_TEST_TIMEOUT_MS / 1000} seconds`,
};
