'use strict';

// Direct visits (src/services/direct-visits.js) against a real PostgreSQL:
// one visit a person a day however many processes count it, pages and sites
// added up, and no more than MAX_KEYS of them a day.
//
// Run with: node --test tests/direct-visits-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const visits = require('../src/services/direct-visits');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('direct visits add up per app, day and key (PostgreSQL)',
  { timeout: 180000 }, async (t) => {
    const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2_000 });
    try { await admin.query('SELECT 1'); } catch (error) {
      await admin.end();
      if (process.env.TEST_DATABASE_URL) throw error;
      t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
      return;
    }
    const name = `direct_visits_${crypto.randomBytes(6).toString('hex')}`;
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

    const user = (await pool.query("INSERT INTO users (username, password) VALUES ('direct_ana', 'unused') RETURNING id")).rows[0].id;
    const app = (await pool.query(
      `INSERT INTO apps (slug, name, created_by, view_visibility, collab_visibility, status)
       VALUES ('direct-app', 'Direct', $1, 'public', 'public', 'running') RETURNING id`, [user])).rows[0].id;
    const open = (ip, uri, referer) => visits.record(pool, {
      headers: { 'user-agent': 'Mozilla/5.0', 'x-usernode-gate': 'kubernetes', 'x-forwarded-for': `${ip}, 10.0.0.1`, referer },
      socket: { remoteAddress: '10.0.0.1' },
    }, { appId: app, host: 'direct-app.example', uri, key: 'k' });

    for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3', '203.0.113.5', '203.0.113.6']) await open(ip, '/', 'https://news.example/a');
    await open('203.0.113.1', '/b/ferritin');
    // Another process, with a memory of its own, sees the same person.
    visits._resetForTest();
    await open('203.0.113.1', '/');
    assert.deepEqual(await visits.forApp(pool, app, 7), {
      visits: 5, pages: [{ path: '/', visits: 6 }], from: [{ site: 'news.example', visits: 5 }],
    });

    await pool.query(
      `INSERT INTO app_direct_visits (app_id, day, kind, key, visits)
       SELECT $1, CURRENT_DATE, 'page', '/fill/' || n, 1 FROM generate_series(1, $2::int) n`, [app, visits.MAX_KEYS]);
    await open('203.0.113.4', '/one-too-many');
    await open('203.0.113.4', '/');
    const keys = async (key) => (await pool.query(
      "SELECT visits FROM app_direct_visits WHERE app_id = $1 AND kind = 'page' AND key = $2", [app, key])).rows;
    assert.deepEqual(await keys('/one-too-many'), [], 'no room for a new page');
    assert.deepEqual(await keys('/'), [{ visits: 7 }], 'a page already kept still counts');

    await pool.query('UPDATE app_direct_visits SET day = CURRENT_DATE - 7 WHERE app_id = $1', [app]);
    assert.equal((await visits.forApp(pool, app, 7)).visits, 0, 'outside the last 7 days');
    assert.equal((await visits.forApp(pool, app, 30)).visits, 6);
  });
