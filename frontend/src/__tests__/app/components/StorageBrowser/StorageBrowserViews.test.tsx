/**
 * The page shows the location and folder of its address: a list answer for another one, or an
 * older one for the same, changes nothing, whichever action asked for it.
 */
import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, NavigateFunction, Route, Routes, useNavigate } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';
import apiClient from '@app/utils/apiClient';
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';

jest.mock('@app/services/storageService', () => ({
  storageService: {
    getLocations: jest.fn(),
    listFiles: jest.fn(),
    uploadFile: jest.fn(),
    deleteFile: jest.fn(),
    createDirectory: jest.fn(),
  },
}));

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: {} })), post: jest.fn() },
}));

jest.mock('@app/utils/sseTickets', () => ({ createAuthenticatedEventSource: jest.fn() }));

jest.mock('@app/components/Transfer', () => ({
  TransferAction: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
    isOpen ? <button onClick={onClose}>Finish transfer</button> : null,
}));

jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));

const service = storageService as jest.Mocked<typeof storageService>;

let navigate: NavigateFunction;
const Navigator = () => {
  navigate = useNavigate();
  return null;
};

interface ListRequest {
  view: string;
  token?: string;
  query?: string;
  answer: (names?: string[], next?: string) => Promise<void>;
  fail: () => Promise<void>;
}

/** Every list request, to be answered when the test says so */
let requests: ListRequest[] = [];

const entry = (folder: string, name: string) => ({
  name: name.replace(/\/$/, ''),
  path: folder + name,
  type: name.endsWith('/') ? ('directory' as const) : ('file' as const),
  size: 1,
});

/** Answers what it was asked, so that a row tells which list it is from */
const rowsOf = (view: string) => [`in-${view.replace(/\W+/g, '-')}.txt`, 'same.txt', 'sub/'];

const holdLists = () => {
  requests = [];
  service.listFiles.mockImplementation(
    (location, folder = '', options) =>
      new Promise((resolve, reject) => {
        const view = `${location}/${folder}`;
        requests.push({
          view,
          token: options?.continuationToken,
          query: options?.q,
          answer: async (names = rowsOf(view), next) => {
            await act(async () =>
              resolve({
                files: names.map((name) => entry(folder, name)),
                totalCount: names.length,
                nextContinuationToken: next ?? null,
                isTruncated: !!next,
              }),
            );
          },
          fail: async () => {
            await act(async () => reject(new Error('unreachable')));
          },
        });
      }),
  );
};

const requestsFor = (view: string) => requests.filter((request) => request.view === view);
const latest = (view: string) => requestsFor(view).slice(-1)[0];
const shows = (name: string) => screen.queryAllByText(name).length > 0;
const rowsShown = () => screen.queryAllByRole('button', { name: /^(Delete|Download) / }).length;
const go = (address: string) => act(() => void navigate(address));
const sub = `/browse/aaa/${btoa('sub/')}`;

const open = async (answer: { names?: string[]; next?: string } = {}) => {
  service.getLocations.mockResolvedValue({
    locations: [
      { id: 'aaa', name: 'aaa', type: 's3', available: true },
      { id: 'bbb', name: 'bbb', type: 's3', available: true },
    ],
    s3Status: { success: true },
    localStatus: { success: true },
  });
  render(
    <MemoryRouter initialEntries={['/browse/aaa']}>
      <Navigator />
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(requestsFor('aaa/').length).toBeGreaterThan(0));
  await latest('aaa/').answer(answer.names, answer.next);
};

/** The table and the mobile cards both render in jsdom: use the table's button */
const press = (name: string) => userEvent.click(screen.getAllByRole('button', { name })[0]);
const dialog = () => screen.findByRole('dialog');
const inDialog = async (name: string | RegExp) => userEvent.click(within(await dialog()).getByRole('button', { name }));
const chooseFile = async (name: string) =>
  userEvent.upload(
    (await dialog()).querySelector('input[type="file"]') as HTMLInputElement,
    new File(['content'], name),
  );

/** Something the server has yet to answer */
const held = (mock: { mockImplementation: (implementation: () => Promise<undefined>) => unknown }) => {
  let release: () => void = () => undefined;
  mock.mockImplementation(() => new Promise((resolve) => (release = () => resolve(undefined))));
  return async () => {
    await act(async () => release());
  };
};

/** Starts an action in aaa, and returns what lets the server finish it */
type Action = () => Promise<() => Promise<void>>;

const actions: [string, Action][] = [
  [
    'a single upload',
    async () => {
      const finish = held(service.uploadFile as never);
      await press('Upload Single File');
      await chooseFile('one.txt');
      await inDialog('Upload');
      // Escape hides the dialog, and the upload goes on
      await userEvent.keyboard('{Escape}');
      return finish;
    },
  ],
  [
    'deleting a file',
    async () => {
      const finish = held(service.deleteFile as never);
      await press('Delete file same.txt');
      await userEvent.type(within(await dialog()).getByRole('textbox'), 'same.txt');
      await inDialog('Delete file');
      return finish;
    },
  ],
  [
    'deleting a folder',
    async () => {
      const finish = held(service.deleteFile as never);
      await press('Delete folder sub');
      await userEvent.type(within(await dialog()).getByRole('textbox'), 'sub');
      await inDialog('Delete folder');
      return finish;
    },
  ],
  [
    'deleting the selection',
    async () => {
      const finish = held(service.deleteFile as never);
      await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select row 0' })[0]);
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await userEvent.click(within(await dialog()).getByRole('checkbox'));
      await inDialog(/^delete/i);
      return finish;
    },
  ],
  [
    'creating a folder',
    async () => {
      const finish = held(service.createDirectory as never);
      await press('Create Folder');
      await userEvent.type(within(await dialog()).getByRole('textbox'), 'new');
      await inDialog('Create');
      return finish;
    },
  ],
  [
    'a Hugging Face import',
    async () => {
      const source: { onmessage?: (event: { data: string }) => void; close: () => void } = { close: jest.fn() };
      jest.mocked(createAuthenticatedEventSource).mockResolvedValue(source as unknown as EventSource);
      jest.mocked(apiClient.post).mockResolvedValue({ data: { jobId: 'job', fileCount: 1, excludedCount: 0 } });
      await userEvent.click(screen.getByRole('button', { name: /Import HF Model/ }));
      await userEvent.type(within(await dialog()).getByRole('textbox', { name: /Model ID/ }), 'org/model');
      await inDialog('Import');
      await waitFor(() => expect(source.onmessage).toBeDefined());
      return async () => {
        await act(async () => source.onmessage?.({ data: JSON.stringify({ status: 'completed' }) }));
      };
    },
  ],
];

beforeEach(() => {
  jest.clearAllMocks();
  holdLists();
});

describe.each(actions)('after %s', (_name, start) => {
  it('does not load the list of a location that has been left', async () => {
    await open();
    const finish = await start();
    await go('/browse/bbb');
    await latest('bbb/').answer();
    const asked = requestsFor('aaa/').length;

    await finish();

    expect(requestsFor('aaa/')).toHaveLength(asked);
    expect(shows('in-bbb-.txt')).toBe(true);
    expect(shows('in-aaa-.txt')).toBe(false);
  });

  it('ignores the list that comes after the location has been left', async () => {
    await open();
    const finish = await start();
    const asked = requestsFor('aaa/').length;
    await finish();
    await waitFor(() => expect(requestsFor('aaa/').length).toBeGreaterThan(asked));
    await go('/browse/bbb');
    await latest('bbb/').answer();

    await latest('aaa/').answer();

    expect(shows('in-bbb-.txt')).toBe(true);
    expect(shows('in-aaa-.txt')).toBe(false);
  });
});

/** Loads that need no dialog: each leaves a list request of aaa unanswered */
const loads: [string, () => Promise<void>][] = [
  ['the next page', () => userEvent.click(screen.getByRole('button', { name: /^Load more \(/ }))],
  [
    'a search',
    async () => {
      await userEvent.type(screen.getByPlaceholderText(/^Filter files/), 'sam');
      await waitFor(() => expect(latest('aaa/').query).toBe('sam'));
    },
  ],
  [
    'a change of page size',
    async () => {
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Files per page' }), '50');
    },
  ],
  [
    'a finished transfer',
    async () => {
      await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select row 0' })[0]);
      await press('Copy to...');
      await press('Finish transfer');
    },
  ],
  [
    'closing the multiple upload dialog',
    async () => {
      await press('Upload Multiple Files');
      await userEvent.click(
        within(await dialog())
          .getAllByRole('button', { name: 'Close' })
          .pop() as HTMLElement,
      );
    },
  ],
  [
    'the second reload after a late cancel',
    async () => {
      service.uploadFile.mockImplementation(async (_location, _path, _file, options) => {
        options?.onProgress?.(100);
        await new Promise(() => undefined);
      });
      await press('Upload Single File');
      await chooseFile('sent.txt');
      await inDialog('Upload');
      await waitFor(() => expect(service.uploadFile).toHaveBeenCalled());
      const asked = requests.length;
      await inDialog('Cancel');
      await waitFor(() => expect(requests.length).toBe(asked + 2), { timeout: 5000 });
    },
  ],
  [
    'a multiple upload',
    async () => {
      service.uploadFile.mockResolvedValue(undefined);
      await press('Upload Multiple Files');
      await chooseFile('many.txt');
      await within(await dialog()).findByText('many.txt - completed');
    },
  ],
];

describe.each(loads)('the answer to %s', (_name, load) => {
  it.each([
    ['another location', '/browse/bbb', 'bbb/'],
    ['another folder', sub, 'aaa/sub/'],
  ])('is ignored on %s', async (_label, address, view) => {
    await open({ next: 'page-2' });
    const asked = requestsFor('aaa/').length;
    await load();
    await waitFor(() => expect(requestsFor('aaa/').length).toBeGreaterThan(asked));
    const late = requestsFor('aaa/').slice(asked);
    await go(address);
    await latest(view).answer();

    // Both names match the search of the test that has one
    for (const request of late) await request.answer(['same-late.txt']);

    expect(shows('same.txt')).toBe(true);
    expect(shows('same-late.txt')).toBe(false);
    expect(shows('in-aaa-.txt')).toBe(false);
  });
});

describe('the list of the page', () => {
  it('has no rows of the previous location while the next one loads, or when it fails', async () => {
    await open();
    expect(rowsShown()).toBeGreaterThan(0);

    await go('/browse/bbb');

    await waitFor(() => expect(requestsFor('bbb/')).toHaveLength(1));
    expect(rowsShown()).toBe(0);
    await latest('bbb/').fail();
    expect(rowsShown()).toBe(0);
  });

  it('has no rows of the previous folder while the next one loads', async () => {
    await open();

    await go(sub);

    expect(rowsShown()).toBe(0);
  });

  it('closes a delete dialog of the folder that was left', async () => {
    await open();
    await press('Delete file same.txt');
    await dialog();

    await go('/browse/bbb');

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(service.deleteFile).not.toHaveBeenCalled();
  });

  it('comes from the newest of two requests for one folder', async () => {
    await open();
    const size = () => screen.getByRole('combobox', { name: 'Files per page' });
    const asked = requests.length;
    await userEvent.selectOptions(size(), '50');
    const older = requests[asked];
    await userEvent.selectOptions(size(), '25');
    await latest('aaa/').answer(['newer.txt']);

    await older.answer(['older.txt']);

    expect(shows('newer.txt')).toBe(true);
    expect(shows('older.txt')).toBe(false);
  });

  it('survives folders clicked through faster than they load', async () => {
    await open();
    await go(sub);
    await go('/browse/bbb');
    await go('/browse/aaa');
    await latest('aaa/').answer(['now.txt']);

    await latest('bbb/').answer();
    await latest('aaa/sub/').answer();

    expect(shows('now.txt')).toBe(true);
    expect(shows('in-bbb-.txt')).toBe(false);
  });

  it.each(actions.filter(([name]) => name === 'a single upload' || name === 'creating a folder'))(
    'is reloaded from its first page after %s',
    async (_name, start) => {
      await open({ next: 'page-2' });
      const asked = requests.length;

      await (
        await start()
      )();

      await waitFor(() => expect(requests.length).toBeGreaterThan(asked));
      expect(requests.slice(asked).map((request) => request.token)).toEqual([undefined]);
    },
  );

  it('is reloaded from its first page when the multiple upload dialog is closed', async () => {
    await open({ next: 'page-2' });
    await press('Upload Multiple Files');
    const asked = requests.length;

    await userEvent.click(
      within(await dialog())
        .getAllByRole('button', { name: 'Close' })
        .pop() as HTMLElement,
    );

    expect(requests.slice(asked).map((request) => request.token)).toEqual([undefined]);
  });

  it('closes the multiple upload dialog on a move, although a single upload goes on', async () => {
    held(service.uploadFile as never);
    await open();
    await press('Upload Single File');
    await chooseFile('one.txt');
    await inDialog('Upload');
    await userEvent.keyboard('{Escape}');
    await press('Upload Multiple Files');
    await dialog();

    await go(sub);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
