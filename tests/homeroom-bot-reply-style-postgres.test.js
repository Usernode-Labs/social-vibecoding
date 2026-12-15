'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot":
// the account column against the full PostgreSQL schema. A NULL value means
// nobody chose yet and reads as short; only an explicit 'detailed' turns it
// off, and the service writes that value rather than clearing the column.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const replyStyle = require('../src/services/homeroom-bot-style');

async function openDatabase(t) {
  let pg;
  try { pg = require('pg'); } catch { t.skip('the pg driver is not installed'); return null; }
  const admin = new pg.Pool({ connectionString: DSN, connectionTimeoutMillis: 3000, max: 1 });
  try {
    await admin.query('SELECT 1');
  } catch (err) {
    await admin.end().catch(() => {});
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip(`no postgres reachable at ${DSN}: ${err.message}`);
    return null;
  }
  const name = `bot_reply_style_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: String(url), max: 2 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await admin.end().catch(() => {});
  });
  const schema = fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8');
  await pool.query(schema);
  return pool;
}

test('bot_reply_style default and explicit choice persist in PostgreSQL', { timeout: 120000 }, async (t) => {
  const pool = await openDatabase(t);
  if (!pool) return;

  const insert = async (username, isAdmin, style) => {
    const { rows } = await pool.query(
      `INSERT INTO users (username, password, is_admin, bot_reply_style)
       VALUES ($1, 'x', $2, $3) RETURNING id`,
      [username, isAdmin, style]
    );
    return rows[0].id;
  };

  const neverChose = await insert('never_chose_member', false, null);
  const choseDetailed = await insert('detailed_member', false, 'detailed');

  assert.equal(await replyStyle.styleFor(pool, neverChose), 'simple');
  assert.equal(await replyStyle.styleFor(pool, choseDetailed), 'detailed');
  assert.deepEqual(await replyStyle.readSettings(pool, neverChose), { style: 'simple' });
  assert.deepEqual(await replyStyle.readSettings(pool, choseDetailed), { style: 'detailed' });

  assert.deepEqual(await replyStyle.saveSettings(pool, neverChose, { style: 'detailed' }), { style: 'detailed' });
  assert.equal((await pool.query('SELECT bot_reply_style FROM users WHERE id = $1', [neverChose])).rows[0].bot_reply_style, 'detailed');
  assert.equal(await replyStyle.styleFor(pool, neverChose), 'detailed');

  assert.deepEqual(await replyStyle.saveSettings(pool, neverChose, { style: 'simple' }), { style: 'simple' });
  assert.equal((await pool.query('SELECT bot_reply_style FROM users WHERE id = $1', [neverChose])).rows[0].bot_reply_style, 'simple');
  assert.equal(await replyStyle.styleFor(pool, neverChose), 'simple');

  assert.equal(await replyStyle.styleFor(pool, 2147483647), 'simple');
  assert.equal(await replyStyle.readSettings(pool, 2147483647), null);
});
