'use strict';

// The communities a person pins to the desktop sidebar are the account's
// (src/services/community-pins.js, schema.sql "Pinned communities"): a
// member's only, ten at most, in pin order, gone when they leave, and the
// pins a device kept before are taken in once, quietly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client, Pool } = require('pg');
const express = require('express');
const communities = require('../src/services/communities');
const { communityPinRoutes } = require('../src/routes/community-pins');

test('community pins: a member\'s, ten at most, in order, dropped on leaving, imported quietly (PostgreSQL)', async (t) => {
  const dsn = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const root = new Client({ connectionString: dsn, connectionTimeoutMillis: 2000 });
  try { await root.connect(); } catch (err) { await root.end().catch(() => {}); return t.skip(`Local test database unavailable: ${err.code}`); }
  const name = `community_pins_test_${process.pid}`;
  let pool;
  let server;
  try {
    // The whole schema, copied from a template (tests/lib/schema-db.js).
    await require('./lib/schema-db').create(root, name);
    const url = new URL(dsn); url.pathname = `/${name}`;
    pool = new Pool({ connectionString: url.toString() });
    const addUser = async (username) => (await pool.query(
      "INSERT INTO users (username, password) VALUES ($1, 'unused') RETURNING id, username", [username])).rows[0];
    const alice = await addUser('alice');
    const bob = await addUser('bob');
    const carol = await addUser('carol');
    const addApp = async (slug, visibility = 'public') => (await pool.query(
      `INSERT INTO apps (slug, name, created_by, view_visibility, collab_visibility, icon_emoji)
       VALUES ($1, $1, $2, $3, $3, '🎲') RETURNING *`, [slug, bob.id, visibility])).rows[0];
    const apps = {};
    const pinsSix = ['p6', 'p7', 'p8', 'p9', 'p10', 'p11'];
    for (const slug of ['chess', 'gym', 'run', 'dice', 'fifth', 'stranger', ...pinsSix]) apps[slug] = await addApp(slug);
    apps.secret = await addApp('secret', 'private');
    for (const slug of ['chess', 'gym', 'run', 'dice', 'fifth', ...pinsSix]) await communities.join(pool, apps[slug], alice.id);
    for (const slug of ['chess', 'gym']) await communities.join(pool, apps[slug], carol.id);

    const web = express();
    web.use(express.json());
    web.use((req, res, next) => { req.user = { alice, bob, carol }[req.get('x-test-user')]; next(); });
    web.use(communityPinRoutes({}, { pool }));
    server = web.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const call = async (method, url, user = 'alice', body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method, headers: { 'x-test-user': user, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json() };
    };
    const slugs = (r) => r.body.pins.map((p) => p.slug);

    assert.equal((await call('GET', '/api/me/community-pins', '')).status, 401, 'signed out');
    assert.deepEqual(slugs(await call('GET', '/api/me/community-pins')), [], 'none to begin with');

    let r = await call('PUT', '/api/me/community-pins/chess');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.pins, [{ slug: 'chess', name: 'chess', iconUrl: null, iconEmoji: '🎲' }], 'the face the sidebar draws');
    assert.deepEqual(slugs(await call('PUT', '/api/me/community-pins/chess')), ['chess'], 'pinning again changes nothing');

    // Only a member's: one you cannot see is not found, one you are not in asks you to join.
    assert.equal((await call('PUT', '/api/me/community-pins/secret')).status, 404);
    r = await call('PUT', '/api/me/community-pins/stranger');
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'join_required');
    assert.deepEqual(r.body.app, { slug: 'stranger', name: 'stranger' });

    // Ten at most, in the order pinned.
    for (const slug of ['gym', 'run', 'dice', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10']) {
      assert.equal((await call('PUT', `/api/me/community-pins/${slug}`)).status, 200);
    }
    r = await call('PUT', '/api/me/community-pins/p11');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'pins_full');
    assert.deepEqual(slugs(await call('GET', '/api/me/community-pins')),
      ['chess', 'gym', 'run', 'dice', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10'], 'the ten stay in pin order');

    // Unpinning makes room; a new pin goes at the end.
    assert.deepEqual(slugs(await call('DELETE', '/api/me/community-pins/gym')),
      ['chess', 'run', 'dice', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10']);
    assert.deepEqual(slugs(await call('PUT', '/api/me/community-pins/p11')),
      ['chess', 'run', 'dice', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']);
    assert.deepEqual(slugs(await call('DELETE', '/api/me/community-pins/nothing-here')),
      ['chess', 'run', 'dice', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11'],
      'unpinning what is not pinned is no error');

    // Leaving a community takes its pin with it.
    assert.deepEqual(await communities.leave(pool, apps.run, alice.id), { ok: true });
    assert.deepEqual(slugs(await call('GET', '/api/me/community-pins')),
      ['chess', 'dice', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']);

    // Moving one up or down swaps it with its neighbour (#7544); the ends
    // and a pin that is not there change nothing; any other word is refused.
    const nine = ['chess', 'dice', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11'];
    r = await call('PATCH', '/api/me/community-pins/dice', 'alice', { direction: 'up' });
    assert.equal(r.status, 200);
    assert.deepEqual(slugs(r), ['dice', 'chess', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']);
    assert.deepEqual(slugs(await call('PATCH', '/api/me/community-pins/dice', 'alice', { direction: 'down' })), nine);
    assert.deepEqual(slugs(await call('PATCH', '/api/me/community-pins/chess', 'alice', { direction: 'up' })), nine, 'the first goes no higher');
    assert.deepEqual(slugs(await call('PATCH', '/api/me/community-pins/p11', 'alice', { direction: 'down' })), nine, 'the last no lower');
    assert.deepEqual(slugs(await call('PATCH', '/api/me/community-pins/gym', 'alice', { direction: 'up' })), nine, 'not pinned: nothing moves');
    r = await call('PATCH', '/api/me/community-pins/dice', 'alice', { direction: 'sideways' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'bad_direction');
    assert.equal((await call('PATCH', '/api/me/community-pins/dice', '', { direction: 'up' })).status, 401, 'signed out');
    // The order is written back whole, so a new pin still goes at the end.
    await call('PATCH', '/api/me/community-pins/p11', 'alice', { direction: 'up' });
    assert.deepEqual((await pool.query(
      'SELECT position FROM community_pins WHERE user_id = $1 ORDER BY position', [alice.id])).rows.map((x) => x.position),
    [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    await call('PATCH', '/api/me/community-pins/p11', 'alice', { direction: 'down' });
    // A pin the sidebar does not draw (a project blocked for oneself) is stepped over.
    await pool.query('INSERT INTO user_app_blocks (user_id, app_id) VALUES ($1, $2)', [alice.id, apps.dice.id]);
    assert.deepEqual(slugs(await call('PATCH', '/api/me/community-pins/fifth', 'alice', { direction: 'up' })),
      ['fifth', 'chess', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']);
    await pool.query('DELETE FROM user_app_blocks WHERE user_id = $1', [alice.id]);
    assert.deepEqual(slugs(await call('GET', '/api/me/community-pins')),
      ['fifth', 'dice', 'chess', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11'], 'the blocked one kept its place');
    await call('PATCH', '/api/me/community-pins/fifth', 'alice', { direction: 'down' });
    await call('PATCH', '/api/me/community-pins/fifth', 'alice', { direction: 'down' });
    assert.deepEqual(slugs(await call('GET', '/api/me/community-pins')),
      ['dice', 'chess', 'fifth', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']);

    // Each person's own: Bob sees none of Alice's.
    assert.deepEqual(slugs(await call('GET', '/api/me/community-pins', 'bob')), []);

    // A device's old pins, taken in once: the ones Carol may pin, in order,
    // the rest skipped without a refusal.
    r = await call('POST', '/api/me/community-pins/import', 'carol', { slugs: ['gym', 'stranger', 'secret', 'chess', 'gym', 'dice'] });
    assert.equal(r.status, 200);
    assert.deepEqual(slugs(r), ['gym', 'chess']);
    assert.deepEqual(slugs(await call('POST', '/api/me/community-pins/import', 'carol', { slugs: 'junk' })), ['gym', 'chess']);

    // The database holds the rule too: no pin without the membership.
    const stranger = (await pool.query('SELECT community_id FROM apps WHERE slug = $1', ['stranger'])).rows[0].community_id;
    await assert.rejects(pool.query(
      'INSERT INTO community_pins (community_id, user_id) VALUES ($1, $2)', [stranger, alice.id]),
    /foreign key/);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
    await root.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await root.end();
  }
});
