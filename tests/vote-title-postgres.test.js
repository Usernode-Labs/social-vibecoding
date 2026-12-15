'use strict';

// 15 Dec 2026: a vote to close or reopen a request is named from its data
// (services/vote-title.js), against the full PostgreSQL schema: a vote stored
// in the older words ("Close issue #12: …") and one in the newer read alike
// in a thread's items, a shared card, a vote to reopen's own thread and the
// Workshop's weekly "what shipped" line, while a vote whose payload lacks
// the request's title keeps the title it was stored with.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const titles = require('../src/services/vote-title');
const threads = require('../src/services/threads');
const sharedObjects = require('../src/services/shared-objects');
const themes = require('../src/services/workshop-themes');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a vote to close or reopen a request is named from its data, against the full schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'vote_title_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 5 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

  // ── Fixture ─────────────────────────────────────────────────────────
  const { rows: [author] } = await pool.query(
    `INSERT INTO users (username, password, is_admin) VALUES ('vt_author', 'x', TRUE) RETURNING id, username`);
  const { rows: [app] } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, view_visibility, created_at)
     VALUES ('Vote titles', 'vote-titles', $1, 'public', NOW() - INTERVAL '60 days') RETURNING id, slug`,
    [author.id]);
  async function vote(kind, title, payload, { status = 'open', daysAgo = 0 } = {}) {
    const { rows: [row] } = await pool.query(
      `INSERT INTO issues (app_id, title, kind, payload, created_by, status, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, NOW() - make_interval(days => $7)) RETURNING id, thread_id`,
      [app.id, title, kind, JSON.stringify(payload), author.id, status, daysAgo]);
    return row;
  }
  // A vote to close #12, stored in the older words; one to close #14, in the
  // newer; one to close #15 whose payload has no title (it keeps its own);
  // a vote to reopen #13 in the older words, with a thread of its own.
  const oldClose = await vote('close_issue', 'Close issue #12: "Dark mode"', { issueNumber: 12, issueTitle: 'Dark mode', reason: 'Done' });
  const newClose = await vote('close_issue', 'Close request #14: "Export"', { issueNumber: 14, issueTitle: 'Export' });
  const bare = await vote('close_issue', 'Close this request', { issueNumber: 15 });
  const reopen = await vote('reopen_issue', 'Reopen issue #13: "Search"', { issueNumber: 13, issueTitle: 'Search' });
  // Applied weeks ago, in the older words: a line of the weekly history.
  await vote('close_issue', 'Close issue #16: "Old filter"',
    { issueNumber: 16, issueTitle: 'Old filter', appliedAt: new Date(Date.now() - 20 * 86400000).toISOString() },
    { status: 'closed', daysAgo: 20 });

  await t.test('the SQL facts: a vote named from its payload, else nothing', async () => {
    const { rows } = await pool.query(
      `SELECT i.id, ${titles.VOTE_TITLE_SQL} AS v, ${titles.VOTE_TITLE_TEXT_SQL} AS words FROM issues i WHERE i.app_id = $1 ORDER BY i.id`,
      [app.id]);
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    assert.deepEqual(byId.get(Number(oldClose.id)).v, { kind: 'close', number: 12, title: 'Dark mode' });
    assert.equal(byId.get(Number(oldClose.id)).words, 'Close request #12: "Dark mode"');
    assert.equal(byId.get(Number(newClose.id)).words, 'Close request #14: "Export"');
    assert.equal(byId.get(Number(bare.id)).v, null);
    assert.equal(byId.get(Number(bare.id)).words, 'Close this request');
    assert.deepEqual(byId.get(Number(reopen.id)).v, { kind: 'reopen', number: 13, title: 'Search' });
    assert.equal(byId.get(Number(reopen.id)).words, 'Reopen request #13: "Search"');
    // The English the server writes from them is the same.
    assert.equal(titles.voteTitleTextOf(byId.get(Number(oldClose.id)).v, 'stored'), byId.get(Number(oldClose.id)).words);
  });

  await t.test('a vote to reopen names its own thread, whose copied title is in the older words', async () => {
    assert.ok(reopen.thread_id, 'a vote to reopen has a thread of its own');
    const { rows: [thread] } = await pool.query(
      `SELECT t.title, ${titles.THREAD_VOTE_TITLE_SQL} AS vote_title FROM threads t WHERE t.id = $1`, [reopen.thread_id]);
    assert.equal(thread.title, 'Reopen issue #13: "Search"', 'its stored copy is unchanged');
    assert.deepEqual(titles.threadVoteTitleField(thread), { voteTitle: { kind: 'reopen', number: 13, title: 'Search' } });
    // A request's thread, where a vote to close it lives, names nothing.
    const { rows: [requestThread] } = await pool.query(
      `SELECT ${titles.THREAD_VOTE_TITLE_SQL} AS vote_title FROM threads t WHERE t.id = $1`, [oldClose.thread_id]);
    assert.equal(requestThread.vote_title, null);
  });

  await t.test('a request\'s thread lists its vote to close with the facts it is named from', async () => {
    const thread = await threads.threadById(pool, oldClose.thread_id);
    const page = await threads.threadPage(pool, { thread, viewerId: author.id });
    const close = page.items.find((i) => i.type === 'close' && i.id === Number(oldClose.id));
    assert.ok(close, 'the vote is one of its items');
    assert.equal(close.title, 'Close issue #12: "Dark mode"', 'the stored title travels as it was');
    assert.deepEqual(close.voteTitle, { kind: 'close', number: 12, title: 'Dark mode' });
    const bareThread = await threads.threadById(pool, bare.thread_id);
    const barePage = await threads.threadPage(pool, { thread: bareThread, viewerId: author.id });
    const bareItem = barePage.items.find((i) => i.id === Number(bare.id));
    assert.ok(bareItem && !('voteTitle' in bareItem), 'no title in its payload: no facts');
  });

  await t.test('a shared card of the vote carries the facts', async () => {
    const card = await sharedObjects.hydrateOne(pool, { id: author.id, isAdmin: true },
      { object_type: 'governance_proposal', app_id: app.id, object_ref: Number(oldClose.id) });
    assert.equal(card.available, true);
    assert.equal(card.title, 'Close issue #12: "Dark mode"');
    assert.deepEqual(card.voteTitle, { kind: 'close', number: 12, title: 'Dark mode' });
  });

  await t.test('the shots\' seed: an open vote to close a request, stored in the older words, that the member owes', async () => {
    const { STAGING_SEEDS } = require('../src/db/migrate');
    const run = (name) => STAGING_SEEDS.find((entry) => entry.name === name).run(pool, {});
    await pool.query(`INSERT INTO users (username, password) VALUES ('usernode-capture', 'x') ON CONFLICT DO NOTHING`);
    const was = process.env.USERNODE_ENV;
    process.env.USERNODE_ENV = 'staging';
    try {
      for (let i = 0; i < 2; i += 1) await run('seedStagingOldWordsCloseVote'); // twice: it is idempotent
    } finally {
      if (was === undefined) delete process.env.USERNODE_ENV; else process.env.USERNODE_ENV = was;
    }
    const { rows } = await pool.query(
      `SELECT i.title, i.status, ${titles.VOTE_TITLE_SQL} AS v, r.title AS request_title
         FROM issues i
         JOIN apps a ON a.id = i.app_id AND a.slug = 'staging-demo-old-words-vote'
         JOIN requests r ON r.app_id = i.app_id AND r.number = (i.payload->>'issueNumber')::int
        WHERE i.kind = 'close_issue' AND i.payload->>'issueNumber' = '9161'`);
    assert.equal(rows.length, 1, 'one vote, however often the seed runs');
    assert.equal(rows[0].status, 'open');
    assert.equal(rows[0].title, `Close issue #9161: "${rows[0].request_title}"`);
    assert.deepEqual(rows[0].v, { kind: 'close', number: 9161, title: rows[0].request_title });
    assert.match(rows[0].request_title, /^Staging demo: /, 'obviously fake');
    // It is in the member's Needs you, on All workshop threads and in full,
    // with the facts the rows are drawn from.
    const { rows: [member] } = await pool.query("SELECT id FROM users WHERE username = 'usernode-capture'");
    const overview = require('../src/routes/workshop-overview');
    for (const inThreads of [true, false]) {
      const feed = await overview.needsFeedFor(pool, { user: { id: member.id, isAdmin: false }, inThreads });
      const items = Array.isArray(feed) ? feed : feed.items;
      const row = items.find((i) => i.kind === 'governance' && i.app && i.app.slug === 'staging-demo-old-words-vote');
      assert.ok(row, `the vote is owed (${inThreads ? 'the threads they are in' : 'everywhere'})`);
      assert.equal(row.title, rows[0].title, 'the stored title travels as it was');
      assert.deepEqual(row.voteTitle, rows[0].v);
    }
  });

  await t.test('the weekly history line names the vote from its data, in English', async () => {
    const { older } = await themes.fetchDigestHistory(pool, app.id);
    const lines = older.map((w) => w.line).join(' | ');
    assert.match(lines, /Close request #16: "Old filter"/);
    assert.doesNotMatch(lines, /Close issue #16/);
  });
});
