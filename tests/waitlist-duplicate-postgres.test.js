'use strict';

// The duplicate mark on the waitlist (migration waitlist-duplicate-mark.sql),
// against the REAL schema in a throwaway PostgreSQL database: an admin marks
// one or several signups, with an optional note, and they leave Waiting,
// cannot be admitted until it is removed, and come back when it is. What is
// tested is the SQL that ships and the routes a request really meets, through
// the composed admin router.
//
// Skipped when no server is reachable, and required when TEST_DATABASE_URL is
// set — the same contract as tests/topochain-admin-programme-export-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { Pool } = require('pg');

// Route modules destructure `getPool` at require time, so the indirection is
// installed first and pointed at the throwaway database once it exists.
const poolMod = require('../src/db/pool');
let currentPool = null;
poolMod.getPool = () => currentPool;
const { topochainAdminRoutes } = require('../src/routes/topochain/admin');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; } else if (ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows;
  return { header, records: body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]]))) };
}

test('a waitlist duplicate mark, against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = 'waitlist_duplicate_' + crypto.randomBytes(6).toString('hex');
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  currentPool = pool;
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  await pool.query(
    `INSERT INTO users (id, username, password) VALUES
       (3, 'duplicate-admin', 'not-a-login'),
       (4, 'readonly-admin', 'not-a-login')`);
  await pool.query(
    `INSERT INTO waitlist_signups (id, email, submitted_at, confirmed_at, released_at) VALUES
       (1, 'keep@example.invalid', NOW() - INTERVAL '3 days', NOW(), NULL),
       (2, 'dup@example.invalid', NOW() - INTERVAL '2 days', NOW(), NULL),
       (3, 'dup-admitted@example.invalid', NOW() - INTERVAL '10 days', NULL, NOW() - INTERVAL '1 day')`);

  const viewerRole = { current: 'admin' };
  const userMiddleware = (req, _res, next) => {
    if (viewerRole.current === 'readonly') {
      req.user = { id: 4, username: 'readonly-admin', isAdmin: true, canAdminWrite: false };
    } else {
      req.user = { id: 3, username: 'duplicate-admin', isAdmin: true, canAdminWrite: true };
    }
    next();
  };
  const app = express();
  app.use(express.json());
  app.use(userMiddleware);
  app.use(topochainAdminRoutes({ databaseUrl: String(url) }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, route, body) => {
    const response = await fetch(base + route, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* CSV */ }
    return { status: response.status, headers: response.headers, body: json, text };
  };
  const row = (id) => one(
    `SELECT duplicate_at, duplicate_by, duplicate_note, released_at
       FROM waitlist_signups WHERE id = $1`, [id]);

  await t.test('marking sets when, who and the trimmed note; unmarking clears all three', async () => {
    viewerRole.current = 'readonly';
    assert.equal((await request('POST', '/api/v4/admin/waitlist/mark-duplicate', { ids: [2] })).status, 403);
    assert.equal((await row(2)).duplicate_at, null, 'a read-only admin marks nothing');

    viewerRole.current = 'admin';
    const marked = await request('POST', '/api/v4/admin/waitlist/mark-duplicate', {
      ids: [2, 3, 99, 2], note: '  Same person as another fixture signup  ',
    });
    assert.equal(marked.status, 200);
    assert.deepEqual(marked.body.data.marked.sort(), [2, 3], 'unknown and repeated ids are left out');
    const markedRow = await row(2);
    assert.ok(markedRow.duplicate_at);
    assert.equal(Number(markedRow.duplicate_by), 3);
    assert.equal(markedRow.duplicate_note, 'Same person as another fixture signup');

    assert.equal((await request('POST', '/api/v4/admin/waitlist/mark-duplicate', {
      ids: [2], note: 'x'.repeat(241),
    })).status, 400, 'a note over the limit is refused');
    assert.equal((await request('POST', '/api/v4/admin/waitlist/mark-duplicate', {
      ids: [2], note: 42,
    })).status, 400, 'a note that is not text is refused');
    assert.equal((await request('POST', '/api/v4/admin/waitlist/mark-duplicate', { ids: [] })).status, 422);

    const before3 = await row(3);
    assert.equal((await request('POST', '/api/v4/admin/waitlist/unmark-duplicate', { ids: [3] })).status, 200);
    const after3 = await row(3);
    assert.equal(after3.duplicate_at, null);
    assert.equal(after3.duplicate_by, null);
    assert.equal(after3.duplicate_note, null);
    assert.deepEqual(after3.released_at, before3.released_at, 'an admitted row stays admitted');
  });

  await t.test('the Waiting list and its figure leave a marked row out, and Duplicates lists it', async () => {
    const pending = await request('GET', '/api/v4/admin/waitlist?status=pending');
    assert.deepEqual(pending.body.data.map((r) => r.id), [1]);
    const duplicates = await request('GET', '/api/v4/admin/waitlist?status=duplicate');
    assert.deepEqual(duplicates.body.data.map((r) => r.id), [2]);
    const dupe = duplicates.body.data[0];
    assert.equal(dupe.duplicate_note, 'Same person as another fixture signup');
    assert.equal(dupe.duplicate_by_username, 'duplicate-admin');
    assert.ok(dupe.duplicate_at);

    const analytics = await request('GET', '/api/v4/admin/waitlist/analytics');
    assert.equal(analytics.body.data.waiting, 1);
    assert.equal(analytics.body.data.duplicates, 1);

    const resolved = await request('POST', '/api/v4/admin/waitlist/resolve', { text: 'dup@example.invalid' });
    assert.equal(resolved.body.data.entries[0].match, 'duplicate');
    assert.ok(resolved.body.data.entries[0].signup.duplicate_at);
  });

  await t.test('a marked row cannot be admitted, alone or in a batch, and the CSV follows the filter', async () => {
    const single = await request('POST', '/api/v4/admin/waitlist/2/release');
    assert.equal(single.status, 409);
    assert.match(single.body.error, /marked as a duplicate/i);
    assert.equal((await row(2)).released_at, null);

    const bulk = await request('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [1, 2] });
    assert.equal(bulk.status, 200);
    assert.deepEqual(bulk.body.data.admitted, [1]);
    assert.deepEqual(bulk.body.data.duplicate, [2]);
    assert.deepEqual(bulk.body.data.failed, []);

    const csv = await request('GET', '/api/v4/admin/waitlist/export-csv?status=duplicate');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-disposition'), /waitlist-duplicate-/);
    const parsed = parseCsv(csv.text);
    assert.ok(parsed.header.includes('marked_duplicate_at'));
    assert.ok(parsed.header.includes('duplicate_note'));
    assert.deepEqual(parsed.records.map((r) => r.signup_id), ['2']);
    assert.equal(parsed.records[0].duplicate_note, 'Same person as another fixture signup');
    assert.ok(parsed.records[0].marked_duplicate_at);
  });

  await t.test('Let them all in neither counts nor admits a marked row', async () => {
    const waitlistOpen = require('../src/services/waitlist-open');
    const settings = require('../src/services/release-mail-setting');
    // A second waiting row, so the run has somebody to admit.
    await pool.query(
      `INSERT INTO waitlist_signups (id, email, submitted_at) VALUES (4, 'other@example.invalid', NOW())`);
    await settings.setWaitlistEnabled(pool, { enabled: false, actorId: 3 });
    await settings.setReleaseMail(pool, { enabled: false, actorId: 3 });

    const counted = await waitlistOpen.countWaiting(pool);
    assert.equal(counted, 1, 'only id 4 is waiting; id 2 is marked and id 1 was admitted');
    const started = await waitlistOpen.startAdmitAll(pool, { actorId: 3 });
    assert.equal(started, 1);
    const tick = await waitlistOpen.admitAllTick({ databaseUrl: String(url) }, pool);
    assert.equal(tick.admitted, 1);
    assert.equal((await row(2)).released_at, null, 'the marked row stayed waiting');
    assert.ok((await row(4)).released_at);
  });

  await t.test('removing the mark puts a waiting row back, and it can be admitted', async () => {
    const unmarked = await request('POST', '/api/v4/admin/waitlist/unmark-duplicate', { ids: [2] });
    assert.deepEqual(unmarked.body.data.unmarked, [2]);
    const released = await request('POST', '/api/v4/admin/waitlist/2/release');
    assert.equal(released.status, 200);
    assert.ok((await row(2)).released_at);

    // Once marked again it is refused, even though it is admitted.
    await request('POST', '/api/v4/admin/waitlist/mark-duplicate', { ids: [2] });
    const again = await request('POST', '/api/v4/admin/waitlist/2/release');
    assert.equal(again.status, 409);
  });
});
