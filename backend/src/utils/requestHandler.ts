import { NodeHttpHandler } from '@aws-sdk/node-http-handler';

/**
 * NodeHttpHandler that can reach an IPv6 address. A URL writes it in brackets, and this
 * version of the handler passes them on to Node, which looks "[::1]" up as a host name.
 * The request is already signed, with the brackets in its Host header as they belong.
 */
export class S3RequestHandler extends NodeHttpHandler {
  handle(...[request, options]: Parameters<NodeHttpHandler['handle']>): ReturnType<NodeHttpHandler['handle']> {
    const { hostname } = request;
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
      // A copy: the SDK may send the original again
      const copy = Object.assign(Object.create(Object.getPrototypeOf(request)), request, {
        hostname: hostname.slice(1, -1),
      });
      return super.handle(copy, options);
    }
    return super.handle(request, options);
  }
}
