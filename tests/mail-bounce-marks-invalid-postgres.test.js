'use strict';

// src/services/mail/events.js + src/services/user-validity.js markBounced.
// 10 Dec 2026: a hard bounce marks every account on that address invalid with
// "Invalid email", set by nobody. A soft bounce or a spam complaint does not,
// and an account an admin already marked keeps its own reason and note.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a hard bounce marks the account invalid, nothing else does', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end(); if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('Set TEST_DATABASE_URL for PostgreSQL'); return;
  }
  const name = 'mail_bounce_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url) });
  const poolModule = require('../src/db/pool');
  const original = poolModule.getPool;
  poolModule.getPool = () => pool;
  t.after(async () => {
    poolModule.getPool = original; await pool.end();
    await admin.query(`DROP DATABASE ${name}`); await admin.end();
  });
  const config = { databaseUrl: String(url), adminUsername: 'mail-test-admin', adminPassword: 'only-for-tests', selfAppSlug: 'mail-test-platform', platformRepoUrl: 'https://github.com/Usernode-Labs/social-vibecoding' };
  await require('../src/db/migrate').migrate(config);
  const events = require('../src/services/mail/events');
  const people = ['resend-hard', 'brevo-hard', 'brevo-invalid', 'soft', 'complaint', 'already'];
  for (const p of people) {
    await pool.query("INSERT INTO users (username, password, email, email_confirmed) VALUES ($1, 'x', $2, TRUE)", [p, `${p.toUpperCase()}@example.invalid`]);
    const provider = p.startsWith('resend') ? 'http' : 'brevo';
    await pool.query("INSERT INTO mail_deliveries (kind, recipient, provider, status, provider_message_id) VALUES ('otp', $1, $2, 'sent', $3)",
      [`${p}@example.invalid`, provider, `id-${p}`]);
  }
  await pool.query("UPDATE users SET invalid_at = NOW(), invalid_reason = 'other', invalid_note = 'by hand' WHERE username = 'already'");
  const brevo = (p, event) => events.ingestBrevo(pool, { event, 'message-id': `<id-${p}>`, ts_epoch: Date.now() });

  await events.ingestResend(pool, { type: 'email.bounced', data: { email_id: 'id-resend-hard', bounce: { type: 'Permanent' } } }, 'e1');
  await brevo('brevo-hard', 'hard_bounce');
  await brevo('brevo-invalid', 'invalid_email');
  await brevo('soft', 'soft_bounce');
  await brevo('complaint', 'spam');
  await brevo('already', 'hard_bounce');

  const { rows } = await pool.query('SELECT username, invalid_reason, invalid_by, invalid_note FROM users WHERE username = ANY($1) ORDER BY id', [people]);
  const by = Object.fromEntries(rows.map((r) => [r.username, r]));
  assert.equal(by['resend-hard'].invalid_reason, 'invalid_email');
  assert.equal(by['resend-hard'].invalid_by, null);
  assert.match(by['resend-hard'].invalid_note, /hard bounce/i);
  assert.equal(by['brevo-hard'].invalid_reason, 'invalid_email');
  assert.equal(by['brevo-invalid'].invalid_reason, 'invalid_email');
  assert.equal(by.soft.invalid_reason, null, 'a soft bounce is not a dead address');
  assert.equal(by.complaint.invalid_reason, null, 'a complaint suppresses but does not mark');
  assert.deepEqual([by.already.invalid_reason, by.already.invalid_note], ['other', 'by hand']);
  const { rows: ev } = await pool.query("SELECT metadata FROM events WHERE event_type = 'user_marked_invalid'");
  assert.equal(ev.length, 3);
  assert.ok(ev.every((e) => e.metadata.by === 'hard_bounce'));
});
