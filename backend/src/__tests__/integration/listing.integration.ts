/**
 * Listings against the real RGW image with docker/config: they stay complete
 * after many multipart uploads.
 */
import {
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  paginateListObjectsV2,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { ChildProcess, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getS3Config } from '../../utils/config';
import {
  assertPortFree,
  baseImage,
  cleanUpOnExit,
  containerRuntime,
  pullImage,
  REPOSITORY,
  START_RGW,
  waitForRgw,
} from './containerRuntime';

const CONTAINER = `s4-listing-${process.pid}`;
// With RGW's default of 100 cached listings, they go wrong well before this
const UPLOADS = 400;
const PARALLEL = 8;

const createBucket = async (bucket: string): Promise<void> => {
  await getS3Config().s3Client.send(new CreateBucketCommand({ Bucket: bucket }));
};

/** One small part is enough: only the parts before the last one must be 5 MB */
const multipartUpload = async (Bucket: string, Key: string): Promise<void> => {
  const { s3Client } = getS3Config();
  const { UploadId } = await s3Client.send(new CreateMultipartUploadCommand({ Bucket, Key }));
  const { ETag } = await s3Client.send(new UploadPartCommand({ Bucket, Key, UploadId, PartNumber: 1, Body: 'x' }));
  await s3Client.send(
    new CompleteMultipartUploadCommand({
      Bucket,
      Key,
      UploadId,
      MultipartUpload: { Parts: [{ PartNumber: 1, ETag }] },
    }),
  );
};

const listKeys = async (Bucket: string): Promise<string[]> => {
  const keys: string[] = [];
  for await (const page of paginateListObjectsV2({ client: getS3Config().s3Client }, { Bucket })) {
    keys.push(...(page.Contents ?? []).map((object) => object.Key!));
  }
  return keys.sort();
};

describe('listings', () => {
  let runtime: string;
  let started = false;
  let directory: string | undefined;
  let watchdog: ChildProcess | undefined;

  beforeAll(async () => {
    runtime = containerRuntime();
    await assertPortFree(7480);
    const image = baseImage();
    pullImage(runtime, image);

    directory = fs.mkdtempSync(path.join(os.tmpdir(), 's4-listing-'));
    watchdog = cleanUpOnExit(runtime, [CONTAINER], directory);
    started = true;
    execFileSync(
      runtime,
      ['run', '-d', '--pull=never', '--name', CONTAINER, '--network', 'host', '--user', '0'].concat([
        '-v',
        `${path.join(REPOSITORY, 'docker/config')}:/etc/ceph/ceph.conf:ro,z`,
        '--entrypoint',
        'bash',
        image,
        '-c',
        START_RGW,
      ]),
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    await waitForRgw(runtime, CONTAINER);
  }, 600000);

  afterAll(async () => {
    watchdog?.stdin!.end();
    if (started) {
      execFileSync(runtime, ['rm', '-f', '-v', CONTAINER], { stdio: 'ignore' });
    }
    getS3Config().s3Client.destroy();
    if (directory) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);

  it('should stay complete after many multipart uploads', async () => {
    await createBucket('it-uploads');
    await createBucket('it-untouched');
    await getS3Config().s3Client.send(new PutObjectCommand({ Bucket: 'it-untouched', Key: 'kept', Body: 'x' }));

    // Listing while uploading is part of what made the listings go wrong
    const stored: string[] = [];
    while (stored.length < UPLOADS) {
      const batch = Array.from({ length: PARALLEL }, (_, index) => `object-${stored.length + index}`);
      await Promise.all(batch.map((key) => multipartUpload('it-uploads', key)));
      stored.push(...batch);

      expect(await listKeys('it-uploads')).toEqual([...stored].sort());
      expect(await listKeys('it-untouched')).toEqual(['kept']);
    }
  }, 120000);
});
