'use strict';

// The avatar creator's stored parts, against the whole PostgreSQL schema
// (request #7525): GET / PUT /api/me/avatar-style through the real router.
//
// It pins what the client depends on and a source-only test cannot: an account
// with no avatar answers `{ style: null }`; a save answers the style it wrote
// and the next read returns it; a second save replaces it rather than adding a
// row; a broken style is a 400 and changes nothing; one account never sees or
// overwrites another's; and deleting the account takes the row with it.
//
// The database copies the schema template tests/lib/schema-db.js keeps on the
// server, rather than replaying all 155 migrations: the table it reads is in
// schema.sql either way, and a shard already runs several database suites at
// once inside its memory limit.
//
// Skipped when no server is reachable, and required when TEST_DATABASE_URL
// is set.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const schemaDb = require('./lib/schema-db');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const STYLE = {
  hair: 'curly', hairColour: 'pink', skin: 'tone1', eyes: 'glasses', mouth: 'grin', background: 'rose',
};
const OTHER = {
  hair: 'bun', hairColour: 'grey', skin: 'tone6', eyes: 'sleepy', mouth: 'calm', background: 'moss',
};

test('avatar style: read, save, replace, refuse and forget (#7525)', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = 'avatar_style_' + crypto.randomBytes(6).toString('hex');
  await schemaDb.create(admin, name);
  const url = new URL(DSN); url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await require('../src/db/pool').getPool({ databaseUrl: String(url) }).end();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const user = async (username) => (await pool.query(
    `INSERT INTO users (username, password) VALUES ($1, 'x') RETURNING id`, [username])).rows[0].id;
  const me = await user('avatar_style_me');
  const someone = await user('avatar_style_someone');

  // The real router, with the me-scope gate's `req.user` supplied the way
  // authMiddleware supplies it.
  const express = require('express');
  const { profileRoutes } = require('../src/routes/profile');
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: req.headers['x-test-user'] === 'someone' ? someone : me }; next(); });
  app.use(profileRoutes({ databaseUrl: String(url) }));
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, body) => {
    const res = await fetch(`${base}/api/me/avatar-style`, {
      method,
      headers: { 'x-test-user': who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  const empty = await call('me', 'GET');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { style: null }, 'no avatar made yet');

  const saved = await call('me', 'PUT', STYLE);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { style: STYLE });
  assert.deepEqual((await call('me', 'GET')).body, { style: STYLE }, 'the next read returns it');

  const replaced = await call('me', 'PUT', OTHER);
  assert.deepEqual(replaced.body, { style: OTHER });
  const { rows } = await pool.query('SELECT style FROM user_avatar_styles WHERE user_id = $1', [me]);
  assert.equal(rows.length, 1, 'a second save replaces the row');
  assert.deepEqual(rows[0].style, OTHER);

  assert.deepEqual((await call('someone', 'GET')).body, { style: null }, 'another account has its own');
  const bad = await call('me', 'PUT', { ...STYLE, hair: 'mohawk' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /hair/);
  assert.deepEqual((await call('me', 'GET')).body, { style: OTHER }, 'a refused style changes nothing');

  await pool.query('DELETE FROM users WHERE id = $1', [me]);
  const after = await pool.query('SELECT 1 FROM user_avatar_styles WHERE user_id = $1', [me]);
  assert.equal(after.rows.length, 0, 'the row goes with the account');
});
