'use strict';

// One contract for the platform-wide caps an admin sets in Admin → Limits:
// the app limit (src/services/app-limit.js, GET/PUT /api/admin/app-limit)
// and the session limit (src/services/session-limit.js,
// GET/PUT /api/admin/session-limit). Both were environment variables only,
// both are now a platform_settings row read through effective(), and the
// two suites used to carry the same tests, copied with the numbers changed.
// Each test below now runs once per target.
//
// Pinned for every target:
//   1. The precedence: the admin's setting (above or below the deploy's
//      value) wins; with none stored, the deploy's value applies; a stored
//      value that is not a usable limit is ignored.
//   2. The read is cached per pool, invalidated by a write, and fails safe
//      to the deploy's value.
//   3. validate() and set(): a whole number from 1 to MAX_SETTING or null;
//      an upsert carrying the actor; null deletes the row.
//   4. The admin route (src/routes/admin.js): PUT stores, GET reads back,
//      null returns to the deploy's value; a bad value or a missing field
//      is a 400 that writes nothing; a view-only admin reads but cannot
//      write, and the PUT is mounted behind requireAdminWrite.
//
// What only one of them does (the app cap's MAX_APPS <= 0 off switch and its
// 409, the session cap's cluster quota, each one's readers, payload and
// console card) stays in tests/app-limit.test.js and
// tests/session-limit.test.js.
//
// Run with: node --test tests/admin-limit-setting-contract.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const TARGETS = [
  {
    name: 'app limit',
    service: require('../src/services/app-limit'),
    settingKey: 'max_apps',
    route: '/api/admin/app-limit',
    configKey: 'maxApps',
    deployValue: 50,
    above: 80,
    below: 20,
    raised: 100,
    badString: '80',
    // A literal the app suite always tried, beside MAX_SETTING + 1.
    extraBadStored: ['100001'],
    extraDefaults: [],
    errorWord: /app limit/i,
    used: 49,
    usage: (sql, state) => (/SELECT COUNT\(\*\)::int AS n FROM apps WHERE status <> 'error'/.test(sql)
      ? { rows: [{ n: state.used }] } : null),
    updatedAt: '2026-09-26T12:00:00.000Z',
  },
  {
    name: 'session limit',
    service: require('../src/services/session-limit'),
    settingKey: 'max_global_sessions',
    route: '/api/admin/session-limit',
    configKey: 'maxGlobalSessions',
    deployValue: 140,
    above: 180,
    below: 60,
    raised: 220,
    badString: '180',
    extraBadStored: [],
    // What the readers used when config carried no cap.
    extraDefaults: [[null, 100], [{}, 100]],
    errorWord: /session limit/i,
    used: 133,
    usage: (sql, state) => ((/FROM chat_sessions/.test(sql) && /status IN \('active', 'promoted'\)/.test(sql))
      ? { rows: [{ cnt: state.used }] } : null),
    updatedAt: '2026-10-19T12:00:00.000Z',
  },
];

// A stateful platform_settings store plus the target's usage count, shared
// by the service tests and the mounted admin router (which reads getPool()
// once, at mount).
function makeStore(t, { setting = null, used = t.used, failReads = false } = {}) {
  const state = { setting, used, failReads, queries: [], updatedBy: null };
  return {
    state,
    async query(sql, params = []) {
      state.queries.push({ sql, params });
      if (/FROM platform_settings s/.test(sql)) {
        if (state.failReads) throw new Error('db down');
        return {
          rows: state.setting == null ? [] : [{
            value: String(state.setting), updated_at: t.updatedAt, updated_by: state.updatedBy,
          }],
        };
      }
      if (/INSERT INTO platform_settings/.test(sql)) {
        state.setting = params[1];
        state.updatedBy = params[2] === 1 ? 'root' : null;
        return { rows: [] };
      }
      if (/DELETE FROM platform_settings WHERE key/.test(sql)) {
        state.setting = null;
        return { rows: [] };
      }
      return t.usage(sql, state) || { rows: [] };
    },
  };
}

// src/routes/admin.js destructures getPool from src/db/pool when it is first
// required, so a stub swapped in per mount reaches only the first mount: every
// later router would keep the first store. The stub is installed once, before
// that require, and hands each mount the store it was given.
let mountStore = null;
const poolMod = require('../src/db/pool');
const priorGetPool = poolMod.getPool;
poolMod.getPool = (...args) => (mountStore || priorGetPool(...args));
const { adminRoutes } = require('../src/routes/admin');

async function mount(t, store, user) {
  const config = { jwtSecret: 'test', [t.configKey]: t.deployValue };
  mountStore = store;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use(adminRoutes(config));
  mountStore = null;
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, body) => {
    const res = await fetch(`${base}${t.route}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, close: () => server.close() };
}

const FULL_ADMIN = { id: 1, username: 'root', isAdmin: true, canAdminWrite: true };
const VIEW_ADMIN = { id: 2, username: 'viewer', isAdmin: true, canAdminWrite: false, adminReadonly: true };

for (const t of TARGETS) {
  const svc = t.service;
  const config = () => ({ [t.configKey]: t.deployValue });

  // ─── 1. Precedence ────────────────────────────────────────────────────

  test(`${t.name}: the admin setting wins over the deploy value; with none stored, the deploy value applies`, async () => {
    assert.equal(await svc.effective(makeStore(t, { setting: t.above }), config()), t.above);
    assert.equal(await svc.effective(makeStore(t, { setting: t.below }), config()), t.below,
      'a setting below the deploy value is honoured too: it is a setting, not a raise-only floor');
    assert.equal(await svc.effective(makeStore(t), config()), t.deployValue);
    for (const [cfg, expected] of t.extraDefaults) {
      assert.equal(await svc.effective(makeStore(t), cfg), expected, JSON.stringify(cfg));
    }
  });

  test(`${t.name}: a stored value that is not a usable limit is ignored`, async () => {
    for (const bad of ['0', '-3', 'abc', '', String(svc.MAX_SETTING + 1), ...t.extraBadStored]) {
      assert.equal(await svc.effective(makeStore(t, { setting: bad }), config()), t.deployValue, bad);
    }
  });

  // ─── 2. Cache and failure ─────────────────────────────────────────────

  test(`${t.name}: the read is cached per pool and a write invalidates it`, async () => {
    const store = makeStore(t, { setting: t.above });
    const cfg = config();
    assert.equal(await svc.effective(store, cfg), t.above);
    store.state.setting = t.above + 10; // someone else's write, not through set()
    assert.equal(await svc.effective(store, cfg), t.above, 'cached within the TTL');
    await svc.set(store, { value: t.raised, actorId: 1 });
    assert.equal(await svc.effective(store, cfg), t.raised, 'set() invalidates this pool');
    assert.equal(await svc.effective(makeStore(t, { setting: 7 }), cfg), 7, 'pools never share a cache');
    assert.equal(svc.CACHE_TTL_MS, 10 * 1000);
  });

  test(`${t.name}: an unreadable setting falls back to the deploy value rather than dropping the cap`, async () => {
    assert.equal(await svc.effective(makeStore(t, { setting: t.above, failReads: true }), config()), t.deployValue);
  });

  // ─── 3. validate() and set() ──────────────────────────────────────────

  test(`${t.name}: validate accepts a whole number from 1 to the ceiling, or null to clear`, () => {
    assert.equal(svc.validate(null), null);
    assert.equal(svc.validate(1), null);
    assert.equal(svc.validate(svc.MAX_SETTING), null);
    for (const bad of [0, -1, 1.5, t.badString, undefined, NaN, svc.MAX_SETTING + 1, {}]) {
      assert.equal(typeof svc.validate(bad), 'string', String(bad));
    }
  });

  test(`${t.name}: set() upserts with the actor, and null deletes the row`, async () => {
    const store = makeStore(t);
    await svc.set(store, { value: t.above, actorId: 1 });
    const insert = store.state.queries.find((q) => /INSERT INTO platform_settings/.test(q.sql));
    assert.deepEqual(insert.params, [t.settingKey, String(t.above), 1]);
    assert.match(insert.sql, /ON CONFLICT \(key\) DO UPDATE/);
    assert.match(insert.sql, /updated_by = EXCLUDED\.updated_by/);
    await svc.set(store, { value: null, actorId: 1 });
    assert.equal(store.state.setting, null);
  });

  // ─── 4. The admin route ───────────────────────────────────────────────

  test(`${t.name}: PUT stores the limit, GET reads it back, and null goes back to the deploy value`, async () => {
    const store = makeStore(t);
    const { call, close } = await mount(t, store, FULL_ADMIN);
    try {
      let res = await call('GET');
      assert.equal(res.status, 200);
      assert.equal(res.body.limit, t.deployValue);
      assert.equal(res.body.source, 'default');
      assert.equal(res.body.used, t.used);

      res = await call('PUT', { limit: t.raised });
      assert.equal(res.status, 200);
      assert.equal(res.body.limit, t.raised);
      assert.equal(res.body.source, 'admin');
      assert.equal(res.body.setting.updatedBy, 'root', 'the audit trail names who set it');

      res = await call('PUT', { limit: null });
      assert.equal(res.status, 200);
      assert.equal(res.body.limit, t.deployValue);
      assert.equal(res.body.source, 'default');
    } finally {
      close();
    }
  });

  test(`${t.name}: PUT refuses a bad value and a missing field`, async () => {
    const store = makeStore(t);
    const { call, close } = await mount(t, store, FULL_ADMIN);
    try {
      for (const bad of [0, -5, 2.5, t.badString, svc.MAX_SETTING + 1]) {
        const res = await call('PUT', { limit: bad });
        assert.equal(res.status, 400, JSON.stringify(bad));
        assert.match(res.body.error, t.errorWord);
      }
      const missing = await call('PUT', {});
      assert.equal(missing.status, 400);
      assert.ok(!store.state.queries.some((q) => /INSERT INTO platform_settings/.test(q.sql)),
        'nothing was written');
    } finally {
      close();
    }
  });

  test(`${t.name}: a view-only admin can read the limit but not change it`, async () => {
    const store = makeStore(t);
    const { call, close } = await mount(t, store, VIEW_ADMIN);
    try {
      assert.equal((await call('GET')).status, 200);
      const res = await call('PUT', { limit: t.raised });
      assert.equal(res.status, 403);
      assert.equal(store.state.setting, null);
    } finally {
      close();
    }
    const route = t.route.replace(/\//g, '\\/');
    assert.match(read('src/routes/admin.js'), new RegExp(`router\\.put\\('${route}', requireAdminWrite,`));
  });
}
