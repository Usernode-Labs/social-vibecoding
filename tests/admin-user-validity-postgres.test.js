'use strict';

// 10 Dec 2026: an admin marks an account invalid with a reason ("Invalid
// email" or Other) and an optional note, from Admin › Users, and Homeroom
// sends it no mail and no phone alerts until it is marked valid again
// (src/services/user-validity.js, POST /api/admin/users/:id/validity). Runs
// against the full schema like the other *-postgres tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const { Pool } = require('pg');
const express = require('express');

const { adminRoutes } = require('../src/routes/admin');

test('an admin marks an account invalid and valid again', { timeout: 120000 }, async (t) => {
  const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
  }
  const name = 'admin_validity_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = '/' + name;
  const dbUrl = String(url);
  const config = { databaseUrl: dbUrl };
  const routePool = require('../src/db/pool').getPool(config);
  const schema = fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8');
  const pool = new Pool({ connectionString: dbUrl, max: 8 });
  t.after(async () => {
    await routePool.end();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  await pool.query(schema);
  await pool.query(
    `INSERT INTO users (id, username, password, is_admin, admin_readonly, email, email_confirmed) VALUES
       (1, 'valid-admin', 'not-a-login', TRUE, FALSE, 'admin@example.invalid', TRUE),
       (2, 'valid-person', 'not-a-login', FALSE, FALSE, 'Person@Example.invalid', TRUE),
       (3, 'valid-other', 'not-a-login', FALSE, FALSE, 'other@example.invalid', TRUE)`);

  let viewer = { id: 1, username: 'valid-admin', isAdmin: true, canAdminWrite: true, adminReadonly: false };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = viewer; next(); });
  app.use(adminRoutes(config));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, route, body) => {
    const response = await fetch(base + route, {
      method, headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  };
  const listed = async (id) => (await request('GET', '/api/admin/users')).data.find((u) => Number(u.id) === id);
  const eventsOf = async (type) => (await pool.query('SELECT user_id, metadata FROM events WHERE event_type = $1 ORDER BY id', [type])).rows;

  await t.test('mark invalid: who, when, why and the note, in the list too', async () => {
    const res = await request('POST', '/api/admin/users/2/validity', { invalid: true, reason: 'invalid_email', note: '  Bounced at Brevo  ' });
    assert.equal(res.status, 200);
    assert.equal(res.data.invalid_reason, 'invalid_email');
    assert.equal(res.data.invalid_note, 'Bounced at Brevo');
    assert.equal(res.data.invalid_by_username, 'valid-admin');
    assert.ok(res.data.invalid_at);
    const row = await listed(2);
    assert.equal(row.invalid_reason, 'invalid_email');
    assert.equal(row.invalid_note, 'Bounced at Brevo');
    assert.equal(row.invalid_by_username, 'valid-admin');
    assert.ok(row.invalid_at);
    assert.equal((await listed(3)).invalid_at, null);
    const [ev] = await eventsOf('user_marked_invalid');
    assert.equal(ev.user_id, 2);
    assert.equal(ev.metadata.reason, 'invalid_email');
    assert.equal(ev.metadata.by, 'valid-admin');
  });

  await t.test('refusals: a reason outside the list, a long note, yourself, nobody', async () => {
    assert.equal((await request('POST', '/api/admin/users/3/validity', { invalid: true, reason: 'spam' })).status, 400);
    assert.equal((await request('POST', '/api/admin/users/3/validity', { invalid: true })).status, 400);
    assert.equal((await request('POST', '/api/admin/users/3/validity', { invalid: true, reason: 'other', note: 'x'.repeat(241) })).status, 400);
    assert.equal((await request('POST', '/api/admin/users/3/validity', { reason: 'other' })).status, 400, 'invalid must be a boolean');
    assert.equal((await request('POST', '/api/admin/users/1/validity', { invalid: true, reason: 'other' })).status, 400, 'not yourself');
    assert.equal((await request('POST', '/api/admin/users/999/validity', { invalid: true, reason: 'other' })).status, 404);
    assert.equal((await listed(3)).invalid_at, null);
  });

  await t.test('Duplicate account is a reason like the other two', async () => {
    const res = await request('POST', '/api/admin/users/3/validity', { invalid: true, reason: 'duplicate_account', note: 'Same person as account 2' });
    assert.equal(res.status, 200);
    assert.equal(res.data.invalid_reason, 'duplicate_account');
    assert.equal(res.data.invalid_note, 'Same person as account 2');
    const ev = (await eventsOf('user_marked_invalid')).at(-1);
    assert.equal(ev.user_id, 3);
    assert.equal(ev.metadata.reason, 'duplicate_account');
  });

  await t.test('a view-only admin is refused', async () => {
    viewer = { ...viewer, canAdminWrite: false, adminReadonly: true };
    try {
      assert.equal((await request('POST', '/api/admin/users/3/validity', { invalid: true, reason: 'other' })).status, 403);
    } finally {
      viewer = { ...viewer, canAdminWrite: true, adminReadonly: false };
    }
  });

  await t.test('mark valid clears all four and says so', async () => {
    const res = await request('POST', '/api/admin/users/2/validity', { invalid: false });
    assert.equal(res.status, 200);
    assert.equal(res.data.invalid_at, null);
    const { rows: [u] } = await pool.query('SELECT invalid_at, invalid_by, invalid_reason, invalid_note FROM users WHERE id = 2');
    assert.deepEqual(u, { invalid_at: null, invalid_by: null, invalid_reason: null, invalid_note: null });
    assert.equal((await eventsOf('user_marked_valid')).length, 1);
  });

  await t.test('mark valid lifts a bounce block whatever the reason, never a spam complaint', async () => {
    await pool.query("INSERT INTO mail_suppressions (recipient, reason) VALUES ('person@example.invalid', 'bounce'), ('other@example.invalid', 'complaint')");
    // A hard bounce marked it, then an admin re-marked it Other: Valid must still mean mail goes.
    await request('POST', '/api/admin/users/2/validity', { invalid: true, reason: 'other' });
    await request('POST', '/api/admin/users/2/validity', { invalid: false });
    await request('POST', '/api/admin/users/3/validity', { invalid: true, reason: 'invalid_email' });
    await request('POST', '/api/admin/users/3/validity', { invalid: false });
    const { rows } = await pool.query('SELECT recipient, reason FROM mail_suppressions ORDER BY recipient');
    assert.deepEqual(rows, [{ recipient: 'other@example.invalid', reason: 'complaint' }]);
  });

  await t.test('an admin marked invalid by a bounce can mark their own account valid, never invalid', async () => {
    await pool.query("UPDATE users SET invalid_at = NOW(), invalid_reason = 'invalid_email' WHERE id = 1");
    const res = await request('POST', '/api/admin/users/1/validity', { invalid: false });
    assert.equal(res.status, 200);
    assert.equal(res.data.invalid_at, null);
    assert.equal((await request('POST', '/api/admin/users/1/validity', { invalid: true, reason: 'other' })).status, 400);
  });

  await t.test('confirming a new address clears "Invalid email", not Other', async () => {
    const accountEmail = require('../src/services/account-email');
    const prove = async (userId, previous, next) => {
      await pool.query(`INSERT INTO account_email_verifications (user_id, email, code_hash, password_hash, previous_email, expires_at)
        VALUES ($1, $2, $3, 'not-a-login', $4, NOW() + INTERVAL '10 minutes')`,
      [userId, next, await bcrypt.hash('123456', 4), previous]);
      return accountEmail.verifyCode(pool, userId, '123456');
    };
    await request('POST', '/api/admin/users/2/validity', { invalid: true, reason: 'invalid_email' });
    await request('POST', '/api/admin/users/3/validity', { invalid: true, reason: 'other', note: 'kept' });
    await prove(2, 'Person@Example.invalid', 'person.new@example.invalid');
    await prove(3, 'other@example.invalid', 'other.new@example.invalid');
    const { rows } = await pool.query('SELECT id, invalid_reason, invalid_note FROM users WHERE id IN (2, 3) ORDER BY id');
    assert.deepEqual(rows, [{ id: 2, invalid_reason: null, invalid_note: null }, { id: 3, invalid_reason: 'other', invalid_note: 'kept' }]);
    const cleared = (await eventsOf('user_marked_valid')).at(-1);
    assert.equal(cleared.user_id, 2);
    assert.equal(cleared.metadata.by, 'new_email');
  });
});
