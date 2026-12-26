/**
 * The names the delete buttons send: a folder's ends with "/", a file's never does. The
 * server deletes everything under the former and one object for the latter.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';
import { notifySuccess, notifyWarning } from '@app/utils/notifications';

jest.mock('@app/services/storageService', () => ({
  storageService: {
    getLocations: jest.fn(),
    listFiles: jest.fn(),
    deleteFile: jest.fn(),
  },
}));

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: {} })) },
}));

jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));

const service = storageService as jest.Mocked<typeof storageService>;

const open = async () => {
  render(
    <MemoryRouter initialEntries={['/browse/bucket1']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByRole('button', { name: 'Delete file report' });
};

/** The table and the mobile cards both render in jsdom: use the table's button */
const press = (name: string) => userEvent.click(screen.getAllByRole('button', { name })[0]);

/** Types the name into the confirmation dialog and confirms */
const confirmDeletion = async (name: string, button: string) => {
  const dialog = await screen.findByRole('dialog');
  await userEvent.type(within(dialog).getByRole('textbox'), name);
  await userEvent.click(within(dialog).getByRole('button', { name: button }));
};

const deleteSelected = async () => {
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }));
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('checkbox'));
  await userEvent.click(within(dialog).getByRole('button', { name: /^delete/i }));
};

const incomplete = {
  response: { data: { error: 'DeleteIncomplete', message: 'Deleted 1 object(s), but 1 could not be deleted' } },
};

describe('StorageBrowser deletion', () => {
  beforeEach(() => {
    service.getLocations.mockResolvedValue({
      locations: [{ id: 'bucket1', name: 'bucket1', type: 's3', available: true }],
      s3Status: { success: true },
      localStatus: { success: true },
    });
    service.listFiles.mockResolvedValue({
      files: [
        { name: 'report-2025', path: 'report-2025/', type: 'directory' },
        { name: 'report', path: 'report', type: 'file', size: 1 },
        { name: 'report.pdf', path: 'report.pdf', type: 'file', size: 1 },
      ],
      nextContinuationToken: null,
      isTruncated: false,
    });
    service.deleteFile.mockResolvedValue(undefined);
  });

  it('sends a file name without a final slash', async () => {
    await open();
    await press('Delete file report');
    await confirmDeletion('report', 'Delete file');

    expect(service.deleteFile.mock.calls).toEqual([['bucket1', 'report']]);
  });

  it('sends a folder name with its final slash', async () => {
    await open();
    await press('Delete folder report-2025');
    await confirmDeletion('report-2025', 'Delete folder');

    expect(service.deleteFile.mock.calls).toEqual([['bucket1', 'report-2025/']]);
  });

  it('says that only the link is deleted for a link to a folder', async () => {
    service.listFiles.mockResolvedValue({
      files: [
        { name: 'snapshot', path: 'snapshot', type: 'directory', isLink: true },
        { name: 'report', path: 'report', type: 'file', size: 1 },
      ],
      nextContinuationToken: null,
      isTruncated: false,
    });
    await open();
    await press('Delete folder snapshot');

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Delete link?')).toBeInTheDocument();
    expect(within(dialog).getByText(/Only the link is deleted/)).toBeInTheDocument();
    await confirmDeletion('snapshot', 'Delete link');

    expect(service.deleteFile.mock.calls).toEqual([['bucket1', 'snapshot']]);
  });

  it('uses the words for a link on a link to a file, and counts links to folders apart', async () => {
    service.listFiles.mockResolvedValue({
      files: [
        { name: 'snapshot', path: 'snapshot', type: 'directory', isLink: true },
        { name: 'config.json', path: 'config.json', type: 'symlink' },
        { name: 'report', path: 'report', type: 'file', size: 1 },
      ],
      nextContinuationToken: null,
      isTruncated: false,
    });
    render(
      <MemoryRouter initialEntries={['/browse/bucket1']}>
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findAllByRole('button', { name: 'Delete folder snapshot' });

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }));
    expect(screen.getByText('2 files, 0 folders, 1 link to a folder selected')).toBeInTheDocument();
    expect(screen.getAllByText('Link').length).toBeGreaterThan(0);

    await press('Delete file config.json');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Delete link?')).toBeInTheDocument();
    expect(within(dialog).getByText(/What it points to stays/)).toBeInTheDocument();
    await confirmDeletion('config.json', 'Delete link');

    expect(service.deleteFile.mock.calls).toEqual([['bucket1', 'config.json']]);
  });

  it('keeps the words of an open dialog when the list is read again without the link', async () => {
    service.listFiles.mockResolvedValue({
      files: [{ name: 'config.json', path: 'config.json', type: 'symlink' }],
      nextContinuationToken: null,
      isTruncated: false,
    });
    render(
      <MemoryRouter initialEntries={['/browse/bucket1']}>
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findAllByRole('button', { name: 'Delete file config.json' });
    await press('Delete file config.json');

    // A page of files chosen behind the dialog reads the list again, which no longer has the link
    service.listFiles.mockResolvedValue({ files: [], nextContinuationToken: null, isTruncated: false });
    fireEvent.change(screen.getByRole('combobox', { name: 'Files per page', hidden: true }), {
      target: { value: '50' },
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Delete file config.json', hidden: true })).not.toBeInTheDocument(),
    );

    expect(within(screen.getByRole('dialog')).getByText('Delete link?')).toBeInTheDocument();
  });

  it('counts an item that was gone already as deleted', async () => {
    service.deleteFile.mockImplementation(async (_location, name) => {
      if (name === 'report') throw { response: { status: 404, data: { error: 'Not Found', gone: true } } };
    });
    await open();

    await deleteSelected();

    await waitFor(() => expect(notifySuccess).toHaveBeenCalled());
    expect(notifyWarning).not.toHaveBeenCalled();
  });

  it('sends each selected name as it is listed', async () => {
    await open();
    await deleteSelected();

    await waitFor(() => expect(service.deleteFile).toHaveBeenCalledTimes(3));
    expect(service.deleteFile.mock.calls.map(([, path]) => path).sort()).toEqual([
      'report',
      'report-2025/',
      'report.pdf',
    ]);
  });

  it('shows what was not deleted and reloads the list', async () => {
    service.deleteFile.mockRejectedValue(incomplete);
    await open();
    service.listFiles.mockClear();

    await press('Delete folder report-2025');
    await confirmDeletion('report-2025', 'Delete folder');

    expect(notifyWarning).toHaveBeenCalledWith('DeleteIncomplete', incomplete.response.data.message);
    expect(service.listFiles).toHaveBeenCalled();
  });

  it.each([
    ['file', 'report', 'Delete file'],
    ['folder', 'report-2025', 'Delete folder'],
  ])('reloads the first page after deleting a %s', async (kind, name, confirm) => {
    service.listFiles.mockResolvedValue({
      ...(await service.listFiles('bucket1')),
      nextContinuationToken: 'page2',
      isTruncated: true,
    });
    await open();
    service.listFiles.mockClear();

    await press(`Delete ${kind} ${name}`);
    await confirmDeletion(name, confirm);

    await waitFor(() => expect(service.listFiles).toHaveBeenCalled());
    expect(service.listFiles.mock.calls[0][2]?.continuationToken).toBeUndefined();
  });

  it('shows a partial failure that follows another failure', async () => {
    service.deleteFile.mockRejectedValueOnce(new Error('network')).mockRejectedValue(incomplete);
    await open();
    await deleteSelected();

    await waitFor(() =>
      expect(notifyWarning).toHaveBeenCalledWith(expect.any(String), incomplete.response.data.message),
    );
  });

  it('shows what was not deleted from a selection', async () => {
    service.deleteFile.mockRejectedValue(incomplete);
    await open();
    await deleteSelected();

    await waitFor(() =>
      expect(notifyWarning).toHaveBeenCalledWith(expect.any(String), incomplete.response.data.message),
    );
  });
});
