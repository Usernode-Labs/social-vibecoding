'use strict';

// #7788: a post made inside an app as a report target. Real SQL: the rule is
// in the queries, the new table and moderation_cases' CHECK.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client, Pool } = require('pg');
const moderation = require('../src/services/moderation');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a post inside an app can be reported by whoever can open the app (PostgreSQL)', async (t) => {
  const root = new Client({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await root.connect(); } catch (err) { await root.end().catch(() => {}); return t.skip(`Local test database unavailable: ${err.code}`); }
  const name = `moderation_app_post_test_${process.pid}`;
  let pool;
  try {
    await root.query(`CREATE DATABASE ${name}`);
    const url = new URL(DSN); url.pathname = `/${name}`;
    pool = new Pool({ connectionString: url.toString(), max: 5 });
    await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
    const addUser = async (username, admin = false) => (await pool.query(
      `INSERT INTO users (username, password, is_admin) VALUES ($1, 'unused-test-password', $2) RETURNING id, username`, [username, admin])).rows[0];
    const alice = await addUser('reporter'), bob = await addUser('creator');
    const admin = { ...await addUser('moderator', true), isAdmin: true, canAdminWrite: true };
    const addApp = async (slug, visibility) => (await pool.query(
      `INSERT INTO apps (name, slug, created_by, view_visibility, collab_visibility) VALUES ($1, $2, $3, $4, $4) RETURNING id`,
      [`App ${slug}`, slug, bob.id, visibility])).rows[0];
    const open = await addApp('open-app', 'public');
    await addApp('closed-app', 'private');
    const report = (who, target, extra = {}) => moderation.submitReport(pool, who,
      { targetType: 'app_post', target, reason: 'spam', detail: 'Please look', ...extra });
    const post = { app: 'open-app', postId: 'p-1', text: 'Reported\u0007 words', author: 'moderator' };

    await assert.rejects(report(null, post), { status: 401 });
    await assert.rejects(report(alice, { ...post, app: 'closed-app' }), { status: 404 }, 'an app the reporter cannot open');
    for (const bad of ['open-app', null, {}, { app: 'open-app' }, { ...post, postId: '' }, { ...post, postId: 5 },
      { ...post, postId: 'x'.repeat(201) }, { ...post, postId: 'a\nb' }, { ...post, postId: 'a\ud83d' }, { ...post, app: 'missing' }, { ...post, app: ['open-app'] }]) {
      await assert.rejects(report(alice, bad), { status: 404 }, JSON.stringify(bad));
    }
    assert.equal((await pool.query('SELECT 1 FROM moderation_app_posts')).rowCount, 0, 'a refused report leaves nothing');

    const first = await report(alice, post);
    assert.deepEqual([first.received, first.duplicate, first.blockUserId, first.blockAppSlug], [true, false, null, null]);
    assert.equal((await report(alice, { ...post, text: 'Edited' })).duplicate, true, 'one report a person a review');
    await report(bob, { ...post, text: 'x'.repeat(9000) });
    const { rows: cases } = await pool.query('SELECT * FROM moderation_cases');
    assert.equal(cases.length, 1, 'one case per post');
    const [c] = cases;
    assert.equal(c.target_label, 'Post in App open-app');
    // The app said the author is "moderator", who is a real person here: the
    // name is evidence, never an account on the case.
    assert.equal(c.target_user_id, null);
    const evidence = (await pool.query('SELECT evidence FROM moderation_reports ORDER BY id')).rows.map((r) => r.evidence);
    assert.deepEqual(evidence[0], { fromApp: true, location: 'App open-app', slug: 'open-app', postId: 'p-1',
      postAuthor: 'moderator', content: 'Reported words' });
    assert.equal(evidence[1].content.length, 4000);

    // An emoji across each limit, and a broken one sent as it is: still filed.
    const cut = await report(alice, { ...post, postId: 'p-2', text: `${'x'.repeat(3999)}😀`, author: `${'y'.repeat(99)}😀` });
    const kept = (await pool.query('SELECT evidence FROM moderation_reports WHERE id = $1', [cut.id])).rows[0].evidence;
    assert.deepEqual([kept.content, kept.postAuthor], [`${'x'.repeat(3999)}\ufffd`, `${'y'.repeat(99)}\ufffd`]);
    assert.equal((await report(bob, { ...post, postId: 'p-2', text: 'broken \ud83d here' })).received, true);
    assert.equal((await pool.query('SELECT 1 FROM moderation_cases')).rowCount, 2, 'another post, another case');

    const state = await moderation.reviewState(pool, c);
    assert.deepEqual([state.target.slug, state.target.post_ref, state.actionTaken], ['open-app', 'p-1', false]);
    await assert.rejects(moderation.moderate(pool, admin, c.id, { action: 'hide_message', reason: 'x', revision: c.revision }), { status: 400 });
    const done = await moderation.moderate(pool, admin, c.id, { action: 'resolve', reason: 'The project removed it', revision: c.revision });
    assert.equal(done.status, 'resolved');
    const told = (await pool.query("SELECT user_id FROM notifications WHERE kind = 'moderation_report' AND detail LIKE 'Your report has been reviewed%' ORDER BY user_id")).rows.map((r) => r.user_id);
    assert.deepEqual(told, [alice.id, bob.id].sort((a, b) => a - b), 'both reporters hear how it ended');

    // The app goes: its posts go with it, the case and its evidence stay.
    await pool.query('DELETE FROM apps WHERE id = $1', [open.id]);
    assert.equal((await moderation.reviewState(pool, c)).target, null);
    assert.equal((await pool.query('SELECT 1 FROM moderation_cases')).rowCount, 2);
  } finally {
    await pool?.end().catch(() => {});
    await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await root.end().catch(() => {});
  }
});
