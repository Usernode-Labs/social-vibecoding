'use strict';

// Demo accounts against the full schema (services/demo-accounts/README.md):
// a door, copies made from its scenario, sign-ins through the ordinary
// sign-in route that each lease a copy of their own (two at once never the
// same one), the community seeded, the sweep, and a copy taken down.
// Skips without PostgreSQL unless TEST_DATABASE_URL is set.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const express = require('express');
const cookieParser = require('cookie-parser');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const logger = require('../src/services/logger');
for (const level of ['info', 'warn', 'error', 'debug']) logger[level] = () => {};

const doors = require('../src/services/demo-accounts/doors');
const copies = require('../src/services/demo-accounts/copies');
const scenarios = require('../src/services/demo-accounts/scenarios');
const teardown = require('../src/services/app-teardown');

test('demo doors and copies against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = 'demo_accounts_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  const config = { databaseUrl: String(url), jwtSecret: 'synthetic-test-only' };
  const routePool = require('../src/db/pool').getPool(config);
  let server = null;
  const realTeardown = teardown.teardownApp;
  t.after(async () => {
    teardown.teardownApp = realTeardown;
    if (server) await new Promise((resolve) => server.close(resolve));
    await routePool.end();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

  const { rows: [owner] } = await pool.query(
    `INSERT INTO users (username, password, is_admin, admin_readonly) VALUES ('door_maker', 'x', TRUE, FALSE) RETURNING *`);
  const scenario = scenarios.scenarioOf('volunteer-sheet');
  const PASSWORD = 'correct horse battery staple';

  let door;
  await t.test('a door must be a reserved name nobody holds', async () => {
    await assert.rejects(doors.create(pool, { name: 'demo', password: PASSWORD, scenario: scenario.id }, { actorId: owner.id }),
      (err) => err.code === 'name_not_reserved');
    await assert.rejects(doors.create(pool, { name: 'homeroom_demo', password: 'short', scenario: scenario.id }, { actorId: owner.id }),
      (err) => err.code === 'invalid_password');
    await assert.rejects(doors.create(pool, { name: 'homeroom_demo', password: PASSWORD, scenario: 'nope' }, { actorId: owner.id }),
      (err) => err.code === 'invalid_scenario');
    door = await doors.create(pool, { name: 'Homeroom_Demo', password: PASSWORD, scenario: scenario.id, poolSize: 2 }, { actorId: owner.id });
    assert.equal(door.name, 'homeroom_demo');
    assert.equal(door.poolSize, 2);
    assert.equal(door.leaseMinutes, 90);
    assert.equal(JSON.stringify(door).includes('hash'), false, 'the hash is never handed out');
    await assert.rejects(doors.create(pool, { name: 'homeroom_demo', password: PASSWORD, scenario: scenario.id }, { actorId: owner.id }),
      (err) => err.code === 'name_taken');
  });

  const doorRow = async () => (await pool.query('SELECT * FROM demo_doors WHERE id = $1', [door.id])).rows[0];
  const made = [];

  await t.test('a copy is a presenter, a made-up cast and a project of its own', async () => {
    for (let i = 0; i < 2; i += 1) made.push(await copies.provision(pool, await doorRow()));
    assert.notEqual(made[0].appId, made[1].appId, 'two copies, two projects');
    const { rows: [copy] } = await pool.query('SELECT * FROM demo_copies WHERE id = $1', [made[0].copyId]);
    assert.equal(copy.state, 'provisioning');
    assert.equal(copy.phase, 'app');
    assert.equal(copy.scenario_version, scenario.version);
    const { rows: [presenter] } = await pool.query('SELECT * FROM users WHERE id = $1', [copy.presenter_id]);
    assert.equal(presenter.username, `sam_${copy.id}`);
    assert.equal(presenter.display_name, 'Sam Rivera');
    assert.ok(presenter.test_account_created_at, 'a test account: its votes count on a test account\'s app only');
    assert.equal(presenter.test_account_created_by, owner.id);
    assert.equal(presenter.has_platform_access, true);
    assert.equal(presenter.needs_username_choice, false);
    assert.equal(presenter.needs_communities_choice, false);
    assert.equal(presenter.getting_started_gate, false);
    assert.equal(presenter.is_synthetic, false);
    assert.equal(presenter.demo_copy_id, copy.id);
    const { rows: homeroom } = await pool.query(
      `SELECT 1 FROM community_members cm JOIN apps a ON a.community_id = cm.community_id
        WHERE a.self_hosted = TRUE AND cm.user_id = $1`, [presenter.id]);
    assert.equal(homeroom.length, 0, 'not a member of the Homeroom community');

    const castIds = Object.values(copy.cast_ids);
    assert.equal(castIds.length, scenario.cast.length);
    const { rows: cast } = await pool.query('SELECT * FROM users WHERE id = ANY($1::int[])', [castIds]);
    assert.ok(cast.every((u) => u.is_synthetic && u.demo_copy_id === copy.id));
    assert.deepEqual(cast.map((u) => u.display_name).sort(), scenario.cast.map((c) => c.displayName).sort());

    const { rows: [app] } = await pool.query('SELECT * FROM apps WHERE id = $1', [copy.app_id]);
    assert.equal(app.created_by, presenter.id);
    assert.equal(app.status, 'creating');
    assert.equal(app.template, 'signup-shifts');
    assert.equal(app.view_visibility, 'private');
    assert.equal(app.governance_rules.preset, 'two_yeses');
    assert.equal(app.demo_partner_id, copy.cast_ids.tom, 'the open change\'s author');
    const { rows: members } = await pool.query(
      `SELECT user_id FROM app_collaborators WHERE app_id = $1 AND status = 'member'`, [app.id]);
    assert.equal(members.length, 1 + scenario.cast.length);
  });

  await t.test('the community is seeded: its chat, its past changes and its plays', async () => {
    const { rows: [copy] } = await pool.query('SELECT * FROM demo_copies WHERE id = $1', [made[0].copyId]);
    const { rows: [app] } = await pool.query('SELECT * FROM apps WHERE id = $1', [copy.app_id]);
    const { rows: users } = await pool.query('SELECT id, username FROM users WHERE demo_copy_id = $1', [copy.id]);
    const byId = new Map(users.map((u) => [u.id, u]));
    const who = { presenter: byId.get(copy.presenter_id) };
    for (const [k, id] of Object.entries(copy.cast_ids)) who[k] = byId.get(id);
    await pool.query(`UPDATE demo_copies SET phase = 'seed' WHERE id = $1`, [copy.id]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await copies.seedCommunity(client, { copy, scenario, app, who });
      await client.query('COMMIT');
    } finally { client.release(); }

    const { rows: roots } = await pool.query(
      'SELECT * FROM chat_messages WHERE app_id = $1 AND thread_type IS NULL ORDER BY id', [app.id]);
    assert.equal(roots.length, scenario.chat.length);
    assert.ok(roots.every((m, i) => i === 0 || m.created_at >= roots[i - 1].created_at), 'in time order by id');
    const { rows: [{ n: replies }] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM chat_messages WHERE app_id = $1 AND thread_type = 'message'`, [app.id]);
    assert.equal(replies, scenario.chat.reduce((n, p) => n + (p.replies || []).length, 0));
    const { rows: merged } = await pool.query(
      `SELECT * FROM chat_sessions WHERE app_id = $1 AND status = 'merged' ORDER BY pr_number`, [app.id]);
    assert.deepEqual(merged.map((m) => m.pr_number), [1, 2]);
    assert.ok(merged.every((m) => m.live_at));
    const { rows: [{ next_number: next }] } = await pool.query('SELECT next_number FROM app_numbers WHERE app_id = $1', [app.id]);
    assert.equal(next, 3, 'the open change gets the next number');
    const { rows: [{ n: votes }] } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM pr_votes WHERE session_id = ANY($1::int[])', [merged.map((m) => m.id)]);
    assert.equal(votes, scenario.pastChanges.reduce((n, c) => n + c.yes.length + c.no.length, 0));
    const { rows: [{ plays }] } = await pool.query(
      'SELECT SUM(plays)::int AS plays FROM app_visitor_plays WHERE app_id = $1', [app.id]);
    assert.equal(plays, scenario.popularity.opens);
    const { rows: [copyAfter] } = await pool.query('SELECT phase FROM demo_copies WHERE id = $1', [copy.id]);
    assert.equal(copyAfter.phase, 'change');
  });

  // Ready, as the clock leaves them once their change is up.
  await pool.query(`UPDATE demo_copies SET state = 'ready', phase = NULL, ready_at = NOW() WHERE id = ANY($1::int[])`,
    [made.map((m) => m.copyId)]);

  const app = express();
  app.use(express.json(), cookieParser());
  app.use(require('../src/routes/auth').authRoutes(config));
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const signIn = (username, password) => fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
  });

  await t.test('the door\'s password is checked, and a wrong one opens nothing', async () => {
    const res = await signIn('homeroom_demo', 'not the password at all');
    assert.equal(res.status, 401);
    const { rows } = await pool.query(`SELECT id FROM demo_copies WHERE state = 'leased'`);
    assert.equal(rows.length, 0);
  });

  const leased = [];
  await t.test('two presenters signing in at once each get a copy of their own', async () => {
    const [a, b] = await Promise.all([signIn('homeroom_demo', PASSWORD), signIn(' HOMEROOM_DEMO', PASSWORD)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const ua = (await a.json()).user;
    const ub = (await b.json()).user;
    assert.notEqual(ua.id, ub.id, 'different presenters');
    assert.match(a.headers.get('set-cookie') || '', /=/, 'a session cookie');
    const { rows } = await pool.query(`SELECT * FROM demo_copies WHERE state = 'leased' ORDER BY id`);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.presenter_id).sort(), [ua.id, ub.id].sort());
    assert.ok(rows.every((r) => r.lease_expires_at > r.leased_at));
    const { rows: sessions } = await pool.query('SELECT user_id FROM sessions WHERE user_id = ANY($1::int[])', [[ua.id, ub.id]]);
    assert.equal(sessions.length, 2);
    leased.push(...rows);
  });

  await t.test('a third presenter is told every copy is in use', async () => {
    const res = await signIn('homeroom_demo', PASSWORD);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'demo_busy');
  });

  await t.test('the sweep refills the pool and finds the lease whose presenter signed out', async () => {
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [leased[0].presenter_id]);
    await pool.query(`UPDATE demo_copies SET leased_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`, [leased[0].id]);
    const out = await copies.sweep(pool);
    assert.equal(out.started.length, 1, 'one copy started for the door short of its pool');
    const retire = out.items.filter((i) => i.input.action === 'retire').map((i) => i.input.copyId);
    assert.deepEqual(retire, [leased[0].id], 'the signed-out one, not the one still in use');
    assert.ok(out.items.some((i) => i.input.action === 'advance'), 'the new copy is advanced');
  });

  await t.test('a copy taken down leaves no presenter, no cast and no project', async () => {
    const removed = [];
    teardown.teardownApp = async (p, _config, target, { userId }) => {
      removed.push({ appId: target.id, userId });
      await p.query('DELETE FROM apps WHERE id = $1', [target.id]);
    };
    const copy = leased[0];
    const out = await copies.retire(pool, config, copy.id);
    assert.equal(out.retired, true, JSON.stringify(out));
    assert.deepEqual(removed, [{ appId: copy.app_id, userId: copy.presenter_id }]);
    const { rows: [after] } = await pool.query('SELECT * FROM demo_copies WHERE id = $1', [copy.id]);
    assert.equal(after.state, 'retired');
    const { rows: [presenter] } = await pool.query('SELECT anonymised_at FROM users WHERE id = $1', [copy.presenter_id]);
    assert.ok(presenter.anonymised_at, 'the presenter account is deleted');
    const { rows: cast } = await pool.query('SELECT 1 FROM users WHERE id = ANY($1::int[])', [Object.values(copy.cast_ids)]);
    assert.equal(cast.length, 0, 'the cast is gone');
    const again = await signIn(`sam_${copy.id}`, PASSWORD);
    assert.equal(again.status, 401, 'nobody signs in as the presenter');
  });

  await t.test('a paused door opens nothing', async () => {
    await doors.update(pool, door.id, { enabled: false });
    const res = await signIn('homeroom_demo', PASSWORD);
    assert.equal(res.status, 401);
  });
});
