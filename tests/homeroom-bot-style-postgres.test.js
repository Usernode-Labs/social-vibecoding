'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot":
// the style queries against the REAL schema in a throwaway PostgreSQL
// database. An unset choice reads as short answers; saving off stores
// 'detailed' explicitly; a stored choice follows any account, admin or not.
// Skipped when no server is reachable, and required when TEST_DATABASE_URL
// is set: the same contract as the other *-postgres tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('bot reply style reads and writes against the full schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = 'bot_style_' + crypto.randomBytes(6).toString('hex');
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const style = require('../src/services/homeroom-bot-style');

  const { rows: [member] } = await pool.query(
    `INSERT INTO users (username, password, has_platform_access) VALUES ('bot_style_member', 'x', TRUE) RETURNING id`
  );
  assert.equal(member.id > 0, true);

  assert.deepEqual(await style.readSettings(pool, member.id), { style: 'simple' },
    'a never-chosen account reads as short answers');
  assert.equal(await style.styleFor(pool, member.id), 'simple');

  assert.deepEqual(await style.saveSettings(pool, member.id, { style: 'detailed' }), { style: 'detailed' });
  const { rows: [stored] } = await pool.query('SELECT bot_reply_style FROM users WHERE id = $1', [member.id]);
  assert.equal(stored.bot_reply_style, 'detailed', 'turning the switch off stores detailed explicitly');
  assert.deepEqual(await style.readSettings(pool, member.id), { style: 'detailed' });
  assert.equal(await style.styleFor(pool, member.id), 'detailed');

  assert.deepEqual(await style.saveSettings(pool, member.id, { style: 'simple' }), { style: 'simple' });
  assert.equal(await style.styleFor(pool, member.id), 'simple');

  const { rows: [adminUser] } = await pool.query(
    `INSERT INTO users (username, password, has_platform_access, is_admin) VALUES ('bot_style_admin', 'x', TRUE, TRUE) RETURNING id`
  );
  assert.equal(await style.styleFor(pool, adminUser.id), 'simple',
    'an admin who never chose also reads as short answers');
  await pool.query('UPDATE users SET bot_reply_style = NULL WHERE id = $1', [member.id]);
  assert.equal(await style.styleFor(pool, member.id), 'simple', 'a stored NULL reads as short answers again');

  assert.equal(await style.readSettings(pool, 999999999), null);
  assert.equal(await style.styleFor(pool, 999999999), 'simple', 'a missing account still answers short');
});
