// #439 — on-demand staging restore. Two layers:
//
//   1. Unit: the extracted stagingNeedsRebuild (src/services/staging-recovery.js)
//      returns the right verdict for a NULL url, a set url + stopped
//      container, and a set url + running container.
//
//   2. Route: POST /api/sessions/:id/ensure-staging returns `ready` for a
//      live preview, `rebuilding` for a torn-down one (invoking the rebuild
//      helper exactly once even under concurrent clicks), broadcasts a
//      `staging_failed` event when the rebuild is a no-op (branch not ahead
//      of main → 'skipped'), short-circuits to `unavailable`/demo under
//      USERNODE_ENV=staging, and 403s a non-owner on a non-vote-backed
//      session.
//
// Services are stubbed via require.cache; no real Postgres / Docker / GitHub.
//
// Run with: node --test tests/ensure-staging.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function stubModule(id, exports) {
  const original = require.cache[id];
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: original ? original.paths : [] };
  return original;
}

// ── 1. Unit: stagingNeedsRebuild against a stubbed docker ────────────────
//
// #851 added a THIRD failure shape on top of the two liveness ones: a running
// container whose env fingerprint label was stamped by an older platform
// build. That is the shape the whole change exists to catch — a pre-#848
// preview boots fine and then can't recognise the signed-in user, so a
// liveness-only check answered "ready" and opened the app's login screen.
//
// The verdict drives an automatic teardown/rebuild sweeper, so the negative
// cases matter as much as the positive ones: an unreadable docker must NOT
// read as "stale" (it would sweep the fleet on a daemon hiccup), and a caller
// that passes no config must keep the old liveness-only behaviour.

const stagingEnvModule = require('../src/services/staging-env');

const TEST_PEM = '-----BEGIN PUBLIC KEY-----\nTESTKEY\n-----END PUBLIC KEY-----';
const TEST_CONFIG = { iframeJwtPublicKey: TEST_PEM };

// The label value a preview built by THIS platform would carry.
function currentFingerprint() {
  stagingEnvModule._resetExpected();
  const fp = stagingEnvModule.expectedStagingFingerprint(TEST_CONFIG);
  stagingEnvModule._resetExpected();
  return fp;
}

function loadRecovery(inspectContainer) {
  const dockerPath = require.resolve('../src/services/docker');
  const recPath = require.resolve('../src/services/staging-recovery');
  const original = stubModule(dockerPath, { inspectContainer });
  delete require.cache[recPath];
  const subject = require('../src/services/staging-recovery');
  const restore = () => {
    if (original) require.cache[dockerPath] = original; else delete require.cache[dockerPath];
    delete require.cache[recPath];
    stagingEnvModule._resetExpected();
  };
  return { subject, restore };
}

// Sugar: a container in `status` carrying `labels`.
function inspecting(status, labels = {}) {
  return async () => ({ status, labels });
}

const LIVE_SESSION = { id: 1, staging_url: 'https://x.example', staging_container_id: 'c1' };

test('stagingNeedsRebuild: NULL staging_url → true (no docker call)', async () => {
  let called = false;
  const { subject, restore } = loadRecovery(async () => { called = true; return { status: 'running', labels: {} }; });
  try {
    assert.equal(await subject.stagingNeedsRebuild({ staging_url: null, staging_container_id: 'c1' }), true);
    assert.equal(called, false, 'short-circuits before hitting docker');
  } finally { restore(); }
});

test('stagingNeedsRebuild: url set but container stopped → true', async () => {
  const { subject, restore } = loadRecovery(inspecting('exited'));
  try {
    assert.equal(await subject.stagingNeedsRebuild(LIVE_SESSION, { config: TEST_CONFIG }), true);
  } finally { restore(); }
});

test('stagingNeedsRebuild: url set + container running + fingerprint matches → false', async () => {
  const { subject, restore } = loadRecovery(
    inspecting('running', { [stagingEnvModule.LABEL_ENV_FP]: currentFingerprint() })
  );
  try {
    assert.equal(await subject.stagingNeedsRebuild(LIVE_SESSION, { config: TEST_CONFIG }), false);
  } finally { restore(); }
});

test('stagingNeedsRebuild: running but fingerprint MISMATCHED → true (stale env)', async () => {
  const { subject, restore } = loadRecovery(
    inspecting('running', { [stagingEnvModule.LABEL_ENV_FP]: 'deadbeefdeadbeef' })
  );
  try {
    assert.equal(await subject.stagingNeedsRebuild(LIVE_SESSION, { config: TEST_CONFIG }), true);
  } finally { restore(); }
});

test('stagingNeedsRebuild: running with NO fingerprint label → true (built pre-#851)', async () => {
  const { subject, restore } = loadRecovery(inspecting('running', {}));
  try {
    assert.equal(await subject.stagingNeedsRebuild(LIVE_SESSION, { config: TEST_CONFIG }), true);
  } finally { restore(); }
});

test('stagingNeedsRebuild: container GONE (not_found) → true', async () => {
  // Shape 2, and the case the fingerprint work could most easily have broken:
  // "gone" and "cannot inspect" arrive through the same call, and collapsing
  // them would silently stop rebuilding previews lost to a host restart or a
  // manual cleanup.
  const { subject, restore } = loadRecovery(inspecting('not_found'));
  try {
    assert.equal(await subject.stagingNeedsRebuild(LIVE_SESSION, { config: TEST_CONFIG }), true);
    // ...and with no config either: this is liveness, not staleness.
    assert.equal(await subject.stagingNeedsRebuild(LIVE_SESSION), true);
  } finally { restore(); }
});

test('stagingNeedsRebuild: inspect FAILED (null) → false, leave it strictly alone', async () => {
  // A docker hiccup must never be read as staleness: the sweeper acts on this
  // verdict, so mistaking "can't see" for "out of date" would tear down every
  // preview on the host.
  const { subject, restore } = loadRecovery(async () => null);
  try {
    assert.equal(await subject.stagingNeedsRebuild(LIVE_SESSION, { config: TEST_CONFIG }), false);
  } finally { restore(); }
});

test('stagingNeedsRebuild: no config → liveness-only verdict (unchanged behaviour)', async () => {
  const stale = loadRecovery(inspecting('running', { [stagingEnvModule.LABEL_ENV_FP]: 'notthecurrentone' }));
  try {
    assert.equal(await stale.subject.stagingNeedsRebuild(LIVE_SESSION), false,
      'without config the fingerprint is not consulted');
  } finally { stale.restore(); }

  const dead = loadRecovery(inspecting('exited'));
  try {
    assert.equal(await dead.subject.stagingNeedsRebuild(LIVE_SESSION), true,
      'liveness still decides');
  } finally { dead.restore(); }
});

// ── 2. Route: POST /api/sessions/:id/ensure-staging ──────────────────────

// Mock pool answering the single ensure-staging SELECT with one session row.
function makePool(sessionRow) {
  return {
    query: async (sql) => {
      if (/FROM chat_sessions cs JOIN apps a/i.test(String(sql))) {
        return { rows: sessionRow ? [sessionRow] : [] };
      }
      return { rows: [] };
    },
  };
}

// Load routes/sessions.js with pool, staging-recovery, ws, and the collab
// guard stubbed so we exercise the ensure-staging handler in isolation. The
// pool MUST be stubbed before sessions.js is required (its `getPool` binding
// is captured at load). The in-flight dedup Set is module-level, so a fresh
// require per load resets it.
// #816: `probeHealth` stubs docker.probeHealthOnce — the ready branch's
// "did this preview answer just now?" check. `throws` models a docker
// daemon hiccup; the helper itself never throws in production, but the
// route must survive it either way.
function loadSessions({
  pool, needsRebuild, rebuild, probeHealth = async () => true,
  verifyEdge = async () => ({ ok: true, code: 200 }),
}) {
  const paths = {
    pool: require.resolve('../src/db/pool'),
    ws: require.resolve('../src/services/ws'),
    appAccess: require.resolve('../src/services/app-access'),
    stagingRecovery: require.resolve('../src/services/staging-recovery'),
    docker: require.resolve('../src/services/docker'),
    runtime: require.resolve('../src/services/application-runtime'),
    staging: require.resolve('../src/services/staging'),
    sessions: require.resolve('../src/routes/sessions'),
  };

  const broadcasts = [];
  const healthProbes = [];
  const edgeProbes = [];
  const rebuildChecks = [];
  let rebuildCalls = 0;

  const originals = [
    [paths.pool, stubModule(paths.pool, { getPool: () => pool })],
    [paths.docker, stubModule(paths.docker, {
      ...require('../src/services/docker'),
      probeHealthOnce: async (name, port, path_, opts) => {
        healthProbes.push({ name, port, path: path_, opts });
        return probeHealth();
      },
    })],
    [paths.staging, stubModule(paths.staging, {
      ...require('../src/services/staging'),
      verifyStagingEdge: async (...args) => {
        edgeProbes.push(args);
        return verifyEdge(...args);
      },
    })],
    [paths.ws, stubModule(paths.ws, {
      broadcastGlobal: (m) => broadcasts.push(m),
      pushSessionUpdate: () => {},
      pushNotificationToUser: () => 0,
    })],
    [paths.appAccess, stubModule(paths.appAccess, {
      ...require('../src/services/app-access'),
      sessionCollabGuard: () => (_req, _res, next) => next(),
    })],
    [paths.stagingRecovery, stubModule(paths.stagingRecovery, {
      stagingNeedsRebuild: async (...args) => {
        rebuildChecks.push(args);
        return typeof needsRebuild === 'function' ? needsRebuild(...args) : needsRebuild;
      },
      recheckHeadSha: (session) => session.checks_commit_sha || session.handoff_head_sha || null,
      rebuildSessionStaging: async (args) => { rebuildCalls += 1; return rebuild(args); },
    })],
  ];

  const originalRuntime = require.cache[paths.runtime];
  delete require.cache[paths.runtime];
  delete require.cache[paths.sessions];
  const subject = require('../src/routes/sessions');

  const restore = () => {
    if (originalRuntime) require.cache[paths.runtime] = originalRuntime;
    else delete require.cache[paths.runtime];
    for (const [id, original] of originals) {
      if (original) require.cache[id] = original; else delete require.cache[id];
    }
    delete require.cache[paths.sessions];
  };
  return {
    subject, broadcasts, healthProbes, edgeProbes, rebuildChecks,
    getRebuildCalls: () => rebuildCalls, restore,
  };
}

async function startServer(loaded, user = { id: 1, username: 'alice' }, config = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use(loaded.subject.sessionRoutes({ jwtSecret: 'test', ...config }));
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

const OWNED_ACTIVE = {
  id: 42, user_id: 1, status: 'active', branch_name: 'feat/x',
  app_slug: 'my-app', app_name: 'My App', repo_url: 'https://github.com/owner/repo',
  staging_url: 'https://stg.example', staging_container_id: 'c1',
  staging_commit_sha: 'submitted-head', checks_commit_sha: 'submitted-head',
};

async function waitFor(pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (pred()) return true; await new Promise((r) => setTimeout(r, 15)); }
  return pred();
}

test('ensure-staging returns {ready,url} when the preview is live', async () => {
  const loaded = loadSessions({ pool: makePool(OWNED_ACTIVE), needsRebuild: false, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      status: 'ready', url: 'https://stg.example', verified: true, checksRunning: false,
      appName: 'My App', appSlug: 'my-app', selfHosted: false,
    });
    assert.equal(loaded.getRebuildCalls(), 0, 'no rebuild when already live');
    assert.equal(loaded.edgeProbes.length, 1, 'public edge verified before ready');
    assert.equal(loaded.rebuildChecks[0][1].headSha, 'submitted-head',
      'the stored runtime is checked against the submitted revision');
  } finally { await srv.close(); loaded.restore(); }
});

test('#7889 the ready answer names the change\'s project, and marks the self-app as self-hosted', async () => {
  // Try it pressed outside the project's page signs in to the project this
  // answer names. The platform's own app is flagged so the client takes its
  // self-app path even when the page holds no project record.
  const loaded = loadSessions({
    pool: makePool({ ...OWNED_ACTIVE, app_slug: 'usernode-2d5619', app_name: 'Homeroom' }),
    needsRebuild: false, rebuild: async () => 'built',
  });
  const srv = await startServer(loaded, undefined, { selfAppSlug: 'usernode-2d5619' });
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    const body = await res.json();
    assert.equal(body.appSlug, 'usernode-2d5619');
    assert.equal(body.selfHosted, true);
    const status = await fetch(`${srv.baseUrl}/api/sessions/42/preview-status`);
    const read = await status.json();
    assert.equal(read.appSlug, 'usernode-2d5619');
    assert.equal(read.selfHosted, true);
  } finally { await srv.close(); loaded.restore(); }
});

test('the ready answer names the change for the preview\'s header, when it has a number or a title', async () => {
  // Nov 2026: the preview's header leads with the change's own name and
  // number. A dev session's preview (neither) is answered as before.
  const row = { ...OWNED_ACTIVE, status: 'promoted', pr_number: 34, pr_title: '  Remind whoever is on watering duty ' };
  const loaded = loadSessions({ pool: makePool(row), needsRebuild: false, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.change, { number: 34, title: 'Remind whoever is on watering duty', status: 'promoted' });
  } finally { await srv.close(); loaded.restore(); }
});

test('a change that declares a preview moment is answered with it, on both routes', async () => {
  // services/preview-clock.js: a time-dependent change (a Thursday-evening
  // reminder) names the moment its preview should open at, and Try it opens
  // there. The answer carries it; one without a declaration is unchanged
  // (the deepEqual cases around this one).
  const declared = {
    ...OWNED_ACTIVE, status: 'promoted',
    testing_md: '<!-- usernode:preview-at 2026-10-08T19:00 Europe/London -->\n1. Open the rota.',
  };
  const loaded = loadSessions({ pool: makePool(declared), needsRebuild: false, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const expected = {
      status: 'ready', url: 'https://stg.example', verified: true, checksRunning: false,
      appName: 'My App', appSlug: 'my-app', selfHosted: false,
      previewAt: { at: '2026-10-08T18:00:00.000Z', label: 'Thursday 8 Oct, 7 pm', zone: 'Europe/London' },
    };
    const ensured = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.deepEqual(await ensured.json(), expected);
    const status = await fetch(`${srv.baseUrl}/api/sessions/42/preview-status`);
    assert.deepEqual(await status.json(), expected, 'a read-only reviewer sees it at the same moment');
  } finally { await srv.close(); loaded.restore(); }
});

test('#4917 the ready answer carries the page the change is about, on both routes', async () => {
  // services/preview-start.js: the first declared shots story start path
  // that is not `/` (else the testing deep link) is the page a preview
  // opens on. It reaches Try it through the same ensure/status answer the
  // preview moment does; a change that names no page keeps the answer
  // without the key (the deepEqual cases around this one).
  const declared = {
    ...OWNED_ACTIVE, status: 'promoted',
    shots_detail: {
      version: 1,
      intent: {
        impact: 'ui', stories: [{ id: 's1', claim: 'It works', persona: 'member',
          intent: { startPath: '/settings' } }],
      },
    },
  };
  const loaded = loadSessions({ pool: makePool(declared), needsRebuild: false, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const expected = {
      status: 'ready', url: 'https://stg.example', verified: true, checksRunning: false,
      appName: 'My App', appSlug: 'my-app', selfHosted: false, startPath: '/settings',
    };
    const ensured = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.deepEqual(await ensured.json(), expected);
    const status = await fetch(`${srv.baseUrl}/api/sessions/42/preview-status`);
    assert.deepEqual(await status.json(), expected, 'a read-only reviewer opens on the same page');
  } finally { await srv.close(); loaded.restore(); }
});

test('#4917 the testing deep link starts the preview when nothing is declared', async () => {
  // A change with no shots declaration but a recorded testing path: the
  // preview opens there instead of the first screen.
  const tested = {
    ...OWNED_ACTIVE, status: 'promoted', shots_detail: null, testing_path: '/rota?week=2',
  };
  const loaded = loadSessions({ pool: makePool(tested), needsRebuild: false, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const ensured = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.deepEqual(await ensured.json(), {
      status: 'ready', url: 'https://stg.example', verified: true, checksRunning: false,
      appName: 'My App', appSlug: 'my-app', selfHosted: false, startPath: '/rota?week=2',
    });
  } finally { await srv.close(); loaded.restore(); }
});

test('#2328 preview-status gives read-only reviewers the same verified readiness answer', async () => {
  const promoted = { ...OWNED_ACTIVE, status: 'promoted' };
  const loaded = loadSessions({
    pool: makePool(promoted), needsRebuild: false, rebuild: async () => 'must not rebuild',
  });
  const srv = await startServer(loaded, { id: 2, username: 'bob' });
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/preview-status`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      status: 'ready', url: 'https://stg.example', verified: true, checksRunning: false,
      appName: 'My App', appSlug: 'my-app', selfHosted: false,
    });
    assert.equal(loaded.getRebuildCalls(), 0, 'the GET route never changes preview state');
    assert.equal(loaded.healthProbes.length, 1);
    assert.equal(loaded.edgeProbes.length, 1);
  } finally { await srv.close(); loaded.restore(); }
});

test('#2328 preview-status reports a reclaimed preview as missing without rebuilding it', async () => {
  const promoted = {
    ...OWNED_ACTIVE, status: 'promoted', staging_url: null, staging_container_id: null,
  };
  const loaded = loadSessions({
    pool: makePool(promoted), needsRebuild: true, rebuild: async () => 'must not rebuild',
  });
  const srv = await startServer(loaded, { id: 2, username: 'bob' });
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/preview-status`);
    assert.deepEqual(await res.json(), { status: 'unavailable', reason: 'missing' });
    assert.equal(loaded.getRebuildCalls(), 0);
    assert.equal(loaded.healthProbes.length, 0);
    assert.equal(loaded.edgeProbes.length, 0);
  } finally { await srv.close(); loaded.restore(); }
});

test('#2328 a public-edge 5xx is unavailable even when the runtime healthcheck passes', async () => {
  const loaded = loadSessions({
    pool: makePool(OWNED_ACTIVE), needsRebuild: false, rebuild: async () => 'must not rebuild',
    verifyEdge: async () => ({ ok: false, code: 502, error: new Error('bad gateway') }),
  });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.deepEqual(await res.json(), { status: 'unavailable', reason: 'edge' });
    assert.equal(loaded.healthProbes.length, 1);
    assert.equal(loaded.edgeProbes.length, 1);
    assert.equal(loaded.getRebuildCalls(), 0,
      'an edge outage is not evidence that rebuilding the app is safe or useful');
  } finally { await srv.close(); loaded.restore(); }
});

for (const healthy of [true, false]) {
  test(`Kubernetes preview readiness reports ${healthy ? 'ready' : 'unavailable'} without Docker calls`, async (t) => {
    const loaded = loadSessions({
      pool: makePool({ ...OWNED_ACTIVE, staging_container_id: null,
        staging_runtime_kind: 'kubernetes', staging_runtime_name: 'sv-preview-my-app-s42' }),
      needsRebuild: false, rebuild: async () => 'built',
    });
    t.mock.method(require('../src/services/docker'), 'ensureNetworkAlias', () => assert.fail('Docker alias called'));
    const srv = await startServer(loaded);
    const realFetch = global.fetch;
    const probes = [];
    t.mock.method(global, 'fetch', async (url, options) => {
      if (String(url).includes('.svc:3000/health')) {
        probes.push({ url, options });
        return new Response('', { status: healthy ? 200 : 503 });
      }
      return realFetch(url, options);
    });
    try {
      const body = await (await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' })).json();
      assert.equal(body.status, healthy ? 'ready' : 'unavailable');
      if (healthy) assert.equal(body.verified, true);
      else assert.equal(body.reason, 'unhealthy');
      assert.equal(loaded.healthProbes.length, 0);
      assert.equal(loaded.getRebuildCalls(), 0);
      assert.equal(probes.length, 1);
      assert.equal(probes[0].url, 'http://sv-preview-my-app-s42.social-apps.svc:3000/health');
      assert.ok(probes[0].options.signal instanceof AbortSignal);
    } finally { await srv.close(); loaded.restore(); }
  });
}

// ── #816: the ready branch carries server-verified readiness ─────────────
//
// Liveness ("the container is running") is not the same claim as "the app
// inside it is answering". The client can only skip its own readiness poll
// on the stronger claim, so the route makes it explicitly.

test('#816 ready probes the preview container by name and reports {verified}', async () => {
  const loaded = loadSessions({ pool: makePool(OWNED_ACTIVE), needsRebuild: false, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const body = await (await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' })).json();
    assert.equal(body.verified, true);
    assert.equal(loaded.healthProbes.length, 1, 'exactly one probe — no retry loop on the request path');
    const probe = loaded.healthProbes[0];
    assert.equal(probe.name, 'usernode-staging-my-app--42', 'the deterministic preview container name');
    assert.equal(probe.port, 3000);
    assert.equal(probe.path, '/health');
    assert.ok(probe.opts.timeoutMs <= 3000, 'bounded so the POST stays fast');
  } finally { await srv.close(); loaded.restore(); }
});

test('#2328 a failed probe answers {unavailable,unhealthy}, never ready or rebuilding', async () => {
  const loaded = loadSessions({
    pool: makePool(OWNED_ACTIVE), needsRebuild: false, rebuild: async () => 'built',
    probeHealth: async () => false,
  });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { status: 'unavailable', reason: 'unhealthy' });
    assert.equal(loaded.getRebuildCalls(), 0, 'an unverified preview is NOT rebuilt');
  } finally { await srv.close(); loaded.restore(); }
});

test('#2328 a throwing probe degrades to unavailable rather than 500ing', async () => {
  const loaded = loadSessions({
    pool: makePool(OWNED_ACTIVE), needsRebuild: false, rebuild: async () => 'built',
    probeHealth: async () => { throw new Error('docker daemon unreachable'); },
  });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.equal(res.status, 200, 'a docker hiccup must not break the status request');
    const body = await res.json();
    assert.deepEqual(body, { status: 'unavailable', reason: 'unhealthy' });
  } finally { await srv.close(); loaded.restore(); }
});

test('#816 checksRunning mirrors a pending checks verdict', async () => {
  const pending = { ...OWNED_ACTIVE, check_state: 'pending' };
  const loaded = loadSessions({ pool: makePool(pending), needsRebuild: false, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const body = await (await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' })).json();
    assert.equal(body.checksRunning, true,
      'the post-build capture is still hitting this container — the one honest reason a live preview loads slowly');
  } finally { await srv.close(); loaded.restore(); }

  const passing = { ...OWNED_ACTIVE, check_state: 'passing' };
  const done = loadSessions({ pool: makePool(passing), needsRebuild: false, rebuild: async () => 'built' });
  const srv2 = await startServer(done);
  try {
    const body = await (await fetch(`${srv2.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' })).json();
    assert.equal(body.checksRunning, false);
  } finally { await srv2.close(); done.restore(); }
});

test('#816 the rebuilding branch never probes (there is nothing live to probe)', async () => {
  const loaded = loadSessions({
    pool: makePool({ ...OWNED_ACTIVE, staging_url: null, staging_container_id: null }),
    needsRebuild: true,
    rebuild: async () => 'built',
  });
  const srv = await startServer(loaded);
  try {
    const body = await (await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' })).json();
    assert.equal(body.status, 'rebuilding');
    assert.equal(loaded.healthProbes.length, 0);
  } finally { await srv.close(); loaded.restore(); }
});

test('ensure-staging kicks off ONE rebuild under concurrent clicks → {rebuilding}', async () => {
  let resolveRebuild;
  const loaded = loadSessions({
    pool: makePool(OWNED_ACTIVE),
    needsRebuild: true,
    rebuild: () => new Promise((r) => { resolveRebuild = () => r('built'); }),
  });
  const srv = await startServer(loaded);
  try {
    const [a, b] = await Promise.all([
      fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' }).then((r) => r.json()),
      fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' }).then((r) => r.json()),
    ]);
    assert.equal(a.status, 'rebuilding');
    assert.equal(b.status, 'rebuilding');
    // Both requests saw "needs rebuild" but the in-flight guard must collapse
    // them to a single rebuild invocation.
    await waitFor(() => loaded.getRebuildCalls() >= 1);
    assert.equal(loaded.getRebuildCalls(), 1, 'exactly one rebuild despite two clicks');
    resolveRebuild();
  } finally { await srv.close(); loaded.restore(); }
});

test('ensure-staging broadcasts staging_failed when the rebuild is a no-op (ahead_by===0 → skipped)', async () => {
  const loaded = loadSessions({ pool: makePool(OWNED_ACTIVE), needsRebuild: true, rebuild: async () => 'skipped' });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.equal((await res.json()).status, 'rebuilding');
    await waitFor(() => loaded.broadcasts.some((m) => m.event === 'staging_failed'));
    const ev = loaded.broadcasts.find((m) => m.event === 'staging_failed');
    assert.ok(ev, 'staging_failed broadcast emitted for a no-op rebuild');
    assert.equal(ev.errorName, 'NothingToPreview');
    assert.equal(ev.sessionId, 42);
  } finally { await srv.close(); loaded.restore(); }
});

test('ensure-staging short-circuits to {unavailable,demo} under USERNODE_ENV=staging', async () => {
  const prev = process.env.USERNODE_ENV;
  process.env.USERNODE_ENV = 'staging';
  const loaded = loadSessions({ pool: makePool(OWNED_ACTIVE), needsRebuild: true, rebuild: async () => 'built' });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    const body = await res.json();
    assert.deepEqual(body, { status: 'unavailable', reason: 'demo' });
    assert.equal(loaded.getRebuildCalls(), 0, 'no docker rebuild attempted in staging');
  } finally {
    await srv.close(); loaded.restore();
    if (prev === undefined) delete process.env.USERNODE_ENV; else process.env.USERNODE_ENV = prev;
  }
});

test('ensure-staging 403s a non-owner on a non-vote-backed (active) session', async () => {
  const loaded = loadSessions({ pool: makePool(OWNED_ACTIVE), needsRebuild: true, rebuild: async () => 'built' });
  // Request user id 2, session owned by user 1, status active (not promoted).
  const srv = await startServer(loaded, { id: 2, username: 'bob' });
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.equal(res.status, 403);
    assert.equal(loaded.getRebuildCalls(), 0);
  } finally { await srv.close(); loaded.restore(); }
});

test('ensure-staging allows a non-owner on a promoted (vote-backed) session', async () => {
  const promoted = { ...OWNED_ACTIVE, status: 'promoted', staging_url: null, staging_container_id: null };
  const loaded = loadSessions({ pool: makePool(promoted), needsRebuild: true, rebuild: async () => 'built' });
  const srv = await startServer(loaded, { id: 2, username: 'bob' });
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'rebuilding');
  } finally { await srv.close(); loaded.restore(); }
});

// ── #6157: a sleeping preview is woken, not rebuilt ──────────────────────
//
// A preview nobody used sleeps (services/preview-sleep.js): its Deployment at
// no replicas, everything else kept. Its row says so (staging_asleep_at).
// Opening it scales it back up behind the same "spinning back up" loader,
// with no rebuild and no checks run again. One built with another platform
// environment is rebuilt instead, as the stale sweep would have done.

function loadRecoveryKubernetes(inspect) {
  const runtimePath = require.resolve('../src/services/application-runtime');
  const recPath = require.resolve('../src/services/staging-recovery');
  const original = stubModule(runtimePath, { ...require('../src/services/application-runtime'), inspect });
  delete require.cache[recPath];
  const subject = require('../src/services/staging-recovery');
  const restore = () => {
    if (original) require.cache[runtimePath] = original; else delete require.cache[runtimePath];
    delete require.cache[recPath];
    stagingEnvModule._resetExpected();
  };
  return { subject, restore };
}

const ASLEEP_KUBE = {
  id: 42, staging_url: 'https://stg.example', staging_runtime_kind: 'kubernetes',
  staging_runtime_name: 'sv-preview-1-s42', staging_asleep_at: '2026-11-02T10:00:00Z',
};

test('#6157 stagingNeedsRebuild: an asleep preview at no replicas is not gone; out of date it is rebuilt', async () => {
  const current = { [stagingEnvModule.LABEL_ENV_FP]: currentFingerprint() };
  const fresh = loadRecoveryKubernetes(async () => ({ status: 'stopped', labels: current }));
  try {
    assert.equal(await fresh.subject.stagingNeedsRebuild(ASLEEP_KUBE, { config: TEST_CONFIG }), false, 'asleep: woken, not rebuilt');
    assert.equal(await fresh.subject.stagingNeedsRebuild({ ...ASLEEP_KUBE, staging_asleep_at: null }, { config: TEST_CONFIG }), true,
      'a stopped preview nobody put to sleep is still a dead one');
  } finally { fresh.restore(); }
  const waking = loadRecoveryKubernetes(async () => ({ status: 'restarting', labels: current }));
  try {
    assert.equal(await waking.subject.stagingNeedsRebuild(ASLEEP_KUBE, { config: TEST_CONFIG }), false, 'a second click during the wake rebuilds nothing');
  } finally { waking.restore(); }
  const stale = loadRecoveryKubernetes(async () => ({ status: 'stopped', labels: { [stagingEnvModule.LABEL_ENV_FP]: 'anotherbuild' } }));
  try {
    assert.equal(await stale.subject.stagingNeedsRebuild(ASLEEP_KUBE, { config: TEST_CONFIG }), true,
      'built with another platform environment: rebuilt on wake, as the stale sweep would have');
    assert.equal(await stale.subject.stagingNeedsRebuild(ASLEEP_KUBE, { config: TEST_CONFIG, envCheck: false }), false,
      'the preview-runtimes clock never reports a sleeping preview lost');
  } finally { stale.restore(); }
  const gone = loadRecoveryKubernetes(async () => ({ status: 'not_found', labels: {} }));
  try {
    assert.equal(await gone.subject.stagingNeedsRebuild(ASLEEP_KUBE, { config: TEST_CONFIG }), true, 'asleep but gone is gone');
  } finally { gone.restore(); }
});

// The route with preview-sleep's wake stubbed: `wake` answers as given.
function stubPreviewSleep(wakeAnswer) {
  const id = require.resolve('../src/services/preview-sleep');
  const real = require('../src/services/preview-sleep');
  const woken = [];
  const original = stubModule(id, {
    ...real,
    touchActivity: async () => true,
    wake: async (config, pool, sessionId, opts) => { woken.push({ sessionId, reason: opts?.reason }); return wakeAnswer; },
  });
  return { woken, restore: () => { if (original) require.cache[id] = original; else delete require.cache[id]; } };
}

const ASLEEP_ROW = { ...OWNED_ACTIVE, status: 'promoted', staging_container_id: null,
  staging_runtime_kind: 'kubernetes', staging_runtime_name: 'sv-preview-1-s42', staging_asleep_at: '2026-11-02T10:00:00Z' };

test('#6157 ensure-staging on a sleeping preview scales it up and answers ready, with no rebuild', async () => {
  const sleep = stubPreviewSleep({ status: 'woke', url: 'https://stg.example' });
  const loaded = loadSessions({ pool: makePool(ASLEEP_ROW), needsRebuild: false, rebuild: async () => 'must not rebuild' });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.deepEqual(await res.json(), { status: 'rebuilding', waking: true }, 'the "spinning back up" loader, saying it wakes');
    assert.ok(await waitFor(() => loaded.broadcasts.length > 0));
    assert.deepEqual(sleep.woken, [{ sessionId: 42, reason: 'preview-click' }]);
    assert.deepEqual(loaded.broadcasts, [{ type: 'session_event', sessionId: 42, event: 'staging_awake', url: 'https://stg.example' }],
      'the loader opens it once it serves (it asks ensure-staging again, which verifies it)');
    assert.equal(loaded.getRebuildCalls(), 0, 'no rebuild, no checks run again');
    assert.equal(loaded.healthProbes.length, 0, 'nothing to probe while it has no pod');
    assert.equal(loaded.edgeProbes.length, 0);
  } finally { await srv.close(); loaded.restore(); sleep.restore(); }
});

test('#6157 ensure-staging on a stale sleeping preview rebuilds it instead of waking it', async () => {
  const sleep = stubPreviewSleep({ status: 'woke', url: 'https://stg.example' });
  // stagingNeedsRebuild judges a sleeping preview by its labels (above): out
  // of date, it is missing as far as the route is concerned.
  const loaded = loadSessions({ pool: makePool(ASLEEP_ROW), needsRebuild: true, rebuild: async () => 'handed_off' });
  const srv = await startServer(loaded);
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.deepEqual(await res.json(), { status: 'rebuilding' });
    assert.ok(await waitFor(() => loaded.getRebuildCalls() === 1));
    assert.deepEqual(sleep.woken, [], 'not woken');
  } finally { await srv.close(); loaded.restore(); sleep.restore(); }
});

test('#6157 a sleeping preview that does not wake is rebuilt when a collaborator opened it', async () => {
  const sleep = stubPreviewSleep({ status: 'timeout', detail: 'The preview was asleep and did not wake in time' });
  const loaded = loadSessions({ pool: makePool(ASLEEP_ROW), needsRebuild: false, rebuild: async () => 'handed_off' });
  const srv = await startServer(loaded, { id: 2, username: 'bob' });
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/ensure-staging`, { method: 'POST' });
    assert.deepEqual(await res.json(), { status: 'rebuilding', waking: true });
    assert.ok(await waitFor(() => loaded.getRebuildCalls() === 1), 'handed to the preview machine, which rebuilds it');
    assert.deepEqual(sleep.woken, [{ sessionId: 42, reason: 'preview-click' }]);
    assert.ok(!loaded.broadcasts.some((b) => b.event === 'staging_awake'));
  } finally { await srv.close(); loaded.restore(); sleep.restore(); }
});

test('#6157 a reader\'s preview-status wakes a sleeping preview too, and never rebuilds one that does not wake', async () => {
  let sleep = stubPreviewSleep({ status: 'woke', url: 'https://stg.example' });
  let loaded = loadSessions({ pool: makePool(ASLEEP_ROW), needsRebuild: false, rebuild: async () => 'must not rebuild' });
  let srv = await startServer(loaded, { id: 2, username: 'bob' });
  try {
    const res = await fetch(`${srv.baseUrl}/api/sessions/42/preview-status`);
    assert.deepEqual(await res.json(), { status: 'rebuilding', waking: true });
    assert.ok(await waitFor(() => loaded.broadcasts.some((b) => b.event === 'staging_awake')));
  } finally { await srv.close(); loaded.restore(); sleep.restore(); }

  sleep = stubPreviewSleep({ status: 'timeout', detail: 'The preview was asleep and did not wake in time' });
  loaded = loadSessions({ pool: makePool(ASLEEP_ROW), needsRebuild: false, rebuild: async () => 'must not rebuild' });
  srv = await startServer(loaded, { id: 2, username: 'bob' });
  try {
    await (await fetch(`${srv.baseUrl}/api/sessions/42/preview-status`)).json();
    assert.ok(await waitFor(() => loaded.broadcasts.some((b) => b.event === 'staging_failed')));
    assert.equal(loaded.broadcasts.find((b) => b.event === 'staging_failed').errorName, 'PreviewAsleep');
    assert.equal(loaded.getRebuildCalls(), 0, 'the read-only route never rebuilds');
  } finally { await srv.close(); loaded.restore(); sleep.restore(); }
});

test('#6157 the loader opens a woken preview the way it opens a rebuilt one, and says it is waking', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(app, /\} else if \(data\.event === 'staging_awake'\) \{[^}]*AppView\.onStagingRebuildResult\(data\.sessionId, \{ url: data\.url \}\);/);
  const view = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');
  assert.match(view, /PlatformI18n\.t\(data\.waking \? 'changes:frame\.loader\.wakingSub' : 'changes:frame\.loader\.rebuildingSub'\)/);
  const catalog = require('../frontend/locales/en/changes.json');
  assert.match(catalog['frame.loader.wakingSub'].text, /asleep/);
});
