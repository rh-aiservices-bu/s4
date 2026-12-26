/**
 * Point the backend at the RGW container started by the tests. Runs before any
 * import, because utils/config reads the environment when it is loaded.
 */
process.env.AWS_ACCESS_KEY_ID = 's4admin';
process.env.AWS_SECRET_ACCESS_KEY = 's4secret';
process.env.AWS_DEFAULT_REGION = 'us-east-1';
process.env.AWS_S3_ENDPOINT = 'http://localhost:7480';

for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'AWS_SESSION_TOKEN']) {
  delete process.env[name];
}
