/** Everything in the file list works by keyboard, and focus stays on the page */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

describe('StorageBrowser: rows that come and go', () => {
  const file = (name: string) => ({ name, path: name, type: 'file' as const, size: 1 });
  const folder = (name: string) => ({ name, path: `${name}/`, type: 'directory' as const });
  const page = (files: ReturnType<typeof file>[], folders: ReturnType<typeof folder>[] = [], more = false) => ({
    files: [...folders, ...files],
    nextContinuationToken: more ? 'next' : null,
    isTruncated: more,
  });
  const row = (name: string) => checkbox(`Select file ${name}`).closest('tr') as HTMLTableRowElement;
  const selected = () =>
    screen
      .getAllByRole('checkbox', { name: /^Select (file|folder) / })
      .filter((box) => box.closest('tr') && (box as HTMLInputElement).checked)
      .map((box) => box.getAttribute('aria-label'));
  const loadMore = () => screen.getByRole('button', { name: /^Load more/ });

  beforeEach(() => {
    jest.clearAllMocks();
    service.getLocations.mockResolvedValue({
      locations: [{ id: 'bucket1', name: 'bucket1', type: 's3', available: true }],
      s3Status: { success: true },
      localStatus: { success: true },
    });
  });

  const openFiles = async (more = false) => {
    service.listFiles.mockResolvedValue(page(['f1', 'f2', 'f3', 'f4'].map(file), [], more));
    render(
      <MemoryRouter initialEntries={['/browse/bucket1']}>
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findAllByRole('checkbox', { name: 'Select file f4' });
  };

  /** Folders that come with the next page, while the focus is on a file */
  const insertAbove = async () => {
    let answer!: (value: ReturnType<typeof page>) => void;
    service.listFiles.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await userEvent.click(loadMore());
    await focus(row('f4'));
    await act(async () => answer(page([], [folder('a'), folder('b')])));
  };

  it.each([
    [' ', ['Select file f4']],
    ['{ArrowUp} ', ['Select file f3']],
    ['{Escape} ', ['Select file f4']],
    ['{Escape}{ArrowUp} ', ['Select file f3']],
    ['{Home}{End} ', ['Select file f4']],
  ])('acts with "%s" on the row that has the focus after rows were inserted', async (keys, expected) => {
    await openFiles(true);
    await insertAbove();
    expect(row('f4')).toHaveFocus();
    await userEvent.keyboard(keys);
    expect(selected()).toEqual(expected);
  });

  it('selects the range between two rows as they are sorted', async () => {
    const sized = [1, 3, 2, 4].map((size, index) => ({ ...file(`f${index + 1}`), size }));
    service.listFiles.mockResolvedValue(page(sized));
    // Sorted by size: f1, f3, f2, f4
    render(
      <MemoryRouter initialEntries={['/browse/bucket1']}>
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findAllByRole('checkbox', { name: 'Select file f4' });
    await userEvent.click(screen.getByRole('button', { name: 'Size' }));
    await focus(row('f1'));
    await userEvent.keyboard(' {ArrowDown}{Shift>} {/Shift}');
    expect(selected()).toEqual(['Select file f1', 'Select file f3']);
  });

  it('leaves Ctrl+A to a text field', async () => {
    await openFiles();
    await userEvent.click(screen.getByRole('searchbox', { name: /Search/ }));
    await userEvent.keyboard('{Control>}a{/Control}');
    expect(selected()).toEqual([]);
    await focus(checkbox('Select file f1'));
    await userEvent.keyboard('{Control>}a{/Control}');
    expect(selected()).toHaveLength(4);
  });

  it('keeps the focus on "Load more" while it loads, and puts it on the first new row after the last page', async () => {
    await openFiles(true);
    let answer!: (value: ReturnType<typeof page>) => void;
    service.listFiles.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await focus(loadMore());
    await userEvent.keyboard('{Enter}');
    const button = screen.getByRole('button', { name: /Loading/ });
    expect(button).toHaveFocus();
    expect(button).toBeEnabled();
    await act(async () => answer(page([file('g1')])));
    await waitFor(() => expect(row('g1')).toHaveFocus());
  });

  it('puts the focus into a folder that was opened', async () => {
    await openFiles();
    cleanup();
    service.listFiles.mockReset();
    service.listFiles
      .mockResolvedValueOnce(page([file('f4')], [folder('docs')]))
      .mockResolvedValue(page([{ ...file('inside'), path: 'docs/inside' }]));
    render(
      <MemoryRouter initialEntries={['/browse/bucket1']}>
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findAllByRole('button', { name: 'docs' });
    await focus(screen.getAllByRole('button', { name: 'docs' })[0]);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(row('inside')).toHaveFocus());
  });

  it('does not disable a button of a row while it works, which would drop the focus', async () => {
    await openFiles();
    get.mockReturnValue(new Promise(() => undefined));
    await focus(button('Download file f1'));
    await userEvent.keyboard('{Enter}');
    expect(button('Download file f1')).toBeEnabled();
    expect(button('Download file f1')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(get.mock.calls.filter(([url]) => String(url).includes('/download/'))).toHaveLength(1);
  });

  it('offers the preview of a file whatever the case of its extension', async () => {
    service.listFiles.mockResolvedValue(page([file('P.PNG')]));
    render(
      <MemoryRouter initialEntries={['/browse/bucket1']}>
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findAllByRole('button', { name: 'View file P.PNG' });
    expect(button('View file P.PNG')).toBeEnabled();
  });
});

describe('StorageBrowser: the focused row goes', () => {
  const file = (name: string) => ({ name, path: name, type: 'file' as const, size: 1 });
  const row = (name: string) => checkbox(`Select file ${name}`).closest('tr') as HTMLTableRowElement;
  const show = async () => {
    render(
      <MemoryRouter initialEntries={['/browse/bucket1']}>
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findAllByRole('checkbox', { name: 'Select file c1' });
  };

  beforeEach(() => {
    service.getLocations.mockResolvedValue({
      locations: [{ id: 'bucket1', name: 'bucket1', type: 's3', available: true }],
      s3Status: { success: true },
      localStatus: { success: true },
    });
    service.listFiles.mockResolvedValue({
      files: ['a1', 'b1', 'b2', 'c1'].map(file),
      nextContinuationToken: null,
      isTruncated: false,
    });
  });

  it.each([
    ['a1', 'b', 'b1'],
    ['c1', 'b', 'b2'],
    ['b1', 'c', 'c1'],
  ])('moves the focus from %s, filtered out by "%s", to the row now at its place', async (from, filter, to) => {
    await show();
    await focus(row(from));
    // Without moving the focus, as an answer of the server would
    fireEvent.change(screen.getByRole('searchbox', { name: /Search/ }), { target: { value: filter } });
    await waitFor(() => expect(row(to)).toHaveFocus());
  });

  it('leaves the focus alone when it was not on a row', async () => {
    await show();
    fireEvent.change(screen.getByRole('searchbox', { name: /Search/ }), { target: { value: 'b' } });
    expect(document.body).toHaveFocus();
  });
});
