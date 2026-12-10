'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { promisify } = require('node:util');
const { Client } = require('pg');
const { canonicalJson } = require('../declarations');
const { migrationRunner } = require('../data-client');
const { passClaims, PASS_TTL_S } = require('../../services/wasm-previews');

const LOOPBACK = '127.0.0.1';
const WORKSPACE = path.resolve(__dirname, '../../../runtime/wasm');

// Hosted workers ship both binaries. In a source checkout Cargo checks the
// pinned workspace before launch and reuses its build across edits and runs.
async function binaries(log) {
  const names = ['wasm-data', 'wasm-tables'];
  const dir = process.env.HOMEROOM_WASM_BIN_DIR;
  if (dir) {
    const paths = names.map(name => path.resolve(dir, name + (process.platform === 'win32' ? '.exe' : '')));
    for (const file of paths) await fs.promises.access(file, fs.constants.X_OK);
    return paths;
  }
  log('info', 'Preparing the table and data services (Cargo reuses its build).');
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)('cargo', [
      'build', '--locked', '--message-format=json-render-diagnostics', '-p', names[0], '-p', names[1],
    ], { cwd: WORKSPACE, maxBuffer: 32 << 20 }));
  } catch (err) {
    throw new Error(`Could not prepare the Rust services. Install Cargo and libclang, or set HOMEROOM_WASM_BIN_DIR to the matching binaries. ${err.stderr || err.message}`);
  }
  const artifacts = stdout.trim().split('\n').filter(Boolean).map(s => JSON.parse(s)).filter(a => a.executable);
  return names.map(name => {
    const file = artifacts.find(a => a.target.name === name)?.executable;
    if (!file) throw new Error(`Cargo did not build ${name}`);
    return file;
  });
}

function launch(file, env, readyMessage, children, log) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [], { env: { ...env, WASM_BIND_ADDR: LOOPBACK, PORT: '0', WORKERS: '2' }, stdio: ['ignore', 'ignore', 'pipe'] });
    children.set(child, new Promise(done => child.once('close', () => {
      children.delete(child);
      done();
    })));
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${path.basename(file)} did not start`)); }, 15000);
    let last = '';
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`${path.basename(file)} exited (${signal || code}): ${last}`));
    });
    const lines = createInterface({ input: child.stderr });
    lines.on('line', line => {
      last = line;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.msg === readyMessage) { clearTimeout(timer); resolve(event); }
      else if (event.lvl === 'error') log('error', event.msg);
    });
  });
}

async function startRuntime({ serverUrl, db, log }) {
  const pg = new Client({ connectionString: serverUrl }).connectionParameters;
  if (pg.ssl) throw new Error('The Rust data service uses a local PostgreSQL connection without TLS. Use the worker database, local PostgreSQL or the CLI’s Docker database.');
  const [dataFile, tablesFile] = await binaries(log);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const shared = { WASM_PASS_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') };
  const secret = crypto.randomBytes(32).toString('hex');
  const token = crypto.randomBytes(32).toString('hex');
  const children = new Map();
  const releases = new Map();
  let currentHash;
  const control = http.createServer((req, res) => {
    const hash = /^\/internal\/declarations\/([0-9a-f]{64})$/.exec(req.url)?.[1];
    const body = releases.get(hash)?.body;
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
  const onSignal = signal => {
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
    await new Promise((resolve, reject) => { control.once('error', reject); control.listen(0, LOOPBACK, resolve); });
    const data = await launch(dataFile, { ...shared, WASM_DATA_MODE: 'production', WASM_DB_SECRET: secret,
      WASM_PG_HOST: pg.host, WASM_PG_PORT: String(pg.port), DSVC_WATCH_PORT: '0',
    }, 'data service listening', children, log);
    const dataAddr = `${LOOPBACK}:${data.port}`;
    const tables = await launch(tablesFile, { ...shared, DSVC_URLS: dataAddr, DSVC_WATCH_PORT: String(data.watch_port),
      PLATFORM_INTERNAL_URL: `http://${LOOPBACK}:${control.address().port}`, WASM_RUNNER_TOKEN: token,
    }, 'table service listening', children, log);
    function sign(scope, declHash, person, moduleHash) {
      const claims = passClaims({ appId: 1, ses: 0, db, scope, declHash, moduleHash,
        userId: person?.id, username: person?.username, role: person?.role });
      const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return body + '.' + crypto.sign(null, Buffer.from(body), privateKey).toString('base64url');
    }
    return {
      password: crypto.createHmac('sha256', secret).update(db).digest('hex'),
      dataAddr, tablesUrl: `http://${tables.addr}`, sign, close,
      publish(project) {
        // A request signed immediately before a reload can still fetch its
        // declaration. Retire old ones once their table passes have expired.
        const now = Date.now();
        for (const [hash, release] of releases) {
          if (hash === currentHash) release.lastServed = now;
          else if (release.lastServed < now - PASS_TTL_S.get('tables') * 1000) releases.delete(hash);
        }
        currentHash = project.declHash;
        releases.set(currentHash, { body: canonicalJson(project.declarations), lastServed: now });
      },
      runStatement: migrationRunner({ db, sign: ({ declHash }) => sign('migrate', declHash), resolve: async () => [dataAddr] }),
    };
  } catch (err) {
    await close();
    throw err;
  }
}

module.exports = { startRuntime };
