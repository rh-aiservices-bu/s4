import { describe, it, expect, jest } from '@jest/globals';
import { S3ServiceException } from '@aws-sdk/client-s3';
import { handleS3Error } from '../../utils/errorHandler';

describe('a status of the S3 server in the answer of S4', () => {
  it.each([
    [401, 502],
    [407, 502],
    [403, 403],
    [404, 404],
  ])('answers %i with %i', async (far, own) => {
    const reply = { code: jest.fn().mockReturnThis(), send: jest.fn() };
    const error = new S3ServiceException({
      name: 'Refused',
      message: 'no',
      $fault: 'client',
      $metadata: { httpStatusCode: far },
    });

    await handleS3Error(error, reply as never, { error: jest.fn() });

    expect(reply.code).toHaveBeenCalledWith(own);
  });
});
