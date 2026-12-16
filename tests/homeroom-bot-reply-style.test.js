'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot"
// (10 Dec 2026, services/homeroom-bot-style.js). Pinned here, without a
// database:
//
//   1. Short answers are the default: only 'detailed' is detailed, and a
//      stored NULL, an account that is not an admin, and a failed read all
//      resolve to 'simple'. Saving writes 'detailed' or 'simple' explicitly.
//   2. The DM's and the thread voice's prompts default to the short rules,
//      and 'detailed' keeps the long, laid-out rules.
//   3. The switch is open to every signed-in account (no admin refusal), its
//      words are catalog entries, and it draws nothing before the server
//      answers.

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

test('1. short answers are the default and detailed is opt-in', async () => {
  assert.equal(style.normalize('detailed'), 'detailed');
  assert.equal(style.normalize('simple'), 'simple');
  for (const v of [null, undefined, '', 'SIMPLE', 'DETAILED', 'wordy', 1]) assert.equal(style.normalize(v), 'simple');

  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: true }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: false }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: null, is_admin: false }), 'simple');
  assert.equal(style.styleOfRow(undefined), 'simple');

  const db = (rows) => ({ query: async () => ({ rows }) });
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed' }]), 7), 'detailed');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple', is_admin: false }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: null, is_admin: true }]), 7), 'simple');
  assert.equal(await style.styleFor(db([]), 7), 'simple');
  assert.equal(await style.styleFor({ query: async () => { throw new Error('down'); } }, 7), 'simple');
  assert.equal(await style.styleFor(db([]), null), 'simple');
  assert.equal(await style.styleFor(db([]), 'not-a-number'), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'detailed' }), 'detailed');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'simple' }), 'simple');

  assert.deepEqual(style.parseUpdate({ style: 'simple' }), { ok: true, value: { style: 'simple' } });
  assert.deepEqual(style.parseUpdate({ style: 'detailed' }), { ok: true, value: { style: 'detailed' } });
  assert.equal(style.parseUpdate({ style: 'loud' }).ok, false);
  assert.equal(style.parseUpdate(null).ok, false);

  const saved = [];
  const recorder = { query: async (_sql, params) => { saved.push(params); return { rows: [{ bot_reply_style: params[1] }] }; } };
  assert.deepEqual(await style.saveSettings(recorder, 7, { style: 'detailed' }), { style: 'detailed' });
  assert.deepEqual(await style.saveSettings(recorder, 7, { style: 'simple' }), { style: 'simple' });
  assert.deepEqual(saved, [[7, 'detailed'], [7, 'simple']]);
});

test('2a. the DM prompt: short by default, detailed keeps the longer rules', () => {
  const base = { username: 'ana', today: new Date('2026-12-10T00:00:00Z') };
  const short = mayor.systemPrompt(base);
  assert.equal(mayor.systemPrompt({ ...base, style: 'simple' }), short);
  assert.equal(mayor.systemPrompt({ ...base, style: null }), short);
  assert.ok(!short.includes(LONG_RULE));
  assert.ok(!short.includes(HTML_RULE));
  assert.ok(short.includes(SIMPLE_HEAD));
  assert.ok(short.indexOf(SIMPLE_HEAD) < short.indexOf('PLATFORM RULES'), 'the simple rules come before the platform rules');
  assert.ok(short.includes('One short sentence that answers, then one short sentence with the next step'));
  assert.ok(short.includes('the next reply is short again'));
  assert.ok(!short.includes('At most three short sentences'));
  assert.ok(!style.simpleLines().join('\n').includes('\u2014'), 'no em dash in the simple rules');

  const detailed = mayor.systemPrompt({ ...base, style: 'detailed' });
  assert.ok(detailed.includes(LONG_RULE));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));
});

test('2b. the thread voice prompt: short by default, detailed keeps the longer rules', () => {
  const args = { app: { slug: 'x', name: 'X' }, place: { type: 'issue', ref: 1 }, tools: voice.toolsFor({ type: 'issue', ref: 1 }, {}), today: new Date('2026-12-10T00:00:00Z') };
  const short = voice.systemPrompt(args);
  assert.equal(voice.systemPrompt({ ...args, style: 'simple' }), short);
  assert.equal(voice.systemPrompt({ ...args, style: null }), short);
  assert.ok(!short.includes('Keep a reply under 100 words'));
  assert.ok(!short.includes(HTML_RULE));
  assert.ok(short.includes('Never start with "Homeroom bot"'), 'the rule that rode on the length line stays');
  assert.ok(short.includes(SIMPLE_HEAD));
  assert.ok(short.includes('The person you are answering asked for short, simple answers'));
  assert.ok(!/\n\n\n/.test(short), 'no stray blank lines');

  const detailed = voice.systemPrompt({ ...args, style: 'detailed' });
  assert.ok(detailed.includes('Keep a reply under 100 words'));
  assert.ok(detailed.includes(HTML_RULE));
});

test('3. the switch is open to everyone, on the account, and drawn from the catalog', () => {
  const routes = read('src/routes/auth.js');
  const get = routes.slice(routes.indexOf("router.get('/api/me/bot-style'"));
  const post = routes.slice(routes.indexOf("router.post('/api/me/bot-style'"));
  assert.ok(routes.includes("router.get('/api/me/bot-style'"));
  assert.match(get.slice(0, 400), /res\.status\(401\)/);
  assert.doesNotMatch(get.slice(0, 400), /isAdmin/);
  assert.match(post.slice(0, 400), /sameOriginBrowserOnly/);
  assert.match(post.slice(0, 400), /res\.status\(401\)/);
  assert.doesNotMatch(post.slice(0, 400), /isAdmin/);

  for (const id of ['label', 'simple', 'detailed', 'account', 'saveFailed']) {
    assert.ok(catalog(`settings:experimental.botStyle.${id}`), `catalog has experimental.botStyle.${id}`);
  }
  assert.equal(catalog('settings:experimental.botStyle.label'), 'Short, simple answers from Homeroom bot');
  assert.match(catalog('settings:experimental.botStyle.simple'), /one short line/);
  assert.equal(catalog('settings:experimental.botStyle.detailed'), 'Homeroom bot gives longer answers, with more explanation when a question needs it.');
  assert.equal(catalog('settings:experimental.botStyle.account'), 'Your choice is saved on your account, on every device.');
  const catalogRaw = JSON.parse(read('frontend/locales/en/settings.json'));
  assert.equal(catalogRaw['experimental.botStyle.adminsOnly'], undefined);

  const html = renderComponent('frontend/src/features/settings/bot-style-control.tsx', 'BotStyleControl');
  assert.equal(html, '', 'nothing before the server answers');
  assert.ok(read('frontend/src/features/settings/sections/experimental.tsx').includes('<BotStyleControl />'));

  const migration = read('src/db/migrations/homeroom-bot-reply-style.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS bot_reply_style/);
});
