'use strict';

// What Homeroom bot can say about Homeroom itself, in a project's thread and
// in the private chat (services/homeroom-bot-help.js).

const test = require('node:test');
const assert = require('node:assert/strict');

const help = require('../src/services/homeroom-bot-help');
const voice = require('../src/services/homeroom-bot-voice');
const mayor = require('../src/services/homeroom-bot-mayor');
const caddy = require('../src/services/caddy');
const { message } = require('./lib/platform-i18n');

const HELP = help.HELP_LINES.join('\n');
const threadPrompt = (type = 'issue') => voice.systemPrompt({
  app: { slug: 'tea-club', name: 'Tea club' }, place: { type, ref: 3 }, tools: voice.toolsFor({ type, ref: 3 }),
});

test('one help text is in both prompts, once, and inside its budget', () => {
  for (const prompt of [threadPrompt('issue'), threadPrompt('session'), threadPrompt('chat'), mayor.systemPrompt({ username: 'ada' })]) {
    assert.equal(prompt.split(`HOW HOMEROOM WORKS\n${HELP}\n`).length, 2);
  }
  assert.ok(HELP.length <= help.HELP_MAX_CHARS,
    `the help text is ${HELP.length} characters, over ${help.HELP_MAX_CHARS}: every turn pays for it, so cut before adding`);
});

test('a question about using Homeroom is answered in both places, and other topics are still declined', () => {
  const thread = threadPrompt();
  assert.match(thread, /Answer questions about the project, its requests and your work on it, and about using Homeroom\./);
  assert.match(thread, /Decline, in one friendly sentence,[^\n]*\n  and anything that is about neither this project nor using Homeroom\./);
  assert.doesNotMatch(thread, /not about this project on Homeroom/);
  assert.match(mayor.systemPrompt({ username: 'ada' }), /and anything that is about\n  neither their projects nor using Homeroom\./);
});

test('the help text names buttons and rows by the words the screens show', () => {
  const words = HELP.replace(/\s+/g, ' ');
  for (const id of [
    'auth:guest.header.signUp', 'auth:guest.header.signIn',
    'project:menu.suggest.title', 'project:menu.share.title', 'project:menu.invite.title', 'project:menu.settings.title',
    'project:communityCard.invite.button', 'project:settings.access.title', 'project:settings.publicLink.title',
    'project:page.title.workshop',
  ]) assert.ok(words.includes(message(id)), `${id} reads "${message(id)}", which the help text does not say`);
  // 29 Dec 2026: asked where a private app's link was, the bot gave the
  // address and then a Share row that a private project's menu does not have.
  assert.match(words, /A private or just-you project has no Share/);
});

test('the bot calls the feedback dialog by its name, not the one it had before', () => {
  const now = message('dialogs:feedback.heading');
  assert.match(mayor.systemPrompt({ username: 'ada' }), new RegExp(`or use ${now}\\.`));
  for (const file of ['homeroom-bot-mayor.js', 'homeroom-bot-voice.js', 'homeroom-bot-help.js', 'reply-claims.js']) {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'services', file), 'utf8');
    assert.doesNotMatch(source, /Send feedback/, file);
  }
});

/** A pool that answers the address read with `rows` and records what it was asked. */
function addressPool(rows, asked = []) {
  return { asked, async query(sql, params) { asked.push({ sql, params }); return { rows: /FROM apps a/.test(sql) ? rows : [] }; } };
}

test('an app\'s address is its custom domain once live, else its Homeroom one, with who it opens for', async () => {
  const pool = addressPool([
    { slug: 'tea-club', open: false, hostname: null },
    { slug: 'maps', open: true, hostname: 'maps.example.com' },
  ]);
  const found = await help.addressesFor(pool, { slugs: ['tea-club', 'maps', 'gone'], user: { id: 3 } });
  assert.deepEqual(found.get('tea-club'), { address: `https://${caddy.productionHostname('tea-club')}`, open: false });
  assert.deepEqual(found.get('maps'), { address: 'https://maps.example.com', open: true });
  assert.equal(found.has('gone'), false);
  assert.deepEqual(pool.asked[0].params, [['tea-club', 'maps', 'gone'], 3, false], 'an account is an admin only when it says so');
  assert.equal(help.addressLine(found.get('tea-club')), `The app's own web address: https://${caddy.productionHostname('tea-club')} (only its members can open it).`);
  assert.equal(help.addressLine(found.get('maps')), 'The app\'s own web address: https://maps.example.com (anyone can open it).');
  assert.equal(help.addressLine(undefined), null);
});

test('nobody signed in, no apps, or a failed read gives no address', async () => {
  const pool = addressPool([{ slug: 'tea-club', open: true, hostname: null }]);
  assert.equal((await help.addressesFor(pool, { slugs: ['tea-club'], user: null })).size, 0);
  assert.equal((await help.addressesFor(pool, { slugs: [], user: { id: 3 } })).size, 0);
  assert.equal(pool.asked.length, 0);
  const broken = { async query() { throw new Error('down'); } };
  assert.equal((await help.addressesFor(broken, { slugs: ['tea-club'], user: { id: 3 } })).size, 0);
});

test('a thread\'s facts give the app\'s address to somebody who may open it, and say nothing otherwise', async () => {
  const facts = (rows) => voice.factsFor(addressPool(rows), {
    app: { slug: 'tea-club', name: 'Tea club', created_by: 3 }, place: { type: 'chat', ref: null }, bot: { id: 1 },
    settings: { liveApps: [], pausedApps: [] }, speaker: { id: 3, username: 'ada' }, deps: { liveSvc: { isLiveFor: () => true } },
  });
  assert.match(await facts([{ slug: 'tea-club', open: false, hostname: null }]),
    /The app's own web address: https:\/\/tea-club\.\S+ \(only its members can open it\)\./);
  assert.doesNotMatch(await facts([]), /web address/);
});
