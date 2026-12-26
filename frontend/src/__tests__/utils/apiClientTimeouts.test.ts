/** A server that does not answer must not leave the page with a spinner for good */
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
  it.each(['/auth/info', '/auth/me', '/buckets', '/local/locations'])('has one for %s', async (url) => {
    expect(await timeoutOf('get', url)).toBe(20000);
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
