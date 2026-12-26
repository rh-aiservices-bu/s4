/**
 * What a copy between buckets takes along from the source object besides its bytes: the headers that describe it,
 * its user metadata and its tags. None of these ever makes a copy fail.
 */
import {
  GetObjectCommandOutput,
  GetObjectTaggingCommand,
  PutObjectCommandInput,
  PutObjectTaggingCommand,
  S3Client,
  Tag,
} from '@aws-sdk/client-s3';
import { getS3Config } from './config';
import { sanitizeError } from './errorLogging';
import { createLogger } from './logger';

const logger = createLogger(undefined, '[Copy]');

const TAG_TIMEOUT_MS = 5000;

/** What one job has found out, so that it says each thing once */
export interface CopyNotes {
  said: Set<string>;
  slowTagAnswers: number;
  noTags: boolean;
}

export const newCopyNotes = (): CopyNotes => ({ said: new Set(), slowTagAnswers: 0, noTags: false });

function warnOnce(notes: CopyNotes, about: string, details: object, message: string): void {
  if (notes.said.has(about)) return;
  notes.said.add(about);
  logger.warn(details, `${message} (said once for this transfer)`);
}

/**
 * The value to hand to the SDK, so that the bytes of the source are sent, or undefined if that cannot be done.
 * Node reads a header byte by byte (as Latin-1), but the SDK signs the text as UTF-8 (and sendHeadersAsBytes
 * sends what was signed). So the bytes have to be UTF-8, and free of what the signer or Node would refuse or
 * change: control characters, and white space other than the space.
 */
export function sendableValue(received: string): string | undefined {
  const bytes = Buffer.from(received, 'latin1');
  // eslint-disable-next-line no-restricted-syntax -- bytes, not an error
  const text = bytes.toString('utf8');
  // eslint-disable-next-line no-control-regex
  if (!Buffer.from(text, 'utf8').equals(bytes) || /[\x00-\x1f\x7f]|[^\S ]/.test(text)) return undefined;
  return text;
}

const HEADERS = ['ContentType', 'ContentDisposition', 'ContentEncoding', 'ContentLanguage', 'CacheControl'] as const;

/** The upload parameters that keep what the source object says about itself */
export function keptHeaders(
  source: GetObjectCommandOutput,
  notes: CopyNotes,
  key: string,
): Partial<PutObjectCommandInput> {
  const left: string[] = [];
  const keep = (name: string, value: string | undefined) => {
    if (value === undefined) return undefined;
    const text = sendableValue(value);
    if (text === undefined) left.push(name);
    return text;
  };

  const headers: Partial<Record<(typeof HEADERS)[number], string>> = {};
  for (const name of HEADERS) headers[name] = keep(name, source[name]);

  const metadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(source.Metadata ?? {})) {
    const text = keep(`x-amz-meta-${name}`, value);
    if (text !== undefined) metadata[name] = text;
  }

  let expires: Date | undefined;
  if (source.ExpiresString) {
    const date = new Date(source.ExpiresString);
    // Without a time of day it is no HTTP date, and Date would make one of "0" or "-1"
    if (!/\d\d:\d\d/.test(source.ExpiresString) || Number.isNaN(date.getTime())) left.push('Expires');
    else expires = date;
  }

  if (left.length > 0) {
    warnOnce(notes, 'headers', { key, left }, 'Copied without values that cannot be sent as they are');
  }
  return { ...headers, Expires: expires, Metadata: metadata };
}

// Services that have been seen to say how many tags an object has: no number then means none
const countingClients = new WeakSet<S3Client>();

/**
 * One attempt with a short time limit, on a client of its own: a service that does not answer about tags must not
 * hold up the copies.
 */
async function tagRequest<T>(
  notes: CopyNotes,
  key: string,
  abortSignal: AbortSignal,
  request: (client: S3Client, signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const { s3Client, taggingClient } = getS3Config();
  const limit = new AbortController();
  const stop = () => limit.abort();
  const timer = setTimeout(stop, TAG_TIMEOUT_MS);
  abortSignal.addEventListener('abort', stop, { once: true });
  if (abortSignal.aborted) stop();
  try {
    return await request(taggingClient ?? s3Client, limit.signal);
  } catch (error: any) {
    if (abortSignal.aborted) return undefined;
    const status = error.$metadata?.httpStatusCode;
    if (limit.signal.aborted || status === 503) notes.slowTagAnswers += 1;
    if (status === 501 || error.name === 'NotImplemented' || notes.slowTagAnswers >= 2) {
      notes.noTags = true;
      warnOnce(notes, 'no tags', { key }, 'The service does not handle tags: the rest is copied without them');
    } else {
      warnOnce(notes, 'tags', { key, error: sanitizeError(error).message }, 'Tags were not copied');
    }
    return undefined;
  } finally {
    clearTimeout(timer);
    abortSignal.removeEventListener('abort', stop);
  }
}

/** The tags of the object that has just been opened, read before anything is written */
export async function readTags(
  bucket: string,
  key: string,
  source: GetObjectCommandOutput,
  notes: CopyNotes,
  abortSignal: AbortSignal,
): Promise<Tag[] | undefined> {
  const { s3Client } = getS3Config();
  if (source.TagCount) countingClients.add(s3Client);
  else if (source.TagCount === 0 || countingClients.has(s3Client)) return undefined;
  if (notes.noTags) return undefined;

  const version = source.VersionId && source.VersionId !== 'null' ? { VersionId: source.VersionId } : {};
  const answer = await tagRequest(notes, key, abortSignal, (client, signal) =>
    client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key, ...version }), { abortSignal: signal }),
  );
  return answer?.TagSet;
}

export async function writeTags(
  bucket: string,
  key: string,
  tags: Tag[] | undefined,
  notes: CopyNotes,
  abortSignal: AbortSignal,
): Promise<void> {
  if (!tags?.length || notes.noTags) return;
  await tagRequest(notes, key, abortSignal, (client, signal) =>
    client.send(new PutObjectTaggingCommand({ Bucket: bucket, Key: key, Tagging: { TagSet: tags } }), {
      abortSignal: signal,
    }),
  );
}
