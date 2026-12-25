/** The progress of a Hugging Face import is followed for as long as there is something to follow, and no longer */
import React from 'react';
import i18n from 'i18next';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';
import apiClient from '@app/utils/apiClient';
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';
import { notifySuccess } from '@app/utils/notifications';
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

const startImport = async () => {
  const view = render(
    <MemoryRouter initialEntries={['/browse/aaa']}>
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText('This folder is empty');
  await openDialog();
  await user().type(within(dialog()).getByRole('textbox', { name: /Model ID/ }), 'org/model');
  await user().click(within(dialog()).getByRole('button', { name: 'Import' }));
  await waitFor(() => expect(createAuthenticatedEventSource).toHaveBeenCalled());
  return view;
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  streams = [];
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
