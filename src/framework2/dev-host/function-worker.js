'use strict';

// The dev host's function runner, one worker thread per project: loads
// functions/<name>.js and answers calls as the runner's functions entry
// does (runtime/wasm/guest/functions.js, B6). The main thread (functions.js)
// has already checked the function's name, who may call it and its input.
//
// App code runs with the dev import and global restrictions. SQL, held
// transactions, operation records and commit notifications go through the
// production data service with a pass scoped to this function invocation.

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { functionData } = require('./function-data');
const acorn = require('acorn');

const { dir, functions, intl, dataAddr, statePath } = workerData;
const projectUrl = pathToFileURL(path.resolve(dir) + path.sep).href;
const functionsUrl = pathToFileURL(path.join(path.resolve(dir), 'functions') + path.sep).href;

const { refusedImport } = require('./imports');
const projectRoot = path.resolve(dir);

// ESM or CommonJS, as the build reads a file: import or export statements
// make it a module.
function formatOf(source) {
  try {
    const tree = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    return tree.body.some((n) => /^(Import|Export)/.test(n.type)) ? 'module' : 'commonjs';
  } catch {
    return 'commonjs';
  }
}

Module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL && context.parentURL.startsWith(projectUrl)) {
      const rel = path.relative(projectRoot, fileURLToPath(context.parentURL)).split(path.sep).join('/');
      if (specifier === 'homeroom/state') return { url: pathToFileURL(statePath).href, format: 'commonjs', shortCircuit: true };
      const why = refusedImport(rel, specifier);
      if (why) throw Object.assign(new Error(why), { code: 'ERR_HOMEROOM_IMPORT' });
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(functionsUrl) && /\.(c|m)?js$/.test(url)) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8');
      const format = url.endsWith('.mjs') ? 'module' : url.endsWith('.cjs') ? 'commonjs' : formatOf(source);
      return { format, source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

// ── The engine's globals ─────────────────────────────────────────────────

const NO_FETCH = 'fetch is not available in a function: its one outside call is ctx.ai, the platform\'s AI. '
  + 'Other destinations come later, declared in dapp.json.';
globalThis.fetch = function fetch() { throw new TypeError(NO_FETCH); };
if (!intl) {
  const withoutIntl = (name) => function () {
    throw new Error(`${name} needs Intl, and this app's module was built without it: the build gives Intl to code that names it or a toLocale…String method, and this call's name was made while the app ran`);
  };
  for (const [proto, name, key] of [
    [Number.prototype, 'Number.prototype.toLocaleString', 'toLocaleString'],
    [Date.prototype, 'Date.prototype.toLocaleString', 'toLocaleString'],
    [Date.prototype, 'Date.prototype.toLocaleDateString', 'toLocaleDateString'],
    [Date.prototype, 'Date.prototype.toLocaleTimeString', 'toLocaleTimeString'],
    [BigInt.prototype, 'BigInt.prototype.toLocaleString', 'toLocaleString'],
  ]) {
    Object.defineProperty(proto, key, { value: withoutIntl(name), writable: true, configurable: true, enumerable: false });
  }
  delete globalThis.Intl;
}

// ── A call ───────────────────────────────────────────────────────────────

class FailSignal extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.name = 'FunctionFailure';
    this.status = status;
    this.code = code;
    if (field !== undefined && field !== null) this.field = String(field);
  }
}

function fail(status, code, message, field) {
  const s = Number(status);
  if (!Number.isInteger(s) || s < 400 || s > 599) throw new TypeError('ctx.fail(status, code, message): status is a number from 400 to 599');
  if (typeof code !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(code)) {
    throw new TypeError('ctx.fail(status, code, message): code is a short word the frontend can test, such as "full"');
  }
  throw new FailSignal(s, code, message === undefined || message === null ? code : String(message), field);
}

function errorBody(code, message, field) {
  const e = { code, message };
  if (field !== undefined) e.field = field;
  return JSON.stringify({ error: e });
}

const loaded = new Map();

async function load() {
  const errors = [];
  for (const f of functions) {
    try {
      const m = await import(pathToFileURL(f.file).href);
      const fn = typeof m.default === 'function' ? m.default
        : (m.default && typeof m.default.default === 'function' ? m.default.default : null);
      if (!fn) throw new TypeError(`functions/${f.name}.js exports no function: write export default async (input, ctx) => { ... }`);
      loaded.set(f.name, { fn, error: null });
    } catch (err) {
      loaded.set(f.name, { fn: null, error: err });
      errors.push({ name: f.name, message: String(err && err.stack || err) });
    }
  }
  return errors;
}

async function call({ name, input, person, op, pass }) {
  const entry = loaded.get(name);
  if (!entry) return { status: 404, body: errorBody('not_found', `This app has no function ${name}.`) };
  if (entry.error) return threw(name, entry.error);
  const data = functionData(dataAddr, pass, op);
  try {
    if (op) {
      const previous = await data.record('get');
      if (previous.answer) return previous.answer;
      data.resume(previous.start);
    }
    return await invoke(entry, name, input, person, data);
  } finally {
    data.close();
  }
}

async function invoke(entry, name, input, person, data) {
  const ctx = Object.freeze({
    user: person.id != null ? Object.freeze({ id: person.id, username: person.username ?? null }) : null,
    role: person.role,
    db: data.db,
    fail,
    now: data.now,
  });
  let out;
  try {
    const value = await entry.fn(input, ctx);
    let text;
    try { text = JSON.stringify(value === undefined ? null : value); } catch (err) { return threw(name, err); }
    out = { status: 200, body: text === undefined ? 'null' : text };
  } catch (err) {
    if (!(err instanceof FailSignal)) return threw(name, err);
    out = { status: err.status, body: errorBody(err.code, err.message, err.field) };
  }
  if (data.started) return (await data.record('answer', out)).v;
  return out;
}

function threw(name, err) {
  parentPort.postMessage({ type: 'log', level: 'error', text: `Function ${name} failed: ${err && err.stack ? err.stack : String(err)}` });
  if (err && err.code === 'retry_diverged') return { status: 409, body: errorBody('retry_diverged', String(err.message || err)) };
  return { status: 500, body: errorBody('function_failed', `The function failed: ${String((err && err.message) || err).slice(0, 500)}`) };
}

parentPort.on('message', async (msg) => {
  if (msg.type === 'call') {
    let reply;
    try {
      reply = await call(msg);
    } catch (err) {
      reply = threw(msg.name, err);
    }
    parentPort.postMessage({ type: 'reply', id: msg.id, status: reply.status, body: reply.body });
  } else if (msg.type === 'stop') {
    process.exit(0);
  }
});

load().then((errors) => parentPort.postMessage({ type: 'ready', errors }), (err) => {
  parentPort.postMessage({ type: 'ready', errors: [{ name: '*', message: String(err && err.stack || err) }] });
});
