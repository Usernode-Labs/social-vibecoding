'use strict';

// test:changed: when src/services/production-sleep.js (idle admission and wake)
// test:changed: when src/services/gateway-activity.js (streaming safety)
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const sleep = require('../src/services/production-sleep');
const { createActivity } = require('../src/services/gateway-activity');
const kubernetes = require('../src/services/kubernetes');
const { APP_SLEEP_LOCK } = require('../src/services/advisory-locks');
const INITIAL_SHA = '1'.repeat(40);
const OTHER_SHA = '2'.repeat(40);
// Wake keys are bucketed to ten seconds off a real clock, so two requests a
// moment apart can land in different buckets. The database subtests hand the
// sleep service this fixed mid-bucket time instead.
const WAKE_NOW = Date.UTC(2026, 0, 1, 12, 0, 5);
const REVISION_LABEL = 'social.usernode.io/source-revision';

test('production sleep defaults to fourteen days and validates reasoned exceptions', (t) => {
  const previous = process.env.APP_SLEEP_AFTER_MS;
  delete process.env.APP_SLEEP_AFTER_MS;
  t.after(() => { if (previous === undefined) delete process.env.APP_SLEEP_AFTER_MS; else process.env.APP_SLEEP_AFTER_MS = previous; });
  const config = { kubernetes: { appGate: 'on' }, appSleepExcludedApps: { 1: 'Accepted jobs need durable restart recovery' } };
  assert.equal(sleep.policy(config).afterMs, 14 * 24 * 60 * 60 * 1000);
  assert.deepEqual(sleep.policy(config).excluded, config.appSleepExcludedApps);
  assert.deepEqual(sleep.policy({ ...config, appSleepExcludedApps: JSON.stringify(config.appSleepExcludedApps) }).excluded,
    config.appSleepExcludedApps);
  for (const excluded of ['invalid', 'null', [], { 0: 'reason' }, { invalid: 'reason' }, { 1: '' }, { 1: '  ' }, { 1: [] }, { 1: true }]) {
    assert.throws(() => sleep.policy({ ...config, appSleepExcludedApps: excluded }), /APP_SLEEP_EXCLUDED_APPS/);
  }
  assert.equal(sleep.policy({ ...config, appSleepAfterMs: 0 }).afterMs, 0);
  assert.equal(sleep.policy({ ...config, kubernetes: { appGate: 'off' } }).afterMs, 0);
});

test('activity retains long requests and sockets until they end, without counting health checks', () => {
  let now = 100;
  const activity = createActivity({ now: () => now });
  const one = activity.begin('app', '/events');
  const two = activity.begin('app', '/socket');
  activity.begin('app', '/health?probe=1')();
  assert.equal(activity.snapshot().upstreams.app.active, 2);
  now = 200; one(); one();
  assert.equal(activity.snapshot().upstreams.app.active, 1);
  now = 300; two();
  assert.deepEqual(activity.snapshot().upstreams.app, { active: 0, lastRequestAt: 300 });
  const idle = { ...activity.snapshot(), now: 5000 };
  assert.equal(sleep.idleAt([idle], 'app', 5000, 1000), true);
  assert.equal(sleep.idleAt([{ ...idle, now: 0 }], 'app', 20000, 1000), false);
  assert.equal(sleep.idleAt([{ ...idle, overflow: true }], 'app', 5000, 1000), false);
  assert.equal(sleep.idleAt([], 'app', 5000, 1000), false);
  const overflow = createActivity({ maxEntries: 1 });
  overflow.begin('one', '/')(); overflow.begin('two', '/')();
  assert.equal(overflow.snapshot().overflow, true, 'lost observations prevent sleeping');
});

test('only exact read-only homepage health probes are ignored; writes and upgrades stay active', () => {
  const userAgent = 'usernode-dapp-homepage-healthcheck/1';
  for (const request of [
    { method: 'HEAD', userAgent }, { method: 'GET', userAgent },
    { method: 'POST', userAgent }, { method: 'GET', userAgent: userAgent + '-other' },
    { method: 'HEAD' }, { method: 'GET', userAgent, upgrade: true },
  ]) {
    const activity = createActivity();
    const end = activity.begin('app', '/', request);
    const ignored = !request.upgrade && request.userAgent === userAgent && request.method !== 'POST';
    assert.equal(activity.snapshot().upstreams.app?.active || 0, ignored ? 0 : 1, JSON.stringify(request));
    end();
  }
  const activity = createActivity();
  const end = activity.begin('app', '/health', { upgrade: true });
  assert.equal(activity.snapshot().upstreams.app.active, 1);
  end();
});

// A pool and locks that only count: what one request costs the database.
function counted({ row = { asleep_at: null }, afterMs = 14 * 24 * 60 * 60 * 1000 } = {}) {
  const c = { now: 1000, row, sql: [], locks: 0, wakes: [], fail: false };
  const pool = { async query(text) {
    c.sql.push(/^\s*INSERT/.test(text) ? 'record' : 'read');
    if (c.fail) throw new Error('database unavailable');
    return { rows: c.row ? [c.row] : [] };
  } };
  const deps = { clock: () => c.now,
    locks: { async withSessionLock(_pool, _key, fn) { c.locks += 1; return fn(); } },
    workflow: { async reportAppWake(id, key) { c.wakes.push(key); } } };
  const config = { appRuntime: 'kubernetes', appSleepAfterMs: afterMs, kubernetes: { appGate: 'on' } };
  c.use = (uri = '/api/list', { id = 7, request = { method: 'GET' } } = {}) => sleep.access(pool, id, uri, { config, deps, request });
  return c;
}

test('an awake app is recorded as used once a minute; requests between take no lock and run no SQL', async () => {
  const c = counted();
  const first = await Promise.all(Array.from({ length: 64 }, () => c.use()));
  assert.ok(first.every((d) => d.eligible && d.ready));
  assert.deepEqual(c.sql, ['record'], 'requests that arrive together share one record');
  assert.equal(c.locks, 1);
  c.now += 59_999;
  await c.use('/api/write', { request: { method: 'POST' } });
  await c.use('/socket', { request: { method: 'GET', upgrade: true } });
  assert.deepEqual(await c.use('/health'), { eligible: true, ready: true, waking: false });
  assert.equal(c.sql.length, 1);
  assert.equal(c.locks, 1);
  c.now += 1;
  await c.use();
  assert.equal(c.sql.length, 2, 'the minute is over');
  await c.use('/', { id: 8 });
  assert.equal(c.sql.length, 3, 'each app has its own');
});

test('a sleeping app is asked about every time, and the first use after its wake is ready at once', async () => {
  const c = counted({ row: { asleep_at: '2026-11-25 12:00:00+00' } });
  const asleep = await Promise.all(Array.from({ length: 12 }, () => c.use()));
  assert.ok(asleep.every((d) => !d.ready && d.waking));
  assert.equal(c.locks, 1);
  assert.equal(c.wakes.length, 1, 'requests that arrive together ask for one wake');
  assert.equal((await c.use()).ready, false);
  assert.equal(c.locks, 2);
  c.row = { asleep_at: null };
  assert.equal((await c.use()).ready, true);
});

test('what is kept never outlives the claim it rests on', async () => {
  // A probe is not a use: nothing it reads may stand in for a recorded one.
  const probed = counted();
  await probed.use('/health'); await probed.use('/health');
  assert.deepEqual(probed.sql, ['read', 'read']);
  await probed.use();
  assert.deepEqual(probed.sql, ['read', 'read', 'record']);
  // Neither is an app with no row, which may get one at any time.
  const untracked = counted({ row: null });
  assert.equal((await untracked.use()).ready, true);
  await untracked.use();
  assert.equal(untracked.sql.length, 2);
  // A short idle window shortens it: never more than a tenth of the window.
  const short = counted({ afterMs: 5000 });
  await short.use(); short.now += 499; await short.use();
  assert.equal(short.sql.length, 1);
  short.now += 1; await short.use();
  assert.equal(short.sql.length, 2);
  // Sleep switched off: nothing new can fall asleep, so the minute holds.
  const off = counted({ afterMs: 0 });
  await off.use(); off.now += 59_999; await off.use();
  assert.equal(off.sql.length, 1);
  // A record that failed was never made.
  const failing = counted(); failing.fail = true;
  await assert.rejects(failing.use(), /database unavailable/);
  failing.fail = false;
  assert.equal((await failing.use()).ready, true);
  assert.equal(failing.sql.length, 2);
});

test('production sleep uses real SQL claims and session locks', { timeout: 120000 }, async (t) => {
  const dsn = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const admin = new Pool({ connectionString: dsn, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end(); if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; TEST_DATABASE_URL requires this check'); return;
  }
  const dbName = `app_sleep_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(dsn); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  pool.on('error', () => {});
  t.after(async () => { await pool.end(); await admin.query(`DROP DATABASE ${dbName}`); await admin.end(); });
  await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));
  const { rows: [owner] } = await pool.query(`INSERT INTO users (username, password) VALUES ('sleep-owner', 'x') RETURNING id`);
  let seq = 0;
  async function fixture() {
    await pool.query('DELETE FROM app_runtime_sleep');
    const slug = `sleep-app-${++seq}`;
    const { rows: [app] } = await pool.query(
      `INSERT INTO apps (name, slug, created_by, status, runtime_kind, runtime_name, main_sha)
       VALUES ($1, $1, $2, 'running', 'kubernetes', $1, $3) RETURNING *`, [slug, owner.id, INITIAL_SHA]);
    const config = { appRuntime: 'kubernetes', appSleepAfterMs: 3600000,
      kubernetes: { appGate: 'on', appNamespace: 'apps' } };
    let deployment = { metadata: { uid: 'uid', name: slug, resourceVersion: '1', annotations: {},
      labels: { 'social.usernode.io/environment': 'production', [REVISION_LABEL]: INITIAL_SHA } },
    spec: { replicas: 1, template: { image: 'immutable', env: 'unchanged', metadata: { labels: { [REVISION_LABEL]: INITIAL_SHA } } } } };
    const fx = { config, app, active: 0, lastRequestAt: Date.now() - 7200000, telemetryError: false,
      conflict: false, sleepError: null, wakeError: false, scales: [], wakes: [], wait: async () => {},
      get deployment() { return deployment; },
      async row() { return (await pool.query('SELECT * FROM app_runtime_sleep WHERE app_id = $1', [app.id])).rows[0]; },
      async age() { await pool.query(`UPDATE app_runtime_sleep SET last_request_at = now() - interval '2 hours' WHERE app_id = $1`, [app.id]); },
    };
    fx.deps = { now: () => WAKE_NOW, kubernetes: {
      async appGateActivity() {
        if (fx.telemetryError) throw new Error('gateway unavailable');
        return [{ version: 1, now: Date.now(), upstreams: { [slug]: { active: fx.active, lastRequestAt: fx.lastRequestAt } } }];
      },
      async readProductionForSleep() { return structuredClone(deployment); },
      async scaleProductionForSleep(_config, read, replicas, at) {
        if (fx.conflict) { deployment.metadata.resourceVersion = 'new-deploy'; return 'conflict'; }
        if (replicas === 0 && fx.sleepError === 'before') throw new Error('connection reset before the write');
        assert.equal(read.metadata.resourceVersion, deployment.metadata.resourceVersion);
        fx.scales.push(replicas); deployment = structuredClone(read);
        deployment.spec.replicas = replicas;
        deployment.metadata.resourceVersion += 'x';
        if (replicas === 0) deployment.metadata.annotations[sleep.ANNOTATION] = new Date(at).toISOString();
        else delete deployment.metadata.annotations[sleep.ANNOTATION];
        if (replicas === 0 && fx.sleepError === 'after') throw new Error('connection reset after the write');
        return 'scaled';
      },
      async waitForPreview() { await fx.wait(); },
    }, workflow: { async reportAppWake(id, key) {
      if (fx.wakeError) throw new Error('workflow unavailable');
      fx.wakes.push({ id, key });
    } } };
    await sleep.sweep(config, pool, { deps: fx.deps });
    return fx;
  }

  await t.test('new assignments observe a complete idle window; streams and fresh use prevent sleeping', async () => {
    const fx = await fixture();
    assert.equal(fx.scales.length, 0);
    await fx.age(); fx.active = 1;
    await sleep.sweep(fx.config, pool, { deps: fx.deps });
    assert.equal(fx.scales.length, 0);
    fx.active = 0; fx.lastRequestAt = Date.now();
    await sleep.sweep(fx.config, pool, { deps: fx.deps });
    assert.equal(fx.scales.length, 0);
  });

  await t.test('fourteen-day inactivity requires both durable access and gateway activity to age', async () => {
    const fx = await fixture();
    const idleWindow = 14 * 24 * 60 * 60 * 1000;
    fx.config.appSleepAfterMs = idleWindow;
    fx.lastRequestAt = Date.now() - idleWindow - 60000;
    const aged = await pool.query(`UPDATE app_runtime_sleep SET last_request_at = now() - interval '13 days 23 hours'
      WHERE app_id = $1`, [fx.app.id]);
    assert.equal(aged.rowCount, 1);
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
    await pool.query(`UPDATE app_runtime_sleep SET last_request_at = now() - interval '15 days'
      WHERE app_id = $1`, [fx.app.id]);
    const before = (await fx.row()).last_request_at.getTime();
    for (const method of ['HEAD', 'GET']) {
      await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps,
        request: { method, userAgent: 'usernode-dapp-homepage-healthcheck/1' } });
    }
    assert.equal((await fx.row()).last_request_at.getTime(), before, 'directory probes do not reset durable idle time');
    fx.lastRequestAt = Date.now() - idleWindow + 60000;
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
    fx.lastRequestAt = Date.now() - idleWindow - 60000;
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 1);
    for (const method of ['HEAD', 'GET']) {
      const probe = await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps,
        request: { method, userAgent: 'usernode-dapp-homepage-healthcheck/1' } });
      assert.equal(probe.waking, false); assert.equal(probe.ready, false);
    }
    assert.equal(fx.wakes.length, 0, 'directory probes do not wake sleeping apps');
    await sleep.access(pool, fx.app.id, '/api/write', { config: fx.config, deps: fx.deps,
      request: { method: 'POST', userAgent: 'usernode-dapp-homepage-healthcheck/1' } });
    assert.equal(fx.wakes.length, 1, 'writes still wake apps even with the probe user agent');
    await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps,
      request: { method: 'GET', userAgent: 'usernode-dapp-homepage-healthcheck/1', upgrade: true } });
    assert.equal(fx.wakes.length, 2, 'WebSocket upgrades still wake apps');
  });

  await t.test('active lower IDs do not starve an idle app beyond the first twenty assignments', async () => {
    const prefix = `busy-before-${++seq}-`;
    const { rows: busy } = await pool.query(
      `INSERT INTO apps (name, slug, created_by, status, runtime_kind, runtime_name, main_sha)
       SELECT $1 || n, $1 || n, $2, 'running', 'kubernetes', $1 || n, $3
         FROM generate_series(1, 20) n RETURNING id, runtime_name`, [prefix, owner.id, INITIAL_SHA]);
    const fx = await fixture();
    assert.ok(busy.every((app) => app.id < fx.app.id));
    fx.deps.kubernetes.appGateActivity = async () => [{ version: 1, now: Date.now(), upstreams: {
      ...Object.fromEntries(busy.map((app) => [app.runtime_name, { active: 1, lastRequestAt: Date.now() - 7200000 }])),
      [fx.app.runtime_name]: { active: 0, lastRequestAt: Date.now() - 7200000 },
    } }];
    await sleep.sweep(fx.config, pool, { deps: fx.deps });
    await pool.query(`UPDATE app_runtime_sleep SET last_request_at = now() - interval '2 hours'
      WHERE app_id = ANY($1::int[])`, [[...busy.map((app) => app.id), fx.app.id]]);
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 1);
    assert.ok((await fx.row()).asleep_at);
    assert.deepEqual(fx.scales, [0]);
    const { rows } = await pool.query('SELECT asleep_at FROM app_runtime_sleep WHERE app_id = ANY($1::int[])',
      [busy.map((app) => app.id)]);
    assert.equal(rows.length, 20);
    assert.ok(rows.every((row) => row.asleep_at === null));
  });

  await t.test('telemetry failure leaves both SQL and runtime awake', async () => {
    const fx = await fixture(); await fx.age(); fx.telemetryError = true;
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).telemetryUnavailable, true);
    assert.equal((await fx.row()).asleep_at, null);
    assert.equal(fx.scales.length, 0);
  });

  await t.test('new apps and new or absent source revisions qualify without any approval list', async () => {
    for (const revision of [OTHER_SHA, null]) {
      const fx = await fixture(); await fx.age();
      await pool.query('UPDATE apps SET main_sha = $2 WHERE id = $1', [fx.app.id, revision]);
      fx.deployment.spec.template.metadata.labels[REVISION_LABEL] = OTHER_SHA;
      assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 1);
      assert.ok((await fx.row()).asleep_at);
      assert.deepEqual(fx.scales, [0]);
    }
  });

  await t.test('only explicit exceptions stay awake; the exception reason is not an approval list', async () => {
    const fx = await fixture(); await fx.age();
    fx.config.appSleepExcludedApps = { [fx.app.id]: 'Temporary restart bug: accepted results are volatile' };
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
    assert.deepEqual(fx.scales, []);
    delete fx.config.appSleepExcludedApps[fx.app.id];
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 1);
  });

  await t.test('self-hosted, non-Kubernetes and deploying apps stay outside automatic sleep', async () => {
    for (const sql of ["UPDATE apps SET self_hosted = TRUE WHERE id = $1", "UPDATE apps SET runtime_kind = 'docker' WHERE id = $1", "UPDATE apps SET deploy_state = 'deploying' WHERE id = $1"]) {
      const fx = await fixture(); await fx.age();
      await pool.query(sql, [fx.app.id]);
      assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
      assert.deepEqual(fx.scales, []);
    }
  });

  await t.test('a recorded revision change racing the claim prevents sleeping', async () => {
    const fx = await fixture(); await fx.age();
    const read = fx.deps.kubernetes.readProductionForSleep;
    fx.deps.kubernetes.readProductionForSleep = async () => {
      await pool.query('UPDATE apps SET main_sha = $2 WHERE id = $1', [fx.app.id, OTHER_SHA]);
      return read();
    };
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
    assert.equal((await fx.row()).asleep_at, null);
    assert.deepEqual(fx.scales, []);
  });

  await t.test('new exceptions and global pause wake sleepers even without telemetry', async () => {
    for (const excepted of [true, false]) {
      const fx = await fixture(); await fx.age();
      await sleep.sweep(fx.config, pool, { deps: fx.deps });
      assert.ok((await fx.row()).asleep_at);
      if (excepted) fx.config.appSleepExcludedApps = { [fx.app.id]: 'Temporary restart recovery exception' };
      else fx.config.appSleepAfterMs = 0;
      fx.telemetryError = true;
      assert.equal((await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps })).ready, false);
      assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).waking, 1);
      assert.equal((await sleep.wake(fx.config, pool, fx.app.id, { deps: fx.deps })).status, 'started');
      assert.equal((await fx.row()).asleep_at, null);
      assert.equal(fx.deployment.spec.replicas, 1);
    }
  });

  await t.test('sleep retains the runtime template; access requests a coalesced wake and probes do not', async () => {
    const fx = await fixture(); await fx.age();
    const template = structuredClone(fx.deployment.spec.template);
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 1);
    assert.deepEqual(fx.scales, [0]);
    assert.deepEqual(fx.deployment.spec.template, template);
    const before = await fx.row();
    const health = await sleep.access(pool, fx.app.id, '/health', { config: fx.config, deps: fx.deps });
    assert.equal(health.ready, false); assert.equal(health.waking, false);
    assert.equal((await fx.row()).last_request_at.getTime(), before.last_request_at.getTime());
    const decisions = await Promise.all(Array.from({ length: 12 }, () =>
      sleep.access(pool, fx.app.id, '/api/write', { config: fx.config, deps: fx.deps })));
    assert.ok(decisions.every((d) => !d.ready));
    assert.equal(new Set(fx.wakes.map((w) => w.key)).size, 1);
    let finish; let started; let held; let during;
    const waiting = new Promise((resolve) => { started = resolve; });
    fx.wait = async () => {
      // A readiness wait must not hold the activity admission lock. Look the
      // lock up directly while the wait is running: a held lock fails here at
      // once, rather than through a wall-clock race.
      const { rows: [locks] } = await pool.query(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND classid = $1::oid AND objid = $2::oid
            AND objsubid = 2 AND granted`, [APP_SLEEP_LOCK, fx.app.id]);
      held = locks.n;
      assert.equal(held, 0, 'a readiness wait must not hold the activity admission lock');
      during = await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps });
      started();
      return new Promise((resolve) => { finish = resolve; });
    };
    const wake = sleep.wake(fx.config, pool, fx.app.id, { deps: fx.deps });
    await waiting;
    assert.equal(held, 0);
    assert.equal(during.ready, false);
    finish(); assert.equal((await wake).status, 'started');
    assert.equal((await fx.row()).asleep_at, null);
    assert.equal((await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps })).ready, true);
    assert.deepEqual(fx.scales, [0, 1]);
  });

  await t.test('a newer deployment wins the sleep fence and the sleep claim is undone', async () => {
    const fx = await fixture(); await fx.age(); fx.conflict = true;
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
    assert.equal((await fx.row()).asleep_at, null);
    assert.equal(fx.deployment.spec.replicas, 1);
  });

  for (const lost of ['before', 'after']) await t.test(`a response lost ${lost} scale-down retains a recoverable claim`, async () => {
    const fx = await fixture(); await fx.age(); fx.sleepError = lost;
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
    assert.ok((await fx.row()).asleep_at, 'an uncertain provider write must not erase the wake intent');
    assert.equal(fx.deployment.spec.replicas, lost === 'after' ? 0 : 1);
    assert.equal(fx.wakes.length, 1, 'a bounded conductor wake recovers or fences the uncertain write');
    assert.equal((await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps })).ready, false);
    assert.equal((await sleep.wake(fx.config, pool, fx.app.id, { deps: fx.deps })).status, 'started');
    assert.equal(fx.deployment.spec.replicas, 1);
    assert.equal((await fx.row()).asleep_at, null);
    assert.equal((await sleep.access(pool, fx.app.id, '/', { config: fx.config, deps: fx.deps })).ready, true);
  });

  await t.test('rollback can recover an ambiguous write even when the recovery wake could not be queued', async () => {
    const fx = await fixture(); await fx.age(); fx.sleepError = 'after'; fx.wakeError = true;
    await sleep.sweep(fx.config, pool, { deps: fx.deps });
    assert.equal(fx.deployment.spec.replicas, 0);
    assert.ok((await fx.row()).asleep_at);
    assert.equal(fx.wakes.length, 0);
    fx.wakeError = false;
    const disabled = { ...fx.config, appSleepAfterMs: 0 };
    assert.equal((await sleep.sweep(disabled, pool, { deps: fx.deps })).waking, 1);
    await sleep.wake(disabled, pool, fx.app.id, { deps: fx.deps });
    assert.equal(fx.deployment.spec.replicas, 1);
    assert.equal((await fx.row()).asleep_at, null);
  });

  await t.test('activity racing a sleep claim is rechecked under the shared app lock', async () => {
    const fx = await fixture(); await fx.age();
    const read = fx.deps.kubernetes.readProductionForSleep;
    fx.deps.kubernetes.readProductionForSleep = async () => {
      await pool.query('UPDATE app_runtime_sleep SET last_request_at = now() WHERE app_id = $1', [fx.app.id]);
      return read();
    };
    await sleep.sweep(fx.config, pool, { deps: fx.deps });
    assert.equal(fx.scales.length, 0);
  });

  await t.test('a recorded use keeps the sleep claim out, so a request inside its minute cannot meet a sleeping app', async () => {
    const fx = await fixture(); await fx.age();
    let now = 0; fx.deps.clock = () => now;
    const use = (from = pool) => sleep.access(from, fx.app.id, '/', { config: fx.config, deps: fx.deps });
    assert.equal((await use()).ready, true);
    const recorded = (await fx.row()).last_request_at.getTime();
    // Every gate reports the app idle (their memory went with a restart): the
    // record alone holds the claim off.
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 0);
    assert.equal((await use()).ready, true);
    assert.equal((await fx.row()).last_request_at.getTime(), recorded, 'the second request wrote nothing');
    // The window passes with no use; the app sleeps. Another process sees it
    // at once, and this one when its minute, long over by then, is.
    await fx.age(); now = 2 * 60 * 60 * 1000;
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).asleep, 1);
    const elsewhere = new Pool({ connectionString: String(url), max: 2 });
    elsewhere.on('error', () => {});
    try { assert.equal((await use(elsewhere)).ready, false); } finally { await elsewhere.end(); }
    assert.equal((await use()).ready, false);
    assert.equal(new Set(fx.wakes.map((w) => w.key)).size, 1);
    assert.equal((await sleep.wake(fx.config, pool, fx.app.id, { deps: fx.deps })).status, 'started');
    assert.equal((await use()).ready, true);
  });

  await t.test('disabling sleep schedules bounded workflow wakes even when telemetry is unavailable', async () => {
    const fx = await fixture(); await fx.age();
    await sleep.sweep(fx.config, pool, { deps: fx.deps });
    fx.telemetryError = true; fx.config.appSleepAfterMs = 0;
    assert.equal((await sleep.sweep(fx.config, pool, { deps: fx.deps })).waking, 1);
    assert.equal(fx.wakes.length, 1);
    await sleep.wake(fx.config, pool, fx.app.id, { deps: fx.deps });
    assert.equal((await fx.row()).asleep_at, null);
    await pool.query('DELETE FROM apps WHERE id = $1', [fx.app.id]);
    assert.equal(await fx.row(), undefined);
  });
});

test('production scale writes are fenced and wake fences even an already-awake runtime', async (t) => {
  t.after(() => kubernetes._setClientsForTest(null));
  const writes = [];
  kubernetes._setClientsForTest({ apps: { async replaceNamespacedDeployment({ body }) { writes.push(body); } } });
  const deployment = { metadata: { name: 'app', uid: 'uid', resourceVersion: '7', annotations: {} },
    spec: { replicas: 1, template: { unchanged: true } }, status: {} };
  await kubernetes.scaleProductionForSleep({ kubernetes: { appNamespace: 'apps' } }, deployment, 1);
  assert.equal(writes[0].metadata.resourceVersion, '7');
  assert.ok(writes[0].metadata.annotations['social.usernode.io/production-wake-at']);
  assert.deepEqual(writes[0].spec.template, deployment.spec.template);
  let accepted;
  kubernetes._setClientsForTest({ apps: { async replaceNamespacedDeployment({ body }) {
    accepted = body;
    throw Object.assign(new Error('response lost after commit'), { code: 'ECONNRESET' });
  } } });
  await assert.rejects(kubernetes.scaleProductionForSleep({ kubernetes: { appNamespace: 'apps' } },
    deployment, 0, new Date().toISOString()), /response lost/);
  assert.equal(accepted.spec.replicas, 0);
  assert.ok(accepted.metadata.annotations[sleep.ANNOTATION]);
});
