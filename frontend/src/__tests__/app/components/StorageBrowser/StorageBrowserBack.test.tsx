/** "Back" in the browser closes the dialogs that would otherwise act on, or cover, another folder */
import React from 'react';
import i18n from 'i18next';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, NavigateFunction, Route, Routes, useNavigate } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';
import { base64Encode } from '@app/utils/encoding';
import { notifyWarning } from '@app/utils/notifications';
import german from '../../../../i18n/locales/de/storage-browser.json';

jest.mock('@app/services/storageService', () => ({
  storageService: {
    getLocations: jest.fn(),
    listFiles: jest.fn(),
    uploadFile: jest.fn(),
    createDirectory: jest.fn(),
    deleteFile: jest.fn(),
  },
}));
jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: {} })), post: jest.fn() },
}));
jest.mock('@app/utils/sseTickets', () => ({ createAuthenticatedEventSource: jest.fn() }));
jest.mock('@app/components/Transfer', () => ({ TransferAction: () => null }));
jest.mock('@app/components/DocumentRenderer/DocumentRenderer', () => ({ __esModule: true, default: () => null }));
jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));

const service = jest.mocked(storageService);

let navigate: NavigateFunction;
const Navigator = () => {
  navigate = useNavigate();
  return null;
};
const back = () => act(async () => void navigate(-1));

const open = async () => {
  render(
    <MemoryRouter initialEntries={['/browse/aaa']}>
      <Navigator />
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText('This folder is empty');
  await act(async () => void navigate(`/browse/aaa/${base64Encode('sub/')}`));
  await screen.findByText('This folder is empty');
};

const press = (name: string | RegExp) => userEvent.click(screen.getAllByRole('button', { name })[0]);
const dialog = () => screen.getByRole('dialog');
const inDialog = (name: string | RegExp) => userEvent.click(within(dialog()).getByRole('button', { name }));
const chooseFile = (name: string) =>
  userEvent.upload(dialog().querySelector('input[type="file"]') as HTMLInputElement, new File(['content'], name));
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

beforeEach(() => {
  jest.clearAllMocks();
  service.getLocations.mockResolvedValue({
    locations: [{ id: 'aaa', name: 'aaa', type: 's3', available: true }],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  service.listFiles.mockResolvedValue({ files: [], totalCount: 0 });
});

it('closes the "create folder" dialog and forgets the name', async () => {
  await open();
  await press('Create Folder');
  await userEvent.type(within(dialog()).getByRole('textbox'), 'new');
  await back();
  await closed();
  await press('Create Folder');
  expect(within(dialog()).getByRole('textbox')).toHaveValue('');
});

it('closes the upload dialog and forgets a file that was not sent', async () => {
  await open();
  await press('Upload Single File');
  await chooseFile('one.txt');
  await back();
  await closed();
  await press('Upload Single File');
  expect(within(dialog()).getByRole('button', { name: 'Upload' })).toBeDisabled();
});

it('closes the upload dialog while a file is sent, which goes to the folder it was chosen for', async () => {
  let signal: AbortSignal | undefined;
  service.uploadFile.mockImplementation((_location, _path, _file, options) => {
    signal = options?.signal;
    return new Promise(() => undefined);
  });
  await open();
  await press('Upload Single File');
  await chooseFile('one.txt');
  await inDialog('Upload');
  await back();
  await closed();
  expect(signal?.aborted).toBe(false);
  expect(service.uploadFile).toHaveBeenCalledWith('aaa', 'sub/one.txt', expect.anything(), expect.anything());
  // Still there to be watched or cancelled
  await press('Upload Single File');
  await inDialog('Cancel');
  expect(signal?.aborted).toBe(true);
});

it('closes the Hugging Face dialog', async () => {
  await open();
  await press(/Import HF Model/);
  await userEvent.type(within(dialog()).getByRole('textbox', { name: /Model ID/ }), 'org/model');
  await back();
  await closed();
  await press(/Import HF Model/);
  expect(within(dialog()).getByRole('textbox', { name: /Model ID/ })).toHaveValue('');
});

it('keeps the progress of a single upload apart from a queued file of the same name', async () => {
  const progress: ((percent: number) => void)[] = [];
  service.uploadFile.mockImplementation((_location, _path, _file, options) => {
    progress.push(options!.onProgress!);
    return new Promise(() => undefined);
  });
  await open();
  await press('Upload Single File');
  await chooseFile('one.txt');
  await inDialog('Upload');
  await userEvent.keyboard('{Escape}');
  await closed();

  // Sent from sub/. Another folder's file of the same name, which the queue keys by its name at the top level
  await act(async () => void navigate('/browse/aaa'));
  await screen.findByText('This folder is empty');
  await press('Upload Multiple Files');
  await chooseFile('one.txt');
  await waitFor(() => expect(progress).toHaveLength(2));
  act(() => progress[1](70));
  await userEvent.click(within(dialog()).getAllByRole('button', { name: 'Close' }).slice(-1)[0]);
  await closed();

  await press('Upload Single File');
  expect(within(dialog()).queryByText('70%')).not.toBeInTheDocument();
  act(() => progress[0](40));
  expect(within(dialog()).getByText('40%')).toBeInTheDocument();
});

it('names its buttons and controls in the language of the page', async () => {
  i18n.addResourceBundle('de', 'storage-browser', german);
  service.listFiles.mockResolvedValue({
    files: [
      { name: 'a.txt', path: 'a.txt', type: 'file', size: 1 },
      { name: 'sub', path: 'sub/', type: 'directory' },
    ],
    totalCount: 2,
  });
  render(
    <MemoryRouter initialEntries={['/browse/aaa']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByText('a.txt');
  await act(() => i18n.changeLanguage('de'));

  // The table and the cards each have their buttons
  for (const name of [
    'Datei a.txt anzeigen',
    'Datei a.txt herunterladen',
    'Details zu a.txt anzeigen',
    'Datei a.txt löschen',
    'Ordner sub löschen',
  ]) {
    expect(screen.getAllByRole('button', { name })).toHaveLength(2);
  }
  expect(screen.getByRole('combobox', { name: 'Dateien pro Seite' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'aaa' })).toBeInTheDocument();
  expect(screen.getByText('Ordner')).toBeInTheDocument();
  await act(() => i18n.changeLanguage('en'));
});

it('says that a folder exists and keeps the dialog, and sends one request for two clicks', async () => {
  let fail: (error: unknown) => void = () => undefined;
  service.createDirectory.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
  await open();
  await press('Create Folder');
  await userEvent.type(within(dialog()).getByRole('textbox'), 'new');
  await inDialog('Create');
  // The button says that the request runs, and takes no second click
  const create = within(dialog()).getByRole('button', { name: /Create$/ });
  expect(create).toBeDisabled();
  await userEvent.click(create);
  await userEvent.type(within(dialog()).getByRole('textbox'), '{Enter}');
  expect(service.createDirectory).toHaveBeenCalledTimes(1);

  await act(async () => fail({ response: { status: 409, data: { error: 'FolderExists' } } }));

  expect(notifyWarning).toHaveBeenCalledWith('Folder Creation Failed', '"new" already exists.');
  expect(within(dialog()).getByRole('textbox')).toHaveValue('new');
  // And the next attempt is sent
  await inDialog('Create');
  expect(service.createDirectory).toHaveBeenCalledTimes(2);
});

it('names the checkboxes of the table in the language of the page', async () => {
  i18n.addResourceBundle('de', 'storage-browser', german);
  service.listFiles.mockResolvedValue({ files: [{ name: 'a.txt', path: 'a.txt', type: 'file' }], totalCount: 1 });
  render(
    <MemoryRouter initialEntries={['/browse/aaa']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByText('a.txt');
  await act(() => i18n.changeLanguage('de'));
  const all = screen.getByRole('checkbox', { name: 'Alle Zeilen auswählen' });
  await userEvent.click(screen.getByRole('checkbox', { name: 'Datei a.txt auswählen' }));
  expect(all).toBeChecked();
  await userEvent.click(all);
  expect(screen.getByRole('checkbox', { name: 'Datei a.txt auswählen' })).not.toBeChecked();
  await act(() => i18n.changeLanguage('en'));
});

const pending = () => {
  const requests: { finish: () => void }[] = [];
  service.createDirectory.mockImplementation(
    () => new Promise<void>((resolve) => requests.push({ finish: () => resolve() })),
  );
  return requests;
};
const askForFolder = async (name: string) => {
  await press('Create Folder');
  await userEvent.type(within(dialog()).getByRole('textbox'), name);
  await userEvent.click(within(dialog()).getByRole('button', { name: /Create$/ }));
};

it('sends the folder of a new dialog while an earlier one is unanswered, which does not close it', async () => {
  const requests = pending();
  await open();
  await askForFolder('first');
  await back();
  await closed();
  await askForFolder('second');
  expect(service.createDirectory).toHaveBeenCalledTimes(2);

  await userEvent.keyboard('{Escape}');
  await closed();
  await press('Create Folder');
  await userEvent.clear(within(dialog()).getByRole('textbox'));
  await userEvent.type(within(dialog()).getByRole('textbox'), 'third');
  await act(async () => requests[0].finish());
  await act(async () => requests[1].finish());
  expect(within(dialog()).getByRole('textbox')).toHaveValue('third');
});

const twoFiles = () =>
  service.listFiles.mockResolvedValue({
    files: [
      { name: 'a.txt', path: 'a.txt', type: 'file', size: 1 },
      { name: 'b.txt', path: 'b.txt', type: 'file', size: 1 },
    ],
    totalCount: 2,
  });
const box = (name: string) => screen.getByRole('checkbox', { name, hidden: true });
const openFiles = async () => {
  twoFiles();
  render(
    <MemoryRouter initialEntries={['/browse/aaa']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByText('a.txt');
};

it.each([
  ['Ctrl+A', '{Control>}a{/Control}'],
  ['Escape', '{Escape}'],
])('does not let %s change the selection behind a dialog', async (_name, keys) => {
  await openFiles();
  await userEvent.click(box('Select file a.txt'));
  await press('Delete');
  await userEvent.keyboard(keys);
  expect(box('Select file a.txt')).toBeChecked();
  expect(box('Select file b.txt')).not.toBeChecked();
});

it('deletes what the dialog showed, whatever becomes of the selection', async () => {
  service.deleteFile.mockResolvedValue(undefined);
  await openFiles();
  await userEvent.click(box('Select file a.txt'));
  await press('Delete');
  act(() => box('Select file b.txt').click());
  expect(dialog()).toHaveTextContent('delete 1 item(s)');
  await userEvent.click(within(dialog()).getByRole('checkbox'));
  await inDialog(/^delete/i);
  expect(service.deleteFile.mock.calls).toEqual([['aaa', 'a.txt']]);
});
