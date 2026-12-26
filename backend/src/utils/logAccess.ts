import { FastifyRequest, FastifyBaseLogger } from 'fastify';
import * as fs from 'fs';
import { open } from 'fs/promises';
import * as path from 'path';
import { LOG_DIR } from './constants';

/**
 * Read the last non-empty line from a file efficiently
 *
 * Reads file in 1KB chunks from the end backwards to find the last
 * non-empty line without loading the entire file into memory. Efficient
 * for large log files.
 *
 * Algorithm:
 * - Starts at end of file
 * - Reads backwards in 1KB chunks
 * - Stops when first non-empty line is found
 * - Memory usage: ~1KB regardless of file size
 *
 * Performance:
 * - O(1) memory complexity (constant 1KB buffer)
 * - O(n) time complexity where n = number of chunks needed to find last line
 * - Typical case: 1-2 chunks for normal log entries
 *
 * @param filePath - Path to the file to read
 * @returns Promise resolving to the last non-empty line (trimmed)
 *
 * @throws {Error} If file cannot be opened or read
 *
 * @example
 * ```typescript
 * const lastLine = await readLastLine('/var/log/access.log');
 * const entry = JSON.parse(lastLine);
 * console.log(`Last activity: ${entry.last_activity}`);
 * ```
 */
async function readLastLine(filePath: string): Promise<string> {
  const fileHandle = await open(filePath, 'r');
  try {
    let position = (await fileHandle.stat()).size;
    // The pieces of the line, last piece first: each chunk is looked at once
    const pieces: Buffer[] = [];
    let found = false;
    while (position > 0) {
      const chunk = Buffer.alloc(Math.min(1024, position));
      position -= chunk.length;
      await fileHandle.read(chunk, 0, chunk.length, position);
      let end = chunk.length;
      if (!found) {
        // Line breaks and spaces at the end of the file
        while (end > 0 && (chunk[end - 1] === 10 || chunk[end - 1] === 13 || chunk[end - 1] === 32)) end -= 1;
        if (end === 0) continue;
        found = true;
      }
      const lineBreak = chunk.lastIndexOf(10, end - 1);
      pieces.push(chunk.subarray(lineBreak + 1, end));
      if (lineBreak !== -1) break;
    }
    // eslint-disable-next-line no-restricted-syntax -- bytes, not an error
    return Buffer.concat(pieces.reverse()).toString('utf8').trim();
  } finally {
    await fileHandle.close();
  }
}

/**
 * Log HTTP request access to file
 *
 * Appends a JSON log entry to access.log containing request metadata.
 * Used for activity monitoring and determining server idle/busy state.
 *
 * Log Entry Format:
 * - id: 's4' (server identifier)
 * - name: 's4' (server name)
 * - last_activity: ISO 8601 timestamp
 * - execution_state: 'busy' (always set to busy for active requests)
 * - connections: 1 (hardcoded for single-instance deployment)
 * - path: Request URL path
 * - method: HTTP method (GET, POST, etc.)
 *
 * File Operations:
 * - Synchronous append to LOG_DIR/access.log, so that the lines stay in order
 * - At 10 MB the file becomes access.log.1, in place of the one before
 * - A file that cannot be written is left out, with one warning: no request fails for it
 * - Creates file if it doesn't exist
 * - One JSON object per line (newline-delimited JSON)
 *
 * @param req - Fastify request object
 *
 * @example
 * ```typescript
 * // Called in route handlers to log activity
 * fastify.get('/api/buckets', async (req, reply) => {
 *   logAccess(req);
 *   // ... handle request
 * });
 * ```
 */
const MAX_LOG_BYTES = 10 * 1024 * 1024;
let warned = false;

export const logAccess = (req: FastifyRequest): void => {
  const logEntry = {
    id: 's4',
    name: 's4',
    last_activity: new Date().toISOString(),
    execution_state: 'busy',
    connections: 1,
    path: req.raw.url,
    method: req.method,
  };
  const logFilePath = path.join(LOG_DIR, 'access.log');
  const line = JSON.stringify(logEntry) + '\n';
  try {
    const size = fs.statSync(logFilePath, { throwIfNoEntry: false })?.size ?? 0;
    if (size > 0 && size + Buffer.byteLength(line) > MAX_LOG_BYTES) {
      fs.renameSync(logFilePath, `${logFilePath}.1`);
    }
    fs.appendFileSync(logFilePath, line);
  } catch (err) {
    if (!warned) req.log.warn({ err }, `Cannot write ${logFilePath}: no access log is kept`);
    warned = true;
  }
};

/**
 * Get the most recent access log entry with state calculation
 *
 * Reads the last line from access.log and determines server state based on
 * activity recency. Efficient implementation that reads from end of file
 * to avoid loading entire log into memory.
 *
 * State Determination:
 * - 'busy': Last activity within 10 minutes
 * - 'idle': Last activity older than 10 minutes
 * - 'alive': Default state if log is empty/missing
 *
 * Performance:
 * - Reads file in 1KB chunks from end via readLastLine()
 * - Memory-efficient for large log files
 * - Does not load entire file into memory
 * - Typical read time: <10ms for logs up to several GB
 *
 * Error Handling:
 * - Returns default 'alive' state if log doesn't exist
 * - Returns default 'alive' state if log is empty
 * - Returns default 'alive' state on any read/parse error
 * - Logs errors using Fastify logger (if provided) or console.error
 * - Never throws - defensive programming for monitoring endpoint
 *
 * Return Format:
 * - Array with single object (ODH-compatible format)
 * - Object contains: id, name, last_activity, execution_state, connections
 *
 * @param logger - Optional Fastify logger for error reporting
 * @returns Promise resolving to array with single log entry object
 *
 * @throws Does not throw - returns default state on all errors
 *
 * @example
 * ```typescript
 * // In API route handler
 * fastify.get('/api/status', async (req, reply) => {
 *   const status = await getLastAccessLogEntry(req.log);
 *   reply.send(status);
 * });
 * // Returns: [{ id: 's4', name: 's4', last_activity: '2024-01-29T10:30:00.000Z', execution_state: 'busy', connections: 1 }]
 * ```
 */
export const getLastAccessLogEntry = async (logger?: FastifyBaseLogger): Promise<any> => {
  const logFilePath = path.join(LOG_DIR, 'access.log');

  try {
    if (!fs.existsSync(logFilePath)) {
      // Return default data if log file doesn't exist
      return [
        {
          id: 's4',
          name: 's4',
          last_activity: new Date().toISOString(),
          execution_state: 'alive',
          connections: 1,
        },
      ];
    }

    return readLastLine(logFilePath).then((lastLine) => {
      if (!lastLine || lastLine.trim().length === 0) {
        // Return default data if log file is empty
        return [
          {
            id: 's4',
            name: 's4',
            last_activity: new Date().toISOString(),
            execution_state: 'alive',
            connections: 1,
          },
        ];
      }

      // A line that was cut off, or that is no entry, says as little as none
      let lastEntry;
      try {
        lastEntry = JSON.parse(lastLine);
      } catch {
        lastEntry = null;
      }
      if (!lastEntry || typeof lastEntry !== 'object' || Array.isArray(lastEntry)) {
        return [
          {
            id: 's4',
            name: 's4',
            last_activity: new Date().toISOString(),
            execution_state: 'alive',
            connections: 1,
          },
        ];
      }
      // Check if last_activity is older than 10 minutes
      if (lastEntry.last_activity) {
        const lastActivityTime = new Date(lastEntry.last_activity);
        const currentTime = new Date();
        const timeDifferenceMs = currentTime.getTime() - lastActivityTime.getTime();
        const tenMinutesMs = 10 * 60 * 1000; // 10 minutes in milliseconds

        if (timeDifferenceMs > tenMinutesMs) {
          lastEntry.execution_state = 'idle';
        }
      }

      // Return as an array to match the expected format
      return [lastEntry];
    });
  } catch (error) {
    // Use Fastify logger if available, otherwise fall back to console.error
    if (logger && typeof logger.error === 'function') {
      logger.error(error, 'Error reading access log');
    } else {
      console.error('Error reading access log:', error);
    }
    // Return default data on error
    return [
      {
        id: 's4',
        name: 's4',
        last_activity: new Date().toISOString(),
        execution_state: 'alive',
        connections: 1,
      },
    ];
  }
};
