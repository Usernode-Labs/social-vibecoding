'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot"
// (10 Dec 2026, services/homeroom-bot-style.js). Pinned here, without a
// database:
//
//   1. Short answers are the default for everyone: a stored NULL (never
//      chose), an unknown value, a non-admin with a stored style and a failed
//      read all answer 'simple'; only a stored 'detailed' answers detailed.
//      Turning the switch off stores 'detailed' explicitly.
//   2. The DM's and the thread voice's prompts are unchanged by default, and
//      in 'simple' drop the rules that ask for long, laid-out answers and end
//      with the simple rules.
//   3. The switch: for everyone (no admin gate on the route), its words are
//      catalog entries, and it draws nothing before the server answers.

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

test('1. short answers are the default for everyone', async () => {
  assert.equal(style.normalize('simple'), 'simple');
  for (const v of [null, undefined, '', 'detailed', 'SIMPLE', 'wordy', 1]) assert.equal(style.normalize(v), 'detailed');

  assert.equal(style.storedStyle('detailed'), 'detailed');
  for (const v of [null, undefined, '', 'simple', 'wordy']) assert.equal(style.storedStyle(v), 'simple');

  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: true }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: false }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: null, is_admin: false }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: false }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: true }), 'detailed');
  assert.equal(style.styleOfRow(undefined), 'simple');

  const db = (rows) => ({ query: async () => ({ rows }) });
  assert.equal(await style.styleFor(db([{ bot_reply_style: null, is_admin: false }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple', is_admin: false }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed', is_admin: false }]), 7), 'detailed');
  assert.equal(await style.styleFor({ query: async () => { throw new Error('down'); } }, 7), 'simple');
  assert.equal(await style.styleFor(db([]), null), 'simple');
  assert.equal(await style.styleFor(null, 7), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'simple' }), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple' }]), 7, { replyStyle: 'detailed' }), 'detailed');

  assert.deepEqual(style.parseUpdate({ style: 'simple' }), { ok: true, value: { style: 'simple' } });
  assert.deepEqual(style.parseUpdate({ style: 'detailed' }), { ok: true, value: { style: 'detailed' } });
  assert.equal(style.parseUpdate({ style: 'loud' }).ok, false);
  assert.equal(style.parseUpdate(null).ok, false);

  const calls = [];
  const recording = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ bot_reply_style: params[1] }] };
    },
  };
  const saved = await style.saveSettings(recording, 9, { style: 'detailed' });
  assert.deepEqual(saved, { style: 'detailed' });
  assert.equal(calls[0].params[1], 'detailed', 'turning it off stores detailed explicitly');
  const savedSimple = await style.saveSettings(recording, 9, { style: 'simple' });
  assert.deepEqual(savedSimple, { style: 'simple' });
  assert.equal(calls[1].params[1], 'simple');
});

test('2a. the DM prompt: unchanged by default, short and plain in simple', () => {
  const base = { username: 'ana', today: new Date('2026-12-10T00:00:00Z') };
  const detailed = mayor.systemPrompt(base);
  assert.equal(mayor.systemPrompt({ ...base, style: 'detailed' }), detailed);
  assert.ok(detailed.includes(LONG_RULE));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));

  const simple = mayor.systemPrompt({ ...base, style: 'simple' });
  assert.ok(!simple.includes(LONG_RULE));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.indexOf(SIMPLE_HEAD) < simple.indexOf('PLATFORM RULES'), 'the simple rules come before the platform rules');
  assert.ok(simple.includes('One short sentence that answers, then one short sentence with the next step'));
  assert.ok(simple.includes('the next reply is short again'));
  assert.ok(!simple.includes('At most three short sentences'));
  assert.ok(!style.simpleLines().join('\n').includes('\u2014'), 'no em dash in the simple rules');
});

test('2b. the thread voice prompt: unchanged by default, short and plain in simple', () => {
  const args = { app: { slug: 'x', name: 'X' }, place: { type: 'issue', ref: 1 }, tools: voice.toolsFor({ type: 'issue', ref: 1 }, {}), today: new Date('2026-12-10T00:00:00Z') };
  const detailed = voice.systemPrompt(args);
  assert.equal(voice.systemPrompt({ ...args, style: 'detailed' }), detailed);
  assert.ok(detailed.includes('Keep a reply under 100 words'));
  assert.ok(detailed.includes(HTML_RULE));

  const simple = voice.systemPrompt({ ...args, style: 'simple' });
  assert.ok(!simple.includes('Keep a reply under 100 words'));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes('Never start with "Homeroom bot"'), 'the rule that rode on the length line stays');
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.includes('The person you are answering asked for short, simple answers'));
  assert.ok(!/\n\n\n/.test(simple), 'no stray blank lines');
});

test('3. the switch is for everyone, on the account, and drawn from the catalog', () => {
  const routes = read('src/routes/auth.js');
  const getStart = routes.indexOf("router.get('/api/me/bot-style'");
  const postStart = routes.indexOf("router.post('/api/me/bot-style'");
  const get = routes.slice(getStart, postStart);
  const post = routes.slice(postStart, postStart + 600);
  assert.ok(getStart > 0 && postStart > getStart);
  assert.match(get.slice(0, 400), /if \(!req\.user\) return res\.status\(401\)/);
  assert.ok(!get.includes('isAdmin'), 'GET has no admin gate');
  assert.match(post.slice(0, 400), /sameOriginBrowserOnly/);
  assert.match(post.slice(0, 400), /if \(!req\.user\) return res\.status\(401\)/);
  assert.ok(!post.includes('isAdmin'), 'POST has no admin gate');

  for (const id of ['label', 'simple', 'detailed', 'account', 'saveFailed']) {
    assert.ok(catalog(`settings:experimental.botStyle.${id}`), `catalog has experimental.botStyle.${id}`);
  }
  const settingsCatalog = JSON.parse(read('frontend/locales/en/settings.json'));
  assert.equal(settingsCatalog['experimental.botStyle.adminsOnly'], undefined, 'admins-only note is gone');
  assert.equal(catalog('settings:experimental.botStyle.label'), 'Short, simple answers from Homeroom bot');
  assert.match(catalog('settings:experimental.botStyle.simple'), /one short line/);
  assert.equal(catalog('settings:experimental.botStyle.account'), 'It follows your account on every device.');

  const controlSource = read('frontend/src/features/settings/bot-style-control.tsx');
  assert.ok(controlSource.includes('settings:experimental.botStyle.account'));
  assert.ok(!controlSource.includes('settings:experimental.botStyle.adminsOnly'));

  const html = renderComponent('frontend/src/features/settings/bot-style-control.tsx', 'BotStyleControl');
  assert.equal(html, '', 'nothing before the server says who this is');
  assert.ok(read('frontend/src/features/settings/sections/experimental.tsx').includes('<BotStyleControl />'));

  const migration = read('src/db/migrations/homeroom-bot-reply-style.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS bot_reply_style/);
});
