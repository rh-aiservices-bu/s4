/**
 * The body of an object can fail while nothing reads it yet, as when the destination is
 * still being prepared. That must not end the process, and whoever reads the body
 * afterwards must still be told.
 */
import http from 'http';
import { AddressInfo } from 'net';
import { PassThrough, Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getS3Config, updateS3Config } from '../../utils/config';
import { destroyOnAbort } from '../../utils/transferWrites';

describe('an object body that fails before it is read', () => {
  let server: http.Server;
  let cut: boolean;

  beforeAll(async () => {
    server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-length': '7', 'x-amz-checksum-crc32': 'AAAAAA==' });
      if (!cut) return response.end('weights');
      response.write('wei');
      setTimeout(() => response.socket?.destroy(), 20);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    updateS3Config('key', 'secret', 'us-east-1', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, '');
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const get = async () =>
    (await getS3Config().s3Client.send(new GetObjectCommand({ Bucket: 'bucket', Key: 'key' }))).Body as Readable;
  const later = () => new Promise((resolve) => setTimeout(resolve, 100));

  it('still fails the reader when the connection was lost', async () => {
    cut = true;
    const body = await get();
    await later();

    await expect(pipeline(body, new PassThrough().resume())).rejects.toThrow();
  });

  it('still fails the reader on a checksum mismatch', async () => {
    cut = false;
    const body = await get();

    await expect(pipeline(body, new PassThrough().resume())).rejects.toThrow('Checksum mismatch');
  });

  it('can be destroyed by a cancel', async () => {
    const stream = new PassThrough();
    const cancellation = new AbortController();
    destroyOnAbort(cancellation.signal, stream);

    cancellation.abort();
    await later();

    expect(stream.destroyed).toBe(true);
  });
});
