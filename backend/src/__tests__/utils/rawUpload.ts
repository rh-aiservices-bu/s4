import { randomBytes } from 'crypto';
import net from 'net';

/**
 * Uploads a file the way a client does that looks at the answer only after it has sent
 * everything: it pauses the socket until the last byte is written.
 *
 * @returns The status code, or 0 if the server never took the whole body or never answered
 */
export const sendThenRead = (port: number, url: string, size: number): Promise<number> => {
  const head =
    '--b\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n';
  const body = Buffer.concat([Buffer.from(head), randomBytes(size), Buffer.from('\r\n--b--\r\n')]);

  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const done = (status: number) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(status);
    };
    const timer = setTimeout(() => done(0), 10000);
    socket.on('error', () => done(0));
    socket.pause();
    socket.write(
      `POST ${url} HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=b\r\n` +
        `Content-Length: ${body.length}\r\n\r\n`,
    );
    socket.write(body, () => {
      socket.once('data', (data) => done(Number(data.toString().split(' ')[1])));
      socket.resume();
    });
  });
};
