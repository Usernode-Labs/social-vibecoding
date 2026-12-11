// The PostgreSQL server the dev host makes an app's database on: the one
// DATABASE_URL names (its login must be a superuser, as the platform's
// administrative login is: the schema step's revokes need one), else a
// container of the official image, with ICU, started once and kept for the
// next run:
//
//   homeroom-dev-postgres-17   postgres:17, on 127.0.0.1, a port Docker picks
//
// `docker rm -f homeroom-dev-postgres-17` removes it and every database the
// dev host made in it.

import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import type { Queryable } from '../../workflow/kernel/types.ts';

interface PgClient extends Queryable {
  connect(): Promise<void>;
  end(): Promise<void>;
  on(event: 'error', listener: (err: Error) => void): void;
  connectionParameters: { host: string; port: number; ssl: unknown };
}
export const { Client }: {
  Client: new (config: { connectionString: string; connectionTimeoutMillis?: number }) => PgClient;
} = createRequire(import.meta.url)('pg');

const DEFAULT_VERSION = '17';
const VERSIONS = new Set(['17', '18']);
const PASSWORD = 'homeroom-dev';
const READY_TIMEOUT_MS = 60 * 1000;

function containerName(version: string) {
  return `homeroom-dev-postgres-${version}`;
}

function docker(args: string[], { timeoutMs = 120 * 1000 } = {}) {
  return new Promise<string>((resolve, reject) => {
    execFile('docker', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const why = String(stderr || err.message).trim();
        reject(Object.assign(new Error(err.code === 'ENOENT'
          ? 'Docker is not installed or not on PATH: set DATABASE_URL to a PostgreSQL 17 or 18 server whose login is a superuser instead'
          : `docker ${args[0]} failed: ${why.slice(0, 400)}`), { code: err.code === 'ENOENT' ? 'no_docker' : 'docker_failed', stderr: why }));
      } else resolve(String(stdout).trim());
    });
  });
}

async function inspect(name: string) {
  try {
    const out = await docker(['inspect', '--format', '{{.State.Running}}', name]);
    return { exists: true, running: out === 'true' };
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'docker_failed' && 'stderr' in err && /No such object|no such container/i.test(String(err.stderr))) return { exists: false, running: false };
    throw err;
  }
}

async function hostPort(name: string) {
  const out = await docker(['port', name, '5432/tcp']);
  const line = out.split('\n').find((l) => l.startsWith('127.0.0.1:')) || out.split('\n')[0] || '';
  const port = Number(line.slice(line.lastIndexOf(':') + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Could not read the port of ${name}: ${out}`);
  return port;
}

async function waitReady(url: string, { timeoutMs = READY_TIMEOUT_MS } = {}) {
  const until = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < until) {
    const c = new Client({ connectionString: url, connectionTimeoutMillis: 2000 });
    c.on('error', () => {});
    try {
      await c.connect();
      await c.query('SELECT 1');
      await c.end();
      return;
    } catch (err) {
      last = err;
      await c.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`PostgreSQL did not answer at ${new URL(url).host}: ${last instanceof Error ? last.message : String(last ?? 'timed out')}`);
}

/**
 * The server to use: { url, container } where `url` is a superuser login on
 * its maintenance database. `databaseUrl` wins; else the container for
 * `version` ('17' or '18'), started (or made) if needed.
 */
async function ensurePostgres({ databaseUrl = null, version = DEFAULT_VERSION, log = () => {} }: { databaseUrl?: string | null; version?: string; log?: (text: string) => void } = {}) {
  if (databaseUrl) {
    await waitReady(databaseUrl, { timeoutMs: 5000 });
    return { url: databaseUrl, container: null };
  }
  const v = String(version);
  if (!VERSIONS.has(v)) throw new Error(`PostgreSQL ${v} is not one the platform runs: use 17 or 18`);
  const name = containerName(v);
  const state = await inspect(name);
  if (!state.exists) {
    log(`Starting PostgreSQL ${v} in Docker (${name}); the first run downloads the image.`);
    await docker([
      'run', '-d', '--name', name, '-e', `POSTGRES_PASSWORD=${PASSWORD}`, '-p', '127.0.0.1::5432',
      `postgres:${v}`, '-c', 'max_locks_per_transaction=1024',
    ], { timeoutMs: 10 * 60 * 1000 });
  } else if (!state.running) {
    log(`Starting ${name}.`);
    await docker(['start', name]);
  }
  const url = `postgres://postgres:${PASSWORD}@127.0.0.1:${await hostPort(name)}/postgres`;
  await waitReady(url);
  return { url, container: name };
}

async function removeContainer(version = DEFAULT_VERSION) {
  const name = containerName(String(version));
  const state = await inspect(name);
  if (state.exists) await docker(['rm', '-f', '-v', name]);
  return state.exists;
}

export { DEFAULT_VERSION, VERSIONS, containerName, ensurePostgres, removeContainer, waitReady };
