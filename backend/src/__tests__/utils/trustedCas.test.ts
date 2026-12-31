/**
 * Certificates of a private authority, with real TLS connections on the loopback address:
 * direct, and through real proxies.
 */
import { execFileSync } from 'child_process';
import { X509Certificate } from 'crypto';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import { TunnelAgent } from '../../utils/httpsProxyAgent';
import { trustCaBundles } from '../../utils/trustedCas';

describe('CA bundles', () => {
  const defaults = tls.getCACertificates('default');
  const logger = { warn: jest.fn() };
  let dir: string;
  const servers: net.Server[] = [];

  const fingerprints = (pems: string[]) => new Set(pems.map((pem) => new X509Certificate(pem).fingerprint256));
  const file = (name: string) => path.join(dir, name);
  const openssl = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });

  const authority = (name: string) =>
    openssl(
      `req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=${name} -keyout ${name}.key -out ${name}.pem`.split(' '),
    );

  // Newer OpenSSL versions refuse a negative -days, so an expired certificate gets fixed dates,
  // which only `openssl ca` takes in every version. It needs a configuration and an index
  const signExpired = (name: string, signer: string) => {
    fs.writeFileSync(file('index.txt'), '');
    fs.writeFileSync(
      file('ca.cnf'),
      '[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nnew_certs_dir=.\nrand_serial=yes\ndefault_md=sha256\npolicy=p\n[p]\ncommonName=supplied\n',
    );
    openssl(
      `ca -batch -notext -config ca.cnf -in ${name}.csr -cert ${signer}.pem -keyfile ${signer}.key -startdate 20200101000000Z -enddate 20200102000000Z -extfile ${name}.ext -out ${name}.pem`.split(
        ' ',
      ),
    );
  };

  const certificate = (name: string, names: string, signer = 'ca', expired = false) => {
    fs.writeFileSync(file(`${name}.ext`), `subjectAltName=${names}\n`);
    openssl(`req -newkey rsa:2048 -nodes -subj /CN=${name} -keyout ${name}.key -out ${name}.csr`.split(' '));
    if (expired) {
      signExpired(name, signer);
    } else {
      openssl(
        `x509 -req -in ${name}.csr -CA ${signer}.pem -CAkey ${signer}.key -CAcreateserial -days 2 -extfile ${name}.ext -out ${name}.pem`.split(
          ' ',
        ),
      );
    }
    return { key: fs.readFileSync(file(`${name}.key`)), cert: fs.readFileSync(file(`${name}.pem`)) };
  };

  const listen = (server: net.Server) => {
    servers.push(server);
    return new Promise<number>((resolve) => server.listen(0, () => resolve((server.address() as AddressInfo).port)));
  };

  const sockets: net.Socket[] = [];
  const tunnel = (proxy: http.Server) =>
    proxy.on('connect', (req, client: net.Socket, head) => {
      const [host, port] = req.url!.split(':');
      const target = net.connect(Number(port), host, () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        target.write(head);
        client.pipe(target).pipe(client);
      });
      sockets.push(client, target);
      target.on('error', () => client.destroy());
      client.on('error', () => target.destroy());
    });

  // 'OK' or the code of the refusal
  const get = (port: number, agent?: https.Agent | TunnelAgent) =>
    new Promise((resolve) => {
      https
        .get({ host: '127.0.0.1', port, agent: agent ?? new https.Agent() }, (res) => {
          res.resume();
          resolve('OK');
        })
        .on('error', (error: NodeJS.ErrnoException) => resolve(error.code));
    });

  const cases: Record<string, { key: Buffer; cert: Buffer }> = {};
  const ports: Record<string, number> = {};
  const proxies: Record<string, string> = {};

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4-ca-'));
    authority('ca');
    authority('other');
    cases.good = certificate('good', 'IP:127.0.0.1');
    cases.unknown = certificate('unknown', 'IP:127.0.0.1', 'other');
    cases.wrong = certificate('wrong', 'IP:192.0.2.1');
    cases.expired = certificate('expired', 'IP:127.0.0.1', 'ca', true);
    for (const [name, pair] of Object.entries(cases)) {
      ports[name] = await listen(https.createServer(pair, (_req, res) => res.end()));
    }
    const plain = http.createServer();
    const secure = https.createServer(certificate('proxy', 'DNS:localhost'));
    tunnel(plain);
    tunnel(secure);
    proxies.http = `http://localhost:${await listen(plain)}`;
    proxies.https = `https://localhost:${await listen(secure)}`;

    const ca = fs.readFileSync(file('ca.pem'), 'utf-8');
    fs.writeFileSync(file('empty.crt'), '');
    fs.writeFileSync(
      file('bundle.crt'),
      `-----BEGIN CERTIFICATE-----\nbroken\n-----END CERTIFICATE-----\n${ca}-----BEGIN CERTIFICATE-----\ncut off`,
    );
  }, 30000);

  afterAll(() => {
    tls.setDefaultCACertificates(defaults);
    sockets.forEach((socket) => socket.destroy());
    servers.forEach((server) => {
      (server as http.Server).closeAllConnections();
      server.close();
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('changes nothing without a certificate to add', () => {
    const set = jest.spyOn(tls, 'setDefaultCACertificates');

    trustCaBundles(logger, [file('missing.crt'), file('empty.crt')]);

    expect(set).not.toHaveBeenCalled();
    expect(https.globalAgent.options.ca).toBeUndefined();
    set.mockRestore();
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['a DER certificate', () => new X509Certificate(fs.readFileSync(file('ca.pem'))).raw],
    [
      'a TRUSTED CERTIFICATE block',
      () => '-----BEGIN TRUSTED CERTIFICATE-----\nAA==\n-----END TRUSTED CERTIFICATE-----\n',
    ],
    ['other text', () => 'not a certificate'],
  ])('warns about a file that holds only %s', (_label, content) => {
    fs.writeFileSync(file('unusable.crt'), content());
    logger.warn.mockClear();

    trustCaBundles(logger, [file('unusable.crt')]);

    expect(logger.warn).toHaveBeenCalledWith({ path: file('unusable.crt') }, expect.stringContaining('PEM'));
  });

  // As with --use-openssl-ca, where SSL_CERT_FILE and SSL_CERT_DIR are not listed as defaults
  it('keeps the authorities of OpenSSL when Node.js does not list them as defaults', () => {
    const [bundled, extra, system] = [defaults[0], defaults[1], fs.readFileSync(file('other.pem'), 'utf-8')];
    jest.spyOn(tls, 'getCACertificates').mockImplementation((type) => {
      if (type === 'bundled') return [bundled];
      return type === 'system' ? [system] : [extra];
    });
    const set = jest.spyOn(tls, 'setDefaultCACertificates').mockImplementation(() => undefined);

    trustCaBundles(logger, [file('ca.pem')]);

    expect(set).toHaveBeenCalledWith([extra, system, fs.readFileSync(file('ca.pem'), 'utf-8').trim()]);
  });

  it('refuses the private authority until its bundle is loaded', async () => {
    expect(await get(ports.good)).toBe('UNABLE_TO_VERIFY_LEAF_SIGNATURE');

    trustCaBundles(logger, [file('missing.crt'), file('empty.crt'), file('bundle.crt')]);

    expect(logger.warn).toHaveBeenCalledWith({ path: file('bundle.crt'), broken: 2 }, expect.any(String));
    // Every authority trusted before, and the private one
    const trusted = fingerprints(tls.getCACertificates('default'));
    expect([...fingerprints(defaults)].filter((print) => !trusted.has(print))).toEqual([]);
    expect(trusted.size).toBe(fingerprints(defaults).size + 1);
  });

  it.each([
    ['good', 'OK'],
    ['unknown', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
    ['wrong', 'ERR_TLS_CERT_ALTNAME_INVALID'],
    ['expired', 'CERT_HAS_EXPIRED'],
  ])('answers a %s certificate with %s, directly and through proxies', async (name, expected) => {
    expect(await get(ports[name])).toBe(expected);
    expect(await get(ports[name], new TunnelAgent(proxies.http))).toBe(expected);
    expect(await get(ports[name], new TunnelAgent(proxies.https))).toBe(expected);
  });
});
