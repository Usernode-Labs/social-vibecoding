'use strict';

// The four themed starter templates drive their real generated starter.js
// routes against a real PostgreSQL database: goals/claims/check-ins, media
// posts/likes, and the shared game_scores board for both games. Skipped when
// no server is reachable, required when TEST_DATABASE_URL is set.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');
const { Pool } = require('pg');
const express = require('express');

const { getTemplateFiles } = require('../src/services/template');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const THEMED = ['social-productivity', 'multimedia-social', '2d-game', '3d-game'];

function loadStarter(code, filename) {
  const mod = new Module(filename, null);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(require('path').dirname(filename));
  mod._compile(code, filename);
  return mod.exports;
}

function userHeader(id, username) {
  return encodeURIComponent(JSON.stringify({ id, username }));
}

async function withStarter(t, id, run) {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return false;
  }
  const name = `tmpl_${id.replace(/-/g, '_')}_${crypto.randomBytes(5).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN);
  url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  const files = getTemplateFiles('My App', 'my-app-123', 'pg://x', null, { template: id });
  const starter = files.find((f) => f.path === 'starter.js').content;
  const exported = loadStarter(starter, `/tmp/${name}-starter.js`);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.headers['x-user'];
    if (raw) {
      try { req.user = JSON.parse(decodeURIComponent(String(raw))); } catch { /* no user */ }
    }
    next();
  });
  exported.mount(app, pool);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, user, body) => {
    const headers = {};
    if (user) headers['x-user'] = userHeader(user.id, user.username);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
  try {
    return await run({ call, pool, base, files });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

test('starter templates against the real database', { timeout: 180000 }, async (t) => {
  const ada = { id: 1, username: 'ada' };
  const grace = { id: 2, username: 'grace' };
  const sam = { id: 3, username: 'sam' };

  let ran = await withStarter(t, 'social-productivity', async ({ call, pool }) => {
    const empty = await call('GET', '/api/goals', ada);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.goals, []);
    assert.deepEqual(empty.data.me, ada);

    assert.equal((await call('POST', '/api/goals', ada, { title: '   ' })).status, 400);
    assert.equal((await call('POST', '/api/goals', ada, { title: 'x'.repeat(121) })).status, 400);

    const added = await call('POST', '/api/goals', ada, { title: '  Ship the starter  ', created_by: 999 });
    assert.equal(added.status, 201);
    assert.equal(added.data.goal.title, 'Ship the starter');
    assert.equal(added.data.goal.created_by, ada.id, 'server takes the user from the token');
    assert.equal(added.data.goal.created_by_name, 'ada');
    const id = added.data.goal.id;

    const claimed = await call('POST', `/api/goals/${id}/claim`, grace);
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.goal.claimed_by, grace.id);
    assert.equal(claimed.data.goal.status, 'doing');
    const again = await call('POST', `/api/goals/${id}/claim`, sam);
    assert.equal(again.status, 409);
    assert.equal(again.data.error, 'Someone already claimed this goal.');
    assert.equal((await call('POST', '/api/goals/999999/claim', grace)).status, 404);
    assert.equal((await call('POST', '/api/goals/not-an-id/claim', grace)).status, 404);

    assert.equal((await call('POST', `/api/goals/${id}/checkins`, ada, { note: 'nope', progress: 10 })).status, 403);
    assert.equal((await call('POST', `/api/goals/${id}/checkins`, grace, { note: ' ', progress: 10 })).status, 400);
    assert.equal((await call('POST', `/api/goals/${id}/checkins`, grace, { note: 'x'.repeat(281), progress: 10 })).status, 400);
    assert.equal((await call('POST', `/api/goals/${id}/checkins`, grace, { note: 'ok', progress: 101 })).status, 400);
    assert.equal((await call('POST', `/api/goals/${id}/checkins`, grace, { note: 'ok', progress: 2.5 })).status, 400);
    assert.equal((await call('POST', '/api/goals/999999/checkins', grace, { note: 'ok', progress: 10 })).status, 404);

    const checkin = await call('POST', `/api/goals/${id}/checkins`, grace, { note: 'Halfway there', progress: 50 });
    assert.equal(checkin.status, 201);
    assert.equal(checkin.data.goal.progress, 50);
    assert.equal(checkin.data.goal.latest_checkin.note, 'Halfway there');
    assert.equal(checkin.data.goal.latest_checkin.username, 'grace');
    assert.equal(checkin.data.goal.status, 'doing');

    const done = await call('POST', `/api/goals/${id}/checkins`, grace, { note: 'Finished', progress: 100 });
    assert.equal(done.data.goal.status, 'done');
    assert.equal(done.data.goal.progress, 100);

    const listed = await call('GET', '/api/goals', sam);
    assert.equal(listed.data.goals.length, 1);
    assert.equal(listed.data.goals[0].latest_checkin.note, 'Finished');

    const tables = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
    );
    assert.deepEqual(tables.rows.map((r) => r.table_name), ['goal_checkins', 'goals']);
    return true;
  });
  if (!ran) return;

  ran = await withStarter(t, 'multimedia-social', async ({ call, pool }) => {
    assert.equal((await call('GET', '/api/posts', ada)).status, 200);
    assert.equal((await call('POST', '/api/posts', ada, { kind: 'gif', url: 'https://example.com/a.gif' })).status, 400);
    assert.equal((await call('POST', '/api/posts', ada, { kind: 'image', url: 'javascript:alert(1)' })).status, 400);
    assert.equal((await call('POST', '/api/posts', ada, { kind: 'image', url: 'ftp://example.com/a.png' })).status, 400);
    assert.equal((await call('POST', '/api/posts', ada, { kind: 'image', url: 'https://example.com/' + 'a'.repeat(1000) })).status, 400);
    assert.equal((await call('POST', '/api/posts', ada, { kind: 'image', url: 'https://example.com/a.png', caption: 'x'.repeat(201) })).status, 400);

    const posted = await call('POST', '/api/posts', ada, {
      kind: 'image', url: '  https://example.com/photo.png  ', caption: '  A photo  ', user_id: 999,
    });
    assert.equal(posted.status, 201);
    assert.equal(posted.data.post.url, 'https://example.com/photo.png');
    assert.equal(posted.data.post.caption, 'A photo');
    assert.equal(posted.data.post.username, 'ada');
    assert.equal(posted.data.post.like_count, 0);
    assert.equal(posted.data.post.liked, false);
    const id = posted.data.post.id;

    const feed = await call('GET', '/api/posts', grace);
    assert.equal(feed.data.posts.length, 1);
    assert.equal(feed.data.posts[0].liked, false);
    assert.equal(feed.data.posts[0].like_count, 0);

    const liked = await call('POST', `/api/posts/${id}/like`, grace);
    assert.equal(liked.status, 200);
    assert.deepEqual(liked.data, { liked: true, like_count: 1 });
    const unliked = await call('POST', `/api/posts/${id}/like`, grace);
    assert.deepEqual(unliked.data, { liked: false, like_count: 0 });
    await call('POST', `/api/posts/${id}/like`, grace);
    const two = await call('POST', `/api/posts/${id}/like`, sam);
    assert.deepEqual(two.data, { liked: true, like_count: 2 });

    const asGrace = await call('GET', '/api/posts', grace);
    assert.equal(asGrace.data.posts[0].liked, true);
    assert.equal(asGrace.data.posts[0].like_count, 2);
    const asAda = await call('GET', '/api/posts', ada);
    assert.equal(asAda.data.posts[0].liked, false);
    assert.equal((await call('POST', '/api/posts/999999/like', ada)).status, 404);

    const tables = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
    );
    assert.deepEqual(tables.rows.map((r) => r.table_name), ['media_likes', 'media_posts']);
    return true;
  });
  if (!ran) return;

  for (const [id, max] of [['2d-game', 100000], ['3d-game', 10000]]) {
    ran = await withStarter(t, id, async ({ call }) => {
      const initial = await call('GET', '/api/scores', ada);
      assert.equal(initial.status, 200);
      assert.deepEqual(initial.data, { top: [], best: 0 });

      for (const bad of [-1, 1.5, '10', max + 1, null, true]) {
        const res = await call('POST', '/api/scores', ada, { score: bad });
        assert.equal(res.status, 400, `${id} rejects ${JSON.stringify(bad)}`);
      }

      const first = await call('POST', '/api/scores', ada, { score: 30, user_id: 999 });
      assert.equal(first.status, 201);
      assert.equal(first.data.best, 30);
      const lower = await call('POST', '/api/scores', ada, { score: 10 });
      assert.equal(lower.data.best, 30, 'a lower score leaves the best unchanged');
      const higher = await call('POST', '/api/scores', grace, { score: 50 });
      assert.equal(higher.data.best, 50);

      const board = await call('GET', '/api/scores', ada);
      assert.equal(board.data.best, 30);
      assert.deepEqual(board.data.top, [
        { username: 'grace', best: 50 },
        { username: 'ada', best: 30 },
      ]);
      assert.equal((await call('GET', '/api/scores', sam)).data.best, 0);

      const top = await call('POST', '/api/scores', sam, { score: max });
      assert.equal(top.status, 201);
      assert.equal(top.data.best, max);
      return true;
    });
    if (!ran) return;
  }
});
