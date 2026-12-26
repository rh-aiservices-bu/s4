import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Transfers from '@app/components/Transfers/Transfers';
import { storageService } from '@app/services/storageService';
import type { TransferHistoryJob } from '@app/services/storageService';
import { MockEventSource } from '../../../utils/testHelpers';

jest.mock('@app/services/storageService', () => ({
  storageService: {
    getTransferJobs: jest.fn(),
    getTransferJob: jest.fn(),
  },
}));

jest.mock('@app/utils/emitter', () => ({
  __esModule: true,
  default: {
    emit: jest.fn(),
  },
}));

let mockEventSource: MockEventSource;

jest.mock('@app/utils/sseTickets', () => ({
  createAuthenticatedEventSource: jest.fn(() => {
    mockEventSource = new MockEventSource('http://test.com/events');
    return Promise.resolve(mockEventSource);
  }),
}));

import { createAuthenticatedEventSource } from '@app/utils/sseTickets';

const mockGetTransferJobs = storageService.getTransferJobs as jest.MockedFunction<
  typeof storageService.getTransferJobs
>;
const mockGetTransferJob = storageService.getTransferJob as jest.MockedFunction<typeof storageService.getTransferJob>;
const mockCreateAuthenticatedEventSource = createAuthenticatedEventSource as jest.MockedFunction<
  typeof createAuthenticatedEventSource
>;

function makeJob(overrides: Partial<TransferHistoryJob> = {}): TransferHistoryJob {
  return {
    jobId: 'transfer-1-1',
    type: 'huggingface',
    status: 'completed',
    metadata: { modelId: 'meta-llama/Llama-2-7b-hf', destination: 'models', path: 'llama-2' },
    progress: { totalFiles: 3, completedFiles: 3, failedFiles: 0, totalBytes: 30, loadedBytes: 30, percentage: 100 },
    createdAt: '2026-12-15T10:00:00.000Z',
    startedAt: '2026-12-15T10:00:01.000Z',
    completedAt: '2026-12-15T10:04:12.000Z',
    ...overrides,
  };
}

const completedJob = makeJob();
const failedJob = makeJob({
  jobId: 'transfer-1-2',
  status: 'failed',
  progress: { totalFiles: 3, completedFiles: 2, failedFiles: 1, totalBytes: 30, loadedBytes: 20, percentage: 66 },
  createdAt: '2026-12-15T11:00:00.000Z',
  completedAt: '2026-12-15T11:01:00.000Z',
  error: '1 of 3 files failed',
});
const activeJob = makeJob({
  jobId: 'transfer-1-3',
  type: 'cross-storage',
  status: 'active',
  metadata: { destination: 'local', path: 'copies' },
  progress: { totalFiles: 2, completedFiles: 1, failedFiles: 0, totalBytes: 20, loadedBytes: 10, percentage: 50 },
  createdAt: '2026-12-16T09:00:00.000Z',
  startedAt: '2026-12-16T09:00:01.000Z',
  completedAt: undefined,
});

describe('Transfers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetTransferJobs.mockResolvedValue({ jobs: [], total: 0 });
  });

  afterEach(() => {
    mockEventSource?.close();
  });

  it('shows the empty state when no transfers were recorded', async () => {
    render(<Transfers />);

    expect(await screen.findByText('No transfers yet')).toBeInTheDocument();
  });

  it('shows how many files were skipped', async () => {
    const job = makeJob({ progress: { ...completedJob.progress, skippedFiles: 2 } });
    mockGetTransferJobs.mockResolvedValue({ jobs: [job], total: 1 });

    render(<Transfers />);

    expect(await screen.findByText('2 skipped')).toBeInTheDocument();
  });

  it('renders status, file counters and failed counts', async () => {
    mockGetTransferJobs.mockResolvedValue({ jobs: [completedJob, failedJob], total: 2 });

    render(<Transfers />);

    expect(await screen.findByText('Completed')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('3/3')).toBeInTheDocument();
    expect(screen.getByText('2/3')).toBeInTheDocument();
    expect(screen.getByText('1 failed')).toBeInTheDocument();
    expect(screen.getAllByText('meta-llama/Llama-2-7b-hf')).toHaveLength(2);
  });

  it('loads the detail entry and shows recorded file errors', async () => {
    const user = userEvent.setup();
    mockGetTransferJobs.mockResolvedValue({ jobs: [failedJob], total: 1 });
    mockGetTransferJob.mockResolvedValue({
      ...failedJob,
      files: [
        {
          sourcePath: 'hf:meta-llama/Llama-2-7b-hf/model.safetensors',
          destinationPath: 's3:models/model.safetensors',
          size: 10,
          error: 'permission denied',
        },
      ],
    });

    render(<Transfers />);

    await user.click(await screen.findByRole('button', { name: 'Hugging Face import' }));

    await waitFor(() => expect(mockGetTransferJob).toHaveBeenCalledWith('transfer-1-2'));
    expect(await screen.findByText('s3:models/model.safetensors: permission denied')).toBeInTheDocument();
  });

  it('shows startedAt rather than createdAt in the Started cell', async () => {
    const delayedJob = makeJob({
      jobId: 'transfer-1-4',
      createdAt: '2026-12-16T08:00:00.000Z',
      startedAt: '2026-12-16T08:45:30.000Z',
    });
    mockGetTransferJobs.mockResolvedValue({ jobs: [delayedJob], total: 1 });

    render(<Transfers />);

    const typeButton = await screen.findByRole('button', { name: 'Hugging Face import' });
    const row = typeButton.closest('tr');
    expect(row).not.toBeNull();
    const cells = within(row!).getAllByRole('cell');
    expect(cells).toHaveLength(7);
    expect(cells[5]).toHaveTextContent(new Date('2026-12-16T08:45:30.000Z').toLocaleString());
    expect(cells[5]).not.toHaveTextContent(new Date('2026-12-16T08:00:00.000Z').toLocaleString());
  });

  it('shows createdAt for a queued job in the detail Started field', async () => {
    const user = userEvent.setup();
    const queuedJob = makeJob({
      jobId: 'transfer-1-5',
      status: 'queued',
      createdAt: '2026-12-16T12:00:00.000Z',
      startedAt: undefined,
      completedAt: undefined,
    });
    mockGetTransferJobs.mockResolvedValue({ jobs: [queuedJob], total: 1 });
    mockGetTransferJob.mockResolvedValue(queuedJob);

    render(<Transfers />);

    await user.click(await screen.findByRole('button', { name: 'Hugging Face import' }));

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(mockGetTransferJob).toHaveBeenCalledWith('transfer-1-5'));
    const term = await within(dialog).findByText('Started');
    const group = term.closest('.pf-v6-c-description-list__group');
    expect(group).not.toBeNull();
    expect(
      within(group as HTMLElement).getByText(new Date('2026-12-16T12:00:00.000Z').toLocaleString()),
    ).toBeInTheDocument();
    expect(within(group as HTMLElement).queryByText('-')).not.toBeInTheDocument();
  });

  it('renders the job-level error in the detail modal', async () => {
    const user = userEvent.setup();
    mockGetTransferJobs.mockResolvedValue({ jobs: [failedJob], total: 1 });
    mockGetTransferJob.mockResolvedValue(failedJob);

    render(<Transfers />);

    await user.click(await screen.findByRole('button', { name: 'Hugging Face import' }));

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(mockGetTransferJob).toHaveBeenCalledWith('transfer-1-2'));
    expect(await within(dialog).findByText('Transfer error')).toBeInTheDocument();
    expect(within(dialog).getByText('1 of 3 files failed')).toBeInTheDocument();
  });

  it('offers Watch only on queued or running jobs', async () => {
    mockGetTransferJobs.mockResolvedValue({ jobs: [completedJob, activeJob], total: 2 });

    render(<Transfers />);

    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Watch' })).toHaveLength(1);
  });

  it('opens live progress for a running job and keeps the table when it closes', async () => {
    const user = userEvent.setup();
    mockGetTransferJobs.mockResolvedValue({ jobs: [activeJob], total: 1 });

    render(<Transfers />);

    const watchButton = await screen.findByRole('button', { name: 'Watch' });
    await user.click(watchButton);

    await waitFor(() => expect(mockCreateAuthenticatedEventSource).toHaveBeenCalledWith('transfer-1-3', 'transfer'));

    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText('Close'));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('Copy')).toBeInTheDocument();
    expect(mockGetTransferJobs).toHaveBeenCalledTimes(1);
  });

  it('shows a danger alert when the history cannot be loaded', async () => {
    mockGetTransferJobs.mockRejectedValue(new Error('network down'));

    render(<Transfers />);

    expect(await screen.findByText('Failed to load transfer history')).toBeInTheDocument();
  });

  it('shows where a copy came from and where it went, and "-" for an old record without them', async () => {
    const copy = makeJob({
      jobId: 'transfer-2-1',
      type: 'cross-storage',
      metadata: {
        sourceType: 's3',
        source: 'photos',
        sourcePath: '2026/june',
        destinationType: 's3',
        destination: 'backup',
        path: 'old/',
      },
    });
    const old = makeJob({ jobId: 'transfer-2-2', type: 'cross-storage', metadata: { userId: 'admin' } });
    mockGetTransferJobs.mockResolvedValue({ jobs: [copy, old], total: 2 });

    render(<Transfers />);

    expect(await screen.findByText('photos/2026/june')).toBeInTheDocument();
    expect(screen.getByText('backup/old')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Copy' })).toHaveLength(2);
    expect(screen.queryByText(/cross-storage/)).not.toBeInTheDocument();
  });

  it('does not say that there are no transfers when the history could not be loaded, and tries again', async () => {
    const user = userEvent.setup();
    mockGetTransferJobs.mockRejectedValueOnce(new Error('network down'));

    render(<Transfers />);

    await screen.findByText('Failed to load transfer history');
    expect(screen.queryByText('No transfers yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/Showing 0-0/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No transfers yet')).toBeInTheDocument();
  });

  it('does not keep the table in the wrapper that is hidden on narrow screens', async () => {
    mockGetTransferJobs.mockResolvedValue({ jobs: [completedJob], total: 1 });

    render(<Transfers />);

    const row = (await screen.findByText('Completed')).closest('tr')!;
    // app.css hides ".s4-table-view" below 768px, for pages that show cards there instead
    expect(row.closest('.s4-table-view')).toBeNull();
  });
});
