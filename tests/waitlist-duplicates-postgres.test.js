'use strict';

// A waitlist signup marked as a duplicate, on the real schema: it leaves the
// waiting list, its count and the "Let them all in" run, nothing that admits
// people lets it in, and taking the mark off puts it back. Required when
// TEST_DATABASE_URL is set, skipped when no server is reachable.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a signup marked as a duplicate on the real schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = `waitlist_dup_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  const poolPath = require.resolve('../src/db/pool');
  const originalPool = require.cache[poolPath];
  require.cache[poolPath] = {
    exports: { getPool: () => pool }, loaded: true, id: poolPath, filename: poolPath, paths: originalPool ? originalPool.paths : [],
  };
  let server;
  t.after(async () => {
    if (server) await new Promise((r) => { server.close(r); });
    if (originalPool) require.cache[poolPath] = originalPool; else delete require.cache[poolPath];
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.end();
  });

  const waitlistAdminRoutes = require('../src/routes/topochain/admin/waitlist');
  const waitlist = require('../src/services/waitlist');
  const waitlistOpen = require('../src/services/waitlist-open');
  const { rows: [boss] } = await pool.query(
    "INSERT INTO users (username, password, is_admin) VALUES ('dup-admin', 'x', TRUE) RETURNING id"
  );
  const { rows: people } = await pool.query(
    `INSERT INTO waitlist_signups (email, released_at) VALUES
       ('real@example.invalid', NULL), ('second@example.invalid', NULL),
       ('third@example.invalid', NULL), ('in@example.invalid', NOW()) RETURNING id, email`
  );
  const [real, second, third, inside] = people.map((r) => Number(r.id));

  const mailed = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: boss.id, username: 'dup-admin', isAdmin: true, canAdminWrite: req.headers['x-read-only'] !== '1' };
    next();
  });
  const routes = waitlistAdminRoutes.waitlistAdminRoutes || waitlistAdminRoutes;
  app.use(routes({ mailTransport: { provider: 'test', send: async (m) => { mailed.push(m); } } }));
  server = app.listen(0);
  await new Promise((r) => { server.once('listening', r); });
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* the CSV */ }
    return { status: res.status, json, text };
  };
  const MARK = '/api/v4/admin/waitlist/mark-duplicate';
  const listed = async (status) => (await call('GET', `/api/v4/admin/waitlist?status=${status}`)).json.data.map((r) => r.id).sort((a, b) => a - b);

  await t.test('only a write admin marks, and a bad body changes nothing', async () => {
    assert.equal((await call('POST', MARK, { ids: [second], duplicate: true }, { 'x-read-only': '1' })).status, 403);
    for (const body of [{}, { ids: [], duplicate: true }, { ids: [second] }, { ids: [second], duplicate: true, note: 4 },
      { ids: [second], duplicate: true, note: 'x'.repeat(241) }]) {
      assert.equal((await call('POST', MARK, body)).status, 422, JSON.stringify(body));
    }
    assert.deepEqual(await listed('duplicate'), []);
  });

  await t.test('a marked signup leaves Waiting for Duplicates, with who, when and the note', async () => {
    const res = await call('POST', MARK, { ids: [second, third, 999999], duplicate: true, note: '  same as real@  ' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data.changed.sort((a, b) => a - b), [second, third]);
    assert.deepEqual(await listed('pending'), [real]);
    assert.deepEqual(await listed('duplicate'), [second, third]);
    assert.deepEqual(await listed('released'), [inside]);
    const row = (await call('GET', '/api/v4/admin/waitlist?status=duplicate')).json.data[0];
    assert.equal(row.duplicate.by, 'dup-admin');
    assert.equal(row.duplicate.note, 'same as real@');
    assert.ok(row.duplicate.at);
    const { waiting, duplicates, admitted } = (await call('GET', '/api/v4/admin/waitlist/analytics')).json.data;
    assert.deepEqual({ waiting, duplicates, admitted }, { waiting: 1, duplicates: 2, admitted: 1 });
    const csv = await call('GET', '/api/v4/admin/waitlist/export-csv?status=duplicate');
    assert.equal(csv.text.trim().split('\n').length, 3);
    assert.match(csv.text, /second@example\.invalid,duplicate,/);
    const found = await call('POST', '/api/v4/admin/waitlist/resolve', { text: 'second@example.invalid real@example.invalid' });
    assert.deepEqual(found.json.data.entries.map((e) => e.match), ['duplicate', 'waiting']);
  });

  await t.test('nothing admits it: not Admit, not a batch, not "Let them all in"', async () => {
    const one = await call('POST', `/api/v4/admin/waitlist/${second}/release`);
    assert.equal(one.status, 409);
    assert.match(one.json.error, /duplicate/);
    const batch = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [second, third] });
    assert.deepEqual(batch.json.data.duplicates, [second, third]);
    assert.deepEqual(batch.json.data.admitted, []);
    assert.deepEqual(batch.json.data.failed, []);
    assert.equal(await waitlistOpen.countWaiting(pool), 1);
    await assert.rejects(waitlist.releaseWaitlistSignup(pool, second), { code: 'duplicate' });
    const { rows } = await pool.query('SELECT id FROM waitlist_signups WHERE id = ANY($1) AND released_at IS NOT NULL', [[second, third]]);
    assert.deepEqual(rows, []);
    assert.equal(mailed.length, 0);
  });

  await t.test('taking the mark off puts it back in line, and it can be admitted', async () => {
    const off = await call('POST', MARK, { ids: [second, real], duplicate: false });
    assert.deepEqual(off.json.data.changed, [second], 'a row with no mark is not a change');
    assert.deepEqual(await listed('pending'), [real, second]);
    assert.equal((await call('POST', `/api/v4/admin/waitlist/${second}/release`)).status, 200);
    assert.deepEqual(await listed('released'), [second, inside]);
  });

  await t.test('an account can be marked invalid as a duplicate', async () => {
    const { rows: [u] } = await pool.query("INSERT INTO users (username, password) VALUES ('dup-second', 'x') RETURNING id");
    const shown = await require('../src/services/user-validity').setValidity(pool, {
      userId: u.id, invalid: true, reason: 'duplicate', actor: { id: boss.id, username: 'dup-admin' },
    });
    assert.equal(shown.invalid_reason, 'duplicate');
  });
});
