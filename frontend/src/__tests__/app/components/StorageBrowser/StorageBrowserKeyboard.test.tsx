/** Everything in the file list works by keyboard, and focus stays on the page */
import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';
import apiClient from '@app/utils/apiClient';

jest.mock('@app/services/storageService', () => ({
  storageService: { getLocations: jest.fn(), listFiles: jest.fn(), deleteFile: jest.fn() },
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
const get = apiClient.get as jest.Mock;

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

/** The table and the mobile cards both render in jsdom: the table's comes first */
const button = (name: string) => screen.getAllByRole('button', { name })[0];
const checkbox = (name: string) => screen.getAllByRole('checkbox', { name })[0];
const focus = (element: HTMLElement) => act(async () => element.focus());

describe('StorageBrowser by keyboard', () => {
  beforeEach(() => {
    service.getLocations.mockResolvedValue({
      locations: [{ id: 'bucket1', name: 'bucket1', type: 's3', available: true }],
      s3Status: { success: true },
      localStatus: { success: true },
    });
    service.listFiles.mockResolvedValue({
      files: [
        { name: 'docs', path: 'docs/', type: 'directory' },
        { name: 'report', path: 'report', type: 'file', size: 1 },
        { name: 'summary', path: 'summary', type: 'file', size: 1 },
      ],
      nextContinuationToken: null,
      isTruncated: false,
    });
    service.deleteFile.mockResolvedValue(undefined);
  });

  it('leaves the focus on a button of a row', async () => {
    await open();
    await focus(button('Download file report'));
    expect(button('Download file report')).toHaveFocus();
  });

  it.each(['{Enter}', ' '])('presses a button of a row with "%s" without selecting the row', async (key) => {
    await open();
    await focus(button('Download file report'));
    await userEvent.keyboard(key);

    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('/objects/download/bucket1/cmVwb3J0', { responseType: 'blob' }),
    );
    expect(checkbox('Select file report')).not.toBeChecked();
  });

  it('opens the delete dialog with Enter', async () => {
    await open();
    await focus(button('Delete file report'));
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('opens a folder with Enter on its name', async () => {
    await open();
    await focus(screen.getAllByRole('button', { name: 'docs' })[0]);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(service.listFiles).toHaveBeenLastCalledWith('bucket1', 'docs/', expect.anything()));
  });

  it('checks the checkbox of a row with Space', async () => {
    await open();
    await focus(checkbox('Select file report'));
    await userEvent.keyboard(' ');
    expect(checkbox('Select file report')).toBeChecked();
  });

  it('still selects a focused row with Space, and moves with the arrow keys', async () => {
    await open();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await userEvent.keyboard(' ');
    expect(checkbox('Select file report')).toBeChecked();
    await userEvent.keyboard('{ArrowDown}{Shift>} {/Shift}');
    expect(checkbox('Select file summary')).toBeChecked();
    expect(checkbox('Select folder docs')).not.toBeChecked();
  });

  it('keeps the focus on the list after a deletion of the selected items', async () => {
    await open();
    await userEvent.click(checkbox('Select file report'));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox'));
    service.listFiles.mockResolvedValue({
      files: [{ name: 'summary', path: 'summary', type: 'file', size: 1 }],
      nextContinuationToken: null,
      isTruncated: false,
    });
    await userEvent.click(within(dialog).getByRole('button', { name: /^delete/i }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement).toBeVisible();
  });
});
