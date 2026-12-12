import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { Client } from './postgres.ts';
import type { Caller } from './persona.ts';
import type { Project } from './project.ts';

export type Log = (level: 'info' | 'warn' | 'error', text: string) => void;
type Children = Map<ChildProcess, Promise<void>>;
interface ServiceEvent { msg: string; lvl?: string; addr?: string; port?: number; watch_port?: number }
interface DeclarationEntry { body: string; expires: number }

const require = createRequire(import.meta.url);
const { canonicalJson } = require('../declarations');
const { passClaims, PASS_TTL_S } = require('../../shared/pass-claims');

const LOOPBACK = '127.0.0.1';
const WORKSPACE = path.resolve(import.meta.dirname, '../../../runtime/wasm');

// Hosted workers ship the service binaries and engines. In a source checkout Cargo checks the
// pinned workspace before launch and reuses its build across edits and runs.
async function binaries(names: string[], log: Log): Promise<string[]> {
  const dir = process.env.HOMEROOM_WASM_BIN_DIR;
  if (dir) {
    const paths = names.map(name => path.resolve(dir, name + (process.platform === 'win32' ? '.exe' : '')));
    for (const file of paths) await fs.promises.access(file, fs.constants.X_OK);
    return paths;
  }
  log('info', 'Preparing the Wasm runtime services (Cargo reuses its build).');
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)('cargo', [
      'build', '--locked', '--message-format=json-render-diagnostics', ...names.flatMap(name => ['-p', name]),
    ], { cwd: WORKSPACE, maxBuffer: 32 << 20 }));
  } catch (err) {
    throw new Error(`Could not prepare the Rust services. Install Cargo and libclang, or set HOMEROOM_WASM_BIN_DIR to the matching binaries. ${err instanceof Error && 'stderr' in err && err.stderr || String(err)}`);
  }
  const artifacts: { target: { name: string }; executable: string }[] = stdout.trim().split('\n').filter(Boolean).map(s => JSON.parse(s)).filter(a => a.executable);
  return names.map(name => {
    const file = artifacts.find(a => a.target.name === name)?.executable;
    if (!file) throw new Error(`Cargo did not build ${name}`);
    return file;
  });
}

function launch(file: string, env: NodeJS.ProcessEnv, readyMessage: string, children: Children, log: Log): Promise<ServiceEvent> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [], { env: { ...env, WASM_BIND_ADDR: LOOPBACK, PORT: '0', WORKERS: '2' }, stdio: ['ignore', 'ignore', 'pipe'] });
    children.set(child, new Promise(done => child.once('close', () => {
      children.delete(child);
      done();
    })));
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${path.basename(file)} did not start`)); }, 90000);
    let last = '';
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`${path.basename(file)} exited (${signal || code}): ${last}`));
    });
    const lines = createInterface({ input: child.stderr });
    lines.on('line', line => {
      last = line;
      let event: ServiceEvent;
      try { event = JSON.parse(line); } catch { return; }
      if (event.msg === readyMessage) { clearTimeout(timer); resolve(event); }
      else if (event.lvl === 'error') log('error', event.msg);
    });
  });
}

async function startRuntime({ serverUrl, db, log }: { serverUrl: string; db: string; log: Log }) {
  const pg = new Client({ connectionString: serverUrl }).connectionParameters;
  if (pg.ssl) throw new Error('The Rust data service uses a local PostgreSQL connection without TLS. Use the worker database, local PostgreSQL or the CLI’s Docker database.');
  const [dataFile, tablesFile] = await binaries(['wasm-data', 'wasm-tables'], log);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const shared = { WASM_PASS_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') };
  const secret = crypto.randomBytes(32).toString('hex');
  const token = crypto.randomBytes(32).toString('hex');
  const children: Children = new Map();
  const declarations = new Map<string, DeclarationEntry>();
  // Retain the previous release while requests signed before the switch
  // can still fetch it (function passes have the longer lifetime).
  function publishDeclarations(hash: string | null, body: string) {
    const now = Date.now();
    for (const [key, entry] of declarations) {
      if (entry.expires === Infinity) entry.expires = now + PASS_TTL_S.get('tables') * 1000;
      else if (entry.expires <= now) declarations.delete(key);
    }
    if (hash) declarations.set(hash, { body, expires: Infinity });
  }
  const control = http.createServer((req, res) => {
    const resource = /^\/internal\/declarations\/([0-9a-f]{64})$/.exec((req.url ?? '').split('?')[0]);
    const body = resource && declarations.get(resource[1])?.body;
    if (req.method !== 'GET' || !body || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  // Normal CLI shutdown awaits the children. A synchronous process exit
  // (including app test failing before serving) also releases its services.
  const stop = () => { for (const child of children.keys()) child.kill(); };
  process.once('exit', stop);
  // Signals bypass Node's exit hook by default. Leave graceful CLI shutdown
  // to its handler, and preserve default signal termination for other callers.
  const onSignal = (signal: NodeJS.Signals) => {
    stop();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  async function close() {
    process.off('exit', stop);
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    const exited = [...children.values()];
    stop();
    control.closeAllConnections();
    if (control.listening) await new Promise(r => control.close(r));
    await Promise.all(exited);
  }
  try {
    await new Promise<void>((resolve, reject) => { control.once('error', reject); control.listen(0, LOOPBACK, resolve); });
    const data = await launch(dataFile, { ...shared, WASM_DATA_MODE: 'production', WASM_DB_SECRET: secret,
      WASM_PG_HOST: pg.host, WASM_PG_PORT: String(pg.port), DSVC_WATCH_PORT: '0',
    }, 'data service listening', children, log);
    if (typeof data.port !== 'number' || typeof data.watch_port !== 'number') throw new Error('Missing data service ports');
    const dataAddr = `${LOOPBACK}:${data.port}`;
    const tables = await launch(tablesFile, { ...shared, DSVC_URLS: dataAddr, DSVC_WATCH_PORT: String(data.watch_port),
      PLATFORM_INTERNAL_URL: `http://${LOOPBACK}:${(control.address() as AddressInfo).port}`, WASM_RUNNER_TOKEN: token,
    }, 'table service listening', children, log);
    if (!tables.addr) throw new Error('Missing table service address');
    function sign(scope: 'watch' | 'tables', declHash: string | null, person: Caller) {
      const claims = passClaims({ appId: 1, ses: 0, db, scope, declHash,
        userId: person?.id, username: person?.username, role: person?.role });
      const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return body + '.' + crypto.sign(null, Buffer.from(body), privateKey).toString('base64url');
    }
    return {
      password: crypto.createHmac('sha256', secret).update(db).digest('hex'),
      tablesUrl: `http://${tables.addr}`, sign, close,
      publish(project: Project) {
        publishDeclarations(project.declHash, canonicalJson(project.declarations));
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export { startRuntime };
