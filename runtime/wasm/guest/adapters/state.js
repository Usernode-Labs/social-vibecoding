'use strict';
// homeroom/state on Wasm: values an app keeps between requests, held by the
// runner (runner/src/state.rs), never in this instance: another warm
// instance of the app, or the next process, sees the same values. Every
// call is a host call (`k: "st"`) batched with the app's queries.
//
// Values are JSON, copied in and out. Every entry has a time to live
// (`ttlMs`, required, at most a day).
const rt = require('../runtime.js');

const MAX_TTL = 24 * 3600 * 1000;
const SCOPES = ['public', 'user', 'signed-in'];
const ON_WRITE = ['clear', 'keep'];

function checkKey(key, what) {
  if (typeof key !== 'string' || key === '') throw new TypeError(`homeroom/state ${what}: the key is a non-empty string`);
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

async function call(c, text) {
  const { r } = await rt.hostCall(Object.assign({ k: 'st' }, c), text === undefined ? null : rt.encoder.encode(text));
  if (r && r.e !== undefined) throw new Error(`homeroom/state: ${r.e}`);
  return r || {};
}

/** The stored value, or undefined. */
async function get(key) {
  checkKey(key, 'get');
  const r = await call({ o: 'g', key });
  return 'v' in r ? r.v : undefined;
}

async function set(key, value, opts) {
  checkKey(key, 'set');
  const ttl = ttlOf(opts, 'set');
  await call({ o: 's', key, ttl }, textOf(value, 'set'));
}

/** Removes the key: the plain one and every `cached` one of that name (in
 * every scope), and a computation of it in progress is answered, not stored. */
async function del(key) {
  checkKey(key, 'del');
  await call({ o: 'd', key });
}

/** The new number. The window counts from when the key was made; a request
 * the gate resends does not count twice. */
async function incr(key, by, opts) {
  if (by !== null && typeof by === 'object') { opts = by; by = 1; }
  if (by === undefined) by = 1;
  checkKey(key, 'incr');
  if (typeof by !== 'number' || !Number.isFinite(by)) throw new TypeError('homeroom/state incr: adds a finite number');
  const ttl = ttlOf(opts, 'incr');
  return (await call({ o: 'i', key, by, ttl })).n;
}

/** Whether it was set: only when the key holds nothing alive. */
async function setIfAbsent(key, value, opts) {
  checkKey(key, 'setIfAbsent');
  const ttl = ttlOf(opts, 'setIfAbsent');
  return (await call({ o: 'a', key, ttl }, textOf(value, 'setIfAbsent'))).set === true;
}

/** [{ key, value }] under `prefix`, in key order, at most `limit` (100; up to 1000). */
async function list(prefix, opts) {
  if (typeof prefix !== 'string') throw new TypeError('homeroom/state list: the prefix is a string');
  const limit = opts && opts.limit !== undefined ? opts.limit : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('homeroom/state list: limit is a whole number from 1 to 1000');
  return ((await call({ o: 'l', prefix, limit })).items || []).map(([k, v]) => ({ key: k, value: v }));
}

// Misses of one key in this instance share one computation (a second miss
// of the request's own would otherwise wait on itself in the runner).
const filling = new Map();
const warned = new Set(); // keys already said to be too large, once per instance

async function fill(key, sc, w, ttl, compute) {
  const r = await call({ o: 'cg', key, sc });
  if ('v' in r) return JSON.stringify(r.v);
  const lead = r.t;
  const failed = () => { if (lead !== undefined) call({ o: 'cf', key, sc, t: lead }).catch(() => {}); };
  let text;
  try {
    text = textOf(await compute(), 'cached');
  } catch (e) {
    failed();
    throw e;
  }
  if (lead !== undefined) {
    const put = await call({ o: 'cp', key, sc, w, ttl, t: lead }, text);
    // Too large to keep: still this request's answer, computed again next time.
    if (put.why === 'too large' && !warned.has(key)) {
      warned.add(key);
      console.warn(`homeroom/state cached: the value of ${JSON.stringify(key)} (${text.length} bytes) is too large to keep, so it is computed for every request`);
    }
  }
  return text;
}

/** The stored value, or compute()'s, stored. `onWrite: 'clear'` (the
 * default) drops it after every write the app answers; `'keep'` keeps it
 * until its time. `scope`: 'public' (one entry), 'user' (one per signed-in
 * person; for anyone not signed in it is computed and never stored),
 * 'signed-in' (one for signed-in people, one for everyone else). */
async function cached(key, opts, compute) {
  checkKey(key, 'cached');
  if (typeof opts === 'function' || typeof compute !== 'function') throw new TypeError('homeroom/state cached: called as cached(key, { ttlMs }, compute)');
  const ttl = ttlOf(opts, 'cached');
  const w = opts.onWrite === undefined ? 'clear' : opts.onWrite;
  const sc = opts.scope === undefined ? 'public' : opts.scope;
  if (!ON_WRITE.includes(w)) throw new TypeError(`homeroom/state cached: onWrite is 'clear' or 'keep'`);
  if (!SCOPES.includes(sc)) throw new TypeError(`homeroom/state cached: scope is 'public', 'user' or 'signed-in'`);
  const id = sc + '\n' + key;
  let p = filling.get(id);
  if (!p) {
    p = fill(key, sc, w, ttl, compute);
    filling.set(id, p);
    const done = () => { if (filling.get(id) === p) filling.delete(id); };
    p.then(done, done);
  }
  return JSON.parse(await p);
}

/** The scaffold's server.js mounts the Node copy before its routes; here the
 * runner already hears every request, so there is nothing to mount. */
function mount() {
  return module.exports;
}

module.exports = { cached, get, set, del, incr, setIfAbsent, list, mount };
