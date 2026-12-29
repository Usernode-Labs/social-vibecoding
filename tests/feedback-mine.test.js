// GET /api/feedback/mine (#3186): the caller's own feedback, for "Your
// feedback" on the Me screen.
//
// Pinned here: the read is scoped to the session's user and to nothing a
// caller can pass; a report is "received" until a challenge credit names it
// (`feedback:<id>`, the key the USEFUL_FEEDBACK scorer writes) and "counted"
// after; platform feedback links to the self-hosted app only when that app's
// repo is the one the report went to; the totals survive the list's cap; and
// the staging ?demo=1 overlay fills an empty list without ever hiding real
// rows. The last test runs the real SQL against PostgreSQL.
//
// Run with: node --test tests/feedback-mine.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

let user;
let queries;
let rowsFor;
let selfRows;
let databaseClient = null;

require('../src/db/pool').getPool = () => ({
  async query(sql, params = []) {
    if (databaseClient) return databaseClient.query(sql, params);
    queries.push({ sql, params });
    if (/FROM feedback_reports fr/.test(sql)) return { rows: rowsFor(params[0]) };
    if (/WHERE self_hosted = TRUE/.test(sql)) return { rows: selfRows };
    return { rows: [] };
  },
});

const feedback = require('../src/routes/feedback');

let server;
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use(feedback.feedbackRoutes({ platformRepoUrl: 'https://github.com/platform/repo' }));
  server = await new Promise((resolve) => {
    const listener = app.listen(0, () => resolve(listener));
  });
});
test.after(() => server.close());
test.beforeEach(() => {
  user = { id: 7, username: 'reporter' };
  queries = [];
  rowsFor = () => [];
  selfRows = [{
    id: 2, slug: 'homeroom', name: 'Homeroom', repo_url: 'https://github.com/Platform/Repo.git',
    collab_visibility: 'public', view_visibility: 'public', moderation_suspended_at: null,
  }];
});

async function mine(query = '') {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/feedback/mine${query}`);
  return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
}

const ROW = {
  id: 12, target: 'app', title: 'Board jumps', issue_owner: 'owner', issue_repo: 'demo',
  issue_number: 41, created_at: new Date('2026-09-20T12:00:00Z'), app_slug: 'demo-app',
  app_name: 'Demo', credited_points: null, total_sent: 1, total_counted: 0,
};

test('a caller with no session is refused before any query runs', async () => {
  user = null;
  const { status } = await mine();
  assert.equal(status, 401);
  assert.equal(queries.length, 0);
});

test('the read is scoped to the session user, whatever the query string says', async () => {
  rowsFor = (id) => (id === 7 ? [ROW] : []);
  const { status, body, cache } = await mine('?user_id=8&userId=8');
  assert.equal(status, 200);
  assert.equal(cache, 'no-store');
  const read = queries.find((q) => /FROM feedback_reports fr/.test(q.sql));
  assert.deepEqual(read.params, [7, feedback.MY_FEEDBACK_LIMIT, [], 2, 'Platform', 'Repo']);
  assert.match(read.sql, /WHERE fr\.user_id = \$1/);
  const owned = queries.find((q) => /SELECT DISTINCT target/.test(q.sql));
  assert.deepEqual(owned.params, [7], 'the app lookup reads only the caller\'s reports');
  // The credit join is scoped to the same user, so another person's credit
  // can never mark this person's report as counted.
  assert.match(read.sql, /WHERE ua\.user_id = \$1/);
  assert.equal(body.sent, 1);
  assert.equal(body.reports[0].id, 12);
});

test('received until a credit names the report, then counted with its points', () => {
  const body = feedback.shapeMyFeedback([
    { ...ROW, id: 13, credited_points: '180.00', total_sent: 2, total_counted: 1 },
    { ...ROW, total_sent: 2, total_counted: 1 },
  ], null);
  assert.deepEqual(body.reports.map((r) => [r.id, r.status, r.points]), [[13, 'counted', 180], [12, 'received', null]]);
  assert.equal(body.sent, 2);
  assert.equal(body.counted, 1);
  assert.equal(body.truncated, undefined);
  assert.equal(body.replied, 0);
  assert.deepEqual(body.reports[1], {
    id: 12, title: 'Board jumps', target: 'app', appSlug: 'demo-app', appName: 'Demo',
    issueNumber: 41, createdAt: '2026-09-20T12:00:00.000Z', status: 'received', points: null, edit: null,
    reply: null,
  });
});

test('a report carries its newest reply and the total counts replied reports', () => {
  const withReply = {
    ...ROW, reply_id: 99, reply_content: '  Thanks,\nI see it too. ',
    reply_created_at: new Date('2026-09-21T10:00:00Z'), reply_username: 'maya_b',
    total_sent: 2, total_replied: 1,
  };
  const body = feedback.shapeMyFeedback([withReply, { ...ROW, id: 13, total_sent: 2, total_replied: 1 }], null);
  assert.equal(body.replied, 1);
  assert.deepEqual(body.reports[0].reply, {
    id: 99, username: 'maya_b', excerpt: 'Thanks, I see it too.', createdAt: '2026-09-21T10:00:00.000Z',
  });
  assert.equal(body.reports[1].reply, null);
  const long = feedback.shapeMyFeedback([{ ...withReply, reply_content: 'x'.repeat(200) }], null).reports[0].reply;
  assert.equal(long.excerpt.length, 140);
  assert.ok(long.excerpt.endsWith('…'));
});

test('platform feedback links to the self-hosted app only when the repo is its own', () => {
  const platform = { ...ROW, target: 'platform', app_slug: null, app_name: null, issue_owner: 'platform', issue_repo: 'repo' };
  const self = { slug: 'homeroom', repo_url: 'https://github.com/Platform/Repo.git' };
  const [linked] = feedback.shapeMyFeedback([platform], self).reports;
  assert.equal(linked.appSlug, 'homeroom');
  assert.equal(linked.appName, 'Homeroom');
  const [elsewhere] = feedback.shapeMyFeedback([{ ...platform, issue_repo: 'other' }], self).reports;
  assert.equal(elsewhere.appSlug, null, 'a request in another repo is not on this board');
  assert.equal(feedback.shapeMyFeedback([platform], null).reports[0].appSlug, null);
  assert.equal(feedback.repoMatches('https://github.com/a/b', 'A', 'B.git'), true);
  assert.equal(feedback.repoMatches('', 'a', 'b'), false);
});

test('a report without a usable issue number carries no request link', () => {
  const [r] = feedback.shapeMyFeedback([{ ...ROW, issue_number: null }], null).reports;
  assert.equal(r.issueNumber, null);
});

test('only a recent dialog-filed report exposes its editable words and version', () => {
  const editable = { ...ROW, source: null, has_body: true, description: 'Correct me', edit_version: 2, seconds_left: 150 };
  const shape = row => feedback.shapeMyFeedback([row], null).reports[0];
  assert.deepEqual(shape(editable).edit, {
    reportId: 12, title: 'Board jumps', description: 'Correct me', version: 2, secondsLeft: 150,
  });
  for (const row of [{ ...editable, seconds_left: 0 }, { ...editable, source: 'homeroom_bot' },
    { ...editable, has_body: false }, { ...editable, issue_number: null }]) {
    assert.equal(shape(row).edit, null);
    assert.equal(shape(row).description, undefined, 'no private words outside an active edit');
  }
});

test('the totals are over every report, so a capped list says so', () => {
  const body = feedback.shapeMyFeedback([{ ...ROW, total_sent: 120, total_counted: 9 }], null);
  assert.equal(body.sent, 120);
  assert.equal(body.counted, 9);
  assert.equal(body.truncated, true);
  assert.deepEqual(feedback.shapeMyFeedback([], null), { sent: 0, counted: 0, replied: 0, reports: [] });
});

test('the ?demo=1 overlay fills an empty list, and never replaces real rows', () => {
  const self = { slug: 'homeroom' };
  const now = Date.parse('2026-09-26T12:00:00Z');
  const demo = feedback.withDemoFeedback({ sent: 0, counted: 0, reports: [] }, self, now);
  assert.equal(demo.demo, true);
  assert.equal(demo.sent, feedback.DEMO_FEEDBACK.length);
  assert.equal(demo.counted, 1);
  assert.equal(demo.replied, 1);
  assert.deepEqual(demo.reports.map((r) => r.status), ['received', 'counted', 'received', 'received']);
  assert.ok(demo.reports.every((r) => r.appSlug === 'homeroom' && r.issueNumber >= 900001));
  const replied = demo.reports.filter((r) => r.reply);
  assert.equal(replied.length, 1);
  assert.equal(replied[0].reply.username, 'maya_b');
  assert.match(replied[0].reply.excerpt, /Does it also happen on wifi\?/);
  const real = feedback.shapeMyFeedback([ROW], null);
  assert.equal(feedback.withDemoFeedback(real, self, now), real, 'real data wins');
  const none = { sent: 0, counted: 0, reports: [] };
  assert.equal(feedback.withDemoFeedback(none, null, now), none, 'no platform app, no mock links');
});

test('the demo rows are the staging mock requests they link to', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/issues.js'), 'utf8');
  for (const d of feedback.DEMO_FEEDBACK) {
    assert.ok(src.includes(`mk(${d.issueNumber}, '${d.title}'`), `#${d.issueNumber} is "${d.title}" in stagingMockIssues`);
  }
});

test('the SQL returns only the caller\'s rows and their own credits (PostgreSQL)', async (t) => {
  const client = new Client({
    connectionString: process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
    connectionTimeoutMillis: 1500,
  });
  try { await client.connect(); } catch {
    await client.end().catch(() => {});
    if (process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is not reachable');
    return t.skip('No local PostgreSQL; set TEST_DATABASE_URL to run the database test.');
  }
  const namespace = `feedback_mine_test_${process.pid}`;
  try {
    await client.query(`CREATE SCHEMA ${namespace}`);
    await client.query(`SET search_path TO ${namespace}`);
    await client.query('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT)');
    await client.query(`CREATE TABLE apps (id SERIAL PRIMARY KEY, slug TEXT, name TEXT,
      repo_url TEXT, self_hosted BOOLEAN NOT NULL DEFAULT FALSE, created_by INTEGER,
      view_visibility TEXT NOT NULL DEFAULT 'public',
      collab_visibility TEXT NOT NULL DEFAULT 'public',
      moderation_suspended_at TIMESTAMPTZ)`);
    await client.query('CREATE TABLE user_app_blocks (user_id INTEGER, app_id INTEGER)');
    await client.query('CREATE TABLE app_collaborators (app_id INTEGER, user_id INTEGER, status TEXT)');
    await client.query(`CREATE TABLE user_blocks (blocker_id INTEGER NOT NULL, blocked_user_id INTEGER NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (blocker_id, blocked_user_id))`);
    await client.query(`CREATE TABLE chat_messages (
      id SERIAL PRIMARY KEY, app_id INTEGER, user_id INTEGER, content TEXT NOT NULL,
      msg_type VARCHAR(32) NOT NULL DEFAULT 'message', created_at TIMESTAMPTZ DEFAULT NOW(),
      thread_type VARCHAR(16), thread_ref INTEGER, deleted_at TIMESTAMPTZ, moderation_hidden_at TIMESTAMPTZ)`);
    await client.query(`CREATE TABLE user_activities (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL,
      points NUMERIC(10,2) NOT NULL DEFAULT 0, metadata JSONB)`);
    // The real table, as schema.sql declares it.
    const schema = fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8');
    await client.query(schema.match(/CREATE TABLE IF NOT EXISTS feedback_reports \([\s\S]*?\n\);/)[0]);
    for (const column of ['source', 'body_prefix', 'body_suffix', 'edit_version']) {
      await client.query(schema.match(new RegExp(`ALTER TABLE feedback_reports ADD COLUMN IF NOT EXISTS ${column}[^;]+;`))[0]);
    }
    await client.query(`INSERT INTO users (id, username) VALUES
      (7, 'reporter'), (8, 'another'), (9, 'helper'), (10, 'blocked_one'), (11, 'blocker_two')`);
    await client.query(`INSERT INTO apps (id, slug, name, repo_url, self_hosted, view_visibility) VALUES
      (1, 'homeroom', 'Homeroom', 'https://github.com/platform/repo', TRUE, 'public'),
      (3, 'demo-app', 'Demo', 'https://github.com/owner/demo', FALSE, 'public'),
      (4, 'secret-app', 'Secret', 'https://github.com/owner/secret', FALSE, 'private')`);
    const insert = (userId, target, appId, repo, n, title, at) => client.query(
      `INSERT INTO feedback_reports (user_id, target, app_id, issue_owner, issue_repo, issue_number, title, description, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'text', $8) RETURNING id`,
      [userId, target, appId, repo.split('/')[0], repo.split('/')[1], n, title, at]
    ).then((r) => Number(r.rows[0].id));
    const a = await insert(7, 'app', 3, 'owner/demo', 41, 'Board jumps', '2026-09-20T12:00:00Z');
    const b = await insert(7, 'platform', null, 'platform/repo', 3001, 'Me tab is slow', '2026-09-21T12:00:00Z');
    const c = await insert(7, 'platform', null, 'platform/other', 3002, 'Other repo request', '2026-09-19T12:00:00Z');
    const d = await insert(7, 'app', 4, 'owner/secret', 77, 'Private project request', '2026-09-18T12:00:00Z');
    const e = await insert(7, 'platform', null, 'PLATFORM/REPO.git', 3003, 'Repo with case and suffix', '2026-09-17T12:00:00Z');
    const other = await insert(8, 'app', 3, 'owner/demo', 42, 'Someone else', '2026-09-22T12:00:00Z');
    await client.query(`INSERT INTO user_activities (user_id, points, metadata) VALUES
      (7, 200, $1), (7, 30, $2), (8, 250, $3), (7, 99, $4)`, [
      JSON.stringify({ source_key: `feedback:${b}`, measure: 'USEFUL_FEEDBACK' }),
      JSON.stringify({ source_key: 'app:3' }),
      // Somebody else's credit, keyed to this person's report: not theirs.
      JSON.stringify({ source_key: `feedback:${a}`, measure: 'USEFUL_FEEDBACK' }),
      // This person's credit keyed to somebody else's report: joins nothing.
      JSON.stringify({ source_key: `feedback:${other}` }),
    ]);
    await client.query(`INSERT INTO chat_messages
      (id, app_id, user_id, content, msg_type, thread_type, thread_ref, created_at, deleted_at, moderation_hidden_at) VALUES
      (10, 3, 9,  'Thanks, I see it too.', 'message', 'issue', 41,    '2026-09-22T09:00:00Z', NULL, NULL),
      (11, 3, 7,  'My own reply',        'message', 'issue', 41,    '2026-09-23T09:00:00Z', NULL, NULL),
      (12, 3, 9,  'Status update',       'system',  'issue', 41,    '2026-09-23T09:00:00Z', NULL, NULL),
      (13, 3, 9,  'Deleted words',       'message', 'issue', 41,    '2026-09-23T09:00:00Z', '2026-09-23T10:00:00Z', NULL),
      (14, 3, 9,  'Hidden words',        'message', 'issue', 41,    '2026-09-23T09:00:00Z', NULL, '2026-09-23T10:00:00Z'),
      (15, 3, 10, 'Blocked by reporter', 'message', 'issue', 41,    '2026-09-23T09:00:00Z', NULL, NULL),
      (16, 3, 11, 'Blocked the reporter','message', 'issue', 41,    '2026-09-23T09:00:00Z', NULL, NULL),
      (20, 1, 9,  'Platform reply',      'message', 'issue', 3001,  '2026-09-21T13:00:00Z', NULL, NULL),
      (21, 1, 9,  'Mismatched repo reply','message','issue', 3002,  '2026-09-21T14:00:00Z', NULL, NULL),
      (22, 1, 9,  'Matched case and suffix','message','issue', 3003,'2026-09-17T13:00:00Z', NULL, NULL),
      (23, 4, 9,  'Secret app reply',    'message', 'issue', 77,    '2026-09-22T09:00:00Z', NULL, NULL),
      (30, 3, 9,  'Reply on another member request','message','issue', 42, '2026-09-22T13:00:00Z', NULL, NULL)`);
    await client.query(`INSERT INTO user_blocks (blocker_id, blocked_user_id) VALUES (7, 10), (11, 7)`);
    databaseClient = client;

    const { status, body } = await mine();
    assert.equal(status, 200);
    assert.deepEqual(body.reports.map((r) => [r.id, r.status, r.points, r.appSlug, r.issueNumber]), [
      [a, 'received', null, 'demo-app', 41],
      [b, 'counted', 200, 'homeroom', 3001],
      [c, 'received', null, null, 3002],
      [d, 'received', null, 'secret-app', 77],
      [e, 'received', null, 'homeroom', 3003],
    ]);
    assert.equal(body.sent, 5);
    assert.equal(body.counted, 1);
    assert.equal(body.replied, 3);
    // Newest qualifying reply chosen: own, system, deleted, hidden and
    // blocked-in-either-direction messages have higher ids and are skipped.
    assert.deepEqual(body.reports[0].reply, {
      id: 10, username: 'helper', excerpt: 'Thanks, I see it too.', createdAt: '2026-09-22T09:00:00.000Z',
    });
    assert.equal(body.reports[1].reply.id, 20, 'platform feedback matches the self-hosted app repo');
    assert.equal(body.reports[2].reply, null, 'a platform report in another repo keeps no link or reply');
    assert.equal(body.reports[3].reply, null, 'a private project the viewer cannot open gives no reply');
    assert.equal(body.reports[4].reply.id, 22, 'owner and repo match ignoring case and .git');
    assert.equal(body.replied, 3, 'the unopenable project\'s reply is not counted');

    user = { id: 8, username: 'another' };
    const theirs = (await mine()).body;
    assert.deepEqual(theirs.reports.map((r) => [r.id, r.status]), [[other, 'received']],
      'a credit for another person\'s report id never counts it');
    assert.equal(theirs.reports[0].reply.id, 30);
    assert.equal(theirs.replied, 1);

    // Past the cap: the list stops at the limit and the totals do not.
    await client.query(`INSERT INTO feedback_reports (user_id, target, app_id, title, description, created_at)
      SELECT 8, 'app', 3, 'Bulk ' || g, 'text', NOW() FROM generate_series(1, $1) g`, [feedback.MY_FEEDBACK_LIMIT]);
    const capped = (await mine()).body;
    assert.equal(capped.reports.length, feedback.MY_FEEDBACK_LIMIT);
    assert.equal(capped.sent, feedback.MY_FEEDBACK_LIMIT + 1);
    assert.equal(capped.truncated, true);
    assert.equal(capped.replied, 1, 'the reply count is over every report, not only the 50 returned');
    assert.ok(capped.reports.every((r) => r.reply === null), 'the replied report fell outside the 50 returned');

    user = { id: 9, username: 'nobody' };
    assert.deepEqual((await mine()).body, { sent: 0, counted: 0, replied: 0, reports: [] });
  } finally {
    databaseClient = null;
    await client.query('SET search_path TO public');
    await client.query(`DROP SCHEMA ${namespace} CASCADE`);
    await client.end();
  }
});
