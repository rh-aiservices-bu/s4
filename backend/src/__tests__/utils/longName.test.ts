import { explainLongName, LONG_NAME_MESSAGE } from '../../utils/longName';
import { getS3Config } from '../../utils/config';

jest.mock('../../utils/config', () => ({
  getS3Config: jest.fn(),
  isLocalRgwEndpoint: (url: string) => url === 'http://localhost:7480',
}));

describe('a copy or import to a name too long for the built-in storage', () => {
  const failure = Object.assign(new Error('UnknownError'), { $metadata: { httpStatusCode: 500 } });
  const long = `s3:bucket/${'x'.repeat(250)}/file.txt`;
  const at = (endpoint: string) => (getS3Config as jest.Mock).mockReturnValue({ endpoint });

  it('says why', () => {
    at('http://localhost:7480');

    expect(() => explainLongName(long)(failure)).toThrow(LONG_NAME_MESSAGE);
  });

  it.each([
    ['an external S3', 'https://s3.example.com', long],
    ['a short name', 'http://localhost:7480', 's3:bucket/file.txt'],
    ['a local destination', 'http://localhost:7480', `local:local-0/${'x'.repeat(250)}`],
  ])('passes the failure on for %s', (_label, endpoint, destination) => {
    at(endpoint);

    expect(() => explainLongName(destination)(failure)).toThrow(failure);
  });
});
