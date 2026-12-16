'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot"
// (10 Dec 2026, services/homeroom-bot-style.js). Pinned here, without a
// database:
//
//   1. 'simple' is the default: NULL, unknown values, missing rows, bad ids
//      and failed reads are all short answers; only 'detailed' is longer.
//      Any account's stored style is honoured, admin or not, and turning the
//      switch off stores 'detailed' explicitly.
//   2. The DM's and the thread voice's prompts are simple by default, and in
//      'simple' drop the rules that ask for long, laid-out answers and end
//      with the simple rules. Explicit 'detailed' keeps today's rules.
//   3. The switch is open to every signed-in account, its words are catalog
//      entries, and it draws nothing before the server answers.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const style = require('../src/services/homeroom-bot-style');
const mayor = require('../src/services/homeroom-bot-mayor');
const voice = require('../src/services/homeroom-bot-voice');
const { message: catalog } = require('./lib/platform-i18n');
const { renderComponent } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const LONG_RULE = 'take the room it needs';
const HTML_RULE = 'also goes in the reply tool\'s html field';
const SIMPLE_HEAD = 'HOW YOU WRITE TO THIS PERSON';

test('1. simple is the default and any account chooses detailed or simple', async () => {
  assert.equal(style.normalize('detailed'), 'detailed');
  for (const v of ['simple', null, undefined, '', 'DETAILED', 'wordy', 1]) assert.equal(style.normalize(v), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: false }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: false }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: true }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: null, is_admin: true }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'wordy', is_admin: true }), 'simple');
  assert.equal(style.styleOfRow(undefined), 'simple');

  const db = (rows) => ({ query: async () => ({ rows }) });
  assert.equal(await style.styleFor(db([{ bot_reply_style: null }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed' }]), 7), 'detailed');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple', is_admin: false }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed', is_admin: false }]), 7), 'detailed');
  assert.equal(await style.styleFor(db([]), 7), 'simple');
  assert.equal(await style.styleFor({ query: async () => { throw new Error('down'); } }, 7), 'simple');
  assert.equal(await style.styleFor(db([]), null), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'detailed' }), 'detailed');
  assert.equal(await style.styleFor(null, 7, { replyStyle: null }), 'simple');

  assert.deepEqual(await style.readSettings(db([{ bot_reply_style: null }]), 7), { style: 'simple' });
  assert.deepEqual(await style.readSettings(db([{ bot_reply_style: 'detailed' }]), 7), { style: 'detailed' });
  assert.equal(await style.readSettings(db([]), 7), null);

  const writes = [];
  const writeDb = { query: async (_sql, params) => { writes.push(params); return { rows: [{ bot_reply_style: params[1] }] }; } };
  assert.deepEqual(await style.saveSettings(writeDb, 7, { style: 'detailed' }), { style: 'detailed' });
  assert.deepEqual(writes[0], [7, 'detailed']);
  assert.deepEqual(await style.saveSettings(writeDb, 7, { style: 'simple' }), { style: 'simple' });
  assert.deepEqual(writes[1], [7, 'simple']);

  assert.deepEqual(style.parseUpdate({ style: 'simple' }), { ok: true, value: { style: 'simple' } });
  assert.deepEqual(style.parseUpdate({ style: 'detailed' }), { ok: true, value: { style: 'detailed' } });
  assert.equal(style.parseUpdate({ style: 'loud' }).ok, false);
  assert.equal(style.parseUpdate(null).ok, false);
});

test('2a. the DM prompt: short by default, longer only when detailed is chosen', () => {
  const base = { username: 'ana', today: new Date('2026-12-10T00:00:00Z') };
  const detailed = mayor.systemPrompt({ ...base, style: 'detailed' });
  assert.ok(detailed.includes(LONG_RULE));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));

  for (const args of [base, { ...base, style: null }, { ...base, style: 'simple' }]) {
    const simple = mayor.systemPrompt(args);
    assert.ok(!simple.includes(LONG_RULE));
    assert.ok(!simple.includes(HTML_RULE));
    assert.ok(simple.includes(SIMPLE_HEAD));
    assert.ok(simple.indexOf(SIMPLE_HEAD) < simple.indexOf('PLATFORM RULES'), 'the simple rules come before the platform rules');
    assert.ok(simple.includes('One short sentence that answers, then one short sentence with the next step'));
    assert.ok(simple.includes('the next reply is short again'));
    assert.ok(!simple.includes('At most three short sentences'));
  }
  assert.ok(!style.simpleLines().join('\n').includes('\u2014'), 'no em dash in the simple rules');
});

test('2b. the thread voice prompt: short by default, longer only when detailed is chosen', () => {
  const args = { app: { slug: 'x', name: 'X' }, place: { type: 'issue', ref: 1 }, tools: voice.toolsFor({ type: 'issue', ref: 1 }, {}), today: new Date('2026-12-10T00:00:00Z') };
  const detailed = voice.systemPrompt({ ...args, style: 'detailed' });
  assert.ok(detailed.includes('Keep a reply under 100 words'));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));

  for (const input of [args, { ...args, style: null }, { ...args, style: 'simple' }]) {
    const simple = voice.systemPrompt(input);
    assert.ok(!simple.includes('Keep a reply under 100 words'));
    assert.ok(!simple.includes(HTML_RULE));
    assert.ok(simple.includes('Never start with "Homeroom bot"'), 'the rule that rode on the length line stays');
    assert.ok(simple.includes(SIMPLE_HEAD));
    assert.ok(simple.includes('The person you are answering asked for short, simple answers'));
    assert.ok(!/\n\n\n/.test(simple), 'no stray blank lines');
  }
});

test('3. the switch is open to everyone, on the account, and drawn from the catalog', () => {
  const routes = read('src/routes/auth.js');
  const get = routes.slice(routes.indexOf("router.get('/api/me/bot-style'"));
  const post = routes.slice(routes.indexOf("router.post('/api/me/bot-style'"));
  assert.ok(routes.includes("router.get('/api/me/bot-style'"));
  assert.doesNotMatch(get.slice(0, 400), /isAdmin/);
  assert.doesNotMatch(get.slice(0, 400), /status\(403\)/);
  assert.match(post.slice(0, 400), /sameOriginBrowserOnly/);
  assert.doesNotMatch(post.slice(0, 400), /isAdmin/);
  assert.doesNotMatch(post.slice(0, 400), /status\(403\)/);

  for (const id of ['label', 'simple', 'detailed', 'onAccount', 'saveFailed']) {
    assert.ok(catalog(`settings:experimental.botStyle.${id}`), `catalog has experimental.botStyle.${id}`);
  }
  assert.equal(catalog('settings:experimental.botStyle.label'), 'Short, simple answers from Homeroom bot');
  assert.match(catalog('settings:experimental.botStyle.simple'), /one short line/);
  assert.equal(catalog('settings:experimental.botStyle.onAccount'), 'This follows your account on every device.');
  assert.throws(() => catalog('settings:experimental.botStyle.adminsOnly'), 'adminsOnly is retired');

  const control = read('frontend/src/features/settings/bot-style-control.tsx');
  assert.ok(control.includes("experimental.botStyle.onAccount"));
  assert.ok(!control.includes('adminsOnly'));
  const html = renderComponent('frontend/src/features/settings/bot-style-control.tsx', 'BotStyleControl');
  assert.equal(html, '', 'nothing before the server answers');
  assert.ok(read('frontend/src/features/settings/sections/experimental.tsx').includes('<BotStyleControl />'));

  const migration = read('src/db/migrations/homeroom-bot-reply-style.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS bot_reply_style/);
});
