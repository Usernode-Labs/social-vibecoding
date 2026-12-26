'use strict';

// The workflow kernel (src/workflow/kernel/) against the full PostgreSQL
// schema. One subtest per kernel guarantee (K1-K19 in the workflow
// foundation's guarantee list), driven through a small test machine.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { createRuntime, defineMachine, inspect, NONE, ok, reject } = require('../src/workflow/kernel/index.ts');
const { CLAIM_LOCKS, PURGE_LOCK } = require('../src/workflow/kernel/services.ts');
const { waitFor, within, deferred } = require('./lib/wait-for');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
// The budget a wait for a state gets on a busy runner: long enough not to run
// out while other copies share the CPU, and returned the moment its state holds.
const BUSY_MS = 20000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The advisory lock an event with a `gate` in its payload waits for (holdGate).
const GATE = 0x6b746761;
// Lock and statement budgets for a slot that is held on purpose.
const PATIENT = { lockTimeoutMs: BUSY_MS, statementTimeoutMs: BUSY_MS };

// kt-counter: a counter with one event per kernel feature.
function counter({ name = 'kt-counter', version = 1 } = {}) {
  const any = (p) => p || {};
  const same = (s, data) => ({ next: { name: s.name, data: { ...s.data, ...data } } });
  return defineMachine({
    name,
    version,
    events: {
      Create: any, Add: (p) => { if (!Number.isInteger(p?.n)) throw new Error('n must be an integer'); return p; },
      Explode: any, Flaky: any, Swallow: any, Sneaky: any, Lock: any, Send: any, Work: any,
      Arm: any, Tick: any, Admit: any, Close: any, Shout: any, Cancel: any,
    },
    create: ['Create'],
    terminal: ['closed'],
    decode: (row) => ({ name: row.state, data: row.data }),
    async facts(tx, state, event, ctx) {
      if (event.payload?.sleepMs) await tx.query('SELECT pg_sleep($1::float8 / 1000)', [event.payload.sleepMs]);
      if (event.payload?.gate) await tx.query('SELECT pg_advisory_xact_lock_shared($1)', [GATE]);
      // A key with a kt_busy row is exclusive when this transaction can hold
      // that row. It is a row lock, so it is released with the instance lock
      // at commit: a slot woken by the instance release can never see the
      // previous holder's probe still held, as it could with an advisory
      // xact lock (released after the instance lock, in a later step of
      // commit, and so sometimes still held once the next slot was awake).
      const { rows: [f] } = await tx.query(
        `WITH probe AS (SELECT key FROM kt_busy WHERE key = $1 FOR UPDATE SKIP LOCKED)
         SELECT NOT EXISTS (SELECT 1 FROM kt_busy WHERE key = $1)
                OR EXISTS (SELECT 1 FROM probe) AS exclusive,
                COALESCE((SELECT on_off FROM kt_flags WHERE name = 'admission'), TRUE) AS admission`, [ctx.key]);
      return f;
    },
    authorize: {
      Create: () => ok(), Add: () => ok(), Explode: () => ok(), Flaky: () => ok(), Swallow: () => ok(),
      Sneaky: () => ok(), Lock: () => ok(), Send: () => ok(), Work: () => ok(), Arm: () => ok(), Close: () => ok(), Shout: () => ok(),
      Cancel: () => ok(),
      Tick: (e) => (e.source.kind === 'timer' ? ok() : reject('timer_only')),
      Admit: (e, f) => (f.admission ? ok() : reject('admission_off')),
    },
    transitions: {
      [NONE]: { Create: { to: (s, e) => ({ next: { name: 'active', data: { count: e.payload.start || 0, log: [], ticks: 0, results: [], overlaps: 0 } } }) } },
      active: {
        Create: { ignore: 'exists' },
        Add: {
          guard: (s, e) => (e.payload.n > 0 ? ok() : reject('not_positive')),
          to: (s, e, f) => ({
            ...same(s, { count: s.data.count + e.payload.n, log: [...s.data.log, e.payload.n], overlaps: s.data.overlaps + (f.exclusive ? 0 : 1) }),
            writes: [{ type: 'log', n: e.payload.n }],
          }),
        },
        Explode: { to: () => { throw new Error('boom'); } },
        Flaky: { to: (s) => ({ ...same(s, {}), writes: [{ type: 'log', n: -1 }, { type: 'flaky' }] }) },
        Swallow: { to: (s) => ({ ...same(s, {}), writes: [{ type: 'swallow' }] }) },
        Sneaky: { to: (s) => ({ ...same(s, {}), writes: [{ type: 'log', n: -2 }, { type: 'sneaky' }] }) },
        Lock: { to: (s, e) => ({ ...same(s, {}), writes: [{ type: 'lock', row: e.payload.row }] }) },
        Send: {
          to: (s, e) => ({
            ...same(s, {}),
            messages: e.payload.ns.map((n) => ({ to: { machine: name, key: e.payload.to }, event: { type: 'Add', payload: { n } } })),
          }),
        },
        Work: {
          to: (s, e) => ({
            ...same(s, { expect: e.payload.workKey }),
            work: (e.payload.keys || [e.payload.workKey]).map((key) => ({
              kind: 'kt.echo', key, input: { mode: e.payload.mode || 'ok' }, ...(e.payload.continues ? { continues: e.payload.continues } : {}),
            })),
          }),
        },
        Cancel: { to: (s, e) => ({ ...same(s, {}), cancel: e.payload.keys.map((key) => ({ kind: 'kt.echo', key })) }) },
        WorkSucceeded: {
          guard: (s, e) => (e.payload.workKey === s.data.expect ? ok() : reject('stale_result')),
          to: (s, e) => same(s, { results: [...s.data.results, ['ok', e.payload.workKey, e.payload.result]] }),
        },
        WorkFailed: { to: (s, e) => same(s, { results: [...s.data.results, ['failed', e.payload.workKey, e.payload.error.message]] }) },
        WorkExhausted: { to: (s, e) => same(s, { results: [...s.data.results, ['exhausted', e.payload.workKey, e.payload.attempt]] }) },
        Arm: { to: (s, e, f, ctx) => ({ ...same(s, {}), timer: { at: new Date(ctx.now.getTime() + e.payload.ms), event: { type: 'Tick', payload: { armedAt: ctx.version + 1 } } } }) },
        Tick: { to: (s) => same(s, { ticks: s.data.ticks + 1 }) },
        Admit: { to: (s) => same(s, { admitted: true }) },
        // What browsers hear: one push from the transition, one from a write
        // that knows the row it inserted; `explode` faults after both.
        Shout: {
          guard: (s, e) => (e.payload.refuse ? reject('refused') : ok()),
          to: (s, e) => ({
            ...same(s, {}),
            push: [{ kind: 'room', routing: { appId: 7 }, data: { type: 'shouted', word: e.payload.word, at: new Date(0) } }],
            writes: [{ type: 'shout', word: e.payload.word }, ...(e.payload.explode ? [{ type: 'boom' }] : [])],
          }),
        },
        Close: { to: (s) => ({ next: { name: 'closed', data: s.data } }) },
      },
      closed: {
        '*': { ignore: 'closed' },
        WorkSucceeded: { to: (s, e) => ({ next: { name: 'closed', data: { ...s.data, late: e.payload.workKey } } }) },
      },
    },
    writes: {
      log: (tx, w, ctx) => tx.query('INSERT INTO kt_log (key, n) VALUES ($1, $2)', [ctx.key, w.n]),
      async flaky(tx) {
        const { rows: [f] } = await tx.query(`SELECT on_off FROM kt_flags WHERE name = 'flaky'`);
        if (f?.on_off) throw new Error('flaky write');
      },
      async swallow(tx) { try { await tx.query('SELECT 1/0'); } catch { /* swallowed on purpose */ } },
      sneaky: (tx) => tx.query('COMMIT'),
      lock: (tx, w) => tx.query('UPDATE kt_rows SET v = v + 1 WHERE id = $1', [w.row]),
      async shout(tx, w, ctx) {
        const { rows: [row] } = await tx.query('INSERT INTO kt_log (key, n) VALUES ($1, 0) RETURNING id', [ctx.key]);
        ctx.push({ kind: 'room', routing: { appId: 7 }, data: { type: 'line', id: Number(row.id), word: w.word } });
      },
      boom() { throw new Error('boom write'); },
    },
    async project(tx, before, after, ctx) {
      await tx.query(
        `INSERT INTO kt_legacy (key, status, payload) VALUES ($1, $2, jsonb_build_object('appliedAt', $3::int))
         ON CONFLICT (key) DO UPDATE SET status = EXCLUDED.status, payload = kt_legacy.payload || EXCLUDED.payload`,
        [ctx.key, `${after.name}:${after.data.count}`, ctx.version]);
    },
    // The producer's answer, read in the transaction after the projection.
    async reply(tx, event, after, ctx) {
      if (event.type !== 'Add') return undefined;
      const { rows: [l] } = await tx.query('SELECT status FROM kt_legacy WHERE key = $1', [ctx.key]);
      return { count: after.data.count, projected: l.status };
    },
  });
}

// The runner's own --test-timeout bounds a hang; setup alone takes about 40 s
// when this file runs beside other copies of itself.
test('workflow kernel against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'wf_kernel_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 12 });
  const other = new Pool({ connectionString: String(url), max: 12 });
  const runtimes = [];
  t.after(async () => {
    for (const r of runtimes) await r.stop();
    await pool.end();
    await other.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await pool.query(`
    CREATE TABLE kt_log (id BIGSERIAL PRIMARY KEY, key TEXT NOT NULL, n INT NOT NULL);
    CREATE TABLE kt_flags (name TEXT PRIMARY KEY, on_off BOOLEAN NOT NULL);
    CREATE TABLE kt_busy (key TEXT PRIMARY KEY);
    CREATE TABLE kt_rows (id INT PRIMARY KEY, v INT NOT NULL DEFAULT 0);
    INSERT INTO kt_rows (id) VALUES (1);
    CREATE TABLE kt_legacy (id BIGSERIAL, key TEXT PRIMARY KEY, status TEXT, payload JSONB NOT NULL DEFAULT '{}', note TEXT);
    CREATE TRIGGER kt_legacy_owned BEFORE UPDATE ON kt_legacy FOR EACH ROW
      WHEN (OLD.key NOT LIKE 'free:%')
      EXECUTE FUNCTION wf_guard_owned_columns('status', 'payload.appliedAt');`);

  const handlers = {};
  const echo = {
    maxAttempts: 2, backoffMs: () => 0,
    async run(ctx) {
      const hook = handlers[ctx.key];
      if (hook) return hook(ctx);
      if (ctx.input.mode === 'fail') throw Object.assign(new Error('transient'), { code: 'EAGAIN' });
      if (ctx.input.mode === 'permanent') throw Object.assign(new Error('bad input'), { permanent: true });
      return { echoed: ctx.key, attempt: ctx.attempt };
    },
  };
  const machine = counter();
  const make = (o = {}) => {
    const r = createRuntime({ log: process.env.WF_DEBUG ? { info: console.log, warn: console.log, error: console.log } : undefined, pool: o.pool || pool, machines: [o.machine || machine], services: { 'kt.echo': echo }, pollMs: 50, ...o });
    runtimes.push(r);
    return r;
  };
  const rt = make();
  // Holds a slot part way into an event whose payload has a `gate`, until
  // `open`: for as long as the test needs, not for a time a slow machine can
  // outlast. `blocked` waits until that many backends wait for a lock.
  const holdGate = async () => {
    const holder = await other.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1)', [GATE]);
    let shut = true;
    return async function open() {
      if (!shut) return;
      shut = false;
      await holder.query('ROLLBACK');
      holder.release();
    };
  };
  const blocked = (n, label) => waitFor(async () => (await pool.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
  )).rows[0].n >= n, { label, timeoutMs: BUSY_MS });
  // Time for a subtest about a lease, passed without waiting for it, so a
  // slow machine cannot end the lease first. A handler's process renews the
  // lease every quarter of it and judges by its own clock whether it still
  // holds; the database's clock ends it. The function this returns moves both
  // a quarter of the default lease on, then fires the renewals that are due.
  const QUARTER_LEASE_MS = 15000;   // services.ts DEFAULTS.leaseMs is 60 s
  const leaseClock = (st) => {
    const now = Date.now;
    let ahead = 0;
    st.mock.method(Date, 'now', () => now() + ahead);
    st.mock.timers.enable({ apis: ['setInterval'] });
    return async (workKey) => {
      await pool.query(
        `UPDATE wf_work SET lease_until = lease_until - make_interval(secs => $2::float8 / 1000)
          WHERE work_key = $1 AND status = 'running'`, [workKey, QUARTER_LEASE_MS]);
      ahead += QUARTER_LEASE_MS;
      st.mock.timers.tick(QUARTER_LEASE_MS);
    };
  };
  let seq = 0;
  const route = (key, type, payload = {}, extra = {}) => rt.append(machine, key, { type, payload },
    { requestKey: extra.requestKey || `req-${++seq}`, source: { kind: 'route' }, actor: extra.actor ?? 'user:1', appId: 7, ...extra });
  const event = async (id) => (await pool.query('SELECT * FROM wf_events WHERE id = $1', [id])).rows[0];
  const inst = async (key, m = 'kt-counter') => (await pool.query('SELECT * FROM wf_instances WHERE machine = $1 AND key = $2', [m, key])).rows[0];
  const create = async (key, start = 0) => { const id = await route(key, 'Create', { start }); await rt.drain(); return id; };

  await t.test('K1/K2 replay first, conflicting payload refused', async () => {
    await create('k1');
    const a = await route('k1', 'Add', { n: 2 }, { requestKey: 'add-once' });
    await rt.drain();
    assert.equal((await event(a)).result, 'accepted');
    // Admission turned off and state moved on: the retry still replays.
    await pool.query(`INSERT INTO kt_flags VALUES ('admission', FALSE) ON CONFLICT (name) DO UPDATE SET on_off = FALSE`);
    await route('k1', 'Add', { n: 5 });
    const retry = await route('k1', 'Add', { n: 2 }, { requestKey: 'add-once' });
    const conflict = await route('k1', 'Add', { n: 3 }, { requestKey: 'add-once' });
    const otherActor = await route('k1', 'Add', { n: 2 }, { requestKey: 'add-once', actor: 'user:2' });
    await rt.drain();
    const r = await event(retry);
    assert.equal(r.result, 'replayed');
    assert.equal(r.state_after, 'active');
    assert.equal(Number(r.version_after), 2, 'replays the original outcome, not the current version');
    assert.deepEqual(r.emitted, { replayOf: a });
    assert.equal((await event(conflict)).reason, 'request_key_conflict');
    assert.equal((await event(otherActor)).reason, 'request_key_conflict', 'the actor is part of the request');
    assert.equal((await inst('k1')).data.count, 7);
    await pool.query(`UPDATE kt_flags SET on_off = TRUE WHERE name = 'admission'`);
  });

  await t.test('pushes are published in the transition\'s transaction: heard once it commits, never otherwise', async () => {
    const { Client } = require('pg');
    const listener = new Client({ connectionString: String(url) });
    await listener.connect();
    const heard = [];
    listener.on('notification', (m) => heard.push(JSON.parse(m.payload)));
    await listener.query('LISTEN kt_push');
    const r = make({
      publish: (q, list) => q.query('SELECT pg_notify($1, b) FROM unnest($2::text[]) WITH ORDINALITY AS t(b, n) ORDER BY n',
        ['kt_push', list.map((p) => JSON.stringify(p))]),
    });
    const send = (key, payload, requestKey) => r.append(machine, key, { type: 'Shout', payload },
      { requestKey: requestKey || `push-${++seq}`, source: { kind: 'route' }, actor: 'user:1', appId: 7 });
    // Notifications arrive in commit order: one of our own sent after the
    // drain is heard only once everything the drain published has been, so
    // wait for it and drop it, leaving only what the events themselves said.
    let settleMark = 0;
    const settle = async () => {
      await r.drain();
      const control = { control: ++settleMark };
      await pool.query('SELECT pg_notify($1, $2)', ['kt_push', JSON.stringify(control)]);
      await waitFor(() => heard.some((m) => m.control === control.control),
        { label: 'the settle control notification to be heard after the drain', timeoutMs: BUSY_MS });
      heard.splice(heard.findIndex((m) => m.control === control.control), 1);
    };
    try {
      await r.append(machine, 'kp', { type: 'Create', payload: {} }, { requestKey: 'kp-create', source: { kind: 'route' }, appId: 7 });
      await r.append(machine, 'kpx', { type: 'Create', payload: {} }, { requestKey: 'kpx-create', source: { kind: 'route' }, appId: 7 });
      await r.drain();
      const said = await send('kp', { word: 'hello' }, 'kp-hello');
      await settle();
      const { rows: [line] } = await pool.query(`SELECT id FROM kt_log WHERE key = 'kp' ORDER BY id DESC LIMIT 1`);
      assert.deepEqual(heard, [
        { kind: 'room', routing: { appId: 7 }, data: { type: 'shouted', word: 'hello', at: '1970-01-01T00:00:00.000Z' } },
        { kind: 'room', routing: { appId: 7 }, data: { type: 'line', id: Number(line.id), word: 'hello' } },
      ], 'the transition\'s pushes, then the write\'s, serialised as JSON');
      assert.deepEqual((await event(said)).emitted.push, ['room:shouted', 'room:line']);
      heard.length = 0;
      await send('kp', { word: 'no', refuse: true });
      await send('kpx', { word: 'lost', explode: true });
      await send('kp', { word: 'hello' }, 'kp-hello');   // a retry replays
      await settle();
      assert.deepEqual(heard, [], 'a rejected, faulted or replayed event publishes nothing');
      assert.equal((await inst('kpx')).flag, 'faulted');
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM kt_log WHERE key = 'kpx'`)).rows[0].n, 0, 'nor writes anything');
      await r.release('kt-counter', 'kpx', { mode: 'skip', actor: 'test' });
    } finally {
      await listener.end();
    }
  });

  await t.test('afterAccepted: in the event\'s transaction, its pushes join, a failure undoes only its own writes, a wait retries', async () => {
    await pool.query('CREATE TABLE kt_after (key TEXT NOT NULL, state TEXT NOT NULL, event TEXT NOT NULL)');
    const published = [];
    const warned = [];
    let mode = 'ok';
    let waits = 0;
    const asked = [];
    const r = make({
      log: { info() {}, warn: (_area, msg) => warned.push(msg), error() {} },
      publish: async (_q, list) => { published.push(...list); },
      afterAccepted: {
        wants: (info) => { asked.push(info); return info.key.startsWith('ka'); },
        async run(q, info) {
          await q.query('INSERT INTO kt_after VALUES ($1, $2, $3)', [info.key, info.state, info.event]);
          if (mode === 'fail') throw new Error('broken');
          if (mode === 'wait' && waits++ === 0) throw Object.assign(new Error('lock wait'), { code: '55P03' });
          return [{ kind: 'room', routing: { appId: info.appId }, data: { type: 'after', key: info.key, state: info.state } }];
        },
      },
    });
    const send = (key, type, payload = {}) => r.append(machine, key, { type, payload },
      { requestKey: `after-${++seq}`, source: { kind: 'route' }, actor: 'user:1', appId: 7 });
    const rows = async (key) => (await pool.query('SELECT state, event FROM kt_after WHERE key = $1', [key])).rows;

    await send('ka1', 'Create');
    await r.drain();
    assert.deepEqual(await rows('ka1'), [{ state: 'active', event: 'Create' }], 'told the instance and the state it is in');
    assert.deepEqual(asked.map((i) => [i.machine, i.key, i.state, i.appId, i.data.count]), [['kt-counter', 'ka1', 'active', 7, 0]],
      'asked first, with the data it moved to');
    await send('kb1', 'Create');
    await r.drain();
    assert.deepEqual(await rows('kb1'), [], 'an event it does not want runs nothing');
    assert.deepEqual(published, [{ kind: 'room', routing: { appId: 7 }, data: { type: 'after', key: 'ka1', state: 'active' } }],
      'its pushes are the event\'s, published in its transaction');

    published.length = 0;
    mode = 'fail';
    const failed = await send('ka1', 'Add', { n: 2 });
    await r.drain();
    assert.equal((await event(failed)).result, 'accepted', 'a failure is not the event\'s');
    assert.equal((await inst('ka1')).data.count, 2);
    assert.deepEqual(await rows('ka1'), [{ state: 'active', event: 'Create' }], 'its own writes are undone');
    assert.deepEqual(published, []);
    assert.ok(warned.some((m) => /afterAccepted failed/.test(m)), 'and said in the log');

    mode = 'wait';
    const waited = await send('ka1', 'Add', { n: 3 });
    await r.processNext();
    const pending = await event(waited);
    assert.equal(pending.status, 'pending', 'a wait retries the event, as any wait does');
    assert.equal(pending.error.code, '55P03');
    assert.equal((await inst('ka1')).data.count, 2, 'nothing of it committed');
    await waitFor(async () => {
      await r.drain();
      return (await event(waited)).result === 'accepted';
    }, { label: 'the retried event to be accepted with its hook', timeoutMs: BUSY_MS });
    assert.equal((await inst('ka1')).data.count, 5);
    assert.deepEqual((await rows('ka1')).map((x) => x.event), ['Create', 'Add']);
  });

  await t.test('K3 a rejection writes no receipt, so the same key can be accepted later', async () => {
    await create('k3');
    await pool.query(`UPDATE kt_flags SET on_off = FALSE WHERE name = 'admission'`);
    const first = await route('k3', 'Admit', {}, { requestKey: 'admit-1' });
    await rt.drain();
    const rejected = await event(first);
    assert.equal(rejected.result, 'rejected');
    assert.equal(rejected.reason, 'admission_off');
    assert.equal((await pool.query(`SELECT 1 FROM wf_receipts WHERE request_key = 'admit-1'`)).rowCount, 0);
    await pool.query(`UPDATE kt_flags SET on_off = TRUE WHERE name = 'admission'`);
    const again = await route('k3', 'Admit', {}, { requestKey: 'admit-1' });
    await rt.drain();
    assert.equal((await event(again)).result, 'accepted');
    // Guard rejections and undeclared/ignored pairs are rejections too.
    const zero = await route('k3', 'Add', { n: 0 });
    const tick = await route('k3', 'Tick');
    await rt.drain();
    assert.equal((await event(zero)).reason, 'not_positive');
    assert.equal((await event(tick)).reason, 'timer_only');
    await assert.rejects(route('k3', 'Add', { n: 'x' }), { code: 'invalid_payload' });
    await assert.rejects(route('k3', 'Nope'), { code: 'unknown_event' });
  });

  await t.test('inherited object keys are unknown events, at append and in the pipeline', async () => {
    await create('k-proto');
    for (const type of ['toString', 'constructor']) {
      await assert.rejects(route('k-proto', type), { code: 'unknown_event' }, type);
      // A row that skipped the boundary (written straight into the stream)
      // is refused by the pipeline's own decoder lookup.
      const raw = async (key, requestKey) => Number((await pool.query(
        `INSERT INTO wf_events (machine, key, type, source, request_key) VALUES ('kt-counter', $1, $2, '{"kind":"route"}', $3) RETURNING id`,
        [key, type, requestKey])).rows[0].id);
      const existing = await raw('k-proto', `proto-${type}`);
      const fresh = await raw(`k-proto-${type}`, `proto-new-${type}`);
      await rt.drain();
      for (const id of [existing, fresh]) {
        const e = await event(id);
        assert.deepEqual([e.result, e.reason], ['rejected', 'unknown_event'], type);
      }
      assert.equal(await inst(`k-proto-${type}`), undefined, `${type}: no instance created`);
    }
    assert.equal(Number((await inst('k-proto')).version), 1);
  });

  await t.test('creating events: a rejected or unknown first event leaves no instance', async () => {
    const id = await route('k-none', 'Add', { n: 1 });
    await rt.drain();
    assert.equal((await event(id)).reason, 'no_instance');
    assert.equal(await inst('k-none'), undefined);
    const c = await create('k-new', 4);
    assert.equal((await event(c)).state_before, NONE);
    const row = await inst('k-new');
    assert.equal(row.state, 'active');
    assert.equal(row.app_id, 7);
    assert.equal(Number(row.version), 1);
  });

  await t.test('K4 nothing commits partially, and machine code cannot commit', async () => {
    await create('k4');
    await pool.query(`INSERT INTO kt_flags VALUES ('flaky', TRUE) ON CONFLICT (name) DO UPDATE SET on_off = TRUE`);
    const before = await inst('k4');
    for (const type of ['Flaky', 'Sneaky', 'Swallow']) {
      const key = `k4-${type}`;
      await create(key);
      const id = await route(key, type, {}, { requestKey: `${type}-1` });
      await rt.drain();
      const e = await event(id);
      assert.equal(e.result, 'faulted', type);
      const row = await inst(key);
      assert.equal(row.flag, 'faulted', type);
      assert.equal(Number(row.version), 1, `${type}: state unchanged`);
      assert.equal((await pool.query('SELECT 1 FROM kt_log WHERE key = $1', [key])).rowCount, 0, `${type}: the domain write rolled back`);
      assert.equal((await pool.query(`SELECT 1 FROM wf_receipts WHERE request_key = $1`, [`${type}-1`])).rowCount, 0, `${type}: no receipt`);
    }
    assert.match((await event((await pool.query(`SELECT id FROM wf_events WHERE key = 'k4-Sneaky' AND result = 'faulted'`)).rows[0].id)).error.message, /cannot control the transaction/);
    assert.equal((await pool.query(`SELECT error->>'code' AS code FROM wf_events WHERE key = 'k4-Swallow' AND result = 'faulted'`)).rows[0].code, '22012',
      'a swallowed error still fails the event');
    assert.equal(Number((await inst('k4')).version), Number(before.version));
  });

  await t.test('K16 a fault holds only its instance; release retries or skips', async () => {
    await create('k16-a');
    await create('k16-b');
    const flaky = await route('k16-a', 'Flaky');
    const held = await route('k16-a', 'Add', { n: 1 });
    await rt.drain();
    assert.equal((await event(flaky)).result, 'faulted');
    assert.equal((await event(held)).status, 'held');
    const later = await route('k16-a', 'Add', { n: 2 });
    const b = await route('k16-b', 'Add', { n: 1 });
    await rt.drain();
    assert.equal((await event(b)).result, 'accepted', 'other instances keep moving');
    assert.equal((await event(later)).status, 'pending', 'nothing applies to a faulted instance');
    const problems = await inspect.problems(pool);
    const flagged = problems.flagged.find((p) => p.key === 'k16-a');
    assert.equal(flagged.flag, 'faulted');
    assert.equal(flagged.heldEvents, 1);
    // Fix the cause, then retry the faulted event: it goes first.
    await pool.query(`UPDATE kt_flags SET on_off = FALSE WHERE name = 'flaky'`);
    assert.deepEqual(await rt.release('kt-counter', 'k16-a', { mode: 'retry', actor: 'admin:1' }), { released: true, heldEvents: 1 });
    await rt.drain();
    const ev = (await inspect.instance(pool, 'kt-counter', 'k16-a')).events.reverse();
    const order = ev.filter((e) => e.result === 'accepted' && e.type !== '@Released').map((e) => e.type);
    assert.deepEqual(order, ['Create', 'Flaky', 'Add', 'Add']);
    const retried = await event(flaky);
    assert.equal(retried.result, 'accepted');
    assert.equal(retried.error.message, 'flaky write', 'the fault stays on record');
    assert.ok(ev.some((e) => e.type === '@Released' && e.actor === 'admin:1'));
    assert.equal((await inst('k16-a')).data.count, 3);
    // Skip leaves the faulted event as it was.
    const boom = await route('k16-b', 'Explode');
    await rt.drain();
    await rt.release('kt-counter', 'k16-b', { mode: 'skip', actor: 'admin:1' });
    const after = await route('k16-b', 'Add', { n: 1 });
    await rt.drain();
    assert.equal((await event(boom)).result, 'faulted');
    assert.equal((await event(after)).result, 'accepted');
  });

  await t.test('K16 a timeout returns the event to pending and does not block other instances', async () => {
    const quick = make({ lockTimeoutMs: 150, stallAfter: 1 });
    await create('k16-wait');
    await create('k16-free');
    const holder = await other.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT * FROM kt_rows WHERE id = 1 FOR UPDATE');
      const waiting = await route('k16-wait', 'Lock', { row: 1 });
      const free = await route('k16-free', 'Add', { n: 1 });
      // One step only: the oldest pending event is the one that meets the
      // lock, so a retry still in backoff cannot turn this attempt into two.
      await quick.processNext();
      const w = await event(waiting);
      assert.equal(w.status, 'pending');
      assert.equal(w.attempts, 1);
      assert.equal(w.error.code, '55P03');
      assert.ok(w.retry_at);
      assert.equal((await inst('k16-wait')).flag, 'stalled');
      // The other instance keeps moving while the lock is held; its commit
      // may be retried past the notify lock, so wait for its outcome.
      await waitFor(async () => {
        await quick.drain();
        return (await event(free)).result === 'accepted';
      }, { label: 'the free instance\'s event to be accepted while the other is locked', timeoutMs: BUSY_MS });
      assert.equal((await event(free)).result, 'accepted', 'another instance was processed meanwhile');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const row = await waitFor(async () => {
      await quick.drain();
      const w = await inst('k16-wait');
      return w.flag === null ? w : null;
    }, { label: 'the stalled event\'s backoff to pass and its retry to succeed', timeoutMs: BUSY_MS });
    assert.equal(row.flag, null, 'success clears the stall');
    assert.equal(Number(row.version), 2);
  });

  await t.test('K16 a first event that times out or throws leaves only a flagged (none) row', async () => {
    const flag = (name, on) => pool.query(
      `INSERT INTO kt_flags VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET on_off = EXCLUDED.on_off`, [name, on]);
    const birth = defineMachine({
      name: 'kt-birth', version: 1,
      events: { Create: (p) => p || {}, Poke: (p) => p || {} },
      create: ['Create'],
      decode: (row) => ({ name: row.state, data: row.data }),
      async facts(tx) {
        const { rows: [f] } = await tx.query(
          `SELECT COALESCE((SELECT on_off FROM kt_flags WHERE name = 'birth-slow'), FALSE) AS slow,
                  COALESCE((SELECT on_off FROM kt_flags WHERE name = 'birth-boom'), FALSE) AS boom`);
        if (f.slow) await tx.query('SELECT pg_sleep(0.3)');
        return f;
      },
      authorize: { Create: () => ok(), Poke: () => ok() },
      transitions: {
        [NONE]: { Create: { to: (s, e, f) => { if (f.boom) throw new Error('born broken'); return { next: { name: 'alive', data: { pokes: 0 } } }; } } },
        alive: { Create: { ignore: 'exists' }, Poke: { to: (s) => ({ next: { name: 'alive', data: { pokes: s.data.pokes + 1 } } }) } },
      },
    });
    const born = (key) => inst(key, 'kt-birth');
    const add = (r, key, type) => r.append(birth, key, { type }, { requestKey: `${key}-${type}-${++seq}`, source: { kind: 'route' } });
    // Timeouts: the row exists only to carry the stall, and goes once it gets through.
    const slow = make({ machine: birth, statementTimeoutMs: 100, stallAfter: 1 });
    await flag('birth-slow', true);
    const created = await add(slow, 'b1', 'Create');
    // One step only, so a retry still in backoff cannot add a second attempt.
    await slow.processNext();
    assert.deepEqual([(await event(created)).status, (await event(created)).attempts], ['pending', 1]);
    assert.deepEqual([(await born('b1')).state, (await born('b1')).flag, Number((await born('b1')).version)], [NONE, 'stalled', 0]);
    await flag('birth-slow', false);
    await waitFor(async () => {
      await slow.drain();
      return (await event(created)).result === 'accepted';
    }, { label: 'the timed-out creation\'s backoff to pass and its retry to be accepted', timeoutMs: BUSY_MS });
    assert.deepEqual([(await born('b1')).state, (await born('b1')).flag, Number((await born('b1')).version)], ['alive', null, 1]);
    // A throw: faulted, later events held, and a retry creates it as if nothing happened.
    const r = make({ machine: birth });
    await flag('birth-boom', true);
    const boom = await add(r, 'b2', 'Create');
    const poke = await add(r, 'b2', 'Poke');
    await r.drain();
    assert.deepEqual([(await event(boom)).result, (await event(boom)).state_before], ['faulted', NONE]);
    assert.equal((await event(poke)).status, 'held');
    assert.deepEqual([(await born('b2')).state, (await born('b2')).flag], [NONE, 'faulted']);
    await flag('birth-boom', false);
    await r.release('kt-birth', 'b2', { mode: 'retry', actor: 'admin:1' });
    await r.drain();
    assert.deepEqual([(await event(boom)).result, (await event(poke)).result], ['accepted', 'accepted']);
    assert.deepEqual([(await born('b2')).state, (await born('b2')).data.pokes, Number((await born('b2')).version)], ['alive', 1, 2]);
  });

  await t.test('K15 a new instance is created once, even when an earlier event commits late', async () => {
    // Event A is appended in a caller's transaction that commits after event
    // B (both creating) is already being processed: the two slots hold
    // different events of one instance that has no row yet.
    const caller = await other.connect();
    const slot = make(PATIENT);
    const second = make({ pool: other, ...PATIENT });
    const open = await holdGate();
    try {
      await caller.query('BEGIN');
      const a = await rt.append(machine, 'k15-new', { type: 'Create', payload: { start: 1 } },
        { requestKey: 'k15-new-a', source: { kind: 'route' }, db: caller });
      const b = await route('k15-new', 'Create', { start: 2, gate: true });
      const first = slot.processNext();        // takes B (A is not visible yet) and is held in its facts
      await blocked(1, 'the slot creating the new instance to be held part way');
      await caller.query('COMMIT');
      const late = second.processNext();       // takes A, the head now
      await blocked(2, 'the slot with the earlier event to wait for the instance');
      await open();
      await Promise.all([first, late]);
      await rt.drain();
      const results = [(await event(a)).result, (await event(b)).result];
      assert.deepEqual(results.sort(), ['accepted', 'rejected'], 'one creation, the other refused');
      assert.equal(Number((await inst('k15-new')).version), 1, 'one transition, not two at version 1');
      assert.equal((await event(a)).reason, 'exists', 'A was applied after B, to the instance B created');
    } finally {
      await open();
      caller.release();
    }
  });

  await t.test('K1 a retry that waited behind its original replays it', async () => {
    // The same request twice: the copy appended in a caller's transaction
    // commits late, so it is picked while the original is being applied, and
    // waits for the instance. Its receipt lookup must see the original's.
    await create('k1-late');
    const caller = await other.connect();
    const slot = make(PATIENT);
    const second = make({ pool: other, ...PATIENT });
    const open = await holdGate();
    try {
      await caller.query('BEGIN');
      const copy = await rt.append(machine, 'k1-late', { type: 'Add', payload: { n: 1, gate: true } },
        { requestKey: 'k1-late-add', source: { kind: 'route' }, actor: 'user:1', db: caller });
      const original = await route('k1-late', 'Add', { n: 1, gate: true }, { requestKey: 'k1-late-add' });
      const first = slot.processNext();
      await blocked(1, 'the original to be held part way');
      await caller.query('COMMIT');
      const late = second.processNext();
      await blocked(2, 'the copy to wait behind it');
      await open();
      await Promise.all([first, late]);
      assert.equal((await event(original)).result, 'accepted');
      assert.deepEqual([(await event(copy)).result, (await event(copy)).emitted], ['replayed', { replayOf: original }]);
      assert.equal((await inst('k1-late')).data.count, 1, 'applied once');
    } finally {
      await open();
      caller.release();
    }
  });

  await t.test('K5 a transition locks only its own instance; a message to a locked instance does not wait', async () => {
    await create('k5-a');
    await create('k5-b');
    const holder = await other.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM wf_instances WHERE machine = 'kt-counter' AND key = 'k5-b' FOR UPDATE`);
      const send = await route('k5-a', 'Send', { to: 'k5-b', ns: [1] });
      const quick = make({ lockTimeoutMs: 150 });
      // The message waits on k5-b's lock and gives up at 150 ms, as it must;
      // the Send's own commit can still hit the server-wide notify lock and be
      // retried, so wait for its outcome rather than reading once.
      await waitFor(async () => {
        await quick.drain();
        return (await event(send)).result === 'accepted';
      }, { label: 'the message to the locked instance to be accepted while it stays locked', timeoutMs: BUSY_MS });
      assert.equal((await event(send)).result, 'accepted');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await rt.drain();
    assert.equal((await inst('k5-b')).data.count, 1);
  });

  await t.test('K10/K14 messages: appended with their cause, ordered, exactly once, rejections visible', async () => {
    await create('k10-a');
    await create('k10-b');
    const send = await route('k10-a', 'Send', { to: 'k10-b', ns: [1, 2, 0, 3] });
    await rt.drain();
    const sent = (await event(send)).emitted.messages.map((m) => m.eventId);
    const caused = (await inspect.instance(pool, 'kt-counter', 'k10-b')).events.filter((e) => e.causedBy === send).reverse();
    assert.deepEqual(caused.map((e) => e.id), sent, 'the cause lists what it emitted');
    assert.deepEqual(caused.map((e) => [e.type, e.result, e.reason]), [
      ['Add', 'accepted', null], ['Add', 'accepted', null], ['Add', 'rejected', 'not_positive'], ['Add', 'accepted', null],
    ]);
    assert.deepEqual((await inst('k10-b')).data.log, [1, 2, 3]);
    const first = caused[0];
    assert.equal(first.requestKey, `msg:${send}:0`);
    assert.deepEqual(first.source, { kind: 'message', from: { machine: 'kt-counter', key: 'k10-a', eventId: send } });
    assert.deepEqual(first.cause, { machine: 'kt-counter', key: 'k10-a', type: 'Send' }, 'the effect names its cause');
    // A duplicate delivery of the same message replays.
    const dup = await rt.append('kt-counter', 'k10-b', { type: 'Add', payload: { n: 1 } },
      { requestKey: `msg:${send}:0`, source: first.source, causedBy: send });
    await rt.drain();
    assert.equal((await event(dup)).result, 'replayed');
    assert.deepEqual((await inst('k10-b')).data.log, [1, 2, 3]);
  });

  await t.test('K6/K9 work: one item per key, results settle it, stale results are refused', async () => {
    await create('k6');
    await route('k6', 'Work', { workKey: 'w1' });
    await route('k6', 'Work', { workKey: 'w1' });
    await rt.drain();
    const { rows: items } = await pool.query(`SELECT * FROM wf_work WHERE key = 'k6'`);
    assert.equal(items.length, 1, 're-emitting a work key creates nothing');
    assert.equal(await rt.runServices(), 1);
    const reported = (await pool.query(`SELECT status FROM wf_work WHERE id = $1`, [items[0].id])).rows[0];
    assert.equal(reported.status, 'reported', 'the service reports, it does not settle');
    await rt.drain();
    const data = (await inst('k6')).data;
    assert.deepEqual(data.results, [['ok', 'w1', { echoed: 'w1', attempt: 1 }]]);
    assert.equal((await pool.query(`SELECT status FROM wf_work WHERE id = $1`, [items[0].id])).rows[0].status, 'settled');
    // A result for work the instance no longer expects fails its guard; the item still settles.
    await route('k6', 'Work', { workKey: 'w2', keys: ['w2', 'w3'] });
    await rt.drain();
    await rt.runServices();
    await rt.drain();
    const { rows: results } = await pool.query(
      `SELECT payload->>'workKey' AS key, result, reason FROM wf_events WHERE key = 'k6' AND type = 'WorkSucceeded' ORDER BY id`);
    const stale = results.find((r) => r.key === 'w3');
    assert.equal(stale.result, 'rejected');
    assert.equal(stale.reason, 'stale_result');
    assert.deepEqual((await pool.query(`SELECT DISTINCT status FROM wf_work WHERE key = 'k6'`)).rows, [{ status: 'settled' }]);
    // A forged result is refused: wrong source, or work that is not this instance's.
    const forged = await rt.append('kt-counter', 'k6', { type: 'WorkSucceeded', payload: { workId: items[0].id, kind: 'kt.echo', workKey: 'w2', attempt: 9 } },
      { requestKey: 'forged', source: { kind: 'route' } });
    const foreign = await rt.append('kt-counter', 'k1', { type: 'WorkSucceeded', payload: { workId: items[0].id, kind: 'kt.echo', workKey: 'w1', attempt: 1 } },
      { requestKey: 'foreign', source: { kind: 'service', workId: items[0].id, workKind: 'kt.echo', attempt: 1 } });
    await rt.drain();
    assert.equal((await event(forged)).reason, 'not_a_service_result');
    assert.equal((await event(foreign)).reason, 'unknown_work');
    // Terminal states still accept work results.
    await route('k6', 'Work', { workKey: 'w4' });
    await route('k6', 'Close');
    await rt.drain();
    await rt.runServices();
    await rt.drain();
    assert.equal((await inst('k6')).data.late, 'w4');
  });

  await t.test('K7 a lost lease reports nothing; the next claim resumes from the checkpoint', async () => {
    await create('k7');
    let release;
    const gate = new Promise((r) => { release = r; });
    const seen = [];
    handlers['k7-w'] = async (ctx) => {
      seen.push(ctx.resumeFrom);
      if (ctx.resumeFrom) return { resumed: ctx.resumeFrom };
      await ctx.checkpoint({ step: 'submitted' });
      await gate;
      await ctx.checkpoint({ step: 'done' }); // the claim is gone: throws
      return { finished: true };
    };
    await route('k7', 'Work', { workKey: 'k7-w' });
    await rt.drain();
    const run = rt.runServices();
    // Its checkpoint is the step it had done when its lease is taken away.
    await waitFor(async () => (await pool.query(
      `SELECT checkpoint->>'step' AS step FROM wf_work WHERE work_key = 'k7-w'`)).rows[0]?.step === 'submitted',
    { label: 'the handler to checkpoint its step', timeoutMs: BUSY_MS });
    await pool.query(`UPDATE wf_work SET lease_until = now() - interval '1 second' WHERE work_key = 'k7-w'`);
    release();
    await run;
    let item = (await pool.query(`SELECT * FROM wf_work WHERE work_key = 'k7-w'`)).rows[0];
    assert.equal(item.status, 'running', 'nothing was reported');
    assert.deepEqual(item.checkpoint, { step: 'submitted' });
    await rt.runServices();
    item = (await pool.query(`SELECT * FROM wf_work WHERE work_key = 'k7-w'`)).rows[0];
    assert.equal(item.status, 'reported');
    assert.equal(item.attempt_count, 2);
    assert.deepEqual(seen, [null, { step: 'submitted' }]);
    const attempts = (await pool.query(`SELECT outcome FROM wf_work_attempts WHERE work_id = $1 ORDER BY number`, [item.id])).rows;
    assert.deepEqual(attempts.map((a) => a.outcome), ['lost', 'succeeded']);
    await rt.drain();
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_events WHERE key = 'k7' AND type LIKE 'Work%ed'`)).rows[0].n, 1);
  });

  await t.test('K7 a stopping process reports work that finished anyway, and nothing for work that ended on the stop', async () => {
    // The stopping process's own pipeline slot may be part way into a pick
    // when the stop comes (a loaded suite). That pick can apply the result
    // the stop reported, so the item reads settled rather than reported:
    // either way the result was kept and the step was not run again. The
    // second round holds that pick until the result is in, so it takes that
    // order every time.
    for (const held of [false, true]) {
      const key = held ? 'k7s-held' : 'k7s';
      await create(key);
      let release;
      const gate = new Promise((r) => { release = r; });
      const started = new Set();
      // One finishes its step whatever the signal says (a deploy); one gives up on it.
      handlers[`${key}-done`] = async () => { started.add('done'); await gate; return { finished: true }; };
      handlers[`${key}-quit`] = async (ctx) => {
        if (ctx.attempt > 1) return { resumed: ctx.resumeFrom };
        started.add('quit');
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
        // The step it was in had done its part when the stop came: kept, under
        // the lease this process still holds, before it gives up.
        await ctx.checkpoint({ step: 'done before the stop' });
        throw ctx.signal.reason;
      };
      await route(key, 'Work', { keys: [`${key}-done`, `${key}-quit`], workKey: `${key}-done` });
      await rt.drain();
      // Held: the slot's picks wait while `picks` is set; it polls every 1 ms.
      let picks = null;
      let letPicksGo = () => {};
      let pickReached = () => {};
      const pickHeld = new Promise((resolve) => { pickReached = resolve; });
      const own = held ? new Pool({ connectionString: String(url), max: 4 }) : null;
      const wrapped = new WeakSet();
      const heldPool = held && new Proxy(own, {
        get(target, prop) {
          if (prop === 'connect') {
            return async () => {
              const c = await target.connect();
              if (!wrapped.has(c)) {
                wrapped.add(c);
                const query = c.query.bind(c);
                c.query = async (...a) => {
                  if (picks && typeof a[0] === 'string' && a[0].includes('WITH pick AS')) { pickReached(); await picks; }
                  return query(...a);
                };
              }
              return c;
            };
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const r = make({ slots: 1, ...(held ? { pool: heldPool, pollMs: 1 } : {}) });
      await r.start({ loops: true, slots: false });
      await waitFor(() => started.size >= 2, { label: 'both handlers to start', timeoutMs: BUSY_MS });
      if (held) {
        picks = new Promise((resolve) => { letPicksGo = resolve; });
        await pickHeld; // its slot is now in a pick
      }
      const stopped = r.stop();
      release();
      if (held) {
        await waitFor(async () => (await pool.query(
          'SELECT status FROM wf_work WHERE work_key = $1', [`${key}-done`])).rows[0].status !== 'running',
        { label: 'the finished result to be in before the held pick may apply it', timeoutMs: BUSY_MS });
        letPicksGo();
      }
      await stopped;
      if (held) {
        runtimes.splice(runtimes.indexOf(r), 1);
        await own.end();
      }
      const { rows: [done] } = await pool.query('SELECT id, status, attempt_count FROM wf_work WHERE work_key = $1', [`${key}-done`]);
      assert.ok(['reported', 'settled'].includes(done.status), `its result is kept (${done.status})`);
      if (held) assert.equal(done.status, 'settled', 'the stopping process\'s own slot applied it');
      assert.equal(done.attempt_count, 1, 'and it was not run again after the lease');
      const doneAttempts = (await pool.query('SELECT outcome FROM wf_work_attempts WHERE work_id = $1 ORDER BY number', [done.id])).rows;
      assert.deepEqual(doneAttempts.map((a) => a.outcome), ['succeeded']);
      const { rows: [quit] } = await pool.query(
        'SELECT status, checkpoint, lease_until <= now() AS given_up FROM wf_work WHERE work_key = $1', [`${key}-quit`]);
      assert.equal(quit.status, 'running', 'nothing reported; the next claim resumes it');
      assert.deepEqual(quit.checkpoint, { step: 'done before the stop' }, 'a stopping process still checkpoints under its lease');
      // The stopping process gave its lease up: the next process need not wait it out.
      assert.equal(quit.given_up, true, 'a stopped item\'s lease is given up at once');
      await rt.drain();
      assert.deepEqual((await inst(key)).data.results.map((x) => x.slice(0, 2)), [['ok', `${key}-done`]]);
      // The next claim finishes it, so no later test meets it.
      await rt.runServices();
      await rt.drain();
      assert.equal((await pool.query('SELECT status FROM wf_work WHERE work_key = $1', [`${key}-quit`])).rows[0].status, 'settled');
    }
  });

  await t.test('K7 a resumable item\'s lost attempts are not its tries; errors are, and lost ones are bounded', async (st) => {
    const resumable = { ...echo, resumable: true, maxLostAttempts: 3 };
    const passQuarterLease = leaseClock(st);
    const gone = (ctx) => new Promise((resolve, reject) => {
      if (ctx.signal.aborted) { reject(ctx.signal.reason); return; }
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
    });
    const r = make({ services: { 'kt.echo': resumable } });
    await create('k7r');
    const seen = [];
    handlers['k7r-w'] = async (ctx) => {
      seen.push({ attempt: ctx.attempt, lost: ctx.lostAttempts, resumeFrom: ctx.resumeFrom });
      await ctx.checkpoint({ step: ctx.attempt });
      // Its process goes (a restart): the lease lapses and the handler gives up on its signal.
      if (ctx.attempt <= 3) await gone(ctx);
      return { finished: ctx.attempt };
    };
    await route('k7r', 'Work', { workKey: 'k7r-w' });
    await rt.drain();
    // Its process stops (a release): the attempt says so, and the lease is
    // given up, as execute() does on a stop. A stop is not a death.
    const stopped = (workKey) => pool.query(
      `WITH w AS (UPDATE wf_work SET lease_until = now() - interval '1 second' WHERE work_key = $1 RETURNING claim_id)
       UPDATE wf_work_attempts SET outcome = 'lost', finished_at = now(), error = '{"code": "stopped"}'::jsonb
        WHERE id = (SELECT claim_id FROM w) AND outcome = 'running'`, [workKey]);
    for (let i = 0; i < 3; i++) {
      // As the service loop does: claim again until a slot is free and the item is due.
      await waitFor(() => { void r.runServices(); return seen.length >= i + 1; },
        { label: `k7r attempt ${i + 1} to start`, everyMs: 50, timeoutMs: BUSY_MS });
      // Its checkpoint is in before the attempt is taken from it.
      await waitFor(async () => (await pool.query(
        `SELECT checkpoint->>'step' AS step FROM wf_work WHERE work_key = 'k7r-w'`)).rows[0]?.step === String(i + 1),
      { label: `k7r attempt ${i + 1} to checkpoint its step`, timeoutMs: BUSY_MS });
      await stopped('k7r-w');
      await passQuarterLease('k7r-w');   // its handler hears it at its next renewal
    }
    // Three lost attempts and maxAttempts 2: a plain handler would be exhausted by now.
    await waitFor(async () => {
      await r.runServices();
      return (await pool.query(`SELECT status FROM wf_work WHERE work_key = 'k7r-w'`)).rows[0].status !== 'running';
    }, { label: 'k7r to report', timeoutMs: BUSY_MS });
    let item = (await pool.query(`SELECT * FROM wf_work WHERE work_key = 'k7r-w'`)).rows[0];
    assert.equal(item.status, 'reported');
    assert.equal(item.attempt_count, 4);
    assert.equal(item.lost_attempts, 3);
    assert.deepEqual(seen.map((x) => x.lost), [0, 1, 2, 3]);
    assert.deepEqual(seen.map((x) => x.resumeFrom), [null, { step: 1 }, { step: 2 }, { step: 3 }]);
    await rt.drain();
    assert.deepEqual((await inst('k7r')).data.results.map((x) => x.slice(0, 2)), [['ok', 'k7r-w']]);

    // A handler that keeps taking its process down is still bounded.
    await create('k7x');
    let tries = 0;
    handlers['k7x-w'] = async (ctx) => { tries += 1; await gone(ctx); };
    await route('k7x', 'Work', { workKey: 'k7x-w' });
    await rt.drain();
    for (let i = 0; i < 4; i++) {
      await waitFor(() => { void r.runServices(); return tries >= i + 1; },
        { label: `k7x attempt ${i + 1} to start`, everyMs: 50, timeoutMs: BUSY_MS });
      await stopped('k7x-w');
      await passQuarterLease('k7x-w');
    }
    await waitFor(async () => {
      await r.runServices();
      return (await pool.query(`SELECT status FROM wf_work WHERE work_key = 'k7x-w'`)).rows[0].status !== 'running';
    }, { label: 'k7x to run out of attempts', timeoutMs: BUSY_MS });
    await rt.drain();
    item = (await pool.query(`SELECT * FROM wf_work WHERE work_key = 'k7x-w'`)).rows[0];
    assert.equal(item.status, 'settled');
    assert.deepEqual((await inst('k7x')).data.results.map((x) => x.slice(0, 2)), [['exhausted', 'k7x-w']]);
  });

  await t.test('K7 a lease that lapses is recorded as such and ends nothing; a stop and a cancel say so otherwise', async (st) => {
    const passQuarterLease = leaseClock(st);
    const gone = (ctx) => new Promise((resolve, reject) => {
      if (ctx.signal.aborted) { reject(ctx.signal.reason); return; }
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
    });
    const r = make({ services: { 'kt.echo': { ...echo, resumable: true } } });
    // Its process dies (no stop recorded): the lease just lapses.
    const lapse = (workKey) => pool.query(
      `UPDATE wf_work SET lease_until = now() - interval '1 second' WHERE work_key = $1`, [workKey]);
    await create('k7q');
    let runs = 0;
    handlers['k7q-w'] = async (ctx) => { runs += 1; if (runs <= 3) await gone(ctx); return { ran: runs }; };
    await route('k7q', 'Work', { workKey: 'k7q-w' });
    await rt.drain();
    for (let i = 0; i < 3; i++) {
      await waitFor(() => { void r.runServices(); return runs >= i + 1; },
        { label: `k7q attempt ${i + 1} to start`, everyMs: 50, timeoutMs: BUSY_MS });
      await lapse('k7q-w');
      await passQuarterLease('k7q-w');   // its handler hears it at its next renewal
    }
    await waitFor(async () => {
      await r.runServices();
      return (await pool.query(`SELECT status FROM wf_work WHERE work_key = 'k7q-w'`)).rows[0].status === 'reported';
    }, { label: 'k7q to report', timeoutMs: BUSY_MS });
    await rt.drain();
    assert.equal(runs, 4, 'three lapses in a row, and it still runs');
    assert.deepEqual((await inst('k7q')).data.results.map((x) => x.slice(0, 2)), [['ok', 'k7q-w']]);
    const { rows } = await pool.query(
      `SELECT a.outcome, a.error->>'code' AS code FROM wf_work_attempts a JOIN wf_work w ON w.id = a.work_id
        WHERE w.work_key = 'k7q-w' ORDER BY a.number`);
    assert.deepEqual(rows.map((x) => [x.outcome, x.code]),
      [['lost', 'lapsed'], ['lost', 'lapsed'], ['lost', 'lapsed'], ['succeeded', null]]);
    // What the metrics report: the most lapses of one item in the hour.
    const h = await inspect.health(pool, { limits: new Map([['kt.echo', 4]]), versions: new Map([['kt-counter', 1]]) });
    assert.ok(h.lapsedMostLastHour >= 3);
  });

  await t.test('K7 a process that cannot renew its lease stops the handler before the lease lapses', async (st) => {
    let failRenew = false;
    const flaky = {
      connect: () => pool.connect(),
      query: (text, ...rest) => (failRenew && /SET lease_until = now\(\) \+/.test(text)
        ? Promise.reject(Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }))
        : pool.query(text, ...rest)),
    };
    const r = make({ pool: flaky });
    await create('k7f');
    const started = deferred();
    let aborted = false;
    handlers['k7f-w'] = (ctx) => new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => { aborted = true; reject(ctx.signal.reason); }, { once: true });
      started.resolve();
    });
    await route('k7f', 'Work', { workKey: 'k7f-w' });
    await rt.drain();
    const passQuarterLease = leaseClock(st);
    const running = r.runServices();
    await within(started.promise, BUSY_MS, 'the handler to start');
    // A renewal that lands is a later lease than the one the claim wrote.
    const firstUntil = (await pool.query(
      `SELECT lease_until FROM wf_work WHERE work_key = 'k7f-w'`)).rows[0].lease_until;
    await passQuarterLease('k7f-w');
    await waitFor(async () => {
      const { rows: [{ lease_until: current }] } = await pool.query(
        `SELECT lease_until FROM wf_work WHERE work_key = 'k7f-w'`);
      return current && new Date(current).getTime() > new Date(firstUntil).getTime();
    }, { label: 'a lease renewal to land before renewing fails', timeoutMs: BUSY_MS });
    failRenew = true;
    // Three quarters of the lease that renewal wrote; the fourth would end it.
    for (let i = 0; i < 3 && !aborted; i++) await passQuarterLease('k7f-w');
    assert.ok(aborted, 'stopped by its own process');
    await running;
    // Read after the handler stopped: every later renewal was refused, so the
    // row holds the last lease that landed, not one still in flight.
    const { rows: [{ live }] } = await pool.query(
      `SELECT lease_until > now() AS live FROM wf_work WHERE work_key = 'k7f-w'`);
    assert.equal(live, true, 'before another process could claim it');
    failRenew = false;
    // Its item is the next claim's (the attempt reported nothing).
    handlers['k7f-w'] = async () => ({ done: true });
    await pool.query(`UPDATE wf_work SET lease_until = now() - interval '1 second' WHERE work_key = 'k7f-w'`);
    await rt.runServices();
    await rt.drain();
    assert.deepEqual((await inst('k7f')).data.results.map((x) => x.slice(0, 2)), [['ok', 'k7f-w']]);
  });

  await t.test('K7 a checkpoint that lands while renewals fail extends the lease: the item is never claimable while its handler runs', async (st) => {
    // Review of #5545 (P2): a checkpoint reset the renewal clock without
    // extending the lease, so with renewals failing and checkpoints landing
    // the lease ran out under a live handler and another process claimed it.
    let failRenew = false;
    const flaky = {
      connect: () => pool.connect(),
      query: (text, ...rest) => (failRenew && /^UPDATE wf_work SET lease_until = now\(\)/.test(text)
        ? Promise.reject(Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }))
        : pool.query(text, ...rest)),
    };
    const r = make({ pool: flaky });
    await create('k7cp');
    const started = deferred();
    const finished = deferred();
    handlers['k7cp-w'] = (ctx) => { started.resolve(ctx); return finished.promise; };
    await route('k7cp', 'Work', { workKey: 'k7cp-w' });
    await rt.drain();
    const passQuarterLease = leaseClock(st);
    failRenew = true;
    const running = r.runServices();
    let checks = 0;
    const look = async () => {
      const { rows: [w] } = await pool.query(
        `SELECT status, lease_until > now() AS live FROM wf_work WHERE work_key = 'k7cp-w'`);
      assert.equal(w.status, 'running');
      assert.equal(w.live, true, 'the lease holds while its handler runs');
      checks += 1;
    };
    try {
      const ctx = await within(started.promise, BUSY_MS, 'the handler to start');
      // Work spanning three leases, a checkpoint each quarter of one.
      for (let step = 1; step <= 12; step++) {
        await passQuarterLease('k7cp-w');
        await look();
        await ctx.checkpoint({ step });
        await look();
      }
    } finally {
      finished.resolve({ done: true });
    }
    await running;
    failRenew = false;
    assert.ok(checks > 20, `watched it run (${checks} looks)`);
    await rt.drain();
    assert.deepEqual((await inst('k7cp')).data.results.map((x) => x.slice(0, 2)), [['ok', 'k7cp-w']]);
  });

  await t.test('K7 a work item that continues an earlier one starts from its checkpoint', async () => {
    await create('k7c');
    const seen = new Map();
    handlers['k7c-1'] = async (ctx) => {
      await ctx.checkpoint({ closed: true, commented: true });
      throw Object.assign(new Error('after the comment'), { permanent: true });
    };
    handlers['k7c-2'] = handlers['k7c-3'] = async (ctx) => { seen.set(ctx.key, ctx.resumeFrom); return { done: true }; };
    await route('k7c', 'Work', { workKey: 'k7c-1' });
    await rt.drain();
    await rt.runServices();
    await rt.drain();
    await route('k7c', 'Work', { workKey: 'k7c-2', continues: 'k7c-1' });
    await route('k7c', 'Work', { workKey: 'k7c-3' });
    await rt.drain();
    await rt.runServices();
    assert.deepEqual(seen.get('k7c-2'), { closed: true, commented: true }, 'the continuing item resumes');
    assert.equal(seen.get('k7c-3'), null, 'an item that names nothing starts fresh');
  });

  await t.test('K18 cancelled work never reports: a queued item never runs, a running one aborts', async (st) => {
    await create('k18');
    let started;
    const running = new Promise((r) => { started = r; });
    let aborted = false;
    handlers['k18-run'] = async (ctx) => {
      started();
      // Runs until its signal aborts: the cancel, not a poll, ends it.
      await new Promise((resolve) => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener('abort', resolve, { once: true });
      });
      aborted = true;
      return { late: true };
    };
    await route('k18', 'Work', { workKey: 'k18-run' });
    await rt.drain();
    const passQuarterLease = leaseClock(st);
    const run = rt.runServices();
    await running;
    await route('k18', 'Work', { workKey: 'k18-q' });
    const cancel = await route('k18', 'Cancel', { keys: ['k18-run', 'k18-q', 'k18-none'] });
    await rt.drain();
    await passQuarterLease('k18-run');   // the handler hears it at its next renewal
    await within(run, BUSY_MS, 'the cancelled handler');
    assert.ok(aborted, 'the running handler saw its signal abort');
    const items = (await pool.query(
      `SELECT work_key, status, result, claim_id, attempt_count FROM wf_work WHERE key = 'k18' ORDER BY work_key`)).rows;
    assert.deepEqual(items.map((w) => [w.work_key, w.status, w.result, w.claim_id, w.attempt_count]),
      [['k18-q', 'settled', { cancelled: true }, null, 0], ['k18-run', 'settled', { cancelled: true }, null, 1]]);
    assert.equal(await rt.runServices(), 0, 'nothing is left to claim');
    await rt.drain();
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_events WHERE key = 'k18' AND type LIKE 'Work%ed'`)).rows[0].n, 0);
    const attempt = (await pool.query(
      `SELECT a.outcome, a.error FROM wf_work_attempts a JOIN wf_work w ON w.id = a.work_id WHERE w.work_key = 'k18-run'`)).rows;
    assert.deepEqual(attempt, [{ outcome: 'lost', error: { message: 'work cancelled', code: 'cancelled' } }]);
    const emitted = (await event(cancel)).emitted.cancelled;
    assert.deepEqual(emitted.map((c) => [c.key, c.id !== null]), [['k18-run', true], ['k18-q', true], ['k18-none', false]],
      'the event records what it cancelled; an unknown key cancels nothing');
  });

  await t.test('K19 cancelling an item that already reported makes its result stale', async () => {
    await create('k19');
    let release;
    const gate = new Promise((r) => { release = r; });
    let started;
    const running = new Promise((r) => { started = r; });
    handlers['k19-w'] = async () => { started(); await gate; return { built: true }; };
    await route('k19', 'Work', { workKey: 'k19-w' });
    await rt.drain();
    const run = rt.runServices();
    await running;
    // The cancel is appended before the result, and applied after it reported.
    await route('k19', 'Cancel', { keys: ['k19-w'] });
    release();
    await run;
    assert.equal((await pool.query(`SELECT status FROM wf_work WHERE work_key = 'k19-w'`)).rows[0].status, 'reported');
    await rt.drain();
    const result = (await pool.query(
      `SELECT result, reason FROM wf_events WHERE key = 'k19' AND type = 'WorkSucceeded'`)).rows;
    assert.deepEqual(result, [{ result: 'rejected', reason: 'work_cancelled' }]);
    const item = (await pool.query(`SELECT status, result FROM wf_work WHERE work_key = 'k19-w'`)).rows[0];
    assert.deepEqual([item.status, item.result], ['settled', { outcome: 'succeeded', value: { built: true }, cancelled: true }]);
    assert.deepEqual((await inst('k19')).data.results, [], 'the machine never saw the result');
  });

  await t.test('K8/K13 retries are bounded and reported; accepted work runs with admission off', async () => {
    await create('k8');
    await route('k8', 'Work', { workKey: 'k8-fail', mode: 'fail' });
    await route('k8', 'Work', { workKey: 'k8-bad', keys: ['k8-bad'], mode: 'permanent' });
    await rt.drain();
    await pool.query(`UPDATE kt_flags SET on_off = FALSE WHERE name = 'admission'`);
    await rt.runServices();
    await rt.runServices();
    await rt.drain();
    await pool.query(`UPDATE kt_flags SET on_off = TRUE WHERE name = 'admission'`);
    const results = (await inst('k8')).data.results;
    assert.deepEqual(results.map((r) => r.slice(0, 2)).sort(), [['exhausted', 'k8-fail'], ['failed', 'k8-bad']]);
    assert.deepEqual(results.find((r) => r[0] === 'exhausted')[2], 2, 'maxAttempts');
    const problems = await inspect.problems(pool);
    assert.ok(problems.work.some((w) => w.workKey === 'k8-fail'), 'exhausted work is a problem');
  });

  // Proposal 4913's checks run, 20 Oct 2026: its result held a string cut in
  // the middle of an emoji, PostgreSQL refused the report ("invalid input
  // syntax for type json"), and every attempt sat running until its lease
  // lapsed, four times over, so its checks never finished.
  await t.test('K6 a result or checkpoint holding a lone surrogate or a NUL is stored, each as U+FFFD', async () => {
    await create('kj');
    const cut = '🍳 Recipes'.slice(0, 1);   // the high half of the emoji alone
    handlers['kj-w'] = async (ctx) => {
      await ctx.checkpoint({ seen: `${cut}|\udc00|a\u0000b` });
      return { reason: `expected ${cut}`, out: 'a\u0000b', [`k${cut}`]: 'pair 😀 kept' };
    };
    await route('kj', 'Work', { workKey: 'kj-w' });
    await rt.drain();
    await rt.runServices();
    const { rows: [item] } = await pool.query(`SELECT status, checkpoint FROM wf_work WHERE work_key = 'kj-w'`);
    assert.equal(item.status, 'reported', 'the report was written, not left running until its lease lapsed');
    assert.deepEqual(item.checkpoint, { seen: '�|�|a�b' });
    await rt.drain();
    assert.deepEqual((await inst('kj')).data.results,
      [['ok', 'kj-w', { reason: 'expected �', out: 'a�b', 'k�': 'pair 😀 kept' }]]);
  });

  await t.test('K8 a report the database refuses is the attempt\'s failure, not a lease left to lapse', async () => {
    await create('kr');
    // A refusal of what the report holds: a data exception, as the json
    // refusal was.
    await pool.query(`
      CREATE FUNCTION kt_refuse_report() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.type = 'WorkSucceeded' AND NEW.payload->'result'->>'refuse' = 'yes' THEN
          RAISE EXCEPTION 'refused for what it holds' USING ERRCODE = '22P02';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER kt_refuse_report BEFORE INSERT ON wf_events FOR EACH ROW EXECUTE FUNCTION kt_refuse_report();`);
    try {
      let runs = 0;
      handlers['kr-w'] = async () => { runs += 1; return { refuse: 'yes' }; };
      await route('kr', 'Work', { workKey: 'kr-w' });
      await rt.drain();
      await rt.runServices();
      const { rows: [item] } = await pool.query(
        `SELECT status, last_error, lease_until FROM wf_work WHERE work_key = 'kr-w'`);
      assert.equal(item.status, 'reported');
      assert.equal(item.lease_until, null, 'the claim was given up under it');
      assert.deepEqual(item.last_error, { message: 'refused for what it holds', code: '22P02' });
      const { rows: attempts } = await pool.query(
        `SELECT a.outcome, a.error->>'code' AS code FROM wf_work_attempts a JOIN wf_work w ON w.id = a.work_id
          WHERE w.work_key = 'kr-w' ORDER BY a.number`);
      assert.deepEqual(attempts.map((a) => [a.outcome, a.code]), [['failed', '22P02']],
        'one attempt, failed with the refusal: a refused value is refused every time');
      await rt.drain();
      assert.deepEqual((await inst('kr')).data.results, [['failed', 'kr-w', 'refused for what it holds']]);
      assert.equal(runs, 1);
    } finally {
      await pool.query('DROP TRIGGER kt_refuse_report ON wf_events; DROP FUNCTION kt_refuse_report()');
    }
  });

  await t.test('K11 a timer fires once per version, from any number of loops', async () => {
    await create('k11');
    await route('k11', 'Arm', { ms: -1000 });
    await rt.drain();
    const armed = await inst('k11');
    assert.ok(armed.deadline_at);
    const second = make({ pool: other });
    const fired = await Promise.all([rt.fireTimers(), second.fireTimers(), rt.fireTimers()]);
    assert.equal(fired.reduce((a, b) => a + b, 0), 1);
    const { rows: [tick] } = await pool.query(`SELECT * FROM wf_events WHERE key = 'k11' AND type = 'Tick'`);
    assert.equal(tick.request_key, `timer:${armed.deadline_version}`);
    assert.equal(tick.source.kind, 'timer');
    const dup = await rt.append('kt-counter', 'k11', { type: 'Tick', payload: tick.payload },
      { requestKey: tick.request_key, source: tick.source, actor: 'timer' });
    await rt.drain();
    assert.equal((await event(dup)).result, 'replayed');
    const after = await inst('k11');
    assert.equal(after.data.ticks, 1);
    assert.equal(after.deadline_at, null);
    // A deadline in the future does not fire.
    await route('k11', 'Arm', { ms: 60000 });
    await rt.drain();
    assert.equal(await rt.fireTimers(), 0);
  });

  await t.test('K11 a deadline set earlier than the timer loop\'s wake-up wakes it, not the fallback', async () => {
    // Count the loop's completed reads of the nearest deadline: the loop
    // sleeps right after one, a minute away, until a deadline announces.
    let looked = 0;
    const watching = {
      connect: () => pool.connect(),
      query: (text, ...rest) => {
        const reading = pool.query(text, ...rest);
        if (typeof text === 'string' && text.includes('min(deadline_at)')) reading.then(() => { looked += 1; }, () => {});
        return reading;
      },
    };
    const r = make({ pollMs: 60000, pool: watching });
    await r.start({ loops: true });
    try {
      await route('k11-wake', 'Create');
      await waitFor(() => looked >= 1, {
        label: 'the timer loop to look at the nearest deadline and go back to sleep', timeoutMs: BUSY_MS,
      });
      const started = Date.now();
      await route('k11-wake', 'Arm', { ms: 700 });
      await waitFor(async () => (await inst('k11-wake'))?.data?.ticks, {
        label: 'the timer to fire from its own announcement, not the 60 s fallback', timeoutMs: BUSY_MS,
      });
      assert.ok(Date.now() - started >= 600, 'not before it was due');
    } finally {
      await r.stop();
    }
  });

  await t.test('K15 serial per instance, concurrent across instances and processes', async () => {
    const a = make({ slots: 4 });
    const b = make({ pool: other, slots: 4 });
    const keys = Array.from({ length: 6 }, (_, i) => `k15-${i}`);
    // Each key is probed through a row lock the applying slot holds: a second
    // slot applying the same key at the same time gets no row, so an overlap
    // is counted. A slot woken by the instance lock takes it, because the two
    // locks are released together at commit.
    for (const key of keys) await pool.query('INSERT INTO kt_busy (key) VALUES ($1)', [key]);
    for (const key of keys) await route(key, 'Create');
    for (let i = 0; i < 6; i++) for (const key of keys) await route(key, 'Add', { n: i + 1, sleepMs: 10 });
    await a.start({ loops: true });
    await b.start({ loops: true });
    // A drain that runs out of time says what held it (an event in backoff,
    // or an instance a fault or a stall flagged), not just that it did.
    const leftRows = async () => (await pool.query(
      `SELECT e.key, e.type, e.attempts, e.retry_at, e.error, i.flag, i.flag_detail FROM wf_events e
         LEFT JOIN wf_instances i ON i.machine = e.machine AND i.key = e.key
        WHERE e.key LIKE 'k15-%' AND e.status <> 'processed' ORDER BY e.id`)).rows;
    await waitFor(async () => !(await leftRows()).length, {
      label: 'the events to drain', timeoutMs: 30000, everyMs: 50,
      detail: async () => {
        const left = await leftRows();
        return `${left.length} left, first: ${JSON.stringify(left.slice(0, 3))}`;
      },
    });
    await a.stop();
    await b.stop();
    for (const key of keys) {
      const row = await inst(key);
      assert.deepEqual(row.data.log, [1, 2, 3, 4, 5, 6], `${key}: applied in stream order`);
      assert.equal(row.data.overlaps, 0, `${key}: never processed by two slots at once`);
      assert.equal(Number(row.version), 7, `${key}: Create plus six Adds, one version each`);
      const accepted = (await pool.query(
        `SELECT version_after FROM wf_events WHERE machine = 'kt-counter' AND key = $1 AND result = 'accepted' ORDER BY id`,
        [key])).rows.map((e) => Number(e.version_after));
      assert.deepEqual(accepted, [1, 2, 3, 4, 5, 6, 7], `${key}: every accepted event its own version`);
    }
    const { rows } = await pool.query(
      `SELECT DISTINCT machine_version FROM wf_events WHERE key LIKE 'k15-%'`);
    assert.deepEqual(rows, [{ machine_version: 1 }]);
  });

  await t.test('K15 probe: a real overlap is counted, a lock handover is not', async () => {
    // The detector is not vacuous: a slot applying a key while another holds
    // its kt_busy row is an overlap, and the transition counts it.
    await create('k15-probe');
    await pool.query(`INSERT INTO kt_busy (key) VALUES ('k15-probe')`);
    const holder = await other.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM kt_busy WHERE key = 'k15-probe' FOR UPDATE`);
      await route('k15-probe', 'Add', { n: 1 });
      await rt.drain();
      assert.equal((await inst('k15-probe')).data.overlaps, 1,
        'a second slot applying the same key at the same time is an overlap');
    } finally {
      await holder.query('ROLLBACK');
    }

    // The handover that used to flake: the slot wakes from the instance lock
    // the moment the holder commits, which is the moment its probe's row is
    // free too. With an advisory xact lock the old probe could still be held
    // here, and report an overlap that never happened.
    await create('k15-hand');
    await pool.query(`INSERT INTO kt_busy (key) VALUES ('k15-hand')`);
    try {
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid()::int AS pid');
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM wf_instances WHERE machine = 'kt-counter' AND key = 'k15-hand' FOR UPDATE`);
      await holder.query(`SELECT 1 FROM kt_busy WHERE key = 'k15-hand' FOR UPDATE`);
      const id = await route('k15-hand', 'Add', { n: 1 });
      // A lock budget long enough that the wait for the block below cannot
      // turn into a retry of its own on a loaded machine.
      const patient = make({ lockTimeoutMs: 15000, statementTimeoutMs: 15000 });
      const processing = patient.processNext();
      await waitFor(async () => (await pool.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`, [pid]
      )).rows.length > 0, { label: 'the slot to be blocked by the held instance and probe locks', timeoutMs: BUSY_MS });
      await holder.query('COMMIT');
      await processing;
      assert.equal((await event(id)).result, 'accepted');
      assert.equal((await inst('k15-hand')).data.overlaps, 0,
        'a wake-up from the instance lock is not a second slot working on the same key');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
  });

  await t.test('K20 a kind\'s concurrency holds across processes, a draining one\'s work included', async () => {
    let now = 0;
    let most = 0;
    const gate = [];
    const limited = { ...echo, concurrency: 2 };
    const a = make({ services: { 'kt.echo': limited } });
    const b = make({ pool: other, services: { 'kt.echo': limited } });
    await create('k20');
    const keys = Array.from({ length: 6 }, (_, i) => `k20-${i}`);
    for (const key of keys) {
      handlers[key] = () => new Promise((resolve) => {
        now += 1; most = Math.max(most, now);
        gate.push(() => { now -= 1; resolve({ done: key }); });
      });
    }
    await route('k20', 'Work', { keys, workKey: keys[0] });
    await rt.drain();
    await a.start({ loops: true });
    await b.start({ loops: true });
    // One process quiesces with its items running (a release's drain): they still count.
    await waitFor(() => gate.length === 2, { label: 'both processes to have an item running', timeoutMs: BUSY_MS });
    await a.quiesce();
    // The other process looks for room now, while two run: its own loop may
    // next look only once one of them has ended. If that loop is claiming at
    // this moment this look is skipped, so its claim is let finish too.
    assert.equal(await within(b.runServices(), BUSY_MS, 'a look for room at the limit'), 0, 'no third item is claimed');
    await pool.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [CLAIM_LOCKS, 'kt.echo']);
    let done = 0;
    while (done < keys.length) {
      // Each step waits for the next item to be running, then looks at what
      // the database says while it is: a sleeping step would sample nothing.
      await waitFor(() => gate.length > 0, { label: 'the next item to be running', timeoutMs: BUSY_MS });
      const running = (await pool.query(
        `SELECT count(*)::int AS n FROM wf_work WHERE key = 'k20' AND status = 'running' AND lease_until > now()`)).rows[0].n;
      assert.ok(running <= 2, `at most two running across both processes (saw ${running})`);
      gate.shift()();
      done += 1;
    }
    assert.equal(most, 2, 'two at once, never more');
    await a.stop();
    await b.stop();
  });

  await t.test('K20 a kind at its limit costs no claims until an item of it ends, then is claimed at once', async () => {
    let claims = 0;
    const counting = {
      query: (...args) => pool.query(...args),
      async connect() {
        const client = await pool.connect();
        const query = client.query.bind(client);
        client.query = (text, ...rest) => {
          if (typeof text === 'string' && text.includes('pg_try_advisory_xact_lock($1, hashtext($2))')) claims += 1;
          return query(text, ...rest);
        };
        return client;
      },
    };
    const gates = new Map();
    const single = { ...echo, concurrency: 1 };
    const r = make({ pool: counting, services: { 'kt.echo': single }, pollMs: 30000 });
    await create('k20f');
    const keys = ['k20f-0', 'k20f-1', 'k20f-2'];
    for (const key of keys) handlers[key] = () => new Promise((resolve) => gates.set(key, () => resolve({ done: key })));
    await route('k20f', 'Work', { keys, workKey: keys[0] });
    await rt.drain();
    await r.start({ loops: true });
    try {
      await waitFor(() => gates.size >= 1, { label: 'the first item to run', timeoutMs: BUSY_MS });
      // The kind is full the moment its one item runs, so no claim follows:
      // the count is taken here, and watched over the window below.
      const before = claims;
      // fixed wait: the claim count is measured over this window
      await sleep(1500);
      assert.ok(claims - before <= 1, `a full kind is left alone (claimed ${claims - before} times in 1.5 s)`);
      const first = [...gates.keys()][0];
      gates.get(first)();
      await waitFor(() => gates.size >= 2, {
        label: 'the next item to be claimed as soon as one ends', timeoutMs: BUSY_MS,
      });
    } finally {
      for (const g of gates.values()) g();
      await r.stop();
    }
    // What it left (a stop gives the leases up) finishes, so no later test meets it.
    for (const key of keys) handlers[key] = async () => ({ done: key });
    await waitFor(async () => {
      await rt.runServices();
      return (await pool.query(
        `SELECT count(*)::int AS n FROM wf_work WHERE key = 'k20f' AND status IN ('queued', 'running')`)).rows[0].n === 0;
    }, { label: 'the items it left to finish', timeoutMs: BUSY_MS });
    await rt.drain();
  });

  await t.test('K20 a claim never waits on another process claiming the same kind; the purge runs in one process', async () => {
    const r = make();
    await create('k20l');
    await route('k20l', 'Work', { workKey: 'k20l-w' });
    await rt.drain();
    const holder = await other.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [CLAIM_LOCKS, 'kt.echo']);
      const started = Date.now();
      assert.equal(await r.runServices(), 0, 'the kind is skipped while another process claims it');
      assert.ok(Date.now() - started < 1500, 'without waiting for its lock');
      await holder.query('SELECT pg_advisory_xact_lock($1, 0)', [PURGE_LOCK]);
      assert.equal(await r.purge(), false, 'a purge under way elsewhere is not run twice');
      await holder.query('COMMIT');
      assert.equal(await r.runServices(), 1);
      assert.equal(await r.purge(), true);
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
    await rt.drain();
  });

  await t.test('K15 a process never applies events to an instance a newer version wrote', async () => {
    const v2 = counter({ version: 2 });
    const newer = make({ machine: v2 });
    await create('k15-v');
    await newer.append(v2, 'k15-v', { type: 'Add', payload: { n: 1 } }, { requestKey: 'v2-1', source: { kind: 'route' } });
    await newer.drain();
    assert.equal((await inst('k15-v')).machine_version, 2);
    const pending = await route('k15-v', 'Add', { n: 1 });
    assert.equal(await rt.drain(), 0, 'the old version leaves it pending');
    assert.equal((await event(pending)).status, 'pending');
    await newer.drain();
    assert.equal((await event(pending)).result, 'accepted');
  });
  await t.test('K15 a process never runs the work of an instance a newer version wrote', async () => {
    const v2 = counter({ version: 2 });
    const newer = make({ machine: v2 });
    await create('k15-w');
    // The newer version asks for work: the older process must not run it with its code.
    await newer.append(v2, 'k15-w', { type: 'Work', payload: { workKey: 'w15' } }, { requestKey: 'v2-w', source: { kind: 'route' } });
    await newer.drain();
    assert.equal((await inst('k15-w')).machine_version, 2);
    assert.equal(await rt.runServices(), 0, 'the old version leaves it queued');
    const { rows: [queued] } = await pool.query(`SELECT status, attempt_count FROM wf_work WHERE key = 'k15-w'`);
    assert.deepEqual({ ...queued }, { status: 'queued', attempt_count: 0 });
    assert.ok(await newer.runServices() > 0, 'a process that runs that version takes it');
    await newer.drain();
    assert.deepEqual((await inst('k15-w')).data.results.map((r) => r.slice(0, 2)), [['ok', 'w15']]);
  });

  await t.test('K12/K15 only the pipeline writes machine state and owned columns', async () => {
    await create('k12');
    await assert.rejects(pool.query(`UPDATE wf_instances SET state = 'closed' WHERE key = 'k12'`), /WF_OWNERSHIP_VIOLATION/);
    await assert.rejects(pool.query(`DELETE FROM wf_instances WHERE key = 'k12'`), /WF_OWNERSHIP_VIOLATION/);
    await assert.rejects(pool.query(`INSERT INTO wf_receipts (machine, key, request_key, payload_hash, outcome, event_id) VALUES ('kt-counter', 'k12', 'x', 'h', '{}', 1)`), /WF_OWNERSHIP_VIOLATION/);
    await assert.rejects(pool.query(`UPDATE wf_events SET result = 'accepted' WHERE key = 'k12'`), /WF_OWNERSHIP_VIOLATION/);
    await assert.rejects(pool.query(
      `INSERT INTO wf_events (machine, key, type, source, request_key, status, result) VALUES ('kt-counter', 'k12', 'Add', '{}', 'y', 'processed', 'accepted')`),
    /WF_OWNERSHIP_VIOLATION/, 'nobody appends an already-processed event');
    // Owned legacy columns: the projection may write them, nothing else may.
    assert.equal((await pool.query(`SELECT status FROM kt_legacy WHERE key = 'k12'`)).rows[0].status, 'active:0');
    await assert.rejects(pool.query(`UPDATE kt_legacy SET status = 'x' WHERE key = 'k12'`), /WF_OWNERSHIP_VIOLATION: kt_legacy.status/);
    await assert.rejects(pool.query(`UPDATE kt_legacy SET payload = payload || '{"appliedAt": 99}' WHERE key = 'k12'`), /kt_legacy.payload.appliedAt/);
    await pool.query(`UPDATE kt_legacy SET note = 'fine', payload = payload || '{"other": 1}' WHERE key = 'k12'`);
    await pool.query(`INSERT INTO kt_legacy (key, status) VALUES ('free:1', 'a')`);
    await pool.query(`UPDATE kt_legacy SET status = 'b' WHERE key = 'free:1'`); // outside the WHEN clause
    // There is no mode that lets such a write through.
    await pool.query(`INSERT INTO wf_settings (key, value) VALUES ('ownership_mode', 'log')`);
    try {
      await assert.rejects(pool.query(`UPDATE kt_legacy SET status = 'x' WHERE key = 'k12'`), /WF_OWNERSHIP_VIOLATION: kt_legacy.status/);
    } finally {
      await pool.query(`DELETE FROM wf_settings WHERE key = 'ownership_mode'`);
    }
    assert.deepEqual(Object.keys(await inspect.problems(pool)).sort(), ['flagged', 'overdueDeadlines', 'pendingOldestSeconds', 'unclaimed', 'waiting', 'work']);
  });

  await t.test('K17 appendAndWait answers with the outcome, or pending within its budget', async () => {
    await create('k17');
    const waiting = await rt.appendAndWait(machine, 'k17', { type: 'Add', payload: { n: 1 } },
      { requestKey: 'k17-a', source: { kind: 'route' }, actor: 'user:1', waitMs: 150 });
    assert.equal(waiting.status, 'pending');
    assert.equal(waiting.requestKey, 'k17-a');
    await rt.drain();
    assert.equal((await event(waiting.eventId)).result, 'accepted');
    // State moves on; the replay below still answers with the original reply.
    await route('k17', 'Add', { n: 5 });
    await rt.drain();
    const r = make({ slots: 1 });
    await r.start({ loops: true });
    const replay = await r.appendAndWait(machine, 'k17', { type: 'Add', payload: { n: 1 } },
      { requestKey: 'k17-a', source: { kind: 'route' }, actor: 'user:1', waitMs: BUSY_MS });
    assert.equal(replay.status, 'replayed');
    assert.equal(replay.version, 2);
    assert.deepEqual(replay.reply, { count: 1, projected: 'active:1' }, 'the reply recorded with the receipt');
    assert.equal((await inst('k17')).data.count, 6);
    const started = Date.now();
    const fresh = await r.appendAndWait(machine, 'k17', { type: 'Add', payload: { n: 0 } },
      { requestKey: 'k17-b', source: { kind: 'route' }, actor: 'user:1', waitMs: BUSY_MS });
    assert.deepEqual([fresh.status, fresh.reason], ['rejected', 'not_positive']);
    assert.ok(Date.now() - started < BUSY_MS, 'answered by notification, not by the budget');
    await r.stop();
  });

  await t.test('K17 an event its caller gave up on is refused, never applied later; one being decided keeps its answer', async () => {
    await create('k17r');
    const waiting = await rt.appendAndWait(machine, 'k17r', { type: 'Add', payload: { n: 2 } },
      { requestKey: 'k17r-a', source: { kind: 'route' }, actor: 'user:1', waitMs: 100 });
    assert.equal(waiting.status, 'pending');
    const refused = await rt.refuseIfPending(waiting.eventId, 'expired');
    assert.deepEqual([refused.status, refused.reason], ['rejected', 'expired']);
    await rt.drain();
    assert.equal((await inst('k17r')).data.count, 0, 'never applied after it was refused');
    // The same key may be asked again: a refusal writes no receipt.
    await route('k17r', 'Add', { n: 2 }, { requestKey: 'k17r-a' });
    await rt.drain();
    assert.equal((await inst('k17r')).data.count, 2);

    // A slot deciding it at that moment holds its row: the refusal waits, and
    // finds it decided.
    const slow = await rt.appendAndWait(machine, 'k17r', { type: 'Add', payload: { n: 3, gate: true } },
      { requestKey: 'k17r-b', source: { kind: 'route' }, actor: 'user:1', waitMs: 50 });
    assert.equal(slow.status, 'pending');
    const open = await holdGate();
    let answer;
    try {
      const deciding = make(PATIENT).drain();
      await blocked(1, 'the slot deciding the event to be held part way');
      const answering = rt.refuseIfPending(slow.eventId, 'expired');
      await blocked(2, 'the refusal to wait for that decision');
      await open();
      await deciding;
      answer = await answering;
    } finally {
      await open();
    }
    assert.equal(answer.status, 'accepted', 'the decision under way, not a refusal');
    assert.equal((await inst('k17r')).data.count, 5);
  });

  await t.test('admin reads: state counts, instance list and timeline', async () => {
    const counts = await inspect.stateCounts(pool, 'kt-counter');
    assert.ok(counts.find((c) => c.state === 'active').count > 5);
    const list = await inspect.listInstances(pool, { machine: 'kt-counter', appId: 7, state: 'closed' });
    assert.deepEqual(list.map((i) => i.key), ['k6']);
    const { instance, events, work } = await inspect.instance(pool, 'kt-counter', 'k6');
    assert.equal(instance.state, 'closed');
    assert.ok(events.length > 5);
    assert.ok(events.every((e) => e.result && e.stateBefore && e.source));
    assert.ok(work.every((w) => w.attempts.length >= 1));
  });

  await t.test('retention purges history older than two weeks, not instances', async () => {
    const before = (await pool.query(`SELECT count(*)::int AS n FROM wf_events WHERE key = 'k1' AND status = 'processed'`)).rows[0].n;
    assert.ok(before > 0, 'k1 has processed history to keep');
    await pool.query(`BEGIN; SET LOCAL app.wf_writer = 'transition';
      UPDATE wf_events SET processed_at = now() - interval '15 days' WHERE key = 'k6';
      UPDATE wf_work SET settled_at = now() - interval '15 days' WHERE key = 'k6';
      UPDATE wf_events SET processed_at = now() - interval '13 days' WHERE key = 'k1' AND status = 'processed';
      UPDATE wf_instances SET updated_at = now() - interval '40 days' WHERE key = 'k6'; COMMIT`);
    await rt.purge();
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_events WHERE key = 'k6'`)).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_work WHERE key = 'k6'`)).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_receipts WHERE key = 'k6'`)).rows[0].n, 0);
    assert.equal((await inst('k6')).state, 'closed');
    assert.ok((await pool.query(`SELECT count(*)::int AS n FROM wf_receipts WHERE key = 'k1'`)).rows[0].n > 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_events WHERE key = 'k1' AND status = 'processed'`)).rows[0].n, before,
      'thirteen days of history are kept');
  });

  await t.test('receipts of the kernel\'s own requests go after two weeks though their instance never ends; others stay', async () => {
    const work = `work:${crypto.randomUUID()}:1`;
    const internal = ['timer:900001', 'msg:900001:0', work];
    const others = ['want:900001:abc', 'msg:900001:r2', 'msg:900001', 'timer:900001:again', 'x-timer:900001', 'work:a-b-c:1', `${work}:x`];
    await create('k22');
    const c = await pool.connect();
    const add = (key, days) => c.query(
      `INSERT INTO wf_receipts (machine, key, request_key, payload_hash, outcome, event_id, created_at)
       SELECT 'kt-counter', 'k22', k, 'h', '{}'::jsonb, 1, now() - make_interval(days => $2) FROM unnest($1::text[]) k`, [key, days]);
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL app.wf_writer = 'transition'`);
      await add([...internal, ...others], 15);
      await add(['timer:900002', 'msg:900002:0'], 13);
      await c.query('COMMIT');
    } finally { c.release(); }
    const had = (await pool.query(`SELECT request_key FROM wf_receipts WHERE key = 'k22'`)).rows.map((r) => r.request_key);
    const state = (await inst('k22')).state;
    assert.equal(await rt.purge({ batchSize: 2 }), true);
    const has = (await pool.query(`SELECT request_key FROM wf_receipts WHERE key = 'k22'`)).rows.map((r) => r.request_key);
    assert.deepEqual(has.sort(), had.filter((k) => !internal.includes(k)).sort(), 'only the kernel\'s own, past two weeks');
    assert.equal((await inst('k22')).state, state, 'the instance stays');
  });

  await t.test('every request key the kernel makes is one it knows as its own', async () => {
    const { INTERNAL_KEYS } = await import('../src/workflow/kernel/timers.ts');
    const { rows } = await pool.query(`SELECT request_key, source->>'kind' AS kind FROM wf_events
      WHERE source->>'kind' IN ('timer', 'message', 'service') AND request_key <> 'foreign'`); // a test's own, by hand
    const kinds = new Set(rows.map((r) => r.kind));
    assert.deepEqual([...kinds].sort(), ['message', 'service', 'timer'], 'this suite made each of the three');
    for (const r of rows) assert.match(r.request_key, new RegExp(INTERNAL_KEYS), r.kind);
  });

  await t.test('a large backlog is purged in small transactions, carried on by the next run when its time is spent', async () => {
    await pool.query(`BEGIN; SET LOCAL app.wf_writer = 'transition';
      INSERT INTO wf_events (machine, key, app_id, type, payload, source, request_key, status, result, created_at, processed_at)
        SELECT 'kt-counter', 'k-backlog', 7, 'Inc', '{}'::jsonb, '{"kind":"system"}'::jsonb, 'backlog-' || g, 'processed', 'accepted',
               now() - interval '20 days', now() - interval '20 days' FROM generate_series(1, 230) g;
      INSERT INTO wf_work (machine, key, kind, work_key, input, status, settled_at)
        SELECT 'kt-counter', 'k-backlog', 'kt.echo', 'backlog-' || g, '{}'::jsonb, 'settled', now() - interval '20 days'
          FROM generate_series(1, 120) g;
      INSERT INTO wf_receipts (machine, key, request_key, payload_hash, outcome, event_id)
        SELECT 'kt-counter', 'k6', 'backlog-' || g, 'h', '{}'::jsonb, 1 FROM generate_series(1, 130) g;
      COMMIT`);
    const left = async () => (await pool.query(`SELECT
      (SELECT count(*)::int FROM wf_events WHERE key = 'k-backlog') AS events,
      (SELECT count(*)::int FROM wf_work WHERE key = 'k-backlog') AS work,
      (SELECT count(*)::int FROM wf_receipts WHERE key = 'k6') AS receipts`)).rows[0];
    // Each deleting transaction takes its own transaction id.
    const commits = async () => Number((await pool.query('SELECT txid_current() AS x')).rows[0].x);
    assert.equal(await rt.purge({ batchSize: 50, budgetMs: 0 }), true, 'a run with no time left still ends cleanly');
    assert.deepEqual(await left(), { events: 230, work: 120, receipts: 130 }, 'and deletes nothing');
    const from = await commits();
    assert.equal(await rt.purge({ batchSize: 50 }), true);
    assert.deepEqual(await left(), { events: 0, work: 0, receipts: 0 }, 'everything past its window is gone');
    assert.ok(await commits() - from > 5 + 3 + 3, 'in batches of fifty, each its own transaction');
    assert.equal((await inst('k6')).state, 'closed', 'instances stay');
  });
});
