'use strict';

// The bot reply style's reads and writes against the full schema: NULL and
// missing rows read as simple, any account's explicit detailed is honoured,
// and saving detailed writes that value (not NULL) to the account.
//
// Run with: node --test tests/homeroom-bot-reply-style-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('bot reply style: simple by default, detailed stored explicitly', { timeout: 120000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `bot_reply_style_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

  const style = require('../src/services/homeroom-bot-style');
  const { rows: [never] } = await pool.query(
    "INSERT INTO users (username, password) VALUES ('never_chose', 'x') RETURNING id",
  );
  const { rows: [adminUser] } = await pool.query(
    "INSERT INTO users (username, password, is_admin) VALUES ('old_admin', 'x', TRUE) RETURNING id",
  );
  const { rows: [newRow] } = await pool.query('SELECT bot_reply_style FROM users WHERE id = $1', [never.id]);
  assert.equal(newRow.bot_reply_style, null, 'a new account stores NULL');

  assert.deepEqual(await style.readSettings(pool, never.id), { style: 'simple' });
  assert.deepEqual(await style.readSettings(pool, adminUser.id), { style: 'simple' });
  assert.equal(await style.readSettings(pool, 999999), null);
  assert.equal(await style.styleFor(pool, never.id), 'simple');
  assert.equal(await style.styleFor(pool, adminUser.id), 'simple');
  assert.equal(await style.styleFor(pool, 999999), 'simple');

  assert.deepEqual(await style.saveSettings(pool, never.id, { style: 'detailed' }), { style: 'detailed' });
  const { rows: [stored] } = await pool.query('SELECT bot_reply_style FROM users WHERE id = $1', [never.id]);
  assert.equal(stored.bot_reply_style, 'detailed', 'turning short answers off stores detailed explicitly');
  assert.equal(await style.styleFor(pool, never.id), 'detailed');
  assert.deepEqual(await style.readSettings(pool, never.id), { style: 'detailed' });

  assert.deepEqual(await style.saveSettings(pool, never.id, { style: 'simple' }), { style: 'simple' });
  const { rows: [back] } = await pool.query('SELECT bot_reply_style FROM users WHERE id = $1', [never.id]);
  assert.equal(back.bot_reply_style, 'simple');
  assert.equal(await style.styleFor(pool, never.id), 'simple');
});
