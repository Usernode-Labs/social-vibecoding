'use strict';

// 11 Dec 2026 (the vote at the foot of the description card): the staging
// seed the before & after shots open a long and a short request thread from
// (src/db/migrate.js seedStagingVoteRowThreads). Against the full schema: a
// fake project of its own whose two approvers are the shots' member fixture
// and a fake person, three requests filed by the member, each with one change
// up for a vote, and a dozen replies from fake people in each long one's
// thread (one to look at, one for the shots to vote on). A second boot adds nothing; outside staging it writes nothing;
// the stored rows stay up for a vote when derived again from their facts;
// and the member's one Yes does not decide the vote, so the voted state can
// be shown with the vote still open.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the vote row threads seed, against the full schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'vote_row_seed_' + crypto.randomBytes(6).toString('hex');
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, dbName);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  pool.on('error', () => {});
  const env = process.env.USERNODE_ENV;
  t.after(async () => {
    process.env.USERNODE_ENV = env;
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  const { seedStagingVoteRowThreads } = require('../src/db/migrate');
  const { rows: [member] } = await pool.query(
    "INSERT INTO users (username, password) VALUES ('usernode-capture', 'x') RETURNING id");

  process.env.USERNODE_ENV = 'production';
  await seedStagingVoteRowThreads(pool);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM apps WHERE slug = 'staging-demo-vote-row'")).rows[0].n, 0, 'nothing outside staging');

  process.env.USERNODE_ENV = 'staging';
  await seedStagingVoteRowThreads(pool);
  await seedStagingVoteRowThreads(pool);

  const { rows: [app] } = await pool.query(
    "SELECT id, name, repo_url, approver_policy, approvals_required FROM apps WHERE slug = 'staging-demo-vote-row'");
  assert.ok(app, 'its project');
  assert.ok(app.name.startsWith('Staging demo:') && app.repo_url.includes('staging-demo'), 'obviously fake');
  assert.deepEqual([app.approver_policy, app.approvals_required], ['invited', 2]);
  const { rows: approvers } = await pool.query(
    `SELECT u.username FROM app_approvers a JOIN users u ON u.id = a.user_id WHERE a.app_id = $1 AND a.status = 'member' ORDER BY u.username`, [app.id]);
  assert.deepEqual(approvers.map((r) => r.username), ['staging-demo-vote-approver', 'usernode-capture']);
  const access = require('../src/services/app-access');
  const { rows: [full] } = await pool.query('SELECT * FROM apps WHERE id = $1', [app.id]);
  assert.equal(await access.checkAppAccess(pool, full, { id: member.id }, 'collab'), true, 'the member may vote on it');
  const { rows: [joined] } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM community_members m JOIN apps a ON a.community_id = m.community_id WHERE a.id = $1 AND m.user_id = $2',
    [app.id, member.id]);
  assert.equal(joined.n, 1, 'and is in its community');

  const { rows: requests } = await pool.query(
    'SELECT number, title, created_by, thread_id FROM requests WHERE app_id = $1 ORDER BY number', [app.id]);
  assert.deepEqual(requests.map((r) => r.number), [9181, 9182, 9187], 'three requests, and a second boot adds nothing');
  assert.ok(requests.every((r) => r.title.startsWith('Staging demo:') && Number(r.created_by) === Number(member.id)));
  const { rows: changes } = await pool.query(
    'SELECT id, pr_number, status, check_state, linked_issues, thread_id FROM chat_sessions WHERE app_id = $1 ORDER BY id', [app.id]);
  assert.deepEqual(changes.map((c) => [Number(c.id), c.pr_number, c.status, c.check_state, c.linked_issues]), [
    [999999944, 9188, 'promoted', 'passing', [9187]],
    [999999945, 9183, 'promoted', 'passing', [9181]],
    [999999946, 9184, 'promoted', 'passing', [9182]],
  ]);
  const threadOf = new Map(requests.map((r) => [r.number, Number(r.thread_id)]));
  assert.deepEqual(changes.map((c) => Number(c.thread_id)), changes.map((c) => threadOf.get(c.linked_issues[0])), 'each change is in its request\'s thread');

  const { rows: replies } = await pool.query(
    `SELECT m.thread_ref, m.thread_id, m.content, u.username FROM chat_messages m JOIN users u ON u.id = m.user_id
      WHERE m.app_id = $1 ORDER BY m.created_at, m.id`, [app.id]);
  assert.equal(replies.length, 24, 'the long threads\' replies, once');
  for (const number of [9181, 9187]) {
    const own = replies.filter((m) => m.thread_ref === number);
    assert.equal(own.length, 12, `#${number}'s dozen`);
    assert.ok(own.every((m) => Number(m.thread_id) === threadOf.get(number)), `all in #${number}'s thread`);
  }
  assert.ok(replies.every((m) => m.content.startsWith('Staging demo:') && m.username.startsWith('staging-demo-')), 'fake people, obviously fake words');
  // 11 Dec 2026: the short thread has one short stored comment of its own, so
  // it is drawn short rather than with the staging stand-in replies.
  const { rows: stored } = await pool.query(
    'SELECT number, author_login, body FROM request_comments WHERE app_id = $1 ORDER BY number, id', [app.id]);
  assert.deepEqual(stored.map((c) => [c.number, c.author_login, c.body]), [[9182, 'staging-demo-vote-reader-1', 'Staging demo: sorted by aisle works for me.']], 'once, a second boot adds nothing');

  // Derived again from their facts, both still stand up for a vote.
  const workState = require('../src/services/work-state');
  await workState.touched(pool, [
    { appId: Number(app.id), issueNumber: 9181 }, { appId: Number(app.id), issueNumber: 9182 }, { appId: Number(app.id), issueNumber: 9187 },
    { sessionId: 999999944 }, { sessionId: 999999945 }, { sessionId: 999999946 },
  ]);
  const { rows: stages } = await pool.query(
    `SELECT item_kind, item_ref, stage FROM work_states WHERE app_id = $1 ORDER BY item_kind, item_ref`, [app.id]);
  assert.deepEqual(stages.map((r) => [r.item_kind, Number(r.item_ref), r.stage]), [
    ['change', 999999944, 'up_for_vote'], ['change', 999999945, 'up_for_vote'], ['change', 999999946, 'up_for_vote'],
    ['request', 9181, 'up_for_vote'], ['request', 9182, 'up_for_vote'], ['request', 9187, 'up_for_vote'],
  ]);

  // The member's one Yes is one of the two the project needs.
  const governance = require('../src/services/governance');
  const gov = await governance.getGovernance(pool, app.id);
  const electorate = await governance.getElectorate(pool, app.id, gov);
  const gate = governance.computeGate(gov, electorate.active, 1, 0, new Date(), null, {});
  assert.equal(gate.required, 2);
  assert.notEqual(gate.mergeable, true, 'one yes does not decide it');
});
