/** Local storage pages by offset: whatever order "Load more" and deletions end in, nothing may be left out */
import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';

jest.mock('@app/services/storageService', () => ({
  storageService: { getLocations: jest.fn(), listFiles: jest.fn(), deleteFile: jest.fn(), clearLocations: jest.fn() },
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

// Every click renders the whole browser, which takes seconds on a busy machine
jest.setTimeout(60000);

const service = storageService as jest.Mocked<typeof storageService>;

/** A server with pages of three, whose answers can be held back. It acts when it is asked */
let stored: string[];
let held: { list: (() => void)[]; remove: ((fails?: boolean) => void)[] };
let holds: { list: boolean; remove: boolean };
const PAGE = 3;

const entry = (name: string) => ({
  name,
  path: name,
  type: name.startsWith('dir') ? ('directory' as const) : ('file' as const),
  size: 1,
});

beforeEach(() => {
  jest.clearAllMocks();
  stored = ['dir0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9', 'kx', 'ky'];
  held = { list: [], remove: [] };
  holds = { list: false, remove: false };
  service.getLocations.mockResolvedValue({
    locations: [{ id: 'data', name: 'data', type: 'local', available: true }],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  service.listFiles.mockImplementation((_location, _path, options) => {
    const offset = options?.offset ?? 0;
    const answer = { files: stored.slice(offset, offset + PAGE).map(entry), totalCount: stored.length };
    if (!holds.list) return Promise.resolve(answer);
    return new Promise((resolve) => held.list.push(() => resolve(answer)));
  });
  service.deleteFile.mockImplementation((_location, path) => {
    stored = stored.filter((name) => name !== path);
    if (!holds.remove) return Promise.resolve();
    return new Promise<void>((resolve, reject) =>
      held.remove.push((fails) => (fails ? reject(new Error('lost')) : resolve())),
    );
  });
});

const first = (role: string, name: string) => screen.getAllByRole(role, { name })[0];
const shown = () =>
  Array.from(document.querySelectorAll('tbody tr[data-row-path]'), (row) => row.getAttribute('data-row-path'));
const loadMoreButton = () => screen.queryByRole('button', { name: /^Load more/ });
const waiting = () => screen.queryByRole('button', { name: /^Loading…/ });
const loadMore = () => userEvent.click(loadMoreButton()!);
const release = (kind: 'list' | 'remove', fails?: boolean) => act(async () => held[kind].shift()!(fails));

const open = async () => {
  render(
    <MemoryRouter initialEntries={['/browse/data']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByRole('checkbox', { name: 'Select file k1' });
  await loadMore();
  await screen.findAllByRole('checkbox', { name: 'Select file k5' });
};

const confirm = async (name: string, kind: 'file' | 'folder' = 'file') => {
  await userEvent.click(first('button', `Delete ${kind} ${name}`));
  const dialog = await screen.findByRole('dialog');
  // Also after a dialog that was left with Escape
  expect(within(dialog).getByRole('textbox')).toHaveValue('');
  await userEvent.type(within(dialog).getByRole('textbox'), name);
  await userEvent.click(within(dialog).getByRole('button', { name: /^Delete/ }));
};
/** Leaves a dialog whose deletion is still running */
const escape = async () => {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
};

const loadsEverything = async () => {
  await waitFor(() => expect(waiting()).not.toBeInTheDocument());
  while (loadMoreButton()) {
    const before = service.listFiles.mock.calls.length;
    await loadMore();
    await waitFor(() => expect(service.listFiles.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(waiting()).not.toBeInTheDocument());
  }
  expect(shown()).toEqual(stored);
};

it('leaves nothing out when a file is deleted while the next page is on its way', async () => {
  await open();
  holds.list = true;
  await loadMore();
  await confirm('k1');
  await waitFor(() => expect(shown()).not.toContain('k1'));
  holds.list = false;
  await release('list');
  await loadsEverything();
});

it('leaves nothing out when the next page is asked for while a deletion runs', async () => {
  await open();
  holds.remove = true;
  await confirm('k1');
  await escape();
  await loadMore();
  await release('remove');
  await loadsEverything();
});

it('leaves nothing out with two deletions at once', async () => {
  await open();
  holds.remove = true;
  await confirm('k1');
  await escape();
  await confirm('k2');
  await escape();
  await loadMore();
  await release('remove');
  await release('remove');
  await loadsEverything();
});

it('leaves nothing out when the deletion fails after all, though the file has gone', async () => {
  await open();
  holds.remove = true;
  await confirm('k1');
  await escape();
  await loadMore();
  await release('remove', true);
  await loadsEverything();
});

it('leaves nothing out when selected rows are deleted while the next page is on its way', async () => {
  await open();
  holds.list = true;
  await loadMore();
  await userEvent.click(first('checkbox', 'Select file k1'));
  await userEvent.click(first('checkbox', 'Select file k2'));
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('checkbox'));
  await userEvent.click(within(dialog).getByRole('button', { name: /^Delete/ }));
  await waitFor(() => expect(shown()).not.toContain('k1'));
  holds.list = false;
  await release('list');
  await loadsEverything();
});

it('keeps the loaded pages when a folder is deleted', async () => {
  await open();
  service.listFiles.mockClear();
  await confirm('dir0', 'folder');
  await waitFor(() => expect(shown()).not.toContain('dir0'));
  expect(service.listFiles).not.toHaveBeenCalled();
  expect(shown()).toEqual(['k1', 'k2', 'k3', 'k4', 'k5']);
  await loadsEverything();
});

it('leaves nothing out after a deletion that failed, though the file has gone', async () => {
  await open();
  holds.remove = true;
  await confirm('k1');
  await release('remove', true);
  await waitFor(() => expect(shown()).not.toContain('k1'));
  await escape();
  await loadsEverything();
});

it('leaves nothing out after a deletion of selected rows that failed, though a file has gone', async () => {
  await open();
  holds.remove = true;
  await userEvent.click(first('checkbox', 'Select file k1'));
  await userEvent.click(first('checkbox', 'Select file k2'));
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('checkbox'));
  await userEvent.click(within(dialog).getByRole('button', { name: /^Delete/ }));
  await release('remove', true);
  await release('remove');
  await waitFor(() => expect(shown()).not.toContain('k1'));
  await loadsEverything();
});

it('offers the next page of a new list while a deletion does not answer', async () => {
  await open();
  holds.remove = true;
  await confirm('k1');
  await escape();
  await loadMore();
  expect(waiting()).toBeInTheDocument();
  await userEvent.selectOptions(screen.getByRole('combobox', { name: /files per page/i }), '25');
  await waitFor(() => expect(waiting()).not.toBeInTheDocument());
  await release('remove');
  await loadsEverything();
});
