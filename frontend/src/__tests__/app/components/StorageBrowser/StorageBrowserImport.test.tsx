/** The progress of a Hugging Face import is followed for as long as there is something to follow, and no longer */
import React from 'react';
import i18n from 'i18next';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { AuthGate } from '@app/components/AuthGate/AuthGate';
import { storageService } from '@app/services/storageService';
import apiClient from '@app/utils/apiClient';
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';
import { notifyInfo, notifySuccess, notifyWarning } from '@app/utils/notifications';
import german from '../../../../i18n/locales/de/storage-browser.json';

jest.mock('@app/services/storageService', () => ({
  storageService: { getLocations: jest.fn(), listFiles: jest.fn() },
}));
jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), delete: jest.fn() },
}));
jest.mock('@app/utils/sseTickets', () => ({ createAuthenticatedEventSource: jest.fn() }));
jest.mock('@app/components/Transfer', () => ({ TransferAction: () => null }));
jest.mock('@app/components/DocumentRenderer/DocumentRenderer', () => ({ __esModule: true, default: () => null }));
let signedIn = true;
jest.mock('@app/components/AuthContext/AuthContext', () => ({
  useAuth: () => ({ isLoading: false, isAuthenticated: signedIn, authMode: 'simple' }),
}));
jest.mock('@app/components/Login/Login', () => ({ __esModule: true, default: () => <p>login</p> }));
jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));

interface Stream {
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  close: jest.Mock;
}

let streams: Stream[] = [];
const newStream = (): Stream => {
  const stream = { close: jest.fn() };
  streams.push(stream);
  return stream;
};
const send = (stream: Stream, state: object) => act(async () => stream.onmessage?.({ data: JSON.stringify(state) }));
const file = (status: string, loaded = 50) => ({ file: 's3:aaa/org/model/weights.bin', loaded, total: 100, status });
const user = () => userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
const wait = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const dialog = () => screen.getByRole('dialog');
const closeDialog = () =>
  user().click(within(dialog()).getAllByRole('button', { name: 'Close' }).slice(-1)[0] as HTMLElement);
const openDialog = () => user().click(screen.getByRole('button', { name: /Import HF Model/ }));

const app = () => (
  <AuthGate>
    <MemoryRouter initialEntries={['/browse/aaa']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>
  </AuthGate>
);

const startImport = async () => {
  const view = render(app());
  await screen.findByText('This folder is empty');
  await openDialog();
  await user().type(within(dialog()).getByRole('textbox', { name: /Model ID/ }), 'org/model');
  await user().click(within(dialog()).getByRole('button', { name: 'Import' }));
  await waitFor(() => expect(createAuthenticatedEventSource).toHaveBeenCalled());
  return view;
};

/** How often the job has been asked for */
const asked = () => jest.mocked(apiClient.get).mock.calls.filter(([url]) => url === '/transfer/job').length;
const running = () => jest.mocked(apiClient.get).mockResolvedValue({ data: { status: 'active' } });

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  streams = [];
  signedIn = true;
  jest.mocked(storageService.getLocations).mockResolvedValue({
    locations: [{ id: 'aaa', name: 'aaa', type: 's3', available: true }],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  jest.mocked(storageService.listFiles).mockResolvedValue({ files: [], totalCount: 0 });
  jest.mocked(apiClient.get).mockResolvedValue({ data: {} });
  jest.mocked(apiClient.post).mockResolvedValue({ data: { jobId: 'job', fileCount: 1, excludedCount: 0 } });
  jest
    .mocked(createAuthenticatedEventSource)
    .mockImplementation(() => Promise.resolve(newStream() as unknown as EventSource));
});

afterEach(() => jest.useRealTimers());

it('closes the stream with the dialog, and still reports the end of the import', async () => {
  await startImport();
  await send(streams[0], { status: 'active', files: [file('transferring')] });
  await closeDialog();
  expect(streams[0].close).toHaveBeenCalled();

  jest.mocked(apiClient.get).mockResolvedValue({ data: { status: 'completed', files: [] } });
  await wait(10_000);
  expect(notifySuccess).toHaveBeenCalledWith('Model imported', expect.stringContaining('org/model'));
  const asked = jest.mocked(apiClient.get).mock.calls.filter(([url]) => url === '/transfer/job').length;
  expect(asked).toBe(1);
  await wait(30_000);
  expect(jest.mocked(apiClient.get).mock.calls.filter(([url]) => url === '/transfer/job')).toHaveLength(1);
  expect(streams).toHaveLength(1);
});

it('opens the stream again with the dialog, and shows the progress', async () => {
  await startImport();
  await closeDialog();
  await openDialog();
  await waitFor(() => expect(streams).toHaveLength(2));
  await send(streams[1], { status: 'active', files: [file('transferring')] });
  expect(screen.getByText('weights.bin - transferring')).toBeInTheDocument();
  expect(streams[1].close).not.toHaveBeenCalled();
});

it('keeps the dialog open when the import ended while it was closed', async () => {
  await startImport();
  await closeDialog();
  await openDialog();
  await waitFor(() => expect(streams).toHaveLength(2));
  await send(streams[1], { status: 'completed', files: [file('completed', 100)] });
  expect(streams[1].close).toHaveBeenCalled();
  expect(within(dialog()).getByRole('textbox', { name: /Model ID/ })).toBeInTheDocument();
});

it.each([
  ['queued', 'in Warteschlange'],
  ['transferring', 'wird übertragen'],
  ['completed', 'abgeschlossen'],
])('shows the status "%s" in the language of the page', async (status, word) => {
  i18n.addResourceBundle('de', 'storage-browser', german);
  await startImport();
  await act(() => i18n.changeLanguage('de'));
  await send(streams[0], { status: 'active', files: [file(status)] });
  expect(screen.getByText(`weights.bin - ${word}`)).toBeInTheDocument();
  await act(() => i18n.changeLanguage('en'));
});

it('does not reconnect after the page has been left', async () => {
  const view = await startImport();
  await act(async () => streams[0].onerror?.());
  view.unmount();
  await wait(60_000);
  expect(streams).toHaveLength(1);
});

it('closes a stream that arrives after the page has been left', async () => {
  let arrive: (stream: EventSource) => void = () => undefined;
  jest.mocked(createAuthenticatedEventSource).mockImplementation(() => new Promise((resolve) => (arrive = resolve)));
  const view = await startImport();
  view.unmount();
  const late = newStream();
  await act(async () => arrive(late as unknown as EventSource));
  expect(late.close).toHaveBeenCalled();
});

it('does not reconnect after the job has ended', async () => {
  await startImport();
  await send(streams[0], { status: 'failed', files: [] });
  await act(async () => streams[0].onerror?.());
  await wait(60_000);
  expect(streams).toHaveLength(1);
});

it('keeps the files of different folders apart, and names them by their path in the repository', async () => {
  await startImport();
  const weights = (folder: string, loaded: number, extra = {}) => ({
    file: `s3:aaa/backup/org/model/${folder}/weights.bin`,
    loaded,
    total: 100,
    status: 'transferring',
    ...extra,
  });
  await send(streams[0], { status: 'active', files: [weights('unet', 20), weights('vae', 70)] });
  expect(screen.getByText('unet/weights.bin - transferring')).toBeInTheDocument();
  expect(screen.getByText('vae/weights.bin - transferring')).toBeInTheDocument();
  expect(screen.getByText('20%')).toBeInTheDocument();
  expect(screen.getByText('70%')).toBeInTheDocument();

  await send(streams[0], { status: 'active', files: [weights('vae', 70, { error: 'broken' })] });
  expect(notifyWarning).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('vae/weights.bin'));
});

it('asks once in three seconds, however often the dialog was opened and closed', async () => {
  running();
  await startImport();
  for (let i = 0; i < 3; i++) {
    await closeDialog();
    await openDialog();
  }
  await closeDialog();
  const before = asked();
  await wait(30_000);
  expect(asked() - before).toBe(10);
});

it.each([
  ['fails', () => jest.mocked(apiClient.get).mockResolvedValue({ data: { status: 'failed' } })],
  [
    'is not known, as after a restart of the server',
    () => jest.mocked(apiClient.get).mockRejectedValue({ response: { status: 404 } }),
  ],
])('stops asking when the job %s', async (_case, answer) => {
  await startImport();
  await closeDialog();
  answer();
  await wait(30_000);
  expect(asked()).toBe(1);
  expect(notifyWarning).toHaveBeenCalledTimes(1);
  await openDialog();
  await closeDialog();
  await wait(30_000);
  expect(asked()).toBe(1);
});

it('asks no more, and says so once, after a job cancelled elsewhere', async () => {
  await startImport();
  await closeDialog();
  jest.mocked(apiClient.get).mockResolvedValue({ data: { status: 'cancelled' } });
  await wait(30_000);
  await openDialog();
  await closeDialog();
  await wait(30_000);
  expect(asked()).toBe(1);
  expect(streams).toHaveLength(1);
  expect(notifyInfo).toHaveBeenCalledTimes(1);
});

it('stops asking on logout', async () => {
  running();
  const view = await startImport();
  await closeDialog();
  await wait(9_000);
  const before = asked();
  signedIn = false;
  view.rerender(app());
  expect(screen.getByText('login')).toBeInTheDocument();
  await wait(30_000);
  expect(asked()).toBe(before);
});

it('asks for nothing on a page that has been loaded again', async () => {
  running();
  const view = await startImport();
  await closeDialog();
  view.unmount();
  jest.mocked(apiClient.get).mockClear();
  render(app());
  await screen.findByText('This folder is empty');
  await wait(30_000);
  expect(asked()).toBe(0);
});

const imports = () => jest.mocked(apiClient.post).mock.calls.filter(([url]) => url === '/objects/huggingface-import');
const importButton = () => within(dialog()).getByRole('button', { name: /Import$/ });
const openImport = async () => {
  render(app());
  await screen.findByText('This folder is empty');
  await openDialog();
  await user().type(within(dialog()).getByRole('textbox', { name: /Model ID/ }), 'org/model');
};

it('sends one import for two clicks', async () => {
  jest.mocked(apiClient.post).mockImplementation(() => new Promise(() => undefined));
  await openImport();
  await user().click(importButton());
  expect(importButton()).toBeDisabled();
  await user().type(within(dialog()).getByRole('textbox', { name: /Model ID/ }), '{Enter}');
  expect(imports()).toHaveLength(1);
});

it('follows and reports both of two imports', async () => {
  const answers: ((answer: object) => void)[] = [];
  jest.mocked(apiClient.post).mockImplementation(() => new Promise((resolve) => answers.push(resolve as never)));
  await openImport();
  await user().click(importButton());
  await closeDialog();
  await openDialog();
  await user().type(within(dialog()).getByRole('textbox', { name: /Model ID/ }), 'org/other');
  await user().click(importButton());
  for (const [i, answer] of answers.entries()) {
    await act(async () => answer({ data: { jobId: `job${i}`, fileCount: 1, excludedCount: 0 } }));
  }
  await waitFor(() => expect(streams).toHaveLength(2));
  expect(within(dialog()).getAllByRole('button', { name: /Cancel Import \(org\// })).toHaveLength(2);

  await send(streams[0], { status: 'completed', files: [] });
  expect(notifySuccess).toHaveBeenCalledWith('Model imported', expect.stringContaining('org/model'));
  await send(streams[1], { status: 'completed', files: [] });
  expect(notifySuccess).toHaveBeenCalledWith('Model imported', expect.stringContaining('org/other'));
});

it('leaves no bars of an import that failed while the dialog was closed', async () => {
  await startImport();
  await closeDialog();
  jest.mocked(apiClient.get).mockResolvedValue({
    data: { status: 'failed', files: [{ destinationPath: 's3:aaa/org/model/weights.bin', status: 'error' }] },
  });
  await wait(10_000);
  await openDialog();
  expect(screen.queryByText(/weights\.bin/)).not.toBeInTheDocument();
});

it('warns once of an import cancelled elsewhere, and allows the next one', async () => {
  await startImport();
  await send(streams[0], {
    status: 'cancelled',
    files: [{ ...file('error'), error: 'Job cancelled' }],
  });
  expect(notifyWarning).not.toHaveBeenCalled();
  expect(notifyInfo).toHaveBeenCalledTimes(1);
  expect(within(dialog()).queryByRole('button', { name: 'Cancel Import' })).not.toBeInTheDocument();
  expect(importButton()).toBeEnabled();
});

it('tries again after a progress stream could not be had, and in the end asks without one', async () => {
  jest
    .mocked(createAuthenticatedEventSource)
    .mockImplementationOnce(() => Promise.reject(new Error('no ticket')))
    .mockImplementation(() => Promise.resolve(newStream() as unknown as EventSource));
  await startImport();
  await wait(2_000);
  expect(streams).toHaveLength(1);

  jest.mocked(createAuthenticatedEventSource).mockImplementation(() => Promise.reject(new Error('no ticket')));
  await act(async () => streams[0].onerror?.());
  jest.mocked(apiClient.get).mockResolvedValue({ data: { status: 'active', files: [file('transferring')] } });
  await wait(120_000);
  expect(screen.getByText('weights.bin - transferring')).toBeInTheDocument();
  jest.mocked(apiClient.get).mockResolvedValue({ data: { status: 'completed', files: [] } });
  await wait(10_000);
  expect(notifySuccess).toHaveBeenCalledWith('Model imported', expect.stringContaining('org/model'));
});

it('offers no cleanup for an import that had ended before the cancel arrived', async () => {
  await startImport();
  await send(streams[0], { status: 'active', files: [file('transferring')] });
  jest.mocked(apiClient.delete).mockResolvedValue({ data: { cancelled: false } });
  jest.mocked(apiClient.get).mockResolvedValue({
    data: { status: 'completed', files: [{ writtenPath: 's3:aaa/org/model/weights.bin', cleanup: 'delete' }] },
  });
  await user().click(within(dialog()).getByRole('button', { name: 'Cancel Import' }));

  expect(screen.queryByText(/Delete All|Keep Files/)).not.toBeInTheDocument();
  expect(notifyInfo).toHaveBeenCalledWith('Nothing was cancelled', expect.any(String));
  await send(streams[0], { status: 'completed', files: [] });
  expect(notifySuccess).toHaveBeenCalledWith('Model imported', expect.stringContaining('org/model'));
});
