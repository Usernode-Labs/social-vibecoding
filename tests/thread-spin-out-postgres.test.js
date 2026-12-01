'use strict';

// 1 Dec 2026: a change still open when the request it was for closes goes on
// in a thread of its own (services/thread-spin-out.js, the migration
// `request-closed-changes-spin-out`). Request #7081 closed by vote while PR
// #7082, started for it, stayed open in its thread, so the change's every
// address opened a closed request. Against the REAL schema in a throwaway
// database, this pins:
//
//   1. The sweep moves an open change out of a closed request's thread into
//      one named by its pull request, with its replies and its votes; its
//      address no longer opens the request; the request's page names it
//      (`spunOut`) and its own page says what it was for (`spunOutOf`).
//   2. What stays: a merged change (the one that closed it), a change already
//      closed, and a change for a request still open in the thread. Nothing
//      moves while the close is younger than the grace, and a second run
//      moves nothing (it is its own backfill).
//   3. Relinking a spun-out change does not carry it back.
//   4. A pull request number some request has gives the thread no number.
//   5. A rival up for a vote that went on in its own thread is still closed
//      by its request's close vote (closeThreadChanges).
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/thread-spin-out-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a change goes on in its own thread when its request closes', { timeout: 180000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = `thread_spin_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  const migrations = require('../src/db/schema-migrations');
  await migrations.applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await migrations.applySchemaWithLockRetry(pool);
  require('../src/db/pool').getPool = () => pool;
  const threads = require('../src/services/threads');
  const spin = require('../src/services/thread-spin-out');

  const user = async (username) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access) VALUES ($1, 'x', TRUE) RETURNING id, username`, [username])).rows[0];
  const [ana, dewi, maya] = [await user('so_ana'), await user('so_dewi'), await user('so_maya')];
  const makeApp = async (slug) => (await pool.query(
    `INSERT INTO apps (name, slug, status, view_visibility, collab_visibility)
     VALUES ($1, $2, 'running', 'public', 'public') RETURNING id, slug`, [slug, slug])).rows[0];
  const makeRequest = (appId, number, by) => pool.query(
    'INSERT INTO requests (app_id, number, title, created_by) VALUES ($1, $2, $3, $4)',
    [appId, number, `Request ${number}`, by.id]);
  const closeRequest = (appId, number, ago = '2 days') => pool.query(
    `UPDATE requests SET state = 'closed', state_reason = 'completed', closed_at = NOW() - $3::interval
      WHERE app_id = $1 AND number = $2`, [appId, number, ago]);
  const change = async (appId, by, { pr = null, linked = [], status = 'active', from = null } = {}) => (await pool.query(
    `INSERT INTO chat_sessions (app_id, user_id, status, linked_issues, created_from_issue_number, pr_number, pr_title, branch_name)
     VALUES ($1, $2, $3, $4::int[], $5, $6, $7, $8) RETURNING id, thread_id`,
    [appId, by.id, status, linked, from, pr, `Change ${pr || 'draft'}`, `feature/${pr || crypto.randomBytes(3).toString('hex')}`])).rows[0];
  const reply = (appId, who, sessionId, content) => pool.query(
    `INSERT INTO chat_messages (app_id, user_id, content, thread_type, thread_ref) VALUES ($1, $2, $3, 'session', $4)`,
    [appId, who.id, content, sessionId]);
  const threadIdOf = async (sessionId) => Number((await pool.query(
    'SELECT thread_id FROM chat_sessions WHERE id = $1', [sessionId])).rows[0].thread_id);
  const threadOf = async (appId, number) => Number((await threads.threadForNumber(pool, { appId, number })).id);

  const app = await makeApp('spin-club');
  await makeRequest(app.id, 100, ana);
  await makeRequest(app.id, 101, ana);
  const home = await threadOf(app.id, 100);
  const started = await change(app.id, dewi, { pr: 102, linked: [100], status: 'promoted' });
  const merged = await change(app.id, maya, { pr: 103, linked: [100], status: 'merged' });
  const shut = await change(app.id, maya, { pr: 104, linked: [100], status: 'archived' });
  assert.equal(await threadIdOf(started.id), home, 'the change starts on its request\'s page');
  await reply(app.id, maya, started.id, 'Looks good so far.');
  await pool.query(`INSERT INTO pr_votes (session_id, user_id, vote) VALUES ($1, $2, 'yes')`, [started.id, maya.id]);
  await pool.query('INSERT INTO thread_followers (thread_id, user_id, muted_at) VALUES ($1, $2, NOW())', [home, maya.id]);

  await t.test('nothing moves while the request is open, or closed less than the grace ago', async () => {
    assert.deepEqual(await spin.spinOutClosed(pool, { graceMs: 0 }), []);
    await closeRequest(app.id, 100, '0 seconds');
    assert.deepEqual(await spin.spinOutClosed(pool), [], 'the rivals a close closes go first');
    assert.equal(await threadIdOf(started.id), home);
  });

  await t.test('the open change goes on in its own thread, with its replies, votes and choices', async () => {
    await closeRequest(app.id, 100, '2 days');
    const moved = await spin.spinOutClosed(pool);
    assert.equal(moved.length, 1, JSON.stringify(moved));
    assert.equal(moved[0].sessionId, Number(started.id));
    const own = await threadIdOf(started.id);
    assert.notEqual(own, home);
    const { rows: [th] } = await pool.query('SELECT number, spun_out_of, spun_out_number, state FROM threads WHERE id = $1', [own]);
    assert.deepEqual({ number: th.number, of: Number(th.spun_out_of), request: th.spun_out_number, state: th.state },
      { number: 102, of: home, request: 100, state: 'open' }, 'named by its pull request, and it remembers the request');
    const { rows: replies } = await pool.query(
      `SELECT thread_id FROM chat_messages WHERE thread_type = 'session' AND thread_ref = $1`, [started.id]);
    assert.deepEqual(replies.map((r) => Number(r.thread_id)), [own], 'its reply came along');
    const { rows: votes } = await pool.query('SELECT 1 FROM pr_votes WHERE session_id = $1', [started.id]);
    assert.equal(votes.length, 1, 'its votes are its own');
    const { rows: [choice] } = await pool.query('SELECT muted_at FROM thread_followers WHERE thread_id = $1 AND user_id = $2', [own, maya.id]);
    assert.ok(choice && choice.muted_at, 'a Mute chosen on the request\'s thread comes along');
    assert.equal(await threads.requestHome(pool, { appId: app.id, sessionId: started.id, viewerId: dewi.id }), null,
      'its address opens its own page');
    assert.equal(await threadIdOf(merged.id), home, 'the change that closed it stays');
    assert.equal(await threadIdOf(shut.id), home, 'a closed change stays');
    assert.equal((await threads.threadForNumber(pool, { appId: app.id, number: 102, asChange: true })).id, String(own));
  });

  await t.test('the two pages say what happened', async () => {
    const request = await threads.threadPage(pool, { thread: await threads.threadById(pool, home), viewerId: ana.id });
    assert.deepEqual(request.spunOut.map((c) => [c.id, c.number]), [[Number(started.id), 102]]);
    assert.equal(request.spunOutOf, null);
    assert.ok(!request.items.some((i) => i.type === 'change' && i.id === Number(started.id)));
    const own = await threads.threadPage(pool, { thread: await threads.threadById(pool, await threadIdOf(started.id)), viewerId: ana.id });
    assert.equal(own.thread.lead, 'change');
    assert.equal(own.spunOutOf.number, 100);
    assert.equal(own.spunOutOf.title, 'Request 100');
    assert.ok(own.spunOutOf.closedAt, 'it says when the request closed');
    assert.deepEqual(own.spunOut, []);
  });

  await t.test('a second run moves nothing, and relinking does not carry it back', async () => {
    assert.deepEqual(await spin.spinOutClosed(pool, { graceMs: 0 }), []);
    const own = await threadIdOf(started.id);
    await pool.query('UPDATE chat_sessions SET linked_issues = $2::int[] WHERE id = $1', [started.id, [100, 101]]);
    assert.equal(await threadIdOf(started.id), own);
  });

  await t.test('a change for a request still open in the thread stays', async () => {
    const two = await makeApp('spin-two');
    await makeRequest(two.id, 200, ana);
    await makeRequest(two.id, 201, ana);
    const t200 = await threadOf(two.id, 200);
    // #201 joins #200's thread, as a merge leaves it.
    await pool.query('UPDATE requests SET thread_id = $3 WHERE app_id = $1 AND number = $2', [two.id, 201, t200]);
    const both = await change(two.id, dewi, { pr: 202, linked: [200, 201] });
    assert.equal(await threadIdOf(both.id), t200);
    await closeRequest(two.id, 200);
    assert.deepEqual(await spin.spinOutClosed(pool, { appId: two.id, graceMs: 0 }), []);
    await closeRequest(two.id, 201);
    assert.equal((await spin.spinOutClosed(pool, { appId: two.id, graceMs: 0 })).length, 1);
  });

  await t.test('a pull request number a request has gives the new thread none', async () => {
    const three = await makeApp('spin-three');
    await makeRequest(three.id, 300, ana);
    await makeRequest(three.id, 301, ana);
    const drafted = await change(three.id, dewi, { pr: 301, from: 300 });
    await pool.query('UPDATE chat_sessions SET thread_id = $2 WHERE id = $1', [drafted.id, await threadOf(three.id, 300)]);
    await closeRequest(three.id, 300);
    const [moved] = await spin.spinOutClosed(pool, { appId: three.id, graceMs: 0 });
    assert.ok(moved);
    const { rows: [th] } = await pool.query('SELECT number, spun_out_number FROM threads WHERE id = $1', [moved.to]);
    assert.equal(th.number, null);
    assert.equal(th.spun_out_number, 300);
  });

  await t.test('a rival that went on in its own thread still loses to the close vote', async () => {
    const four = await makeApp('spin-four');
    await makeRequest(four.id, 400, ana);
    const t400 = await threadOf(four.id, 400);
    const rival = await change(four.id, dewi, { pr: 401, linked: [400], status: 'promoted' });
    await closeRequest(four.id, 400);
    assert.equal((await spin.spinOutClosed(pool, { appId: four.id, graceMs: 0 })).length, 1);
    const archived = [];
    const closed = await threads.closeThreadChanges(pool, {
      appId: four.id, threadId: t400, closed: [400], closedBy: 400,
      deps: {
        lifecycle: { archiveSession: async ({ sessionId }) => { archived.push(sessionId); return { archived: true }; } },
        ws: { sendSystemMessage: async () => {} },
      },
    });
    assert.deepEqual(closed, [Number(rival.id)]);
    assert.deepEqual(archived, [Number(rival.id)]);
  });
});
