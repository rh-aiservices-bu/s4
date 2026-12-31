import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  DeleteObjectTaggingCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { CONNECTION_TEST_TIMEOUT_MS, connectionTimedOut, testFailureStatus } from '../../../utils/upstreamStatus';
import { Upload } from '@aws-sdk/lib-storage';
import axios, { AxiosRequestConfig } from 'axios';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { request as httpsRequest } from 'https';
import { IncomingMessage, request as httpRequest } from 'http';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Readable, pipeline, PassThrough, Transform } from 'stream';
import { URL } from 'url';
import { promisify } from 'util';
import { createWriteStream } from 'fs';
import path from 'path';
import { setStreamCorsHeaders } from '../../../config/cors';
import { base64Decode, decodeName } from '../../../utils/encoding';
import { getHFConfig, getMaxFileSizeBytes, getProxyConfig, getS3Config } from '../../../utils/config';
import { formatBytes } from '../../../utils/formatting';
import { proxiesFor, shouldBypassProxy } from '../../../utils/proxy';
import { TunnelAgent } from '../../../utils/httpsProxyAgent';
import { describeCertificateError } from '../../../utils/certificateError';
import { resolveSecret } from '../../../utils/secretRedaction';
import { logAccess } from '../../../utils/logAccess';
import { createParentDirectories, validateDestinationPath, validatePath } from '../../../utils/localStorage';
import { logMemory } from '../../../utils/memoryProfiler';
import { watchSilence } from '../../../utils/silenceWatch';
import { transferQueue, TransferFileJob } from '../../../utils/transferQueue';
import { selectHfFiles } from '../../../utils/hfFileFilter';
import {
  uploadWithCleanup,
  createProgressTransform,
  multipartSettings,
  discardBody,
} from '../../../utils/streamHelpers';
import {
  abortableParts,
  cancellableUpload,
  UploadOutcome,
  EarlierUploadPendingError,
} from '../../../utils/cancellableUpload';
import { sanitizeErrorForLogging } from '../../../utils/errorLogging';
import { destroyOnAbort, recordS3Write, s3ObjectExists, writeLocalFile } from '../../../utils/transferWrites';
import {
  validateBucketName,
  validateContinuationToken,
  validateQuery,
  validateAndDecodePrefix,
} from '../../../utils/validation';
import { authenticateUser } from '../../../plugins/auth';
import { auditLog } from '../../../utils/auditLog';
import { checkRateLimit, getRateLimitResetTime } from '../../../utils/rateLimit';
import { attachmentDisposition } from '../../../utils/sanitization';
import { HttpStatus } from '../../../utils/httpStatus';
import { BucketParams, ObjectParams, ObjectPrefixParams, ObjectQueryParams, ObjectTagsBody } from '../../../types';
import { handleS3Error } from '../../../utils/errorHandler';
import { isInvalidObjectName, relativeNameError, unusableNameError } from '../../../utils/objectNames';
import { putObjectTagsSchema } from '../../../schemas';
import { explainLongName, isNameTooLong, LONG_NAME_MESSAGE } from '../../../utils/longName';

const pipelineAsync = promisify(pipeline);

interface UploadProgress {
  loaded: number;
  status: 'idle' | 'queued' | 'uploading' | 'completed' | 'failed' | 'unknown';
  total?: number;
}

type Sibling = {
  rfilename: string;
};

type Siblings = Sibling[];

// How long the outcome of an upload is kept for a stream that has yet to read it, and how
// long a stream waits for an upload that it knows nothing about
const PROGRESS_TTL_MS = 60_000;

/** How long a Hugging Face download may be silent, as long as a request to S3 */
const HF_IDLE_TIMEOUT_MS = 300_000;
// The check only improves the message: storage that is slow to answer it gets the import all the same
const BUCKET_CHECK_TIMEOUT_MS = 5000;

interface ActiveUpload {
  bucket: string;
  /** Whether the request that stores the object has been sent */
  commitSent: () => boolean;
  cancel: () => void;
  outcome: Promise<UploadOutcome>;
}

// The uploads in progress under each key, so that an abort stops only those. Keys are held
// decoded here and in the progress list: a client may encode them either way
const activeUploads = new Map<string, Set<ActiveUpload>>();

/** How long the abort route waits to learn what became of an upload */
const ABORT_WAIT_MS = 10_000;

export default async (fastify: FastifyInstance): Promise<void> => {
  /**
   * Authentication hook - authenticates all requests to /api/objects/*
   */
  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    await authenticateUser(request, reply);
  });

  /**
   * Name check for every route that takes one: an empty name must not reach a
   * handler, where it would stand for a prefix that matches every object
   */
  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    const { bucketName, encodedKey } = request.params as Partial<ObjectParams>;
    if (!bucketName || encodedKey === undefined) {
      return;
    }
    const name = decodeName(encodedKey);
    if (name === null || isInvalidObjectName(name)) {
      await handleS3Error(name === null ? unusableNameError() : relativeNameError(), reply, request.log);
      return reply;
    }
  });

  /**
   * Audit logging hook - logs all requests after completion
   */
  fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.user) {
      const params = request.params as Partial<ObjectParams>;
      const bucketName = params.bucketName || 'unknown';
      const encodedKey = params.encodedKey || '';
      const resource = `s3:${bucketName}/${encodedKey ? base64Decode(encodedKey) : ''}`;
      const status = reply.statusCode >= 200 && reply.statusCode < 300 ? 'success' : 'failure';
      const action = request.method.toLowerCase();
      auditLog(request.user, action, resource, status);
    }
  });

  // Server-side listing enhancements configuration
  const DEFAULT_MAX_KEYS = 500; // friendlier cadence for UI
  const MAX_ALLOWED_KEYS = 2000; // hard upper bound

  // 🔐 SECURITY: DoS Prevention - Reduced from 40 to 5
  const MAX_CONTAINS_SCAN_PAGES = 5; // CHANGED FROM 40

  // 🔐 SECURITY: Rate limiting for expensive operations
  const RATE_LIMIT_CONTAINS_SEARCH = 5; // requests per minute
  const RATE_LIMIT_HF_IMPORT = 5; // requests per minute
  const RATE_LIMIT_WINDOW_MS = 60000; // 1 minute

  interface FilterMeta {
    q?: string;
    mode?: 'startsWith' | 'contains';
    partialResult?: boolean; // true when search stopped before exhausting bucket
    scanPages?: number; // number of S3 pages scanned (contains or broadened)
    objectsExamined?: number; // total objects examined across all pages
    scanStoppedReason?: 'maxKeysReached' | 'bucketExhausted' | 'scanCap' | 'examinedCap' | 'timeout';
    autoBroaden?: boolean; // true when startsWith broadened to contains
    originalMode?: 'startsWith';
    matches?: {
      objects: Record<string, [number, number][]>;
      prefixes: Record<string, [number, number][]>;
    };
  }

  const normalizeMaxKeys = (raw?: any): number => {
    const n = parseInt(raw, 10);
    if (isNaN(n)) return DEFAULT_MAX_KEYS;
    return Math.min(Math.max(1, n), MAX_ALLOWED_KEYS);
  };

  interface EnhancedResult {
    objects: any[] | undefined;
    prefixes: any[] | undefined;
    nextContinuationToken: string | null;
    isTruncated: boolean;
    filter?: FilterMeta;
  }

  const buildResponse = (reply: FastifyReply, payload: EnhancedResult) => {
    reply.send(payload);
  };

  // Names are compared whatever their case, and whether an accent is one character or two. Upper then
  // lower case also matches "ß" with "SS"; the two Greek lower-case sigmas count as one, and the dot
  // that lower-casing "İ" leaves on the "i" is dropped. The page filters the same way
  const foldName = (name: string): string =>
    name
      .toLowerCase()
      .toUpperCase()
      .toLowerCase()
      .replace(/ς/g, 'σ')
      .normalize('NFD')
      .replace(/i\u0307/g, 'i')
      .normalize('NFC');

  const applyFilter = (
    Contents: any[] | undefined,
    CommonPrefixes: any[] | undefined,
    qLower: string,
    mode: 'startsWith' | 'contains' = 'contains',
  ) => {
    const matchFn =
      mode === 'startsWith'
        ? (text: string) => foldName(text).startsWith(qLower)
        : (text: string) => foldName(text).includes(qLower);

    const filteredObjects = Contents?.filter((o) => {
      const key: string = o.Key || '';
      const last = key.split('/').pop() || key;
      return matchFn(last);
    });
    const filteredPrefixes = CommonPrefixes?.filter((p) => {
      const pref: string = p.Prefix || '';
      const last = pref.endsWith('/') ? pref.slice(0, -1).split('/').pop() : pref.split('/').pop();
      return matchFn(last || '');
    });
    return { filteredObjects, filteredPrefixes };
  };

  const computeMatchRanges = (leaf: string, qLower: string): [number, number][] => {
    const ranges: [number, number][] = [];
    if (!qLower) return ranges;
    const leafLower = foldName(leaf);
    let idx = 0;
    while (idx <= leafLower.length) {
      const found = leafLower.indexOf(qLower, idx);
      if (found === -1) break;
      ranges.push([found, found + qLower.length]);
      idx = found + 1; // allow overlaps (unlikely needed, but safe)
    }
    return ranges;
  };

  const addMatchMetadata = (
    objects: any[] | undefined,
    prefixes: any[] | undefined,
    qLower: string,
  ): FilterMeta['matches'] => {
    const objMatches: Record<string, [number, number][]> = {};
    const prefMatches: Record<string, [number, number][]> = {};
    if (objects) {
      for (const o of objects) {
        const key: string = o.Key || '';
        const leaf = key.split('/').pop() || key;
        const ranges = computeMatchRanges(leaf, qLower);
        if (ranges.length) objMatches[key] = ranges;
      }
    }
    if (prefixes) {
      for (const p of prefixes) {
        const pref: string = p.Prefix || '';
        const leaf = (pref.endsWith('/') ? pref.slice(0, -1) : pref).split('/').pop() || pref;
        const ranges = computeMatchRanges(leaf, qLower);
        if (ranges.length) prefMatches[pref] = ranges;
      }
    }
    return { objects: objMatches, prefixes: prefMatches };
  };

  const runContainsScan = async (
    s3Client: S3Client,
    bucketName: string,
    decoded_prefix: string | undefined,
    continuationToken: string | undefined,
    qLower: string,
    effectiveMaxKeys: number,
    mode: 'startsWith' | 'contains' = 'contains',
  ) => {
    let nextToken: string | undefined = continuationToken || undefined;
    const aggregatedObjects: any[] = [];
    const aggregatedPrefixes: any[] = [];
    let underlyingTruncated = false;
    let lastUnderlyingToken: string | undefined = undefined;
    let pagesScanned = 0;
    let limitReached = false;

    const listPage = (token: string | undefined, maxKeys: number) =>
      s3Client.send(
        new ListObjectsV2Command({
          Bucket: bucketName,
          Delimiter: '/',
          Prefix: decoded_prefix || undefined,
          ContinuationToken: token,
          MaxKeys: maxKeys,
        }),
      );

    while (pagesScanned < MAX_CONTAINS_SCAN_PAGES) {
      let page = await listPage(nextToken, DEFAULT_MAX_KEYS);
      let { filteredObjects, filteredPrefixes } = applyFilter(page.Contents, page.CommonPrefixes, qLower, mode);
      const room = effectiveMaxKeys - aggregatedObjects.length;
      // The token can only stand after a whole page, so a match cut off here would never be found.
      // Ask for a page that fits instead.
      if ((filteredObjects?.length ?? 0) > room) {
        page = await listPage(nextToken, room);
        ({ filteredObjects, filteredPrefixes } = applyFilter(page.Contents, page.CommonPrefixes, qLower, mode));
        limitReached = true;
      }
      pagesScanned += 1;
      if (filteredObjects) aggregatedObjects.push(...filteredObjects);
      // The engine can send the last subfolder of a page again on the next one
      for (const prefix of filteredPrefixes ?? []) {
        if (!aggregatedPrefixes.some((known) => known.Prefix === prefix.Prefix)) aggregatedPrefixes.push(prefix);
      }
      underlyingTruncated = !!page.IsTruncated;
      lastUnderlyingToken = page.NextContinuationToken || undefined;

      if (limitReached || aggregatedObjects.length >= effectiveMaxKeys) break; // reached collection goal
      if (!underlyingTruncated || !page.NextContinuationToken) break; // exhausted bucket
      nextToken = page.NextContinuationToken;
    }

    let scanStoppedReason: 'maxKeysReached' | 'bucketExhausted' | 'scanCap';
    if (limitReached || aggregatedObjects.length >= effectiveMaxKeys) {
      scanStoppedReason = 'maxKeysReached';
    } else if (underlyingTruncated) {
      scanStoppedReason = 'scanCap';
    } else {
      scanStoppedReason = 'bucketExhausted';
    }

    const morePossible = underlyingTruncated;
    const responseToken = morePossible ? lastUnderlyingToken || null : null;

    return {
      aggregatedObjects,
      aggregatedPrefixes,
      morePossible,
      responseToken,
      pagesScanned,
      scanStoppedReason,
    };
  };
  const handleListRequest = async (
    req: FastifyRequest<{ Querystring: ObjectQueryParams }>,
    reply: FastifyReply,
    bucketName: string,
    encodedPrefix: string | undefined,
  ) => {
    logAccess(req);
    const { s3Client } = getS3Config();
    const { continuationToken, q, mode, maxKeys, autoBroaden } = req.query;

    // Input validation using secure validation functions
    const bucketError = validateBucketName(bucketName);
    if (bucketError) {
      reply.code(HttpStatus.BAD_REQUEST).send({
        error: 'InvalidBucketName',
        message: bucketError,
      });
      return;
    }

    const tokenError = validateContinuationToken(continuationToken);
    if (tokenError) {
      reply.code(HttpStatus.BAD_REQUEST).send({
        error: 'InvalidContinuationToken',
        message: tokenError,
      });
      return;
    }

    const queryError = validateQuery(q);
    if (queryError) {
      reply.code(HttpStatus.BAD_REQUEST).send({
        error: 'InvalidQuery',
        message: queryError,
      });
      return;
    }

    // Validate and decode prefix
    const { decoded: decoded_prefix, error: prefixError } = validateAndDecodePrefix(encodedPrefix);
    if (prefixError) {
      reply.code(HttpStatus.BAD_REQUEST).send({
        error: 'InvalidPrefix',
        message: prefixError,
      });
      return;
    }

    const effectiveMaxKeys = normalizeMaxKeys(maxKeys);
    const requestedMode: 'startsWith' | 'contains' | undefined = q
      ? mode === 'startsWith'
        ? 'startsWith'
        : 'contains'
      : undefined;

    if (!q) {
      const command = new ListObjectsV2Command({
        Bucket: bucketName,
        Delimiter: '/',
        Prefix: decoded_prefix || undefined,
        ContinuationToken: continuationToken || undefined,
        MaxKeys: effectiveMaxKeys,
      });
      try {
        const { Contents, CommonPrefixes, NextContinuationToken, IsTruncated } = await s3Client.send(command);
        buildResponse(reply, {
          objects: Contents,
          prefixes: CommonPrefixes,
          nextContinuationToken: NextContinuationToken || null,
          isTruncated: !!IsTruncated,
        });
      } catch (error) {
        await handleS3Error(error, reply, req.log);
      }
      return;
    }

    const qLower = foldName(q as string);

    if (requestedMode === 'startsWith') {
      try {
        const command = new ListObjectsV2Command({
          Bucket: bucketName,
          Delimiter: '/',
          Prefix: decoded_prefix || undefined,
          ContinuationToken: continuationToken || undefined,
          MaxKeys: effectiveMaxKeys,
        });
        const { Contents, CommonPrefixes, NextContinuationToken, IsTruncated } = await s3Client.send(command);
        const { filteredObjects, filteredPrefixes } = applyFilter(Contents, CommonPrefixes, qLower, requestedMode);

        const shouldBroaden =
          autoBroaden === 'true' &&
          (!filteredObjects || filteredObjects.length === 0) &&
          (!filteredPrefixes || filteredPrefixes.length === 0);
        if (shouldBroaden) {
          const scan = await runContainsScan(
            s3Client,
            bucketName,
            decoded_prefix,
            continuationToken,
            qLower,
            effectiveMaxKeys,
            requestedMode,
          );
          const matches = addMatchMetadata(scan.aggregatedObjects, scan.aggregatedPrefixes, qLower);
          buildResponse(reply, {
            objects: scan.aggregatedObjects,
            prefixes: scan.aggregatedPrefixes,
            nextContinuationToken: scan.responseToken,
            isTruncated: scan.morePossible,
            filter: {
              q,
              mode: 'contains',
              originalMode: 'startsWith',
              autoBroaden: true,
              partialResult: scan.morePossible,
              scanPages: scan.pagesScanned,
              scanStoppedReason: scan.scanStoppedReason,
              matches,
            },
          });
          return;
        }

        const matches = addMatchMetadata(filteredObjects, filteredPrefixes, qLower);
        buildResponse(reply, {
          objects: filteredObjects,
          prefixes: filteredPrefixes,
          nextContinuationToken: NextContinuationToken || null,
          isTruncated: !!IsTruncated,
          filter: { q, mode: 'startsWith', partialResult: false, matches },
        });
      } catch (error) {
        await handleS3Error(error, reply, req.log);
      }
      return;
    }

    // 🔐 SECURITY: Rate limiting for contains searches (expensive operation)
    const clientIp = req.ip || 'unknown';
    const rateLimitKey = `contains-search:${clientIp}`;

    if (checkRateLimit(rateLimitKey, RATE_LIMIT_CONTAINS_SEARCH, RATE_LIMIT_WINDOW_MS)) {
      const retryAfter = getRateLimitResetTime(rateLimitKey);
      reply.code(HttpStatus.TOO_MANY_REQUESTS).send({
        error: 'RateLimitExceeded',
        message: `Too many search requests. Maximum ${RATE_LIMIT_CONTAINS_SEARCH} per minute.`,
        retryAfter,
      });
      return;
    }

    try {
      const scan = await runContainsScan(
        s3Client,
        bucketName,
        decoded_prefix,
        continuationToken,
        qLower,
        effectiveMaxKeys,
        requestedMode || 'contains',
      );
      const matches = addMatchMetadata(scan.aggregatedObjects, scan.aggregatedPrefixes, qLower);
      buildResponse(reply, {
        objects: scan.aggregatedObjects,
        prefixes: scan.aggregatedPrefixes,
        nextContinuationToken: scan.responseToken,
        isTruncated: scan.morePossible,
        filter: {
          q,
          mode: 'contains',
          partialResult: scan.morePossible,
          scanPages: scan.pagesScanned,
          scanStoppedReason: scan.scanStoppedReason,
          matches,
        },
      });
    } catch (error) {
      await handleS3Error(error, reply, req.log);
    }
  };

  // List objects routes
  // Note: bucketName does NOT need decodeURIComponent - it's validated to URL-safe [a-z0-9-]
  // (see validateBucketName in utils/validation.ts). Fastify auto-decodes URL params anyway.
  // Prefix IS base64-encoded and is decoded within handleListRequest via validateAndDecodePrefix.
  fastify.get<{ Params: BucketParams; Querystring: ObjectQueryParams }>('/:bucketName', async (req, reply) => {
    const { bucketName } = req.params;
    await handleListRequest(req, reply, bucketName, undefined);
  });

  fastify.get<{ Params: ObjectPrefixParams; Querystring: ObjectQueryParams }>(
    '/:bucketName/:prefix',
    async (req, reply) => {
      const { bucketName, prefix } = req.params;
      await handleListRequest(req, reply, bucketName, prefix);
    },
  );

  // Get an object to view it in the client
  fastify.get<{ Params: ObjectParams }>('/view/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params;
    const key = base64Decode(encodedKey);

    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: key,
    });

    try {
      const item = await s3Client.send(command);
      return item.Body;
    } catch (error) {
      await handleS3Error(error, reply, req.log);
      return reply;
    }
  });

  // Download an object, streaming it to the client
  fastify.get<{ Params: ObjectParams }>('/download/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params;
    const key = base64Decode(encodedKey);
    const fileName = key.split('/').pop();

    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: key,
    });

    try {
      const item = await s3Client.send(command);

      const s3Stream = item.Body as Readable;

      // Set the appropriate headers for the response
      reply.header('Content-Disposition', attachmentDisposition(fileName));
      reply.header('Access-Control-Expose-Headers', 'Content-Disposition');
      reply.header('Content-Type', 'application/octet-stream');

      // Pipe the S3 stream to the response
      reply.raw.on('close', () => {
        s3Stream.destroy();
      });

      reply.send(s3Stream);

      return reply;
    } catch (error) {
      await handleS3Error(error, reply, req.log);
      return reply;
    }
  });

  // Delete one object, or a folder: every object under a name that ends with "/"
  fastify.delete<{ Params: ObjectParams }>('/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params;
    const objectName = base64Decode(encodedKey);

    try {
      // Any other name is one object. It must never be used as a prefix: "report" is also
      // the start of "report.pdf" and "report-2025/a.txt"
      if (!objectName.endsWith('/')) {
        await s3Client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: objectName }));
        reply.send({ message: 'Object deleted successfully', count: 1 });
        return;
      }

      // Collect all objects to delete with pagination support
      const objectsToDelete: { Key: string }[] = [];
      let continuationToken: string | undefined;

      // Paginate through all objects with the given prefix
      do {
        const listCommand = new ListObjectsV2Command({
          Bucket: bucketName,
          Prefix: objectName,
          ContinuationToken: continuationToken,
          MaxKeys: 1000, // S3 maximum per request
        });

        const listResponse = await s3Client.send(listCommand);

        if (listResponse.Contents && listResponse.Contents.length > 0) {
          objectsToDelete.push(...listResponse.Contents.map((item: any) => ({ Key: item.Key })));
        }

        continuationToken = listResponse.NextContinuationToken;
      } while (continuationToken);

      // If no objects found, try deleting as a single object
      if (objectsToDelete.length === 0) {
        const deleteCommand = new DeleteObjectCommand({
          Bucket: bucketName,
          Key: objectName,
        });
        await s3Client.send(deleteCommand);
        reply.send({ message: 'Successfully deleted 0 object(s)', count: 0 });
        return;
      }

      // One such key refuses the whole deletion
      if (objectsToDelete.some(({ Key }) => isInvalidObjectName(Key))) {
        throw relativeNameError();
      }

      // Delete objects in batches of 1000 (S3 limit for bulk delete)
      const batchSize = 1000;
      let totalDeleted = 0;
      const failed: { Code?: string }[] = [];

      for (let i = 0; i < objectsToDelete.length; i += batchSize) {
        const batch = objectsToDelete.slice(i, i + batchSize);

        const deleteCommand = new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: {
            Objects: batch,
            Quiet: true, // Don't return deleted object details (reduces response size)
          },
        });

        let deleteResponse;
        try {
          deleteResponse = await s3Client.send(deleteCommand);
        } catch (error) {
          if (totalDeleted === 0) {
            throw error;
          }
          // Part of the folder is gone already: report how much, and count the rest as not deleted
          req.log.error({ batch: i / batchSize + 1, error: sanitizeErrorForLogging(error) }, 'Delete batch failed');
          failed.push(...objectsToDelete.slice(i).map(() => ({ Code: (error as Error).name })));
          break;
        }
        totalDeleted += batch.length - (deleteResponse.Errors?.length ?? 0);
        failed.push(...(deleteResponse.Errors ?? []));

        // Log any errors (even in Quiet mode, errors are still returned)
        if (deleteResponse.Errors && deleteResponse.Errors.length > 0) {
          req.log.error({ batch: i / batchSize + 1, errors: deleteResponse.Errors }, 'Delete batch had errors');
        }
      }

      if (failed.length > 0) {
        reply.code(HttpStatus.INTERNAL_SERVER_ERROR).send({
          error: 'DeleteIncomplete',
          message: `Deleted ${totalDeleted} object(s), but ${failed.length} could not be deleted (${failed[0].Code || 'unknown error'})`,
          count: totalDeleted,
        });
        return;
      }

      reply.send({
        message: `Successfully deleted ${totalDeleted} object(s)`,
        count: totalDeleted,
      });
    } catch (error) {
      await handleS3Error(error, reply, req.log);
    }
  });

  // Progress tracking for uploads
  // A Map, since a key may be any name, such as "constructor"
  // By key, then by bucket. The bucket written last is last: that one answers when no bucket is named
  const uploadProgresses = new Map<string, Map<string, UploadProgress>>();

  const setProgress = (key: string, bucket: string, progress: UploadProgress) => {
    const byBucket = uploadProgresses.get(key) ?? new Map<string, UploadProgress>();
    byBucket.delete(bucket);
    uploadProgresses.set(key, byBucket.set(bucket, progress));
  };

  /** The progress of an upload, with the bucket it is to. Without a bucket, of the upload that reported last */
  const getProgress = (key: string, bucket?: string): [string, UploadProgress] | undefined => {
    const byBucket = uploadProgresses.get(key);
    if (bucket === undefined) return [...(byBucket ?? [])].pop();
    const progress = byBucket?.get(bucket);
    return progress && [bucket, progress];
  };

  /** Forgets this very report, unless a newer one has taken its place */
  const forgetProgress = (key: string, bucket: string, progress: UploadProgress) => {
    const byBucket = uploadProgresses.get(key);
    if (byBucket?.get(bucket) !== progress) return;
    byBucket.delete(bucket);
    if (byBucket.size === 0) uploadProgresses.delete(key);
  };

  const bucketQuery = { querystring: { type: 'object', properties: { bucket: { type: 'string' } } } };

  /**
   * GET /upload-progress/:encodedKey[?bucket=name]
   * SSE endpoint for real-time upload progress updates
   *
   * AUTHENTICATION:
   * - One-time ticket via query parameter (?ticket=...)
   *   Request ticket via POST /api/auth/sse-ticket with { resource: encodedKey, resourceType: 'upload' }
   *
   * SECURITY:
   * - Tickets are single-use and expire after 60 seconds
   * - Tickets are scoped to specific encodedKey (cannot be reused for different uploads)
   * - EventSource cannot set custom headers, so authentication is via query parameter
   */
  fastify.get<{ Params: { encodedKey: string }; Querystring: { bucket?: string } }>(
    '/upload-progress/:encodedKey',
    { schema: bucketQuery },
    (req, reply) => {
      const { encodedKey } = req.params;
      const { bucket } = req.query;
      const key = base64Decode(encodedKey);

      setStreamCorsHeaders(reply);

      // Set SSE headers
      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-cache');
      reply.raw.setHeader('Connection', 'keep-alive');

      const sendEvent = (data: any) => {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      let waited = 0;
      let seen = false;

      // Every stream ends: with the upload's outcome, or as unknown when there is none to report
      const interval = setInterval(() => {
        const found = getProgress(key, bucket);
        if (found) {
          const [foundBucket, progress] = found;
          seen = true;
          sendEvent({ loaded: progress.loaded, status: progress.status });
          if (progress.status === 'uploading') return;
          req.log.info({ key: encodedKey, status: progress.status }, 'Upload ended');
          forgetProgress(key, foundBucket, progress);
        } else {
          waited += 1000;
          if (!seen && waited < PROGRESS_TTL_MS) return;
          sendEvent({ loaded: 0, status: 'unknown' });
        }
        clearInterval(interval);
        reply.raw.end();
      }, 1000);

      // Handle client disconnect
      reply.raw.on('close', () => clearInterval(interval));
    },
  );

  // Keeps an upload's outcome for a while, then forgets it whether or not anyone asked
  const finishProgress = (key: string, bucket: string, status: 'completed' | 'failed' | 'unknown') => {
    const outcome: UploadProgress = { loaded: 0, status };
    setProgress(key, bucket, outcome);
    setTimeout(() => forgetProgress(key, bucket, outcome), PROGRESS_TTL_MS).unref();
  };

  // Abort an ongoing upload, and answer once it is known what became of it
  fastify.get<{ Params: { encodedKey: string }; Querystring: { bucket?: string } }>(
    '/abort-upload/:encodedKey',
    { schema: bucketQuery },
    async (req, reply) => {
      const { bucket } = req.query;
      const uploads = [...(activeUploads.get(base64Decode(req.params.encodedKey)) ?? [])].filter(
        (upload) => bucket === undefined || upload.bucket === bucket,
      );
      if (uploads.length === 0) {
        return reply.send({ message: 'No upload to abort' });
      }

      uploads.forEach((upload) => upload.cancel());
      // A storing request can hang for as long as the client's retries last
      const outcomes = await Promise.all(
        uploads.map((upload) => {
          let timer: NodeJS.Timeout | undefined;
          const tooLong = new Promise<UploadOutcome>((resolve) => {
            // Cancelled before its storing request was sent, an upload can no longer send it
            timer = setTimeout(() => resolve(upload.commitSent() ? 'unknown' : 'not stored'), ABORT_WAIT_MS);
          });
          return Promise.race([upload.outcome, tooLong]).finally(() => clearTimeout(timer));
        }),
      );
      if (outcomes.includes('stored')) {
        return reply.code(HttpStatus.CONFLICT).send({
          error: 'UploadCompleted',
          message: 'Too late to abort: the object has been stored',
        });
      }
      if (outcomes.includes('unknown')) {
        return reply.code(HttpStatus.BAD_GATEWAY).send({
          error: 'UploadOutcomeUnknown',
          message: 'The storage has not confirmed either way: the object may or may not be stored',
        });
      }
      return reply.send({ message: 'Upload aborted' });
    },
  );

  // Create an empty folder, which S3 only knows through a marker object in it. Nothing that exists
  // is replaced: a folder with any object in it is reported as existing
  fastify.post<{ Params: ObjectParams }>('/folder/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { bucketName, encodedKey } = req.params;
    const { s3Client } = getS3Config();
    const prefix = `${base64Decode(encodedKey).replace(/\/+$/, '')}/`;
    const exists = () =>
      reply.code(HttpStatus.CONFLICT).send({ error: 'FolderExists', message: 'This folder already exists' });
    const marker = { Bucket: bucketName, Key: `${prefix}.s3keep`, Body: '', ContentLength: 0 };

    try {
      const found = await s3Client.send(new ListObjectsV2Command({ Bucket: bucketName, Prefix: prefix, MaxKeys: 1 }));
      if (found.KeyCount || found.Contents?.length) return exists();

      try {
        // Only one of two requests at the same time stores it
        await s3Client.send(new PutObjectCommand({ ...marker, IfNoneMatch: '*' }));
      } catch (error: any) {
        // Not every S3 service has conditional writes: the check above is all there is then
        if (error.name !== 'NotImplemented' && error.$metadata?.httpStatusCode !== 501) throw error;
        await s3Client.send(new PutObjectCommand(marker));
      }
      return reply.send({ message: 'Folder created' });
    } catch (error: any) {
      const status = error.$metadata?.httpStatusCode;
      // ConditionalRequestConflict: another request for the same key is being stored
      if (status === 412 || error.name === 'ConditionalRequestConflict') return exists();
      if (isNameTooLong(error, marker.Key)) {
        return reply.code(HttpStatus.BAD_REQUEST).send({ error: 'KeyTooLong', message: LONG_NAME_MESSAGE });
      }
      await handleS3Error(error, reply, req.log);
      return reply;
    }
  });

  // Upload an object to a bucket
  fastify.post<{ Params: ObjectParams }>('/upload/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { bucketName, encodedKey } = req.params;
    const { s3Client } = getS3Config();
    const key = base64Decode(encodedKey);

    // Listed from the start, so that an abort finds the upload before its file arrives
    const cancellation = new AbortController();
    const { client, commitSent, outcomeOfFailure } = cancellableUpload(s3Client, cancellation.signal);
    let receiving = false;
    let settle: (outcome: UploadOutcome) => void = () => undefined;
    const active: ActiveUpload = {
      bucket: bucketName,
      cancel: () => {
        cancellation.abort();
        // With no file yet there is nothing that could still be stored
        if (!receiving) settle('not stored');
      },
      commitSent,
      outcome: new Promise((resolve) => (settle = resolve)),
    };
    const uploads = activeUploads.get(key) ?? new Set<ActiveUpload>();
    activeUploads.set(key, uploads.add(active));

    // A client that leaves before the answer has cancelled
    const abortIfUnanswered = () => {
      if (!reply.raw.writableEnded) cancellation.abort();
    };
    reply.raw.on('close', abortIfUnanswered);

    try {
      const maxSize = getMaxFileSizeBytes();
      const data = await req.file({ limits: { fileSize: maxSize } });
      receiving = true;

      if (!data) {
        reply.status(400).send({
          error: 'File not found',
          message: 'File not found in request',
        });
        req.log.warn('File not found in request');
        return;
      }

      // At the limit the plugin ends the stream as if the file were complete, so that S3 would
      // store the cut file. Fail the stream instead, which makes the upload abort.
      const sizeGuard = new Transform({
        transform(chunk, _encoding, callback) {
          callback(null, chunk);
        },
        flush(callback) {
          callback(data.file.truncated ? new Error('File too large') : null);
        },
      });
      // Errors reach the upload through the returned stream
      const fileStream = pipeline(data.file, sizeGuard, () => undefined);

      // End the file, or a cancelled upload waits for the rest of it forever and its parts are
      // never removed
      const endFile = () => fileStream.destroy(new Error('Upload aborted'));
      cancellation.signal.addEventListener('abort', endFile);
      if (cancellation.signal.aborted) endFile();

      setProgress(key, bucketName, { loaded: 0, status: 'uploading' });

      const target = {
        Bucket: bucketName,
        Key: key,
        Body: fileStream,
      };

      try {
        const upload = new Upload({
          client,
          ...multipartSettings(maxSize),
          leavePartsOnError: false, // optional manually handle dropped parts
          params: target,
        });

        // Throttled progress tracking to prevent memory leaks
        const PROGRESS_THRESHOLD = 1024 * 1024; // 1MB
        let lastReported = 0;

        const throttledProgress = (loaded: number) => {
          // Only update progress every 1MB
          if (loaded - lastReported >= PROGRESS_THRESHOLD) {
            setProgress(key, bucketName, { loaded, status: 'uploading' });
            lastReported = loaded;
          }
        };

        // Use uploadWithCleanup to ensure event listeners are removed
        await uploadWithCleanup(upload, throttledProgress);
        settle('stored');
        finishProgress(key, bucketName, 'completed');
        // Only the first file of a request is stored. Any further one has to be read, or a client
        // that is still sending it never sees the answer
        discardBody(req.raw);
        reply.send({ message: 'Object uploaded successfully' });
      } catch (e: any) {
        req.log.error({ error: sanitizeErrorForLogging(e) }, 'Upload failed');
        const outcome = outcomeOfFailure(e);
        settle(outcome);
        finishProgress(key, bucketName, outcome === 'unknown' ? 'unknown' : 'failed');
        discardBody(req.raw);
        if (data.file.truncated) {
          await reply.code(HttpStatus.PAYLOAD_TOO_LARGE).send({
            error: 'PayloadTooLarge',
            message: `File too large. Maximum size is ${formatBytes(maxSize)}`,
          });
        } else if (cancellation.signal.aborted && !commitSent()) {
          // Whatever the failure looks like, a cancel is what caused it
          await reply.code(HttpStatus.CLIENT_CLOSED_REQUEST).send({
            error: 'AbortError',
            message: 'Upload aborted',
          });
        } else if (isNameTooLong(e, key)) {
          await reply.code(HttpStatus.BAD_REQUEST).send({ error: 'KeyTooLong', message: LONG_NAME_MESSAGE });
        } else if (e instanceof EarlierUploadPendingError) {
          await reply.code(HttpStatus.SERVICE_UNAVAILABLE).send({ error: e.name, message: e.message });
        } else {
          await handleS3Error(e, reply, req.log);
        }
      }
    } finally {
      // No effect if the upload has already said what became of it
      settle('not stored');
      reply.raw.off('close', abortIfUnanswered);
      uploads.delete(active);
      if (uploads.size === 0) activeUploads.delete(key);
    }
  });

  // NOTE: Old HuggingFace import implementation removed to fix memory leaks
  // Use POST /huggingface-import with transferQueue instead

  // Interface for HuggingFace import request
  interface HuggingFaceImportRequest {
    destinationType?: 's3' | 'local'; // Optional for backward compatibility, defaults to 's3'
    localLocationId?: string; // Required if destinationType === 'local'
    localPath?: string; // Required if destinationType === 'local'
    bucketName?: string; // Required if destinationType === 's3'
    modelId: string;
    hfToken?: string;
    prefix?: string;
    include?: string[]; // optional glob patterns on rfilename; any-match; empty/absent = all
    exclude?: string[]; // optional glob patterns; a match drops the file (wins over include)
  }

  // Why a call to the HuggingFace API failed: its status and reason, never the token
  const logHfFailure = (req: FastifyRequest, message: string, error: any, token: string) => {
    const body = error.response?.data?.error;
    const reason = String(typeof body === 'string' ? body : error.message);
    req.log.error(
      {
        status: error.response?.status,
        code: error.code,
        reason: token ? reason.split(token).join('[REDACTED]') : reason,
      },
      message,
    );
  };

  // Helper function to download a HuggingFace file to S3 or local storage
  async function downloadHuggingFaceFile(
    fileJob: TransferFileJob,
    destinationType: 's3' | 'local',
    hfToken: string | undefined,
    onProgress: (loaded: number) => void,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const { sourcePath, destinationPath } = fileJob;

    // Memory profiling: Start of HF download
    const fileName = path.basename(sourcePath);
    logMemory(`[HF] Start download: ${fileName}`);

    // Parse destination path
    // Format: "s3:bucketName/path" or "local:locationId/path"
    const colonIndex = destinationPath.indexOf(':');
    if (colonIndex === -1) {
      throw new Error(`Invalid destination path format: ${destinationPath}`);
    }

    const destRemainder = destinationPath.substring(colonIndex + 1);
    const firstSlash = destRemainder.indexOf('/');
    if (firstSlash === -1) {
      throw new Error(`Invalid destination path format: ${destinationPath}`);
    }

    const destLoc = destRemainder.substring(0, firstSlash);
    const destPath = destRemainder.substring(firstSlash + 1);

    // Fetch from HuggingFace with native https module (zero buffering)
    const proxies = getProxyConfig();

    const tokenHost = new URL(sourcePath).host;

    // Recursive function to follow redirects
    // async, so that whatever it throws, also on a redirect, fails the file and nothing else
    const makeRequest = async (
      currentUrl: string,
      redirectCount = 0,
    ): Promise<{ stream: Readable; contentLength: number }> => {
      // Prevent infinite redirect loops
      if (redirectCount > 10) {
        throw new Error('Too many redirects (max 10)');
      }

      const url = new URL(currentUrl);

      // Prepare request options
      const requestOptions: any = {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        // The token is for Hugging Face only: a redirect elsewhere, such as to the storage
        // host, comes with its own signed URL and must not get it
        headers:
          hfToken && url.protocol === 'https:' && url.host === tokenHost ? { Authorization: `Bearer ${hfToken}` } : {},
        signal: abortSignal, // Add abort signal to cancel HTTP request
        // A connection of its own, closed after use. One from Node's shared agent can carry the
        // short idle limit that the server's keep-alive header set, with a listener of an earlier
        // request that closes it: the download would end after a few seconds without traffic
        agent: false,
      };

      // Add proxy agent if configured. Decided per request, as redirects change the host
      const { httpProxy, httpsProxy } = proxiesFor(currentUrl, proxies);
      if (url.protocol === 'https:' && httpsProxy) {
        requestOptions.agent = new TunnelAgent(httpsProxy);
      } else if (url.protocol === 'http:' && httpProxy) {
        requestOptions.agent = new HttpProxyAgent(httpProxy);
      }

      return new Promise<{ stream: Readable; contentLength: number }>((resolve, reject) => {
        let response: IncomingMessage | undefined;
        const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(requestOptions, (res) => {
          response = res;
          const statusCode = res.statusCode || 0;

          // Only the body of the file is watched further
          if (statusCode === 200) watch.answered(res);
          else watch.stop();

          // Handle redirects (301, 302, 307, 308)
          if (statusCode >= 300 && statusCode < 400) {
            const location = res.headers.location;
            if (!location) {
              reject(new Error(`Redirect response missing Location header (${statusCode})`));
              return;
            }

            // Its body is of no use, and the connection is not used again
            res.destroy();

            // Resolve relative URLs against current URL (e.g., '/api/cache/file')
            let redirectUrl: URL;
            try {
              redirectUrl = new URL(location, currentUrl);
            } catch {
              reject(new Error(`Redirect response with an invalid Location header (${statusCode})`));
              return;
            }

            // Follow redirect recursively
            makeRequest(redirectUrl.href, redirectCount + 1)
              .then(resolve)
              .catch(reject);
            return;
          }

          // Handle success (200)
          if (statusCode === 200) {
            const contentLength = parseInt(res.headers['content-length'] || '0', 10);
            // It may fail, on a cancel or in silence, before the destination is ready to read it
            res.on('error', () => undefined);
            resolve({ stream: res, contentLength });
            return;
          }

          // Handle errors (non-200, non-redirect)
          res.destroy();
          reject(new Error(`HTTP request failed: ${statusCode} ${res.statusMessage || 'Unknown error'}`));
        });

        // A server that stops sending would otherwise hold the import for good. Rejected here
        // too: a request that has no connection yet, as behind a silent proxy, reports no error
        const watch = watchSilence(req, HF_IDLE_TIMEOUT_MS, () => {
          const silent = new Error('Hugging Face sent nothing for 5 minutes');
          reject(silent);
          response?.destroy(silent);
          req.destroy(silent);
        });
        const cancelled = () => {
          watch.stop();
          reject(Object.assign(new Error('Transfer cancelled'), { name: 'AbortError' }));
        };
        abortSignal.addEventListener('abort', cancelled, { once: true });
        req.once('close', () => {
          watch.stop();
          abortSignal.removeEventListener('abort', cancelled);
        });

        // The message of the failed file is what the user sees
        req.on('error', (error) => {
          watch.stop();
          const refused = describeCertificateError(error);
          reject(refused ? new Error(refused.message) : error);
        });
        req.end();
      });
    };

    // Looked up before the download starts, so that no stream waits without a consumer
    const replaced = destinationType === 's3' && (await s3ObjectExists(destLoc, destPath));

    // Make initial request (will follow redirects automatically)
    const { stream, contentLength } = await makeRequest(sourcePath);

    fileJob.size = contentLength;

    // Memory profiling: HTTP response received
    const sizeInMB = (contentLength / (1024 * 1024)).toFixed(2);
    logMemory(`[HF] Response received: ${fileName} (${sizeInMB} MB)`);

    // Track progress with throttling to prevent memory leaks
    const progressTransform = createProgressTransform(onProgress);

    // Memory profiling: Before pipeline setup
    logMemory(`[HF] Before pipeline: ${fileName}`);

    try {
      // Write to destination
      if (destinationType === 's3') {
        // Upload to S3
        const { s3Client } = getS3Config();

        // Use PassThrough stream to combine axios stream with progress tracking
        // while maintaining backpressure control
        const passThrough = new PassThrough({
          highWaterMark: 64 * 1024, // 64KB chunks - prevents excessive buffering
        });

        // Pipeline with native backpressure: http → progress → passthrough
        const release = destroyOnAbort(abortSignal, stream, progressTransform);
        const pipelinePromise = pipelineAsync(stream, progressTransform, passThrough);

        // Upload reads from passthrough with proper backpressure
        const upload = new Upload({
          client: abortableParts(s3Client, abortSignal),
          ...multipartSettings(contentLength),
          params: {
            Bucket: destLoc,
            Key: destPath,
            Body: passThrough,
          },
        });

        // Wait for both to complete: the upload can still store the object after the download failed
        const uploading = upload.done().catch((error) => {
          passThrough.destroy();
          stream.destroy();
          throw error;
        });
        const [uploaded, piped] = await Promise.allSettled([uploading, pipelinePromise]);
        release();
        if (uploaded.status === 'fulfilled') {
          await recordS3Write(fileJob, destLoc, destPath, replaced, uploaded.value?.ETag);
        }
        if (uploaded.status === 'rejected') throw uploaded.reason;
        if (piped.status === 'rejected') throw piped.reason;

        // Memory profiling: S3 upload complete
        logMemory(`[HF] S3 upload complete: ${fileName}`);
      } else {
        // Write to local storage
        // First, ensure parent directory structure exists
        await createParentDirectories(destLoc, destPath);

        // Now validate the full file path (will succeed because parent exists)
        const absolutePath = await validateDestinationPath(destLoc, destPath);

        // Stream to file with native backpressure
        const destination = `local:${destLoc}/${destPath}`;
        await writeLocalFile(fileJob, destination, absolutePath, abortSignal, async (tempPath) => {
          const release = destroyOnAbort(abortSignal, stream, progressTransform);
          try {
            await pipelineAsync(stream, progressTransform, createWriteStream(tempPath));
          } finally {
            release();
          }
        });

        // Memory profiling: Local file write complete
        logMemory(`[HF] Local write complete: ${fileName}`);
      }
    } catch (error) {
      // Memory profiling: Error occurred
      logMemory(`[HF] Error during transfer: ${fileName}`);

      // Critical: Destroy streams on error to prevent memory leaks
      stream.destroy();
      progressTransform.destroy();
      throw error;
    }
  }

  // New POST route for HuggingFace import with local storage support
  fastify.post<{ Body: HuggingFaceImportRequest }>(
    '/huggingface-import',
    async (req: FastifyRequest, reply: FastifyReply) => {
      logAccess(req);

      // 🔐 SECURITY: Rate limiting for HuggingFace imports (each import pays an outbound fetch plus the O(files × patterns) match)
      const clientIp = req.ip || 'unknown';
      const rateLimitKey = `hf-import:${clientIp}`;

      if (checkRateLimit(rateLimitKey, RATE_LIMIT_HF_IMPORT, RATE_LIMIT_WINDOW_MS)) {
        const retryAfter = getRateLimitResetTime(rateLimitKey);
        return reply.code(HttpStatus.TOO_MANY_REQUESTS).send({
          error: 'RateLimitExceeded',
          message: `Too many HuggingFace import requests. Maximum ${RATE_LIMIT_HF_IMPORT} per minute.`,
          retryAfter,
        });
      }

      const body = req.body as HuggingFaceImportRequest;
      const {
        destinationType = 's3', // Default to 's3' for backward compatibility
        localLocationId,
        localPath,
        bucketName,
        modelId,
        hfToken: requestHfToken,
        prefix,
        include,
        exclude,
      } = body;

      // Use HF token from request or fall back to configured token. The placeholder that the
      // settings API returns in place of the token means the configured one too.
      const hfToken = requestHfToken ? resolveSecret(requestHfToken, getHFConfig()) : getHFConfig();
      if (hfToken === null) {
        return reply.code(HttpStatus.BAD_REQUEST).send({
          error: 'InvalidHfToken',
          message: 'No token is configured; provide a real hfToken instead of the redaction placeholder',
        });
      }

      // Validate include/exclude glob pattern lists
      for (const [field, patterns] of [
        ['include', include],
        ['exclude', exclude],
      ] as const) {
        if (patterns !== undefined) {
          const valid =
            Array.isArray(patterns) &&
            patterns.length <= 100 &&
            patterns.every(
              (p) =>
                typeof p === 'string' &&
                p.trim().length >= 1 &&
                p.trim().length <= 512 &&
                !p.trim().startsWith('!') &&
                !p.includes('{') &&
                !p.includes('}'),
            );
          if (!valid) {
            return reply.code(HttpStatus.BAD_REQUEST).send({
              error: 'ValidationError',
              message: `${field} must be an array of at most 100 non-empty glob patterns of at most 512 characters, without negation and without brace expansion`,
            });
          }
        }
      }

      // Validate destination parameters
      if (destinationType === 's3' && !bucketName) {
        return reply.code(HttpStatus.BAD_REQUEST).send({
          error: 'ValidationError',
          message: 'bucketName is required for S3 destination',
        });
      }

      if (destinationType === 'local') {
        if (!localLocationId || localPath === undefined) {
          return reply.code(HttpStatus.BAD_REQUEST).send({
            error: 'ValidationError',
            message: 'localLocationId and localPath are required for local destination',
          });
        }

        // Validate local path
        try {
          await validatePath(localLocationId, localPath);
        } catch (error: any) {
          return reply.code(HttpStatus.BAD_REQUEST).send({
            error: 'ValidationError',
            message: `Invalid local storage path: ${error.message}`,
          });
        }
      }

      // Found out here: each file would fail with no more than "UnknownError"
      if (destinationType === 's3') {
        try {
          await getS3Config().s3Client.send(new HeadBucketCommand({ Bucket: bucketName }), {
            abortSignal: AbortSignal.timeout(BUCKET_CHECK_TIMEOUT_MS),
          });
        } catch (error: any) {
          // Anything else is left to the transfer, which may still be allowed to write
          if (error?.$metadata?.httpStatusCode === HttpStatus.NOT_FOUND) {
            return reply
              .code(HttpStatus.NOT_FOUND)
              .send({ error: 'NoSuchBucket', message: 'The bucket does not exist' });
          }
        }
      }

      // Fetch model info from HuggingFace
      let modelInfo: any;
      const modelInfoLimit = AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS);
      try {
        const modelInfoUrl = 'https://huggingface.co/api/models/' + modelId;
        const { httpProxy, httpsProxy } = proxiesFor(modelInfoUrl, getProxyConfig());
        const axiosOptions: AxiosRequestConfig = {
          headers: hfToken ? { Authorization: `Bearer ${hfToken}` } : {},
          signal: modelInfoLimit,
          // Without this, axios would apply the proxy variables with its own NO_PROXY rules
          ...(shouldBypassProxy(modelInfoUrl) && { proxy: false }),
        };

        if (modelInfoUrl.startsWith('https://') && httpsProxy) {
          axiosOptions.httpsAgent = new HttpsProxyAgent(httpsProxy);
          axiosOptions.proxy = false;
        } else if (modelInfoUrl.startsWith('http://') && httpProxy) {
          axiosOptions.httpAgent = new HttpProxyAgent(httpProxy);
          axiosOptions.proxy = false;
        }

        modelInfo = await axios.get(modelInfoUrl, axiosOptions);
      } catch (error: any) {
        logHfFailure(req, 'Error fetching model info from HuggingFace', error, hfToken);
        const refused = describeCertificateError(error);
        if (refused) return reply.code(HttpStatus.INTERNAL_SERVER_ERROR).send(refused);
        if (modelInfoLimit.aborted) return reply.code(504).send(connectionTimedOut);
        // A private model. The `error` field tells Hugging Face's answer from a proxy's page
        const status = error.response?.status;
        if (
          (status === HttpStatus.UNAUTHORIZED || status === HttpStatus.FORBIDDEN) &&
          typeof error.response.data?.error === 'string'
        ) {
          // Not a 401, which would end the user's session with S4
          return reply.code(HttpStatus.FORBIDDEN).send({
            error: 'HuggingFaceAccessDenied',
            message:
              'Hugging Face refused access to this model. A private model needs a HuggingFace token that may read it, ' +
              'and a model that does not exist can be answered the same way.',
          });
        }
        return reply.code(testFailureStatus(error.response?.status || 500)).send({
          error: error.response?.data?.error || 'HuggingFace API error',
          message: error.response?.data?.error || 'Error fetching model info from HuggingFace',
        });
      }

      if (!Array.isArray(modelInfo.data?.siblings)) {
        return reply.code(HttpStatus.BAD_GATEWAY).send({
          error: 'HuggingFace API error',
          message: 'The answer about the model has no list of files',
        });
      }

      // Check if model is gated and user is authorized
      const modelGated = modelInfo.data.gated;
      if (modelGated !== false && hfToken) {
        const tokenCheckLimit = AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS);
        try {
          const whoAmIUrl = 'https://huggingface.co/api/whoami-v2';
          const { httpProxy, httpsProxy } = proxiesFor(whoAmIUrl, getProxyConfig());
          const axiosOptions: AxiosRequestConfig = {
            headers: { Authorization: `Bearer ${hfToken}` },
            signal: tokenCheckLimit,
            ...(shouldBypassProxy(whoAmIUrl) && { proxy: false }),
          };

          if (whoAmIUrl.startsWith('https://') && httpsProxy) {
            axiosOptions.httpsAgent = new HttpsProxyAgent(httpsProxy);
            axiosOptions.proxy = false;
          } else if (whoAmIUrl.startsWith('http://') && httpProxy) {
            axiosOptions.httpAgent = new HttpProxyAgent(httpProxy);
            axiosOptions.proxy = false;
          }

          await axios.get(whoAmIUrl, axiosOptions);
        } catch (error: any) {
          logHfFailure(req, 'HuggingFace token check failed', error, hfToken);
          const refused = describeCertificateError(error);
          if (refused) return reply.code(HttpStatus.INTERNAL_SERVER_ERROR).send(refused);
          if (tokenCheckLimit.aborted) return reply.code(504).send(connectionTimedOut);
          // Not a 401, which would end the user's session with S4
          return reply.code(HttpStatus.FORBIDDEN).send({
            error: 'HuggingFaceAccessDenied',
            message: 'This model requires a valid HuggingFace token to be downloaded, or you are not authorized.',
          });
        }
      } else if (modelGated !== false && !hfToken) {
        return reply.code(HttpStatus.FORBIDDEN).send({
          error: 'HuggingFaceAccessDenied',
          message: 'This model is gated and requires a HuggingFace token.',
        });
      }

      // Get model files
      const modelFiles: Siblings = modelInfo.data.siblings;

      const { selected, excludedCount } = selectHfFiles(modelFiles, include, exclude);
      if (selected.length === 0) {
        return reply.code(HttpStatus.BAD_REQUEST).send({
          error: 'ValidationError',
          message: `No files in ${modelId} match the include/exclude filters`,
        });
      }

      // Create transfer jobs
      const files = selected.map((file) => {
        const fileUrl = `https://huggingface.co/${modelId}/resolve/main/${file.rfilename}`;

        // Normalize paths to remove trailing slashes to avoid double-slash issues
        const normalizedPrefix = prefix ? prefix.replace(/\/$/, '') : '';
        const normalizedLocalPath = localPath ? localPath.replace(/\/$/, '') : '';

        const destinationPath =
          destinationType === 's3'
            ? `s3:${bucketName}/${normalizedPrefix ? `${normalizedPrefix}/` : ''}${modelId}/${file.rfilename}`
            : `local:${localLocationId}/${
                normalizedLocalPath ? `${normalizedLocalPath}/` : ''
              }${modelId}/${file.rfilename}`;

        return {
          sourcePath: fileUrl,
          destinationPath,
          size: 0, // Will be tracked during transfer
        };
      });

      // Queue transfer job
      const jobId = transferQueue.queueJob(
        'huggingface',
        files,
        async (fileJob, onProgress, abortSignal) => {
          await downloadHuggingFaceFile(fileJob, destinationType, hfToken, onProgress, abortSignal).catch(
            explainLongName(fileJob.destinationPath),
          );
        },
        {
          modelId,
          destinationType,
          destination: destinationType === 's3' ? bucketName : localLocationId,
          path: destinationType === 's3' ? prefix : localPath,
          include,
          exclude,
          totalFiles: modelFiles.length,
          selectedFiles: files.length,
          userId: req.user?.id, // mock admin id when authentication is disabled
        },
      );

      // Return job ID and SSE URL
      // SSE endpoint is at /api/transfer/progress/:jobId
      // Return relative path (frontend prepends backend_api_url which includes /api)
      return reply.send({
        message: 'Model import started',
        jobId,
        sseUrl: `/transfer/progress/${jobId}`,
        fileCount: files.length,
        excludedCount,
      });
    },
  );

  // NOTE: Old GET /hf-import and /import-model-progress routes removed to fix memory leaks
  // Use POST /huggingface-import with /transfer/progress/:jobId instead

  // ========== Object Metadata Endpoints ==========

  /**
   * GET /metadata/:bucketName/:encodedKey
   * Returns object metadata (size, last modified, content type, etag, etc.)
   */
  fastify.get<{ Params: ObjectParams }>('/metadata/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params;
    const key = base64Decode(encodedKey);

    try {
      const command = new HeadObjectCommand({
        Bucket: bucketName,
        Key: key,
      });

      const response = await s3Client.send(command);

      reply.send({
        key,
        size: response.ContentLength || 0,
        lastModified: response.LastModified?.toISOString() || null,
        etag: response.ETag || null,
        contentType: response.ContentType || 'application/octet-stream',
        metadata: response.Metadata || {},
        storageClass: response.StorageClass || 'STANDARD',
      });
    } catch (error) {
      await handleS3Error(error, reply, req.log);
    }
  });

  /**
   * GET /tags/:bucketName/:encodedKey
   * Returns object tags
   */
  fastify.get<{ Params: ObjectParams }>('/tags/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params;
    const key = base64Decode(encodedKey);

    try {
      const command = new GetObjectTaggingCommand({
        Bucket: bucketName,
        Key: key,
      });

      const response = await s3Client.send(command);

      reply.send({
        tags: response.TagSet || [],
      });
    } catch (error) {
      await handleS3Error(error, reply, req.log);
    }
  });

  /**
   * PUT /tags/:bucketName/:encodedKey
   * Sets object tags (replaces all existing tags)
   */
  fastify.put<{ Params: ObjectParams; Body: ObjectTagsBody }>(
    '/tags/:bucketName/:encodedKey',
    { schema: putObjectTagsSchema },
    async (req, reply) => {
      logAccess(req);
      const { s3Client } = getS3Config();
      const { bucketName, encodedKey } = req.params;
      const key = base64Decode(encodedKey);
      const { tags } = req.body;

      try {
        const command = new PutObjectTaggingCommand({
          Bucket: bucketName,
          Key: key,
          Tagging: {
            TagSet: tags,
          },
        });

        await s3Client.send(command);

        reply.send({
          message: 'Tags updated successfully',
          tags,
        });
      } catch (error) {
        await handleS3Error(error, reply, req.log);
      }
    },
  );

  /**
   * DELETE /tags/:bucketName/:encodedKey
   * Removes all tags from an object
   */
  fastify.delete<{ Params: ObjectParams }>('/tags/:bucketName/:encodedKey', async (req, reply) => {
    logAccess(req);
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params;
    const key = base64Decode(encodedKey);

    try {
      const command = new DeleteObjectTaggingCommand({
        Bucket: bucketName,
        Key: key,
      });

      await s3Client.send(command);

      reply.send({
        message: 'Tags deleted successfully',
      });
    } catch (error) {
      await handleS3Error(error, reply, req.log);
    }
  });
};
