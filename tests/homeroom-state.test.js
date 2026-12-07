'use strict';

// App state between requests on Node: the scaffold's homeroom/state.js
// (app-templates/_scaffold/homeroom/state.js), which services/template.js
// writes into every new app and server.js mounts first. The Wasm runner's
// store (runtime/wasm/runner/src/state.rs) answers the same API, and both
// pass the same checks with the same app (runtime/wasm/test/state-app.js,
// state-checks.js): this file runs them on Node, the Wasm e2e harness on
// the runner, so the two cannot drift. What only the Node copy has (it
// refuses what needs its mount, its caps in one process) is checked below.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const STATE = path.join(__dirname, '..', 'app-templates', '_scaffold', 'homeroom', 'state.js');
const WASM_TEST = path.join(__dirname, '..', 'runtime', 'wasm', 'test');

// The module keeps its values for the process: a fresh copy per test.
function freshState() {
  delete require.cache[require.resolve(STATE)];
  return require(STATE);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function serve(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('the Node copy passes the checks the Wasm runner passes', async () => {
  const state = freshState();
  const app = express();
  app.use(express.json());
  state.mount(app);
  // Signed in the way the scaffold's sign-in check leaves it: req.user.
  app.use((req, _res, next) => {
    const who = req.get('x-test-user');
    if (who) req.user = { id: who === 'alice' ? 'u-alice' : 'u-bob', handle: who };
    next();
  });
  let presses = 0;
  require(path.join(WASM_TEST, 'state-app.js')).routes(app, {
    state,
    boot: crypto.randomUUID(),
    count: async () => presses,
    press: async () => { presses++; },
    slow: () => sleep(300),
  });
  const { base, close } = await serve(app);
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  const failed = [];
  try {
    const call = async (method, p, o) => {
      const headers = {};
      if (o && o.user) headers['x-test-user'] = o.user;
      const r = await fetch(base + p, { method, headers });
      const text = await r.text();
      let json;
      try { json = JSON.parse(text); } catch (_) { json = text; }
      return { status: r.status, json };
    };
    const check = (ok, what, detail) => {
      if (!ok) failed.push({ what, detail });
      return ok;
    };
    await require(path.join(WASM_TEST, 'state-checks.js')).run({ call, truth: async () => presses, check, sleep });
  } finally {
    console.warn = warn;
    await close();
  }
  assert.deepEqual(failed, []);
  assert.equal(warned.filter((w) => /too large to keep/.test(w)).length, 1, 'the value too large to keep is told once');
});

test('what needs the mount is refused without it, in words that say how to mount it', async () => {
  const state = freshState();
  await assert.rejects(state.cached('k', { ttlMs: 1000 }, async () => 1), /require\('\.\/homeroom\/state'\)\.mount\(app\)/);
  await assert.rejects(state.cached('k', { ttlMs: 1000, onWrite: 'keep', scope: 'user' }, async () => 1), /mount\(app\)/);
  // A public 'keep' entry needs neither the writes nor who is asking.
  assert.equal(await state.cached('k', { ttlMs: 1000, onWrite: 'keep' }, async () => 1), 1);
  assert.equal(await state.incr('n', { ttlMs: 1000 }), 1);
});

test('the window of an incr counts from when its key was made', async () => {
  const state = freshState();
  await state.incr('w', 1, { ttlMs: 300 });
  await sleep(200);
  assert.equal(await state.incr('w', 1, { ttlMs: 300 }), 2);
  await sleep(150);
  assert.equal(await state.incr('w', 1, { ttlMs: 300 }), 1, 'a new window, not one pushed back by each incr');
});

test('past 10,000 keys the least recently used go first', async () => {
  const state = freshState();
  const ttl = { ttlMs: 60000 };
  for (let i = 0; i < 10000; i++) await state.set(`k${i}`, i, ttl);
  assert.equal(await state.get('k0'), 0, 'read, so it is the most recently used now');
  await state.set('one-more', 1, ttl);
  assert.equal(await state.get('k1'), undefined, 'the least recently used went');
  assert.equal(await state.get('k0'), 0);
  assert.equal(await state.get('one-more'), 1);
});

test('past 4 MiB the least recently used go first', async () => {
  const state = freshState();
  const ttl = { ttlMs: 60000 };
  // Just under the 1 MiB a value may be: four of them and their overhead are over 4 MiB.
  const mib = 'x'.repeat(1024 * 1024 - 100);
  for (const k of ['a', 'b', 'c']) await state.set(k, mib, ttl);
  assert.equal(typeof (await state.get('a')), 'string', 'read, so it is the most recently used now');
  await state.set('d', mib, ttl);
  assert.equal(await state.get('b'), undefined, 'the least recently used went');
  for (const k of ['a', 'c', 'd']) assert.equal(typeof (await state.get(k)), 'string', k);
});

test('a deleted key is not stored by a computation that began before the delete', async () => {
  const state = freshState();
  let n = 0;
  const slow = state.cached('d', { ttlMs: 60000, onWrite: 'keep' }, async () => { await sleep(100); return ++n; });
  await sleep(20);
  await state.del('d');
  assert.equal(await slow, 1, 'answered');
  assert.equal(await state.cached('d', { ttlMs: 60000, onWrite: 'keep' }, async () => ++n), 2, 'not kept');
});
