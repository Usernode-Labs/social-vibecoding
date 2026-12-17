'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot"
// (10 Dec 2026, services/homeroom-bot-style.js). Pinned here:
//
//   1. Only 'detailed' is detailed; a stored NULL, an unknown value, a
//      missing row, an invalid id and a failed read are all 'simple'. Saving
//      stores 'simple' or 'detailed' explicitly.
//   2. The DM's and the thread voice's prompts answer short by default, and
//      in 'detailed' keep the long, laid-out rules and drop the simple ones.
//   3. The switch is open to every signed-in account, its words are catalog
//      entries, and it draws nothing before the server answers.
//
// The service queries are also run against the real PostgreSQL schema.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const style = require('../src/services/homeroom-bot-style');
const mayor = require('../src/services/homeroom-bot-mayor');
const voice = require('../src/services/homeroom-bot-voice');
const { englishPlatformI18n, message: catalog } = require('./lib/platform-i18n');
const { createElement, loadTsx, renderComponent, renderToHtml } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const LONG_RULE = 'take the room it needs';
const HTML_RULE = 'also goes in the reply tool\'s html field';
const SIMPLE_HEAD = 'HOW YOU WRITE TO THIS PERSON';

test('1. short answers are the default, and only detailed is detailed', async () => {
  assert.equal(style.normalize('simple'), 'simple');
  assert.equal(style.normalize('detailed'), 'detailed');
  for (const v of [null, undefined, '', 'SIMPLE', 'DETAILED', 'wordy', 1]) assert.equal(style.normalize(v), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: true }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: false }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: false }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: true }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: null, is_admin: true }), 'simple');
  assert.equal(style.styleOfRow(undefined), 'simple');

  const queries = [];
  const db = (rows) => ({ query: async (sql, params) => { queries.push({ sql, params }); return { rows }; } });
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple', is_admin: true }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple', is_admin: false }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed', is_admin: false }]), 7), 'detailed');
  assert.equal(await style.styleFor(db([{ bot_reply_style: null }]), 7), 'simple');
  assert.ok(!queries.some((q) => /is_admin/.test(q.sql)), 'the style read does not depend on is_admin');
  assert.equal(await style.styleFor({ query: async () => { throw new Error('down'); } }, 7), 'simple');
  assert.equal(await style.styleFor(db([]), null), 'simple');
  assert.equal(await style.styleFor(db([]), 0), 'simple');
  assert.equal(await style.styleFor(db([]), 'not-an-id'), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'simple' }), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'detailed' }), 'detailed');
  assert.equal(await style.styleFor(null, 7, { replyStyle: null }), 'simple');

  const readQueries = [];
  const readDb = { query: async (sql, params) => { readQueries.push({ sql, params }); return { rows: [{ bot_reply_style: null }] }; } };
  assert.deepEqual(await style.readSettings(readDb, 7), { style: 'simple' });
  assert.ok(!readQueries[0].sql.includes('is_admin'), 'readSettings does not select is_admin');
  const detailedDb = { query: async () => ({ rows: [{ bot_reply_style: 'detailed' }] }) };
  assert.deepEqual(await style.readSettings(detailedDb, 7), { style: 'detailed' });
  const missingDb = { query: async () => ({ rows: [] }) };
  assert.equal(await style.readSettings(missingDb, 7), null);

  const updates = [];
  const saveDb = { query: async (sql, params) => { updates.push({ sql, params }); return { rows: [{ bot_reply_style: params[1] }] }; } };
  assert.deepEqual(await style.saveSettings(saveDb, 7, { style: 'detailed' }), { style: 'detailed' });
  assert.equal(updates[0].params[1], 'detailed', 'turning it off stores detailed explicitly');
  assert.deepEqual(await style.saveSettings(saveDb, 7, { style: 'simple' }), { style: 'simple' });
  assert.equal(updates[1].params[1], 'simple', 'turning it on stores simple explicitly');
  const noRowDb = { query: async () => ({ rows: [] }) };
  assert.equal(await style.saveSettings(noRowDb, 999, { style: 'simple' }), null);

  assert.deepEqual(style.parseUpdate({ style: 'simple' }), { ok: true, value: { style: 'simple' } });
  assert.deepEqual(style.parseUpdate({ style: 'detailed' }), { ok: true, value: { style: 'detailed' } });
  assert.equal(style.parseUpdate({ style: 'loud' }).ok, false);
  assert.equal(style.parseUpdate(null).ok, false);
});

test('1b. the style queries against the real schema', { timeout: 120000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const DSN = process.env.TEST_DATABASE_URL
    || process.env.DATABASE_URL
    || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000, max: 1 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end().catch(() => {});
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `bot_reply_style_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await admin.end().catch(() => {});
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

  const inserted = await pool.query(
    "INSERT INTO users (username, password) VALUES ($1, 'x') RETURNING id",
    [`bot_style_${crypto.randomBytes(4).toString('hex')}`]
  );
  const id = inserted.rows[0].id;
  const stored = async () => (await pool.query(
    'SELECT bot_reply_style, is_admin FROM users WHERE id = $1', [id]
  )).rows[0];

  assert.equal(await style.styleFor(pool, id), 'simple', 'a stored NULL answers simple');
  assert.deepEqual(await style.readSettings(pool, id), { style: 'simple' });

  assert.deepEqual(await style.saveSettings(pool, id, { style: 'detailed' }), { style: 'detailed' });
  assert.equal((await stored()).bot_reply_style, 'detailed', 'turning it off stores detailed explicitly');
  assert.equal(await style.styleFor(pool, id), 'detailed');
  assert.deepEqual(await style.readSettings(pool, id), { style: 'detailed' });

  assert.deepEqual(await style.saveSettings(pool, id, { style: 'simple' }), { style: 'simple' });
  assert.equal((await stored()).bot_reply_style, 'simple', 'turning it on stores simple explicitly');
  assert.equal(await style.styleFor(pool, id), 'simple');

  await pool.query("UPDATE users SET bot_reply_style = 'unknown' WHERE id = $1", [id]);
  assert.equal(await style.styleFor(pool, id), 'simple', 'an unknown stored value answers simple');
  await pool.query("UPDATE users SET is_admin = TRUE WHERE id = $1", [id]);
  assert.equal(await style.styleFor(pool, id), 'simple', 'is_admin does not change the style');

  assert.equal(await style.styleFor(pool, id + 999999), 'simple', 'a missing row answers simple');
  assert.equal(await style.readSettings(pool, id + 999999), null);
  assert.equal(await style.saveSettings(pool, id + 999999, { style: 'detailed' }), null);
});

test('2a. the DM prompt: short by default, long rules only in detailed', () => {
  const base = { username: 'ana', today: new Date('2026-12-10T00:00:00Z') };
  const simple = mayor.systemPrompt(base);
  assert.equal(mayor.systemPrompt({ ...base, style: 'simple' }), simple);
  assert.ok(!simple.includes(LONG_RULE));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.indexOf(SIMPLE_HEAD) < simple.indexOf('PLATFORM RULES'), 'the simple rules come before the platform rules');
  assert.ok(simple.includes('One short sentence that answers, then one short sentence with the next step'));
  assert.ok(simple.includes('the next reply is short again'));
  assert.ok(!simple.includes('At most three short sentences'));
  assert.ok(!style.simpleLines().join('\n').includes('\u2014'), 'no em dash in the simple rules');

  const detailed = mayor.systemPrompt({ ...base, style: 'detailed' });
  assert.ok(detailed.includes(LONG_RULE));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));
});

test('2b. the thread voice prompt: short by default, long rules only in detailed', () => {
  const args = { app: { slug: 'x', name: 'X' }, place: { type: 'issue', ref: 1 }, tools: voice.toolsFor({ type: 'issue', ref: 1 }, {}), today: new Date('2026-12-10T00:00:00Z') };
  const simple = voice.systemPrompt(args);
  assert.equal(voice.systemPrompt({ ...args, style: 'simple' }), simple);
  assert.ok(!simple.includes('Keep a reply under 100 words'));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes('Never start with "Homeroom bot"'), 'the rule that rode on the length line stays');
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.includes('The person you are answering asked for short, simple answers'));
  assert.ok(!/\n\n\n/.test(simple), 'no stray blank lines');

  const detailed = voice.systemPrompt({ ...args, style: 'detailed' });
  assert.ok(detailed.includes('Keep a reply under 100 words'));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));
});

test('3. the switch is open to everybody, on the account, and drawn from the catalog', () => {
  const routes = read('src/routes/auth.js');
  const getStart = routes.indexOf("router.get('/api/me/bot-style'");
  const postStart = routes.indexOf("router.post('/api/me/bot-style'");
  assert.ok(getStart >= 0 && postStart > getStart, 'both bot-style routes exist');
  const afterPost = routes.indexOf('\n  router.', postStart + 10);
  const get = routes.slice(getStart, postStart);
  const post = routes.slice(postStart, afterPost > postStart ? afterPost : postStart + 900);
  for (const part of [get, post]) {
    assert.doesNotMatch(part, /isAdmin/, 'no admin-only check');
    assert.doesNotMatch(part, /status\(403\)/, 'no admin-only refusal');
  }
  assert.match(get, /if \(!req\.user\) return res\.status\(401\)/);
  assert.match(get, /no-store/);
  assert.match(post, /sameOriginBrowserOnly/);
  assert.match(post, /if \(!req\.user\) return res\.status\(401\)/);

  for (const id of ['label', 'simple', 'detailed', 'account', 'saveFailed']) {
    assert.ok(catalog(`settings:experimental.botStyle.${id}`), `catalog has experimental.botStyle.${id}`);
  }
  assert.equal(catalog('settings:experimental.botStyle.label'), 'Short, simple answers from Homeroom bot');
  assert.match(catalog('settings:experimental.botStyle.simple'), /one short line/);
  assert.equal(catalog('settings:experimental.botStyle.account'), 'Your choice is saved on your account, so it follows you on every device.');
  const catalogJson = JSON.parse(read('frontend/locales/en/settings.json'));
  assert.equal(Object.hasOwn(catalogJson, 'experimental.botStyle.adminsOnly'), false, 'adminsOnly is retired');

  const controlPath = 'frontend/src/features/settings/bot-style-control.tsx';
  const html = renderComponent(controlPath, 'BotStyleControl');
  assert.equal(html, '', 'nothing before the server answers');
  const controlSource = read(controlPath);
  assert.ok(!controlSource.includes('adminsOnly'), 'the component no longer names adminsOnly');

  const real = require(require.resolve('react', { paths: [path.join(ROOT, 'frontend')] }));
  let stateCalls = 0;
  const states = [['simple', () => {}], [false, () => {}], [false, () => {}]];
  const React = {
    ...real,
    useState: () => states[stateCalls++] || [null, () => {}],
    useEffect() {},
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
  };
  const { BotStyleControl } = loadTsx(controlPath, {
    stubs: {
      react: React,
      '../../lib/i18n/react': { useMessages: () => englishPlatformI18n().t },
      '../../lib/legacy-dom': { useWindowEvent() {} },
    },
  });
  const drawn = renderToHtml(createElement(BotStyleControl));
  assert.match(drawn, /Short, simple answers from Homeroom bot/);
  assert.match(drawn, /Your choice is saved on your account, so it follows you on every device\./);
  assert.match(drawn, /aria-live="polite"/);
  assert.ok(drawn.includes('data-bot-style="simple"'));
  assert.ok(drawn.includes('checked=""'));

  assert.ok(read('frontend/src/features/settings/sections/experimental.tsx').includes('<BotStyleControl />'));

  const migration = read('src/db/migrations/homeroom-bot-reply-style.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS bot_reply_style/);
});
