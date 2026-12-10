'use strict';

// The dev host's function runner, one worker thread per project: loads
// functions/<name>.js and answers calls as the runner's functions entry
// does (runtime/wasm/guest/functions.js, B6). The main thread (functions.js)
// has already checked the function's name, who may call it and its input.
//
// What the worker holds to, as the platform does:
//   - every transaction carries the person (homeroom.user, homeroom.role),
//     as the data service sets them, so owner_id defaults to the caller;
//   - ctx: user, role, db.query, db.tx, fail, now; ctx.ai is absent, as in
//     a preview (the dev host has no AI proxy);
//   - no automatic transaction; db.tx cannot be nested; a transaction is
//     rolled back and its connection cut 10 s after its BEGIN;
//   - every statement on its own: one SELECT, INSERT, UPDATE, DELETE, MERGE
//     or WITH, sent with the extended protocol, so a string of several
//     statements is refused by Postgres itself;
//   - the global fetch throws; `Intl` and the toLocale…String methods exist
//     only when the project's functions name one of them (the build's rule);
//   - imports: the project's own files (JSON too) and `homeroom/state`; an
//     npm package, Node's modules and the old server's are refused by name
//     (imports.js);
//   - the call's records under its operation in `_ops` (the start at seq
//     -1, the answer at seq -2), so a repeated call gets the first answer.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { Pool, types } = require('pg');
const acorn = require('acorn');

const { dir, functions, intl, connection, statePath } = workerData;
const TX_LIMIT_MS = 10 * 1000;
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

// ── The database, as the data service's `fn` scope ──────────────────────

// The data service's values for a function: int8 and numeric as text, a
// time as a Date, a date as its text, json as JSON (node-pg's own, but a date).
const DATE = 1082;
const FUNCTION_TYPES = { getTypeParser: (oid, format) => (oid === DATE ? (s) => s : types.getTypeParser(oid, format)) };
const pool = new Pool({ ...connection, types: FUNCTION_TYPES, max: 6 });
pool.on('error', () => {});

const ALLOWED_FIRST = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'WITH', 'VALUES', 'TABLE']);
const WRITES = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

function firstWord(sql) {
  const s = String(sql).replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/|\()*/, '');
  const m = /^[A-Za-z]+/.exec(s);
  return m ? m[0].toUpperCase() : '';
}

// Whether a statement that ran changed an app table's rows (the live
// signal): a write that touched a row of a table not named with "_", or a
// writing WITH.
function changedRows(sql, result) {
  const word = firstWord(sql);
  if (word === 'WITH') return /\b(insert|update|delete|merge)\b/i.test(sql);
  if (!WRITES.has(word) || !(result.rowCount > 0)) return false;
  const m = /^\s*(?:insert\s+into|update|delete\s+from|merge\s+into)\s+(?:only\s+)?(?:(?:public|"public")\s*\.\s*)?"?([A-Za-z0-9_]+)/i
    .exec(String(sql).replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/, ''));
  return !(m && m[1].startsWith('_'));
}

function statement(text, params) {
  if (text && typeof text === 'object') return { text: text.text, values: text.values || params, rowMode: text.rowMode };
  return { text, values: params, rowMode: undefined };
}

async function runOne(client, text, params, onChange) {
  const st = statement(text, params);
  if (typeof st.text !== 'string' || !st.text.trim()) throw new TypeError('db.query takes one SQL statement and its parameters: db.query(text, [values])');
  const word = firstWord(st.text);
  if (!ALLOWED_FIRST.has(word)) {
    throw Object.assign(new Error(`statement refused: ${word || 'this statement'} is not allowed here (a function sends one SELECT, INSERT, UPDATE, DELETE or MERGE at a time; db.tx opens and ends transactions)`), { code: '42501' });
  }
  if (st.values != null && !Array.isArray(st.values)) throw new TypeError('db.query: the parameters are an array');
  const r = await client.query({ text: st.text, values: st.values || [], rowMode: st.rowMode, queryMode: 'extended' });
  if (changedRows(st.text, r)) onChange();
  return r;
}

// ── Records (fw.rs REC_GET, REC_PUT) ─────────────────────────────────────

const REC_GET = 'SELECT seq, reply FROM public._ops WHERE op = $1 AND seq IN (-1, -2)';
const REC_PUT = 'WITH i AS (INSERT INTO public._ops (op, seq, user_id, stmt, reply) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (op, seq) DO NOTHING RETURNING reply) '
  + 'SELECT reply FROM i UNION ALL SELECT reply FROM public._ops WHERE op = $1 AND seq = $2 LIMIT 1';
const opKey = (user, op) => crypto.createHash('sha256').update(`${user == null ? '' : user}:${op}`).digest('hex');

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

function signalChange() {
  parentPort.postMessage({ type: 'change' });
}

async function call({ name, input, person, op }) {
  const entry = loaded.get(name);
  if (!entry) return { status: 404, body: errorBody('not_found', `This app has no function ${name}.`) };
  const key = op ? opKey(person.id, op) : null;
  let now = new Date();
  if (key) {
    const recs = await pool.query(REC_GET, [key]);
    const answer = recs.rows.find((r) => Number(r.seq) === -2);
    if (answer) return { ...JSON.parse(answer.reply), repeat: true };
    const start = recs.rows.find((r) => Number(r.seq) === -1);
    if (start) now = new Date(JSON.parse(start.reply).now);
  }
  if (entry.error) return threw(name, entry.error);

  let started = false;
  const begin = async () => {
    if (started || !key) return;
    started = true;
    await pool.query(REC_PUT, [key, -1, person.id == null ? null : String(person.id), null, JSON.stringify({ now: now.getTime() })]);
  };
  let open = 0;
  // Every transaction of the call carries the person, as the data service
  // sets it for a function (and for the tables): `owner_id`'s default is the
  // caller. A statement on its own is its own transaction.
  // (The function's login may not call set_config: SET LOCAL, as the data
  // service writes it, with values that are a number and a known word.)
  const personUser = person.id == null || !Number.isFinite(Number(person.id)) ? '' : String(Math.trunc(Number(person.id)));
  const personRole = ['member', 'admin'].includes(person.role) ? person.role : '';
  const personSql = `SET LOCAL homeroom."user" = '${personUser}'; SET LOCAL homeroom.role = '${personRole}'`;
  const db = Object.freeze({
    async query(text, params) {
      const word = firstWord(statement(text, params).text);
      if (word !== 'SELECT' && word !== 'VALUES' && word !== 'TABLE') await begin();
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        await client.query(personSql);
        const r = await runOne(client, text, params, () => {});
        await client.query('COMMIT');
        if (changedRows(statement(text, params).text, r)) signalChange();
        return r;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { broken = true; });
        throw err;
      } finally {
        client.release(broken ? true : undefined);
      }
    },
    async tx(callback) {
      if (typeof callback !== 'function') throw new TypeError('db.tx takes a function: db.tx(async (tx) => { ... })');
      if (open) throw new Error('db.tx cannot be nested: inside a transaction, use the tx it gave you');
      await begin();
      open++;
      const client = await pool.connect();
      let cut = false;
      let ended = false;
      let changed = false;
      const timer = setTimeout(() => {
        cut = true;
        try { client.connection.stream.destroy(); } catch { /* gone */ }
      }, TX_LIMIT_MS);
      const cutError = () => Object.assign(new Error('the transaction was still open 10 s after its BEGIN, so it was rolled back: keep a transaction to a few quick statements'), { code: 'transaction_timeout' });
      const tx = Object.freeze({
        async query(text, params) {
          if (ended) throw new Error('this transaction has ended: use tx.query only inside its db.tx callback');
          if (cut) throw cutError();
          try {
            return await runOne(client, text, params, () => { changed = true; });
          } catch (err) {
            throw cut ? cutError() : err;
          }
        },
      });
      try {
        await client.query('BEGIN');
        await client.query(personSql);
        const value = await callback(tx);
        if (cut) throw cutError();
        await client.query('COMMIT');
        if (changed) signalChange();
        return value;
      } catch (err) {
        if (!cut) await client.query('ROLLBACK').catch(() => {});
        throw cut ? cutError() : err;
      } finally {
        ended = true;
        clearTimeout(timer);
        open--;
        client.release(cut ? true : undefined);
      }
    },
  });
  const ctx = Object.freeze({
    user: person.id != null ? Object.freeze({ id: person.id, username: person.username ?? null }) : null,
    role: person.role,
    db,
    fail,
    now,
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
  if (started) {
    const kept = await pool.query(REC_PUT, [key, -2, person.id == null ? null : String(person.id), null, JSON.stringify(out)]);
    if (kept.rows.length) return JSON.parse(kept.rows[0].reply);
  }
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
    await pool.end().catch(() => {});
    process.exit(0);
  }
});

load().then((errors) => parentPort.postMessage({ type: 'ready', errors }), (err) => {
  parentPort.postMessage({ type: 'ready', errors: [{ name: '*', message: String(err && err.stack || err) }] });
});
