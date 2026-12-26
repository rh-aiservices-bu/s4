/** A refusal for too many attempts is not a wrong password */
import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider, useAuth } from '@app/components/AuthContext/AuthContext';
import apiClient from '@app/utils/apiClient';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: {
    get: jest.fn(() => Promise.resolve({ data: { authRequired: true, loginConfigured: true } })),
    post: jest.fn(),
  },
  setAuthToken: jest.fn(),
  getAuthToken: jest.fn(() => null),
  clearAuthToken: jest.fn(),
}));

const Attempt = () => {
  const { login, error } = useAuth();
  return (
    <button type="button" onClick={() => void login('a', 'b')}>
      {error ?? 'try'}
    </button>
  );
};

it.each([
  [401, 'invalidCredentials'],
  [429, 'tooManyAttempts'],
  [500, 'loginFailed'],
])('says after a %i what happened', async (status, problem) => {
  (apiClient.post as jest.Mock).mockRejectedValue({ response: { status } });
  render(
    <AuthProvider>
      <Attempt />
    </AuthProvider>,
  );
  await userEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('button', { name: problem })).toBeInTheDocument();
});
