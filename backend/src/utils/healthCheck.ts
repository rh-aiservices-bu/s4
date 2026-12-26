import { NB_PREFIX } from './constants';

// OpenShift liveness/readiness probes and idle culler endpoints
const HEALTH_CHECK_PATHS = ['/api', '/api/kernels', '/api/terminals'];
const HEALTH_CHECK_ROUTES = HEALTH_CHECK_PATHS.map((path) => `${NB_PREFIX}${path}`);

/**
 * Whether a request is a health check probe or idle culler request, which are
 * left out of the request log.
 *
 * @param routePattern - The matched route (request.routeOptions.url)
 * @param url - Raw request URL, only consulted when no route matched: with
 *   NB_PREFIX set, probes (the Helm chart's use /api) arrive without the prefix
 *   and reach only the not-found handler. It must equal a probe path exactly, so
 *   that other requests cannot be shaped to escape logging.
 */
export const isHealthCheckRequest = (routePattern: string | undefined, method: string, url: string): boolean => {
  if (method !== 'GET') {
    return false;
  }
  return routePattern === undefined ? HEALTH_CHECK_PATHS.includes(url) : HEALTH_CHECK_ROUTES.includes(routePattern);
};
