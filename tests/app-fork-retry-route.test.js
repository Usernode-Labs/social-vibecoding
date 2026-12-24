// Route-level regression coverage for issue #1549. A failed fork must retry
// through app-forker, never through the fresh starter-template path, and a
// source that is still being created must be refused before an async fork row
// is inserted.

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
  appsRoute: require.resolve('../src/routes/apps'),
};
for (const id of Object.values(ids)) delete require.cache[id];

let failedApp;
let sourceApp;
let currentUser;
let retryCalls;
let retryAnswer;
let queries;

stub(ids.logger, { info() {}, warn() {}, error() {}, debug() {} });
stub(ids.appCreator, {
});
stub(ids.appForker, {
  findForkSource: async () => sourceApp,
});
stub(ids.caddy, { productionHostname: (slug) => `${slug}.example.test` });
stub(ids.docker, { getHostPort: async () => null });
stub(ids.github, { parseGithubUrl: () => null, isEnabled: () => false });
stub(ids.driftPoller, { checkByHand: async () => ({}) });
// A project's making (src/workflow/app-creation/): what Retry asked of it,
// and what it answers.
stub(ids.platform, { retryCreation: async (appId, o) => { retryCalls.push([appId, o]); return retryAnswer; } });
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
  // Every limiter apps.js imports must appear here: express rejects an
  // `undefined` middleware at mount time, so a missing one fails the whole
  // route module, not just the route that uses it.
  githubLookupLimiter: (_req, _res, next) => next(),
  feedbackTitleLimiter: (_req, _res, next) => next(),
  firstSessionMomentLimiter: (_req, _res, next) => next(),
  // The Discussion's "Earlier discussion" reactions (26 Nov 2026).
  groupChatWriteLimiter: (_req, _res, next) => next(),
});

const pool = {
  async query(sql, params = []) {
    const text = String(sql);
    queries.push({ sql: text, params });
    if (/WHERE slug = \$1 AND status = 'error'/.test(text)) {
      return failedApp && params[0] === failedApp.slug ? { rows: [failedApp] } : { rows: [] };
    }
    if (/SELECT \* FROM apps WHERE slug = \$1/.test(text)) {
      return sourceApp && params[0] === sourceApp.slug ? { rows: [sourceApp] } : { rows: [] };
    }
    if (/WITH new_app AS/.test(text)) {
      return { rows: [{ id: 77, name: params[0], slug: params[1], created_by: params[2], status: 'creating' }] };
    }
    return { rows: [], rowCount: 1 };
  },
};
stub(ids.pool, { getPool: () => pool });

delete require.cache[ids.appsRoute];
const { appRoutes } = require(ids.appsRoute);

function app(overrides = {}) {
  return {
    id: 22,
    name: 'Forked App',
    slug: 'forked-app',
    repo_url: null,
    status: 'error',
    retry_count: 0,
    created_by: 5,
    self_hosted: false,
    collab_visibility: 'public',
    view_visibility: 'public',
    forked_from: { appId: 11, slug: 'source-app' },
    ...overrides,
  };
}

function source(overrides = {}) {
  return {
    id: 11,
    name: 'Source App',
    slug: 'source-app',
    repo_url: 'https://github.com/acme/source-app',
    status: 'running',
    created_by: 9,
    self_hosted: false,
    collab_visibility: 'public',
    view_visibility: 'public',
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
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { res, body: await res.json() };
}

test.beforeEach(() => {
  failedApp = app();
  sourceApp = source();
  currentUser = { id: 5, username: 'fork-owner' };
  retryCalls = [];
  retryAnswer = { status: 'accepted' };
  queries = [];
});

test('retrying a fork asks its making to set it up again, counted', async () => {
  const server = await startServer();
  try {
    const { res, body } = await post(server, '/api/apps/forked-app/retry');
    assert.equal(res.status, 200);
    assert.deepEqual(body, { ok: true });
    assert.deepEqual(retryCalls, [[22, { counted: true, actor: 'fork-owner' }]]);
    assert.ok(!queries.some((q) => /UPDATE apps SET status/.test(q.sql)), 'the making writes the status, not the route');
  } finally {
    server.close();
  }
});

test('a retry its making refuses (an attempt still finishing) is a 409', async () => {
  retryAnswer = { status: 'rejected', reason: 'setting_up' };
  const server = await startServer();
  try {
    const { res, body } = await post(server, '/api/apps/forked-app/retry');
    assert.equal(res.status, 409);
    assert.match(body.error, /still finishing/);
  } finally {
    server.close();
  }
});

test('a retry while its first deploy is still on its way, or one its making could not decide, is a 409 that says so', async () => {
  const server = await startServer();
  try {
    retryAnswer = { status: 'rejected', reason: 'still_deploying' };
    let { res, body } = await post(server, '/api/apps/forked-app/retry');
    assert.equal(res.status, 409);
    assert.match(body.error, /first deploy is still on its way/);
    retryAnswer = { status: 'faulted', reason: 'transition_threw' };
    ({ res, body } = await post(server, '/api/apps/forked-app/retry'));
    assert.equal(res.status, 409);
    // Not answered within the wait: its making will.
    retryAnswer = { status: 'pending' };
    ({ res } = await post(server, '/api/apps/forked-app/retry'));
    assert.equal(res.status, 200);
  } finally {
    server.close();
  }
});

test('an interrupted failure\'s retry is free', async () => {
  failedApp = app({ retry_count: 3, last_failure: { reason: 'interrupted', interrupted: true } });
  const server = await startServer();
  try {
    const { res } = await post(server, '/api/apps/forked-app/retry');
    assert.equal(res.status, 200);
    assert.deepEqual(retryCalls, [[22, { counted: false, actor: 'fork-owner' }]]);
  } finally {
    server.close();
  }
});

test('a copied fork can retry from its independent repo after the source is deleted', async () => {
  failedApp = app({ repo_url: 'https://github.com/usernode-bot/forked-app' });
  sourceApp = null;
  const server = await startServer();
  try {
    const { res } = await post(server, '/api/apps/forked-app/retry');
    assert.equal(res.status, 200);
    assert.equal(retryCalls.length, 1, 'its setup resumes from its own repository');
  } finally {
    server.close();
  }
});

test('a missing source stops an uncopied fork retry with an actionable reason', async () => {
  sourceApp = null;
  const server = await startServer();
  try {
    const { res, body } = await post(server, '/api/apps/forked-app/retry');
    assert.equal(res.status, 409);
    assert.match(body.error, /came from no longer exists/i);
    assert.deepEqual(retryCalls, [], 'a retry that cannot start does not consume the retry budget');
  } finally {
    server.close();
  }
});

test('forking a source still being created is refused before a fork row is inserted', async () => {
  failedApp = null;
  sourceApp = source({ status: 'creating' });
  currentUser = { id: 5, username: 'fork-owner', canAdminWrite: true };
  const server = await startServer();
  try {
    const { res, body } = await post(server, '/api/apps/source-app/fork', { name: 'Too Soon' });
    assert.equal(res.status, 409);
    assert.match(body.error, /still being set up/i);
    assert.ok(!queries.some((q) => /INSERT INTO apps/.test(q.sql)));
  } finally {
    server.close();
  }
});

// A remix starts as Just you, whatever the original's audience, and its
// lineage records when it was made. Its insert starts its making, which adds
// the two commits once the repository is copied (tests/app-creator-failure.test.js).
test('a remix is inserted as Just you with reference-only lineage', async () => {
  failedApp = null;
  sourceApp = source({ collab_visibility: 'public', view_visibility: 'public' });
  currentUser = { id: 5, username: 'fork-owner', canAdminWrite: true };
  const server = await startServer();
  try {
    const before = Date.now();
    const { res, body } = await post(server, '/api/apps/source-app/fork', { name: 'My Copy' });
    assert.equal(res.status, 201, JSON.stringify(body));
    const insert = queries.find((q) => /WITH new_app AS/.test(q.sql));
    assert.ok(insert, 'the copy row is inserted');
    assert.match(insert.sql, /VALUES \(\$1, \$2, \$3, 'creating', 'private', 'private', \$4::jsonb, \$5::jsonb\)/,
      'private to build and to view: Just you');
    assert.ok(!insert.params.includes('public'), 'the original\'s audience is not passed through');
    const lineage = JSON.parse(insert.params[3]);
    assert.deepEqual(Object.keys(lineage), ['appId', 'slug', 'forkedAt']);
    assert.equal(lineage.appId, 11);
    assert.equal(lineage.slug, 'source-app');
    assert.ok(Date.parse(lineage.forkedAt) >= before - 1000, 'forkedAt is when the copy was made');
    // The version's link to its original (docs/plans/versions.md): it gets
    // the original's updates unless its maker said otherwise.
    assert.match(insert.sql, /forked_from, upstream\)/);
    assert.deepEqual(JSON.parse(insert.params[4]), {
      appId: 11, slug: 'source-app', following: true, since: lineage.forkedAt,
    });
    assert.deepEqual(retryCalls, [], 'nothing asked of the making by hand: its insert started it');
  } finally {
    server.close();
  }
});

test('making your own version takes follow: false, and refuses anything but a boolean', async () => {
  failedApp = null;
  currentUser = { id: 5, username: 'fork-owner', canAdminWrite: true };
  const server = await startServer();
  try {
    let { res, body } = await post(server, '/api/apps/source-app/fork', { name: 'Mine', follow: false });
    assert.equal(res.status, 201, JSON.stringify(body));
    const insert = queries.find((q) => /WITH new_app AS/.test(q.sql));
    assert.equal(JSON.parse(insert.params[4]).following, false);
    queries = [];
    ({ res, body } = await post(server, '/api/apps/source-app/fork', { name: 'Mine', follow: 'yes' }));
    assert.equal(res.status, 400);
    assert.match(body.error, /follow must be true or false/);
    assert.ok(!queries.some((q) => /INSERT INTO apps/.test(q.sql)));
  } finally {
    server.close();
  }
});

// Made from a template (docs/plans/versions.md, "Templates"): the body's
// `template` object is what its maker chose, held to the source's own block
// (services/app-template.js, tests/app-template.test.js).
const TEMPLATE_BLOCK = {
  enabled: true,
  options: [
    { id: 'tools', label: 'Tools', pick: 'many',
      choices: [{ id: 'polls', label: 'Polls', default: true }, { id: 'rides', label: 'Rides', default: true }] },
    { id: 'look', label: 'Look', pick: 'one',
      choices: [{ id: 'porch', label: 'Porch', default: true }, { id: 'fieldday', label: 'Field day' }] },
  ],
  asks: { getIn: true, approval: true },
  organizers: 'Organizers',
};

test('a template object on an app that is not a template, or one that cannot be read, is refused before anything is inserted', async () => {
  failedApp = null;
  currentUser = { id: 5, username: 'fork-owner', canAdminWrite: true };
  const server = await startServer();
  try {
    let { res, body } = await post(server, '/api/apps/source-app/fork', { name: 'Mine', template: { picks: {} } });
    assert.equal(res.status, 400);
    assert.equal(body.code, 'not_a_template');
    assert.doesNotMatch(body.error, /remix|fork|copy|—/i);

    sourceApp = source({ template_block: TEMPLATE_BLOCK });
    for (const [template, field] of [
      [{ getIn: 'open' }, 'getIn'], [{ approval: 'me' }, 'approval'], ['porch', 'template'], [[], 'template'],
    ]) {
      ({ res, body } = await post(server, '/api/apps/source-app/fork', { name: 'Mine', template }));
      assert.equal(res.status, 400, JSON.stringify(template));
      assert.equal(body.code, 'invalid_template_setup');
      assert.equal(body.field, field);
    }
    assert.ok(!queries.some((q) => /INSERT INTO apps/.test(q.sql)), 'nothing was made');
  } finally {
    server.close();
  }
});

test('a version made from a template is inserted with its setup and its rule, private unless it is listed', async () => {
  failedApp = null;
  sourceApp = source({ template_block: TEMPLATE_BLOCK });
  currentUser = { id: 5, username: 'fork-owner', canAdminWrite: true };
  const server = await startServer();
  try {
    let { res, body } = await post(server, '/api/apps/source-app/fork', {
      name: 'Maple Street Neighbors', follow: true,
      template: { picks: { tools: ['rides', 'nope'], look: 'fieldday', extra: 'x' }, getIn: 'ask', approval: 'organizers' },
    });
    assert.equal(res.status, 201, JSON.stringify(body));
    let insert = queries.find((q) => /WITH new_app AS/.test(q.sql));
    assert.match(insert.sql, /forked_from, upstream,\s+governance_rules, template_setup\)/);
    assert.match(insert.sql, /VALUES \(\$1, \$2, \$3, 'creating', \$6, \$7, \$4::jsonb, \$5::jsonb, \$8::jsonb, \$9::jsonb\)/);
    assert.deepEqual(insert.params.slice(5, 7), ['private', 'private'], 'a private community with nobody invited');
    assert.equal(JSON.parse(insert.params[4]).following, true, 'still a version of its original');
    assert.deepEqual(JSON.parse(insert.params[8]), {
      picks: { tools: ['rides'], look: 'fieldday' }, getIn: 'ask', approval: 'organizers', organizers: 'Organizers',
    }, 'the validated setup, which the copy reads when it writes the first commit');
    // The rule, stored as POST /api/apps stores a chosen one: it holds from
    // the first proposal, and the first deploy's reconcile changes nothing.
    assert.deepEqual(JSON.parse(insert.params[7]), {
      preset: null,
      groups: [{ name: 'Organizers', people: [], keptByApp: true, ids: [] }],
      rules: [{ group: 'creator', kind: 'atLeast', n: 1 }, { group: 'organizers', kind: 'atLeast', n: 1 }],
    });

    // Listed for anyone is a public community, as audience "open" is on a create.
    queries = [];
    ({ res, body } = await post(server, '/api/apps/source-app/fork', {
      name: 'Field Day', template: { getIn: 'listed', approval: 'group' },
    }));
    assert.equal(res.status, 201, JSON.stringify(body));
    insert = queries.find((q) => /WITH new_app AS/.test(q.sql));
    assert.deepEqual(insert.params.slice(5, 7), ['public', 'public']);
    assert.equal(JSON.parse(insert.params[7]).preset, 'group_vote');
    assert.deepEqual(JSON.parse(insert.params[8]), {
      picks: { tools: ['polls', 'rides'], look: 'porch' }, getIn: 'listed', approval: 'group', organizers: 'Organizers',
    }, 'no picks sent: the template\'s defaults');
  } finally {
    server.close();
  }
});

test('a version of a template made without a template object gets the template\'s defaults', async () => {
  // The older "Make your own version" dialog, a connector and an older
  // client send no `template`. The app tells its original (the demo) from a
  // community's version by the setup the copy writes, so none is never left out.
  failedApp = null;
  sourceApp = source({ template_block: TEMPLATE_BLOCK });
  currentUser = { id: 5, username: 'fork-owner', canAdminWrite: true };
  const server = await startServer();
  try {
    for (const body of [{ name: 'Plain' }, { name: 'Plain', template: null }]) {
      queries = [];
      const { res } = await post(server, '/api/apps/source-app/fork', body);
      assert.equal(res.status, 201);
      const insert = queries.find((q) => /WITH new_app AS/.test(q.sql));
      assert.match(insert.sql, /forked_from, upstream,\s+governance_rules, template_setup\)/);
      assert.deepEqual(insert.params.slice(5, 7), ['private', 'private']);
      assert.deepEqual(JSON.parse(insert.params[8]), {
        picks: { tools: ['polls', 'rides'], look: 'porch' }, getIn: 'link', approval: 'organizers', organizers: 'Organizers',
      });
    }
  } finally {
    server.close();
  }
});

test('a version of an app that is not a template is an ordinary version', async () => {
  failedApp = null;
  sourceApp = source();
  currentUser = { id: 5, username: 'fork-owner', canAdminWrite: true };
  const server = await startServer();
  try {
    queries = [];
    const { res } = await post(server, '/api/apps/source-app/fork', { name: 'Plain' });
    assert.equal(res.status, 201);
    const insert = queries.find((q) => /WITH new_app AS/.test(q.sql));
    assert.match(insert.sql, /VALUES \(\$1, \$2, \$3, 'creating', 'private', 'private', \$4::jsonb, \$5::jsonb\)/);
    assert.equal(insert.params.length, 5, 'no rule and no setup on the row');
    assert.doesNotMatch(insert.sql, /template_setup|governance_rules/);
  } finally {
    server.close();
  }
});

test('the refusals say "make your own version", never remix', async () => {
  const { forkSourceReadinessError } = require(ids.appsRoute);
  const said = [
    forkSourceReadinessError(null),
    forkSourceReadinessError(source({ self_hosted: true })),
    forkSourceReadinessError(source({ status: 'creating' })),
    forkSourceReadinessError(source({ status: 'error' })),
    forkSourceReadinessError(source({ status: 'stopped' })),
    forkSourceReadinessError(source({ repo_url: null })),
  ];
  for (const line of said) {
    assert.ok(line, 'each says why');
    assert.doesNotMatch(line, /remix|fork|copy|upstream|template|—/i, line);
  }
  assert.match(said[2], /Try making your own version again once it is ready/);
  assert.equal(forkSourceReadinessError(source()), null);
});
