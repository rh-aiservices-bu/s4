import { InitializeMiddleware } from '@smithy/types';
import { Readable } from 'stream';

/**
 * Takes over the body of an answer as soon as there is one. A body that fails while nothing
 * reads it, such as one cut off by a cancel while the destination is still being prepared,
 * would otherwise end the process. The error stays with the stream, so that whatever reads
 * it later still fails with it, a checksum mismatch included.
 */
export const listenToBody: InitializeMiddleware<any, any> = (next) => async (args) => {
  const result = await next(args);
  const body = (result.output as { Body?: unknown }).Body;
  if (body instanceof Readable) body.on('error', () => undefined);
  return result;
};
