/** A list of storage locations that could not be loaded is not taken for an empty or a complete one */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import StorageRouteGuard from '@app/components/StorageRouteGuard/StorageRouteGuard';
import { storageService } from '@app/services/storageService';
import apiClient from '@app/utils/apiClient';
import { notifyWarning } from '@app/utils/notifications';

jest.mock('@app/utils/apiClient', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('@app/utils/notifications', () => ({
  notifyError: jest.fn(),
  notifyInfo: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));

const get = apiClient.get as jest.Mock;
const Address = () => <output data-testid="address">{useLocation().pathname}</output>;

const failed = Object.assign(new Error('Request failed'), {
  response: { status: 500, data: { message: 'The engine does not answer' } },
});

/** Fails the listed requests until restore() is called */
const serve = (failing: string[], localLocations = [{ id: 'local-0', name: 'Data', available: true }]) => {
  const failures = new Set(failing);
  get.mockImplementation((url: string) => {
    if (failures.has(url)) return Promise.reject(failed);
    if (url === '/buckets') return Promise.resolve({ data: { buckets: [{ Name: 'x' }] } });
    if (url === '/local/locations') return Promise.resolve({ data: { locations: localLocations } });
    return Promise.resolve({ data: { objects: [{ Key: 'a.txt', Size: 1 }] } });
  });
  return () => failures.clear();
};

const open = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Address />
      <Routes>
        <Route path="/browse/:locationId?/:path?" element={<StorageRouteGuard />} />
        <Route path="/buckets" element={<div>buckets page</div>} />
      </Routes>
    </MemoryRouter>,
  );

describe('Storage browser with a list of locations that failed to load', () => {
  beforeEach(() => storageService.clearLocations());

  it.each([
    ['/browse/x', ['/buckets']],
    ['/browse', ['/buckets']],
    ['/browse/x', ['/buckets', '/local/locations']],
  ])('stays at %s and offers to try again (%s)', async (path, failing) => {
    const restore = serve(failing);
    open(path);

    expect(await screen.findAllByText(/The engine does not answer/, undefined, { timeout: 3000 })).toHaveLength(
      failing.length,
    );
    expect(screen.getByTestId('address')).toHaveTextContent(new RegExp(`^${path}$`));
    expect(notifyWarning).not.toHaveBeenCalledWith('Location Not Found', expect.anything());

    restore();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect((await screen.findAllByRole('button', { name: 'Delete file a.txt' })).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/browse/x'));
    expect(screen.queryByText(/The engine does not answer/)).not.toBeInTheDocument();
  });

  it('does not keep a failed load as the list', async () => {
    const restore = serve(['/buckets']);
    expect((await storageService.getLocations()).locations.map((l) => l.id)).toEqual(['local-0']);
    restore();
    expect((await storageService.getLocations()).locations.map((l) => l.id)).toEqual(['x', 'local-0']);
  });
});
