/**
 * Authentication of the assembled application: every registered /api route that
 * is not public must refuse an unauthenticated request, however its URL is spelled.
 */
import { FastifyInstance, fastify as createFastify, HTTPMethods } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import cors from '@fastify/cors';
import http from 'http';
import { AddressInfo } from 'net';

// The built frontend is not available to tests
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  const isIndexHtml = (file: unknown) => String(file).endsWith('frontend/dist/index.html');
  return {
    ...actual,
    existsSync: (file: string) => isIndexHtml(file) || actual.existsSync(file),
    readFileSync: (file: string, options: unknown) =>
      isIndexHtml(file) ? '<html lang="en"><base href="/"></html>' : actual.readFileSync(file, options),
  };
});

jest.mock('@fastify/static', () => {
  const plugin = async (fastify: any, opts: { prefix?: string }) => {
    fastify.get(`${opts.prefix || ''}/main.js`, async () => 'static');
  };
  (plugin as any)[Symbol.for('skip-override')] = true;
  return { __esModule: true, default: plugin };
});

// Deliberately independent of the lists in authConfig: making a route public
// must require a change here as well.
const PUBLIC_API_ROUTES = ['/api', '/api/auth/info', '/api/auth/login', '/api/github/repo-info'];

interface RegisteredRoute {
  method: HTTPMethods;
  url: string;
}

// eslint-disable-next-line no-restricted-syntax -- hex conversion of a number
const encodeChar = (char: string) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`;

// Replace route parameters and wildcards with concrete values
const concrete = (url: string) => url.replace(/:[^/]+/g, 'x').replace(/\*/g, 'x');

// Other spellings of an /api/... path that the router might accept
const spellings = (path: string): string[] => {
  const rest = path.slice('/api'.length);
  return [
    path,
    `/%61pi${rest}`,
    `/a%70i${rest}`,
    `/ap%69${rest}`,
    `/%61%70%69${rest}`,
    `/api${rest.replace(/[a-z]/, encodeChar)}`,
  ];
};

// Loading the whole app and walking every route takes longer than the default 5 s on a busy machine
jest.setTimeout(60000);

describe.each([
  ['without NB_PREFIX', ''],
  ['with NB_PREFIX', '/notebook/ns'],
])('API authentication %s', (_name, prefix) => {
  let app: FastifyInstance;
  let token: string;
  const routes: RegisteredRoute[] = [];
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    jest.resetModules();
    process.env.UI_USERNAME = 'admin';
    process.env.UI_PASSWORD = 'test-password';
    process.env.JWT_SECRET = 'test-secret';
    process.env.NB_PREFIX = prefix;

    const { initializeApp } = await import('../../app');

    app = createFastify({ maxParamLength: 1000 });
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) {
        routes.push({ method, url: route.url });
      }
    });
    await app.register(cors, { origin: true });
    await app.register(fastifyCookie, { secret: process.env.JWT_SECRET });
    await app.register(initializeApp);
    await app.listen({ port: 0, host: '127.0.0.1' });

    const login = await app.inject({
      method: 'POST',
      url: `${prefix}/api/auth/login`,
      payload: { username: 'admin', password: 'test-password' },
    });
    token = login.json().token;
  });

  afterAll(async () => {
    await app?.close();
    process.env = { ...originalEnv };
    routes.length = 0;
  });

  // Sent over a socket because app.inject() normalizes the request target
  // (dot segments, leading double slash, fragment) before the application sees it
  const request = (method: string, path: string, headers: Record<string, string> = {}) =>
    new Promise<{ statusCode: number; type: string; body: string }>((resolve, reject) => {
      const { port } = app.server.address() as AddressInfo;
      const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          resolve({ statusCode: res.statusCode as number, type: String(res.headers['content-type']), body }),
        );
      });
      req.on('error', reject);
      req.end();
    });

  const protectedRoutes = () =>
    routes.filter(({ method, url }) => {
      const path = url.slice(prefix.length).replace(/(.)\/$/, '$1');
      // /api/ (trailing slash) is not public, unlike /api
      const isPublic = PUBLIC_API_ROUTES.includes(path) && url !== `${prefix}/api/`;
      return method !== 'OPTIONS' && url.startsWith(`${prefix}/api`) && !isPublic;
    });

  it('finds the routes of every API module', () => {
    const urls = protectedRoutes().map(({ url }) => url.slice(prefix.length));
    for (const module of [
      'auth',
      'buckets',
      'disclaimer',
      'local',
      'notifications',
      'objects',
      'settings',
      'transfer',
    ]) {
      expect(urls.some((url) => url.startsWith(`/api/${module}`))).toBe(true);
    }
  });

  it('refuses unauthenticated requests to every non-public route, however it is spelled', async () => {
    const accepted: string[] = [];

    for (const { method, url } of protectedRoutes()) {
      const path = concrete(url.slice(prefix.length));
      const urls = spellings(path).map((spelling) => `${prefix}${spelling}`);
      // Absolute-form request targets
      urls.push(...urls.map((url) => `http://localhost${url}`));
      if (prefix) {
        urls.push(`/%6eotebook/ns${path}`, `/notebook%2Fns${path}`);
      }

      for (const candidate of urls) {
        const decoys = ['', '?a=/api/auth/info', '#/api/auth/info', '?a=/api', '#/api'];
        for (const target of decoys.map((decoy) => `${candidate}${decoy}`)) {
          const response = await request(method, target);
          // An encoded slash after the prefix matches no route: only index.html is served
          const unmatched = target.includes('%2F') && response.type.startsWith('text/html');
          // The router rejects some absolute-form targets with a fragment before any route is chosen
          const badUrl =
            target.startsWith('http://') &&
            target.includes('#') &&
            response.statusCode === 400 &&
            (method === 'HEAD' || response.body.includes('FST_ERR_BAD_URL'));
          if (response.statusCode !== 401 && !unmatched && !badUrl) {
            accepted.push(`${method} ${target} -> ${response.statusCode}`);
          }
        }
      }
    }

    expect(accepted).toEqual([]);
  });

  it('has no routes outside /api other than the static and fallback ones', () => {
    const outside = routes
      .map(({ url }) => url)
      .filter((url) => url !== `${prefix}/api` && !url.startsWith(`${prefix}/api/`));
    const root = prefix ? [prefix, `${prefix}/`] : ['/'];
    // '*' is the CORS preflight route
    expect([...new Set(outside)].sort()).toEqual(['*', ...root, `${prefix}/main.js`].sort());
  });

  it('refuses a repeated ticket parameter on every non-public route', async () => {
    const accepted: string[] = [];

    for (const { method, url } of protectedRoutes()) {
      const target = `${concrete(url)}?ticket=a&ticket=b`;
      const response = await request(method, target);
      if (response.statusCode !== 401) {
        accepted.push(`${method} ${target} -> ${response.statusCode}`);
      }
    }

    expect(accepted).toEqual([]);
  });

  it('never lets a request continue when authentication throws', async () => {
    const auth = await import('../../plugins/auth');
    const spy = jest.spyOn(auth, 'authenticateUser');
    const accepted: string[] = [];

    try {
      for (const { method, url } of protectedRoutes()) {
        // Only the first call fails, so the plugin-level hooks cannot cover for the global one
        spy.mockRejectedValueOnce(new Error('injected authentication failure'));
        const response = await request(method, concrete(url));
        const rejected = response.statusCode === 500 && spy.mock.calls.length === 1;
        // HEAD responses have no body to compare
        if (!rejected || (method !== 'HEAD' && !response.body.includes('injected authentication failure'))) {
          accepted.push(`${method} ${url} -> ${response.statusCode}`);
        }
        spy.mockClear();
      }
    } finally {
      spy.mockRestore();
    }

    expect(accepted).toEqual([]);
  });

  it.each([
    '/api/auth/info/../../settings/s3',
    '/api/auth/login/%2e%2e/%2e%2e/settings/s3',
    '/api/auth/info%2F..%2F..%2Fsettings%2Fs3',
    '/api/settings/s3/',
    '/api//settings/s3',
    '//api/settings/s3',
    '/%2561pi/settings/s3',
    '/API/settings/s3',
    '/api%2Fsettings%2Fs3',
    '/api/auth/info#/../../settings/s3',
    'http://localhost/api/settings/s3',
  ])('does not disclose settings through %s', async (path) => {
    const target = path.startsWith('http://') ? path.replace('/api', `${prefix}/api`) : `${prefix}${path}`;
    const response = await request('GET', target);
    expect(response.body).not.toContain('secretAccessKey');
  });

  it('keeps public routes, static files and client-side routes public', async () => {
    for (const path of ['/api', '/api/auth/info', '/api/auth/info?x=1', '/%61pi/auth/info']) {
      expect([path, (await request('GET', `${prefix}${path}`)).statusCode]).toEqual([path, 200]);
    }
    expect((await request('HEAD', `${prefix}/api/auth/info`)).statusCode).toBe(200);
    expect((await request('GET', `${prefix}/main.js`)).body).toBe('static');
    for (const path of ['/', '/buckets', '/settings']) {
      expect((await request('GET', `${prefix}${path}`)).body).toContain('<html');
    }
  });

  it('allows CORS preflight', async () => {
    for (const path of ['/api/settings/s3', '/%61pi/settings/s3', '/api/unknown']) {
      const response = await request('OPTIONS', `${prefix}${path}`, {
        origin: 'http://example.com',
        'access-control-request-method': 'PUT',
      });
      expect(response.statusCode).toBe(204);
    }
  });

  it('keeps unknown API paths behind authentication', async () => {
    const authorization = `Bearer ${token}`;
    expect((await request('GET', `${prefix}/api/unknown`)).statusCode).toBe(401);
    expect((await request('POST', `${prefix}/api/unknown`)).statusCode).toBe(401);
    expect((await request('GET', `${prefix}/api/unknown`, { authorization })).statusCode).toBe(404);
  });

  it('accepts a valid token, on any spelling of the route', async () => {
    const authorization = `Bearer ${token}`;
    expect((await request('GET', `${prefix}/api/settings/s3`, { authorization })).statusCode).toBe(200);
    expect((await request('GET', `${prefix}/%61pi/settings/s3`, { authorization })).statusCode).toBe(200);
  });

  describe('SSE tickets', () => {
    const issue = async (resource: string) => {
      const response = await app.inject({
        method: 'POST',
        url: `${prefix}/api/auth/sse-ticket`,
        headers: { authorization: `Bearer ${token}` },
        payload: { resource, resourceType: 'transfer' },
      });
      return response.json().ticket as string;
    };

    it.each([
      // The router ends the path at "#" and reads what follows as the query string
      ['a fragment', (t: string) => `/api/settings/s3#/api/transfer/progress/job-1/&ticket=${t}`],
      ['a wildcard path', (t: string) => `/api/local/files/x/api/transfer/progress/job-1?ticket=${t}`],
    ])('are not accepted on other routes through %s', async (_case, url) => {
      const response = await request('GET', `${prefix}${url(await issue('job-1'))}`);
      expect(response.statusCode).toBe(400);
    });

    it('are accepted on their own progress endpoint only for their own resource', async () => {
      const wrong = await request('GET', `${prefix}/api/transfer/progress/job-2?ticket=${await issue('job-1')}`);
      expect(wrong.statusCode).toBe(401);

      // Passing authentication opens the event stream
      const right = await request('GET', `${prefix}/api/transfer/progress/job-1?ticket=${await issue('job-1')}`);
      expect(right.statusCode).toBe(200);
    });
  });
});
