'use strict';

// Changes never built and quiet for 30 days are archived by themselves
// (src/services/never-built-archive.js), against the FULL PostgreSQL schema.
//
// Change 5000 on Homeroom's own project sat Underway as "Not moving" for
// months: paused, no branch, no pull request, nothing ever built. Pinned
// here:
//   - the selection: a never-built quiet change is picked; one with a
//     branch, a pull request, a commit, a vote, a running turn, an open work
//     order, recent activity, a recent message or a recent Unarchive is not,
//     nor one promoted, merged, already archived or a flow's headless
//     session;
//   - the 30-day boundary, read off the latest of its activity;
//   - the cap per run, oldest quiet first;
//   - idempotence: a second run archives nothing more;
//   - the kill switch: 'off' runs nothing, 'dry_run' archives nothing, and
//     nothing stored means on;
//   - it goes through session-lifecycle's archiveSession with reason
//     'never-built' and no user (the system), the path a person's Archive
//     takes. The thread line that close writes is pinned with the machine
//     (tests/workflow-proposal-postgres.test.js, P13c).
//
// Like the repository's other postgres tests it skips when no database is
// reachable, unless TEST_DATABASE_URL insists on one.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const archive = require('../src/services/never-built-archive');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('never-built quiet changes are archived, against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `never_built_${crypto.randomBytes(6).toString('hex')}`;
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const { rows: [owner] } = await pool.query(`INSERT INTO users (username, password) VALUES ('batun_fake', 'x') RETURNING id`);
  const { rows: [voter] } = await pool.query(`INSERT INTO users (username, password) VALUES ('voter_fake', 'x') RETURNING id`);
  const { rows: [app] } = await pool.query(
    `INSERT INTO apps (name, slug, status, repo_url) VALUES ('plant-pal', 'plant-pal', 'running', 'https://github.com/acme/plant-pal')
     RETURNING id`);

  // A change, `days` quiet (created and last active that long ago), with the
  // columns given set.
  const change = async (days, cols = {}) => {
    const { rows: [s] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, created_at, last_activity_at)
       VALUES ($1, $2, 'paused', NOW() - make_interval(days => $3::int), NOW() - make_interval(days => $3::int))
       RETURNING id`, [app.id, owner.id, days]);
    const keys = Object.keys(cols);
    if (keys.length) {
      await pool.query(
        `UPDATE chat_sessions SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
        [s.id, ...keys.map((k) => cols[k])]);
    }
    return Number(s.id);
  };
  const picked = async (opts) => (await archive.candidates(pool, opts)).map((r) => Number(r.id));
  const clearAll = () => pool.query('DELETE FROM chat_sessions');
  // wf_events is written by the workflow kernel's transitions only.
  const asTransition = async (fn) => {
    const c = await pool.connect();
    try { await c.query(`BEGIN; SET LOCAL app.wf_writer = 'transition'`); await fn(c); await c.query('COMMIT'); }
    catch (err) { await c.query('ROLLBACK').catch(() => {}); throw err; } finally { c.release(); }
  };

  await t.test('the selection: never built and quiet, and nothing else', async () => {
    const SHA = 'a'.repeat(40);
    const quiet = await change(45);
    const quietActive = await change(40, { status: 'active' });
    const skip = {
      branch: await change(45, { branch_name: 'dev/batun-1' }),
      pr: await change(45, { pr_number: 77 }),
      checksCommit: await change(45, { checks_commit_sha: SHA }),
      staged: await change(45, { staging_commit_sha: SHA }),
      handoff: await change(45, { handoff_uploaded_sha: SHA }),
      imported: await change(45, { imported_pr_head_sha: SHA }),
      promoted: await change(45, { status: 'promoted', promoted_at: new Date() }),
      merged: await change(45, { status: 'merged', merged_at: new Date() }),
      archived: await change(45, { status: 'archived', archived_at: new Date() }),
      headless: await change(45, { is_headless: true }),
      flow: await change(45, { workflow_owner: 'bot-build/run:12' }),
      running: await change(45, { active_turn: JSON.stringify({ owner: 'turn:1' }) }),
      active: await change(5),
      voted: await change(45),
      message: await change(45),
      threadLine: await change(45),
      reopened: await change(45),
      reopenedKept: await change(45),
      workOrder: await change(45),
    };
    await pool.query(`INSERT INTO pr_votes (session_id, user_id, vote) VALUES ($1, $2, 'yes')`, [skip.voted, voter.id]);
    await pool.query(`INSERT INTO chat_session_messages (session_id, role, content) VALUES ($1, 'user', 'still on it')`, [skip.message]);
    await pool.query(
      `INSERT INTO chat_messages (app_id, content, msg_type, thread_type, thread_ref) VALUES ($1, 'a word', 'message', 'session', $2)`,
      [app.id, skip.threadLine]);
    await asTransition((c) => c.query(
      `INSERT INTO wf_events (machine, key, app_id, type, payload, source, request_key, status)
       VALUES ('proposal', $1, $2, 'Reopen', '{}'::jsonb, '{"kind":"route","name":"reopen"}'::jsonb, $3, 'pending')`,
      [`session:${skip.reopened}`, app.id, `reopen-${skip.reopened}`]));
    // A reopen the proposal instance keeps, its event trimmed away.
    await asTransition((c) => c.query(
      `INSERT INTO wf_instances (machine, key, app_id, state, data, machine_version)
       VALUES ('proposal', $1, $2, 'underway', jsonb_build_object('reopenedAt', now()), 1)
       ON CONFLICT (machine, key) DO UPDATE SET data = wf_instances.data || jsonb_build_object('reopenedAt', now())`,
      [`session:${skip.reopenedKept}`, app.id]));
    await pool.query(
      `INSERT INTO external_agent_tasks (user_id, app_id, fork_owner, fork_repo, branch_name, base_sha, origin_session_id, status)
       VALUES ($1, $2, 'o', 'r', 'b', $3, $4, 'open')`, [owner.id, app.id, SHA, skip.workOrder]);

    const got = await picked();
    assert.deepEqual(got.sort((a, b) => a - b), [quiet, quietActive].sort((a, b) => a - b));
    for (const [why, id] of Object.entries(skip)) assert.ok(!got.includes(id), `${why} is never picked`);
    await clearAll();
  });

  await t.test('the 30-day boundary, read off the latest activity', async () => {
    const over = await change(31);
    const under = await change(29);
    const oldButActive = await change(60, { last_activity_at: new Date(Date.now() - 29 * 86400000) });
    const exactlyEdge = await change(60, { last_activity_at: new Date(Date.now() - 30 * 86400000 + 60000) });
    const got = await picked();
    assert.deepEqual(got, [over]);
    assert.ok(!got.includes(under) && !got.includes(oldButActive) && !got.includes(exactlyEdge));
    assert.equal(archive.QUIET_DAYS, 30);
    await clearAll();
  });

  await t.test('the cap per run, oldest quiet first; a second run archives nothing more; the system archives it', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await change(100 - i));
    const asked = [];
    const sessionLifecycle = {
      async archiveSession(args) {
        asked.push(args);
        await pool.query(`UPDATE chat_sessions SET status = 'archived', archived_at = NOW(), close_reason = $2 WHERE id = $1`,
          [args.sessionId, args.reason]);
        return { archived: true };
      },
    };
    const first = await archive.sweep(pool, { cap: 3, deps: { sessionLifecycle, mode: 'on' } });
    assert.deepEqual(first.archived, ids.slice(0, 3), 'the three quiet longest');
    assert.equal(first.found, 3);
    for (const a of asked) {
      assert.equal(a.reason, 'never-built');
      assert.equal(a.from, 'paused');
      assert.equal(a.userId, undefined, 'no person: the system archives it');
    }
    const second = await archive.sweep(pool, { cap: 3, deps: { sessionLifecycle, mode: 'on' } });
    assert.deepEqual(second.archived, ids.slice(3));
    const third = await archive.sweep(pool, { cap: 3, deps: { sessionLifecycle, mode: 'on' } });
    assert.deepEqual([third.found, third.archived.length], [0, 0], 'idempotent');
    assert.equal(asked.length, 5, 'each archived once');
    assert.equal(archive.BATCH_CAP, 50);
    // A refusal is skipped and found again next run.
    const refused = await change(50);
    const no = await archive.sweep(pool, { deps: { mode: 'on', sessionLifecycle: { archiveSession: async () => ({ archived: false }) } } });
    assert.deepEqual([no.archived, no.skipped], [[], [refused]]);
    assert.deepEqual(await picked(), [refused]);
    await clearAll();
  });

  await t.test('the kill switch: on by default, off runs nothing, dry_run archives nothing', async () => {
    const id = await change(40);
    let calls = 0;
    const sessionLifecycle = { async archiveSession() { calls++; return { archived: true }; } };
    assert.equal(await archive.mode(pool), 'on', 'nothing stored is on');

    await archive.set(pool, { value: 'off', actorId: owner.id });
    assert.equal(await archive.mode(pool), 'off');
    const off = await archive.sweep(pool, { deps: { sessionLifecycle } });
    assert.deepEqual([off.mode, off.found, calls], ['off', 0, 0]);

    await archive.set(pool, { value: 'dry_run', actorId: owner.id });
    const dry = await archive.sweep(pool, { deps: { sessionLifecycle } });
    assert.deepEqual([dry.mode, dry.found, dry.archived.length, calls], ['dry_run', 1, 0, 0]);
    assert.equal((await pool.query('SELECT status FROM chat_sessions WHERE id = $1', [id])).rows[0].status, 'paused');

    await archive.set(pool, { value: null });
    const on = await archive.sweep(pool, { deps: { sessionLifecycle } });
    assert.deepEqual([on.mode, on.archived, calls], ['on', [id], 1]);

    const payload = await archive.adminPayload(pool);
    assert.deepEqual([payload.mode, payload.source, payload.quietDays, payload.batchCap], ['on', 'default', 30, 50]);
    assert.equal(archive.validate('sometimes'), 'mode must be "on", "off", "dry_run", or null for the default.');
    for (const ok of ['on', 'off', 'dry_run', null]) assert.equal(archive.validate(ok), null);
  });
});
