// The public directory's figures (src/services/public-app-directory.js
// publicMonthActivity) against a real PostgreSQL: the month's changes and the
// people who made them, and everyone who ever made a change that went live,
// which the people box leads with (frontend/src/features/home/open-apps.tsx
// PeopleBox). The route's half, with its SQL pinned, is
// tests/public-api.test.js.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/public-month-activity-postgres.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const { publicMonthActivity } = require('../src/services/public-app-directory');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the people box counts everyone who ever built in a public community; the month\'s figures keep their window (PostgreSQL)',
  { timeout: 180000 }, async (t) => {
    const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2_000 });
    try { await admin.query('SELECT 1'); } catch (error) {
      await admin.end();
      if (process.env.TEST_DATABASE_URL) throw error;
      t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
      return;
    }
    const name = `public_month_${crypto.randomBytes(6).toString('hex')}`;
    await require('./lib/schema-db').create(admin, name);
    const url = new URL(DSN);
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: String(url), max: 4 });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    });

    const makeUser = async (username, synthetic = false) => (await pool.query(
      `INSERT INTO users (username, password, is_synthetic) VALUES ($1, 'unused', $2) RETURNING id`,
      [username, synthetic]
    )).rows[0].id;
    const ana = await makeUser('month_ana');
    const ben = await makeUser('month_ben');
    const cai = await makeUser('month_cai');
    const dee = await makeUser('month_dee');
    const bot = await makeUser('month_bot', true);
    const makeApp = async (slug, visibility = 'public') => (await pool.query(
      `INSERT INTO apps (slug, name, created_by, view_visibility, collab_visibility, status)
       VALUES ($1, $1, $2, $3, $3, 'running') RETURNING id`,
      [slug, ana, visibility]
    )).rows[0].id;
    const open = await makeApp('month-open');
    const other = await makeApp('month-other');
    const hidden = await makeApp('month-hidden', 'private');
    // A change that went live `days` ago. A row inserted as merged reads as
    // live (schema.sql chat_sessions_inserted_merged_live) unless the merge
    // machine writes it, so one merged and not live yet is written as it does.
    const change = (appId, userId, days) => pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, merged_at)
       VALUES ($1, $2, 'merged', NOW() - make_interval(days => $3::int))`,
      [appId, userId, days]
    );
    const notLiveYet = async (appId, userId) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL app.wf_writer = 'transition'`);
        await client.query(
          `INSERT INTO chat_sessions (app_id, user_id, status, merged_at) VALUES ($1, $2, 'merged', NOW())`,
          [appId, userId]
        );
        await client.query('COMMIT');
      } finally { client.release(); }
    };

    assert.deepEqual(await publicMonthActivity(pool), { changes: 0, contributors: 0, all_time_contributors: 0 }, 'nothing yet');

    // This month: Ana twice in two communities and Ben once; the bot's change counts, the bot does not.
    await change(open, ana, 2);
    await change(other, ana, 5);
    await change(open, ben, 10);
    await change(open, bot, 1);
    // Before the window: Ana again, and Cai, who has built nothing since.
    await change(open, ana, 90);
    await change(other, cai, 400);
    // Never counted: a change merged that never went live, and a private community's.
    await notLiveYet(open, dee);
    await change(hidden, dee, 3);
    const rows = (await pool.query('SELECT COUNT(*)::int AS n FROM chat_sessions WHERE user_id = $1 AND live_at IS NULL', [dee])).rows[0];
    assert.equal(rows.n, 1, 'the fixture holds a merged change that is not live yet');

    assert.deepEqual(await publicMonthActivity(pool), {
      changes: 4,
      contributors: 2,
      all_time_contributors: 3,
    });
  });
