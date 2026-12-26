import { FastifyInstance, fastify as createFastify } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import { ListObjectsV2Command, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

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
  const plugin = async (): Promise<void> => undefined;
  (plugin as any)[Symbol.for('skip-override')] = true;
  return { __esModule: true, default: plugin };
});

const s3Mock = mockClient(S3Client);
const originalEnv = { ...process.env };
let app: FastifyInstance;
let localRoot: string;

beforeAll(async () => {
  localRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 's4-folder-'));
  process.env.LOCAL_STORAGE_PATHS = localRoot;
  const { initializeApp } = await import('../../app');
  app = createFastify({ routerOptions: { maxParamLength: 2000 } });
  await app.register(fastifyCookie, { secret: 'test-secret' });
  await app.register(fastifyMultipart);
  await app.register(initializeApp);
});

afterAll(async () => {
  await app.close();
  process.env = { ...originalEnv };
  await fsp.rm(localRoot, { recursive: true, force: true });
});

// eslint-disable-next-line no-restricted-syntax -- the API takes keys in this form
const encode = (name: string) => Buffer.from(name).toString('base64url');

const s3Error = (name: string, status: number) =>
  new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode: status } });

describe('creating a folder in a bucket', () => {
  beforeEach(() => {
    s3Mock.reset();
    s3Mock.on(ListObjectsV2Command).resolves({ KeyCount: 0 });
    s3Mock.on(PutObjectCommand).resolves({});
  });

  const create = () => app.inject({ method: 'POST', url: `/api/objects/folder/bucket/${encode('a/b')}` });
  const stored = () => s3Mock.commandCalls(PutObjectCommand).map((call) => call.args[0].input);

  it('stores the marker on the condition that there is no object with its key', async () => {
    expect((await create()).statusCode).toBe(200);
    expect(stored()).toEqual([expect.objectContaining({ Key: 'a/b/.s3keep', IfNoneMatch: '*' })]);
    expect(s3Mock.commandCalls(ListObjectsV2Command)[0].args[0].input).toMatchObject({ Prefix: 'a/b/' });
  });

  it('stores nothing in a folder that has objects', async () => {
    s3Mock.on(ListObjectsV2Command).resolves({ KeyCount: 1, Contents: [{ Key: 'a/b/.s3keep', Size: 4 }] });

    const response = await create();

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('FolderExists');
    expect(stored()).toEqual([]);
  });

  it.each([
    ['PreconditionFailed', 412],
    ['ConditionalRequestConflict', 409],
  ])('reports that the folder exists when another request stored it first (%s)', async (name, status) => {
    s3Mock.on(PutObjectCommand).rejects(s3Error(name, status));

    const response = await create();

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('FolderExists');
  });

  it('creates the folder on a service without conditional writes', async () => {
    s3Mock.on(PutObjectCommand).rejectsOnce(s3Error('NotImplemented', 501)).resolves({});

    expect((await create()).statusCode).toBe(200);
    expect(stored()[1]).not.toHaveProperty('IfNoneMatch');
  });

  it('says that a name too long for the built-in storage is the reason', async () => {
    s3Mock.on(PutObjectCommand).rejects(s3Error('UnknownError', 500));

    const response = await app.inject({ method: 'POST', url: `/api/objects/folder/bucket/${encode('n'.repeat(300))}` });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'KeyTooLong', message: expect.stringContaining('name this long') });
  });

  it('passes on other errors', async () => {
    s3Mock.on(PutObjectCommand).rejects(s3Error('AccessDenied', 403));

    expect((await create()).statusCode).toBe(403);
  });
});

describe('creating a local folder', () => {
  const create = (name: string, query = '?exclusive=true') =>
    app.inject({ method: 'POST', url: `/api/local/directories/local-0/${encode(name)}${query}` });

  it('refuses a name that is taken, and leaves what has it', async () => {
    expect((await create('new')).statusCode).toBe(200);
    await fsp.writeFile(path.join(localRoot, 'new', 'kept'), 'data');
    await fsp.writeFile(path.join(localRoot, 'file'), 'data');

    for (const name of ['new', 'file']) {
      const response = await create(name);
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe('FolderExists');
    }
    expect(await fsp.readFile(path.join(localRoot, 'new', 'kept'), 'utf8')).toBe('data');
  });

  it('lets one of several requests at the same time create the folder', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, () => create('contested')));

    expect(answers.map((response) => response.statusCode).sort()).toEqual([200, ...Array(11).fill(409)]);
  });

  it('lets one of several requests for a folder further down create it', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, () => create('a/b/c')));

    expect(answers.map((response) => response.statusCode).sort()).toEqual([200, ...Array(11).fill(409)]);
  });

  it('accepts a folder that exists without the option, as mkdir -p does', async () => {
    await create('parent', '');

    expect((await create('parent', '')).statusCode).toBe(200);
  });
});
