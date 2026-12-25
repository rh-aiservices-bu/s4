import { ClientRequest } from 'http';
import { isIP } from 'net';
import { checkServerIdentity } from 'tls';
import { HttpsProxyAgent } from 'https-proxy-agent';

/**
 * HttpsProxyAgent that checks the certificate of a server given as an IP address against that
 * address. The plain agent gives TLS no name for such a server, so Node compares the
 * certificate with the name of the proxy. The check itself stays Node's own.
 */
export class TunnelAgent extends HttpsProxyAgent<string> {
  connect(
    req: ClientRequest,
    opts: Parameters<HttpsProxyAgent<string>['connect']>[1],
  ): ReturnType<HttpsProxyAgent<string>['connect']> {
    const host = opts.host?.replace(/^\[(.*)\]$/, '$1');
    if (host && isIP(host)) {
      Object.assign(opts, {
        host,
        checkServerIdentity: (_name: string, cert: Parameters<typeof checkServerIdentity>[1]) =>
          checkServerIdentity(host, cert),
      });
    }
    return super.connect(req, opts);
  }
}
