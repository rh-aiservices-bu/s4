/**
 * docker/entrypoint.sh in the real RGW image: the S3 secret key stays out of the
 * container log. The base image has no Node.js, so with no restarts allowed the
 * web UI service gives up at once and each start ends by itself.
 */
import { ChildProcess, execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { baseImage, cleanUpOnExit, containerRuntime, pullImage, REPOSITORY } from './containerRuntime';

const SECRET = 'log-canary p@ss\'"$x\\y*?[z]';
const PREFIX = `s4-entrypoint-${process.pid}`;

describe('container entrypoint', () => {
  let runtime: string;
  let image: string;
  let directory: string;
  let watchdog: ChildProcess | undefined;
  const containers = { start: `${PREFIX}-start`, failure: `${PREFIX}-failure` };

  const createContainer = (container: string, options: string[] = []): string => {
    const mount = (file: string, target: string): string[] => ['-v', `${path.join(REPOSITORY, file)}:${target}:ro,z`];
    execFileSync(
      runtime,
      ['create', '--pull=never', '--name', container, '--user', '0', '-v', '/var/lib/ceph/radosgw'].concat(
        ['-e', `AWS_SECRET_ACCESS_KEY=${SECRET}`, '-e', 'S4_MAX_RESTARTS=0'],
        mount('docker/config', '/etc/ceph/ceph.conf'),
        mount('docker/entrypoint.sh', '/usr/local/bin/s4-entrypoint.sh'),
        mount('docker/xattr-preflight.sh', '/usr/local/bin/s4-xattr-preflight.sh'),
        options,
        ['--entrypoint', 'bash', image, '/usr/local/bin/s4-entrypoint.sh'],
      ),
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    return container;
  };

  /** Start the container, and return what that run wrote to stdout and stderr */
  const run = (container: string): string => {
    const result = spawnSync(runtime, ['start', '-a', container], { encoding: 'utf8', timeout: 60000 });
    if (result.error) {
      throw result.error;
    }
    return result.stdout + result.stderr;
  };

  beforeAll(() => {
    runtime = containerRuntime();
    image = baseImage();
    pullImage(runtime, image);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 's4-entrypoint-'));
    watchdog = cleanUpOnExit(runtime, Object.values(containers), directory);
  }, 600000);

  afterAll(() => {
    // Ending its input makes the watchdog run too, which is harmless
    watchdog?.stdin!.end();
    for (const container of Object.values(containers)) {
      spawnSync(runtime, ['rm', '-f', '-v', container], { stdio: 'ignore' });
    }
    if (directory) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);

  it('should report the user without printing the secret key, on a first start and a restart', () => {
    const container = createContainer(containers.start);

    const first = run(container);
    expect(first).toContain('[entrypoint] created S3 user s4admin');
    expect(first).not.toContain('log-canary');

    const second = run(container);
    expect(second).toContain('[entrypoint] S3 user s4admin already exists');
    expect(second).not.toContain('log-canary');
  }, 150000);

  it('should report why the user could not be created, without the secret key', () => {
    // Stands in for the admin tool: it puts the secret, its last argument, everywhere
    const tool = path.join(directory, 'failing-admin');
    fs.writeFileSync(
      tool,
      `#!/bin/bash
secret="\${!#}"
echo "{\\"secret_key\\": \\"$secret\\"}"
echo "debug secret=$secret" >&2
echo "could not create user: refused $secret" >&2
exit 1
`,
      { mode: 0o755 },
    );
    const container = createContainer(containers.failure, ['-v', `${tool}:/usr/bin/rgw-standalone-admin:ro,z`]);

    const output = run(container);
    expect(output).toContain('[entrypoint] could not create S3 user s4admin (exit status 1): could not create user');
    expect(output).toContain('refused ***');
    expect(output).not.toContain('log-canary');
    // The services are still started. Not "started rgw": the web UI, which gives up
    // at once here, can stop that service before it has said anything
    expect(output).toContain('[entrypoint] started nodejs');
  }, 90000);
});
