'use strict';

// The Homeroom bot's loop machines (src/workflow/bot-request/, bot-lane/)
// against the full PostgreSQL schema, with the work faked: a request owed a
// look is queued (its row the projection), the lane grants slots under its
// caps from what the requests hold, a look's end decides what comes next, a
// person writing during a read starts it over, a Stop and a merge end a look
// and stop its turn, a fix bot-change asked for is answered, a build is
// asked for and its end frees its slot, an older release's queue row is
// adopted. The [main] bugs fixed are named where each is pinned
// (workflow-foundation's trace-bot-loop.md §7).
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/workflow-bot-loop-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const { createRuntime } = require('../src/workflow/kernel/index.ts');
const request = require('../src/workflow/bot-request/machine.ts');
const lane = require('../src/workflow/bot-lane/machine.ts');
const { requestKey, lookCardKey, SLOTS_IN_USE_SQL, NEXT_ELIGIBLE_SQL, READ_CANDIDATES_SQL } = require('../src/workflow/rules/bot-loop.ts');
const { TURN_STOP } = require('../src/workflow/rules/turn-stop.ts');
const { TURN_OWNER_SQL, syncWorkingSql } = require('../src/workflow/session-work.ts');
const progress = require('../src/services/homeroom-bot-progress');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the Homeroom bot\'s loop machines against the full PostgreSQL schema', { timeout: 240000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'wf_botloop_' + crypto.randomBytes(6).toString('hex');
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, dbName);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  pool.on('error', () => {});
  const runtimes = [];
  t.after(async () => {
    for (const r of runtimes) await r.stop();
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  // Its guard on: what every process's boot syncs (platform.syncSettings).
  await pool.query(`INSERT INTO wf_settings (key, value) VALUES ('enabled:${request.MACHINE}', '1')`);

  // ── Fixture ─────────────────────────────────────────────────────────
  let seq = 0;
  const user = async (name = `p${++seq}`) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access) VALUES ($1, 'x', TRUE) RETURNING id, username`, [name])).rows[0];
  const { rows: [bot] } = await pool.query(
    `INSERT INTO users (username, password, is_synthetic) VALUES ('homeroom_bot', 'x', TRUE) RETURNING id`);
  const ada = await user('ada');
  const ben = await user('ben');
  const mkApp = async (slug) => (await pool.query(
    `INSERT INTO apps (name, slug, created_by, status) VALUES ($1, $1, $2, 'running') RETURNING id`, [slug, ada.id])).rows[0];
  const app = await mkApp('clubs');
  const app2 = await mkApp('gardens');
  const setting = (key, value) => pool.query(
    `INSERT INTO platform_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value]);
  await setting('homeroom_bot_mode', 'live');
  await setting('homeroom_bot_live_at_once', '3');
  await setting('homeroom_bot_per_person', '2');
  // One read per project unless a subtest says otherwise (the default is 3:
  // 'reads per project' below).
  await setting('homeroom_bot_reads_per_app', '1');
  const requester = (appId, n, userId) => pool.query(
    `INSERT INTO homeroom_bot_requesters (app_id, issue_number, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [appId, n, userId]);
  const asTransition = async (fn) => {
    const cl = await pool.connect();
    try { await cl.query(`BEGIN; SET LOCAL app.wf_writer = 'transition'`); await fn(cl); await cl.query('COMMIT'); } finally { cl.release(); }
  };

  // Fake work: each call recorded; `answer` per kind (a value, or a
  // function of the input, or a promise a test settles).
  const work = { calls: [], answer: new Map() };
  const fake = (kind) => ({
    // A short lease lets a slow runner lose a finished look's report and re-run it as exhausted.
    maxAttempts: 1, backoffMs: () => 0, leaseMs: 60000, concurrency: 32,
    async run({ input, key }) {
      work.calls.push({ kind, key, input });
      const a = work.answer.get(kind);
      if (typeof a === 'function') return a(input, key);
      return a ?? { outcome: 'done' };
    },
  });
  const kinds = [...Object.values(request.WORK), ...Object.values(lane.WORK), TURN_STOP];
  const services = Object.fromEntries(kinds.map((k) => [k, fake(k)]));
  const rt = createRuntime({ pool, machines: [request.botRequest({ staging: false }), lane.botLane({ staging: false })], pollMs: 50, publish: async () => {}, services });
  runtimes.push(rt);
  const settle = async () => {
    for (let i = 0; i < 80; i++) {
      await rt.drain();
      if (!(await rt.runServices())) { await rt.drain(); return; }
    }
  };
  const calls = (kind) => work.calls.filter((c) => c.kind === kind);
  const reset = () => { work.calls.length = 0; work.answer.clear(); };
  const inst = async (machine, key) => (await pool.query('SELECT * FROM wf_instances WHERE machine = $1 AND key = $2', [machine, key])).rows[0];
  const row = async (appId, n) => (await pool.query('SELECT * FROM homeroom_bot_queue WHERE app_id = $1 AND issue_number = $2', [appId, n])).rows[0];
  let rk = 0;
  const send = async (machine, key, type, payload, source = { kind: 'system', name: 'test' }) => {
    const id = await rt.append(machine, key, { type, payload }, { requestKey: `t-${++rk}`, source });
    await settle();
    return (await pool.query('SELECT result, reason, reply FROM wf_events WHERE id = $1', [id])).rows[0];
  };
  const owe = (appId, n, more = {}) => send(request.MACHINE, requestKey(appId, n), 'Owed',
    { appId, issueNumber: n, reason: 'new', priority: 1, ...more });
  // Events applied, no work run: a look granted stays queued as work (the
  // kernel's driver awaits the work it runs), so a test sees it under way.
  const sendOnly = async (machine, key, type, payload, source = { kind: 'system', name: 'test' }) => {
    const id = await rt.append(machine, key, { type, payload }, { requestKey: `t-${++rk}`, source });
    await rt.drain();
    return (await pool.query('SELECT result, reason, reply FROM wf_events WHERE id = $1', [id])).rows[0];
  };
  const oweOnly = (appId, n, more = {}) => sendOnly(request.MACHINE, requestKey(appId, n), 'Owed',
    { appId, issueNumber: n, reason: 'new', priority: 1, ...more });
  // The work items queued (not run yet) of a kind.
  const queuedWork = async (kind) => (await pool.query(
    `SELECT key, work_key, input, status FROM wf_work WHERE kind = $1 AND status = 'queued' ORDER BY created_at`, [kind])).rows;
  const states = async (st) => (await pool.query(
    `SELECT key FROM wf_instances WHERE machine = $1 AND state = $2 ORDER BY key`, [request.MACHINE, st])).rows.map((r) => r.key);
  const events = async (machine, key, type) => (await pool.query(
    'SELECT payload, result, reason FROM wf_events WHERE machine = $1 AND key = $2 AND type = $3 ORDER BY id', [machine, key, type])).rows;

  await t.test('owed: a request owed a look is queued, its row the projection; a person\'s ask goes first and lifts a hold', async () => {
    reset();
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await setting('homeroom_bot_mode', 'off');
    await owe(app.id, 1);
    let i = await inst(request.MACHINE, requestKey(app.id, 1));
    assert.equal(i.state, 'queued');
    let q = await row(app.id, 1);
    assert.equal(q.priority, 1);
    assert.equal(q.reason, 'new');
    assert.equal(q.started_at, null);
    // The refresh's own find does not take a person's ask's place.
    await owe(app.id, 1, { reason: 'dm_answer', priority: 0, requestedBy: ada.id });
    await owe(app.id, 1, { reason: 'changed', priority: 2 });
    q = await row(app.id, 1);
    assert.deepEqual([q.priority, q.reason, q.requested_by], [0, 'dm_answer', ada.id]);
    // Outside writes to a row it holds are refused by its guard.
    await assert.rejects(pool.query('UPDATE homeroom_bot_queue SET priority = 5 WHERE app_id = $1 AND issue_number = 1', [app.id]), /WF_OWNERSHIP_VIOLATION/);
    await assert.rejects(pool.query('DELETE FROM homeroom_bot_queue WHERE app_id = $1 AND issue_number = 1', [app.id]), /WF_OWNERSHIP_VIOLATION/);
    // The refresh no longer wants it: a person's ask stays until it runs.
    await send(request.MACHINE, requestKey(app.id, 1), 'NotOwed', { appId: app.id, issueNumber: 1, quiet: false });
    assert.equal((await inst(request.MACHINE, requestKey(app.id, 1))).state, 'queued');
    // The answer a caller gets (enqueueFront): queued, and its look's card key.
    // T1.1 (19 Nov 2026): `owed` says a look is owed after this, whether it
    // waits its turn or is kept for when the work under way ends.
    const r = await owe(app.id, 1, { reason: 'asked', priority: 0 });
    assert.deepEqual(r.reply, { queued: true, looking: false, owed: true, jobKey: lookCardKey(app.id, 1, 1) });
    i = await inst(request.MACHINE, requestKey(app.id, 1));
    assert.equal(i.data.n, 0, 'no look yet: the bot is off');
  });

  await t.test('lane: grants under its caps, one read per project session, per person; a look\'s end frees its slot and the next is granted', async () => {
    reset();
    await requester(app.id, 1, ada.id);
    await requester(app.id, 2, ada.id);
    await requester(app2.id, 3, ada.id);
    await requester(app2.id, 4, ben.id);
    await requester(app2.id, 5, ben.id);
    await oweOnly(app.id, 2);
    await oweOnly(app2.id, 3);
    await oweOnly(app2.id, 4);
    await oweOnly(app2.id, 5);
    await setting('homeroom_bot_mode', 'live');
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    // liveAtOnce 3; one read per project: app #1 (ada, a person's ask) and
    // app2 #3 (ada). ada is at perPerson 2; app2's session is taken.
    assert.deepEqual(await states('reading'), [requestKey(app.id, 1), requestKey(app2.id, 3)].sort());
    assert.equal((await queuedWork(request.WORK.look)).length, 2, 'two looks under way');
    assert.ok((await row(app.id, 1)).started_at, 'its row says it runs');
    assert.equal((await inst(request.MACHINE, requestKey(app.id, 1))).data.slot.kind, 'read');
    // L2: a second read on app2's session is never granted while #3 runs,
    // and asking the lane again grants nothing twice (L1).
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal((await queuedWork(request.WORK.look)).length, 2);
    // The two looks end: their slots free, and app #2 (ada) and app2 #4
    // (ben) are granted.
    await settle();
    assert.equal((await inst(request.MACHINE, requestKey(app.id, 1))).state, 'idle');
    assert.equal(await row(app.id, 1), undefined, 'consumed: its row is gone with its end');
    const looked = new Set(calls(request.WORK.look).map((c) => `${c.input.appId}:${c.input.issueNumber}`));
    for (const k of [`${app.id}:1`, `${app2.id}:3`, `${app.id}:2`, `${app2.id}:4`, `${app2.id}:5`]) assert.ok(looked.has(k), `${k} looked at in turn`);
    // Never two reads of one project's session at once (each look's grant
    // came after the previous one's end).
    const app2Looks = calls(request.WORK.look).filter((c) => c.input.appId === app2.id).map((c) => c.input.issueNumber);
    assert.deepEqual(app2Looks, [3, 4, 5]);
  });

  // 3 Nov 2026: a project's requests are read up to readsPerApp at once, each
  // on a read slot of its own (one of its triage sessions); never two looks
  // of one request, and a fourth waits, saying why.
  await t.test('reads per project: at 3, three waiting requests of a project are read at once, each on its own read slot; a fourth waits', async () => {
    reset();
    const app8 = await mkApp('reads-three');
    const people = [await user(), await user(), await user(), await user()];
    for (const [i, p] of people.entries()) await requester(app8.id, i + 1, p.id);
    // The project's triage session (slot 0) and slot 1's, marked as its,
    // newer: the lane names slot 0's in a grant, never another slot's.
    const { rows: [s0] } = await pool.query(`INSERT INTO chat_sessions (app_id, user_id, branch_name, status) VALUES ($1, $2, 'main', 'paused') RETURNING id`, [app8.id, bot.id]);
    await pool.query(`INSERT INTO chat_sessions (app_id, user_id, branch_name, status, source) VALUES ($1, $2, 'main', 'paused', 'homeroom_bot_read:1')`, [app8.id, bot.id]);
    await setting('homeroom_bot_mode', 'off');
    for (const n of [1, 2, 3, 4]) await oweOnly(app8.id, n);
    await setting('homeroom_bot_reads_per_app', '3');
    // Room for more in all, so what holds the fourth is its project's three.
    await setting('homeroom_bot_live_at_once', '6');
    await setting('homeroom_bot_mode', 'live');
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    const mine = async () => (await queuedWork(request.WORK.look)).filter((w) => w.input.appId === app8.id);
    let looks = await mine();
    assert.deepEqual(looks.map((w) => [w.input.issueNumber, w.input.readSlot]).sort((a, b) => a[0] - b[0]), [[1, 0], [2, 1], [3, 2]],
      'three at once, the oldest first, each on a slot of its own');
    assert.equal(looks.find((w) => w.input.readSlot === 0).input.sessionId, s0.id, 'slot 0 on the triage session');
    assert.ok(looks.filter((w) => w.input.readSlot !== 0).every((w) => w.input.sessionId == null), 'the others\' looks find their own');
    assert.deepEqual((await states('reading')).filter((k) => k.startsWith(`request:${app8.id}:`)).sort(),
      [1, 2, 3].map((n) => requestKey(app8.id, n)).sort());
    const four = await inst(request.MACHINE, requestKey(app8.id, 4));
    assert.equal(four.state, 'queued', 'the fourth waits');
    assert.equal(four.machine_version, request.botRequest({ staging: false }).version);
    // And the queue says why: its project's read slots are all taken.
    const bot_ = require('../src/services/homeroom-bot');
    const snap = await bot_.queueSnapshot(pool, { mode: 'live', pausedApps: [], perPerson: 2, readsPerApp: 3 }, { botId: bot.id });
    assert.deepEqual(snap.items.find((i) => Number(i.app_id) === app8.id && Number(i.issue_number) === 4).waiting, { reason: 'reads_per_app', until: null });
    // Never two looks of one request: a person's ask during #1's read waits for after it.
    await oweOnly(app8.id, 1, { reason: 'dm_answer', priority: 0, requestedBy: people[0].id });
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    looks = await mine();
    assert.equal(looks.length, 3);
    assert.equal(looks.filter((w) => w.key === requestKey(app8.id, 1)).length, 1, 'one look of #1');
    assert.equal((await inst(request.MACHINE, requestKey(app8.id, 1))).data.owed.reason, 'dm_answer', 'kept for after it');
    // They end: #4 and #1 again take the slots they free.
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await settle();
    const ran = calls(request.WORK.look).filter((c) => c.input.appId === app8.id);
    assert.deepEqual(ran.map((c) => c.input.issueNumber).sort(), [1, 1, 2, 3, 4]);
    for (const c of ran) assert.ok([0, 1, 2].includes(c.input.readSlot), `#${c.input.issueNumber} on a slot`);
    for (const n of [1, 2, 3, 4]) assert.equal((await inst(request.MACHINE, requestKey(app8.id, n))).state, 'idle');
    // At 1, one at a time again.
    await setting('homeroom_bot_reads_per_app', '1');
    await setting('homeroom_bot_mode', 'off');
    for (const n of [5, 6]) { await requester(app8.id, n, people[n - 3].id); await oweOnly(app8.id, n); }
    await setting('homeroom_bot_mode', 'live');
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    assert.deepEqual((await mine()).map((w) => [w.input.issueNumber, w.input.readSlot]), [[5, 0]]);
    await settle();
    assert.deepEqual(calls(request.WORK.look).filter((c) => c.input.appId === app8.id && c.input.issueNumber >= 5).map((c) => c.input.issueNumber), [5, 6],
      'in turn');
    await setting('homeroom_bot_live_at_once', '3');
  });

  // During a rollout an older release runs every read of a project on its
  // newest triage session, whatever the grant says: a read it may be running
  // takes the whole project, and a request it last wrote is granted only on
  // a project nothing else reads.
  await t.test('reads per project: a read an older release may run holds its whole project; one it last wrote waits for an idle one', async () => {
    reset();
    const app9 = await mkApp('reads-older');
    const people = [await user(), await user(), await user(), await user()];
    for (const [i, p] of people.entries()) await requester(app9.id, i + 1, p.id);
    await setting('homeroom_bot_mode', 'off');
    for (const n of [1, 2, 3, 4]) await oweOnly(app9.id, n);
    await setting('homeroom_bot_reads_per_app', '3');
    // #1: being read by an older release (written by version 1, its slot as
    // that release kept it: no read slot).
    const one = await inst(request.MACHINE, requestKey(app9.id, 1));
    const data = {
      ...one.data, owed: null, n: 1,
      slot: { grant: 999, kind: 'read', person: `u${people[0].id}`, appId: app9.id },
      look: { n: 1, kind: 'read', sessionId: null, owed: one.data.owed, startedAt: new Date().toISOString(), interrupted: false },
    };
    await asTransition((cl) => cl.query(`UPDATE wf_instances SET state = 'reading', machine_version = 1, data = $3::jsonb WHERE machine = $1 AND key = $2`,
      [request.MACHINE, requestKey(app9.id, 1), JSON.stringify(data)]));
    await setting('homeroom_bot_mode', 'live');
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    const mine = async () => (await queuedWork(request.WORK.look)).filter((w) => w.input.appId === app9.id);
    assert.deepEqual(await mine(), [], 'nothing else is read on its project while it runs');
    assert.equal((await inst(request.MACHINE, requestKey(app9.id, 2))).state, 'queued');
    // It ends (a person's Stop of it, here): #2 and #3 are read, on slots 0 and 1.
    await sendOnly(request.MACHINE, requestKey(app9.id, 1), 'StopRequested', { by: 'ada' }, { kind: 'route' });
    assert.equal((await inst(request.MACHINE, requestKey(app9.id, 1))).state, 'idle');
    let looks = await mine();
    assert.deepEqual(looks.map((w) => [w.input.issueNumber, w.input.readSlot]).sort((a, b) => a[0] - b[0]), [[2, 0], [3, 1], [4, 2]]);
    // A request an older version last wrote, queued beside them, waits for
    // its project to be idle (#1, owed again).
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await setting('homeroom_bot_mode', 'off');
    await settle();
    await oweOnly(app9.id, 1, { reason: 'dm_answer', priority: 0 });
    await oweOnly(app9.id, 2);
    await asTransition((cl) => cl.query('UPDATE wf_instances SET machine_version = 1 WHERE machine = $1 AND key = $2', [request.MACHINE, requestKey(app9.id, 1)]));
    await setting('homeroom_bot_mode', 'live');
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    looks = await mine();
    assert.deepEqual(looks.map((w) => [w.input.issueNumber, w.input.readSlot]), [[1, 0]], 'first in line, alone on its project; #2 waits');
    const first = await inst(request.MACHINE, requestKey(app9.id, 1));
    assert.equal(first.machine_version, request.botRequest({ staging: false }).version, 'applied here, so its read runs on its slot');
    assert.equal(first.data.slot.readSlot, 0);
    // Applied by this version, it holds only its slot: the next look grants #2 beside it.
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    assert.deepEqual((await mine()).map((w) => [w.input.issueNumber, w.input.readSlot]).sort((a, b) => a[0] - b[0]), [[1, 0], [2, 1]]);
    await settle();
    for (const n of [1, 2, 3, 4]) assert.equal((await inst(request.MACHINE, requestKey(app9.id, n))).state, 'idle');
    await setting('homeroom_bot_reads_per_app', '1');
  });

  // The refresh: a full one every five minutes, and soon after a project is
  // asked for, that project alone (never a second full one).
  await t.test('refresh: a full one covers every project; a project asked for after it is refreshed alone', async () => {
    reset();
    const setRefresh = (field, value) => asTransition((cl) => cl.query(
      `UPDATE wf_instances SET data = jsonb_set(data, $3::text[], to_jsonb($4::text)) WHERE machine = $1 AND key = $2`,
      [lane.MACHINE, lane.KEY, ['refresh', field], value]));
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    await setRefresh('due', new Date(Date.now() - 1000).toISOString());
    await send(lane.MACHINE, lane.KEY, 'Tick', {});
    const full = calls(lane.WORK.refresh).at(-1);
    assert.equal(full.input.apps, null, 'the full one: every project');
    assert.deepEqual((await inst(lane.MACHINE, lane.KEY)).data.refresh.asked, []);
    await send(lane.MACHINE, lane.KEY, 'RefreshAsked', { appId: app2.id });
    await setRefresh('soon', new Date(Date.now() - 1000).toISOString());
    await send(lane.MACHINE, lane.KEY, 'Tick', {});
    assert.deepEqual(calls(lane.WORK.refresh).at(-1).input.apps, [app2.id], 'that project alone');
    assert.equal(calls(lane.WORK.sweep).length, 1, 'the sweeps go with the full one only');
    // A first version just filed (newcomer run nine): its project at once,
    // not after the settle.
    await send(lane.MACHINE, lane.KEY, 'RefreshAsked', { appId: app.id, now: true });
    assert.deepEqual(calls(lane.WORK.refresh).at(-1).input.apps, [app.id], 'refreshed at once');
  });

  // A request an admin must look at (its instance flagged) holds no slot,
  // and the lane wakes when a follow-up's burst on its change settles.
  await t.test('lane SQL: a flagged request holds no slot; a burst on a change\'s thread is waited out, then looked at', async () => {
    reset();
    const app6 = await mkApp('ponds-sql');
    await oweOnly(app6.id, 1);
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    const held = async () => (await pool.query(`SELECT key FROM (${SLOTS_IN_USE_SQL}) s WHERE key = $1`, [requestKey(app6.id, 1)])).rows.length;
    assert.equal(await held(), 1);
    await asTransition((cl) => cl.query(`UPDATE wf_instances SET flag = 'faulted' WHERE machine = $1 AND key = $2`, [request.MACHINE, requestKey(app6.id, 1)]));
    assert.equal(await held(), 0, 'flagged: no slot');
    await asTransition((cl) => cl.query(`UPDATE wf_instances SET flag = NULL WHERE machine = $1 AND key = $2`, [request.MACHINE, requestKey(app6.id, 1)]));
    // A queued follow-up whose change's thread a person just wrote on.
    const { rows: [cs] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, linked_issues) VALUES ($1, $2, 'b', 'promoted', ARRAY[2]) RETURNING id`, [app6.id, bot.id]);
    await pool.query(`INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref) VALUES ($1, $2, 'one more thing', 'message', 'session', $3)`,
      [app6.id, ada.id, cs.id]);
    await oweOnly(app6.id, 2);
    assert.equal((await inst(request.MACHINE, requestKey(app6.id, 2))).state, 'queued', 'not granted while it settles');
    const { rows: [n] } = await pool.query(NEXT_ELIGIBLE_SQL);
    assert.ok(n.at && Date.parse(n.at) > Date.now() && Date.parse(n.at) - Date.now() <= 21000, 'when it settles');
  });

  // A person's message on a request's thread: its instance hears it in the
  // statement that stores it, when it has one; a request the bot never had
  // anything to do with gets no instance per comment (its project is
  // refreshed instead, by the caller).
  await t.test('heard: a message on a request\'s thread reaches its instance only when it has one', async () => {
    reset();
    const platform = require('../src/workflow/platform.ts');
    const app7 = await mkApp('ponds-heard');
    const post = async (n) => (await platform.insertHeard(pool,
      `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref) VALUES ($1, $2, 'hi', 'message', 'issue', $3) RETURNING id, created_at`,
      [app7.id, ada.id, n], { appId: app7.id, thread: { type: 'issue', ref: n } }))[0];
    const activity = async (n) => (await events(request.MACHINE, requestKey(app7.id, n), 'Activity')).length;
    assert.equal((await post(1)).requestHeard, false);
    assert.equal(await activity(1), 0, 'no instance made for a comment');
    await oweOnly(app7.id, 2);
    assert.equal((await post(2)).requestHeard, true);
    assert.equal(await activity(2), 1);
  });

  // A platform sync waiting for the session to be idle is not yet working on
  // it for the shots agent (which would wait for it while it waits for the
  // agent): only once it has started.
  await t.test('session work: a sync counts for the shots agent only once it has started', async () => {
    const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions (app_id, user_id, branch_name, status) VALUES ($1, $2, 'b', 'promoted') RETURNING id`, [app.id, ada.id]);
    const read = async () => (await pool.query(
      `SELECT ${syncWorkingSql('$1::int')} AS any, ${syncWorkingSql('$1::int', { started: true })} AS started`, [s.id])).rows[0];
    await asTransition((cl) => cl.query(
      `INSERT INTO wf_work (machine, key, kind, work_key, input) VALUES ('proposal', $1, 'branch.sync', 'sync:1', '{}')`, [`session:${s.id}`]));
    assert.deepEqual(await read(), { any: true, started: false }, 'waiting for idle');
    await asTransition((cl) => cl.query(`UPDATE wf_work SET checkpoint = '{"started": true}' WHERE key = $1`, [`session:${s.id}`]));
    assert.deepEqual(await read(), { any: true, started: true });
    await asTransition((cl) => cl.query(`DELETE FROM wf_work WHERE key = $1`, [`session:${s.id}`]));
  });

  // Before the bot has an account (a fresh platform switched live), the lane
  // still refreshes, which makes the account; it grants nothing yet.
  await t.test('lane facts: with the bot on and no bot account yet, it acts (the refresh makes one) and grants nothing', async () => {
    const { readFacts } = require('../src/workflow/bot-lane/facts.ts');
    const tx = { async query(sql) {
      if (/FROM platform_settings/.test(sql)) return { rows: [{ key: 'homeroom_bot_mode', value: 'live' }] };
      if (/FROM users/.test(sql)) return { rows: [] };
      throw new Error(`unexpected: ${sql.slice(0, 40)}`);
    } };
    const f = await readFacts(tx, { staging: false });
    assert.equal(f.acting, true);
    assert.deepEqual([f.reads, f.builds, f.inUse], [[], [], []]);
  });

  await t.test('busy: a look refused for now waits on its own backoff, its tries untouched; L5: a fault pauses every grant instead', async () => {
    reset();
    work.answer.set(request.WORK.look, { outcome: 'busy', error: 'session_busy' });
    await owe(app.id, 6);
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    let i = await inst(request.MACHINE, requestKey(app.id, 6));
    assert.equal(i.state, 'queued');
    assert.equal(i.data.backoff.failures, 1);
    const q = await row(app.id, 6);
    assert.equal(q.wait_reason, 'session_busy');
    assert.ok(new Date(q.wait_until) > new Date(), 'backed off');
    const looks = calls(request.WORK.look).length;
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal(calls(request.WORK.look).length, looks, 'not granted inside its backoff');
    // Its backoff ends (its clock): granted again; a fault now.
    await asTransition((cl) => cl.query(`UPDATE wf_instances SET data = jsonb_set(data, '{backoff,until}', to_jsonb(now() - interval '1 second'))
                                          WHERE machine = $1 AND key = $2`, [request.MACHINE, requestKey(app.id, 6)]));
    await asTransition((cl) => cl.query('UPDATE homeroom_bot_queue SET wait_until = now() - interval \'1 second\' WHERE app_id = $1 AND issue_number = 6', [app.id]));
    work.answer.set(request.WORK.look, { outcome: 'fault', error: 'worker quota' });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    i = await inst(request.MACHINE, requestKey(app.id, 6));
    assert.equal(i.state, 'queued', 'owed as it was');
    const l = await inst(lane.MACHINE, lane.KEY);
    assert.ok(l.data.fault && new Date(l.data.fault.until) > new Date(), 'the lane pauses');
    await owe(app2.id, 7);
    const before = calls(request.WORK.look).length;
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal(calls(request.WORK.look).length, before, 'nothing granted while paused');
    // The pause ends; a look that runs ends it for good.
    await asTransition((cl) => cl.query(`UPDATE wf_instances SET data = jsonb_set(data, '{fault,until}', to_jsonb(now() - interval '1 second'))
                                          WHERE machine = $1 AND key = $2`, [lane.MACHINE, lane.KEY]));
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await send(lane.MACHINE, lane.KEY, 'Tick', {});
    await settle();
    assert.equal((await inst(lane.MACHINE, lane.KEY)).data.fault, null);
  });

  // One request the platform always fails on (a provider refusing its
  // conversation, a turn that always throws) must not keep pausing every
  // grant: it waits on its own count, and its look is told the count, so
  // its FAULT_TRIES-th fault is recorded as a failed read (laneFault: its
  // debt spent, the lane paused all the same).
  await t.test('faults: a request failing on the platform waits on its own count, its look told it; a recorded failure spends its debt', async () => {
    reset();
    const unpause = () => asTransition((cl) => cl.query(`UPDATE wf_instances SET data = jsonb_set(data, '{fault}', 'null')
                                                           WHERE machine = $1 AND key = $2`, [lane.MACHINE, lane.KEY]));
    const unwait = (n) => asTransition(async (cl) => {
      await cl.query(`UPDATE wf_instances SET data = jsonb_set(data, '{backoff,until}', to_jsonb(now() - interval '1 second'))
                       WHERE machine = $1 AND key = $2`, [request.MACHINE, requestKey(app2.id, n)]);
      await cl.query('UPDATE homeroom_bot_queue SET wait_until = now() - interval \'1 second\' WHERE app_id = $1 AND issue_number = $2', [app2.id, n]);
    });
    await unpause();
    work.answer.set(request.WORK.look, { outcome: 'fault', error: 'provider down' });
    await owe(app2.id, 11);
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    let i = await inst(request.MACHINE, requestKey(app2.id, 11));
    assert.equal(i.state, 'queued', 'owed as it was');
    assert.equal(i.data.faults, 1);
    assert.equal(i.data.backoff.failures, 1, 'it waits on its own count too');
    assert.equal((await row(app2.id, 11)).wait_reason, 'provider down');
    await unpause(); await unwait(11);
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    i = await inst(request.MACHINE, requestKey(app2.id, 11));
    assert.equal(i.data.faults, 2);
    assert.ok(Date.parse(i.data.backoff.until) - Date.now() > 3 * 60 * 1000, 'its wait doubles');
    await unpause(); await unwait(11);
    // The look recorded its failure (homeroom-bot.js recordFailure): spent.
    work.answer.set(request.WORK.look, (input) => ({ outcome: 'failed', laneFault: true, seen: input.faults }));
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    const looks = calls(request.WORK.look).filter((c) => c.input.issueNumber === 11);
    assert.deepEqual(looks.map((c) => c.input.faults), [0, 1, 2], 'each look told its count');
    assert.ok(looks.every((c) => /^[ua]\d+$/.test(c.input.person)), 'and who it is for (the budget\'s pause is said to them)');
    i = await inst(request.MACHINE, requestKey(app2.id, 11));
    assert.equal(i.state, 'idle');
    assert.equal(i.data.faults, 0);
    assert.equal(await row(app2.id, 11), undefined, 'nothing owed after');
    assert.ok((await inst(lane.MACHINE, lane.KEY)).data.fault, 'the lane still pauses');
    await unpause();
  });

  // A look whose work throws (a bug, data it cannot read) is no outage: the
  // lane goes on granting, the request waits on its own count, and after
  // THROWN_TRIES in a row it is held a day, which a person's ask lifts.
  await t.test('thrown: a look whose work throws pauses nothing else, waits on its own count, and is held after five', async () => {
    reset();
    const unwait = (n) => asTransition(async (cl) => {
      await cl.query(`UPDATE wf_instances SET data = jsonb_set(data, '{backoff,until}', to_jsonb(now() - interval '1 second'))
                       WHERE machine = $1 AND key = $2`, [request.MACHINE, requestKey(app2.id, n)]);
      await cl.query('UPDATE homeroom_bot_queue SET wait_until = now() - interval \'1 second\' WHERE app_id = $1 AND issue_number = $2', [app2.id, n]);
    });
    work.answer.set(request.WORK.look, () => { throw new Error('a bug'); });
    await owe(app2.id, 112);
    for (let i = 1; i <= 5; i++) {
      if (i > 1) await unwait(112);
      await send(lane.MACHINE, lane.KEY, 'Look', {});
      const d = (await inst(request.MACHINE, requestKey(app2.id, 112))).data;
      assert.equal(d.faults, i);
      assert.equal(d.backoff.reason, 'look_failed');
      assert.equal((await inst(lane.MACHINE, lane.KEY)).data.fault, null, 'the lane is not paused');
    }
    const d = (await inst(request.MACHINE, requestKey(app2.id, 112))).data;
    assert.ok(Date.parse(d.owed.heldUntil) - Date.now() > 23 * 3600 * 1000, 'held a day');
    // #6357: a cooldown, recorded and projected as one, with its own end:
    // never read as the payer's week being used up.
    assert.equal(d.owed.heldFor, 'cooldown');
    const q = await row(app2.id, 112);
    assert.equal(q.held_reason, 'cooldown');
    assert.deepEqual(progress.holdOf(q), { kind: 'cooldown', until: new Date(d.owed.heldUntil).toISOString() });
    assert.equal(require('../src/services/work-state').derive({ ...q, queue_id: q.id }).line.code, 'cooldown');
    work.answer.set(request.WORK.look, { outcome: 'done' });
    // Review of 19 Nov 2026: a person's ask lifts the hold AND the back-off
    // standing behind it (five faults: it could wait up to an hour more), so
    // it is looked at now rather than left queued behind `wait_until`.
    const looksBefore = calls(request.WORK.look).length;
    await oweOnly(app2.id, 112, { reason: 'dm_answer', priority: 0 });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    await settle();
    const asked = (await inst(request.MACHINE, requestKey(app2.id, 112))).data;
    assert.equal(asked.owed?.heldUntil ?? null, null, 'a person\'s ask lifts it');
    assert.equal(asked.backoff, null, 'and the back-off with it');
    assert.equal(calls(request.WORK.look).length, looksBefore + 1, 'so it is looked at at once');
    assert.equal((await row(app2.id, 112))?.held_reason ?? null, null, 'and its reason with it');
    work.answer.set(request.WORK.look, { outcome: 'done' });
  });

  // GitHub's hourly budget nearly used up (services/github-budget.js): a look
  // or a refresh that finds it so reads nothing; the request stays owed, and
  // the lane grants nothing and refreshes nothing until the reset, then runs
  // a full refresh.
  await t.test('github: a look held by GitHub\'s budget stays owed, and the lane waits for the reset', async () => {
    reset();
    const unpause = () => asTransition((cl) => cl.query(`UPDATE wf_instances SET data = data - 'github' - 'fault' WHERE machine = $1 AND key = $2`, [lane.MACHINE, lane.KEY]));
    await unpause();
    const until = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    work.answer.set(request.WORK.look, { outcome: 'github', until });
    await owe(app2.id, 13);
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    const i = await inst(request.MACHINE, requestKey(app2.id, 13));
    assert.equal(i.state, 'queued', 'owed as it was');
    assert.equal(i.data.faults || 0, 0, 'no fault of its own');
    let l = await inst(lane.MACHINE, lane.KEY);
    assert.equal(l.data.github.until, until);
    const looks = calls(request.WORK.look).length;
    await owe(app2.id, 14);
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal(calls(request.WORK.look).length, looks, 'nothing granted until the reset');
    assert.ok(Date.parse(l.deadline_at) <= Date.parse(until), 'its clock wakes it by then');
    // A refresh the budget held moves the next full refresh to the reset.
    await unpause();
    await asTransition((cl) => cl.query(`UPDATE wf_instances SET data = jsonb_set(data, '{refresh,due}', to_jsonb($3::text)) WHERE machine = $1 AND key = $2`,
      [lane.MACHINE, lane.KEY, new Date(Date.now() - 1000).toISOString()]));
    work.answer.set(request.WORK.look, { outcome: 'done' });
    work.answer.set(lane.WORK.refresh, { github: until });
    await send(lane.MACHINE, lane.KEY, 'Tick', {});
    l = await inst(lane.MACHINE, lane.KEY);
    assert.equal(l.data.github.until, until);
    assert.equal(l.data.refresh.due, until, 'a full refresh once it resets');
    work.answer.delete(lane.WORK.refresh);
    await unpause();
  });

  await t.test('interrupt: a person writing during a read stops its turn and reads it again, once, carrying what it spent', async () => {
    reset();
    await oweOnly(app.id, 8);
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal((await inst(request.MACHINE, requestKey(app.id, 8))).state, 'reading');
    await sendOnly(request.MACHINE, requestKey(app.id, 8), 'Activity', { appId: app.id, issueNumber: 8, at: new Date().toISOString() });
    const i = await inst(request.MACHINE, requestKey(app.id, 8));
    assert.equal(i.data.look.interrupted, true);
    work.answer.set(request.WORK.look, (input) => (input.n === i.data.look.n ? { outcome: 'interrupted', carried: { costUsd: 0.5 } } : null));
    await rt.runServices(); await rt.drain();
    const again = await inst(request.MACHINE, requestKey(app.id, 8));
    assert.equal(again.state, 'reading');
    assert.equal(again.data.look.owed.reason, 'read_again');
    assert.deepEqual(again.data.carried, { costUsd: 0.5 });
    const next = (await queuedWork(request.WORK.look)).find((w) => w.key === requestKey(app.id, 8));
    assert.deepEqual(next.input.carried, { costUsd: 0.5 }, 'the next read carries what this one spent');
    // A read started over is never interrupted again: what was said is owed
    // after it, from its project's refresh, asked for now.
    const asked = (await events(lane.MACHINE, lane.KEY, 'RefreshAsked')).length;
    await sendOnly(request.MACHINE, requestKey(app.id, 8), 'Activity', { appId: app.id, issueNumber: 8, at: new Date().toISOString() });
    assert.equal((await inst(request.MACHINE, requestKey(app.id, 8))).data.look.interrupted, false);
    assert.equal((await events(lane.MACHINE, lane.KEY, 'RefreshAsked')).length, asked + 1, 'its project refreshed soon');
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await settle();
    assert.equal((await inst(request.MACHINE, requestKey(app.id, 8))).state, 'idle');
  });

  await t.test('stop: a person\'s Stop ends the look, stops its turn by its record and releases it; nothing is owed after', async () => {
    reset();
    const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions (app_id, user_id, branch_name, status) VALUES ($1, $2, 'main', 'paused') RETURNING id`, [app.id, bot.id]);
    await oweOnly(app.id, 9);
    // The lane names the triage session in its grant.
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    const i = await inst(request.MACHINE, requestKey(app.id, 9));
    assert.equal(i.data.look.sessionId, s.id);
    const r = await sendOnly(request.MACHINE, requestKey(app.id, 9), 'StopRequested', { sessionId: s.id, by: 'ada' }, { kind: 'route' });
    assert.equal(r.result, 'accepted');
    const after = await inst(request.MACHINE, requestKey(app.id, 9));
    assert.equal(after.state, 'idle');
    assert.equal(await row(app.id, 9), undefined);
    const stop = (await queuedWork(TURN_STOP)).find((w) => w.input.sessionId === s.id);
    assert.deepEqual([stop.input.machine, stop.input.key, stop.input.by, stop.input.release],
      [request.MACHINE, requestKey(app.id, 9), 'ada', true]);
    // Its look was cancelled: it never runs.
    await settle();
    assert.equal(calls(request.WORK.look).filter((c) => c.input.issueNumber === 9).length, 0);
  });

  // Which instance a person's Stop goes to: a workflow turn spinning up
  // (no record yet) is the one that waits on the session; a person's own
  // turn running there is theirs, and a Stop of it never ends the
  // platform's look that merely waits beside it.
  await t.test('stop: a Stop goes to the look spinning up, never to it while a person\'s own turn runs on the session', async () => {
    reset();
    const app3 = await mkApp('ponds-stop');
    const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions (app_id, user_id, branch_name, status) VALUES ($1, $2, 'main', 'paused') RETURNING id`, [app3.id, bot.id]);
    await oweOnly(app3.id, 1);
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal((await inst(request.MACHINE, requestKey(app3.id, 1))).data.look.sessionId, s.id);
    const ownerOf = async () => (await pool.query(TURN_OWNER_SQL, [s.id])).rows[0] || null;
    assert.deepEqual(await ownerOf(), { machine: request.MACHINE, key: requestKey(app3.id, 1) }, 'spinning up: the look\'s');
    await pool.query(`UPDATE chat_sessions SET active_turn = $2::jsonb WHERE id = $1`,
      [s.id, JSON.stringify({ turnId: 'person-1', journal: '/home/node/.claude/turn-person-1.log', phase: 'executing', mode: 'build' })]);
    assert.equal(await ownerOf(), null, 'a person\'s turn: the old path\'s Stop');
    await pool.query(`UPDATE chat_sessions SET active_turn = NULL WHERE id = $1`, [s.id]);
  });

  // A project's first read is granted before its triage session exists (its
  // look makes it): the look tells its instance the session once it knows
  // it, and from then a Stop finds the look by it.
  await t.test('stop: a project\'s first read, granted with no session, is stopped once its look names the session it made', async () => {
    reset();
    const app4 = await mkApp('ponds-first');
    await oweOnly(app4.id, 1);
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    let i = await inst(request.MACHINE, requestKey(app4.id, 1));
    assert.equal(i.state, 'reading');
    assert.equal(i.data.look.sessionId, null, 'no triage session yet');
    const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions (app_id, user_id, branch_name, status) VALUES ($1, $2, 'main', 'paused') RETURNING id`, [app4.id, bot.id]);
    const stale = await sendOnly(request.MACHINE, requestKey(app4.id, 1), 'LookOn', { appId: app4.id, issueNumber: 1, n: i.data.look.n + 1, sessionId: s.id });
    assert.equal(stale.result, 'accepted');
    assert.equal((await inst(request.MACHINE, requestKey(app4.id, 1))).data.look.sessionId, null, 'another look\'s session changes nothing');
    await sendOnly(request.MACHINE, requestKey(app4.id, 1), 'LookOn', { appId: app4.id, issueNumber: 1, n: i.data.look.n, sessionId: s.id });
    i = await inst(request.MACHINE, requestKey(app4.id, 1));
    assert.equal(i.data.look.sessionId, s.id);
    assert.deepEqual((await pool.query(TURN_OWNER_SQL, [s.id])).rows[0], { machine: request.MACHINE, key: requestKey(app4.id, 1) });
    await sendOnly(request.MACHINE, requestKey(app4.id, 1), 'StopRequested', { sessionId: s.id, by: 'ada' }, { kind: 'route' });
    assert.equal((await inst(request.MACHINE, requestKey(app4.id, 1))).state, 'idle');
    assert.ok((await queuedWork(TURN_STOP)).some((w) => w.input.sessionId === s.id && w.input.workKey === `look:${i.data.look.n}`));
  });

  await t.test('fix: bot-change\'s ask is refused at once with the bot off, else owed and answered by how the round came out', async () => {
    reset();
    await setting('homeroom_bot_mode', 'off');
    await send(request.MACHINE, requestKey(app.id, 10), 'FixAsked', { appId: app.id, issueNumber: 10, sessionId: 777, head: 'a'.repeat(40) }, { kind: 'system' });
    let fx = await events('bot-change', 'session:777', 'FixRefused');
    assert.equal(fx.length, 1);
    assert.equal(fx[0].payload.why, 'off');
    await setting('homeroom_bot_mode', 'live');
    work.answer.set(request.WORK.look, { outcome: 'done', fix: { outcome: 'looked' } });
    await send(request.MACHINE, requestKey(app.id, 10), 'FixAsked', { appId: app.id, issueNumber: 10, sessionId: 777, head: 'b'.repeat(40) }, { kind: 'system' });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    const look = calls(request.WORK.look).at(-1);
    assert.equal(look.input.owed.reason, 'checks_failing');
    fx = await events('bot-change', 'session:777', 'FixRoundEnded');
    assert.equal(fx.length, 1);
    assert.deepEqual([fx[0].payload.head, fx[0].payload.outcome], ['b'.repeat(40), 'looked']);
    // A round lost (its look ended with no word of it): answered as lost.
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await send(request.MACHINE, requestKey(app.id, 10), 'FixAsked', { appId: app.id, issueNumber: 10, sessionId: 777, head: 'c'.repeat(40) }, { kind: 'system' });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    fx = await events('bot-change', 'session:777', 'FixRoundEnded');
    assert.equal(fx.at(-1).payload.outcome, 'lost');
    // Step 5 (11 Nov 2026): a look owed for failing checks with no change of
    // the bot's up any more reads nothing: its debt is spent, and the change
    // machine hears why the fix was not taken.
    work.answer.set(request.WORK.look, { outcome: 'done', fix: { outcome: 'refused', why: 'no_change' } });
    await send(request.MACHINE, requestKey(app.id, 10), 'FixAsked', { appId: app.id, issueNumber: 10, sessionId: 777, head: 'e'.repeat(40) }, { kind: 'system' });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    const refused = (await events('bot-change', 'session:777', 'FixRefused')).at(-1);
    assert.deepEqual([refused.payload.head, refused.payload.why], ['e'.repeat(40), 'no_change']);
    assert.equal((await inst(request.MACHINE, requestKey(app.id, 10))).state, 'idle');
    assert.equal(await row(app.id, 10), undefined, 'nothing owed');
    // A fix that went first leaves what people said owed to the next look.
    let looks = 0;
    work.answer.set(request.WORK.look, () => (++looks === 1
      ? { outcome: 'done', fix: { outcome: 'looked' }, owe: [{ reason: 'changed', priority: 2, changedBy: 'github' }] }
      : { outcome: 'done' }));
    await send(request.MACHINE, requestKey(app.id, 10), 'FixAsked', { appId: app.id, issueNumber: 10, sessionId: 777, head: 'f'.repeat(40) }, { kind: 'system' });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    await settle();
    const tail = calls(request.WORK.look).filter((c) => c.input.issueNumber === 10).slice(-2);
    assert.deepEqual(tail.map((c) => c.input.owed.reason), ['checks_failing', 'changed'], 'the fix first, then the reply');
    assert.equal(tail[1].input.owed.changedBy, 'github');
  });

  await t.test('L7: a fix asked for a request held for its payer\'s week is not held by it', async () => {
    reset();
    work.answer.set(request.WORK.look, { outcome: 'held', until: new Date(Date.now() + 86400000).toISOString() });
    await owe(app.id, 11);
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    assert.ok((await row(app.id, 11)).held_until, 'held');
    assert.equal((await row(app.id, 11)).held_reason, 'allowance', '#6357: recorded as the payer\'s week');
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await sendOnly(request.MACHINE, requestKey(app.id, 11), 'FixAsked', { appId: app.id, issueNumber: 11, sessionId: 778, head: 'd'.repeat(40) }, { kind: 'system' });
    assert.equal((await row(app.id, 11)).held_until, null);
    assert.equal((await row(app.id, 11)).reason, 'checks_failing');
    await settle();
  });

  // #6377: a request held for its payer's spent week is read again as soon
  // as a limit raise gives that week room, with no new ask.
  await t.test('allowance: a held look is released when its payer\'s week gets room', async () => {
    reset();
    const bot_ = require('../src/services/homeroom-bot');
    const app4 = await mkApp('allowance');
    const payer = await user('payer');
    await requester(app4.id, 1, payer.id);
    await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, charged, payer_user_id, cost_usd)
       VALUES ($1, 1, 'live', 'ready', TRUE, $2, 1.01)`, [app4.id, payer.id]);
    await setting('homeroom_bot_user_weekly_cents', '100');
    work.answer.set(request.WORK.look, { outcome: 'held', until: new Date(Date.now() + 3 * 86400000).toISOString() });
    await owe(app4.id, 1, { payer: payer.id });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    assert.ok((await row(app4.id, 1)).held_until, 'held for its week');
    const owedBefore = (await events(request.MACHINE, requestKey(app4.id, 1), 'Owed')).length;
    // The admin raises the limit. The machine releases the hold, and the
    // lane's next pass reads it: no new ask.
    work.answer.set(request.WORK.look, { outcome: 'done' });
    assert.deepEqual(await bot_.writeSettings(pool, { userWeeklyCents: 200 }, ada.id), { ok: true });
    await rt.drain();
    const i = await inst(request.MACHINE, requestKey(app4.id, 1));
    assert.equal(i.state, 'reading', 'the lane granted the read');
    assert.equal(i.data.look.owed.heldUntil, null, 'the hold is gone');
    assert.equal((await row(app4.id, 1)).held_until, null, 'its row says it moves');
    assert.equal((await pool.query(
      'SELECT 1 FROM work_state_dirty WHERE app_id = $1 AND issue_number = 1', [app4.id])).rowCount, 1,
    'the screens rederive');
    assert.equal((await events(request.MACHINE, requestKey(app4.id, 1), 'Owed')).length, owedBefore, 'no new ask');
    await settle();
  });

  await t.test('build: a ready verdict waits for a build slot, is asked of bot-build, and its end frees the slot', async () => {
    reset();
    work.answer.set(request.WORK.look, { outcome: 'done', build: 501 });
    work.answer.set(request.WORK.build, { outcome: 'requested', key: 'run:501@w1' });
    await owe(app2.id, 12);
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    const i = await inst(request.MACHINE, requestKey(app2.id, 12));
    assert.equal(i.state, 'building');
    assert.deepEqual([i.data.build.runId, i.data.build.phase, i.data.build.key], [501, 'running', 'run:501@w1']);
    assert.equal(i.data.slot.kind, 'build');
    const b = calls(request.WORK.build).at(-1);
    assert.equal(b.input.runId, 501);
    // Its end, from bot-build.
    await send(request.MACHINE, requestKey(app2.id, 12), 'BuildEnded', { id: 501, outcome: 'done' },
      { kind: 'message', from: { machine: 'bot-build', key: 'run:501@w1', eventId: 1 } });
    const done = await inst(request.MACHINE, requestKey(app2.id, 12));
    assert.equal(done.state, 'idle');
    assert.equal(done.data.slot, null);
    // A build held for its payer's week waits for its slot again, held.
    work.answer.set(request.WORK.build, { outcome: 'held', until: new Date(Date.now() + 86400000).toISOString() });
    await send(request.MACHINE, requestKey(app2.id, 12), 'BuildOwed', { appId: app2.id, issueNumber: 12, runId: 502 });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    const held = await inst(request.MACHINE, requestKey(app2.id, 12));
    assert.equal(held.state, 'building');
    assert.equal(held.data.build.phase, 'waiting');
    assert.ok(held.data.build.heldUntil, 'held');
    const n = calls(request.WORK.build).length;
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal(calls(request.WORK.build).length, n, 'L9: a held build takes no slot');
    // #6377: a limit raise that gives the payer's week room releases the held
    // build: the lane looks again and this time takes it.
    const bot_ = require('../src/services/homeroom-bot');
    await requester(app2.id, 12, ada.id);
    await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, charged, payer_user_id, cost_usd)
       VALUES ($1, 12, 'live', 'ready', TRUE, $2, 1.01)`, [app2.id, ada.id]);
    await setting('homeroom_bot_user_weekly_cents', '100');
    work.answer.set(request.WORK.build, { outcome: 'requested', key: 'run:502@w1' });
    assert.deepEqual(await bot_.writeSettings(pool, { userWeeklyCents: 200 }, ada.id), { ok: true });
    await rt.drain();
    const freed = await inst(request.MACHINE, requestKey(app2.id, 12));
    assert.equal(freed.data.build.heldUntil, null, 'the hold is gone');
    await settle();
    assert.equal(calls(request.WORK.build).length, n + 1, 'the next lane pass takes the build');
  });

  // #6377: a raise that still leaves the payer at or over their cap releases
  // nothing: the hold and its words stay.
  await t.test('allowance: a raise still at or under the spend keeps the hold', async () => {
    reset();
    const bot_ = require('../src/services/homeroom-bot');
    const app6 = await mkApp('allowance-small');
    const payer = await user('payer2');
    await requester(app6.id, 1, payer.id);
    await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, charged, payer_user_id, cost_usd)
       VALUES ($1, 1, 'live', 'ready', TRUE, $2, 1.01)`, [app6.id, payer.id]);
    await setting('homeroom_bot_user_weekly_cents', '100');
    work.answer.set(request.WORK.look, { outcome: 'held', until: new Date(Date.now() + 3 * 86400000).toISOString() });
    await owe(app6.id, 1, { payer: payer.id });
    await send(lane.MACHINE, lane.KEY, 'Look', {});
    const before = (await row(app6.id, 1)).held_until;
    assert.ok(before, 'held');
    const looks = calls(request.WORK.look).length;
    // 101 cents is exactly what the week spent: still used up.
    assert.deepEqual(await bot_.writeSettings(pool, { userWeeklyCents: 101 }, ada.id), { ok: true });
    await settle();
    const q = await row(app6.id, 1);
    assert.equal(new Date(q.held_until).toISOString(), new Date(before).toISOString(), 'still held');
    assert.equal((await events(request.MACHINE, requestKey(app6.id, 1), 'AllowanceFreed')).length, 0, 'nothing released');
    assert.equal(calls(request.WORK.look).length, looks, 'not read');
  });

  // A live run waiting for its build that no instance holds (an older
  // release's, an append that never landed, one turned away while another
  // build ran) is told to its request by the lane's sweep, once a window.
  await t.test('builds owed: the sweep tells a request its waiting run no instance holds, once a window', async () => {
    reset();
    const bot_ = require('../src/services/homeroom-bot');
    const app5 = await mkApp('ponds-builds');
    const { rows: [run] } = await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, live_build_waiting_at) VALUES ($1, 3, 'live', 'ready', now()) RETURNING id`, [app5.id]);
    const told = [];
    const deps = { now: () => 1_000_000_000, platform: { async botBuildOwed(_db, p) {
      told.push(p);
      await rt.append(request.MACHINE, requestKey(p.appId, p.issueNumber), { type: 'BuildOwed', payload: p }, { requestKey: p.key, source: { kind: 'system', name: 'test' } });
      await rt.drain();
    } } };
    // The lane is not asked here: the request only takes the run.
    assert.equal(await bot_.sweepWaitingBuilds(pool, deps), 1);
    assert.equal(told[0].runId, Number(run.id));
    const i = await inst(request.MACHINE, requestKey(app5.id, 3));
    assert.equal(i.state, 'building');
    assert.equal(i.data.build.runId, Number(run.id));
    assert.equal(await bot_.sweepWaitingBuilds(pool, deps), 0, 'held now: not told again');
    await pool.query('UPDATE homeroom_bot_runs SET build_session_id = NULL, live_build_waiting_at = NULL WHERE id = $1', [run.id]);
  });

  await t.test('merged: what was owed before the merge is dropped, a look begun before stops', async () => {
    reset();
    const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions (app_id, user_id, branch_name, status) VALUES ($1, $2, 'main', 'paused') RETURNING id`, [app2.id, bot.id]);
    await oweOnly(app2.id, 13);
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal((await inst(request.MACHINE, requestKey(app2.id, 13))).state, 'reading');
    await sendOnly(request.MACHINE, requestKey(app2.id, 13), 'RequestMerged', { appId: app2.id, issueNumber: 13, before: new Date().toISOString() });
    assert.equal((await inst(request.MACHINE, requestKey(app2.id, 13))).state, 'idle');
    assert.ok((await queuedWork(TURN_STOP)).some((w) => w.input.sessionId === s.id), 'its turn is stopped');
    await settle();
  });

  await t.test('no request is adopted: the machine has no Adopted and no state for an older release\'s look', () => {
    const m = request.botRequest({ staging: false });
    assert.equal(m.events.has('Adopted'), false);
    assert.equal(m.states.has('older_turn'), false);
    assert.equal(m.create.has('Adopted'), false);
  });


  await t.test('L1: a look is never granted twice, and a newer ask during it is looked at after it, not dropped by its end', async () => {
    reset();
    const app3 = await mkApp('ponds');
    await oweOnly(app3.id, 30);
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    await sendOnly(lane.MACHINE, lane.KEY, 'Look', {});
    assert.equal((await queuedWork(request.WORK.look)).filter((w) => w.key === requestKey(app3.id, 30)).length, 1, 'one look');
    await oweOnly(app3.id, 30, { reason: 'dm_answer', priority: 0, requestedBy: ben.id });
    assert.equal((await inst(request.MACHINE, requestKey(app3.id, 30))).state, 'reading');
    assert.equal((await inst(request.MACHINE, requestKey(app3.id, 30))).data.owed.reason, 'dm_answer', 'kept for after the look');
    work.answer.set(request.WORK.look, { outcome: 'done' });
    await settle();
    assert.equal(calls(request.WORK.look).filter((c) => c.input.issueNumber === 30).length, 2, 'looked at again for the newer ask');
    assert.equal(calls(request.WORK.look).filter((c) => c.input.issueNumber === 30)[1].input.owed.reason, 'dm_answer');
  });
  // #6859: a read the bot owes itself after a plan could not be written is
  // held a few minutes before the lane may take it (the Owed event's
  // `waitMs`): its own wait (wait_until), never a hold for the payer's week,
  // so nothing about it reads as "on hold until Monday".
  await t.test('#6859: a debt the bot owes itself can wait a few minutes before the lane takes it', async () => {
    reset();
    const garden = await mkApp('orchards');
    await setting('homeroom_bot_mode', 'live');
    const waitMs = 3 * 60 * 1000;
    const before = Date.now();
    await oweOnly(garden.id, 9, { reason: 'plan_retry', priority: 2, waitMs });
    const i = await inst(request.MACHINE, requestKey(garden.id, 9));
    assert.equal(i.state, 'queued', 'owed, waiting');
    const q = await row(garden.id, 9);
    assert.equal(q.reason, 'plan_retry');
    assert.equal(q.started_at, null);
    assert.equal(q.held_until, null, 'not a hold for the payer\'s week');
    const until = new Date(q.wait_until).getTime();
    assert.ok(until >= before + waitMs - 5000 && until <= Date.now() + waitMs, `waits about three minutes (${q.wait_until})`);
    // The lane's candidates leave it out until the wait ends.
    const { rows: cands } = await pool.query(READ_CANDIDATES_SQL, [bot.id, []]);
    assert.ok(!cands.some((c) => Number(c.issue_number) === 9), 'not a candidate yet');
    // Its clock is the wait, so the lane is woken when it ends.
    const { rows: [next] } = await pool.query(NEXT_ELIGIBLE_SQL);
    assert.ok(new Date(next.at).getTime() <= until + 1000, 'the next look is when the wait ends');
    // A refresh that finds the request unchanged keeps a row the bot owes
    // itself (KEPT_WHILE_QUIET_REASONS): nothing read it, so it is still owed.
    await send(request.MACHINE, requestKey(garden.id, 9), 'NotOwed', { appId: garden.id, issueNumber: 9, quiet: true });
    assert.ok(await row(garden.id, 9), 'the wait and its read survive a quiet refresh');
    // Nothing about it is "on hold": the request page reads the wait, and
    // its newest failed plan, as Homeroom bot trying the plan again.
    const stage = require('../src/services/work-state').derive({ queue_id: q.id, enqueued_at: q.enqueued_at, wait_until: q.wait_until,
      build_ok: false, build_error: 'no plan could be written (the spec turn ended on an API error)' });
    assert.deepEqual([stage.stage, stage.line.code], ['planning', 'retry_plan']);
  });
});
