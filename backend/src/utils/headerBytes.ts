/**
 * The SDK signs a header value as UTF-8, while Node sends it byte by byte (Latin-1): outside ASCII the signature
 * then does not match what arrives. This middleware sends the bytes that were signed.
 */
export const sendHeadersAsBytes =
  <Args extends { request?: unknown }, Result>(next: (args: Args) => Promise<Result>) =>
  (args: Args): Promise<Result> => {
    const headers = (args.request as { headers?: Record<string, string> } | undefined)?.headers ?? {};
    let changed = false;
    for (const [name, value] of Object.entries(headers)) {
      // eslint-disable-next-line no-control-regex
      if (name.toLowerCase() === 'authorization' || !/[^\x00-\x7f]/.test(value)) continue;
      // eslint-disable-next-line no-restricted-syntax -- bytes, not an error
      let sent = Buffer.from(value, 'utf8').toString('latin1');
      // Node itself decodes this one header once more when there is a body with a length
      if (name.toLowerCase() === 'content-disposition' && Number(headers['content-length']) > 0) {
        // eslint-disable-next-line no-restricted-syntax -- bytes, not an error
        sent = Buffer.from(sent, 'utf8').toString('latin1');
      }
      headers[name] = sent;
      changed = true;
    }
    // With "Expect", Node sends the headers on their own and as UTF-8, which would encode them twice
    if (changed) {
      delete headers.Expect;
      delete headers.expect;
    }
    return next(args);
  };
