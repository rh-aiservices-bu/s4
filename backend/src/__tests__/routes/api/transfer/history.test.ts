import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { FastifyInstance } from 'fastify';
import transferRoutes from '../../../../routes/api/transfer';
import { transferQueue } from '../../../../utils/transferQueue';
import { listTransferJobs, getTransferJob } from '../../../../utils/transferHistoryStore';
import type { TransferHistoryRecord } from '../../../../utils/transferHistoryStore';
import type { TransferJob } from '../../../../utils/transferQueue';

jest.mock('../../../../utils/config', () => ({
  getS3Config: jest.fn(),
  getMaxConcurrentTransfers: jest.fn().mockReturnValue(2),
}));

jest.mock('../../../../utils/localStorage', () => ({
  validatePath: jest.fn(),
}));

jest.mock('../../../../utils/directoryListing', () => ({
  listS3DirectoryRecursive: jest.fn(),
  listLocalDirectoryRecursive: jest.fn(),
}));

jest.mock('../../../../utils/transferQueue', () => ({
  transferQueue: {
    getJob: jest.fn(),
    cancelJob: jest.fn(),
    getAllJobs: jest.fn().mockReturnValue([]),
    getMetadataLimiter: jest.fn().mockReturnValue((fn: () => Promise<unknown>) => fn()),
    on: jest.fn(),
    off: jest.fn(),
  },
}));

jest.mock('../../../../utils/transferHistoryStore', () => {
  const actual = jest.requireActual('../../../../utils/transferHistoryStore');
  return {
    ...(actual as object),
    listTransferJobs: jest.fn(),
    getTransferJob: jest.fn(),
    recordTransferJob: jest.fn(),
    attachTransferHistoryRecorder: jest.fn(),
  };
});

jest.mock('../../../../plugins/auth', () => ({
  authenticateUser: jest.fn(),
  authorizeLocation: jest.fn(),
}));

jest.mock('../../../../utils/auditLog', () => ({
  auditLog: jest.fn(),
}));

jest.mock('../../../../utils/logAccess', () => ({
  logAccess: jest.fn(),
}));

jest.mock('../../../../utils/rateLimit', () => ({
  checkRateLimit: jest.fn().mockReturnValue(true),
  getRateLimitResetTime: jest.fn(),
}));

const mockListTransferJobs = listTransferJobs as jest.MockedFunction<typeof listTransferJobs>;
const mockGetTransferJob = getTransferJob as jest.MockedFunction<typeof getTransferJob>;
const mockQueue = transferQueue as unknown as {
  getJob: jest.Mock;
  getAllJobs: jest.Mock;
};

function makeRecord(overrides: Partial<TransferHistoryRecord> = {}): TransferHistoryRecord {
  return {
    id: 'transfer-1-1',
    type: 'huggingface',
    status: 'completed',
    progress: { totalFiles: 3, completedFiles: 3, failedFiles: 0, totalBytes: 30, loadedBytes: 30, percentage: 100 },
    createdAt: '2026-12-15T10:00:00.000Z',
    startedAt: '2026-12-15T10:00:01.000Z',
    completedAt: '2026-12-15T10:04:12.000Z',
    ...overrides,
  };
}

function makeLiveJob(overrides: Partial<TransferJob> = {}): TransferJob {
  return {
    id: 'transfer-live-1',
    type: 'cross-storage',
    status: 'active',
    files: [
      {
        sourcePath: 's3:bucket/a.bin',
        destinationPath: 'local:local-0/a.bin',
        size: 10,
        loaded: 5,
        status: 'transferring',
      },
      {
        sourcePath: 's3:bucket/b.bin',
        destinationPath: 'local:local-0/b.bin',
        size: 10,
        loaded: 0,
        status: 'error',
        error: 'gone',
      },
    ],
    progress: { totalFiles: 2, completedFiles: 0, failedFiles: 1, totalBytes: 20, loadedBytes: 5, percentage: 25 },
    createdAt: new Date('2026-12-16T09:00:00.000Z'),
    startedAt: new Date('2026-12-16T09:00:01.000Z'),
    metadata: { userId: 'admin', destination: 'local', path: 'copies' },
    abortController: new AbortController(),
    ...overrides,
  };
}

describe('transfer history routes', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockListTransferJobs.mockResolvedValue({ records: [], total: 0 });
    mockQueue.getAllJobs.mockReturnValue([]);
    mockQueue.getJob.mockReturnValue(undefined);
    mockGetTransferJob.mockResolvedValue(undefined);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Fastify = require('fastify');
    fastify = Fastify();
    await fastify.register(transferRoutes);
  });

  afterEach(async () => {
    await fastify.close();
  });

  it('serves GET /jobs as a list instead of being shadowed by GET /:jobId', async () => {
    mockListTransferJobs.mockResolvedValue({ records: [makeRecord()], total: 1 });

    const response = await fastify.inject({ method: 'GET', url: '/jobs' });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Array.isArray(body.jobs)).toBe(true);
    expect(body.jobs).toHaveLength(1);
    expect(body.total).toBe(1);
    expect(body.jobs[0].jobId).toBe('transfer-1-1');
  });

  it('sorts stored and live records together by createdAt descending', async () => {
    const oldest = makeRecord({ id: 'transfer-oldest', createdAt: '2026-12-14T08:00:00.000Z' });
    const newestStored = makeRecord({ id: 'transfer-newest-stored', createdAt: '2026-12-16T07:00:00.000Z' });
    mockListTransferJobs.mockResolvedValue({ records: [oldest, newestStored], total: 2 });
    mockQueue.getAllJobs.mockReturnValue([makeLiveJob({ id: 'transfer-live-middle' })]);

    const response = await fastify.inject({ method: 'GET', url: '/jobs' });

    expect(response.statusCode).toBe(200);
    expect(response.json().jobs.map((job: { jobId: string }) => job.jobId)).toEqual([
      'transfer-live-middle',
      'transfer-newest-stored',
      'transfer-oldest',
    ]);
  });

  it('paginates the merged list and reports the pre-slice total', async () => {
    const records = [
      makeRecord({ id: 'transfer-3', createdAt: '2026-12-16T09:00:00.000Z' }),
      makeRecord({ id: 'transfer-2', createdAt: '2026-12-16T08:00:00.000Z' }),
      makeRecord({ id: 'transfer-1', createdAt: '2026-12-16T07:00:00.000Z' }),
    ];
    mockListTransferJobs.mockResolvedValue({ records, total: 3 });

    const response = await fastify.inject({ method: 'GET', url: '/jobs?limit=1&offset=1' });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.total).toBe(3);
    expect(body.jobs.map((job: { jobId: string }) => job.jobId)).toEqual(['transfer-2']);
  });

  it('filters by type and status', async () => {
    const huggingface = makeRecord({ id: 'transfer-hf', type: 'huggingface', status: 'completed' });
    const crossStorageFailed = makeRecord({ id: 'transfer-cross', type: 'cross-storage', status: 'failed' });
    mockListTransferJobs.mockResolvedValue({ records: [huggingface, crossStorageFailed], total: 2 });

    const byType = await fastify.inject({ method: 'GET', url: '/jobs?type=cross-storage' });
    expect(byType.json().jobs.map((job: { jobId: string }) => job.jobId)).toEqual(['transfer-cross']);

    const byStatus = await fastify.inject({ method: 'GET', url: '/jobs?status=completed' });
    expect(byStatus.json().jobs.map((job: { jobId: string }) => job.jobId)).toEqual(['transfer-hf']);

    const byBoth = await fastify.inject({ method: 'GET', url: '/jobs?type=cross-storage&status=completed' });
    expect(byBoth.json()).toEqual({ jobs: [], total: 0 });
  });

  it('merges a stored and a live record with the same id, live winning', async () => {
    mockListTransferJobs.mockResolvedValue({
      records: [makeRecord({ id: 'transfer-same', status: 'completed' })],
      total: 1,
    });
    mockQueue.getAllJobs.mockReturnValue([makeLiveJob({ id: 'transfer-same', status: 'active' })]);

    const response = await fastify.inject({ method: 'GET', url: '/jobs' });

    const body = response.json();
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0].jobId).toBe('transfer-same');
    expect(body.jobs[0].status).toBe('active');
    expect(body.jobs[0]).not.toHaveProperty('files');
  });

  it('never serialises an abort controller', async () => {
    mockQueue.getAllJobs.mockReturnValue([makeLiveJob()]);
    mockQueue.getJob.mockReturnValue(makeLiveJob());

    const list = await fastify.inject({ method: 'GET', url: '/jobs' });
    const detail = await fastify.inject({ method: 'GET', url: '/jobs/transfer-live-1' });

    expect(list.statusCode).toBe(200);
    expect(detail.statusCode).toBe(200);
    expect(list.body).not.toContain('abortController');
    expect(detail.body).not.toContain('abortController');
  });

  it('rejects invalid limit and offset with the { error, message } envelope', async () => {
    for (const url of [
      '/jobs?limit=0',
      '/jobs?limit=101',
      '/jobs?limit=abc',
      '/jobs?limit=20abc',
      '/jobs?offset=-1',
      '/jobs?offset=-1x',
    ]) {
      const response = await fastify.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(400);
      expect(Object.keys(response.json()).sort()).toEqual(['error', 'message']);
    }
  });

  it('rejects inherited object keys as type or status filters', async () => {
    const cases = [
      { url: '/jobs?type=constructor', message: /^type must be one of: / },
      { url: '/jobs?status=constructor', message: /^status must be one of: / },
    ];
    for (const { url, message } of cases) {
      const response = await fastify.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(Object.keys(body).sort()).toEqual(['error', 'message']);
      expect(body.message).toMatch(message);
    }
  });

  it('returns 404 for an unknown history entry', async () => {
    mockQueue.getJob.mockReturnValue(undefined);
    mockGetTransferJob.mockResolvedValue(undefined);

    const response = await fastify.inject({ method: 'GET', url: '/jobs/transfer-missing' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Job not found' });
  });

  it('returns a stored entry with its error files', async () => {
    mockGetTransferJob.mockResolvedValue(
      makeRecord({
        id: 'transfer-stored',
        status: 'failed',
        metadata: { userId: 'admin', modelId: 'meta-llama/Llama-2-7b-hf' },
        files: [
          {
            sourcePath: 'hf:meta-llama/Llama-2-7b-hf/model.safetensors',
            destinationPath: 's3:models/model.safetensors',
            size: 10,
            error: 'denied',
          },
        ],
      }),
    );

    const response = await fastify.inject({ method: 'GET', url: '/jobs/transfer-stored' });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.jobId).toBe('transfer-stored');
    expect(body.files).toHaveLength(1);
    expect(body.files[0].error).toBe('denied');
    expect(body.metadata.userId).toBe('admin');
    expect(body.createdAt).toBe('2026-12-15T10:00:00.000Z');
  });

  it('prefers the live job for a detail lookup and always returns files', async () => {
    mockQueue.getJob.mockReturnValue(makeLiveJob({ id: 'transfer-live' }));
    mockGetTransferJob.mockResolvedValue(makeRecord({ id: 'transfer-live', status: 'completed' }));

    const response = await fastify.inject({ method: 'GET', url: '/jobs/transfer-live' });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe('active');
    // Only failed files are recorded, so the completed-looking file is not exposed
    expect(body.files).toEqual([
      { sourcePath: 's3:bucket/b.bin', destinationPath: 'local:local-0/b.bin', size: 10, error: 'gone' },
    ]);
    expect(mockGetTransferJob).not.toHaveBeenCalled();
  });
});
