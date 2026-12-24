'use strict';

// What a template goes well with (src/services/suggested-apps.js,
// docs/plans/community-apps.md "Suggested apps"), against the full PostgreSQL
// schema: which of them a person is offered, what picking some does when the
// community is made, and that the rest are offered there until it has them.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const schemaDb = require('./lib/schema-db');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a template names up to four others, and nothing odd', () => {
  const { clean } = require('../src/services/suggested-apps');
  assert.deepEqual(clean([{ slug: 'site-1', why: '  A front\n page ' }, 'news-1', { slug: 'site-1' }, { slug: 'Bad Slug' }, null, 7]),
    [{ slug: 'site-1', why: 'A front page' }, { slug: 'news-1', why: null }]);
  assert.equal(clean(['a1', 'a2', 'a3', 'a4', 'a5']).length, 4);
  assert.deepEqual(clean('site-1'), []);
});

test('suggested apps', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = `ut_suggested_${crypto.randomBytes(6).toString('hex')}`;
  await schemaDb.create(admin, dbName);
  const url = new URL(DSN); url.pathname = `/${dbName}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  const suggested = require('../src/services/suggested-apps');
  const communityApps = require('../src/services/community-apps');
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const maker = await one("INSERT INTO users (username, password) VALUES ('sug_maker', 'x') RETURNING id, username");
  const maya = await one("INSERT INTO users (username, password) VALUES ('sug_maya', 'x') RETURNING id, username");
  const makeApp = (row) => {
    const all = { created_by: maker.id, status: 'running', collab_visibility: 'public', view_visibility: 'public',
      repo_url: `https://github.com/example/${row.slug}`, ...row };
    const keys = Object.keys(all);
    return one(`INSERT INTO apps (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, Object.values(all));
  };
  const BLOCK = JSON.stringify({ enabled: true, options: [], asks: { getIn: true, approval: true } });
  await makeApp({ slug: 'sug-site', name: 'Website', template_block: BLOCK });
  await makeApp({ slug: 'sug-news', name: 'Newsletter', template_block: BLOCK, manifest_snapshot: JSON.stringify({ description: 'A letter each month' }) });
  await makeApp({ slug: 'sug-plain', name: 'Not a template' });
  await makeApp({ slug: 'sug-private', name: 'Hidden', template_block: BLOCK, collab_visibility: 'private', view_visibility: 'private' });
  const template = await makeApp({ slug: 'sug-club', name: 'Club', template_block: BLOCK, manifest_snapshot: JSON.stringify({
    suggests: [{ slug: 'sug-site', why: 'A front page' }, 'sug-plain', 'sug-news', 'sug-club'] }) });
  const names = (list) => list.map((s) => s.slug);

  await t.test('offered: templates this person may see, each with its reason', async () => {
    assert.deepEqual(await suggested.forTemplate(pool, template, null), [
      { slug: 'sug-site', name: 'Website', why: 'A front page', icon_url: null, icon_emoji: null, icon_color: null },
      { slug: 'sug-news', name: 'Newsletter', why: 'A letter each month', icon_url: null, icon_emoji: null, icon_color: null },
    ]);
    const hidden = { ...template, manifest_snapshot: { suggests: ['sug-private'] } };
    assert.deepEqual(await suggested.forTemplate(pool, hidden, maya), []);
    assert.deepEqual(await suggested.forTemplate(pool, { slug: 'x', manifest_snapshot: null }, maya), []);
  });

  const club = await makeApp({ slug: 'sug-ours', name: 'Riverside', created_by: maya.id, collab_visibility: 'private', view_visibility: 'private',
    status: 'creating', repo_url: null, forked_from: JSON.stringify({ appId: template.id, slug: template.slug }) });
  await pool.query("INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING", [club.id, maya.id]);

  await t.test('what was picked is asked for as the community is made, and only that', async () => {
    const carried = await suggested.carry(pool, {}, { app: club, source: template, user: maya, picked: ['sug-news', 'sug-plain', 'not-suggested', 9] });
    assert.deepEqual(names(carried), ['sug-news'], 'one the template does not suggest is dropped');
    assert.equal(carried[0].ok, true, JSON.stringify(carried));
    const issue = await one("SELECT id, title, payload FROM issues WHERE app_id = $1 AND kind = 'community_app'", [club.id]);
    assert.equal(issue.payload.template.slug, 'sug-news');
    assert.deepEqual(await suggested.carry(pool, {}, { app: club, source: template, user: maya, picked: undefined }), []);
    assert.deepEqual(names(await suggested.forCommunity(pool, { home: club, user: maya })), ['sug-site'], 'one up for a vote is not offered again');
    const added = await communityApps.make(pool, {}, issue.id);
    assert.equal(added.forked_from.slug, 'sug-news');
    await pool.query("UPDATE issues SET status = 'closed' WHERE id = $1", [issue.id]);
    assert.deepEqual(names(await suggested.forCommunity(pool, { home: club, user: maya })), ['sug-site'], 'nor one it has');
  });

  await t.test('a community made from nothing is offered nothing', async () => {
    const plain = await makeApp({ slug: 'sug-own', name: 'Own', created_by: maya.id });
    assert.deepEqual(await suggested.forCommunity(pool, { home: plain, user: maya }), []);
  });
});
