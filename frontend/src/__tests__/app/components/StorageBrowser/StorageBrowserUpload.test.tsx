/**
 * Uploading: no progress stream is opened, a file's state comes from its own request, and
 * cancelling drops that request.
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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

const open = async (type: 's3' | 'local', button: string) => {
  service.getLocations.mockResolvedValue({
    locations: [{ id: 'store', name: 'store', type, available: true }],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  service.listFiles.mockResolvedValue({ files: [], totalCount: 0 } as any);
  render(
    <MemoryRouter initialEntries={['/browse/store']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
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
