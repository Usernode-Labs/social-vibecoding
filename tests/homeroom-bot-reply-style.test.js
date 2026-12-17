'use strict';

// Settings › Experimental, "Short, simple answers from Homeroom bot"
// (10 Dec 2026, services/homeroom-bot-style.js). Pinned here, without a
// database:
//
//   1. Short answers are the default for everyone: only 'detailed' normalizes
//      to detailed, NULL and failed reads give simple, and styleOfRow ignores
//      is_admin.
//   2. The DM's and the thread voice's prompts are short by default, keep the
//      detailed rules when 'detailed' is chosen, and in 'simple' drop the
//      rules that ask for long, laid-out answers and end with the simple rules.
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

test('1. short answers are the default; only an explicit detailed choice is detailed', async () => {
  assert.equal(style.normalize('detailed'), 'detailed');
  for (const v of [null, undefined, '', 'simple', 'SIMPLE', 'DETAILED', 'wordy', 1]) {
    assert.equal(style.normalize(v), 'simple');
  }

  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: true }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: 'detailed', is_admin: false }), 'detailed');
  assert.equal(style.styleOfRow({ bot_reply_style: 'simple', is_admin: false }), 'simple');
  assert.equal(style.styleOfRow({ bot_reply_style: null, is_admin: true }), 'simple');
  assert.equal(style.styleOfRow({ is_admin: true }), 'simple');
  assert.equal(style.styleOfRow(undefined), 'simple');

  const queries = [];
  const db = (rows) => ({
    query: async (sql) => {
      queries.push(sql);
      return { rows };
    },
  });
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'detailed', is_admin: false }]), 7), 'detailed');
  assert.equal(await style.styleFor(db([{ bot_reply_style: 'simple', is_admin: false }]), 7), 'simple');
  assert.equal(await style.styleFor(db([{ bot_reply_style: null, is_admin: true }]), 7), 'simple');
  assert.equal(await style.styleFor(db([]), 7), 'simple');
  assert.equal(await style.styleFor({ query: async () => { throw new Error('down'); } }, 7), 'simple');
  assert.equal(await style.styleFor(db([]), null), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'simple' }), 'simple');
  assert.equal(await style.styleFor(null, 7, { replyStyle: 'detailed' }), 'detailed');
  assert.ok(queries.length > 0, 'styleFor reads the row');
  for (const sql of queries) assert.doesNotMatch(sql, /is_admin/, 'the account query reads only the style column');

  const settingsDb = db([{ bot_reply_style: null, is_admin: true }]);
  assert.deepEqual(await style.readSettings(settingsDb, 7), { style: 'simple' });
  assert.deepEqual(await style.readSettings(db([{ bot_reply_style: 'detailed' }]), 7), { style: 'detailed' });
  assert.equal(await style.readSettings(db([]), 7), null);

  assert.deepEqual(style.parseUpdate({ style: 'simple' }), { ok: true, value: { style: 'simple' } });
  assert.deepEqual(style.parseUpdate({ style: 'detailed' }), { ok: true, value: { style: 'detailed' } });
  assert.equal(style.parseUpdate({ style: 'loud' }).ok, false);
  assert.equal(style.parseUpdate(null).ok, false);

  const writes = [];
  const saveDb = (rows) => ({
    query: async (_sql, params) => {
      writes.push(params);
      return { rows };
    },
  });
  assert.deepEqual(await style.saveSettings(saveDb([{ bot_reply_style: 'detailed' }]), 7, { style: 'detailed' }), { style: 'detailed' });
  assert.equal(writes[0][1], 'detailed', 'turning the switch off stores detailed explicitly');
  assert.deepEqual(await style.saveSettings(saveDb([{ bot_reply_style: 'simple' }]), 7, { style: 'simple' }), { style: 'simple' });
  assert.equal(writes[1][1], 'simple');
  assert.equal(await style.saveSettings(saveDb([]), 7, { style: 'simple' }), null);
});

test('2a. the DM prompt: short and plain by default, detailed when chosen', () => {
  const base = { username: 'ana', today: new Date('2026-12-10T00:00:00Z') };
  const detailed = mayor.systemPrompt({ ...base, style: 'detailed' });
  assert.ok(detailed.includes(LONG_RULE));
  assert.ok(detailed.includes(HTML_RULE));
  assert.ok(!detailed.includes(SIMPLE_HEAD));

  const simple = mayor.systemPrompt(base);
  assert.equal(mayor.systemPrompt({ ...base, style: 'simple' }), simple, 'an omitted style is simple');
  assert.ok(!simple.includes(LONG_RULE));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.indexOf(SIMPLE_HEAD) < simple.indexOf('PLATFORM RULES'), 'the simple rules come before the platform rules');
  assert.ok(simple.includes('One short sentence that answers, then one short sentence with the next step'));
  assert.ok(simple.includes('the next reply is short again'));
  assert.ok(!simple.includes('At most three short sentences'));
  assert.ok(!style.simpleLines().join('\n').includes('\u2014'), 'no em dash in the simple rules');
});

test('2b. the thread voice prompt: short and plain by default, detailed when chosen', () => {
  const args = { app: { slug: 'x', name: 'X' }, place: { type: 'issue', ref: 1 }, tools: voice.toolsFor({ type: 'issue', ref: 1 }, {}), today: new Date('2026-12-10T00:00:00Z') };
  const detailed = voice.systemPrompt({ ...args, style: 'detailed' });
  assert.ok(detailed.includes('Keep a reply under 100 words'));
  assert.ok(detailed.includes(HTML_RULE));

  const simple = voice.systemPrompt(args);
  assert.equal(voice.systemPrompt({ ...args, style: 'simple' }), simple, 'an omitted style is simple');
  assert.ok(!simple.includes('Keep a reply under 100 words'));
  assert.ok(!simple.includes(HTML_RULE));
  assert.ok(simple.includes('Never start with "Homeroom bot"'), 'the rule that rode on the length line stays');
  assert.ok(simple.includes(SIMPLE_HEAD));
  assert.ok(simple.includes('The person you are answering asked for short, simple answers'));
  assert.ok(!/\n\n\n/.test(simple), 'no stray blank lines');
});

test('3. the switch is open to everyone, on the account, and drawn from the catalog', () => {
  const routes = read('src/routes/auth.js');
  const getStart = routes.indexOf("router.get('/api/me/bot-style'");
  const postStart = routes.indexOf("router.post('/api/me/bot-style'");
  assert.ok(getStart !== -1 && postStart > getStart, 'both bot-style routes exist');
  const nextRoute = routes.indexOf('\n  router.', postStart + 1);
  const get = routes.slice(getStart, postStart);
  const post = routes.slice(postStart, nextRoute === -1 ? undefined : nextRoute);
  assert.doesNotMatch(get, /isAdmin|403/, 'GET has no admin-only refusal');
  assert.match(get, /if \(!req\.user\) return res\.status\(401\)/);
  assert.match(get, /Cache-Control.*private, no-store/);
  assert.doesNotMatch(post, /isAdmin|403/, 'POST has no admin-only refusal');
  assert.match(post, /if \(!req\.user\) return res\.status\(401\)/);
  assert.match(post, /sameOriginBrowserOnly/);

  for (const id of ['label', 'simple', 'detailed', 'account', 'saveFailed']) {
    assert.ok(catalog(`settings:experimental.botStyle.${id}`), `catalog has experimental.botStyle.${id}`);
  }
  const entries = JSON.parse(read('frontend/locales/en/settings.json'));
  assert.equal(entries['experimental.botStyle.adminsOnly'], undefined, 'adminsOnly is retired');
  assert.equal(catalog('settings:experimental.botStyle.label'), 'Short, simple answers from Homeroom bot');
  assert.equal(catalog('settings:experimental.botStyle.account'), 'It follows your account on every device.');
  assert.match(catalog('settings:experimental.botStyle.simple'), /one short line/);
  assert.match(catalog('settings:experimental.botStyle.detailed'), /usual answers/);

  const html = renderComponent('frontend/src/features/settings/bot-style-control.tsx', 'BotStyleControl');
  assert.equal(html, '', 'nothing before the server answers with a style');
  assert.ok(read('frontend/src/features/settings/sections/experimental.tsx').includes('<BotStyleControl />'));

  const React = {
    useState: (init) => [init === null ? 'simple' : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
    forwardRef: (render) => (props) => render(props, null),
  };
  const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
  const { BotStyleControl } = loadTsx('frontend/src/features/settings/bot-style-control.tsx', {
    stubs: {
      react: React,
      '../../lib/i18n/react': { useMessages: () => (key) => catalog(key) },
      '../../lib/legacy-dom': { useWindowEvent: () => {} },
    },
  });
  const shown = renderToHtml(createElement(BotStyleControl));
  const shownText = shown
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
  assert.match(shown, /data-bot-style="simple"/);
  assert.ok(shownText.includes(catalog('settings:experimental.botStyle.label')));
  assert.ok(shownText.includes(catalog('settings:experimental.botStyle.simple')));
  assert.ok(shownText.includes(catalog('settings:experimental.botStyle.account')), 'the rendered control has the account line');
  assert.doesNotMatch(shownText, /Only admins see this/, 'no admins-only line');

  const migration = read('src/db/migrations/homeroom-bot-reply-style.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS bot_reply_style/);
});
