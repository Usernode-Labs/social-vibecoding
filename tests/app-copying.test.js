// #7801: anyone who can see an app may copy it by default, until its maker
// (or an admin) switches copying off; then only the maker and the app's
// admins may copy it. Covers the fork route's gate, the maker's copying
// route, and the accessFlags pair the menus read. Route-level, stubbed the
// way tests/app-fork-retry-route.test.js is.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
}

const ids = {
  logger: require.resolve('../src/services/logger'),
  appCreator: require.resolve('../src/services/app-creator'),
  appForker: require.resolve('../src/services/app-forker'),
  caddy: require.resolve('../src/services/caddy'),
  docker: require.resolve('../src/services/docker'),
  github: require.resolve('../src/services/github'),
  driftPoller: require.resolve('../src/services/main-drift-poller'),
  appSecrets: require.resolve('../src/services/app-secrets'),
  appManifest: require.resolve('../src/services/app-manifest'),
  renamePr: require.resolve('../src/services/rename-pr'),
  staging: require.resolve('../src/services/staging'),
  lifecycle: require.resolve('../src/services/lifecycle'),
  rateLimits: require.resolve('../src/middleware/rate-limits'),
  pool: require.resolve('../src/db/pool'),
  platform: require.resolve('../src/workflow/platform.ts'),
  appAccess: require.resolve('../src/services/app-access'),
  appAdmins: require.resolve('../src/services/app-admins'),
  appAllowance: require.resolve('../src/services/app-allowance'),
  appLimit: require.resolve('../src/services/app-limit'),
  platformLimits: require.resolve('../src/services/platform-limit-alerts'),
  events: require.resolve('../src/services/events'),
  homeroomBotDm: require.resolve('../src/services/homeroom-bot-dm'),
  appsRoute: require.resolve('../src/routes/apps'),
};
for (const id of Object.values(ids)) delete require.cache[id];

let sourceApp;
let currentUser;
let appAdminIds;
let queries;
let inserted;

stub(ids.logger, { info() {}, warn() {}, error() {}, debug() {} });
stub(ids.appCreator, {});
stub(ids.appForker, { findForkSource: async () => sourceApp });
stub(ids.caddy, { productionHostname: (slug) => `${slug}.example.test` });
stub(ids.docker, { getHostPort: async () => null });
stub(ids.github, { parseGithubUrl: () => null, isEnabled: () => false });
stub(ids.driftPoller, { checkByHand: async () => ({}) });
stub(ids.appSecrets, {});
const realManifest = require('../src/services/app-manifest');
stub(ids.appManifest, {
  MAX_APP_NAME_LENGTH: 64,
  MAX_APP_SLUG_LENGTH: realManifest.MAX_APP_SLUG_LENGTH,
  buildAppSlug: realManifest.buildAppSlug,
});
stub(ids.renamePr, {});
stub(ids.staging, { rebuildProduction: async () => ({}), MissingSecretsError: class extends Error {} });
stub(ids.lifecycle, { drainGuard: (_req, _res, next) => next() });
stub(ids.rateLimits, {
  appCreateLimiter: (_req, _res, next) => next(),
  appAllowanceRequestLimiter: (_req, _res, next) => next(),
  issueCreateLimiter: (_req, _res, next) => next(),
  githubLookupLimiter: (_req, _res, next) => next(),
  feedbackTitleLimiter: (_req, _res, next) => next(),
  firstSessionMomentLimiter: (_req, _res, next) => next(),
  groupChatWriteLimiter: (_req, _res, next) => next(),
});
stub(ids.platformLimits, { nudge() {}, noteRefusal() {} });
stub(ids.events, { record() {}, EVENT_TYPES: { APP_CREATED: 'app_created' } });
stub(ids.homeroomBotDm, { noteProjectMade: async () => {} });
stub(ids.appAllowance, { read: async () => ({ canCreateApps: true }) });
stub(ids.appLimit, { effective: async () => 0 });
stub(ids.appAccess, {
  ACCESS_COLUMNS: 'id, slug, created_by, self_hosted, collab_visibility, view_visibility, moderation_suspended_at, copying_allowed',
  async checkAppAccess(_pool, app, user) {
    if (!app || app.moderation_suspended_at) return false;
    if (user?.isAdmin) return true;
    return app.view_visibility === 'public';
  },
  async getAppForUser(_pool, slug) {
    return sourceApp && sourceApp.slug === slug ? sourceApp : null;
  },
  stripAppSecrets: (row) => row,
});
stub(ids.appAdmins, {
  async canManageApp(_pool, app, user) {
    if (!app || !user) return false;
    if (user.canAdminWrite) return true;
    if (user.id != null && app.created_by === user.id) return true;
    return appAdminIds.includes(user.id);
  },
});

const pool = {
  async query(sql, params = []) {
    const text = String(sql);
    queries.push({ sql: text, params });
    if (/SELECT \* FROM apps WHERE slug = \$1/.test(text)) {
      return sourceApp && params[0] === sourceApp.slug ? { rows: [sourceApp] } : { rows: [] };
    }
    if (/UPDATE apps SET copying_allowed/.test(text)) {
      sourceApp.copying_allowed = params[0];
      return { rows: [{ copying_allowed: params[0] }] };
    }
    if (/WITH new_app AS/.test(text)) {
      inserted = { name: params[0], slug: params[1], created_by: params[2] };
      return { rows: [{ id: 77, name: params[0], slug: params[1], created_by: params[2], status: 'creating' }] };
    }
    return { rows: [], rowCount: 1 };
  },
};
stub(ids.pool, { getPool: () => pool });

delete require.cache[ids.appsRoute];
const { appRoutes, accessFlags } = require(ids.appsRoute);

function app(overrides = {}) {
  return {
    id: 11,
    name: 'Pancake Planner',
    slug: 'pancake-planner',
    repo_url: 'https://github.com/acme/pancake-planner',
    status: 'running',
    created_by: 9,
    self_hosted: false,
    collab_visibility: 'public',
    view_visibility: 'public',
    copying_allowed: true,
    ...overrides,
  };
}

function startServer() {
  const serverApp = express();
  serverApp.use(express.json());
  serverApp.use((req, _res, next) => { req.user = currentUser; next(); });
  serverApp.use(appRoutes({ maxApps: 0 }));
  return new Promise((resolve) => {
    const server = serverApp.listen(0, () => resolve(server));
  });
}

async function post(server, path, body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${server.address().port}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { res, body: await res.json() };
}

test.beforeEach(() => {
  sourceApp = app();
  currentUser = { id: 5, username: 'visitor' };
  appAdminIds = [];
  queries = [];
  inserted = null;
});

test('a visitor can copy an app by default', async () => {
  const server = await startServer();
  try {
    const { res } = await post(server, '/api/apps/pancake-planner/fork', { name: 'My Pancakes' });
    assert.equal(res.status, 201);
    assert.ok(inserted, 'the copy is inserted');
  } finally {
    server.close();
  }
});

test('a visitor cannot copy an app whose maker switched copying off', async () => {
  sourceApp.copying_allowed = false;
  const server = await startServer();
  try {
    const { res, body } = await post(server, '/api/apps/pancake-planner/fork', { name: 'My Pancakes' });
    assert.equal(res.status, 403);
    assert.equal(body.code, 'copying_off');
    assert.match(body.error, /maker has not allowed copies/);
    assert.equal(inserted, null, 'no row is inserted');
  } finally {
    server.close();
  }
});

test('the maker, an app admin and a platform admin can copy with copying off', async () => {
  for (const user of [{ id: 9, username: 'maker' }, { id: 5, username: 'app-admin' }, { id: 5, username: 'admin', canAdminWrite: true }]) {
    sourceApp = app({ copying_allowed: false });
    currentUser = user;
    appAdminIds = user.username === 'app-admin' ? [5] : [];
    inserted = null;
    const server = await startServer();
    try {
      const { res } = await post(server, '/api/apps/pancake-planner/fork', { name: 'My Pancakes' });
      assert.equal(res.status, 201, `${user.username} may copy`);
      assert.ok(inserted, `${user.username} got a copy`);
    } finally {
      server.close();
    }
  }
});

test('a private app the viewer cannot see answers 404, never 403', async () => {
  sourceApp.view_visibility = 'private';
  const server = await startServer();
  try {
    const { res } = await post(server, '/api/apps/pancake-planner/fork', { name: 'My Pancakes' });
    assert.equal(res.status, 404);
  } finally {
    server.close();
  }
});

test('the platform\'s own app still answers its own refusal, never the copying one', async () => {
  sourceApp.self_hosted = true;
  const server = await startServer();
  try {
    const { res, body } = await post(server, '/api/apps/pancake-planner/fork', { name: 'My Pancakes' });
    assert.equal(res.status, 400);
    assert.equal(body.code, undefined);
  } finally {
    server.close();
  }
});

test('the copying route rejects a body that is not a boolean', async () => {
  currentUser = { id: 9, username: 'maker' };
  const server = await startServer();
  try {
    const { res } = await post(server, '/api/apps/pancake-planner/copying', { allowed: 'yes' });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('the copying route refuses someone who does not manage the app', async () => {
  const server = await startServer();
  try {
    const { res } = await post(server, '/api/apps/pancake-planner/copying', { allowed: false });
    assert.equal(res.status, 403);
    assert.equal(sourceApp.copying_allowed, true);
  } finally {
    server.close();
  }
});

test('the copying route refuses the platform\'s own app', async () => {
  sourceApp.self_hosted = true;
  currentUser = { id: 9, username: 'maker' };
  const server = await startServer();
  try {
    const { res } = await post(server, '/api/apps/pancake-planner/copying', { allowed: false });
    assert.equal(res.status, 403);
    assert.equal(sourceApp.copying_allowed, true);
  } finally {
    server.close();
  }
});

test('the maker\'s copying route turns copying off and back on', async () => {
  currentUser = { id: 9, username: 'maker' };
  const server = await startServer();
  try {
    let { res, body } = await post(server, '/api/apps/pancake-planner/copying', { allowed: false });
    assert.equal(res.status, 200);
    assert.deepEqual(body, { ok: true, copying_allowed: false });
    assert.equal(sourceApp.copying_allowed, false);
    ({ res, body } = await post(server, '/api/apps/pancake-planner/copying', { allowed: true }));
    assert.equal(res.status, 200);
    assert.equal(sourceApp.copying_allowed, true);
  } finally {
    server.close();
  }
});

test('accessFlags tells the menus who may copy and who may toggle it', () => {
  const maker = { id: 9 };
  const visitor = { id: 5 };
  const admin = { id: 5, canAdminWrite: true };
  const off = app({ copying_allowed: false });
  const on = app();

  assert.deepEqual(
    (({ can_copy, can_toggle_copy }) => ({ can_copy, can_toggle_copy }))(accessFlags(off, maker, false)),
    { can_copy: true, can_toggle_copy: true }
  );
  assert.deepEqual(
    (({ can_copy, can_toggle_copy }) => ({ can_copy, can_toggle_copy }))(accessFlags(off, visitor, false)),
    { can_copy: false, can_toggle_copy: false }
  );
  assert.deepEqual(
    (({ can_copy, can_toggle_copy }) => ({ can_copy, can_toggle_copy }))(accessFlags(on, visitor, false)),
    { can_copy: true, can_toggle_copy: false }
  );
  assert.deepEqual(
    (({ can_copy, can_toggle_copy }) => ({ can_copy, can_toggle_copy }))(accessFlags(off, admin, false)),
    { can_copy: true, can_toggle_copy: true }
  );
  assert.deepEqual(
    (({ can_copy, can_toggle_copy }) => ({ can_copy, can_toggle_copy }))(accessFlags(on, { id: 5 }, false, new Set([11]))),
    { can_copy: true, can_toggle_copy: true }
  );
  // The platform's own app cannot be copied or switched by anyone.
  assert.deepEqual(
    (({ can_copy, can_toggle_copy }) => ({ can_copy, can_toggle_copy }))(accessFlags(app({ self_hosted: true }), admin, false)),
    { can_copy: false, can_toggle_copy: false }
  );
});
