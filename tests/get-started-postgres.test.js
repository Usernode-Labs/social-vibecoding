'use strict';

// Get started's read (src/services/get-started.js STEPS_SQL), against the
// REAL schema in a throwaway PostgreSQL database: each of the seven steps is
// not done until the account does it, and what was done for the account, or
// to its own things, does not count.
//
//   try      ten seconds in an app somebody else made, not in their own
//   join     a community by choice, not the one every account is put in
//   vote     on somebody else's change, not their own
//   suggest  feedback sent
//   start    a project made
//   improve  a change live on their project after its first version
//   invite   an invite made to their own project
//
// Then the ✕: closed stays closed until another step is done.
//
// Skipped when no server is reachable, required when TEST_DATABASE_URL is
// set, like tests/onboarding-postgres.test.js.
//
// test:changed: when src/services/get-started.js (the SQL this runs is that module's)

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const getStarted = require('../src/services/get-started');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('Get started reads each step from what the account did, against the full schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = 'get_started_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  try {
    await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));

    const { rows: people } = await pool.query(
      `INSERT INTO users (username, password, has_platform_access) VALUES
         ('viewer', 'x', TRUE), ('maker', 'x', TRUE)
       RETURNING id, username`
    );
    const [viewer, maker] = people;
    const makeApp = async (slug, createdBy, fields = {}) => {
      const { rows } = await pool.query(
        `INSERT INTO apps (name, slug, created_by, self_hosted, status, view_visibility, collab_visibility)
         VALUES ($1, $1, $2, $3, 'running', 'public', 'public') RETURNING id`,
        [slug, createdBy, !!fields.selfHosted]
      );
      // The community is minted by a trigger after the insert.
      return (await pool.query('SELECT id, slug, community_id FROM apps WHERE id = $1', [rows[0].id])).rows[0];
    };
    const theirs = await makeApp('theirs', maker.id);
    const platform = await makeApp('homeroom', maker.id, { selfHosted: true });

    const done = async () => (await getStarted.buildPanel(pool, { id: viewer.id })).done;
    const panel = () => getStarted.buildPanel(pool, { id: viewer.id });

    // A new account has done nothing.
    assert.deepEqual(await panel(), { done: [], hidden: false, app: null });

    // ── try ───────────────────────────────────────────────────────────
    await pool.query(
      `INSERT INTO app_activity (app_id, user_id, date, seconds_spent) VALUES ($1, $2, CURRENT_DATE - 1, 6)`,
      [theirs.id, viewer.id]
    );
    assert.deepEqual(await done(), [], 'six seconds is a glance, not a try');
    await pool.query(
      `INSERT INTO app_activity (app_id, user_id, date, seconds_spent) VALUES ($1, $2, CURRENT_DATE, 6)`,
      [theirs.id, viewer.id]
    );
    assert.deepEqual(await done(), ['try'], 'twelve seconds across two days in one app is');

    // ── join ──────────────────────────────────────────────────────────
    // Whatever the schema's own triggers made of that visit, start from none.
    await pool.query('DELETE FROM community_members WHERE user_id = $1', [viewer.id]);
    await pool.query(
      `INSERT INTO community_members (community_id, user_id, source) VALUES ($1, $2, 'auto')`,
      [platform.community_id, viewer.id]
    );
    assert.deepEqual(await done(), ['try'], 'being put in the platform\'s community is not joining one');
    await pool.query(
      `INSERT INTO community_members (community_id, user_id, source) VALUES ($1, $2, 'joined')`,
      [theirs.community_id, viewer.id]
    );
    assert.deepEqual(await done(), ['try', 'join']);

    // ── start ─────────────────────────────────────────────────────────
    const mine = await makeApp('mine', viewer.id);
    assert.deepEqual(await done(), ['try', 'join', 'start']);
    assert.deepEqual((await panel()).app, { slug: 'mine', name: 'mine' });

    // ── vote ──────────────────────────────────────────────────────────
    const session = async (appId, userId, fields = {}) => (await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, merged_at, promoted_at, created_from_issue_number)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [appId, userId, fields.mergedAt || null, fields.promotedAt || null, fields.issue || null]
    )).rows[0].id;
    const own = await session(theirs.id, viewer.id);
    await pool.query(`INSERT INTO pr_votes (session_id, user_id, vote) VALUES ($1, $2, 'yes')`, [own, viewer.id]);
    assert.ok(!(await done()).includes('vote'), 'a vote on their own change is not the step');
    const makers = await session(theirs.id, maker.id);
    await pool.query(`INSERT INTO pr_votes (session_id, user_id, vote) VALUES ($1, $2, 'no')`, [makers, viewer.id]);
    assert.ok((await done()).includes('vote'), 'yes or no, on somebody else\'s change');

    // ── suggest ───────────────────────────────────────────────────────
    assert.ok(!(await done()).includes('suggest'));
    await pool.query(
      `INSERT INTO feedback_reports (user_id, target, description) VALUES ($1, 'platform', 'A back button on the map')`,
      [viewer.id]
    );
    assert.deepEqual(await done(), ['try', 'join', 'vote', 'suggest', 'start']);

    // ── improve ───────────────────────────────────────────────────────
    await pool.query(
      `INSERT INTO homeroom_bot_first_versions (app_id, user_id, brief, issue_number) VALUES ($1, $2, 'A trail log', 1)`,
      [mine.id, viewer.id]
    );
    await session(mine.id, null, { mergedAt: new Date(), issue: 1 });
    assert.ok(!(await done()).includes('improve'), 'the first version going live is not their improvement');
    await session(mine.id, viewer.id, { mergedAt: new Date() });
    assert.ok((await done()).includes('improve'), 'the change after it is');

    // ── invite ────────────────────────────────────────────────────────
    assert.ok(!(await done()).includes('invite'));
    await pool.query(
      `INSERT INTO community_invites (token, community_id, app_id, created_by, max_uses) VALUES ('tok-1', $1, $2, $3, 1)`,
      [mine.community_id, mine.id, viewer.id]
    );
    assert.deepEqual(await done(), [...getStarted.STEP_IDS]);

    // Both groups just finished: the one line, shown.
    assert.equal((await panel()).hidden, false);

    // ── the ✕ ─────────────────────────────────────────────────────────
    assert.deepEqual(await getStarted.close(pool, viewer.id), { ok: true });
    const closed = await panel();
    assert.equal(closed.hidden, true);
    assert.equal(closed.app, null, 'a hidden section asks for no project');
    const { rows: [flags] } = await pool.query('SELECT getting_started_seen FROM users WHERE id = $1', [viewer.id]);
    assert.ok(Date.parse(flags.getting_started_seen.get_started_closed) > 0, 'kept beside the first run\'s other marks');

    // The maker never pressed it and has only started projects: shown, with one step.
    assert.deepEqual((await getStarted.buildPanel(pool, { id: maker.id })).done, ['start']);
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await admin.end();
  }
});
