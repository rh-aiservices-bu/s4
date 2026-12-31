import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '@app/components/AuthContext/AuthContext';
import { AuthGate } from '@app/components/AuthGate/AuthGate';
import apiClient from '@app/utils/apiClient';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  getAuthToken: () => null,
}));

it('says that no login is configured, and sends none', async () => {
  (apiClient.get as jest.Mock).mockResolvedValue({
    data: { authMode: 'simple', authRequired: true, loginConfigured: false },
  });
  render(
    <MemoryRouter>
      <AuthProvider>
        <AuthGate>the application</AuthGate>
      </AuthProvider>
    </MemoryRouter>,
  );

  expect(await screen.findByText(/No login is configured on this server/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Log in' })).toBeDisabled();
  await userEvent.type(screen.getByRole('textbox', { name: /Username/ }), 'admin{Enter}');
  expect(apiClient.post).not.toHaveBeenCalled();
  expect(apiClient.get).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('the application')).not.toBeInTheDocument();
});
