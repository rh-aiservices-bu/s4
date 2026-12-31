/**
 * Import of the notifications that S4 used to keep in its own JSON file into
 * RGW, run once at startup, so that they keep working after an upgrade without
 * anyone opening the UI. This is the only reader of NOTIFICATION_STORE_PATH.
 *
 * The file looks like `{ "buckets": { "<bucket>": [{ id, endpoint, events,
 * prefix?, suffix? }] } }`, and is the list of what is still to do. An entry is
 * done once it is stored in RGW or reported as one that never can be. If all are
 * done at once, the file is renamed to `<file>.migrated`.
 *
 * If some are left, the file is copied to `<file>.migrated`, then rewritten with
 * only those and `"partial": true`. Done entries are so never looked at again,
 * and a rule that the user deletes does not come back. A partial file leaves
 * `<file>.migrated` alone, and is removed once nothing is left to do.
 *
 * If the process stops after an import and before the file is updated, an
 * imported rule that was deleted in the meantime is imported again.
 */
import { createHash } from 'crypto';
import fs from 'fs/promises';
import { setTimeout as sleep } from 'timers/promises';
import { NotificationEntry } from '../types';
import { getS3Config, isLocalRgwEndpoint } from './config';
import { createLogger, Logger } from './logger';
import { importNotification, loggableEndpoint, normalizeEndpoint, NotificationError } from './rgwNotifications';

const DEFAULT_STORE_PATH = '/var/lib/ceph/radosgw/db/notifications.json';

/** The pauses between passes: 2 seconds, doubling to 30. One pass more than pauses */
export const MIGRATION_DELAYS_MS: readonly number[] = Array.from({ length: 19 }, (_, i) =>
  Math.min(2000 * 2 ** i, 30000),
);

export interface MigrationOptions {
  logger?: Logger;
  /** Pauses between passes. Tests shorten them */
  delaysMs?: readonly number[];
}

/** An entry of the old file that has not been dealt with yet */
interface PendingEntry {
  bucket: string;
  /** As found in the file */
  entry: unknown;
  /** Bucket, old ID and endpoint, as they may be written to a log */
  label: string;
  rule: NotificationEntry & { id: string };
  /** Why the last attempt failed */
  failure?: string;
}

interface Counts {
  imported: number;
  present: number;
  missingBucket: number;
  refused: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const describeEntry = (bucket: string, entry: unknown): string => {
  const { id, endpoint } = isObject(entry) ? entry : ({} as Record<string, unknown>);
  const target = typeof endpoint === 'string' ? loggableEndpoint(endpoint) : '(none)';
  return `bucket ${JSON.stringify(bucket)}, old ID ${JSON.stringify(id ?? null)}, endpoint ${target}`;
};

/** Error messages of RGW may repeat what was sent, so only our own are logged */
const describeError = (error: any): string => {
  if (error instanceof NotificationError) {
    return `${error.code}: ${error.message}`;
  }
  const status = error?.$metadata?.httpStatusCode;
  return `${error?.code ?? error?.name ?? 'Error'}${status ? ` (HTTP ${status})` : ''}`;
};

/**
 * Trying again cannot help: this entry is refused, or the bucket is full. A 400
 * that RGW gives for the settings, such as a malformed access key, is not one of
 * these errors, so the entry is tried again
 */
const isRefusal = (error: any): boolean =>
  error?.refusesEntry === true ||
  (error instanceof NotificationError && (error.code === 'NotificationLimitReached' || error.statusCode === 400));

/**
 * A prefix or suffix. Empty values, 0 and false meant no filter. Throws rather
 * than drop any other, which would widen the rule
 */
const toFilter = (value: unknown): string | undefined => {
  if (!value) {
    return undefined;
  }
  if (typeof value === 'object') {
    throw new Error('its prefix or suffix is not a text');
  }
  return String(value);
};

/**
 * The rule to import for an entry of the old file. Its ID is derived from the
 * bucket and the entry, so that running again does not add it twice
 *
 * @throws Error saying why the entry cannot be a rule
 */
const toRule = (bucket: string, entry: unknown): NotificationEntry & { id: string } => {
  // RGW has no such bucket, and for some such names it would never stop failing
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error('this is not a valid bucket name');
  }
  if (!isObject(entry)) {
    throw new Error('it is not an object');
  }
  const { endpoint, events } = entry;
  if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(normalizeEndpoint(endpoint))) {
    throw new Error('it has no HTTP or HTTPS endpoint');
  }
  // RGW would take an empty list to mean every event
  if (!Array.isArray(events) || events.length === 0 || !events.every((event) => typeof event === 'string')) {
    throw new Error('it has no valid list of events');
  }
  return {
    id: createHash('sha256')
      .update(JSON.stringify([bucket, entry]))
      .digest('hex')
      .slice(0, 8),
    endpoint,
    events,
    prefix: toFilter(entry.prefix),
    suffix: toFilter(entry.suffix),
  };
};

/**
 * Replace a file as a whole: after a failure it is either the old or the new one.
 * The new file gets `mode`, as the content includes endpoint URLs
 */
const writeAtomically = async (file: string, data: string | Buffer, mode: number): Promise<void> => {
  const temporary = `${file}.tmp`;
  // One left by an earlier run would keep its own mode
  await fs.rm(temporary, { force: true });
  try {
    const handle = await fs.open(temporary, 'wx', mode);
    try {
      // The umask may have taken bits away. Not every filesystem can set them
      await handle.chmod(mode).catch((): undefined => undefined);
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch((): undefined => undefined);
    throw error;
  }
};

const migrate = async (storePath: string, log: Logger, delaysMs: readonly number[]): Promise<void> => {
  let original: Buffer;
  let mode: number;
  try {
    original = await fs.readFile(storePath);
    mode = (await fs.stat(storePath)).mode & 0o777;
  } catch (error: any) {
    if (error.code !== 'ENOENT') {
      log.error(`Notification migration: cannot read ${storePath}: ${describeError(error)}`);
    }
    return;
  }

  let buckets: unknown;
  /** Some entries were done earlier, and the whole file is in the backup */
  let partial = false;
  try {
    const content = JSON.parse(String(original));
    buckets = content?.buckets;
    partial = content?.partial === true;
  } catch {
    // The parser's message would quote the file, endpoints included
  }
  if (!isObject(buckets)) {
    log.error(
      `Notification migration: ${storePath} is not a notification store. Nothing was imported and the file is left as it is.`,
    );
    return;
  }

  /** Checked before every pass: the settings can be changed while this runs */
  const isConnected = (): boolean => {
    if (isLocalRgwEndpoint(getS3Config().endpoint)) {
      return true;
    }
    log.warn(
      `Notification migration: not connected to the built-in storage engine, so ${storePath} is left as it is. ` +
        'The import runs at the next start that uses the built-in engine.',
    );
    return false;
  };
  // Before any entry is reported, as none counts as done without a connection
  if (!isConnected()) {
    return;
  }

  const counts: Counts = { imported: 0, present: 0, missingBucket: 0, refused: 0 };
  const backup = `${storePath}.migrated`;
  const kept = `The full entry stays in ${backup}.`;
  const refuse = (label: string, reason: string): void => {
    counts.refused++;
    log.error(`Notification migration: not imported, ${label}. Reason: ${reason.replace(/\.$/, '')}. ${kept}`);
  };

  let pending: PendingEntry[] = [];
  for (const [bucket, entries] of Object.entries(buckets)) {
    if (!Array.isArray(entries)) {
      refuse(`bucket ${JSON.stringify(bucket)}`, 'its entries are not a list');
      continue;
    }
    for (const entry of entries) {
      const label = describeEntry(bucket, entry);
      try {
        pending.push({ bucket, entry, label, rule: toRule(bucket, entry) });
      } catch (error: any) {
        refuse(label, error.message);
      }
    }
  }

  /** Try each entry once, in file order, and return those to try again */
  const runPass = async (entries: PendingEntry[]): Promise<PendingEntry[]> => {
    const retry: PendingEntry[] = [];
    const missing = new Set<string>();
    const skipMissing = (label: string): void => {
      counts.missingBucket++;
      log.warn(`Notification migration: not imported, ${label}. Reason: the bucket does not exist. ${kept}`);
    };
    for (const entry of entries) {
      if (missing.has(entry.bucket)) {
        skipMissing(entry.label);
        continue;
      }
      try {
        const result = await importNotification(entry.bucket, entry.rule);
        counts[result === 'imported' ? 'imported' : 'present']++;
      } catch (error: any) {
        if (error?.name === 'NoSuchBucket') {
          missing.add(entry.bucket);
          skipMissing(entry.label);
        } else if (isRefusal(error)) {
          refuse(entry.label, describeError(error));
        } else {
          retry.push({ ...entry, failure: describeError(error) });
        }
      }
    }
    return retry;
  };

  /** Keep the whole file as the backup, and leave only `entries` in it */
  const saveProgress = async (entries: PendingEntry[]): Promise<void> => {
    if (!partial) {
      await writeAtomically(backup, original, mode);
    }
    const left = new Map<string, unknown[]>();
    for (const { bucket, entry } of entries) {
      left.set(bucket, [...(left.get(bucket) ?? []), entry]);
    }
    const rest = { buckets: Object.fromEntries(left), partial: true };
    await writeAtomically(storePath, JSON.stringify(rest, null, 2), mode);
    partial = true;
  };

  let saved = 0;
  let saveFailed = false;
  for (let pass = 0; ; pass++) {
    if (pass > 0 && !isConnected()) {
      return;
    }
    pending = await runPass(pending);
    if (pending.length === 0) {
      break;
    }
    const done = counts.imported + counts.present + counts.missingBucket + counts.refused;
    if (done > saved) {
      try {
        await saveProgress(pending);
        saved = done;
      } catch (error) {
        // Tried again after the next pass, but reported once
        if (!saveFailed) {
          saveFailed = true;
          log.error(
            `Notification migration: cannot update ${storePath} and ${backup}: ${describeError(error)}. ` +
              'Nothing is lost, but the next start imports again what was imported now, even rules deleted since.',
          );
        }
      }
    }
    if (pass >= delaysMs.length) {
      for (const { label, failure } of pending) {
        log.error(`Notification migration: could not import yet, ${label}. Last error: ${failure}`);
      }
      log.error(
        `Notification migration: giving up with ${pending.length} notification(s) not imported. ` +
          `${storePath} is left in place and the next start tries again.`,
      );
      return;
    }
    log.info(
      `Notification migration: ${pending.length} notification(s) not imported yet (${pending[0].failure}), ` +
        `trying again in ${delaysMs[pass] / 1000}s`,
    );
    // Unreferenced, so that waiting never keeps the process from ending
    await sleep(delaysMs[pass], undefined, { ref: false });
  }

  try {
    await (partial ? fs.unlink(storePath) : fs.rename(storePath, backup));
  } catch (error) {
    log.error(
      `Notification migration: cannot ${partial ? 'remove' : 'rename'} ${storePath}: ${describeError(error)}. ` +
        'It is read again at the next start.',
    );
    return;
  }
  log.info(
    `Notification migration finished: ${counts.imported} imported, ${counts.present} already present, ` +
      `${counts.missingBucket} for missing buckets, ${counts.refused} refused. ` +
      `The former file is now ${backup}.`,
  );
};

/**
 * Import the notifications of the former JSON store into RGW, if there is one.
 * Meant to run in the background: it retries while RGW is not ready, and never
 * rejects.
 */
export const migrateNotifications = async ({
  logger,
  delaysMs = MIGRATION_DELAYS_MS,
}: MigrationOptions = {}): Promise<void> => {
  const log = createLogger(logger, '[Notifications]');
  try {
    await migrate(process.env.NOTIFICATION_STORE_PATH || DEFAULT_STORE_PATH, log, delaysMs);
  } catch (error) {
    log.error(`Notification migration failed: ${describeError(error)}`);
  }
};
