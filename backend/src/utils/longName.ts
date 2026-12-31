import { getS3Config, isLocalRgwEndpoint } from './config';

export const LONG_NAME_MESSAGE =
  'The storage could not store a name this long. Use shorter names or fewer folder levels. ' +
  'Spaces, most punctuation and letters outside a-z count several times.';

// The built-in engine stores a key as one file name, percent-encoded, of at most 255 bytes, and an
// upload in parts adds to that name. It answers a longer one with an error that says nothing
const MAX_SAFE_ENCODED_LENGTH = 200;

/** Whether this failure to store `key` is the built-in engine finding the name too long */
export const isNameTooLong = (error: unknown, key: string): boolean =>
  (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode === 500 &&
  encodeURIComponent(key).length > MAX_SAFE_ENCODED_LENGTH &&
  isLocalRgwEndpoint(getS3Config().endpoint);

/** For a copy or an import to "s3:bucket/key": says why, if the name was too long */
export const explainLongName =
  (destination: string) =>
  (error: unknown): never => {
    const key = destination.slice(destination.indexOf('/') + 1);
    if (destination.startsWith('s3:') && isNameTooLong(error, key)) throw new Error(LONG_NAME_MESSAGE);
    throw error;
  };
