'use strict';

// homeroom/state on Node: what an app keeps for its next requests (a cache
// of its own rows, a rate limit, who is online), with the same operations
// and rules as the Wasm runner's store (runtime/wasm/runner/src/state.rs),
// which answers the same name there. Homeroom provides it to every app's
// server: the platform mounts this directory read-only at
// /node_modules/homeroom in each app container (services/kubernetes.js,
// services/docker.js), where both require() and import find it, and keeps
// it current with each platform release (each app gets the new copy at its
// next start). Nothing is copied into an app's repository.
//
//   const state = require('homeroom/state');
//   const rows = await state.cached('leaderboard', { ttlMs: 5000 }, async () =>
//     (await pool.query(SQL)).rows);
//   if (await state.incr('ai:' + req.user.id, 1, { ttlMs: 60_000 }) > 10) return res.sendStatus(429);
//
// Loading it hooks the process's HTTP servers (their 'request' event), as
// the runner sees every request on Wasm: it learns of each write the app
// answers, and who is asking (req.user, read when a scope asks for it, so
// it is whatever the app's sign-in check set). Nothing to mount.
//
// Values live in this process: one container holds them, as module
// variables would, but in one place with every rule below, so the same
// code is right on Wasm, where an app runs in several copies at once.
//
// THE OPERATIONS (every one async; values are JSON, copied in and out;
// `ttlMs` is required, at most a day, so a stale entry always ends):
//
// - cached(key, { ttlMs, onWrite = 'clear', scope = 'public' }, compute):
//   the stored value, or compute()'s, stored. Requests that miss the same
//   key together wait for one compute(). onWrite 'clear' drops it after
//   every write the app answers (a 2xx answer to POST, PUT, PATCH or
//   DELETE), so a cache of the app's own data is never stale after a
//   change; a compute() that began before such a write is answered but not
//   stored. 'keep' keeps it for its time (an outside service's answer).
//   scope: 'public' (one entry for everyone), 'user' (one per signed-in
//   person; for anyone not signed in it is computed and never stored) or
//   'signed-in' (one for signed-in people, one for everyone else).
// - get(key) (undefined when absent), set(key, value, { ttlMs }): never
//   cleared by writes. del(key) removes the plain key and every cached
//   entry of that name.
// - incr(key, by = 1, { ttlMs }): the new number. The time counts from when
//   the key was made (a fixed window).
// - setIfAbsent(key, value, { ttlMs }): whether it was set.
// - list(prefix, { limit = 100 }): [{ key, value }] of plain keys, in key
//   order (up to 1000).
//
// LIMITS: keys up to 512 bytes, values up to 1 MiB; this app may hold 4 MiB
// and 10,000 keys, past which its least recently used entries go. Values are
// lost when the app restarts or a release ships, so anything that must hold
// exactly (money, a vote) stays in the database.

// One copy per process, however it is reached: a second load (another
// path to the same file) answers with the first, its values and its hook.
const ONE = Symbol.for('homeroom.state');
if (globalThis[ONE]) {
  module.exports = globalThis[ONE];
  return;
}

const { AsyncLocalStorage } = require('async_hooks');

const MAX_TTL = 24 * 3600 * 1000;
const MAX_KEY = 512;
const MAX_VALUE = 1 << 20;
const APP_BYTES = 4 << 20;
const APP_KEYS = 10000;
const OVERHEAD = 96;
const SCOPES = ['public', 'user', 'signed-in'];
const ON_WRITE = ['clear', 'keep'];
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// slot -> { text, expires, clear, size }, least recently used first.
const entries = new Map();
let bytes = 0;
// Raised by every answered write: a compute() that began before one is not stored.
let generation = 0;
// Raised per key by del(): a compute() of a deleted key is not stored.
const epochs = new Map();
// slot -> the compute() in progress (a promise of its JSON text).
const filling = new Map();
const warned = new Set();
const requests = new AsyncLocalStorage();

const plainSlot = (key) => `k\u0000${key}`;
const cachedSlot = (scope, key) => `c\u0000${scope}\u0000${key}`;
const keyOfSlot = (slot) => slot.slice(slot.lastIndexOf('\u0000') + 1);

function checkKey(key, what) {
  if (typeof key !== 'string' || key === '') throw new TypeError(`homeroom/state ${what}: the key is a non-empty string`);
  if (Buffer.byteLength(key) > MAX_KEY) throw new Error(`homeroom/state: a state key is at most ${MAX_KEY} bytes`);
}
function ttlOf(opts, what) {
  const ms = opts && opts.ttlMs;
  if (ms === undefined) throw new TypeError(`homeroom/state ${what}: ttlMs is required (every entry ends)`);
  if (typeof ms !== 'number' || !(ms >= 1 && ms <= MAX_TTL)) throw new RangeError(`homeroom/state ${what}: ttlMs is a number of milliseconds from 1 to ${MAX_TTL} (a day)`);
  return ms;
}
function textOf(value, what) {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError(`homeroom/state ${what}: the value is JSON (not undefined or a function)`);
  return text;
}
const sizeOf = (slot, text) => Buffer.byteLength(slot) + Buffer.byteLength(text) + OVERHEAD;
const fits = (slot, text) => Buffer.byteLength(text) <= MAX_VALUE && sizeOf(slot, text) <= APP_BYTES;

function remove(slot) {
  const e = entries.get(slot);
  if (!e) return;
  entries.delete(slot);
  bytes -= e.size;
}

/** The entry's text if it is there and alive (it is then the most recently used). */
function live(slot) {
  const e = entries.get(slot);
  if (!e) return undefined;
  if (e.expires <= Date.now()) {
    remove(slot);
    return undefined;
  }
  entries.delete(slot);
  entries.set(slot, e);
  return e.text;
}

function put(slot, text, ttl, clear, expires) {
  if (!fits(slot, text)) throw new Error(`homeroom/state: a state value is at most ${Math.min(MAX_VALUE, APP_BYTES - OVERHEAD - Buffer.byteLength(slot))} bytes`);
  remove(slot);
  const size = sizeOf(slot, text);
  for (const old of entries.keys()) {
    if (bytes + size <= APP_BYTES && entries.size + 1 <= APP_KEYS) break;
    remove(old);
  }
  entries.set(slot, { text, expires: expires === undefined ? Date.now() + ttl : expires, clear, size });
  bytes += size;
}

/** The app answered a write: 'clear' entries go. */
function written() {
  generation++;
  for (const [slot, e] of entries) if (e.clear) remove(slot);
}

async function get(key) {
  checkKey(key, 'get');
  const text = live(plainSlot(key));
  return text === undefined ? undefined : JSON.parse(text);
}

async function set(key, value, opts) {
  checkKey(key, 'set');
  const ttl = ttlOf(opts, 'set');
  put(plainSlot(key), textOf(value, 'set'), ttl, false);
}

/** Removes the key: the plain one and every cached one of that name (in
 * every scope), and a compute() of it in progress is answered, not stored. */
async function del(key) {
  checkKey(key, 'del');
  for (const slot of [...entries.keys()]) if (keyOfSlot(slot) === key) remove(slot);
  epochs.set(key, (epochs.get(key) || 0) + 1);
}

/** The new number. The window counts from when the key was made. */
async function incr(key, by, opts) {
  if (by !== null && typeof by === 'object') { opts = by; by = 1; }
  if (by === undefined) by = 1;
  checkKey(key, 'incr');
  if (typeof by !== 'number' || !Number.isFinite(by)) throw new TypeError('homeroom/state incr: adds a finite number');
  const ttl = ttlOf(opts, 'incr');
  const slot = plainSlot(key);
  const text = live(slot);
  let old = 0;
  let expires;
  if (text !== undefined) {
    old = JSON.parse(text);
    if (typeof old !== 'number') throw new Error(`homeroom/state: incr: the value of ${JSON.stringify(key)} is not a number`);
    expires = entries.get(slot).expires;
  }
  const n = old + by;
  if (!Number.isFinite(n)) throw new Error(`homeroom/state: incr: ${JSON.stringify(key)} would no longer be a finite number`);
  put(slot, JSON.stringify(n), ttl, false, expires);
  return n;
}

/** Whether it was set: only when the key holds nothing alive. */
async function setIfAbsent(key, value, opts) {
  checkKey(key, 'setIfAbsent');
  const ttl = ttlOf(opts, 'setIfAbsent');
  const text = textOf(value, 'setIfAbsent');
  const slot = plainSlot(key);
  if (live(slot) !== undefined) return false;
  put(slot, text, ttl, false);
  return true;
}

/** [{ key, value }] under `prefix`, in key order, at most `limit` (100; up to 1000). */
async function list(prefix, opts) {
  if (typeof prefix !== 'string') throw new TypeError('homeroom/state list: the prefix is a string');
  const limit = opts && opts.limit !== undefined ? opts.limit : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('homeroom/state list: limit is a whole number from 1 to 1000');
  const now = Date.now();
  const out = [];
  for (const [slot, e] of entries) {
    if (!slot.startsWith('k\u0000') || e.expires <= now) continue;
    const key = slot.slice(2);
    if (key.startsWith(prefix)) out.push([key, e.text]);
  }
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out.slice(0, limit).map(([key, text]) => ({ key, value: JSON.parse(text) }));
}

/** The part of a cached key that says whose it is, or null: computed, never stored. */
function scopeTag(scope) {
  if (scope === 'public') return 'p';
  const req = requests.getStore();
  const id = req && req.user && req.user.id != null ? String(req.user.id) : null;
  if (scope === 'user') return id === null ? null : `u:${id}`;
  return id === null ? 'g' : 's';
}

async function fill(slot, key, clear, ttl, compute) {
  const gen = generation;
  const epoch = epochs.get(key) || 0;
  const text = textOf(await compute(), 'cached');
  if ((clear && generation !== gen) || (epochs.get(key) || 0) !== epoch) return text;
  if (!fits(slot, text)) {
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`homeroom/state cached: the value of ${JSON.stringify(key)} (${text.length} bytes) is too large to keep, so it is computed for every request`);
    }
    return text;
  }
  put(slot, text, ttl, clear);
  return text;
}

/** The stored value, or compute()'s, stored (see the top of this file). */
async function cached(key, opts, compute) {
  checkKey(key, 'cached');
  if (typeof opts === 'function' || typeof compute !== 'function') throw new TypeError('homeroom/state cached: called as cached(key, { ttlMs }, compute)');
  const ttl = ttlOf(opts, 'cached');
  const w = opts.onWrite === undefined ? 'clear' : opts.onWrite;
  const sc = opts.scope === undefined ? 'public' : opts.scope;
  if (!ON_WRITE.includes(w)) throw new TypeError(`homeroom/state cached: onWrite is 'clear' or 'keep'`);
  if (!SCOPES.includes(sc)) throw new TypeError(`homeroom/state cached: scope is 'public', 'user' or 'signed-in'`);
  const tag = scopeTag(sc);
  if (tag === null) return JSON.parse(textOf(await compute(), 'cached'));
  const slot = cachedSlot(tag, key);
  const text = live(slot);
  if (text !== undefined) return JSON.parse(text);
  // Requests that miss together wait for one compute(), and share its answer or its error.
  let p = filling.get(slot);
  if (!p) {
    p = fill(slot, key, w === 'clear', ttl, compute);
    filling.set(slot, p);
    const done = () => { if (filling.get(slot) === p) filling.delete(slot); };
    p.then(done, done);
  }
  return JSON.parse(await p);
}

/**
 * Every request an HTTP server of this process answers runs with its req
 * known (who is asking, for the cached scopes), and every write it answers
 * 2xx clears the 'clear' entries. Installed once per process, when this
 * module first loads: an app loads it at its top, before it serves.
 */
function hook(Server) {
  const proto = Server && Server.prototype;
  if (!proto) return;
  const emit = proto.emit;
  proto.emit = function emitRequest(event, req, res) {
    if (event !== 'request' || !req || !res) return emit.apply(this, arguments);
    if (WRITES.has(req.method)) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) written();
      });
    }
    return requests.run(req, () => emit.apply(this, arguments));
  };
}
hook(require('http').Server);
hook(require('https').Server);

// Expired entries go even when nobody reads them.
setInterval(() => {
  const now = Date.now();
  for (const [slot, e] of entries) if (e.expires <= now) remove(slot);
}, 30000).unref();

module.exports = { cached, get, set, del, incr, setIfAbsent, list };
globalThis[ONE] = module.exports;
