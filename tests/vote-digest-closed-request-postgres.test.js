'use strict';

// #7485: closing a request left the nightly email about it. Both reads that
// tell people what is waiting — the daily vote digest's PENDING_SQL and the
// weekly digest's readWeek open query — leave out a change Homeroom bot built
// for a request that has since been closed. The change itself is untouched
// (its chat_sessions.status stays 'promoted'), and the rule is read on each
// sweep, so reopening the request brings it back with nothing stored.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/vote-digest-closed-request-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const { PENDING_SQL } = require('../src/services/vote-digest');
const weekly = require('../src/services/weekly-digest');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a closed request is left out of both digests', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `vote_digest_closed_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4, connectionTimeoutMillis: 10000 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));

  const user = async (username, synthetic = false) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access, is_synthetic) VALUES ($1, 'x', TRUE, $2) RETURNING id`,
    [username, synthetic],
  )).rows[0].id;
  const bot = await user('homeroom_bot', true);
  const maker = await user('maker_digest');
  const stakeholder = await user('stakeholder_digest');

  const project = async (slug) => {
    const { rows: [inserted] } = await pool.query(
      `INSERT INTO apps (name, slug, status, created_by, view_visibility, collab_visibility)
       VALUES ($1, $1, 'running', $2, 'private', 'private') RETURNING id`,
      [slug, maker],
    );
    const app = (await pool.query('SELECT id, community_id FROM apps WHERE id = $1', [inserted.id])).rows[0];
    // A stakeholder is a member who keeps the app on Home (app_stakes).
    await pool.query('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2)', [app.community_id, stakeholder]);
    await pool.query('INSERT INTO app_favorites (app_id, user_id) VALUES ($1, $2)', [app.id, stakeholder]);
    return app;
  };
  const app = await project('digest-closed-request');

  let branch = 0;
  const change = async (promotedAt) => {
    const id = (await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, session_title, promoted_at)
       VALUES ($1, $2, $3, 'promoted', 'A change', $4) RETURNING id`,
      [app.id, bot, `b/${branch += 1}`, promotedAt],
    )).rows[0].id;
    // Open for votes, as the work-state sweep would store it.
    await pool.query(
      `INSERT INTO work_states (app_id, item_kind, item_ref, session_id, stage, vote_open)
       VALUES ($1, 'change', $2, $2, 'up_for_vote', TRUE)`,
      [app.id, id],
    );
    return id;
  };
  const request = async (number, state = 'open') => (await pool.query(
    `INSERT INTO requests (app_id, number, title, state) VALUES ($1, $2, $3, $4) RETURNING id`,
    [app.id, number, `Request ${number}`, state],
  )).rows[0].id;
  const setState = (requestId, state) => pool.query(
    'UPDATE requests SET state = $2 WHERE id = $1', [requestId, state]);
  // A bot run linking a change to a request, through either column.
  const run = (issueNumber, sessionId, { via = 'proposal' } = {}) => pool.query(
    `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_ok, build_session_id, proposal_session_id)
     VALUES ($1, $2, 'live', 'ready', TRUE, $3, $4)`,
    [app.id, issueNumber, via === 'build' ? sessionId : null, via === 'proposal' ? sessionId : null],
  );

  const pending = async () => {
    const { rows } = await pool.query(PENDING_SQL, ['24']);
    const row = rows.find((r) => Number(r.user_id) === stakeholder);
    return row ? { pending: Number(row.pending), only: row.only_session_id == null ? null : Number(row.only_session_id) } : null;
  };
  const openIds = async () => {
    const { open } = await weekly.readWeek(pool, app.id, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
    return open.map((r) => Number(r.id)).sort((a, b) => a - b);
  };
  const statusOf = async (sessionId) => (await pool.query(
    'SELECT status FROM chat_sessions WHERE id = $1', [sessionId])).rows[0].status;

  // Session A: built for request #1, which is open. Session B: no request.
  const a = await change('2026-12-01T10:00:00Z');
  const b = await change('2026-12-02T10:00:00Z');
  const requestOne = await request(1);
  await run(1, a);

  await t.test('while the request is open, both changes count', async () => {
    assert.deepEqual(await pending(), { pending: 2, only: null });
    assert.deepEqual(await openIds(), [a, b].sort((x, y) => x - y));
  });

  await t.test('closing the request drops its change from both', async () => {
    await setState(requestOne, 'closed');
    assert.deepEqual(await pending(), { pending: 1, only: b });
    assert.deepEqual(await openIds(), [b]);
    assert.equal(await statusOf(a), 'promoted', 'the change itself is untouched');
  });

  await t.test('reopening the request brings it back', async () => {
    await setState(requestOne, 'open');
    assert.deepEqual(await pending(), { pending: 2, only: null });
    assert.deepEqual(await openIds(), [a, b].sort((x, y) => x - y));
  });

  await t.test('a change built for two requests stays while any one is open', async () => {
    const requestTwo = await request(2, 'closed');
    await run(2, a);
    // Request #1 is open, #2 is closed: A still counts.
    assert.deepEqual(await pending(), { pending: 2, only: null });
    assert.ok((await openIds()).includes(a));
    // With both closed it is dropped again.
    await setState(requestOne, 'closed');
    assert.deepEqual(await pending(), { pending: 1, only: b });
    assert.ok(!(await openIds()).includes(a));
    await setState(requestOne, 'open');
    await setState(requestTwo, 'open');
    assert.deepEqual(await pending(), { pending: 2, only: null });
  });

  await t.test('a link through build_session_id counts the same way', async () => {
    const c = await change('2026-12-03T10:00:00Z');
    const requestThree = await request(3);
    await run(3, c, { via: 'build' });
    assert.deepEqual(await pending(), { pending: 3, only: null });
    assert.ok((await openIds()).includes(c));

    await setState(requestThree, 'closed');
    assert.deepEqual(await pending(), { pending: 2, only: null });
    assert.ok(!(await openIds()).includes(c));
    assert.equal(await statusOf(c), 'promoted');

    await setState(requestThree, 'open');
    assert.deepEqual(await pending(), { pending: 3, only: null });
  });

  await t.test('a change whose request has no requests row is kept', async () => {
    const d = await change('2026-12-04T10:00:00Z');
    await run(999, d); // no requests row for #999
    assert.ok((await openIds()).includes(d), 'a run we cannot read never hides anything');
    assert.equal((await pending()).pending, 4);
  });
});
