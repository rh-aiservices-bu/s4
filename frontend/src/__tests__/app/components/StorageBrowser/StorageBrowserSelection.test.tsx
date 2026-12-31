/** An action takes exactly the selected rows that are in the list as shown */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
jest.mock('@app/components/Transfer', () => ({
  TransferAction: ({ selectedFiles }: { selectedFiles: string[] }) => <output>{selectedFiles.join(',')}</output>,
}));

const service = storageService as jest.Mocked<typeof storageService>;
const file = (name: string) => ({ name, path: name, type: 'file' as const, size: 1 });
const page = (names: string[], more = false) => ({
  files: names.map(file),
  nextContinuationToken: more ? 'next' : null,
  isTruncated: more,
});

/** The table's comes first, the card's after it */
const first = (role: string, name: string) => screen.getAllByRole(role, { name })[0];
const tick = (...names: string[]) =>
  names.reduce(
    async (done, name) => (await done, userEvent.click(first('checkbox', `Select file ${name}`))),
    Promise.resolve(),
  );
const bar = () => screen.queryByText(/^\d+ files?, \d+ folders?/)?.textContent;
const search = (value: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: /Search/ }), { target: { value } });

const open = async (names: string[], more = false) => {
  service.listFiles.mockResolvedValue(page(names, more));
  render(
    <MemoryRouter initialEntries={['/browse/bucket1']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByRole('checkbox', { name: `Select file ${names[0]}` });
};

const deleteOne = async (name: string) => {
  await userEvent.click(first('button', `Delete file ${name}`));
  const dialog = await screen.findByRole('dialog');
  await userEvent.type(within(dialog).getByRole('textbox'), name);
  await userEvent.click(within(dialog).getByRole('button', { name: /^Delete/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
};

const bulkCount = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('checkbox'));
  service.deleteFile.mockClear();
  await userEvent.click(within(dialog).getByRole('button', { name: /^Delete/ }));
  await waitFor(() => expect(service.deleteFile).toHaveBeenCalled());
  return service.deleteFile.mock.calls.map(([, path]) => path);
};

beforeEach(() => {
  jest.clearAllMocks();
  service.getLocations.mockResolvedValue({
    locations: [{ id: 'bucket1', name: 'bucket1', type: 's3', available: true }],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  service.deleteFile.mockResolvedValue(undefined);
});

it('drops a row that was deleted by its own button from the selection', async () => {
  await open(['c', 'd']);
  await tick('c', 'd');
  service.listFiles.mockResolvedValue(page(['c']));
  await deleteOne('d');
  expect(bar()).toMatch(/^1 file,/);
  expect(document.querySelector('output')!.textContent).toBe('c');
  expect(await bulkCount()).toEqual(['c']);
});

it('drops rows that the filter hides, and does not bring the ticks back', async () => {
  await open(['e1', 'f1']);
  await tick('e1', 'f1');
  search('f');
  expect(bar()).toMatch(/^1 file,/);
  expect(document.querySelector('output')!.textContent).toBe('f1');
  search('');
  expect(first('checkbox', 'Select file e1')).not.toBeChecked();
  expect(await bulkCount()).toEqual(['f1']);
});

it('drops rows that are gone after a reload', async () => {
  await open(['c', 'd', 'e']);
  await tick('c', 'e');
  // Deleting d loads the list again, and e is gone elsewhere
  service.listFiles.mockResolvedValue(page(['c']));
  await deleteOne('d');
  expect(bar()).toMatch(/^1 file,/);
  expect(await bulkCount()).toEqual(['c']);
});

it('shows no actions while a search is on its way, and keeps what is found again', async () => {
  await open(['abc1', 'abc2']);
  await tick('abc1', 'abc2');
  let answer!: (value: ReturnType<typeof page>) => void;
  service.listFiles.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  search('abc');
  await waitFor(() => expect(screen.queryAllByRole('checkbox', { name: 'Select file abc1' })).toHaveLength(0));
  expect(bar()).toBeUndefined();
  await act(async () => answer(page(['abc2'])));
  expect(bar()).toMatch(/^1 file,/);
});

it('keeps the selection over Load more and sorting, and pages over a deletion', async () => {
  await open(['a', 'b'], true);
  await tick('a');
  service.listFiles.mockResolvedValue(page(['m', 'n']));
  await userEvent.click(screen.getByRole('button', { name: /^Load more/ }));
  await screen.findAllByRole('checkbox', { name: 'Select file n' });
  await userEvent.click(screen.getByRole('button', { name: 'Key' }));
  await tick('m');
  expect(bar()).toMatch(/^2 files,/);

  service.listFiles.mockClear();
  await deleteOne('m');
  // The further pages stay, and the focus goes to the neighbour
  expect(service.listFiles).not.toHaveBeenCalled();
  await waitFor(() => expect(first('checkbox', 'Select file n').closest('tr')).toHaveFocus());
  expect(bar()).toMatch(/^1 file,/);
});

it('asks local storage for the next page from the right place after a deletion', async () => {
  service.getLocations.mockResolvedValue({
    locations: [{ id: 'bucket1', name: 'bucket1', type: 'local', available: true }],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  const local = (names: string[]) => ({ files: names.map(file), totalCount: 6 });
  service.listFiles.mockResolvedValue(local(['a', 'b']));
  render(
    <MemoryRouter initialEntries={['/browse/bucket1']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByRole('checkbox', { name: 'Select file a' });
  const more = async (names: string[]) => {
    service.listFiles.mockResolvedValue(local(names));
    await userEvent.click(screen.getByRole('button', { name: /^Load more/ }));
    await screen.findAllByRole('checkbox', { name: `Select file ${names[0]}` });
    return service.listFiles.mock.calls.slice(-1)[0][2];
  };
  expect(await more(['c', 'd'])).toMatchObject({ offset: 2 });
  await deleteOne('b');
  // c and d moved up by one
  expect(await more(['e'])).toMatchObject({ offset: 3 });
});

it('selects the rows with Cmd+A, as with Ctrl+A', async () => {
  await open(['a', 'b']);
  await userEvent.keyboard('{Meta>}a{/Meta}');
  expect(bar()).toMatch(/^2 files,/);
});

it('has a translated key for the button of the upload dialog', async () => {
  await open(['a']);
  await userEvent.click(screen.getByRole('button', { name: /Upload multiple files/i }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('button', { name: 'Upload' })).toBeInTheDocument();
});
