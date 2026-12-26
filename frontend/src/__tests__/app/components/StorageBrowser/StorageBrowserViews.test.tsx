/**
 * The page shows the location and folder of its address: a list answer for another one, or an
 * older one for the same, changes nothing, whichever action asked for it.
 */
import React from 'react';
import i18n from 'i18next';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, NavigateFunction, Route, Routes, useNavigate } from 'react-router-dom';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { storageService } from '@app/services/storageService';
import apiClient from '@app/utils/apiClient';
import { createAuthenticatedEventSource } from '@app/utils/sseTickets';
import { base64Encode } from '@app/utils/encoding';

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
  default: { get: jest.fn(() => Promise.resolve({ data: {} })), post: jest.fn(), put: jest.fn() },
}));

jest.mock('@app/components/DocumentRenderer/DocumentRenderer', () => ({
  __esModule: true,
  default: ({ fileName }: { fileName: string }) => <div>preview of {fileName}</div>,
}));

jest.mock('@app/utils/sseTickets', () => ({ createAuthenticatedEventSource: jest.fn() }));

jest.mock('@app/components/Transfer', () => ({
  TransferAction: ({ isOpen, onClose }: { isOpen: boolean; onClose: (started: boolean) => void }) =>
    isOpen ? (
      <>
        <button onClick={() => onClose(true)}>Finish transfer</button>
        <button onClick={() => onClose(false)}>Give up transfer</button>
      </>
    ) : null,
}));

jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
  notifyApiError: jest.fn(),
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
/** What rowsShown gives for these files: each once in the table and once in the cards */
const rowsShownFor = (names: string[]) => names.length * 4;
const go = (address: string) => act(() => void navigate(address));
const sub = `/browse/aaa/${btoa('sub/')}`;

const open = async (answer: { names?: string[]; next?: string } = {}, type: 's3' | 'local' = 's3') => {
  service.getLocations.mockResolvedValue({
    locations: [
      { id: 'aaa', name: 'aaa', type, available: true },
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
      await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select folder sub' })[0]);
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
      await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select folder sub' })[0]);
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

const search = () => screen.getByPlaceholderText(/^Filter files/);
/** Long enough for any of the page's timers: the longest wait before a request is 1.5 s */
const settle = (milliseconds = 1700) => act(() => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
const loadMore = () => screen.queryByRole('button', { name: /^Load more \(/ });
const tokens = () => requests.map((request) => request.token);
const asked = (count: number) => waitFor(() => expect(requests).toHaveLength(count), { timeout: 3000 });

describe('a search that is cleared', () => {
  it.each([
    ['without a match', 'qqq', []],
    ['with a few matches', 'needle', ['needle.txt']],
  ])('brings the whole list back after one %s', async (_label, text, found) => {
    await open({ next: 'page-2' });
    await userEvent.type(search(), text);
    await waitFor(() => expect(latest('aaa/').query).toBe(text));
    await latest('aaa/').answer(found);
    const count = requests.length;

    await userEvent.click(screen.getAllByRole('button', { name: 'Clear Search' })[0]);

    await asked(count + 1);
    expect([latest('aaa/').query, latest('aaa/').token]).toEqual([undefined, undefined]);
    await latest('aaa/').answer(['all.txt'], 'page-2');
    expect(shows('all.txt')).toBe(true);
    expect(loadMore()).toBeInTheDocument();
  });

  it('loads nothing when it was cleared before it was asked', async () => {
    await open();
    await userEvent.type(search(), 'sam');
    await userEvent.clear(search());

    await settle(600);

    expect(requests).toHaveLength(1);
  });

  it('keeps the list when the location already shown is chosen again', async () => {
    await open();
    const nameField = screen.getByRole('searchbox', { name: 'Enter S3 bucket name...' });
    await userEvent.clear(nameField);
    await userEvent.type(nameField, 'zzz');

    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], 'aaa');

    expect(shows('same.txt')).toBe(true);
  });
});

describe('a short search without a match on a list with more pages', () => {
  const start = async () => {
    await open({ next: 'page-2' });
    await userEvent.type(search(), 'zz');
    await asked(2);
  };

  it('asks for every page once, up to the last one', async () => {
    await start();
    await latest('aaa/').answer(['a.txt'], 'page-3');
    await asked(3);
    await latest('aaa/').answer(['b.txt'], 'page-4');
    await asked(4);
    await latest('aaa/').answer(['c.txt']);
    await settle();

    expect(tokens()).toEqual([undefined, 'page-2', 'page-3', 'page-4']);
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    await userEvent.clear(search());
    expect(rowsShown()).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Delete file a.txt' })).toHaveLength(
      screen.getAllByRole('button', { name: 'Delete file c.txt' }).length,
    );
  });

  it('waits for the answer before it asks again', async () => {
    await start();

    await settle();

    expect(tokens()).toEqual([undefined, 'page-2']);
  });

  it.each([
    ['cancelled', () => userEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['cleared', () => userEvent.clear(search())],
  ])('asks for nothing more once it is %s', async (_label, stop) => {
    await start();
    await stop();

    await latest('aaa/').answer(['a.txt'], 'page-3');
    await settle();

    expect(tokens()).toEqual([undefined, 'page-2']);
  });

  it('goes on for a changed text, from where the list ends', async () => {
    await start();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await latest('aaa/').answer(['a.txt'], 'page-3');

    await userEvent.type(search(), '{Backspace}y');
    await asked(3);

    expect(latest('aaa/').token).toBe('page-3');
  });

  it.each([
    ['folder', sub],
    ['location', '/browse/bbb'],
  ])('stops on another %s', async (_label, address) => {
    await start();
    const late = latest('aaa/');
    await go(address);
    await requests.slice(-1)[0].answer();
    await userEvent.clear(search());
    const count = requests.length;

    await late.answer(['late.txt'], 'page-3');
    await settle();

    expect(requests).toHaveLength(count);
    expect(shows('late.txt')).toBe(false);
  });

  it('stops at a page that cannot be loaded, and keeps the pages before it', async () => {
    await start();
    await latest('aaa/').fail();
    await settle();

    expect(tokens()).toEqual([undefined, 'page-2']);
    await userEvent.clear(search());
    expect(shows('same.txt')).toBe(true);
    expect(loadMore()).toBeInTheDocument();
  });

  it('stops after 100 pages', async () => {
    await start();
    for (let page = 3; page <= 102; page++) {
      await latest('aaa/').answer([], `page-${page}`);
      if (page < 102) await asked(page);
    }
    await settle(100);

    expect(requests).toHaveLength(101);
  }, 30000);
});

describe('a search in local storage', () => {
  it('filters the loaded files, without a new request, and can load more', async () => {
    await open({ names: ['same.txt', 'other.txt'] }, 'local');
    service.listFiles.mockResolvedValue({ files: [entry('', 'same.txt')], totalCount: 3 });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Files per page' }), '50');
    await waitFor(() => expect(loadMore()).toBeInTheDocument());
    const count = service.listFiles.mock.calls.length;

    await userEvent.type(search(), 'sam');
    await settle(600);

    expect(service.listFiles).toHaveBeenCalledTimes(count);
    expect(loadMore()).toBeInTheDocument();
  });
});

/** Requests of the given kind, each to be answered when the test says so */
const holdCalls = (mock: jest.Mock) => {
  const calls: { url: string; answer: (data?: unknown) => Promise<void>; fail: () => Promise<void> }[] = [];
  mock.mockImplementation(
    (url: string) =>
      new Promise((resolve, reject) => {
        calls.push({
          url,
          answer: async (data) => act(async () => resolve({ data })),
          fail: async () => act(async () => reject(new Error('unreachable'))),
        });
      }),
  );
  return calls;
};

describe('a preview that is slow', () => {
  const view = async () => {
    await open({ names: ['one.txt', 'two.txt'] });
    const calls = holdCalls(apiClient.get as jest.Mock);
    await press('View file one.txt');
    await press('View file two.txt');
    return calls;
  };

  it('does not replace a later one', async () => {
    const [one, two] = await view();
    await two.answer(new ArrayBuffer(1));

    await one.answer(new ArrayBuffer(1));

    expect(shows('preview of two.txt')).toBe(true);
    expect(shows('preview of one.txt')).toBe(false);
  });

  it('is not opened while a later one is on its way', async () => {
    const [one] = await view();

    await one.answer(new ArrayBuffer(1));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('is not opened in another folder', async () => {
    const [, two] = await view();
    await go(sub);

    await two.answer(new ArrayBuffer(1));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('the details of a file', () => {
  const details = async (name: string) => {
    await press(`View details for ${name}`);
    await userEvent.click(within(await dialog()).getByRole('tab', { name: 'Tags' }));
  };
  const close = async () => {
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  };
  const tagsOf = (calls: ReturnType<typeof holdCalls>, name: string) =>
    calls.filter((call) => call.url === `/objects/tags/aaa/${base64Encode(name)}`).slice(-1)[0];
  const start = async () => {
    await open({ names: ['one.txt', 'two.txt'] });
    return holdCalls(apiClient.get as jest.Mock);
  };

  it('shows and saves the tags of the file shown, whatever comes late', async () => {
    const calls = await start();
    jest.mocked(apiClient.put).mockResolvedValue({ data: {} });
    await details('one.txt');
    await close();
    await details('two.txt');
    await tagsOf(calls, 'two.txt').answer({ tags: [{ Key: 'mine', Value: 'two' }] });

    await tagsOf(calls, 'one.txt').answer({ tags: [{ Key: 'other', Value: 'one' }] });

    expect(screen.queryByDisplayValue('one')).not.toBeInTheDocument();
    await userEvent.type(screen.getByDisplayValue('two'), '!');
    await inDialog('Save Tags');
    expect(apiClient.put).toHaveBeenCalledWith(`/objects/tags/aaa/${base64Encode('two.txt')}`, {
      tags: [{ Key: 'mine', Value: 'two!' }],
    });
  });

  it.each([
    ['before they have loaded', async () => undefined],
    ['when they cannot be loaded', (calls: ReturnType<typeof holdCalls>) => tagsOf(calls, 'one.txt').fail()],
  ])('offers no editing of the tags %s', async (_label, settleTags) => {
    const calls = await start();
    await details('one.txt');

    await settleTags(calls);

    const shown = within(await dialog());
    expect(shown.queryByRole('textbox')).not.toBeInTheDocument();
    expect(shown.getByRole('button', { name: 'Save Tags' })).toBeDisabled();
  });
});

describe('a deletion that ends late', () => {
  it.each([
    ['file', 'Delete file same.txt', 'same.txt', 'Delete file in-aaa-.txt', 'Delete file'],
    ['folder', 'Delete folder sub', 'sub', 'Delete folder sub', 'Delete folder'],
  ])('leaves the dialog of the next %s open', async (_label, first, typed, second, confirm) => {
    await open();
    const finish = held(service.deleteFile as never);
    await press(first);
    await userEvent.type(within(await dialog()).getByRole('textbox'), typed);
    await inDialog(confirm);
    await inDialog('Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await press(second);
    await dialog();

    await finish();

    // A dialog that is closed stays in the page for a moment
    await settle(500);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('leaves the selection made in the next place', async () => {
    await open();
    const finish = held(service.deleteFile as never);
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select folder sub' })[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await userEvent.click(within(await dialog()).getByRole('checkbox'));
    await inDialog(/^delete/i);
    await go('/browse/bbb');
    await latest('bbb/').answer();
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select folder sub' })[0]);

    await finish();

    expect(screen.getByRole('button', { name: 'Clear selection' })).toBeInTheDocument();
  });
});

const tooSoon = () => Object.assign(new Error('429'), { response: { status: 429, data: { retryAfter: 42 } } });
const warnings = () => jest.requireMock('@app/utils/notifications').notifyWarning.mock.calls.length;

/** Types a search that the server does, and waits until it is asked */
const serverSearch = async (text: string) => {
  await userEvent.type(search(), text);
  await waitFor(() => expect(latest('aaa/').query).toBe(text));
};

describe('a bucket search with more to search', () => {
  const start = async () => {
    await open({ names: ['same.txt'] });
    await serverSearch('sam');
    await latest('aaa/').answer(['sam-1.txt'], 'page-2');
  };

  it('says so, and goes on to the end without showing a file twice', async () => {
    await start();
    expect(screen.getByText(/Not all files have been searched yet/)).toBeInTheDocument();

    await userEvent.click(loadMore() as HTMLElement);
    expect([latest('aaa/').query, latest('aaa/').token]).toEqual(['sam', 'page-2']);
    await latest('aaa/').answer(['sam-2.txt']);

    expect(screen.getAllByRole('button', { name: 'Delete file sam-1.txt' }).length).toBeGreaterThan(0);
    expect(rowsShown()).toBe(rowsShownFor(['sam-1.txt', 'sam-2.txt']));
    expect(loadMore()).not.toBeInTheDocument();
    expect(screen.queryByText(/Not all files/)).not.toBeInTheDocument();
  });

  it('keeps the rows when the server refuses the next page for now', async () => {
    await start();
    await userEvent.click(loadMore() as HTMLElement);
    service.listFiles.mockRejectedValueOnce(tooSoon());
    await latest('aaa/').answer(['sam-2.txt'], 'page-3');

    await userEvent.click(loadMore() as HTMLElement);

    expect(await screen.findByText('Search limit reached')).toBeInTheDocument();
    expect(screen.getByText(/in 42 seconds/)).toBeInTheDocument();
    expect(rowsShown()).toBe(rowsShownFor(['sam-1.txt', 'sam-2.txt']));
    expect(warnings()).toBe(0);
    // And goes on from there later
    await userEvent.click(loadMore() as HTMLElement);
    expect(latest('aaa/').token).toBe('page-3');
    expect(screen.queryByText('Search limit reached')).not.toBeInTheDocument();
  });

  it('does not say that nothing matches when the search was not run', async () => {
    await open({ names: ['same.txt'] });
    service.listFiles.mockRejectedValueOnce(tooSoon());

    await userEvent.type(search(), 'qqq');

    expect(await screen.findByText('Search limit reached')).toBeInTheDocument();
    expect(screen.queryByText('No files match your search')).not.toBeInTheDocument();
    expect(screen.getByText('No matches so far')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Search again' }));
    expect(latest('aaa/').query).toBe('qqq');
    await latest('aaa/').answer([]);
    expect(screen.getByText('No files match your search')).toBeInTheDocument();
  });

  it('keeps the loaded files that match when a search is not run', async () => {
    await open({ names: ['same.txt', 'other.txt'] });
    service.listFiles.mockRejectedValueOnce(tooSoon());

    await userEvent.type(search(), 'sam');

    expect(await screen.findByText('Search limit reached')).toBeInTheDocument();
    expect(shows('same.txt')).toBe(true);
    expect(shows('other.txt')).toBe(false);
  });

  it('does not say that nothing matches while there is more to search', async () => {
    await open({ names: ['same.txt'] });
    await serverSearch('qqq');

    await latest('aaa/').answer([], 'page-2');

    expect(screen.getByText('No matches so far')).toBeInTheDocument();
    expect(loadMore()).toBeInTheDocument();
  });

  it('keeps no rows of another folder when the search there is refused', async () => {
    await open({ names: ['same.txt'] });
    await serverSearch('sam');
    await latest('aaa/').answer(['same.txt']);
    service.listFiles.mockRejectedValueOnce(tooSoon());

    await go(sub);

    expect(await screen.findByText('Search limit reached')).toBeInTheDocument();
    expect(shows('same.txt')).toBe(false);
  });
});

describe('matching names', () => {
  it('ignores how an accent is written', async () => {
    await open({ names: ['cafe\u0301.txt'] });

    await userEvent.type(search(), 'f\u00e9');

    expect(screen.queryAllByRole('button', { name: /^Delete file caf/ }).length).toBeGreaterThan(0);
  });

  it('does not take every file of a folder whose name matches', async () => {
    await open();
    await go(sub);
    await latest('aaa/sub/').answer(['one.txt']);

    await userEvent.type(search(), 'su');

    expect(shows('one.txt')).toBe(false);
  });

  it('says in local storage that only the loaded files are searched', async () => {
    await open({ names: ['same.txt'] }, 'local');
    service.listFiles.mockResolvedValue({ files: [entry('', 'same.txt')], totalCount: 3 });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Files per page' }), '50');
    await waitFor(() => expect(loadMore()).toHaveTextContent('more available'));

    await userEvent.type(search(), 'qqq');

    expect(screen.getByText(/Only the files loaded so far are searched/)).toBeInTheDocument();
    expect(screen.getByText('No matches so far')).toBeInTheDocument();
  });
});

describe('a new folder', () => {
  const type = async (name: string) => {
    await press('Create Folder');
    await userEvent.type(within(await dialog()).getByRole('textbox'), name);
  };

  it.each([
    ['Отчёты (2025) #1 100% +', 'Отчёты (2025) #1 100% +'],
    ['日本語/café', '日本語/café'],
    ['trailing/', 'trailing'],
  ])('can be called %s', async (typed, path) => {
    service.createDirectory.mockResolvedValue(undefined);
    await open();
    await type(typed);

    await inDialog('Create');

    expect(service.createDirectory).toHaveBeenCalledWith('aaa', path);
  });

  it.each([
    ['..', /cannot be used as folder names/],
    ['a//b', /cannot be empty/],
    ['/a', /cannot be empty/],
  ])('cannot be called %s, and the dialog says why', async (typed, message) => {
    await open();

    await type(typed);

    const shown = within(await dialog());
    expect(shown.getByText(message)).toBeInTheDocument();
    expect(shown.getByRole('button', { name: 'Create' })).toBeDisabled();
  });
});

describe('the status of an upload', () => {
  it('is in the language of the page', async () => {
    i18n.addResource('en', 'storage-browser', 'upload.status.completed', 'fertig');
    service.uploadFile.mockResolvedValue(undefined);
    await open();
    await press('Upload Multiple Files');

    await chooseFile('many.txt');

    expect(await within(await dialog()).findByText('many.txt - fertig')).toBeInTheDocument();
    i18n.addResource('en', 'storage-browser', 'upload.status.completed', 'completed');
  });
});

describe('deleting during a search when the search limit is reached', () => {
  const limited = () => Object.assign(new Error('429'), { response: { status: 429, data: { retryAfter: 1 } } });

  const search_ = async () => {
    await open({ names: ['same.txt'] });
    await serverSearch('sam');
    await latest('aaa/').answer(['same.txt', 'sample.txt', 'sam/']);
    service.deleteFile.mockResolvedValue(undefined);
    service.listFiles.mockRejectedValueOnce(limited());
  };
  const has = (name: string) => screen.queryAllByRole('button', { name }).length > 0;

  it.each([
    ['a file', 'Delete file same.txt', 'same.txt', 'Delete file'],
    ['a folder', 'Delete folder sam', 'sam', 'Delete folder'],
  ])('takes %s off the list at once, and loads the list again later', async (_label, button, typed, confirm) => {
    await search_();

    await press(button);
    await userEvent.type(within(await dialog()).getByRole('textbox'), typed);
    await inDialog(confirm);

    expect(await screen.findByText('This list may be out of date')).toBeInTheDocument();
    expect(has(button)).toBe(false);
    expect(has('Delete file sample.txt')).toBe(true);
    const before = requests.length;
    await asked(before + 1);
    expect(latest('aaa/').query).toBe('sam');
    await latest('aaa/').answer(['sample.txt', 'sam-new.txt']);
    expect(has('Delete file sam-new.txt')).toBe(true);
    expect(screen.queryByText('This list may be out of date')).not.toBeInTheDocument();
  });

  const deleteSame = async () => {
    await press('Delete file same.txt');
    await userEvent.type(within(await dialog()).getByRole('textbox'), 'same.txt');
    await inDialog('Delete file');
    expect(await screen.findByText('This list may be out of date')).toBeInTheDocument();
  };

  it.each([
    ['a character is typed and taken back', async () => void (await userEvent.type(search(), 'x{Backspace}'))],
    [
      'the mode is switched and back',
      async () => {
        const mode = screen.getByRole('combobox', { name: 'Search mode' });
        fireEvent.change(mode, { target: { value: 'startsWith' } });
        fireEvent.change(mode, { target: { value: 'contains' } });
      },
    ],
  ])('still says so, and loads the list, after %s', async (_label, act_) => {
    await search_();
    await deleteSame();
    const before = requests.length;

    await act_();

    expect(screen.getByText('This list may be out of date')).toBeInTheDocument();
    await asked(before + 1);
  });

  it('keeps the pages that "Load more" has added, without loading the list again', async () => {
    await open({ names: ['same.txt'] });
    await serverSearch('sam');
    await latest('aaa/').answer(['same.txt'], 'page-2');
    await userEvent.click(loadMore() as HTMLElement);
    await latest('aaa/').answer(['sample.txt']);
    service.deleteFile.mockResolvedValue(undefined);
    const before = requests.length;

    await press('Delete file same.txt');
    await userEvent.type(within(await dialog()).getByRole('textbox'), 'same.txt');
    await inDialog('Delete file');
    await waitFor(() => expect(has('Delete file same.txt')).toBe(false));

    expect(requests).toHaveLength(before);
    expect(has('Delete file sample.txt')).toBe(true);
  });

  it('takes the deleted selection off the list at once', async () => {
    await search_();

    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select file same.txt' })[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await userEvent.click(within(await dialog()).getByRole('checkbox'));
    await inDialog(/^delete/i);

    expect(await screen.findByText('This list may be out of date')).toBeInTheDocument();
    const deleted = service.deleteFile.mock.calls[0][1];
    const kept = deleted === 'same.txt' ? 'sample.txt' : 'same.txt';
    expect(has(`Delete file ${deleted}`)).toBe(false);
    expect(has(`Delete file ${kept}`)).toBe(true);
  });
});

describe('a bulk deletion that ends late', () => {
  it('takes only what it deleted out of the selection', async () => {
    await open({ names: ['one.txt', 'two.txt'] });
    const finish = held(service.deleteFile as never);
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select file one.txt' })[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await userEvent.click(within(await dialog()).getByRole('checkbox'));
    await inDialog(/^delete/i);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Select file two.txt' })[0]);

    await finish();
    await latest('aaa/').answer(['two.txt']);

    expect(screen.getAllByRole('checkbox', { name: 'Select file two.txt' })[0]).toBeChecked();
  });
});

describe('a list with a subfolder sent twice', () => {
  it('shows it once', async () => {
    await open({ names: ['sub/'], next: 'sub/' });

    await userEvent.click(loadMore() as HTMLElement);
    await latest('aaa/').answer(['sub/', 'next.txt']);

    // Once in the table and once in the cards
    expect(screen.getAllByRole('button', { name: 'Delete folder sub' })).toHaveLength(2);
  });
});

describe('a list that cannot be loaded', () => {
  it('is not said to be empty, and can be tried again', async () => {
    await open();
    await go(sub);

    await latest('aaa/sub/').fail();

    expect(screen.getByText('Could not load this list')).toBeInTheDocument();
    expect(screen.queryByText('This folder is empty')).not.toBeInTheDocument();
    await press('Try again');
    await latest('aaa/sub/').answer([]);
    expect(screen.getByText('This folder is empty')).toBeInTheDocument();
  });

  it('is not said to have no match, for a search', async () => {
    await open();
    await serverSearch('qqq');

    await latest('aaa/').fail();

    expect(screen.getByText('Could not load this list')).toBeInTheDocument();
    expect(screen.queryByText('No files match your search')).not.toBeInTheDocument();
  });
});

describe('a location that is not available', () => {
  it('is not said to have failed because the one before it did', async () => {
    await open();
    service.getLocations.mockResolvedValue({
      locations: [
        { id: 'aaa', name: 'aaa', type: 's3', available: true },
        { id: 'bbb', name: 'bbb', type: 's3', available: false },
      ],
      s3Status: { success: true },
      localStatus: { success: true },
    });
    cleanup();
    render(
      <MemoryRouter initialEntries={['/browse/aaa']}>
        <Navigator />
        <Routes>
          <Route path="/browse/:locationId?/:path?" element={<StorageBrowser />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(requestsFor('aaa/').length).toBeGreaterThan(1));
    await latest('aaa/').fail();
    expect(screen.getByText('Could not load this list')).toBeInTheDocument();

    await go('/browse/bbb');

    expect(screen.queryByText('Could not load this list')).not.toBeInTheDocument();
  });
});

describe('the description of the new folder field', () => {
  it('is only referred to when there is one', async () => {
    await open();
    await press('Create Folder');
    const field = within(await dialog()).getByRole('textbox');
    expect(field).not.toHaveAttribute('aria-describedby');

    await userEvent.type(field, '..');

    expect(field).toHaveAccessibleDescription(/cannot be used as folder names/);
  });
});

describe('a folder and a file of the same name', () => {
  it('are both shown, also across pages', async () => {
    await open({ names: ['twin/'], next: 'page-2' });

    await userEvent.click(loadMore() as HTMLElement);
    await latest('aaa/').answer(['twin']);

    // Once each in the table and once in the cards
    expect(screen.getAllByRole('button', { name: 'Delete folder twin' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Delete file twin' })).toHaveLength(2);
  });
});

it('keeps the selection when "Copy to" is given up', async () => {
  await open({ names: ['one.txt', 'two.txt'] });
  const box = () => screen.getAllByRole('checkbox', { name: 'Select file one.txt' })[0];
  await userEvent.click(box());
  await press('Copy to...');
  const before = requests.length;

  await press('Give up transfer');

  expect(box()).toBeChecked();
  expect(requests).toHaveLength(before);
});
