import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Settings from '@app/components/Settings/Settings';
import apiClient from '@app/utils/apiClient';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), put: jest.fn(), post: jest.fn() },
}));

jest.mock('@app/utils/emitter', () => ({
  __esModule: true,
  default: { emit: jest.fn() },
}));

jest.mock('@app/services/storageService', () => ({
  storageService: { refreshLocations: jest.fn(() => Promise.resolve()) },
}));

const R = '***REDACTED***';
const mockGet = apiClient.get as jest.Mock;
const mockPut = apiClient.put as jest.Mock;
const mockPost = apiClient.post as jest.Mock;

let hfToken: string;
let httpProxy: string;

beforeEach(() => {
  hfToken = R;
  httpProxy = `http://alice:${R}@proxy:8080`;
  mockGet.mockImplementation((url: string) => {
    const data: Record<string, unknown> = {
      '/settings/s3': {
        settings: {
          accessKeyId: 'key',
          secretAccessKey: R,
          region: 'us-east-1',
          endpoint: 'http://localhost:7480',
          defaultBucket: '',
        },
      },
      '/settings/huggingface': { settings: { hfToken } },
      '/settings/proxy': { settings: { httpProxy, httpsProxy: '' } },
    };
    return Promise.resolve({ data: data[url] ?? {} });
  });
  mockPut.mockResolvedValue({ data: {} });
  mockPost.mockResolvedValue({ data: { accessTokenDisplayName: 'name' } });
});

const openTab = async (name: RegExp) => {
  const user = userEvent.setup();
  render(<Settings />);
  await user.click(screen.getByRole('tab', { name }));
  return user;
};

// Hidden tabs stay in the page, so fields are looked up by id
const field = async (id: string) => {
  await waitFor(() => expect(document.getElementById(id)).not.toBeNull());
  return document.getElementById(id) as HTMLInputElement;
};

describe('Settings secrets', () => {
  it('leaves a saved S3 secret out of the field and sends the placeholder', async () => {
    const user = userEvent.setup();
    render(<Settings />);
    const input = await field('secretAccessKey');
    expect(input).toHaveValue('');
    expect(input.placeholder).not.toBe('');
    expect(screen.queryByRole('button', { name: /show secret key|s3\.secretKey\.show/i })).toBeNull();

    await user.click(screen.getByRole('button', { name: /test connection|s3\.test/i }));
    expect(mockPost).toHaveBeenCalledWith('/settings/test-s3', expect.objectContaining({ secretAccessKey: R }));

    // Typing and then emptying the field keeps the saved secret
    await user.type(input, 'x');
    await user.clear(input);
    await user.click(screen.getByRole('button', { name: /save s3|s3\.save/i }));
    expect(mockPut).toHaveBeenCalledWith('/settings/s3', expect.objectContaining({ secretAccessKey: R }));
  });

  it('saves a typed token and then drops it from the page', async () => {
    const user = await openTab(/huggingface/i);
    const input = await field('hfToken');
    await user.type(input, 'hf_new');
    expect(input).toHaveValue('hf_new');
    await user.click(screen.getByRole('button', { name: /save huggingface|huggingface\.save/i }));

    expect(mockPut).toHaveBeenCalledWith('/settings/huggingface', { hfToken: 'hf_new' });
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it('locks the form while saving without moving the focus', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mockPut.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const user = await openTab(/huggingface/i);
    const input = await field('hfToken');
    await user.type(input, 'hf_new');
    const save = screen.getByRole('button', { name: /save huggingface|huggingface\.save/i });
    await user.click(save);

    expect(input).toHaveAttribute('readonly');
    expect(input).toBeEnabled();
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).toHaveFocus();
    // Neither a second click nor Enter in the field saves again
    await user.click(save);
    await user.type(input, 'more{Enter}');
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('hf_new');

    save.focus();
    finish({ data: {} });
    await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
    // Nothing left to save: the button stays unavailable, and keeps the focus
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  it('describes the secret field with its helper texts', async () => {
    render(<Settings />);
    const input = await field('secretAccessKey');
    const ids = (input.getAttribute('aria-describedby') ?? '').split(' ');
    expect(ids).toEqual(['secretAccessKey-helper', 'secretAccessKey-status']);
    ids.forEach((id) => expect(document.getElementById(id)).not.toBeNull());
  });

  it('removes a saved token only on request', async () => {
    const user = await openTab(/huggingface/i);
    await field('hfToken');
    await user.click(screen.getByRole('button', { name: /remove saved token|secret\.remove$/i }));
    await user.click(screen.getByRole('button', { name: /save huggingface|huggingface\.save/i }));

    expect(mockPut).toHaveBeenCalledWith('/settings/huggingface', { hfToken: '' });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /remove saved token|secret\.remove$/i })).toBeNull(),
    );
  });

  it('offers no removal when no token is saved', async () => {
    hfToken = '';
    await openTab(/huggingface/i);
    expect((await field('hfToken')).placeholder).toBe('');
    expect(screen.queryByRole('button', { name: /remove saved token|secret\.remove$/i })).toBeNull();
  });

  it('sends a masked proxy URL back unchanged and reloads it after saving', async () => {
    const user = await openTab(/proxy/i);
    const https = await field('httpsProxy');
    const http = await field('httpProxy');
    expect(http).toHaveValue(httpProxy);

    await user.type(https, 'http://bob:typed@other:1');
    httpProxy = `http://alice:${R}@proxy:8080`;
    await user.click(screen.getByRole('button', { name: /save proxy|proxy\.save$/i }));

    expect(mockPut).toHaveBeenCalledWith('/settings/proxy', {
      httpProxy,
      httpsProxy: 'http://bob:typed@other:1',
    });
    // The mocked reload has no HTTPS proxy, so the typed value is replaced by it
    await waitFor(() => expect(https).toHaveValue(''));
  });
});

describe('Settings that could not be loaded', () => {
  it('says that loading failed, and cannot save a value that was never loaded', async () => {
    mockGet.mockRejectedValue(new Error('network down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    render(<Settings />);

    const emit = jest.requireMock('@app/utils/emitter').default.emit as jest.Mock;
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(5));
    for (const [, notification] of emit.mock.calls) {
      expect(notification.title).toBe('Settings could not be loaded');
    }
    await userEvent.click(screen.getByRole('tab', { name: /concurrent|transfer/i }));
    expect(screen.getByRole('button', { name: /save concurrency|save max|save transfer/i })).toBeDisabled();
  });
});
