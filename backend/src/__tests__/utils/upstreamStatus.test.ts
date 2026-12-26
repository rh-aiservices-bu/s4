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

describe('an answer of the S3 server without an S3 body', () => {
  const answer = async (name: string, status: number) => {
    const reply = { code: jest.fn(() => reply), send: jest.fn() };
    const error = new S3ServiceException({
      name,
      $fault: 'server',
      $metadata: { httpStatusCode: status },
      message: 'UnknownError',
    });
    await handleS3Error(error, reply as never, { error: jest.fn() });
    return (reply.send.mock.calls[0] as unknown[])[0];
  };

  it('says the status instead of "Unknown / UnknownError"', async () => {
    expect(await answer('Unknown', 503)).toEqual({
      error: 'S3ServiceException',
      message: 'The storage server answered with status 503 and gave no reason',
    });
  });

  it('leaves "NotFound" of a HEAD request, which the web page knows', async () => {
    expect(await answer('NotFound', 404)).toEqual({ error: 'NotFound', message: 'UnknownError' });
  });
});
