import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import axios, { AxiosRequestConfig } from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyConfig } from '../../../utils/config';
import { proxiesFor } from '../../../utils/proxy';
import { sanitizeErrorForLogging } from '../../../utils/errorLogging';
import { createLogger } from '../../../utils/logger';

const logger = createLogger(undefined, '[GitHub]');

const GITHUB_REPO_URL = 'https://api.github.com/repos/rh-aiservices-bu/s4';
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

interface GitHubRepoCache {
  stargazers_count: number;
  forks_count: number;
  timestamp: number;
}

let cache: GitHubRepoCache | null = null;
// In a closed network GitHub is never reached: ask again no sooner than the cache would, and warn once
let failedAt = 0;
let isFailureLogged = false;

/** What is answered while GitHub has never been reached. Not an error: the counts are decoration */
const unknownCounts: Record<'stargazers_count' | 'forks_count', null> = { stargazers_count: null, forks_count: null };

export default async (fastify: FastifyInstance): Promise<void> => {
  fastify.get('/repo-info', async (_req: FastifyRequest, reply: FastifyReply) => {
    // Return cached data if still fresh
    if (cache && Date.now() - cache.timestamp < CACHE_TTL_MS) {
      return reply.send({
        stargazers_count: cache.stargazers_count,
        forks_count: cache.forks_count,
      });
    }

    if (!cache && failedAt && Date.now() - failedAt < CACHE_TTL_MS) {
      return reply.send(unknownCounts);
    }

    try {
      const { httpsProxy } = proxiesFor(GITHUB_REPO_URL, getProxyConfig());
      const axiosOptions: AxiosRequestConfig = {
        headers: {
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 's4-backend',
        },
        timeout: 10000,
        proxy: false, // Disable axios default proxy handling
      };

      if (httpsProxy) {
        axiosOptions.httpsAgent = new HttpsProxyAgent(httpsProxy);
      }

      const response = await axios.get(GITHUB_REPO_URL, axiosOptions);

      failedAt = 0;
      isFailureLogged = false;
      cache = {
        stargazers_count: response.data.stargazers_count,
        forks_count: response.data.forks_count,
        timestamp: Date.now(),
      };

      return reply.send({
        stargazers_count: cache.stargazers_count,
        forks_count: cache.forks_count,
      });
    } catch (error) {
      if (!isFailureLogged) {
        isFailureLogged = true;
        logger.warn(sanitizeErrorForLogging(error), 'GitHub cannot be reached: the star and fork counts are left out');
      }

      // Stale-cache fallback: return old data if available
      if (cache) {
        return reply.send({
          stargazers_count: cache.stargazers_count,
          forks_count: cache.forks_count,
        });
      }

      failedAt = Date.now();
      return reply.send(unknownCounts);
    }
  });
};
