/**
 * S3 endpoints written with an IPv6 address. The machine that runs the tests may have no
 * IPv6, so what Node is asked to connect to is checked, not the connection itself.
 */
import http from 'http';
import { ListBucketsCommand } from '@aws-sdk/client-s3';
import { getS3Config, updateS3Config } from '../../utils/config';

describe('IPv6 S3 endpoint', () => {
  it('connects to the address without its brackets, and signs the host with them', async () => {
    const sent: http.RequestOptions[] = [];
    const request = jest.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions) => {
      sent.push(options);
      throw new Error('not sent');
    }) as never);
    updateS3Config('key', 'secret', 'us-east-1', 'http://[::1]:7480', '');

    await expect(getS3Config().s3Client.send(new ListBucketsCommand({}))).rejects.toThrow('not sent');

    expect(sent[0].host).toBe('::1');
    expect((sent[0].headers as Record<string, string>).host).toBe('[::1]:7480');
    request.mockRestore();
  });
});
