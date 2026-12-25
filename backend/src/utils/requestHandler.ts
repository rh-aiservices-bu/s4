import { NodeHttpHandler } from '@aws-sdk/node-http-handler';
import { HttpProxyAgent } from 'http-proxy-agent';

/**
 * NodeHttpHandler with two corrections. Both change the request only after it is signed, and
 * neither touches what the signature covers.
 *
 * - IPv6: a URL writes the address in brackets, and this version of the handler passes them
 *   on to Node, which looks "[::1]" up as a host name. They stay in the Host header.
 * - HTTP proxy: for a request with "Expect: 100-continue", which the SDK sets on large
 *   bodies, http-proxy-agent sends the header block twice, and the second one reaches the
 *   server as the start of the body. The header is left out on such requests.
 */
export class S3RequestHandler extends NodeHttpHandler {
  private readonly viaHttpProxy: boolean;

  constructor(options: { httpAgent?: unknown; [option: string]: unknown }) {
    super(options as ConstructorParameters<typeof NodeHttpHandler>[0]);
    this.viaHttpProxy = options.httpAgent instanceof HttpProxyAgent;
  }

  handle(...[request, options]: Parameters<NodeHttpHandler['handle']>): ReturnType<NodeHttpHandler['handle']> {
    const { hostname } = request;
    const bracketed = hostname.startsWith('[') && hostname.endsWith(']');
    const dropExpect = this.viaHttpProxy && request.protocol === 'http:';
    if (!bracketed && !dropExpect) return super.handle(request, options);

    // A copy: the SDK may send the original again
    const copy = Object.assign(Object.create(Object.getPrototypeOf(request)), request, {
      ...(bracketed && { hostname: hostname.slice(1, -1) }),
      ...(dropExpect && {
        headers: Object.fromEntries(
          Object.entries(request.headers).filter(([name]) => name.toLowerCase() !== 'expect'),
        ),
      }),
    });
    return super.handle(copy, options);
  }
}
