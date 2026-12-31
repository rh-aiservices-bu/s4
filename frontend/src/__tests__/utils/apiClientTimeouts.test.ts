/** A server that does not answer must not leave the page with a spinner for good */
import { AxiosError } from 'axios';
import apiClient from '@app/utils/apiClient';

const timeoutOf = async (method: 'get' | 'post', url: string) => {
  const response = await apiClient.request({
    method,
    url,
    adapter: async (config) => ({ data: config.timeout, status: 200, statusText: 'OK', headers: {}, config }),
  });
  return response.data;
};

describe('time limits', () => {
  it.each([
    ['/auth/info', 20000],
    ['/auth/me', 20000],
    ['/buckets', 60000],
    ['/local/locations', 60000],
  ])('has one for %s', async (url, limit) => {
    expect(await timeoutOf('get', url)).toBe(limit);
  });

  it('says in words that no answer came', async () => {
    const failure = apiClient.get('/buckets', {
      adapter: async (config) => Promise.reject(new AxiosError('timeout of 60000ms exceeded', 'ECONNABORTED', config)),
    });
    await expect(failure).rejects.toThrow('The server did not answer within 60 seconds.');
  });

  it.each([
    ['get', '/objects/b1'],
    ['get', '/objects/download/b1/a2V5'],
    ['get', '/local/files/local-0/'],
    ['post', '/buckets'],
  ] as const)('has none for %s %s', async (method, url) => {
    expect(await timeoutOf(method, url)).toBe(0);
  });
});
