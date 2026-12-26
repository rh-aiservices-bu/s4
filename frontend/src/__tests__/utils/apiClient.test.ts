import { AxiosError, InternalAxiosRequestConfig } from 'axios';
import apiClient from '@app/utils/apiClient';
import i18n from '../../i18n/config';

/** Make a request that the server answers with this error body */
const failWith = async (data: { error: string; message: string }): Promise<AxiosError> =>
  apiClient
    .get('/anything', {
      adapter: (config: InternalAxiosRequestConfig) =>
        Promise.reject(
          new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
            data: { ...data },
            status: 400,
            statusText: 'Bad Request',
            headers: {},
            config,
          }),
        ),
    })
    .then(
      () => Promise.reject(new Error('expected a failure')),
      (error: AxiosError) => error,
    );

describe('apiClient error messages', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('fr');
  });

  afterAll(async () => {
    await i18n.changeLanguage('en');
  });

  it('translates the refusal of a relative path segment', async () => {
    const error = await failWith({ error: 'RelativeObjectName', message: 'Object names "." and ".." are not valid.' });

    const translated = i18n.t('errors:validation.invalidObjectName');
    expect(translated).toContain('noms valides');
    expect(error.message).toBe(translated);
    expect(error.response?.data).toEqual({ error: 'RelativeObjectName', message: translated });
  });

  it('leaves the reason an S3 server gives for InvalidObjectName', async () => {
    const data = { error: 'InvalidObjectName', message: 'Reason from the server' };

    const error = await failWith(data);

    expect(error.message).toBe('Request failed');
    expect(error.response?.data).toEqual(data);
  });
});
