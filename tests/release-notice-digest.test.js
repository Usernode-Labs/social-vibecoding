'use strict';

// #7526: the daily "changes flagged to admins" email against the full schema
// (src/services/release-notice-digest.js). A notice queues one row per admin;
// the digest gathers each admin's pending rows into one mail a day, never
// lists the same version twice, drops stale or held changes, obeys the
// Settings switch, and caps the list at ten.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/release-notice-digest.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const holds = require('../src/services/release-holds');
const digest = require('../src/services/release-notice-digest');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the digest clock and its reasons', () => {
  assert.equal(digest.digestDue(new Date('2026-12-08T14:59:00Z')), false);
  assert.equal(digest.digestDue(new Date('2026-12-08T15:00:00Z')), true);
  assert.equal(digest.digestDue(new Date('2026-12-08T23:59:00Z')), true);
  assert.equal(digest.whyWords(['unread']), 'not read in full');
  assert.equal(digest.whyWords(['people', 'people:email']), "keeps people's data");
  assert.equal(digest.whyWords(['capability', 'capability:camera']), 'asks for a device capability');
  assert.equal(digest.whyWords(['secret']), 'uses a private key');
});

test('one email a day, per admin, for every notice since the last one', async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `release_notice_digest_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const user = async (username, { isAdmin = false, readonly = false, email = null, alerts = true } = {}) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access, is_admin, admin_readonly, email, admin_alert_email)
     VALUES ($1, 'x', TRUE, $2, $3, $4, $5) RETURNING id`,
    [username, isAdmin, readonly, email, alerts],
  )).rows[0].id;
  const maya = await user('maya');
  const boss = await user('boss', { isAdmin: true, email: 'boss@example.com' });
  const quiet = await user('quiet', { isAdmin: true, email: 'quiet@example.com', alerts: false });
  const watcher = await user('watcher', { isAdmin: true, readonly: true, email: 'watcher@example.com' });

  const appId = (await pool.query(
    `INSERT INTO apps (name, slug, status, created_by, view_visibility, collab_visibility)
     VALUES ('Recipe Box', 'recipe-box', 'running', $1, 'public', 'public') RETURNING id`, [maya])).rows[0].id;
  let branch = 0;
  const change = async (title = 'Add a tip jar') => (await pool.query(
    `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, session_title, promoted_at)
     VALUES ($1, $2, $3, 'promoted', $4, NOW()) RETURNING id`,
    [appId, maya, `b/${branch += 1}`, title])).rows[0].id;

  const mails = [];
  const deps = {
    notifications: { hydrateAndPush: async () => {} },
    sendMail: async (_config, mail) => { mails.push(mail); },
  };
  // A notice goes through the real path: apply opens a 'notice', notifyIfDue
  // writes the bell rows and the queue rows.
  const notice = async (sessionId, head, rules, title) => {
    await holds.apply(pool, { sessionId, appId, commitHash: head, rules });
    return holds.notifyIfDue({ pool, sessionId, deps });
  };

  const unread = await change('Add a tip jar');
  const camera = await change('Try on with camera');
  await notice(unread, 'a'.repeat(40), ['unread']);
  await notice(camera, 'b'.repeat(40), ['capability', 'capability:camera']);
  const queued = (await pool.query(
    `SELECT user_id, skipped FROM release_notice_mail_items WHERE session_id = $1 ORDER BY user_id`, [unread])).rows;
  assert.deepEqual(queued.map((r) => r.user_id), [boss, quiet], 'full admins only, never the view-only admin');

  // Before the hour: nothing goes out.
  mails.length = 0;
  assert.deepEqual(await digest.sweep(pool, { config: {}, deps: { ...deps, now: new Date('2026-12-08T10:00:00Z') } }),
    { users: 0, sent: 0 });

  // From 15:00 UTC: one email for boss, the switched-off admin is dropped.
  mails.length = 0;
  const first = await digest.sweep(pool, { config: {}, deps: { ...deps, now: new Date('2026-12-08T15:30:00Z') } });
  assert.deepEqual(first, { users: 1, sent: 1 });
  assert.equal(mails.length, 1);
  assert.deepEqual([mails[0].to, mails[0].kind], ['boss@example.com', 'release_notice_digest']);
  assert.equal(mails[0].count, 2);
  assert.equal(mails[0].one, false);
  assert.deepEqual(mails[0].items.map((i) => i.title), ['Add a tip jar', 'Try on with camera']);
  assert.deepEqual(mails[0].items.map((i) => i.why), ['not read in full', 'asks for a device capability']);
  assert.equal(mails[0].items[0].app, 'Recipe Box');
  assert.match(mails[0].items[0].url, /#app\/recipe-box\/dev\/proposals\//);
  assert.ok(!mails.some((m) => m.to === 'quiet@example.com'), 'the switch off stops the email');
  const dropped = (await pool.query(
    `SELECT skipped FROM release_notice_mail_items WHERE user_id = $1 AND session_id = $2`, [quiet, unread])).rows;
  assert.deepEqual(dropped, [{ skipped: true }], 'dropped, not saved up');

  // The same day, and the same versions, owe nothing more.
  mails.length = 0;
  await digest.sweep(pool, { config: {}, deps: { ...deps, now: new Date('2026-12-08T18:00:00Z') } });
  assert.deepEqual(mails, [], 'one email per admin per UTC day');

  // The next day, only the version that changed is listed again.
  await notice(unread, 'c'.repeat(40), ['unread']);
  mails.length = 0;
  const second = await digest.sweep(pool, { config: {}, deps: { ...deps, now: new Date('2026-12-09T15:10:00Z') } });
  assert.deepEqual(second, { users: 1, sent: 1 });
  assert.deepEqual(mails[0].items.map((i) => i.title), ['Add a tip jar'], 'an unchanged change is not listed again');
  assert.equal(mails[0].count, 1);
  assert.equal(mails[0].one, true);

  // A notice that ends before the digest runs is left out.
  const stale = await change('A search field');
  await notice(stale, 'd'.repeat(40), ['unread']);
  await holds.apply(pool, { sessionId: stale, appId, commitHash: 'e'.repeat(40), rules: [] });
  mails.length = 0;
  await digest.sweep(pool, { config: {}, deps: { ...deps, now: new Date('2026-12-10T15:10:00Z') } });
  assert.deepEqual(mails, [], 'nothing to list, no email');

  // Never the view-only admin, and no mail for one who is no longer a full admin.
  assert.ok(!mails.some((m) => m.to === 'watcher@example.com'));
  assert.equal((await pool.query(
    `SELECT COUNT(*)::int AS n FROM release_notice_mail_items WHERE user_id = $1 AND mailed_at IS NULL`, [watcher])).rows[0].n, 0);

  // More than ten: the first ten by queue order, and how many more.
  for (let i = 0; i < 12; i += 1) {
    const id = await change(`Change ${i}`);
    await notice(id, String(i).repeat(40).slice(0, 40).replace(/[^0-9a-f]/g, '0'), ['unread']);
  }
  mails.length = 0;
  await digest.sweep(pool, { config: {}, deps: { ...deps, now: new Date('2026-12-11T15:10:00Z') } });
  assert.equal(mails.length, 1);
  assert.equal(mails[0].items.length, 10);
  assert.equal(mails[0].count, 12);
  assert.equal(mails[0].more, 2);
  assert.equal(mails[0].hasMore, true);
  assert.equal(mails[0].oneMore, false);
});

test('sweep sends nothing in staging', async () => {
  let touched = false;
  const pool = { query: async () => { touched = true; return { rows: [] }; } };
  const out = await digest.sweep(pool, { config: {}, deps: {
    now: new Date('2026-12-08T16:00:00Z'), staging: true, sendMail: async () => { touched = true; },
  } });
  assert.deepEqual(out, { users: 0, sent: 0 });
  assert.equal(touched, false);
});
