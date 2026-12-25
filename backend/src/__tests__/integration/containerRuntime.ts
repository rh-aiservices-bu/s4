/**
 * What the integration tests share to run the real RGW image.
 */
import { ChildProcess, execFileSync, spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';

export const REPOSITORY = path.resolve(__dirname, '../../../..');

/** The base image of docker/Dockerfile, so the version is bumped in one place */
export const baseImage = (): string => {
  const dockerfile = fs.readFileSync(path.join(REPOSITORY, 'docker/Dockerfile'), 'utf8');
  const froms = [...dockerfile.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)/gm)];
  return froms[froms.length - 1][1];
};

export const containerRuntime = (): string => {
  const candidates = process.env.CONTAINER_RUNTIME ? [process.env.CONTAINER_RUNTIME] : ['docker', 'podman'];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['info'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // try the next one
    }
  }
  throw new Error(`No working container runtime found (tried ${candidates.join(', ')})`);
};

/** Fetch the image beforehand: a first pull takes long, and interrupting it leaves no container */
export const pullImage = (runtime: string, image: string): void => {
  try {
    execFileSync(runtime, ['image', 'inspect', image], { stdio: 'ignore' });
  } catch {
    execFileSync(runtime, ['pull', image], { stdio: ['ignore', 'ignore', 'inherit'] });
  }
};

/**
 * Jest skips `afterAll` when it is interrupted, and signal handlers set here
 * never fire. So a detached shell, in its own process group, waits for its
 * input to close, which happens however this process ends, then cleans up. It
 * tries more than once in case `run` was still creating a container.
 */
export const cleanUpOnExit = (runtime: string, containers: string[], directory: string): ChildProcess => {
  const script =
    'cat >/dev/null; rm -rf "$1"; shift; for i in 1 2 3 4 5 6 7 8 9 10; do "$0" rm -f -v "$@" >/dev/null 2>&1; sleep 3; done';
  const child = spawn('sh', ['-c', script, runtime, directory, ...containers], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.unref();
  (child.stdin as net.Socket).unref();
  return child;
};
