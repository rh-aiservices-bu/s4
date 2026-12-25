import { FastifyCorsOptions } from '@fastify/cors';

/**
 * Which other origins a browser may let call the API. The UI itself is served from the same
 * origin as the API and needs none of this.
 *
 * With ALLOWED_ORIGINS unset, every origin is reflected.
 */
export interface AllowedOrigins {
  /** The origins to allow, as browsers send them */
  origins: string[];
  /** Entries that are not an origin, and so allow nothing */
  invalid: string[];
}

/**
 * Read ALLOWED_ORIGINS, a comma-separated list such as "https://s4.example.com"
 *
 * @returns undefined if no restriction is asked for: the variable is unset or empty, or lists "*"
 */
export const getAllowedOrigins = (value = process.env.ALLOWED_ORIGINS): AllowedOrigins | undefined => {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (entries.length === 0 || entries.includes('*')) return undefined;

  const allowed: AllowedOrigins = { origins: [], invalid: [] };
  for (const entry of entries) {
    let url: URL | undefined;
    try {
      url = new URL(entry);
    } catch {
      // Listed as invalid below
    }
    const isOrigin =
      url &&
      /^https?:$/.test(url.protocol) &&
      url.href === `${url.origin}/` &&
      !entry.includes('?') &&
      !entry.includes('#');
    if (isOrigin) {
      allowed.origins.push(url!.origin);
    } else {
      allowed.invalid.push(entry);
    }
  }
  return allowed;
};

export const getCorsConfig = (): FastifyCorsOptions => {
  const allowed = getAllowedOrigins();
  return {
    origin: allowed ? allowed.origins : true, // true reflects the request origin (secure with JWT auth)
    credentials: true,
    methods: ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cookie'],
    exposedHeaders: ['Content-Disposition'],
  };
};
