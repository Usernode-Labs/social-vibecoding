'use strict';

// src/services/mail/index.js: an account marked invalid (users.invalid_at,
// 10 Dec 2026) gets no mail, but the codes a person asks for in the moment
// (sign-in, two-step, password reset, a new address, a username change, a
// waitlist code) still go, so somebody marked by mistake can fix it.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('an invalid account gets no mail but the codes it asks for', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end(); if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('Set TEST_DATABASE_URL for PostgreSQL'); return;
  }
  const name = 'mail_invalid_' + crypto.randomBytes(6).toString('hex');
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
  const { migrate } = require('../src/db/migrate');
  await migrate(config);
  const sent = [];
  config.mailTransport = { provider: 'http', send: async (payload) => { sent.push(payload); return { providerMessageId: 'r' + sent.length }; } };
  await pool.query(`INSERT INTO users (username, password, email, email_confirmed, invalid_at, invalid_reason)
    VALUES ('bounced', 'x', 'Bounced@Example.invalid', TRUE, NOW(), 'invalid_email')`);
  const mail = require('../src/services/mail');
  const statusOf = async (kind) => (await pool.query('SELECT status, error FROM mail_deliveries WHERE kind = $1 ORDER BY id DESC LIMIT 1', [kind])).rows[0];

  await mail.send(config, { kind: 'project_invite', to: 'bounced@example.INVALID', url: 'https://example.invalid/x' });
  assert.equal(sent.length, 0, 'nothing reaches the provider');
  assert.deepEqual(await statusOf('project_invite'), { status: 'suppressed_invalid', error: 'invalid_email' });

  await mail.send(config, { kind: 'otp', to: 'bounced@example.invalid', code: '123456' });
  assert.equal(sent.length, 1, 'a sign-in code it asked for still goes');
  assert.equal((await statusOf('otp')).status, 'sent');

  assert.equal((await mail.sendTest(config, { to: 'BOUNCED@example.invalid' })).status, 'suppressed_invalid');
  assert.equal(sent.length, 1);

  await pool.query("UPDATE users SET invalid_at = NULL, invalid_reason = NULL WHERE username = 'bounced'");
  await mail.send(config, { kind: 'project_invite', to: 'bounced@example.invalid', url: 'https://example.invalid/x' });
  assert.equal(sent.length, 2, 'marked valid again, mail goes');
});

