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
const { compileFunctions } = require('../functions-build');
const { sourceArchive } = require('../../services/wasm-runtime');
const { passClaims, PASS_TTL_S } = require('../../services/wasm-previews');

const LOOPBACK = '127.0.0.1';
const WORKSPACE = path.resolve(__dirname, '../../../runtime/wasm');

// Hosted workers ship the service binaries and engines. In a source checkout Cargo checks the
// pinned workspace before launch and reuses its build across edits and runs.
async function binaries(names, log) {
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
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.msg === readyMessage) { clearTimeout(timer); resolve(event); }
      else if (event.lvl === 'error') log('error', event.msg);
    });
  });
}

// Source checkouts reuse the exact engine artifacts built by Dockerfile.runner
// and the native esbuild pinned by the analyzer lockfile. Publish an entire
// tool directory atomically so concurrent CLI commands never see half a build.
async function runnerTools(log) {
  if (process.env.HOMEROOM_WASM_ASSET_DIR) {
    return { assets: process.env.HOMEROOM_WASM_ASSET_DIR, esbuild: process.env.WASM_ESBUILD || path.join(process.env.HOMEROOM_WASM_ASSET_DIR, 'esbuild') };
  }
  const hash = crypto.createHash('sha256');
  function fingerprint(rel) {
    const file = path.join(WORKSPACE, rel);
    if (fs.statSync(file).isDirectory()) {
      for (const entry of fs.readdirSync(file).sort()) {
        if (!['node_modules', 'target', '.git'].includes(entry)) fingerprint(path.join(rel, entry));
      }
    } else hash.update(rel).update('\0').update(fs.readFileSync(file)).update('\0');
  }
  for (const input of ['Dockerfile.runner', 'intl', 'plugin', 'runner/analyzer', 'stylesheet']) fingerprint(input);
  const target = path.join(WORKSPACE, 'target');
  const tools = path.join(target, `dev-tools-${process.platform}-${process.arch}-${hash.digest('hex')}`);
  const esbuild = path.join(tools, 'esbuild');
  if (!fs.existsSync(esbuild)) {
    await fs.promises.mkdir(target, { recursive: true });
    const tmp = await fs.promises.mkdtemp(path.join(target, 'dev-tools-build-'));
    try {
      log('info', 'Preparing the Wasm engines and native bundler. Subsequent runs reuse them.');
      const run = promisify(execFile);
      await run('docker', ['buildx', 'build', '--target', 'dev-assets', '--output', `type=local,dest=${tmp}`,
        '-f', 'Dockerfile.runner', '.'], { cwd: WORKSPACE, maxBuffer: 16 << 20 });
      for (const name of ['package.json', 'package-lock.json']) {
        await fs.promises.copyFile(path.join(WORKSPACE, 'runner/analyzer', name), path.join(tmp, name));
      }
      await run('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit'], { cwd: tmp });
      await fs.promises.copyFile(path.join(tmp, 'node_modules', '@esbuild', `${process.platform}-${process.arch}`, 'bin/esbuild'), path.join(tmp, 'esbuild'));
      await fs.promises.rm(path.join(tmp, 'node_modules'), { recursive: true });
      try { await fs.promises.rename(tmp, tools); } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(err.code) || !fs.existsSync(esbuild)) throw err;
      }
    } finally { await fs.promises.rm(tmp, { recursive: true, force: true }); }
  }
  return { assets: tools, esbuild };
}

async function startRuntime({ serverUrl, db, log }) {
  const pg = new Client({ connectionString: serverUrl }).connectionParameters;
  if (pg.ssl) throw new Error('The Rust data service uses a local PostgreSQL connection without TLS. Use the worker database, local PostgreSQL or the CLI’s Docker database.');
  const [dataFile, tablesFile] = await binaries(['wasm-data', 'wasm-tables'], log);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const shared = { WASM_PASS_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') };
  const secret = crypto.randomBytes(32).toString('hex');
  const token = crypto.randomBytes(32).toString('hex');
  const children = new Map();
  const declarations = new Map();
  const modules = new Map();
  // Retain the previous release while requests signed before the switch
  // can still fetch it (function passes have the longer lifetime).
  function publishTo(store, hash, body) {
    const now = Date.now();
    for (const [key, entry] of store) {
      if (entry.expires === Infinity) entry.expires = now + PASS_TTL_S.get('fn') * 1000;
      else if (entry.expires <= now) store.delete(key);
    }
    if (hash) store.set(hash, { body, expires: Infinity });
  }
  const control = http.createServer((req, res) => {
    const resource = /^\/internal\/(declarations|wasm\/modules)\/([0-9a-f]{64})$/.exec(req.url.split('?')[0]);
    const isModule = resource?.[1] === 'wasm/modules';
    const body = resource && (isModule ? modules : declarations).get(resource[2])?.body;
    if (req.method !== 'GET' || !body || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': isModule ? 'application/wasm' : 'application/json' }).end(body);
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
    const internalUrl = `http://${LOOPBACK}:${control.address().port}`;
    let runnerUrl;
    async function startRunner() {
      const [runnerFile] = await binaries(['wasm-runner'], log);
      const { assets, esbuild } = await runnerTools(log);
      const guest = process.env.HOMEROOM_WASM_GUEST_DIR || path.join(WORKSPACE, 'guest');
      await Promise.all([path.join(assets, 'plugin-intl.wasm'), esbuild].map(file => fs.promises.access(file).catch(() => {
        throw new Error(`Missing Wasm runner input ${file}. See "Working locally" in social-vibecoding app conventions.`);
      })));
      const runner = await launch(runnerFile, {
        WASM_PROD_PASS_PUBKEY: shared.WASM_PASS_PUBKEY, WASM_PROD_DATA_ADDR: dataAddr,
        WASM_DATA_WATCH_PORT: String(data.watch_port), WASM_RUNNER_TOKEN: token,
        WASM_MODULE_URL: internalUrl + '/internal/wasm/modules', PLATFORM_INTERNAL_URL: internalUrl,
        WASM_GUEST_DIR: guest, WASM_ESBUILD: esbuild, WASM_PLUGIN: path.join(assets, 'plugin.wasm'),
        WASM_PLUGIN_INTL: path.join(assets, 'plugin-intl.wasm'), WASM_ANALYZER: path.join(assets, 'analyzer.wasm'),
        WASM_SPARES: '1',
      }, 'runner listening', children, log);
      return `http://${LOOPBACK}:${runner.port}`;
    }
    function sign(scope, declHash, person, moduleHash) {
      const claims = passClaims({ appId: 1, ses: 0, db, scope, declHash, moduleHash,
        userId: person?.id, username: person?.username, role: person?.role });
      const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return body + '.' + crypto.sign(null, Buffer.from(body), privateKey).toString('base64url');
    }
    return {
      password: crypto.createHmac('sha256', secret).update(db).digest('hex'),
      get runnerUrl() { return runnerUrl; },
      tablesUrl: `http://${tables.addr}`, sign, close,
      async compile(project) {
        // Loads are serialized by the watcher. Table-only projects never
        // start a runner or prepare its engines.
        runnerUrl ||= await startRunner();
        return compileFunctions({ origin: runnerUrl, token, archive: await sourceArchive(project.dir),
          declarations: project.declarations, declHash: project.declHash });
      },
      publish(project, module) {
        publishTo(declarations, project.declHash, canonicalJson(project.declarations));
        publishTo(modules, module?.moduleHash, module?.bytes);
      },
      runStatement: migrationRunner({ db, sign: ({ declHash }) => sign('migrate', declHash), resolve: async () => [dataAddr] }),
    };
  } catch (err) {
    await close();
    throw err;
  }
}

module.exports = { startRuntime };
