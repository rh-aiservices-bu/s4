/**
 * Cancellation of an SDK multipart upload that can tell what became of it.
 *
 * One request stores the object: PutObject for a small file, CompleteMultipartUpload for a
 * large one. Once it has been sent, S3 may store the object whatever the sender does, so it
 * is never cut off: a cancel that comes before it keeps it from being sent, and one that
 * comes after it waits for the answer.
 */
import { CompleteMultipartUploadCommand, PutObjectCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3';

export type UploadOutcome = 'stored' | 'not stored' | 'unknown';

/** How long an upload waits for an earlier one of the same object to be answered */
export const EARLIER_UPLOAD_WAIT_MS = 30_000;

/**
 * For each object, when its storing request in flight is answered. No second one is sent
 * before that, so that two of them cannot pass each other.
 */
const commits = new Map<string, Promise<void>>();

/** Gave up waiting for the earlier upload of an object. Nothing was sent. */
export class EarlierUploadPendingError extends Error {
  constructor() {
    super(
      'An earlier upload of this object has not been answered by the storage yet, so this one was not stored. ' +
        'Try again later.',
    );
    this.name = 'EarlierUploadPending';
  }
}

/** Waits until no storing request for the object is in flight, the upload is cancelled, or too long */
async function waitForEarlier(object: string, signal: AbortSignal): Promise<void> {
  if (!commits.has(object)) return;

  let timer: NodeJS.Timeout | undefined;
  let cancelled: () => void = () => undefined;
  const givenUp = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new EarlierUploadPendingError()), EARLIER_UPLOAD_WAIT_MS);
    cancelled = () => reject(new Error('Upload aborted'));
    signal.addEventListener('abort', cancelled);
  });
  try {
    while (!signal.aborted && commits.has(object)) await Promise.race([commits.get(object), givenUp]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancelled);
  }
}

/**
 * A client for lib-storage, which takes no signal for its requests, that cuts off the parts
 * in flight on abort. A part stores nothing by itself. Without this, a part that is not
 * answered keeps its connection, and the upload in parts, until the request times out.
 */
export function abortableParts(s3Client: S3Client, signal: AbortSignal): S3Client {
  const client = Object.create(s3Client) as S3Client;
  client.send = ((command: unknown) =>
    s3Client.send(
      command as PutObjectCommand,
      command instanceof UploadPartCommand ? { abortSignal: signal } : {},
    )) as S3Client['send'];
  return client;
}

export interface CancellableUpload {
  /** The client to hand to lib-storage */
  client: S3Client;
  /** Whether the request that stores the object has been sent: from then on a cancel changes nothing */
  commitSent: () => boolean;
  /** What a failed upload left behind */
  outcomeOfFailure: (error: unknown) => UploadOutcome;
}

export function cancellableUpload(s3Client: S3Client, signal: AbortSignal): CancellableUpload {
  let committed = false;

  const send = async (command: unknown): Promise<unknown> => {
    // A part stores nothing by itself and can be cut off
    if (command instanceof UploadPartCommand) return s3Client.send(command, { abortSignal: signal });
    if (!(command instanceof PutObjectCommand || command instanceof CompleteMultipartUploadCommand)) {
      return s3Client.send(command as PutObjectCommand);
    }

    const object = `${command.input.Bucket}/${command.input.Key}`;
    // All that wait wake up together: only the first may send, the others wait for it in turn.
    // Nothing is awaited between the last check and the request being on record.
    do await waitForEarlier(object, signal);
    while (!signal.aborted && commits.has(object));
    if (signal.aborted) throw new Error('Upload aborted');

    committed = true;
    const sending: Promise<unknown> = s3Client.send(command as PutObjectCommand);
    const forget = (): void => {
      commits.delete(object);
    };
    commits.set(object, sending.then(forget, forget));
    return sending;
  };

  // lib-storage takes no options for its requests, so it gets a client that adds them
  const client = Object.create(s3Client) as S3Client;
  client.send = send as unknown as S3Client['send'];

  return {
    client,
    commitSent: () => committed,
    outcomeOfFailure(error) {
      if (!committed) return 'not stored';
      // Only a plain refusal of a request sent once says that nothing was stored
      const { name, $metadata } = error as {
        name?: string;
        $metadata?: { httpStatusCode?: number; attempts?: number };
      };
      const status = $metadata?.httpStatusCode ?? 0;
      const refused = status >= 400 && status < 500 && name !== 'NoSuchUpload' && ($metadata?.attempts ?? 1) === 1;
      return refused ? 'not stored' : 'unknown';
    },
  };
}
