import { FastifyInstance, fastify as createFastify } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { initializeApp } from '../../app';

// The built frontend is not available to tests. The log folder is as on a read-only file system when asked
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  const isIndexHtml = (file: unknown) => String(file).endsWith('frontend/dist/index.html');
  const refuse = () => {
    if ((globalThis as any).readOnlyLogs) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
  };
  const guard =
    (name: string) =>
    (file: string, ...args: unknown[]) => {
      if (/\/logs(\/access\.log)?$/.test(String(file))) refuse();
      return actual[name](file, ...args);
    };
  return {
    ...actual,
    mkdirSync: guard('mkdirSync'),
    accessSync: guard('accessSync'),
    appendFileSync: guard('appendFileSync'),
    existsSync: (file: string) => isIndexHtml(file) || actual.existsSync(file),
    readFileSync: (file: string, options: unknown) =>
      isIndexHtml(file) ? '<html lang="en"><base href="/"></html>' : actual.readFileSync(file, options),
  };
});

jest.mock('@fastify/static', () => {
  const plugin = async (): Promise<void> => undefined;
  (plugin as any)[Symbol.for('skip-override')] = true;
  return { __esModule: true, default: plugin };
});

const originalEnv = { ...process.env };
let app: FastifyInstance;
let logged: string[];

const start = async (env: Record<string, string>) => {
  delete process.env.UI_USERNAME;
  delete process.env.UI_PASSWORD;
  delete process.env.DISABLE_AUTH;
  Object.assign(process.env, env);
  logged = [];
  app = createFastify({ logger: { level: 'warn', stream: { write: (line: string) => logged.push(line) } } });
  await app.register(fastifyCookie, { secret: 'test-secret' });
  await app.register(initializeApp);
};

afterEach(async () => {
  await app.close();
  (globalThis as any).readOnlyLogs = false;
  process.env = { ...originalEnv };
});

const messages = () => logged.map((line) => JSON.parse(line).msg as string);
const info = async () => (await app.inject({ method: 'GET', url: '/api/auth/info' })).json();
const settings = async () => (await app.inject({ method: 'GET', url: '/api/settings/huggingface' })).statusCode;

describe('a login that is demanded and not configured', () => {
  it('refuses the API, says so to the login page, and names what is missing once', async () => {
    await start({ DISABLE_AUTH: 'false' });

    expect(await settings()).toBe(401);
    expect(await info()).toEqual({ authMode: 'simple', authRequired: true, loginConfigured: false });
    await info();
    const said = messages().filter((message) => message.includes('UI_USERNAME'));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/UI_USERNAME and UI_PASSWORD are not set.*auth\.enabled=false/);
  });

  it.each([' FALSE ', 'False'])('is demanded with DISABLE_AUTH="%s" too', async (value) => {
    await start({ DISABLE_AUTH: value });

    expect(await settings()).toBe(401);
  });

  it('names only the one that is missing', async () => {
    await start({ DISABLE_AUTH: 'false', UI_USERNAME: 'admin' });

    expect(await settings()).toBe(401);
    expect(messages().join()).toContain('No login is configured: UI_PASSWORD is not set');
  });
});

it('keeps a configured login as it is with DISABLE_AUTH=false', async () => {
  await start({ DISABLE_AUTH: 'false', UI_USERNAME: 'admin', UI_PASSWORD: 'secret' });

  expect(await info()).toEqual({ authMode: 'simple', authRequired: true });
  expect(await settings()).toBe(401);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'secret' },
  });
  expect(login.statusCode).toBe(200);
  expect(messages().join()).not.toContain('UI_');
});

it('says once at start that one of the two alone gives no login', async () => {
  await start({ UI_PASSWORD: 'secret' });

  expect(await info()).toEqual({ authMode: 'none', authRequired: false });
  await info();
  expect(messages().filter((message) => message.includes('UI_USERNAME is not set'))).toHaveLength(1);
});

it('starts and answers when the log folder cannot be written', async () => {
  (globalThis as any).readOnlyLogs = true;

  await start({});

  expect((await app.inject({ method: 'GET', url: '/api/auth/info' })).statusCode).toBe(200);
  await info();
  expect(messages().filter((message) => message.includes('no access log is kept'))).toHaveLength(2);
});
