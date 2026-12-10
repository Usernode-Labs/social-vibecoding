'use strict';
// test:changed: when public/js/app-view.js (the client's "waits on your vote" predicate, run over the routes' rows)
// test:changed: when src/routes/votes.js (the /promoted row's owed mark)
// test:changed: when src/routes/issues.js (the /issues row's owed mark)

// A project's "Needs you" figure is the Needs you page's list (#7595),
// against the REAL schema in a throwaway PostgreSQL database.
//
// The figure is worked out in the browser from GET /api/apps/:slug/promoted
// (AppView._devCardMatches, needsVote) and GET /api/apps/:slug/issues (the
// governance rows); the page lists what GET /api/workshop/needs-feed
// returns. The feed applies the ballot rule (#6019): competing changes for a
// request are one vote, and a close vote a promoted change would carry out
// is not owed on its own. The rows now carry the same answer as `owed`.
//
// What this pins, through the real routes, the real feed query and the real
// client predicate over the routes' own rows:
//   1. no votes: the feed lists one ballot, and the figure says 1 (not one
//      per change and close vote);
//   2. the viewer votes on the younger rival: the feed lists none, and the
//      figure says 0. Before the fix it counted 2 (the older rival and the
//      close vote, both still unvoted).
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/needs-count-ballot-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { loadAppView } = require('./lib/app-view-vm');
const { settleWorkStates } = require('./lib/work-states');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the count a project works out from /promoted and /issues is the Needs you feed\'s list', { timeout: 180000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `needs_ballot_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup) await step();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  require('../src/db/pool').getPool = () => pool;
  const overview = require('../src/routes/workshop-overview');

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const user = (username) => one(
    `INSERT INTO users (username, password, has_platform_access) VALUES ($1, 'x', TRUE) RETURNING id, username`,
    [username]);
  const ada = await user('nb_ada');
  const bob = await user('nb_bob');
  const cat = await user('nb_cat');
  const app = await one(
    `INSERT INTO apps (name, slug, view_visibility, collab_visibility, created_by)
     VALUES ('Ballot count', 'nb-ballot', 'public', 'public', $1) RETURNING id, slug`, [ada.id]);
  for (const u of [ada, bob, cat]) {
    await pool.query(`INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, 'member')`, [app.id, u.id]);
  }
  await pool.query(`INSERT INTO requests (app_id, number, title, created_by) VALUES ($1, 7, 'Night mode', $2)`,
    [app.id, ada.id]);
  // Both changes close request #7, so they are rivals and share its thread
  // (the trigger places a promoted change in the thread of what it closes).
  const change = async (by, pr, linked) => one(
    `INSERT INTO chat_sessions (app_id, user_id, status, linked_issues, pr_number, pr_title, check_state, promoted_at)
     VALUES ($1, $2, 'promoted', $3::int[], $4, $5, 'passing', NOW()) RETURNING id, thread_id`,
    [app.id, by.id, linked, pr, `Change ${pr}`]);
  const a = await change(bob, 20, [7]);
  const b = await change(cat, 21, [7]);
  const close = await one(
    `INSERT INTO issues (app_id, kind, title, payload, status, created_by)
     VALUES ($1, 'close_issue', 'Close #7', jsonb_build_object('issueNumber', 7, 'reason', 'Done already'), 'open', $2)
     RETURNING id`, [app.id, cat.id]);
  assert.equal(Number(b.thread_id), Number(a.thread_id), 'the rivals are in the request\'s one thread');

  // The viewer's board, through the real routes, as the browser reads it.
  const express = require('express');
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    req.user = { id: ada.id, username: ada.username, isAdmin: false, hasPlatformAccess: true };
    next();
  });
  server.use(require('../src/routes/votes').voteRoutes({ databaseUrl: String(url) }));
  server.use(require('../src/routes/issues').issueRoutes({}));
  const listener = await new Promise((resolve) => {
    const l = server.listen(0, '127.0.0.1', () => resolve(l));
  });
  cleanup.push(() => new Promise((resolve) => listener.close(resolve)));
  const base = `http://127.0.0.1:${listener.address().port}`;

  const AppView = loadAppView();
  const ids = (list) => list.map(Number).sort((num, x) => num - x);
  // What the browser's figure is built from: the board's rows, each passing
  // the same predicate the queue, the badge and the Hub card read.
  const everywhere = async () => {
    await settleWorkStates(pool);
    const promotedRes = await fetch(`${base}/api/apps/${app.slug}/promoted?results=failing`, {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(promotedRes.status, 200);
    const promoted = (await promotedRes.json()).promoted.filter((r) => Number(r.id) === Number(a.id) || Number(r.id) === Number(b.id));
    const issuesRes = await fetch(`${base}/api/apps/${app.slug}/issues?kinds=governance`, {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(issuesRes.status, 200);
    const gov = (await issuesRes.json()).issues.filter((r) => Number(r.id) === Number(close.id));
    const feed = overview.shapeNeedsFeed(
      (await pool.query(overview.NEEDS_FEED_SQL, [ada.id, false, false, overview.NEEDS_FEED_MAX])).rows,
    ).filter((i) => i.app.slug === app.slug);
    const counted = [
      ...promoted.filter((r) => AppView._devCardMatches('proposal', r, { needsVote: true })),
      ...gov.filter((r) => AppView._devCardMatches('gov', r, { needsVote: true })),
    ].map((r) => Number(r.id));
    return {
      owed: Object.fromEntries([...promoted, ...gov].map((r) => [Number(r.id), r.owed])),
      counted: ids(counted),
      page: ids(feed.map((i) => i.id)),
    };
  };

  await t.test('no votes: one ballot on the page, one vote on the figure', async () => {
    const now = await everywhere();
    assert.deepEqual(now.owed, { [a.id]: true, [b.id]: false, [close.id]: false },
      'the older rival carries the ballot; the younger and the close are not owed on their own');
    assert.deepEqual(now.page, [Number(a.id)], 'the feed lists the ballot once');
    assert.deepEqual(now.counted, now.page, 'the figure is the page\'s list');
  });

  await t.test('a vote on the younger rival clears the whole ballot', async () => {
    await pool.query(
      `INSERT INTO pr_votes (session_id, user_id, vote, approval_epoch)
       SELECT id, $2, 'yes', approval_epoch FROM chat_sessions WHERE id = $1`, [b.id, ada.id]);
    const now = await everywhere();
    assert.deepEqual(now.owed, { [a.id]: false, [b.id]: false, [close.id]: false },
      'the ballot is answered, on every row');
    assert.deepEqual(now.page, [], 'nothing is waiting on the page');
    assert.deepEqual(now.counted, [], 'and the figure is gone (it counted 2 before the fix)');
  });
});
