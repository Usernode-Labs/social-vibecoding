'use strict';

// The server-wide app limit as an admin setting (services/app-limit.js).
//
// MAX_APPS was an environment variable only, and the Kubernetes deploy's
// chart does not pass it through, so "Ask an admin to … raise the limit"
// asked for something no admin could do. The limit is now stored in
// platform_settings and edited in Admin → Limits. Pinned here:
//
//   1. MAX_APPS <= 0 is an absolute off switch (evidence runtimes rely on
//      it over a cloned production setting), ahead of the admin's setting.
//   2. adminPayload says what is in force and where it comes from.
//   3. PUT /api/admin/app-limit is a 409 when the deploy switched the cap
//      off.
//
// What the app limit shares with the session limit (the precedence of the
// setting over MAX_APPS, the cache and its fail-safe, validate() and set(),
// and the GET/PUT round trip, validation and view-only gate) is pinned once
// for both in tests/admin-limit-setting-contract.test.js.
//   4. Every reader resolves the cap through effective() — no route reads
//      config.maxApps for it any more.
//   5. The console card.
//
// Run with: node --test tests/app-limit.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// A stateful platform_settings + apps store, shared by the service tests
// and the mounted admin router (which reads getPool() once, at mount).
function makeStore({ setting = null, live = 12, failReads = false } = {}) {
  const state = {
    setting, live, failReads, queries: [],
    updatedBy: null,
  };
  return {
    state,
    async query(sql, params = []) {
      state.queries.push({ sql, params });
      if (/FROM platform_settings s/.test(sql)) {
        if (state.failReads) throw new Error('db down');
        return {
          rows: state.setting == null ? [] : [{
            value: String(state.setting), updated_at: '2026-09-26T12:00:00.000Z',
            updated_by: state.updatedBy,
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
      if (/SELECT COUNT\(\*\)::int AS n FROM apps WHERE status <> 'error'/.test(sql)) {
        return { rows: [{ n: state.live }] };
      }
      return { rows: [] };
    },
  };
}

const appLimit = require('../src/services/app-limit');

// ─── 1. The off switch ──────────────────────────────────────────────────

test('MAX_APPS <= 0 switches the cap off, the stored setting included, without reading it', async () => {
  // Evidence runtimes set MAX_APPS=0 over a database cloned from production;
  // a production setting must not put the cap back there.
  for (const maxApps of [0, -1, undefined, 'nonsense']) {
    const store = makeStore({ setting: 10 });
    assert.equal(await appLimit.effective(store, { maxApps }), 0, String(maxApps));
    assert.equal(store.state.queries.length, 0, 'no database read when the cap is off');
  }
});

// ─── 2. The payload ─────────────────────────────────────────────────────

test('adminPayload says what is in force and where it comes from', async () => {
  const config = { maxApps: 50 };
  assert.deepEqual(
    await appLimit.adminPayload(makeStore({ live: 48 }), config),
    { limit: 50, source: 'default', defaultLimit: 50, setting: null, used: 48,
      max: appLimit.MAX_SETTING, warnPercent: 80, turnedAway: 0, turnedAwaySince: null });
  const admin = await appLimit.adminPayload(makeStore({ setting: 120, live: 48 }), config);
  assert.equal(admin.limit, 120);
  assert.equal(admin.source, 'admin');
  assert.equal(admin.setting.value, 120);
  const off = await appLimit.adminPayload(makeStore({ setting: 120, live: 48 }), { maxApps: 0 });
  assert.equal(off.limit, 0);
  assert.equal(off.source, 'disabled');
  assert.equal(off.setting, null);
});

// ─── 3. The admin route's own refusal ───────────────────────────────────

async function mount(store, user, config = { jwtSecret: 'test', maxApps: 50 }) {
  const poolMod = require('../src/db/pool');
  const prior = poolMod.getPool;
  poolMod.getPool = () => store;
  const { adminRoutes } = require('../src/routes/admin');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use(adminRoutes(config));
  poolMod.getPool = prior;
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, body) => {
    const res = await fetch(`${base}/api/admin/app-limit`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, close: () => server.close() };
}

const FULL_ADMIN = { id: 1, username: 'root', isAdmin: true, canAdminWrite: true };

// A bad value and a missing field are the contract's
// (tests/admin-limit-setting-contract.test.js); this refusal is the app
// cap's alone.
test('PUT refuses a limit when the deploy switched the cap off', async () => {
  const off = await mount(makeStore(), FULL_ADMIN, { jwtSecret: 'test', maxApps: 0 });
  try {
    const res = await off.call('PUT', { limit: 100 });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /switched the app limit off/);
  } finally {
    off.close();
  }
});

// ─── 4. Every reader goes through effective() ───────────────────────────

test('no route reads config.maxApps for the cap; each asks the resolver', () => {
  for (const rel of ['src/routes/apps.js', 'src/routes/auth.js']) {
    const src = read(rel);
    assert.doesNotMatch(src, /config\.maxApps/, `${rel} reads the cap through services/app-limit.js`);
    assert.match(src, /appLimit\.effective\(pool, config\)/);
  }
  const apps = read('src/routes/apps.js');
  // Both write routes, and full admins still bypass without a read.
  assert.equal((apps.match(/const maxApps = req\.user\?\.canAdminWrite \? 0 : await appLimit\.effective\(pool, config\);/g) || []).length, 2);
  assert.equal((apps.match(/This server is at its app limit \(\$\{maxApps\}\)/g) || []).length, 2,
    'the refusal names the cap it enforced');
  // The alerts measure the same cap, and the staging fixture fills to it.
  assert.match(read('src/services/platform-limit-alerts.js'), /cap: \(config, pool\) => appLimit\.effective\(pool, config\)/);
  assert.match(read('src/db/migrate.js'), /require\('\.\.\/services\/app-limit'\)\.effective\(pool, config\)/);
});

// ─── 5. The console card ────────────────────────────────────────────────

test('the App limit card renders its ids and stays disabled until it has read the limit', () => {
  globalThis.window = globalThis.window || globalThis;
  const mod = loadTsx('frontend/src/features/admin/admin-limits.tsx', {
    stubs: {
      './admin-console.js': { AdminUI: new Proxy({}, { get: (_t, key) => (key === 'btn' ? new Proxy({}, { get: () => 'btn' }) : String(key)) }) },
      '../../lib/legacy-portals': { mountLegacyPortal() {}, unmountLegacyPortal() {} },
    },
  });
  const html = renderToHtml(createElement(mod.AppLimitCard, { canWrite: true }));
  assert.match(html, /id="admin-app-limit"/);
  assert.match(html, /id="admin-app-limit-usage"/);
  assert.match(html, />App limit</);
  assert.match(html, /How many live apps the whole server allows/);
  assert.match(html, /id="admin-app-limit-input"[^>]*disabled=""/, 'no edits before the read lands');
  assert.match(html, /id="admin-save-app-limit-btn"[^>]*disabled=""/);
  assert.doesNotMatch(html, /—/, 'no em dash in the copy');

  const viewOnly = renderToHtml(createElement(mod.AppLimitCard, { canWrite: false }));
  assert.doesNotMatch(viewOnly, /admin-save-app-limit-btn/, 'a view-only admin gets no Save');
  assert.match(viewOnly, /id="admin-app-limit-input"[^>]*disabled=""/);
});

test('the section is called Limits now that it holds more than spend', () => {
  assert.match(read('frontend/src/features/admin/admin-console.js'),
    /\{ key: 'limits', label: 'Limits', group: 'People' \}/);
});

test('#6901: the App limit card says how many were turned away, and nothing at zero', () => {
  globalThis.window = globalThis.window || globalThis;
  const mod = loadTsx('frontend/src/features/admin/admin-limits.tsx', {
    stubs: {
      './admin-console.js': { AdminUI: new Proxy({}, { get: (_t, key) => (key === 'btn' ? new Proxy({}, { get: () => 'btn' }) : String(key)) }) },
      '../../lib/legacy-portals': { mountLegacyPortal() {}, unmountLegacyPortal() {} },
    },
  });
  assert.equal(mod.turnedAwayLine({ turnedAway: 0, turnedAwaySince: null }), null,
    'no line once the server has room again');
  assert.equal(mod.turnedAwayLine({}), null);
  assert.equal(mod.turnedAwayLine(null), null);
  const line = mod.turnedAwayLine({ turnedAway: 7, turnedAwaySince: '2026-11-13T17:31:00.000Z' });
  assert.equal(line.count, 7);
  assert.match(line.when, /\d/, 'the run\'s start, in the viewer\'s own form');

  const html = renderToHtml(createElement(mod.AppLimitCard, { canWrite: true }));
  assert.match(html, /While it is full, they are also told when someone is turned away\./,
    'the card explains the refusals too');
  assert.doesNotMatch(html, /id="admin-app-limit-turned-away"/,
    'nothing is drawn before the read lands');
});
