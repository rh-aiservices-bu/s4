import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TransferProgress } from '@app/components/Transfer/TransferProgress';
import { storageService } from '@app/services/storageService';
import { MockEventSource } from '../../../utils/testHelpers';
import { notifyError, notifyInfo, notifySuccess } from '@app/utils/notifications';

// Mock the storage service
jest.mock('@app/services/storageService', () => ({
  storageService: {
    cancelTransfer: jest.fn(),
    getTransferJob: jest.fn(),
  },
}));

jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
}));

// Mock the emitter
jest.mock('@app/utils/emitter', () => ({
  __esModule: true,
  default: {
    emit: jest.fn(),
  },
}));

// Create a shared mock EventSource for the tests
let mockEventSource: MockEventSource;

// Mock the SSE tickets module
jest.mock('@app/utils/sseTickets', () => ({
  createAuthenticatedEventSource: jest.fn(() => {
    mockEventSource = new MockEventSource('http://test.com/events');
    return Promise.resolve(mockEventSource);
  }),
}));

// Import the mocked function
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';
const mockCreateAuthenticatedEventSource = createAuthenticatedEventSource as jest.MockedFunction<
  typeof createAuthenticatedEventSource
>;

describe('TransferProgress', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (mockEventSource) {
      mockEventSource.close();
    }
  });

  it('should establish SSE connection when opened with jobId and sseUrl', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalledWith('job-123', 'transfer');
    });
  });

  it('should display transfer progress updates', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    // Wait for SSE connection to be established
    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    // Simulate receiving a job progress update (new format with files array)
    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 1, completedFiles: 0, failedFiles: 0, percentage: 50 },
      files: [{ file: 'test-file.txt', status: 'transferring', loaded: 512, total: 1024 }],
    });

    await waitFor(() => {
      expect(screen.getByText('test-file.txt')).toBeInTheDocument();
      expect(screen.getByText('Transferring')).toBeInTheDocument();
    });
  });

  it('should show completed status for finished transfers', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 1, completedFiles: 1, failedFiles: 0, percentage: 100 },
      files: [{ file: 'test-file.txt', status: 'completed', loaded: 1024, total: 1024 }],
    });

    await waitFor(() => {
      expect(screen.getByText('test-file.txt')).toBeInTheDocument();
      expect(screen.getByText('Complete')).toBeInTheDocument();
    });
  });

  it('should show error status for failed transfers', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 1, completedFiles: 0, failedFiles: 1, percentage: 0 },
      files: [{ file: 'test-file.txt', status: 'error', loaded: 0, total: 1024, error: 'Network error' }],
    });

    await waitFor(() => {
      expect(screen.getByText('test-file.txt')).toBeInTheDocument();
      expect(screen.getByText('Error')).toBeInTheDocument();
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });
  });

  it('shows what a cancel left out as cancelled, not as failed', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );
    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    const file = (name: string, error: string) => ({ file: name, status: 'error', loaded: 0, total: 1, error });
    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 3, completedFiles: 0, failedFiles: 1, percentage: 0 },
      files: [file('a', 'Cancelled by user'), file('b', 'Job cancelled'), file('c', 'Network error')],
    });

    await waitFor(() => expect(screen.getByText('c')).toBeInTheDocument());
    expect(screen.getAllByText('Cancelled')).toHaveLength(2);
    expect(screen.getAllByText('Error')).toHaveLength(1);
    expect(screen.queryByText('Cancelled by user')).not.toBeInTheDocument();
    expect(screen.queryByText('Job cancelled')).not.toBeInTheDocument();
    expect(screen.getByText('Network error')).toBeInTheDocument();
    expect(screen.getByText(/1 failed/)).toBeInTheDocument();
  });

  it('should display progress bar for transferring files', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 1, completedFiles: 0, failedFiles: 0, percentage: 50 },
      files: [{ file: 'test-file.txt', status: 'transferring', loaded: 512, total: 1024 }],
    });

    await waitFor(() => {
      // Progress text is in aria-hidden element, so we need to use getAllByText with hidden option
      const progressTexts = screen.getAllByText(/512 Bytes.*1 KB/i, { selector: '*' });
      expect(progressTexts.length).toBeGreaterThan(0);
    });
  });

  it('should handle multiple file transfers', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 2, completedFiles: 1, failedFiles: 0, percentage: 50 },
      files: [
        { file: 'file1.txt', status: 'transferring', loaded: 512, total: 1024 },
        { file: 'file2.txt', status: 'completed', loaded: 2048, total: 2048 },
      ],
    });

    await waitFor(() => {
      expect(screen.getByText('file1.txt')).toBeInTheDocument();
      expect(screen.getByText('file2.txt')).toBeInTheDocument();
    });
  });

  it('should show confirmation dialog and call cancelTransfer when confirmed', async () => {
    (storageService.cancelTransfer as jest.Mock).mockResolvedValue({ cancelled: true });
    const user = userEvent.setup();
    const mockOnClose = jest.fn();

    render(
      <TransferProgress
        isOpen={true}
        jobId="job-123"
        sseUrl="http://test.com/progress/job-123"
        onClose={mockOnClose}
      />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    // First click opens confirmation dialog
    const cancelButton = screen.getByText('Cancel Transfer');
    await user.click(cancelButton);

    // Check confirmation dialog is shown
    await waitFor(() => {
      expect(screen.getByText('Cancel transfer?')).toBeInTheDocument();
      expect(
        screen.getByText('Are you sure you want to cancel this transfer? Files already transferred will remain.'),
      ).toBeInTheDocument();
    });

    // Confirm the cancellation
    const confirmButton = screen.getAllByText('Cancel Transfer')[1]; // The second one is in the dialog
    await user.click(confirmButton);

    await waitFor(() => {
      expect(storageService.cancelTransfer).toHaveBeenCalledWith('job-123');
      expect(mockOnClose).toHaveBeenCalledTimes(1);
    });
  });

  it('should not cancel when Continue Transfer is clicked in confirmation dialog', async () => {
    const user = userEvent.setup();
    const mockOnClose = jest.fn();

    render(
      <TransferProgress
        isOpen={true}
        jobId="job-123"
        sseUrl="http://test.com/progress/job-123"
        onClose={mockOnClose}
      />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    // First click opens confirmation dialog
    const cancelButton = screen.getByText('Cancel Transfer');
    await user.click(cancelButton);

    // Click Continue Transfer to dismiss dialog
    await waitFor(() => {
      expect(screen.getByText('Continue Transfer')).toBeInTheDocument();
    });

    const continueButton = screen.getByText('Continue Transfer');
    await user.click(continueButton);

    expect(storageService.cancelTransfer).not.toHaveBeenCalled();
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it('should show "No active transfers" when no transfers exist', () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    expect(screen.getByText('No active transfers')).toBeInTheDocument();
  });

  it('should close SSE connection when component unmounts', async () => {
    const { unmount } = render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    const closeSpy = jest.spyOn(mockEventSource, 'close');

    unmount();

    expect(closeSpy).toHaveBeenCalled();
  });

  it('should not establish connection when jobId is null', () => {
    render(<TransferProgress isOpen={true} jobId={null} sseUrl={null} onClose={jest.fn()} />);

    expect(mockCreateAuthenticatedEventSource).not.toHaveBeenCalled();
  });

  it('should handle SSE error events', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    // Simulate SSE error
    mockEventSource.simulateError();

    // EventSource should be closed on error
    await waitFor(() => {
      expect(mockEventSource.readyState).toBe(mockEventSource.CLOSED);
    });
  });

  it('should update existing file transfer on new message', async () => {
    render(
      <TransferProgress isOpen={true} jobId="job-123" sseUrl="http://test.com/progress/job-123" onClose={jest.fn()} />,
    );

    await waitFor(() => {
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled();
    });

    // First update
    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 1, completedFiles: 0, failedFiles: 0, percentage: 50 },
      files: [{ file: 'test-file.txt', status: 'transferring', loaded: 512, total: 1024 }],
    });

    await waitFor(() => {
      // Progress text is in aria-hidden element
      const progressTexts = screen.getAllByText(/512 Bytes/i, { selector: '*' });
      expect(progressTexts.length).toBeGreaterThan(0);
    });

    // Second update for same file
    mockEventSource.simulateMessage({
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 1, completedFiles: 0, failedFiles: 0, percentage: 100 },
      files: [{ file: 'test-file.txt', status: 'transferring', loaded: 1024, total: 1024 }],
    });

    await waitFor(() => {
      // Progress text is in aria-hidden element
      const progressTexts = screen.getAllByText(/1 KB.*\/.*1 KB/i, { selector: '*' });
      expect(progressTexts.length).toBeGreaterThan(0);
    });
  });

  it('says how many links were not copied and why, and stays open', async () => {
    jest.useFakeTimers();
    const onClose = jest.fn();
    render(
      <TransferProgress
        isOpen={true}
        jobId="job-123"
        sseUrl="x"
        onClose={onClose}
        skippedLinks={{ broken: 2, outside: 1 }}
      />,
    );
    await waitFor(() => expect(mockCreateAuthenticatedEventSource).toHaveBeenCalled());

    act(() => {
      mockEventSource.simulateMessage({
        jobId: 'job-123',
        status: 'completed',
        progress: { totalFiles: 1, completedFiles: 1, failedFiles: 0, percentage: 100 },
        files: [{ file: 'a.txt', status: 'completed', loaded: 1, total: 1 }],
      });
      jest.advanceTimersByTime(5000);
    });

    expect(
      screen.getByText(/3 link\(s\) not copied: 2 broken, 1 leading outside the storage location/),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  describe('the progress stream', () => {
    const state = (status: string) => ({
      jobId: 'job-123',
      status,
      progress: { totalFiles: 1, completedFiles: 1, failedFiles: 0, percentage: 100 },
      files: [],
    });
    const connected = () => waitFor(() => expect(mockEventSource?.onmessage).toBeTruthy());

    it('is not opened again for a new onClose function', async () => {
      const view = render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={() => undefined} />);
      await connected();
      view.rerender(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={() => undefined} />);
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalledTimes(1);
    });

    it('is closed when it arrives after the dialog has gone', async () => {
      let arrive: (source: EventSource) => void = () => undefined;
      mockCreateAuthenticatedEventSource.mockImplementationOnce(() => new Promise((resolve) => (arrive = resolve)));
      const view = render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={jest.fn()} />);
      view.unmount();
      const late = { close: jest.fn() };
      await act(async () => arrive(late as unknown as EventSource));
      expect(late.close).toHaveBeenCalled();
    });

    it('does not close a later dialog after the dialog has gone', async () => {
      const onClose = jest.fn();
      const view = render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={onClose} />);
      await connected();
      jest.useFakeTimers();
      act(() => mockEventSource.simulateMessage(state('completed')));
      view.unmount();
      jest.advanceTimersByTime(5000);
      jest.useRealTimers();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('counts the files of the job in the heading', async () => {
      render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={jest.fn()} />);
      await connected();
      const files = ['a', 'b'].map((file) => ({ file, status: 'queued', loaded: 0, total: 1 }));
      act(() => mockEventSource.simulateMessage({ ...state('active'), files }));
      expect(screen.getByText('File Transfer Progress: 2 total files')).toBeInTheDocument();
    });

    it('is closed for a job that the server does not have', async () => {
      render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={jest.fn()} />);
      await connected();
      act(() => mockEventSource.simulateMessage({ error: 'Job not found' }));
      expect(mockEventSource.readyState).toBe(mockEventSource.CLOSED);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });

  it('does not say that skipped files were transferred', async () => {
    render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={jest.fn()} />);
    await waitFor(() => expect(mockEventSource?.onmessage).toBeTruthy());
    const skipped = (file: string) => ({ file, status: 'completed', loaded: 0, total: 0, skipped: true });

    act(() =>
      mockEventSource.simulateMessage({
        jobId: 'job-123',
        status: 'completed',
        progress: { totalFiles: 2, completedFiles: 2, failedFiles: 0, percentage: 100 },
        files: [skipped('a'), skipped('b')],
      }),
    );

    expect(notifySuccess).toHaveBeenCalledWith('Transfer completed', 'Nothing was copied: 2 file(s) already existed');
    expect(screen.getAllByText('Skipped')).toHaveLength(2);
  });

  describe('a stream that breaks, as with a restart of the server', () => {
    const ask = storageService.getTransferJob as jest.Mock;
    const cancel = storageService.cancelTransfer as jest.Mock;
    const running = {
      jobId: 'job-123',
      status: 'active',
      progress: { totalFiles: 1, completedFiles: 0, failedFiles: 0, percentage: 10 },
      files: [{ file: 'big.bin', loaded: 1, total: 10, status: 'transferring' }],
    };
    const ended = (status: string, error?: string) => ({
      jobId: 'job-123',
      status,
      error,
      progress: { totalFiles: 1, completedFiles: 0, failedFiles: 0 },
      files: [],
    });
    const pass = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const open = async () => {
      render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={jest.fn()} />);
      await pass(1);
      act(() => mockEventSource.simulateMessage(running));
    };

    it('asks again with growing pauses until it hears what became of the job', async () => {
      ask
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockResolvedValue(ended('failed', 'Interrupted by a restart before completion'));
      await open();

      act(() => mockEventSource.simulateError());
      expect(screen.getByText('Connection to the transfer lost')).toBeInTheDocument();
      await pass(1000);
      expect(ask).toHaveBeenCalledTimes(1);
      await pass(1999);
      expect(ask).toHaveBeenCalledTimes(1);
      await pass(1);
      expect(ask).toHaveBeenCalledTimes(2);
      await pass(4000);

      expect(screen.getByText('Interrupted by a restart before completion')).toBeInTheDocument();
      expect(screen.queryByText('Transferring')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel Transfer' })).not.toBeInTheDocument();
      expect(screen.queryByText('Connection to the transfer lost')).not.toBeInTheDocument();
    });

    it('opens the stream again for a job that is still running', async () => {
      ask.mockResolvedValue({ ...ended('active') });
      await open();
      act(() => mockEventSource.simulateError());
      await pass(1001);
      expect(mockCreateAuthenticatedEventSource).toHaveBeenCalledTimes(2);
      act(() => mockEventSource.simulateMessage(running));
      expect(screen.queryByText('Connection to the transfer lost')).not.toBeInTheDocument();
    });

    it('says that the state is unknown for a job that the server no longer has', async () => {
      ask.mockRejectedValue(Object.assign(new Error('404'), { response: { status: 404 } }));
      await open();
      act(() => mockEventSource.simulateMessage({ error: 'Job not found' }));
      await pass(1000);
      expect(screen.getByText('Transfer state unknown')).toBeInTheDocument();
      expect(screen.queryByText('Transferring')).not.toBeInTheDocument();
    });

    it('does not say "cancelled" for a job that had already failed', async () => {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      cancel.mockResolvedValue({ cancelled: false });
      ask.mockResolvedValue(ended('failed', 'Interrupted by a restart before completion'));
      await open();

      await user.click(screen.getByRole('button', { name: 'Cancel Transfer' }));
      const confirm = screen.getAllByRole('button', { name: 'Cancel Transfer' });
      await user.click(confirm[confirm.length - 1]);
      await pass(1);

      expect(screen.getByText('Interrupted by a restart before completion')).toBeInTheDocument();
      expect(screen.queryByText('Transfer cancelled')).not.toBeInTheDocument();
      expect(notifyInfo).not.toHaveBeenCalledWith('Transfer cancelled', expect.anything());
    });
  });

  describe('the end of a job, read from its record', () => {
    const file = (name: string, loaded: number) => ({ file: name, status: 'transferring', loaded, total: 100 });
    const record = (status: string, progress: object, files: object[] = []) =>
      (storageService.getTransferJob as jest.Mock).mockResolvedValue({
        status,
        files,
        progress: { totalFiles: 2, completedFiles: 2, failedFiles: 0, ...progress },
      });

    const lose = async () => {
      render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={jest.fn()} />);
      await waitFor(() => expect(mockEventSource?.onmessage).toBeTruthy());
      act(() => {
        mockEventSource!.onmessage!({
          data: JSON.stringify({
            jobId: 'job-123',
            status: 'active',
            progress: { totalFiles: 2, completedFiles: 0, failedFiles: 0, percentage: 5 },
            files: [file('a', 5), file('b', 5)],
          }),
        } as MessageEvent);
        mockEventSource!.onerror!(new Event('error'));
      });
    };

    it('counts all bytes of a completed job, and the skipped files', async () => {
      record('completed', { skippedFiles: 1 });
      await lose();
      await waitFor(() => expect(screen.getAllByText('100%')).not.toHaveLength(0), { timeout: 3000 });
      expect(screen.queryByText('5%')).not.toBeInTheDocument();
      expect(notifySuccess).toHaveBeenCalledWith(
        'Transfer completed',
        'Successfully transferred 1 file(s). 1 already existed and were skipped',
      );
    });

    it('does not say that 0 files failed of a job that was cut off', async () => {
      record('failed', { completedFiles: 0 });
      await lose();
      await waitFor(() => expect(notifyError).toHaveBeenCalled(), { timeout: 3000 });
      expect(notifyError).toHaveBeenCalledWith('Transfer failed', 'The transfer stopped before it finished.');
    });

    it('keeps the dialog open when the cancel does not reach the server', async () => {
      const onClose = jest.fn();
      (storageService.cancelTransfer as jest.Mock).mockRejectedValue(new Error('Network Error'));
      render(<TransferProgress isOpen jobId="job-123" sseUrl={null} onClose={onClose} />);
      await userEvent.click(screen.getByText('Cancel Transfer'));
      await userEvent.click(screen.getAllByText('Cancel Transfer')[1]);
      await waitFor(() => expect(notifyError).toHaveBeenCalled());
      expect(onClose).not.toHaveBeenCalled();
    });
  });
});
