import { NodeHttpHandler } from '@aws-sdk/node-http-handler';
import { finished, Readable } from 'stream';

/**
 * NodeHttpHandler with three corrections. They change the request only after it is signed,
 * and none touches what the signature covers.
 *
 * - IPv6: a URL writes the address in brackets, and this version of the handler passes them
 *   on to Node, which looks "[::1]" up as a host name. They stay in the Host header.
 * - "Expect: 100-continue", which the SDK sets on large bodies, is left out. This version
 *   holds a final answer that comes instead of "100 Continue", such as a refusal or "503
 *   Slow Down", until the request times out. Through an HTTP proxy the header also goes
 *   out twice, and the second copy reaches the server as the start of the body.
 * - Abort: this version keeps one listener per signal, so that of the requests that share
 *   a signal only the last would be aborted. Each request gets a signal of its own.
 */
export class S3RequestHandler extends NodeHttpHandler {
  constructor(options: { [option: string]: unknown }) {
    super(options as ConstructorParameters<typeof NodeHttpHandler>[0]);
  }

  handle(...[request, options]: Parameters<NodeHttpHandler['handle']>): ReturnType<NodeHttpHandler['handle']> {
    const { hostname } = request;
    const bracketed = hostname.startsWith('[') && hostname.endsWith(']');

    // A copy: the SDK may send the original again
    const copy = Object.assign(Object.create(Object.getPrototypeOf(request)), request, {
      ...(bracketed && { hostname: hostname.slice(1, -1) }),
      headers: Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.toLowerCase() !== 'expect')),
    });

    const signal = options?.abortSignal as AbortSignal | undefined;
    if (!signal) return super.handle(copy, options);

    const own = { aborted: signal.aborted, onabort: null as (() => void) | null };
    const forward = () => {
      own.aborted = true;
      own.onabort?.();
    };
    signal.addEventListener('abort', forward, { once: true });
    // Kept while the answer is being read, which a cancel cuts off too
    const release = () => signal.removeEventListener('abort', forward);
    return super.handle(copy, { ...options, abortSignal: own }).then(
      (result) => {
        finished(result.response.body as Readable, release);
        return result;
      },
      (error) => {
        release();
        throw error;
      },
    );
  }
}
