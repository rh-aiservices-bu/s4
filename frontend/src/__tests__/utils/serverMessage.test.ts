import { serverError } from '@app/utils/serverReason';

// Parsed already, as for requests that ask for JSON; bytes are read in serverReason.test.ts
const failed = (body: object) => ({ response: { data: body } });

describe('server errors that have a text of their own', () => {
  it.each([
    [{ error: 'NoSuchKey', message: 'The specified key does not exist.' }, 'File not found'],
    [{ error: 'NotFound', message: 'UnknownError' }, 'File not found'],
    [{ error: 'SignatureDoesNotMatch', message: 'UnknownError' }, 'Wrong S3 secret key'],
    [{ error: 'InvalidAccessKeyId', message: 'UnknownError' }, 'Unknown S3 access key'],
  ])('says what %j means', async (body, title) => {
    const said = await serverError(failed(body));
    expect(said.title).toBe(title);
    expect(said.message).not.toContain('UnknownError');
  });

  it('leaves other errors as the server says them', async () => {
    expect(await serverError(failed({ error: 'Not Found', message: 'No such folder' }))).toEqual({
      title: 'Not Found',
      message: 'No such folder',
    });
  });
});
