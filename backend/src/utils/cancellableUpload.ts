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

/** The storing request in flight for each object, so that two of them cannot pass each other */
const commits = new Map<string, Promise<unknown>>();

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
    const previous = commits.get(object);
    const sending = (async (): Promise<unknown> => {
      await previous?.catch((): void => undefined);
      if (signal.aborted) throw new Error('Upload aborted');
      committed = true;
      return s3Client.send(command as PutObjectCommand);
    })();
    commits.set(object, sending);
    try {
      return await sending;
    } finally {
      if (commits.get(object) === sending) commits.delete(object);
    }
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
