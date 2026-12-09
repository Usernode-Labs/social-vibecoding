'use strict';

// A shots run's copies across a release (9 Dec 2026).
//
// Run 4d420f53… built its copies on a conductor whose release had just been
// replaced. That process deployed both copies at 13:05:46, stamped with its
// own platform-preview data-policy digest; the new build's
// clock.preview-data-policy run retired both at 13:06:01 (examined 9,
// retired 2), and the copies step failed on a 404 reading its own
// Deployment, a failure nothing took again. The same happened twice on 7 Dec.
// Pinned here:
//   - only the process that holds the copies step and serves the newest
//     release makes or removes them: a replaced or draining process hands
//     the step to the one that replaced it, before it deploys anything;
//   - a process that lost the step's lease stops before it deploys, and
//     never tears down the copies (they are named by the run, so they may
//     be the new owner's by then);
//   - a 404 on the run's own runtime while its copies start is a release
//     fault, which the shots machine takes again once, and is handed back by
//     the step, never the proposal's failure.
//
// Run with: node --test tests/shots-copies-release-handover.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const orchestrator = require('../src/services/shots-orchestrator');
const environment = require('../src/services/shots-environment');
const runtime = require('../src/services/application-runtime');
const dbManager = require('../src/services/db-manager');
const contract = require('../src/services/visible-changes');
const fixtures = require('./fixtures/shots');
const { shots, WORK } = require('../src/workflow/shots/machine.ts');

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const RUN = '4d420f53f39ea061239b32da41a5ecd5';
const intent = contract.parseIntent(fixtures.intent());

// The Kubernetes client's error for the Deployment the retirement took, as
// production recorded it (shot_runs.failure_reason, 9 Dec 2026).
function notFound(name) {
  const body = JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure',
    message: `deployments.apps "${name}" not found`, reason: 'NotFound', details: { name, group: 'apps', kind: 'deployments' }, code: 404 });
  return Object.assign(new Error(`HTTP-Code: 404\nMessage: Unknown API Status Code!\nBody: ${JSON.stringify(body)}\nHeaders: {}`), { code: 404, body });
}

// ── The copies step (shots-orchestrator.buildCopies) ────────────────────

const pool = {
  async query() {
    return { rows: [{ id: 16393, app_id: 7, app_slug: 'acme-app', app_name: 'Acme', repo_url: 'https://github.com/acme/acme-app.git',
      manifest_snapshot: null, handoff_base_sha: BASE, reviewed_head_sha: HEAD }] };
  },
};
const github = {
  compareRefs: async () => ({ files: [{ filename: 'public/js/app.js' }], filesComplete: true, mergeBaseSha: BASE }),
  getRepoHead: async () => ({ defaultBranch: 'main' }),
};

// One process's view of the outside world. `world` is shared between the
// two processes of a handover: the copies that exist, by the run's names.
function processOf(world, { superseded = async () => false, onPrepared = null, reset = null } = {}) {
  const calls = { prepared: 0, reset: 0, removed: 0, resetOptions: null };
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usernode-shots-handover-'));
  return {
    calls,
    deps: {
      github,
      superseded,
      removeCopies: async () => { calls.removed += 1; world.copies = null; return []; },
      environment: {
        preparePair: async (_config, o) => {
          calls.prepared += 1;
          const images = o.images || { base: { imageRef: 'img:base', imageDigest: 'sha256:base' }, head: { imageRef: 'img:head', imageDigest: 'sha256:head' } };
          if (o.onImages) await o.onImages(images);
          if (onPrepared) await onPrepared();
          return { runId: o.run.id, rootDir, fixtureFingerprint: 'fixture-1', preparedSource: {},
            sides: { base: { ...images.base, checkout: rootDir }, head: { ...images.head, checkout: rootDir } } };
        },
        resetPair: async (_config, _pair, options) => {
          calls.reset += 1;
          calls.resetOptions = options;
          if (reset) return reset(options);
          world.copies = { by: world.name };
          // Stop right after deploying: the brief that follows is not what
          // this file is about.
          throw Object.assign(new Error('deployed'), { code: 'test_deployed' });
        },
      },
    },
  };
}

const copies = (deps, extra = {}) => orchestrator.buildCopies({ selfAppSlug: 'usernode-2d5619' }, pool, {
  runId: RUN, sessionId: 16393, intent, baseSha: BASE, headSha: HEAD, budgetMs: 60_000, ...extra,
}, deps);

test('the incident: a replaced build stops before deploying, and the build that replaced it makes the copies from the kept images', async () => {
  const world = { copies: null, name: 'old' };
  let newerServing = false;
  let kept = null;
  // The old conductor builds the images (minutes); the release rolls out
  // while it does.
  const old = processOf(world, {
    superseded: async () => newerServing,
    onPrepared: async () => { newerServing = true; },
  });
  await assert.rejects(copies(old.deps, { onImages: (images) => { kept = images; } }), (err) => {
    assert.equal(err.code, 'shots_copies_handed_over');
    assert.equal(err.shotsPlatformFault, 'release', 'the platform\'s fault, never the proposal\'s');
    assert.equal(err.shotsHandOver, true, 'handed to the process that replaced this one');
    return true;
  });
  assert.equal(old.calls.prepared, 1);
  assert.equal(old.calls.reset, 0, 'a replaced build deploys no copies for the newer one to retire');
  assert.equal(world.copies, null);
  assert.ok(kept, 'the images were kept in the step\'s checkpoint');
  // The new conductor claims the step: not fresh, from the checkpoint.
  world.name = 'new';
  const fresh = processOf(world);
  await assert.rejects(copies(fresh.deps, { fresh: false, images: kept }), { code: 'test_deployed' });
  assert.equal(fresh.calls.removed, 1, 'what an earlier attempt left goes first');
  assert.equal(fresh.calls.reset, 1);
  assert.deepEqual(world.copies, { by: 'new' }, 'the copies are the newest build\'s');
});

test('a draining or replaced process starts nothing: no image build, no removal', async () => {
  const p = processOf({ copies: { by: 'someone' } }, { superseded: async () => true });
  await assert.rejects(copies(p.deps, { fresh: false }), { code: 'shots_copies_handed_over' });
  assert.equal(p.calls.prepared, 0);
  assert.equal(p.calls.removed, 0, 'never removes copies another process may own');
});

test('a lost lease stops the step before it deploys, and nothing it does removes the new owner\'s copies', async () => {
  const world = { copies: null, name: 'old' };
  const lease = new AbortController();
  const old = processOf(world, {
    // The new owner claims the step while the old one builds its images,
    // and makes the copies.
    onPrepared: async () => {
      lease.abort(Object.assign(new Error('work lease lost'), { name: 'LeaseLost' }));
      world.copies = { by: 'new' };
    },
  });
  await assert.rejects(copies(old.deps, { signal: lease.signal }), /work lease lost/);
  assert.equal(old.calls.reset, 0, 'the old owner never deploys over the new owner\'s copies');
  assert.equal(old.calls.removed, 0);
  assert.deepEqual(world.copies, { by: 'new' });
});

test('the reset is handed the same guard and ownership the step holds', async () => {
  const lease = new AbortController();
  let superseded = false;
  const p = processOf({ copies: null, name: 'p' }, {
    superseded: async () => superseded,
    reset: async (options) => {
      assert.equal(typeof options.guard, 'function');
      assert.equal(options.owns(), true);
      superseded = true;
      await assert.rejects(options.guard(), { code: 'shots_copies_handed_over' });
      lease.abort(new Error('work lease lost'));
      assert.equal(options.owns(), false);
      throw new Error('stop');
    },
  });
  await assert.rejects(copies(p.deps, { signal: lease.signal }), /stop/);
});

test('copies a release rolled out under are never handed to the agent', async () => {
  let superseded = false;
  const p = processOf({ copies: null }, {
    superseded: async () => superseded,
    reset: async () => {
      superseded = true; // the release rolls out while they deploy and seed
      return { origins: {}, baseSha: BASE, headSha: HEAD, fixtureFingerprint: 'fixture-1',
        baseImageDigest: 'sha256:base', headImageDigest: 'sha256:head' };
    },
  });
  await assert.rejects(copies(p.deps), { code: 'shots_copies_handed_over' });
});

test('a lease lost while the release is asked stops the step all the same', async () => {
  const lease = new AbortController();
  const p = processOf({ copies: null }, {
    superseded: async () => { lease.abort(new Error('work lease lost')); return false; },
  });
  await assert.rejects(copies(p.deps, { signal: lease.signal }), /work lease lost/);
  assert.equal(p.calls.prepared, 0);
});

test('a 404 on the run\'s own runtime while its copies start is a release fault, taken again', async () => {
  const name = environment.runtimeName(RUN, 'base', 'kubernetes');
  assert.equal(name, 'sv-shots-4d420f53f39ea061-b');
  const gone = processOf({ copies: null }, { reset: async () => { throw notFound(name); } });
  await assert.rejects(copies(gone.deps), (err) => {
    assert.equal(err.code, 'shots_copies_gone');
    assert.equal(err.shotsPlatformFault, 'release');
    assert.deepEqual(orchestrator.platformFault(err), { kind: 'release' });
    assert.doesNotMatch(orchestrator.visibleError(err), /HTTP-Code|Unknown API/, 'said in plain words');
    return true;
  });
  // Someone else's runtime, or another 404, is not this.
  const other = processOf({ copies: null }, { reset: async () => { throw notFound('sv-shots-4d420f53f39ea061-bx'); } });
  await assert.rejects(copies(other.deps), (err) => err.code === 404);
  assert.equal(orchestrator.ownRuntimeGone(notFound('sv-shots-ffffffffffffffff-b'), RUN), false);
  assert.equal(orchestrator.ownRuntimeGone(notFound(environment.runtimeName(RUN, 'head', 'kubernetes')), RUN), true);
  assert.equal(orchestrator.ownRuntimeGone(Object.assign(new Error('sv-shots-4d420f53f39ea061-b'), { code: 500 }), RUN), false);
  // A step that lost its lease reports nothing of the kind: its stop stands.
  const lease = new AbortController();
  const lost = processOf({ copies: null }, { reset: async () => { lease.abort(new Error('work lease lost')); throw notFound(name); } });
  await assert.rejects(copies(lost.deps, { signal: lease.signal }), (err) => err.code === 404);
});

test('who serves the newest release: a draining process never; another build serving replaces Homeroom\'s own copies only', async () => {
  const draining = { isShuttingDown: () => true };
  const serving = { isShuttingDown: () => false };
  const newer = { newerBuildServing: async () => true };
  const same = { newerBuildServing: async () => false };
  assert.equal(await orchestrator.releaseSuperseded({}, { selfApp: false }, { lifecycle: draining, policy: same }), true);
  assert.equal(await orchestrator.releaseSuperseded({}, { selfApp: true }, { lifecycle: serving, policy: newer }), true);
  assert.equal(await orchestrator.releaseSuperseded({}, { selfApp: true }, { lifecycle: serving, policy: same }), false);
  // A child app's copies carry no data-policy digest: nothing retires them.
  assert.equal(await orchestrator.releaseSuperseded({}, { selfApp: false }, { lifecycle: serving, policy: newer }), false);
});

// ── The reset (shots-environment.resetPair) ─────────────────────────────

function resetWorld(t) {
  const calls = { removed: [], dropped: [], deployed: [] };
  t.mock.method(runtime, 'remove', async (_config, ref) => { calls.removed.push(ref.runtimeName); });
  t.mock.method(runtime, 'deploy', async (_config, spec) => { calls.deployed.push(spec.runtimeName); return { runtimeName: spec.runtimeName }; });
  t.mock.method(dbManager, 'cloneFromPreparedSource', async () => ({ password: 'disposable' }));
  t.mock.method(dbManager, 'connectionUrl', (dbName) => `postgres://fixture@db/${dbName}`);
  t.mock.method(dbManager, 'dropDatabase', async (dbName) => { calls.dropped.push(dbName); });
  const slug = 'acme-app';
  const pair = {
    app: { slug, id: 7 }, runId: RUN, sessionId: 16393, preparedSource: { fingerprint: 'source' },
    sides: Object.fromEntries(['base', 'head'].map((side) => [side, {
      dbName: dbManager.shotsDbName(slug, RUN, side), runtimeName: environment.runtimeName(RUN, side, 'kubernetes'),
      sha: side === 'base' ? BASE : HEAD, imageRef: `image-${side}`, imageDigest: `digest-${side}`, env: {},
    }])),
  };
  return { calls, pair };
}

test('a reset whose caller lost the lease during the clones deploys nothing and tears nothing down', async (t) => {
  const { calls, pair } = resetWorld(t);
  let owned = true;
  const guard = async () => { owned = false; throw new Error('work lease lost'); };
  await assert.rejects(environment.resetPair({ selfAppSlug: 'usernode-2d5619' }, pair, { guard, owns: () => owned }), /work lease lost/);
  assert.deepEqual(calls.deployed, [], 'no copies made by a process that no longer owns them');
  assert.equal(calls.removed.length, 2, 'only the start of the reset, while it still owned them');
  assert.deepEqual(calls.dropped, [], 'the new owner\'s databases, named by the run, are left alone');
});

test('a lease lost during the first clone stops the reset before the second, which would drop the successor\'s database', async (t) => {
  const { calls, pair } = resetWorld(t);
  let owned = true;
  const cloned = [];
  dbManager.cloneFromPreparedSource.mock.mockImplementation(async (_source, dbName) => {
    cloned.push(dbName);
    owned = false; // the lease lapses during the base clone
    return { password: 'disposable' };
  });
  const guard = async () => { if (!owned) throw new Error('work lease lost'); };
  await assert.rejects(environment.resetPair({ selfAppSlug: 'usernode-2d5619' }, pair, { guard, owns: () => owned }), /work lease lost/);
  assert.deepEqual(cloned, [pair.sides.base.dbName], 'the head clone never starts');
  assert.deepEqual(calls.deployed, []);
  assert.deepEqual(calls.dropped, []);
});

test('a reset that fails while its caller still owns the copies removes what it made, as before', async (t) => {
  const { calls, pair } = resetWorld(t);
  const guard = async () => { throw Object.assign(new Error('handed over'), { shotsHandOver: true }); };
  await assert.rejects(environment.resetPair({ selfAppSlug: 'usernode-2d5619' }, pair, { guard, owns: () => true }), /handed over/);
  assert.deepEqual(calls.deployed, []);
  assert.equal(calls.removed.length, 4, 'stopped at the start, and again on the failure');
  assert.deepEqual(calls.dropped.sort(), [pair.sides.base.dbName, pair.sides.head.dbName].sort());
});

// ── The step's report and the machine ───────────────────────────────────

function copiesContext(signal = new AbortController().signal) {
  return {
    workId: 'w1', kind: WORK.copies, key: 'copies:1', attempt: 1, lostAttempts: 0, resumeFrom: null,
    input: { runId: RUN, sessionId: 16393, n: 1, intent: { stories: [] }, baseSha: BASE, headSha: HEAD, budgetMs: 60_000 },
    checkpoint: async () => {}, signal, steps: () => null,
  };
}

test('the copies step hands a replaced release\'s work back, with the release fault for when it cannot', async (t) => {
  const { shotsServices } = require('../src/workflow/shots/services.ts');
  const { HandedBack } = require('../src/workflow/kernel/index.ts');
  let seen = null;
  t.mock.method(orchestrator, 'buildCopies', async (_config, _pool, o) => {
    seen = o;
    throw Object.assign(new Error('handed over'), { code: 'shots_copies_handed_over', shotsPlatformFault: 'release', shotsHandOver: true });
  });
  const handlers = shotsServices({ config: {}, pool: {} });
  const ctx = copiesContext();
  await assert.rejects(handlers[WORK.copies].run(ctx), (err) => {
    assert.ok(err instanceof HandedBack);
    assert.equal(err.otherwise.failed.code, 'shots_copies_handed_over');
    assert.equal(err.otherwise.failed.fault, 'release');
    return true;
  });
  assert.equal(seen.signal, ctx.signal, 'the step\'s lease reaches the copies');
});

test('the machine takes a run whose copies were taken by a release again once', () => {
  const machine = shots({ execute: true, agentBudgetMs: 480000, runBudgetMs: 1440000 });
  const ctx = { now: new Date('2026-12-09T13:06:05Z'), key: 'session:16393', version: 3 };
  const facts = { session: { id: 16393, appId: 10, appSlug: 'usernode-2d5619', status: 'promoted', source: null, head: HEAD,
    pins: { imported: null, reviewed: HEAD, handoff: null }, readyHeads: [HEAD], agentBusy: false,
    slot: { state: null, runId: null, detail: null, run: null }, temporaryWorker: false } };
  const s = { name: 'building_copies', data: {
    sessionId: 16393, appId: 10, appSlug: 'usernode-2d5619', declared: { intent: { version: 1, stories: [] }, required: true },
    head: HEAD, n: 1, last: null, cleaning: [],
    run: { id: RUN, n: 1, head: HEAD, base: BASE, trigger: 'preview-ready', startedAt: '2026-12-09T12:58:24Z',
      busy: 0, died: 0, dispatches: 0, copiesAt: null, agentStartedAt: null, agentWaitUntil: null, platformRetry: false, afterOnly: false },
  } };
  const e = { id: 9, type: 'WorkSucceeded', source: { kind: 'service', workId: 'w1' }, payload: {
    sessionId: 16393, kind: WORK.copies, workKey: 'copies:1', attempt: 1,
    result: { failed: { code: 'shots_copies_gone', message: 'gone', fault: 'release', retryAt: null } } } };
  const out = machine.entryFor(s.name, e.type).to(s, e, facts, ctx);
  assert.equal(out.next.name, 'failed');
  assert.equal(out.timer.event.type, 'RetryDue', 'taken again once');
  const moved = out.writes.find((w) => w.type === 'runMoved');
  assert.equal(moved.patch.traceSummary.platformFault.kind, 'release');
});
