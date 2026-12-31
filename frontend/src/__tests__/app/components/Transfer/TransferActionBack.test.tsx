/** The page behind the "Copy to" dialog can move to another folder: "Back" in the browser */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TransferAction } from '@app/components/Transfer/TransferAction';
import { storageService } from '@app/services/storageService';

jest.mock('@app/services/storageService', () => ({
  storageService: {
    getLocations: jest.fn(),
    listFiles: jest.fn(),
    checkConflicts: jest.fn(),
    initiateTransfer: jest.fn(),
    createDirectory: jest.fn(),
  },
}));
jest.mock('@app/utils/notifications', () => ({ notifyError: jest.fn(), notifySuccess: jest.fn() }));
jest.mock('@app/components/Transfer/TransferProgress', () => ({ TransferProgress: () => <div>running</div> }));

const service = jest.mocked(storageService);
const onClose = jest.fn();

const page = (sourcePath: string, selectedFiles: string[], isOpen: boolean) => (
  <TransferAction
    sourceLocationId="aaa"
    sourceType="s3"
    sourcePath={sourcePath}
    selectedFiles={selectedFiles}
    isOpen={isOpen}
    onClose={onClose}
  />
);

/** Opens the dialog on a selection, and chooses the destination */
const open = async () => {
  const view = render(page('sub/', ['sub/a.txt'], false));
  view.rerender(page('sub/', ['sub/a.txt'], true));
  await screen.findByRole('option', { name: /bbb/ });
  return view;
};
const choose = async () => {
  await userEvent.selectOptions(screen.getByRole('combobox'), 'bbb');
  await userEvent.click(screen.getByRole('button', { name: 'Select Destination' }));
};
// What the browser does on "Back": another folder, and no selection
const back = (view: ReturnType<typeof render>) => view.rerender(page('', [], true));

beforeEach(() => {
  jest.clearAllMocks();
  service.getLocations.mockResolvedValue({
    locations: [{ id: 'bbb', name: 'bbb', type: 's3', available: true }],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  service.listFiles.mockResolvedValue({ files: [], totalCount: 0 });
  service.checkConflicts.mockResolvedValue({ conflicts: [], nonConflicting: ['a.txt'] });
  service.initiateTransfer.mockResolvedValue({ jobId: 'job', sseUrl: '/transfer/progress/job' });
});

it('closes before a destination was chosen', async () => {
  const view = await open();
  back(view);
  expect(onClose).toHaveBeenCalled();
});

it('closes the question about existing files', async () => {
  service.checkConflicts.mockResolvedValue({ conflicts: ['a.txt'], nonConflicting: [] });
  const view = await open();
  await choose();
  await screen.findByText('a.txt');
  back(view);
  await waitFor(() => expect(screen.queryByText('a.txt')).not.toBeInTheDocument());
  expect(onClose).toHaveBeenCalled();
  expect(service.initiateTransfer).not.toHaveBeenCalled();
});

it('starts nothing when the answer about existing files comes after the move', async () => {
  let answer: () => void = () => undefined;
  service.checkConflicts.mockImplementation(
    () => new Promise((resolve) => (answer = () => resolve({ conflicts: [], nonConflicting: ['a.txt'] }))),
  );
  const view = await open();
  await choose();
  back(view);
  await act(async () => answer());
  expect(service.initiateTransfer).not.toHaveBeenCalled();
});

it('keeps a copy that runs in view, and copies what was selected', async () => {
  const view = await open();
  await choose();
  await screen.findByText('running');
  back(view);
  expect(screen.getByText('running')).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
  expect(service.initiateTransfer).toHaveBeenCalledWith(
    expect.objectContaining({
      source: { type: 's3', locationId: 'aaa', path: 'sub/' },
      items: [{ path: 'a.txt', type: 'file' }],
    }),
  );
});

it('starts one copy for two clicks', async () => {
  let answer: () => void = () => undefined;
  service.checkConflicts.mockImplementation(
    () => new Promise((resolve) => (answer = () => resolve({ conflicts: [], nonConflicting: ['a.txt'] }))),
  );
  await open();
  await choose();
  const select = screen.getByRole('button', { name: /Select Destination$/ });
  expect(select).toBeDisabled();
  act(() => select.click());
  await act(async () => answer());
  expect(service.checkConflicts).toHaveBeenCalledTimes(1);
  expect(service.initiateTransfer).toHaveBeenCalledTimes(1);
});

it('leaves the "Copy to" dialog open on Escape in its folder dialog', async () => {
  await open();
  await userEvent.selectOptions(screen.getByRole('combobox'), 'bbb');
  await userEvent.click(screen.getByRole('button', { name: 'Create Folder' }));
  await screen.findByText('Create a new folder');
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByText('Create a new folder')).not.toBeInTheDocument());
  expect(onClose).not.toHaveBeenCalled();
  await userEvent.keyboard('{Escape}');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('sends a folder for a new folder dialog while an earlier one is unanswered', async () => {
  service.createDirectory.mockImplementation(() => new Promise(() => undefined));
  await open();
  await userEvent.selectOptions(screen.getByRole('combobox'), 'bbb');
  for (const name of ['first', 'second']) {
    await userEvent.click(screen.getByRole('button', { name: 'Create Folder' }));
    await userEvent.type(screen.getByRole('textbox'), name);
    await userEvent.click(screen.getByRole('button', { name: /Create$/ }));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('Create a new folder')).not.toBeInTheDocument());
  }
  expect(service.createDirectory.mock.calls).toEqual([
    ['bbb', 'first'],
    ['bbb', 'second'],
  ]);
});

it('tells the page that nothing was started when it is cancelled', async () => {
  await open();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onClose).toHaveBeenCalledWith(false);
});
