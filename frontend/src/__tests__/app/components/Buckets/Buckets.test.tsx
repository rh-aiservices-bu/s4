import * as React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AxiosError, AxiosResponse } from 'axios';
import Buckets from '@app/components/Buckets/Buckets';
import apiClient from '@app/utils/apiClient';
import { storageService } from '@app/services/storageService';
import Emitter from '@app/utils/emitter';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), delete: jest.fn() },
}));

jest.mock('@app/services/storageService', () => ({
  storageService: { getLocations: jest.fn() },
}));

jest.mock('@app/utils/emitter', () => ({
  __esModule: true,
  default: { emit: jest.fn(), on: jest.fn(() => jest.fn()), off: jest.fn() },
}));

const mockedGetLocations = storageService.getLocations as jest.Mock;
const mockedApiGet = apiClient.get as jest.Mock;
const mockedApiDelete = apiClient.delete as jest.Mock;

const axiosError = (data: { error: string; message: string }) =>
  new AxiosError(data.message, 'ERR_BAD_REQUEST', undefined, undefined, {
    data,
    status: 409,
    statusText: 'Conflict',
    headers: {},
    config: {},
  } as AxiosResponse);

const deleteBucket = async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <Buckets />
    </MemoryRouter>,
  );

  const table = await screen.findByRole('region', { name: 'Storage locations list table' });
  await user.click(await within(table).findByRole('button', { name: 'Delete bucket: notempty-bucket' }));

  const input = document.getElementById('delete-modal-input') as HTMLInputElement;
  await user.type(input, 'notempty-bucket');
  await user.click(screen.getByRole('button', { name: 'Delete bucket' }));
};

describe('Buckets - delete error handling', () => {
  beforeEach(() => {
    mockedGetLocations.mockResolvedValue({
      locations: [{ id: 'notempty-bucket', name: 'notempty-bucket', type: 's3', available: true }],
      s3Status: { success: true },
      localStatus: { success: true },
    });
    mockedApiGet.mockResolvedValue({
      data: {
        owner: { DisplayName: 'owner', ID: 'owner-id' },
        buckets: [{ Name: 'notempty-bucket', CreationDate: '2026-01-01T00:00:00.000Z' }],
      },
    });
  });

  it('shows the friendly message when the bucket is not empty', async () => {
    mockedApiDelete.mockRejectedValue(axiosError({ error: 'BucketNotEmpty', message: 'UnknownError' }));

    await deleteBucket();

    await waitFor(() =>
      expect(Emitter.emit).toHaveBeenCalledWith('notification', {
        variant: 'danger',
        title: 'Bucket not empty',
        description: 'The bucket still contains objects. Empty it before deleting.',
      }),
    );
  });

  it('keeps the raw error for other failures', async () => {
    mockedApiDelete.mockRejectedValue(axiosError({ error: 'NoSuchBucket', message: 'nope' }));

    await deleteBucket();

    await waitFor(() =>
      expect(Emitter.emit).toHaveBeenCalledWith('notification', {
        variant: 'danger',
        title: 'NoSuchBucket',
        description: 'nope',
      }),
    );
  });
});
