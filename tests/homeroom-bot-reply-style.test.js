'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot"
// (10 Dec 2026, services/homeroom-bot-style.js). Pinned here, without a
// database:
//
//   1. Only 'detailed' is detailed. NULL, missing, unknown and failed reads
//      are simple. Any account's stored style is honoured, admin or not.
//   2. The DM's and the thread voice's prompts are unchanged by default, and
//      in 'simple' drop the rules that ask for long, laid-out answers and end
//      with the simple rules.
//   3. The switch: every signed-in account (the route refuses nobody but the
//      signed-out), its words are catalog entries, and it draws nothing
//      before the server answers.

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

test('1. the default is simple for everyone; only explicit detailed is detailed', async () => {
  assert.equal(style.normalize('detailed'), 'detailed');
  for (const v of ['simple', null, undefined, '', 'SIMPLE', 'wordy', 1]) assert.equal(style.normalize(v), 'simple');

  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: true }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: false }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: false }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: true }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: null, is_admin: true }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: null }), 'simple');
  assert.equal(style.styleOfRow(undefined), 'simple');

  const db = (rows) => ({ query: async () => ({ rows }) });
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple', is_admin: false }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed', is_admin: false }]), 7), 'detailed');
  assert.equal(await style.styleFor(db([{ bot_reply_style: null }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed' }]), 7), 'detailed');
  assert.equal(await style.styleFor({ query: async () => { throw new Error('down'); } }, 7), 'simple');
  assert.equal(await style.styleFor(db([]), 7), 'simple');
  for (const id of [null, undefined, '', 0, -1, 'x', 1.5]) {
    assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed' }]), id), 'simple');
  }
  assert.equal(await style.styleFor(null, 7), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'detailed' }), 'detailed');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'simple' }), 'simple');

  assert.deepEqual(style.parseUpdate({ style: 'simple' }), { ok: true, value: { style: 'simple' } });
  assert.deepEqual(style.parseUpdate({ style: 'detailed' }), { ok: true, value: { style: 'detailed' } });
  assert.equal(style.parseUpdate({ style: 'loud' }).ok, false);
  assert.equal(style.parseUpdate(null).ok, false);
});

test('1b. settings read NULL as simple and saving detailed writes it explicitly', async () => {
  const seen = [];
  const fake = {
    query: async (sql, params) => {
      seen.push({ sql, params });
      if (sql.startsWith('SELECT')) return { rows: [{ bot_reply_style: params[0] === 2 ? 'detailed' : null }] };
      if (sql.startsWith('UPDATE')) return { rows: [{ bot_reply_style: params[1] }] };
      throw new Error('unexpected query');
    },
  };
  assert.deepEqual(await style.readSettings(fake, 1), { style: 'simple' });
  assert.deepEqual(await style.readSettings(fake, 2), { style: 'detailed' });
  assert.equal(await style.readSettings({ query: async () => ({ rows: [] }) }, 3), null);

  assert.deepEqual(await style.saveSettings(fake, 4, { style: 'detailed' }), { style: 'detailed' });
  assert.deepEqual(seen.at(-1).params, [4, 'detailed']);
  assert.deepEqual(await style.saveSettings(fake, 4, { style: 'simple' }), { style: 'simple' });
  assert.deepEqual(seen.at(-1).params, [4, 'simple']);
  assert.equal(await style.saveSettings({ query: async () => ({ rows: [] }) }, 4, { style: 'simple' }), null);
});

test('2a. the DM prompt: detailed only when chosen, short and plain by default', () => {
  const base = { username: 'ana', today: new Date('2026-12-10T00:00:00Z') };
  const detailed = mayor.systemPrompt({ ...base, style: 'detailed' });
  assert.ok(detailed.includes(LONG_RULE));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));

  const simple = mayor.systemPrompt(base);
  assert.equal(mayor.systemPrompt({ ...base, style: 'simple' }), simple, 'no choice reads as simple');
  assert.ok(!simple.includes(LONG_RULE));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.indexOf(SIMPLE_HEAD) < simple.indexOf('PLATFORM RULES'), 'the simple rules come before the platform rules');
  assert.ok(simple.includes('One short sentence that answers, then one short sentence with the next step'));
  assert.ok(simple.includes('the next reply is short again'));
  assert.ok(!simple.includes('At most three short sentences'));
  assert.ok(!style.simpleLines().join('\n').includes('\u2014'), 'no em dash in the simple rules');
});

test('2b. the thread voice prompt: detailed only when chosen, short and plain by default', () => {
  const args = { app: { slug: 'x', name: 'X' }, place: { type: 'issue', ref: 1 }, tools: voice.toolsFor({ type: 'issue', ref: 1 }, {}), today: new Date('2026-12-10T00:00:00Z') };
  const detailed = voice.systemPrompt({ ...args, style: 'detailed' });
  assert.ok(detailed.includes('Keep a reply under 100 words'));
  assert.ok(detailed.includes(HTML_RULE));

  const simple = voice.systemPrompt(args);
  assert.equal(voice.systemPrompt({ ...args, style: 'simple' }), simple, 'no choice reads as simple');
  assert.ok(!simple.includes('Keep a reply under 100 words'));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes('Never start with "Homeroom bot"'), 'the rule that rode on the length line stays');
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.includes('The person you are answering asked for short, simple answers'));
  assert.ok(!/\n\n\n/.test(simple), 'no stray blank lines');
});

test('3. the switch is for every account, on the account, and drawn from the catalog', () => {
  const routes = read('src/routes/auth.js');
  const getStart = routes.indexOf("router.get('/api/me/bot-style'");
  const postStart = routes.indexOf("router.post('/api/me/bot-style'");
  assert.ok(getStart >= 0);
  assert.ok(postStart > getStart);
  const get = routes.slice(getStart, postStart);
  const post = routes.slice(postStart, routes.indexOf('// #4938', postStart));
  assert.ok(!get.includes('Admins only'));
  assert.ok(!get.includes('isAdmin'));
  assert.match(get.slice(0, 500), /if \(!req\.user\) return res\.status\(401\)/);
  assert.match(get.slice(0, 500), /Cache-Control.*no-store/);
  assert.ok(!post.includes('Admins only'));
  assert.match(post.slice(0, 500), /sameOriginBrowserOnly/);
  assert.match(post.slice(0, 500), /if \(!req\.user\) return res\.status\(401\)/);

  const entries = JSON.parse(read('frontend/locales/en/settings.json'));
  assert.ok(!('experimental.botStyle.adminsOnly' in entries), 'adminsOnly entry is gone');
  for (const id of ['label', 'simple', 'detailed', 'account', 'saveFailed']) {
    assert.ok(catalog(`settings:experimental.botStyle.${id}`), `catalog has experimental.botStyle.${id}`);
  }
  assert.equal(catalog('settings:experimental.botStyle.label'), 'Short, simple answers from Homeroom bot');
  assert.equal(catalog('settings:experimental.botStyle.simple'), 'Homeroom bot answers you in one short line and gives you the next step. Say "explain" whenever you want more.');
  assert.equal(catalog('settings:experimental.botStyle.detailed'), 'Homeroom bot gives its usual answers, with more explanation when a question needs it.');
  assert.equal(catalog('settings:experimental.botStyle.account'), 'It follows your account on every device.');
  assert.equal(catalog('settings:experimental.botStyle.saveFailed'), 'Your choice could not be saved. Try again.');

  const control = read('frontend/src/features/settings/bot-style-control.tsx');
  assert.ok(!control.includes('adminsOnly'));
  assert.ok(control.includes('experimental.botStyle.account'));
  const html = renderComponent('frontend/src/features/settings/bot-style-control.tsx', 'BotStyleControl');
  assert.equal(html, '', 'nothing before the server answers the read');
  assert.ok(read('frontend/src/features/settings/sections/experimental.tsx').includes('<BotStyleControl />'));

  const migration = read('src/db/migrations/homeroom-bot-reply-style.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS bot_reply_style/);
});
