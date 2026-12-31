/** Nothing is opened, and no login is asked for, before the server has said which it is */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { AuthProvider } from '@app/components/AuthContext/AuthContext';
import { AuthGate } from '@app/components/AuthGate/AuthGate';
import apiClient from '@app/utils/apiClient';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  getAuthToken: jest.fn(() => null),
  setAuthToken: jest.fn(),
  clearAuthToken: jest.fn(),
}));

const get = apiClient.get as jest.Mock;
const post = apiClient.post as jest.Mock;
const App = () => <p>the app at {useLocation().pathname}</p>;
const open = (path = '/settings') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <AuthGate>
          <App />
        </AuthGate>
      </AuthProvider>
    </MemoryRouter>,
  );
const off = { data: { authMode: 'none', authRequired: false } };

describe('AuthGate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.useRealTimers());

  it('says that the server is unreachable, and asks again a few times by itself', async () => {
    jest.useFakeTimers();
    get.mockRejectedValue(new Error('Network Error'));
    open();
    const pass = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
    await pass(0);

    expect(screen.getByText('The server cannot be reached')).toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    for (const delay of [2000, 4000, 8000]) await pass(delay);
    expect(get).toHaveBeenCalledTimes(4);
    await pass(60000);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('opens the app on "Try again" once the server answers', async () => {
    get.mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(off);
    open();

    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('the app at /settings')).toBeInTheDocument();
  });

  it('does not take another answer for "no login required"', async () => {
    get.mockResolvedValue({ data: '<html>Bad gateway</html>' });
    open();
    expect(await screen.findByText('The server cannot be reached')).toBeInTheDocument();
  });

  it('shows the page that was asked for after the login', async () => {
    get.mockResolvedValue({ data: { authMode: 'simple', authRequired: true } });
    post.mockResolvedValue({ data: { token: 't', user: { id: 'a', username: 'a', roles: [] } } });
    open('/settings');

    await userEvent.type(await screen.findByLabelText(/username/i), 'a');
    await userEvent.type(screen.getByLabelText(/password/i, { selector: 'input' }), 'b');
    await userEvent.click(screen.getByRole('button', { name: /log in/i }));

    await waitFor(() => expect(screen.getByText('the app at /settings')).toBeInTheDocument());
  });
});
