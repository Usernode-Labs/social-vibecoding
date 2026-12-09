'use strict';

// The platform-wide session cap as an admin setting
// (services/session-limit.js).
//
// MAX_GLOBAL_SESSIONS was an environment variable only. On the Kubernetes
// deploy it lives in the infra repository's chart, so on 19 Oct 2026, at
// 133 of 140, raising it meant an infra commit and a rollout. The cap is now
// stored in platform_settings and edited in Admin → Limits, like the app
// limit (tests/app-limit.test.js). Pinned here:
//
//   1. adminPayload says what is in force, where it comes from and how many
//      count against it.
//   2. The cluster quota beside the field.
//   3. (What it shares with the app limit — the precedence of the setting
//      over MAX_GLOBAL_SESSIONS, the cache and its fail-safe, validate() and
//      set(), and GET/PUT /api/admin/session-limit's round trip, validation
//      and view-only gate — is pinned once for both in
//      tests/admin-limit-setting-contract.test.js.)
//   4. Every reader resolves the cap through effective(): the start, resume
//      and reopen gate, the proposal machine's Resume, the limit alert and
//      the status page.
//   5. The console card, with the cluster quota beside the field.
//
// Run with: node --test tests/session-limit.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// A stateful platform_settings + chat_sessions store for the service tests.
function makeStore({ setting = null, used = 131, failReads = false } = {}) {
  const state = { setting, used, failReads, queries: [], updatedBy: null };
  return {
    state,
    async query(sql, params = []) {
      state.queries.push({ sql, params });
      if (/FROM platform_settings s/.test(sql)) {
        if (state.failReads) throw new Error('db down');
        return {
          rows: state.setting == null ? [] : [{
            value: String(state.setting), updated_at: '2026-10-19T12:00:00.000Z', updated_by: state.updatedBy,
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
      if (/FROM chat_sessions/.test(sql) && /status IN \('active', 'promoted'\)/.test(sql)) {
        return { rows: [{ cnt: state.used }] };
      }
      return { rows: [] };
    },
  };
}

const sessionLimit = require('../src/services/session-limit');

// ─── 1–2. The payload and the quota ─────────────────────────────────────

test('adminPayload says what is in force, where it comes from, and how many count against it', async () => {
  const config = { maxGlobalSessions: 140 };
  assert.deepEqual(
    await sessionLimit.adminPayload(makeStore({ used: 131 }), config),
    { limit: 140, source: 'default', defaultLimit: 140, setting: null, used: 131,
      max: sessionLimit.MAX_SETTING, warnPercent: 80, quota: null });
  const admin = await sessionLimit.adminPayload(makeStore({ setting: 180, used: 131 }), config);
  assert.equal(admin.limit, 180);
  assert.equal(admin.source, 'admin');
  assert.equal(admin.setting.value, 180);
});

test('the quota beside the field is the namespaces\' pods, CPU and memory requests, and nothing off Kubernetes', async () => {
  const kubernetes = require('../src/services/kubernetes');
  const prior = kubernetes.listNamespaceCapacity;
  kubernetes.listNamespaceCapacity = async () => [
    { namespace: 'social-apps', resources: {
      pods: { used: '249', hard: '320', percent: 77.8 },
      requestsCpu: { used: '24750m', hard: '32', percent: 77.3 },
      requestsMemory: { used: '31Gi', hard: '44Gi', percent: 70.5 },
      secrets: { used: '10', hard: '100', percent: 10 },
    } },
    { namespace: 'social-workers', quotaName: null, resources: null },
  ];
  try {
    assert.equal(await sessionLimit.readQuota({ appRuntime: 'docker' }), null);
    assert.deepEqual(await sessionLimit.readQuota({ appRuntime: 'kubernetes' }), [{
      namespace: 'social-apps',
      pods: { used: '249', hard: '320', percent: 77.8 },
      requestsCpu: { used: '24750m', hard: '32', percent: 77.3 },
      requestsMemory: { used: '31Gi', hard: '44Gi', percent: 70.5 },
    }]);
    kubernetes.listNamespaceCapacity = async () => { throw new Error('forbidden'); };
    assert.equal(await sessionLimit.readQuota({ appRuntime: 'kubernetes' }), null, 'a failed read draws no quota');
  } finally {
    kubernetes.listNamespaceCapacity = prior;
  }
});

// ─── 4. Every reader goes through effective() ───────────────────────────

test('the start, resume and reopen gate enforces the stored setting', async () => {
  const lifecycle = require('../src/services/session-lifecycle');
  const priorFree = lifecycle.freeGlobalSlot;
  lifecycle.freeGlobalSlot = async () => ({ freed: false });
  try {
    // 133 in use under MAX_GLOBAL_SESSIONS=130: full. Raised to 180 here: room.
    const config = { maxGlobalSessions: 130 };
    const full = makeStore({ used: 133 });
    assert.equal((await lifecycle.claimGlobalSlot({ pool: full, config, path: 'start' })).ok, false);
    const raised = makeStore({ used: 133, setting: 180 });
    assert.equal((await lifecycle.claimGlobalSlot({ pool: raised, config, path: 'start' })).ok, true);
  } finally {
    lifecycle.freeGlobalSlot = priorFree;
  }
});

test('no reader takes the cap from config.maxGlobalSessions; each asks the resolver', () => {
  const readers = {
    'src/services/session-lifecycle.js': /const cap = await require\('\.\/session-limit'\)\.effective\(pool, config\);/,
    'src/routes/sessions.js': /global: await require\('\.\.\/services\/session-limit'\)\.effective\(pool, config\),/,
    'src/services/platform-limit-alerts.js': /cap: \(config, pool\) => sessionLimit\.effective\(pool, config\),/,
    'src/services/status.js': /require\('\.\/session-limit'\)\.effective\(pool, config\)/,
  };
  for (const [rel, reads] of Object.entries(readers)) {
    const code = read(rel).split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, /config\.maxGlobalSessions/, `${rel} reads the cap through services/session-limit.js`);
    assert.match(code, reads, rel);
  }
});

test('the session limit alert says where the limit is raised, and opens there', () => {
  const { buildNotificationCopy } = require('../src/services/mobile-push-policy');
  const full = buildNotificationCopy('platform_limit', { detail: 'sessions_full:140:140' });
  assert.match(full.body, /until the limit is raised in Admin → Limits/);
  const en = JSON.parse(read('frontend/locales/en/notifications.json'));
  assert.match(en['row.limit.sessions.full.body_other'].text, /raised in Admin → Limits/);
  assert.doesNotMatch(en['row.limit.sessions.full.body_other'].text, /MAX_GLOBAL_SESSIONS/);
  const tap = read('frontend/src/features/notifications/notifications.js');
  assert.match(tap, /if \(item\.kind === 'platform_limit'\) \{\n\s+Notifications\._dismissSheetForNav\(\);\n\s+const section = 'limits';/);
});

// ─── 5. The console card ────────────────────────────────────────────────

test('the Session limit card renders its ids, sits under the App limit, and waits for its read', () => {
  globalThis.window = globalThis.window || globalThis;
  const mod = loadTsx('frontend/src/features/admin/admin-limits.tsx', {
    stubs: {
      './admin-console.js': { AdminUI: new Proxy({}, { get: (_t, key) => (key === 'btn' ? new Proxy({}, { get: () => 'btn' }) : String(key)) }) },
      '../../lib/legacy-portals': { mountLegacyPortal() {}, unmountLegacyPortal() {} },
    },
  });
  const html = renderToHtml(createElement(mod.SessionLimitCard, { canWrite: true }));
  assert.match(html, /id="admin-session-limit"/);
  assert.match(html, /id="admin-session-limit-usage"/);
  assert.match(html, />Session limit</);
  assert.match(html, /How many coding sessions the whole platform runs at once/);
  assert.match(html, /id="admin-session-limit-input"[^>]*disabled=""/, 'no edits before the read lands');
  assert.match(html, /id="admin-save-session-limit-btn"[^>]*disabled=""/);
  assert.doesNotMatch(html, /—/, 'no em dash in the copy');

  const viewOnly = renderToHtml(createElement(mod.SessionLimitCard, { canWrite: false }));
  assert.doesNotMatch(viewOnly, /admin-save-session-limit-btn/, 'a view-only admin gets no Save');

  const src = read('frontend/src/features/admin/admin-limits.tsx');
  assert.match(src, /<AppLimitCard canWrite=\{canWrite\} \/>\n\n\s+<SessionLimitCard canWrite=\{canWrite\} \/>/);
  assert.match(src, /id="admin-session-limit-quota"/);
});
