/**
 * Object keys that are exactly `.` or `..` are relative path segments, not valid names.
 * Longer keys that merely contain dots (`../`, `a/..`, `..a`, `...`) are ordinary names.
 */
import { S3ServiceException } from '@aws-sdk/client-s3';
import { InitializeMiddleware } from '@smithy/types';

export const isInvalidObjectName = (key: unknown): boolean => key === '.' || key === '..';

/** A bucket name is one path segment: not a relative one, and without separators */
export const isInvalidBucketSegment = (bucket: unknown): boolean =>
  typeof bucket === 'string' && (isInvalidObjectName(bucket) || bucket.includes('/'));

/** Shaped like an S3 error, so that handleS3Error answers 400 */
const invalidName = (name: string, message: string): S3ServiceException =>
  new S3ServiceException({ name, message, $fault: 'client', $metadata: { httpStatusCode: 400 } });

/** A code of its own: S3 servers answer InvalidObjectName for other reasons, and the UI translates this one */
export const relativeNameError = (): S3ServiceException =>
  invalidName('RelativeObjectName', 'Object names "." and ".." are not valid.');

export const unusableNameError = (): S3ServiceException =>
  invalidName('InvalidObjectName', 'A name is required, encoded as base64.');

export const invalidBucketNameError = (): S3ServiceException =>
  invalidName('InvalidBucketName', 'Bucket name is not valid.');

export const isInvalidNameError = (error: unknown): error is S3ServiceException =>
  error instanceof S3ServiceException && ['RelativeObjectName', 'InvalidBucketName'].includes(error.name);

/** `CopySource` is "bucket/key", URL-encoded, optionally followed by a query */
const copySourceKey = (copySource: string): string => {
  const source = decodeURIComponent(copySource.split('?')[0]).replace(/^\//, '');
  return source.slice(source.indexOf('/') + 1);
};

/** S3 client middleware: refuses a command with such a name */
export const objectNameGuard: InitializeMiddleware<any, any> = (next) => async (args) => {
  const { Bucket, Key, CopySource, Delete } = args.input as any;
  if (isInvalidBucketSegment(Bucket)) {
    throw invalidBucketNameError();
  }
  if (
    isInvalidObjectName(Key) ||
    (CopySource && isInvalidObjectName(copySourceKey(CopySource))) ||
    Delete?.Objects?.some((object: { Key?: string }) => isInvalidObjectName(object.Key))
  ) {
    throw relativeNameError();
  }
  return next(args);
};
