'use strict';

// The admin's feature switches: platform features that are on by default,
// that a full admin turns off and on in the console, and that the operator
// can switch off absolutely from the deploy. Two targets, which used to be
// two copied suites (preview-projects-setting, versions-setting):
//
//  - Projects in previews (src/services/preview-projects-setting.js,
//    /api/admin/preview-projects): never in a preview, only on Kubernetes,
//    the operator's PREVIEW_PROJECTS_ENABLED=false absolute, then the
//    admin's setting, then on. Its card is in Admin > Limits
//    (frontend/src/features/admin/admin-limits.tsx).
//  - Versions (src/services/versions-setting.js, /api/admin/versions,
//    docs/plans/versions.md "The off switch"): the operator's
//    VERSIONS_ENABLED=false absolute, then the admin's setting, then on.
//
// Pinned for both, by the same tests:
//   1. The read is cached per pool, invalidated by a write, and fails safe
//      to on.
//   2. validate() takes true, false or null; set() upserts with the actor
//      ('on' / 'off'), and null deletes the row.
//   3. GET/PUT on the admin route: a full admin turns it off and on, null
//      goes back to the default, a bad body is a 400, the audit columns name
//      who set it; a view-only admin reads but cannot write; the deploy's
//      off switch is a 409 that stores nothing.
// Then each switch's own precedence and payload, and the preview card.
//
// Run with: node --test tests/admin-feature-switches.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const previewProjects = require('../src/services/preview-projects-setting');
const versions = require('../src/services/versions-setting');

const PREVIEW_CONFIG = { jwtSecret: 'test', appRuntime: 'kubernetes', previewProjectsEnabled: true, selfAppSlug: 'usernode-2d5619' };
const VERSIONS_CONFIG = { jwtSecret: 'test', selfAppSlug: 'usernode-2d5619' };

// A stateful platform_settings store, shared by the service tests and the
// mounted admin router. `live` answers Projects in previews' count; a
// store without it throws on any query it does not expect.
function makeStore({ value = null, live, failReads = false } = {}) {
  const state = { value, live, failReads, queries: [], updatedBy: null };
  return {
    state,
    async query(sql, params = []) {
      state.queries.push({ sql, params });
      if (/FROM platform_settings s/.test(sql)) {
        if (state.failReads) throw new Error('db down');
        return { rows: state.value == null ? [] : [{ value: state.value, updated_at: '2026-10-28T14:00:00Z', updated_by: state.updatedBy }] };
      }
      if (/INSERT INTO platform_settings/.test(sql)) {
        state.value = params[1];
        state.updatedBy = params[2] === 1 ? 'root' : null;
        return { rows: [] };
      }
      if (/DELETE FROM platform_settings/.test(sql)) { state.value = null; return { rows: [] }; }
      if (state.live !== undefined && /FROM preview_projects/.test(sql)) return { rows: [{ n: state.live }] };
      throw new Error(`unstubbed: ${sql.slice(0, 60)}`);
    },
  };
}

function withEnvVar(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  return Promise.resolve().then(fn).finally(() => {
    if (saved === undefined) delete process.env[name]; else process.env[name] = saved;
  });
}
const inProduction = (fn) => withEnvVar('USERNODE_ENV', 'production', fn);

async function mount(store, user, config, route) {
  const poolMod = require('../src/db/pool');
  const prior = poolMod.getPool;
  poolMod.getPool = () => store;
  // admin.js takes getPool when it loads, so a mount after the first would
  // keep the first one's store: load it fresh for each.
  delete require.cache[require.resolve('../src/routes/admin')];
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
    const res = await fetch(`${base}${route}`, {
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

const TARGETS = [
  {
    name: 'Projects in previews',
    setting: previewProjects,
    key: 'preview_projects',
    route: '/api/admin/preview-projects',
    config: PREVIEW_CONFIG,
    store: (opts = {}) => makeStore({ live: 2, ...opts }),
    // The switch is never on in a preview, so every test runs as production.
    run: inProduction,
    // The operator's off switch is the chart's value, carried in config.
    withDeployOff: (fn) => fn({ ...PREVIEW_CONFIG, previewProjectsEnabled: false }),
    deployOffError: /PREVIEW_PROJECTS_ENABLED is false/,
    checkDefaultGet(body) {
      assert.equal(body.enabled, true);
      assert.equal(body.source, 'default');
    },
  },
  {
    name: 'Versions',
    setting: versions,
    key: 'versions',
    route: '/api/admin/versions',
    config: VERSIONS_CONFIG,
    store: (opts = {}) => makeStore(opts),
    run: (fn) => withEnvVar('VERSIONS_ENABLED', undefined, fn),
    // The operator's off switch is the environment variable.
    withDeployOff: (fn) => withEnvVar('VERSIONS_ENABLED', 'false', () => fn(VERSIONS_CONFIG)),
    deployOffError: /VERSIONS_ENABLED is false/,
    checkDefaultGet(body) {
      assert.deepEqual(body, { enabled: true, source: 'default', setting: null });
    },
  },
];

// ─── 1–3. What every switch shares ──────────────────────────────────────

for (const t of TARGETS) {
  const { setting } = t;

  test(`${t.name}: the read is cached per pool, a write clears it, and a failed read falls back to on`, () => t.run(async () => {
    const store = t.store({ value: 'off' });
    assert.equal(await setting.enabled(t.config, store), false);
    store.state.value = 'on';
    assert.equal(await setting.enabled(t.config, store), false, 'cached for a few seconds');
    setting.invalidate(store);
    assert.equal(await setting.enabled(t.config, store), true);
    await setting.set(store, { value: false, actorId: 1 });
    assert.equal(await setting.enabled(t.config, store), false, 'a write is seen at once on its own server');
    assert.equal(await setting.enabled(t.config, t.store({ failReads: true })), true);
  }));

  test(`${t.name}: validate takes true, false or null; set upserts with the actor, and null deletes the row`, async () => {
    for (const ok of [true, false, null]) assert.equal(setting.validate(ok), null);
    for (const bad of ['on', 1, 0, undefined, {}]) assert.equal(typeof setting.validate(bad), 'string', String(bad));
    const store = t.store();
    await setting.set(store, { value: true, actorId: 1 });
    const insert = store.state.queries.find((q) => /INSERT INTO platform_settings/.test(q.sql));
    assert.deepEqual(insert.params, [t.key, 'on', 1]);
    assert.match(insert.sql, /ON CONFLICT \(key\) DO UPDATE/);
    await setting.set(store, { value: false, actorId: 1 });
    assert.equal(store.state.value, 'off');
    await setting.set(store, { value: null, actorId: 1 });
    assert.equal(store.state.value, null);
  });

  test(`${t.name}: a full admin turns it off and on, and null goes back to the default`, () => t.run(async () => {
    const store = t.store();
    const { call, close } = await mount(store, FULL_ADMIN, t.config, t.route);
    try {
      let res = await call('GET');
      assert.equal(res.status, 200);
      t.checkDefaultGet(res.body);

      res = await call('PUT', { enabled: false });
      assert.equal(res.status, 200);
      assert.equal(res.body.enabled, false);
      assert.equal(res.body.source, 'admin');
      assert.equal(res.body.setting.updatedBy, 'root', 'the audit trail names who set it');

      res = await call('PUT', { enabled: null });
      assert.equal(res.body.enabled, true);
      assert.equal(res.body.source, 'default');

      assert.equal((await call('PUT', {})).status, 400);
      assert.equal((await call('PUT', { enabled: 'off' })).status, 400);
    } finally {
      close();
    }
  }));

  test(`${t.name}: a view-only admin reads it but cannot change it; the deploy's off switch leaves nothing to set`, () => t.run(async () => {
    const viewer = await mount(t.store({ value: 'off' }), VIEW_ADMIN, t.config, t.route);
    try {
      assert.equal((await viewer.call('GET')).body.enabled, false);
      assert.equal((await viewer.call('PUT', { enabled: true })).status, 403);
    } finally {
      viewer.close();
    }
    await t.withDeployOff(async (config) => {
      const store = t.store();
      const off = await mount(store, FULL_ADMIN, config, t.route);
      try {
        const res = await off.call('PUT', { enabled: true });
        assert.equal(res.status, 409);
        assert.match(res.body.error, t.deployOffError);
        assert.equal(store.state.value, null, 'nothing was stored');
      } finally {
        off.close();
      }
    });
  }));
}

// ─── Projects in previews: its own precedence, payload and card ─────────

const CONFIG = PREVIEW_CONFIG;
const previewStore = (opts) => makeStore({ live: 2, ...opts });

test('Projects in previews: on by default; the admin turns it off and on; the operator\'s off and the deploy win', () => inProduction(async () => {
  const setting = previewProjects;
  assert.equal(await setting.enabled(CONFIG, previewStore()), true, 'nothing stored: on');
  assert.equal(await setting.enabled(CONFIG, previewStore({ value: 'off' })), false);
  assert.equal(await setting.enabled(CONFIG, previewStore({ value: 'on' })), true);
  assert.equal(await setting.enabled(CONFIG, previewStore({ value: 'garbled' })), true, 'an unreadable value is no setting');

  const off = previewStore({ value: 'on' });
  assert.equal(await setting.enabled({ ...CONFIG, previewProjectsEnabled: false }, off), false, 'the operator\'s switch is absolute');
  assert.equal(off.state.queries.length, 0, 'and reads nothing');
  assert.equal(await setting.enabled({ ...CONFIG, appRuntime: 'docker' }, previewStore({ value: 'on' })), false, 'Kubernetes only');
  process.env.USERNODE_ENV = 'staging';
  assert.equal(await setting.enabled(CONFIG, previewStore({ value: 'on' })), false, 'never in a preview');
}));

test('Projects in previews: the config reads the chart\'s value as an off switch: unset or anything but "false" leaves the admin to decide', () => {
  const read = (v) => {
    const saved = process.env.PREVIEW_PROJECTS_ENABLED;
    if (v === undefined) delete process.env.PREVIEW_PROJECTS_ENABLED; else process.env.PREVIEW_PROJECTS_ENABLED = v;
    try { return process.env.PREVIEW_PROJECTS_ENABLED !== 'false'; } finally {
      if (saved === undefined) delete process.env.PREVIEW_PROJECTS_ENABLED; else process.env.PREVIEW_PROJECTS_ENABLED = saved;
    }
  };
  assert.equal(read(undefined), true);
  assert.equal(read('true'), true);
  assert.equal(read('false'), false);
  const config = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');
  assert.match(config, /previewProjectsEnabled: process\.env\.PREVIEW_PROJECTS_ENABLED !== 'false'/);
});

test('Projects in previews: adminPayload says whether it is on and why, with how many projects previews have made', () => inProduction(async () => {
  const setting = previewProjects;
  const fresh = await setting.adminPayload(previewStore({ live: 2 }), CONFIG);
  assert.deepEqual({ ...fresh, perPreview: undefined, total: undefined },
    { enabled: true, source: 'default', setting: null, live: 2, perPreview: undefined, total: undefined });
  assert.ok(fresh.perPreview > 0 && fresh.total >= fresh.perPreview);
  const admin = await setting.adminPayload(previewStore({ value: 'off' }), CONFIG);
  assert.equal(admin.enabled, false);
  assert.equal(admin.source, 'admin');
  assert.equal(admin.setting.value, false);
  const off = await setting.adminPayload(previewStore({ value: 'on' }), { ...CONFIG, previewProjectsEnabled: false });
  assert.deepEqual([off.enabled, off.source, off.setting], [false, 'off', null]);
  const docker = await setting.adminPayload(previewStore(), { ...CONFIG, appRuntime: 'docker' });
  assert.equal(docker.source, 'unsupported');
}));

test('Projects in previews: the card renders its ids and offers nothing until it has read the setting', () => {
  globalThis.window = globalThis.window || globalThis;
  const mod = loadTsx('frontend/src/features/admin/admin-limits.tsx', {
    stubs: {
      './admin-console.js': { AdminUI: new Proxy({}, { get: (_t, key) => (key === 'btn' ? new Proxy({}, { get: () => 'btn' }) : String(key)) }) },
      '../../lib/legacy-portals': { mountLegacyPortal() {}, unmountLegacyPortal() {} },
    },
  });
  const html = renderToHtml(createElement(mod.PreviewProjectsCard, { canWrite: true }));
  assert.match(html, /id="admin-preview-projects"/);
  assert.match(html, /id="admin-preview-projects-state"/);
  assert.match(html, />Projects in previews</);
  assert.match(html, /make projects inside the preview of a Homeroom change/);
  // The control is a switch in a settings row now, and the row's title is
  // named after the switch's id whether or not it is drawn (request 7224).
  assert.doesNotMatch(html, /id="admin-preview-projects-toggle-btn"|role="switch"|<button\b/, 'no switch before the read lands');
  assert.doesNotMatch(html, /—/, 'no em dash in the copy');
  const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'features', 'admin', 'admin-limits.tsx'), 'utf8');
  // Limits is three tabs now (request 7224): the limits and GitHub's budget
  // are the first, and this card leads the Features tab that follows it.
  assert.match(source, /<TabPanel tabsId=\{LIMITS_TABS_ID\} tab="limits" active=\{tab === 'limits'\}>[\s\S]*?<GithubBudgetCard \/>[\s\S]*?<\/TabPanel>\s*<TabPanel tabsId=\{LIMITS_TABS_ID\} tab="features" active=\{tab === 'features'\}>\s*<SettingsGroup title="Features"[^>]*>\s*<PreviewProjectsCard canWrite=\{canWrite\} \/>/,
    'it sits in Limits, after the limits and GitHub\'s budget');
});

// ─── Versions: its own precedence and payload ───────────────────────────

const withVersionsEnv = (value, fn) => withEnvVar('VERSIONS_ENABLED', value, fn);

test('Versions: on by default; the admin turns it off and on; the operator\'s off wins', () => withVersionsEnv(undefined, async () => {
  const setting = versions;
  const CFG = VERSIONS_CONFIG;
  assert.equal(setting.KEY, 'versions');
  assert.equal(await setting.enabled(CFG, makeStore()), true, 'nothing stored: on');
  assert.equal(await setting.enabled(CFG, makeStore({ value: 'off' })), false);
  assert.equal(await setting.enabled(CFG, makeStore({ value: 'on' })), true);
  assert.equal(await setting.enabled(CFG, makeStore({ value: 'garbled' })), true, 'an unreadable value is no setting');

  const off = makeStore({ value: 'on' });
  await withVersionsEnv('false', async () => {
    assert.equal(await setting.enabled(CFG, off), false, 'the operator\'s switch is absolute');
    assert.equal(off.state.queries.length, 0, 'and reads nothing');
  });
  await withVersionsEnv('FALSE ', async () => {
    assert.equal(setting.deployBlock(CFG), 'off');
  });
  await withVersionsEnv('true', async () => {
    assert.equal(setting.deployBlock(CFG), null, 'anything but "false" leaves the admin to decide');
  });
  assert.equal(setting.deployBlock({ ...CFG, versionsEnabled: false }), 'off', 'a config that carries it');
  assert.equal(setting.deployBlock({ ...CFG, versionsEnabled: true }), null);
}));

test('Versions: adminPayload says whether it is on and why', () => withVersionsEnv(undefined, async () => {
  const setting = versions;
  assert.deepEqual(await setting.adminPayload(makeStore(), VERSIONS_CONFIG), { enabled: true, source: 'default', setting: null });
  const admin = await setting.adminPayload(makeStore({ value: 'off' }), VERSIONS_CONFIG);
  assert.equal(admin.enabled, false);
  assert.equal(admin.source, 'admin');
  assert.equal(admin.setting.value, false);
  await withVersionsEnv('false', async () => {
    assert.deepEqual(await setting.adminPayload(makeStore({ value: 'on' }), VERSIONS_CONFIG), { enabled: false, source: 'off', setting: null });
  });
}));
