'use strict';

// App state between requests on Node: homeroom/state
// (app-runtime/homeroom/state.js), which the platform provides to every app
// container at /node_modules/homeroom (services/kubernetes.js mounts it
// from a Secret, services/docker.js copies it in). The Wasm runner's store
// (runtime/wasm/runner/src/state.rs) answers the same name, and both pass
// the same checks with the same app (runtime/wasm/test/state-app.js,
// state-checks.js): this file runs them on Node, the Wasm e2e harness on
// the runner, so the two cannot drift. What only the Node copy has (how an
// app finds it, its hook on the process's servers, its caps in one
// process) is checked below.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const DIR = path.join(__dirname, '..', 'app-runtime', 'homeroom');
const STATE = path.join(DIR, 'state.js');
const WASM_TEST = path.join(__dirname, '..', 'runtime', 'wasm', 'test');

// The module keeps one copy per process (its values and its hook): a fresh
// one per test.
function freshState() {
  delete globalThis[Symbol.for('homeroom.state')];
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

test('an app finds it under node_modules/homeroom with require and with import, as the platform mounts it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'homeroom-state-'));
  try {
    // The container's /node_modules/homeroom, with the app in a directory below it.
    fs.mkdirSync(path.join(root, 'node_modules', 'homeroom'), { recursive: true });
    for (const f of fs.readdirSync(DIR)) fs.copyFileSync(path.join(DIR, f), path.join(root, 'node_modules', 'homeroom', f));
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, 'cjs.js'), "const s = require('homeroom/state'); s.incr('n', { ttlMs: 1000 }).then((n) => console.log(typeof s.cached, n));");
    fs.writeFileSync(path.join(app, 'esm.mjs'), "import state from 'homeroom/state'; import { incr } from 'homeroom/state'; console.log(typeof state.cached, await incr('n', { ttlMs: 1000 }));");
    for (const file of ['cjs.js', 'esm.mjs']) {
      const out = execFileSync(process.execPath, [file], { cwd: app, encoding: 'utf8' }).trim();
      assert.equal(out, 'function 1', file);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('outside a request it needs nothing: a user scope is computed and never stored', async () => {
  const state = freshState();
  let n = 0;
  assert.equal(await state.cached('k', { ttlMs: 1000 }, async () => ++n), 1);
  assert.equal(await state.cached('k', { ttlMs: 1000 }, async () => ++n), 1, 'public is stored');
  assert.equal(await state.cached('u', { ttlMs: 1000, scope: 'user' }, async () => ++n), 2);
  assert.equal(await state.cached('u', { ttlMs: 1000, scope: 'user' }, async () => ++n), 3, 'nobody is asking, so nothing is kept');
});

test('a second load of the module, by another path, is the same copy', () => {
  const state = freshState();
  delete require.cache[require.resolve(STATE)];
  assert.equal(require(STATE), state);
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
