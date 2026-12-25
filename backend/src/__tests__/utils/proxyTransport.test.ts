/**
 * S3 requests through a proxy, with a real proxy and a real server on the loopback address.
 * The application never proxies loopback itself, so the handler and agent are built here.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { TunnelAgent } from '../../utils/httpsProxyAgent';

const listen = (server: net.Server) =>
  new Promise<number>((resolve) => server.listen(0, () => resolve((server.address() as AddressInfo).port)));

describe('an HTTPS server given by address, through a proxy', () => {
  let dir: string;
  let proxy: http.Server;
  let proxyPort: number;

  // A self-signed certificate for the given names
  const certificate = (name: string, names: string) => {
    const [key, cert] = [path.join(dir, `${name}.key`), path.join(dir, `${name}.pem`)];
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${name}`].concat([
        '-addext',
        `subjectAltName=${names}`,
        '-keyout',
        key,
        '-out',
        cert,
      ]),
      { stdio: 'ignore' },
    );
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  };

  const get = async (pair: { key: Buffer; cert: Buffer }) => {
    const server = https.createServer(pair, (_req, res) => res.end('ok'));
    const port = await listen(server);
    // The proxy is given by name, the server by address
    const agent = new TunnelAgent(`http://localhost:${proxyPort}`);
    try {
      return await new Promise((resolve, reject) => {
        https
          .get({ host: '127.0.0.1', port, agent, ca: pair.cert }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .on('error', reject);
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4-tls-'));
    proxy = http.createServer();
    proxy.on('connect', (req, client, head) => {
      const [host, port] = req.url!.split(':');
      const server = net.connect(Number(port), host, () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        server.write(head);
        client.pipe(server).pipe(client);
      });
      server.on('error', () => client.destroy());
      client.on('error', () => server.destroy());
    });
    proxyPort = await listen(proxy);
  });

  afterAll(() => {
    proxy.closeAllConnections();
    proxy.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a certificate for that address', async () => {
    expect(await get(certificate('good', 'IP:127.0.0.1'))).toBe(200);
  });

  it.each([
    ['another address', 'IP:192.0.2.1'],
    ['the name of the proxy', 'DNS:localhost'],
  ])('refuses a certificate for %s', async (_label, names) => {
    await expect(get(certificate('wrong', names))).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  });
});
