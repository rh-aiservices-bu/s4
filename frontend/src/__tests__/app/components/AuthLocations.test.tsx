/** The next user may see other storage locations: none are kept when a session ends */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider, useAuth } from '@app/components/AuthContext/AuthContext';
import { storageService } from '@app/services/storageService';
import Emitter from '@app/utils/emitter';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: {
    get: jest.fn(() => Promise.resolve({ data: { authMode: 'none', authRequired: false } })),
    post: jest.fn(() => Promise.resolve({ data: {} })),
  },
  clearAuthToken: jest.fn(),
  getAuthToken: jest.fn(),
  setAuthToken: jest.fn(),
}));
jest.mock('@app/utils/notifications', () => ({ notifySuccess: jest.fn() }));

const Logout = () => <button onClick={useAuth().logout}>leave</button>;

it('forgets the storage locations on logout and when the session has expired', async () => {
  const clear = jest.spyOn(storageService, 'clearLocations');
  render(
    <AuthProvider>
      <Logout />
    </AuthProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'leave' }));
  expect(clear).toHaveBeenCalledTimes(1);
  act(() => Emitter.emit('auth:unauthorized', { message: 'expired' }));
  expect(clear).toHaveBeenCalledTimes(2);
});
