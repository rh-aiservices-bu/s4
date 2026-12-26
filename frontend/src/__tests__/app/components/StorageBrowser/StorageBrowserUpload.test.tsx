/**
 * Uploading: no progress stream is opened, a file's state comes from its own request, and
 * cancelling drops that request.
 */
import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, NavigateFunction, Route, Routes, useNavigate } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';
import apiClient from '@app/utils/apiClient';
import { notifyInfo, notifyWarning } from '@app/utils/notifications';
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';

jest.mock('@app/services/storageService', () => ({
  storageService: {
    getLocations: jest.fn(),
    listFiles: jest.fn(),
    uploadFile: jest.fn(),
  },
}));

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: {} })) },
}));

jest.mock('@app/utils/sseTickets', () => ({
  createAuthenticatedEventSource: jest.fn(() => new Promise(() => undefined)),
}));

jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));

const service = storageService as jest.Mocked<typeof storageService>;

/** Moves as the browser's Back button would, with a dialog open */
let navigate: NavigateFunction;
const Navigator = () => {
  navigate = useNavigate();
  return null;
};

const open = async (type: 's3' | 'local', button: string) => {
  service.getLocations.mockResolvedValue({
    locations: [
      { id: 'store', name: 'store', type, available: true },
      { id: 'other', name: 'other', type: type === 's3' ? 'local' : 's3', available: true },
    ],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  service.listFiles.mockResolvedValue({ files: [] });
  render(
    <MemoryRouter initialEntries={['/browse/store']}>
      <Navigator />
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        <Route path="/buckets" element={<p>Buckets page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await userEvent.click((await screen.findAllByRole('button', { name: button }))[0]);
  return screen.findByRole('dialog');
};

const file = (name: string) => new File(['content'], name);
const fileInput = (dialog: HTMLElement) => dialog.querySelector('input[type="file"]') as HTMLInputElement;

describe.each(['s3', 'local'] as const)('uploading to %s storage', (type) => {
  beforeEach(() => jest.clearAllMocks());

  it('says once for a group of files that the server cannot be reached', async () => {
    service.uploadFile.mockRejectedValue(Object.assign(new Error('Network Error'), { isAxiosError: true }));
    const dialog = await open(type, 'Upload Multiple Files');

    await userEvent.upload(fileInput(dialog), [file('a.txt'), file('b.txt'), file('c.txt')]);

    expect(await within(dialog).findByText('c.txt - failed')).toBeInTheDocument();
    const unreachable = 'The server could not be reached. Check the connection and try again.';
    const said = (notifyWarning as jest.Mock).mock.calls.filter(([, message]) => message === unreachable);
    expect(said).toHaveLength(1);
    expect(notifyWarning).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Network Error'));
  });

  it('reports each file from the answer to its own request', async () => {
    service.uploadFile.mockImplementation(async (_location, path, _file, options) => {
      // The whole body has been sent, whatever becomes of it
      options?.onProgress?.(100);
      if (path === 'refused.txt') throw { response: { data: { message: 'refused' } } };
      if (path === 'pending.txt') await new Promise(() => undefined);
    });
    const dialog = await open(type, 'Upload Multiple Files');

    await userEvent.upload(fileInput(dialog), [file('stored.txt'), file('refused.txt'), file('pending.txt')]);

    expect(await within(dialog).findByText('stored.txt - completed')).toBeInTheDocument();
    expect(await within(dialog).findByText('refused.txt - failed')).toBeInTheDocument();
    // Sent but not yet answered
    expect(within(dialog).getByText('pending.txt - uploading')).toBeInTheDocument();
    expect(createAuthenticatedEventSource).not.toHaveBeenCalled();
  });

  it('drops the request of a cancelled upload, without a warning', async () => {
    let signal: AbortSignal | undefined;
    service.uploadFile.mockImplementation(
      (_location, _path, _file, options) =>
        new Promise((_resolve, reject) => {
          signal = options?.signal;
          signal?.addEventListener('abort', () => reject(new Error('canceled')));
        }),
    );
    const dialog = await open(type, 'Upload Single File');
    await userEvent.upload(fileInput(dialog), file('big.bin'));
    const confirm = within(dialog).getByRole('button', { name: 'Upload' });
    await userEvent.click(confirm);
    await waitFor(() => expect(signal).toBeDefined());
    // A second request would be out of reach of the Cancel button
    expect(confirm).toBeDisabled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(signal?.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(notifyWarning).not.toHaveBeenCalled();
    expect(apiClient.get).not.toHaveBeenCalledWith('/objects/abort-upload', expect.anything());
    expect(createAuthenticatedEventSource).not.toHaveBeenCalled();
  });

  it.each([
    ['part of the file', 40, false],
    ['the whole file', 100, true],
  ])('reloads the list when cancelled after %s was sent', async (_label, percent, mayBeStored) => {
    service.uploadFile.mockImplementation(async (_location, _path, _file, options) => {
      options?.onProgress?.(percent);
      await new Promise(() => undefined);
    });
    const dialog = await open(type, 'Upload Single File');
    await userEvent.upload(fileInput(dialog), file('big.bin'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(service.uploadFile).toHaveBeenCalled());
    const listed = service.listFiles.mock.calls.length;

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(service.listFiles.mock.calls.length).toBeGreaterThan(listed));
    expect(jest.mocked(notifyInfo).mock.calls.length > 0).toBe(mayBeStored);
  });
});

/** An upload that stays unanswered until its request is dropped */
const unanswered = (sent: Map<string, AbortSignal>) =>
  service.uploadFile.mockImplementation(
    (_location, path, _file, options) =>
      new Promise((_resolve, reject) => {
        sent.set(path, options?.signal as AbortSignal);
        options?.signal?.addEventListener('abort', () => reject(new Error('canceled')));
        if (path === 'done.txt') _resolve();
      }),
  );

const limited = { response: { status: 429, data: { retryAfter: 1 } } };

describe('the multiple file dialog', () => {
  beforeEach(() => jest.clearAllMocks());

  const names = ['done.txt', 'first.txt', 'second.txt', 'queued.txt', 'last.txt'];
  const drop = async () => {
    const dialog = await open('s3', 'Upload Multiple Files');
    await userEvent.upload(fileInput(dialog), names.map(file));
    return dialog;
  };
  /** The × of one file */
  const remove = (dialog: HTMLElement, name: string) =>
    userEvent.click(
      within(
        within(dialog)
          .getByText(new RegExp(`^${name} - `))
          .closest('li') as HTMLElement,
      ).getByRole('button', {
        name: 'Remove from list',
      }),
    );

  it('stops the upload of a removed file, running or queued, and keeps the others', async () => {
    const sent = new Map<string, AbortSignal>();
    unanswered(sent);
    const dialog = await drop();
    await waitFor(() => expect([...sent.keys()]).toEqual(['done.txt', 'first.txt', 'second.txt']));

    await remove(dialog, 'queued.txt');
    await remove(dialog, 'first.txt');

    expect(sent.get('first.txt')?.aborted).toBe(true);
    expect(sent.get('second.txt')?.aborted).toBe(false);
    await waitFor(() => expect(sent.has('last.txt')).toBe(true));
    expect(sent.has('queued.txt')).toBe(false);
    expect(within(dialog).getByText('done.txt - completed')).toBeInTheDocument();
    expect(within(dialog).queryByText(/first\.txt|queued\.txt/)).not.toBeInTheDocument();

    await remove(dialog, 'done.txt');
    expect(within(dialog).queryByText(/done\.txt/)).not.toBeInTheDocument();
    expect(notifyWarning).not.toHaveBeenCalled();
  });

  it('stops every upload when closed', async () => {
    const sent = new Map<string, AbortSignal>();
    unanswered(sent);
    const dialog = await drop();
    await waitFor(() => expect(sent.size).toBe(3));

    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).pop() as HTMLElement);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(sent.get('first.txt')?.aborted).toBe(true);
    expect(sent.get('second.txt')?.aborted).toBe(true);
    expect([...sent.keys()]).toEqual(['done.txt', 'first.txt', 'second.txt']);
    expect(notifyWarning).not.toHaveBeenCalled();
  });

  it.each([
    ['the page', '/buckets'],
    ['the folder', `/browse/store/${btoa('dir/')}`],
  ])('stops a waiting queue on leaving %s', async (_label, address) => {
    service.uploadFile.mockRejectedValue(limited);
    const dialog = await drop();
    await within(dialog).findByText('done.txt - Waiting');

    act(() => void navigate(address));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(service.uploadFile).toHaveBeenCalledTimes(2);
    expect(notifyWarning).toHaveBeenCalledTimes(1);
  });

  it.each(['the ×', 'Close'])('reloads the list when %s comes after a whole file was sent', async (control) => {
    service.uploadFile.mockImplementation(async (_location, _path, _file, options) => {
      options?.onProgress?.(100);
      await new Promise(() => undefined);
    });
    const dialog = await open('s3', 'Upload Multiple Files');
    await userEvent.upload(fileInput(dialog), file('sent.txt'));
    await within(dialog).findByText('sent.txt - uploading');
    const listed = service.listFiles.mock.calls.length;

    if (control === 'Close') {
      await userEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).pop() as HTMLElement);
    } else {
      await remove(dialog, 'sent.txt');
    }

    await waitFor(() => expect(service.listFiles.mock.calls.length).toBeGreaterThan(listed));
    expect(notifyInfo).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nothing has been reported', undefined, true],
    ['part of it has been sent', 40, false],
  ])('reloads the list on the × of a started file of which %s', async (_label, percent, mayBeStored) => {
    service.uploadFile.mockImplementation(async (_location, _path, _file, options) => {
      if (percent) options?.onProgress?.(percent);
      await new Promise(() => undefined);
    });
    const dialog = await open('s3', 'Upload Multiple Files');
    await userEvent.upload(fileInput(dialog), file('sent.txt'));
    await waitFor(() => expect(service.uploadFile).toHaveBeenCalled());
    const listed = service.listFiles.mock.calls.length;

    await remove(dialog, 'sent.txt');

    await waitFor(() => expect(service.listFiles.mock.calls.length).toBeGreaterThan(listed));
    expect(jest.mocked(notifyInfo).mock.calls.length).toBe(mayBeStored ? 1 : 0);
  });

  it('says nothing about a file that was refused for now and is removed while it waits', async () => {
    service.uploadFile.mockRejectedValue(limited);
    const dialog = await drop();
    await within(dialog).findByText('done.txt - Waiting');

    await remove(dialog, 'done.txt');

    expect(notifyInfo).not.toHaveBeenCalled();
  });

  it('pauses the queue when the server refuses for now, then finishes it', async () => {
    let refusing = true;
    service.uploadFile.mockImplementation(async () => {
      if (refusing) throw limited;
    });
    const dialog = await drop();

    expect(await within(dialog).findByText('done.txt - Waiting')).toBeInTheDocument();
    expect(within(dialog).getByText('queued.txt - queued')).toBeInTheDocument();
    // Only the two that were in flight have been sent
    expect(service.uploadFile).toHaveBeenCalledTimes(2);
    refusing = false;

    for (const name of names) {
      expect(await within(dialog).findByText(`${name} - completed`, {}, { timeout: 3000 })).toBeInTheDocument();
    }
    expect(service.uploadFile).toHaveBeenCalledTimes(names.length + 2);
    expect(notifyWarning).not.toHaveBeenCalled();
  });

  it('sends a file again when it is added again', async () => {
    service.uploadFile.mockRejectedValueOnce({ response: { data: { message: 'refused' } } });
    service.uploadFile.mockResolvedValue(undefined);
    const dialog = await open('s3', 'Upload Multiple Files');
    await userEvent.upload(fileInput(dialog), file('again.txt'));
    await within(dialog).findByText('again.txt - failed');

    await userEvent.upload(fileInput(dialog), file('again.txt'));

    expect(await within(dialog).findByText('again.txt - completed')).toBeInTheDocument();
    expect(service.uploadFile).toHaveBeenCalledTimes(2);
  });
});

describe('the single file dialog', () => {
  beforeEach(() => jest.clearAllMocks());

  const startRefused = async () => {
    const dialog = await open('local', 'Upload Single File');
    await userEvent.upload(fileInput(dialog), file('one.txt'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
    expect(await within(dialog).findByText('Waiting')).toBeInTheDocument();
    return dialog;
  };

  it('waits and sends again', async () => {
    service.uploadFile.mockRejectedValueOnce(limited).mockResolvedValue(undefined);
    await startRefused();

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument(), { timeout: 3000 });
    expect(service.uploadFile).toHaveBeenCalledTimes(2);
    expect(notifyWarning).not.toHaveBeenCalled();
  });

  it('does not hold back uploads to the other kind of storage', async () => {
    service.uploadFile.mockRejectedValueOnce({ response: { status: 429, data: { retryAfter: 60 } } });
    service.uploadFile.mockResolvedValue(undefined);
    const dialog = await startRefused();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    act(() => void navigate('/browse/other'));
    await userEvent.click((await screen.findAllByRole('button', { name: 'Upload Single File' }))[0]);
    const next = await screen.findByRole('dialog');
    await userEvent.upload(fileInput(next), file('two.txt'));
    await userEvent.click(within(next).getByRole('button', { name: 'Upload' }));

    await waitFor(() => expect(service.uploadFile).toHaveBeenCalledTimes(2));
  });

  it('can be cancelled while waiting', async () => {
    service.uploadFile.mockRejectedValue(limited);
    const dialog = await startRefused();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(service.uploadFile).toHaveBeenCalledTimes(1);
    expect(notifyWarning).not.toHaveBeenCalled();
  });
});
