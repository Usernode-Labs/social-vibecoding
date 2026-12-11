'use strict';

// What `@name` names, read the same way everywhere (an @mention of a
// hyphenated username stopped at the hyphen: "@usernode-capture" notified a
// user called `usernode`, linked only "@usernode", and never reached
// usernode-capture).
//
// There is one definition per runtime: src/services/mentions.js on the
// server, frontend/src/lib/mentions.ts in the browser (published for the
// classic public/js/group-chat.js on window.UsernodeReact.mentions). This
// file holds both to ONE table of cases, pins how the server chooses a
// person (the longest name somebody holds), that the bot's own patterns
// agree with it, and what each chat draws. The notifications themselves, on
// the real schema, are tests/mention-hyphen-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { loadTsx } = require('./lib/render-tsx');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const server = require('../src/services/mentions');
const browser = loadTsx('frontend/src/lib/mentions.ts');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// text → the names it mentions, as written.
const CASES = [
  ['@usernode-capture can you look?', ['usernode-capture']],
  ['thanks @usernode-capture.', ['usernode-capture']],
  ['@usernode-capture, and @ada', ['usernode-capture', 'ada']],
  ['ping @usernode-capture-\nnext line', ['usernode-capture']],
  ['@usernode-capture-', ['usernode-capture']],
  ['see @usernode-capture/settings', ['usernode-capture']],
  ['@usernode-capture-admin too', ['usernode-capture-admin']],
  ['by @ada.lovelace!', ['ada.lovelace']],
  ['@bob...', ['bob']],
  ['@evan-thanks', ['evan-thanks']],
  ['@ann--marie', ['ann--marie']],
  ['(@bob) and [@ada]', ['bob', 'ada']],
  ['@ada_ and @_x', ['ada_', '_x']],
  ['@@bob', ['bob']],
  ['mail ada@example.com', []],
  ['josé@host and 7@host', []],
  ['a@b @c', ['c']],
  ['@-ada and @.ada and @ alone', []],
  ['@Homeroom bot build it', ['Homeroom bot']],
  ['thanks @homeroom_bot!', ['homeroom_bot']],
  ['@Homeroom botany', ['Homeroom']],
  ['@​Homeroom bot', []],
  [`@${'a'.repeat(255)}`, ['a'.repeat(255)]],
  [`@${'a'.repeat(256)}`, []],
  ['', []],
];

test('the server and the browser read the same grammar', () => {
  assert.equal(browser.MENTION_SOURCE, server.MENTION_SOURCE, 'one pattern, written once per runtime');
  assert.equal(browser.WORD_CHARS, server.WORD_CHARS);
  assert.equal(browser.JOINER_CHARS, server.JOINER_CHARS);
  assert.equal(browser.MAX_NAME_LEN, server.MAX_NAME_LEN);
});

test('every case reads the same names on the server and in the browser', () => {
  for (const [text, names] of CASES) {
    const onServer = server.mentionTokens(text);
    const inBrowser = browser.mentionTokens(text);
    assert.deepEqual(onServer.map((t) => t.name), names, `server: ${JSON.stringify(text)}`);
    assert.deepEqual(inBrowser.map((t) => ({ ...t })), onServer, `browser: ${JSON.stringify(text)}`);
    for (const token of onServer) {
      assert.equal(text.slice(token.index, token.end), `@${token.name}`, 'a token spans its @ and name exactly');
    }
  }
  assert.deepEqual(server.parseMentions('@Usernode-Capture and @usernode-capture.'), ['usernode-capture'],
    'parseMentions: lowercased, once each');
});

test('a name stands for itself and every shorter name it can be cut to', () => {
  assert.deepEqual(server.nameCandidates('usernode-capture-x'), ['usernode-capture-x', 'usernode-capture', 'usernode']);
  assert.deepEqual(server.nameCandidates('Ada.Lovelace'), ['ada.lovelace', 'ada']);
  assert.deepEqual(server.nameCandidates('ann--marie'), ['ann--marie', 'ann']);
  assert.deepEqual(server.nameCandidates('bob'), ['bob']);
  assert.deepEqual(server.nameCandidates('Homeroom bot'), [], 'the display name is nobody\'s username');
});

test('the server names the LONGEST name somebody holds', () => {
  const held = new Set(['usernode', 'usernode-capture', 'evan', 'ann', 'ann-marie', 'ada.lovelace']);
  const resolved = [
    ['@usernode-capture', ['usernode-capture']],
    ['@usernode-capture.', ['usernode-capture']],
    ['@usernode-capture,', ['usernode-capture']],
    ['@usernode-capture-', ['usernode-capture']],
    ['@usernode-capture-thanks', ['usernode-capture']],
    ['@usernode', ['usernode']],
    ['@evan-thanks', ['evan'], 'nobody holds evan-thanks, so it is evan'],
    ['@ann-marie', ['ann-marie'], 'never ann'],
    ['@ann', ['ann']],
    ['@ada.lovelace.', ['ada.lovelace']],
    ['@nobody-here', []],
    ['@Homeroom bot', []],
    ['@evan-thanks and @evan', ['evan'], 'once each'],
  ];
  for (const [text, names, why] of resolved) {
    assert.deepEqual(server.resolveMentionNames(text, held), names, why || text);
  }
  assert.deepEqual(server.candidateNames('@usernode-capture and @ann-marie.'),
    ['usernode-capture', 'usernode', 'ann-marie', 'ann'], 'what one query looks up');
});

test('a legacy handle the grammar cannot hold is matched whole where members are known', () => {
  assert.equal(server.isMentionable('usernode-capture'), true);
  assert.equal(server.isMentionable('ada.lovelace'), true);
  for (const legacy of ['qa flow-3!', 'ada@example.com', 'a+b']) {
    assert.equal(server.isMentionable(legacy), false, legacy);
  }
  assert.equal(server.mentionsExactly('hi @qa flow-3! there', 'qa flow-3!'), true);
  assert.equal(server.mentionsExactly('write to @ada@example.com.', 'ada@example.com'), true);
  assert.equal(server.mentionsExactly('mail me@ada@example.com', 'ada@example.com'), false);
  assert.equal(server.mentionsExactly('@ada@example.com-x', 'ada@example.com'), false, 'a name running on is another name');
  // Messages: the grammar first, the whole-name match only for those handles.
  const conversations = read('src/services/conversations.js');
  assert.match(conversations, /if \(named\.has\(member\.user_id\)\) return true;\n\s+return !mentions\.isMentionable\(member\.username\) && mentions\.mentionsExactly\(content, member\.username\);/);
  assert.match(conversations, /await mentions\.resolveMentionedUsers\(db, sendContent\)/);
});

test('the server reads mentions through the one module, nowhere else', () => {
  const notifications = read('src/services/notifications.js');
  assert.doesNotMatch(notifications, /A-Za-z0-9_\]\{1,32\}/, 'the old grammar is gone');
  assert.match(notifications, /return mentions\.resolveMentionedUsers\(pool, text\);/);
  assert.match(read('src/services/user-content-translations.js'), /mentionTokens\(rest\)\.map\(\(token\) => `@\$\{token\.name\}`\)/);
  for (const rel of ['public/js/group-chat.js', 'frontend/src/features/messages/channels.ts']) {
    assert.doesNotMatch(read(rel), /@\(\[A-Za-z0-9_\]\{1,32\}/, `${rel} no longer has its own grammar`);
  }
  assert.match(read('frontend/src/main.tsx'), /import '\.\/lib\/mentions';/, 'the bundle publishes it for group-chat.js');
});

test('the bot hears its name by the same edges', () => {
  const holds = require('../src/services/homeroom-bot-holds');
  const chat = require('../src/services/homeroom-bot-chat');
  const { isPlanGoWord } = require('../src/services/homeroom-bot-dm');
  const pattern = new RegExp(holds.mentionPattern(), 'i');
  const held = new Set(['homeroom_bot', 'homeroombot']);
  const named = (text) => server.mentionTokens(text).some((t) => t.name.toLowerCase() === 'homeroom bot')
    || server.resolveMentionNames(text, held).length > 0;
  for (const text of [
    '@homeroom_bot can you look?', '@homeroom_bot-', 'ok @homeroom_bot-thanks', '@homeroom_bot.', 'hey @homeroombot!',
    '@Homeroom bot inset it', '@homeroom_botx', '@homeroom_bot_x', 'ada@homeroom_bot.example', '@Homeroom botany',
  ]) {
    assert.equal(pattern.test(text), named(text), `mentionPattern: ${text}`);
    assert.equal(chat.BOT_MENTION_RE.test(text), named(text), `BOT_MENTION_RE: ${text}`);
  }
  assert.equal(isPlanGoWord('@homeroom_bot- build it'), true, 'a hyphen after the name ends it here too');
  assert.equal(isPlanGoWord('@homeroom_botx build it'), false);
});

function loadGroupChat({ me = 'alice', grammar = true } = {}) {
  const src = read('public/js/group-chat.js');
  const sandbox = {
    PlatformI18n: englishPlatformI18n(),
    location: { search: '', protocol: 'http:', host: 'localhost' },
    URLSearchParams,
    document: {
      createElement: () => ({ set textContent(v) { this._t = String(v); }, get innerHTML() { return this._t; } }),
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      body: { appendChild() {} },
    },
    window: { matchMedia: () => ({ matches: false }), UsernodeReact: grammar ? { mentions: browser } : {} },
    navigator: {},
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    App: { user: { id: 1, username: me } },
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${src}\nglobalThis.__M = { renderWithMentions, tokenizeMentionsAndRefs };`, sandbox);
  return sandbox.__M;
}

const LINK = '<a class="gc-mention" href="#leaderboard/users/usernode-capture" data-mention="usernode-capture">@usernode-capture</a>';

test('a project\'s chat links the whole name', () => {
  const { renderWithMentions, tokenizeMentionsAndRefs } = loadGroupChat();
  assert.equal(renderWithMentions('thanks @usernode-capture.'), `thanks ${LINK}.`);
  assert.equal(renderWithMentions('@usernode-capture-'), `${LINK}-`);
  assert.match(renderWithMentions('@ada.lovelace, look'), /data-mention="ada\.lovelace">@ada\.lovelace<\/a>, look$/);
  assert.match(renderWithMentions('@Homeroom bot go'), /<span class="gc-mention">@Homeroom bot<\/span> go/);
  assert.equal(renderWithMentions('a@usernode-capture.example'), 'a@usernode-capture.example', 'an address names nobody');
  const segs = tokenizeMentionsAndRefs('@usernode-capture, see PR#9 and #12', 'alice', null);
  assert.deepEqual(JSON.parse(JSON.stringify(segs)), [
    { type: 'mention', name: 'usernode-capture', isSelf: false },
    { type: 'text', value: ', see ' },
    { type: 'ref', isPr: true, num: '9', label: 'PR#9' },
    { type: 'text', value: ' and ' },
    { type: 'ref', isPr: false, num: '12', label: '#12' },
  ]);
  const own = loadGroupChat({ me: 'usernode-capture' });
  assert.match(own.renderWithMentions('@usernode-capture hi'), /class="gc-mention gc-mention-self"/, 'your own name is lit');
  const only = tokenizeMentionsAndRefs('@usernode-capture #12', 'alice', null, { mentionsOnly: true });
  assert.deepEqual(JSON.parse(JSON.stringify(only)), [
    { type: 'mention', name: 'usernode-capture', isSelf: false },
    { type: 'text', value: ' #12' },
  ], 'a request\'s text: mentions only');
  // Without the bundle (this file alone) nothing is read as a mention.
  assert.equal(loadGroupChat({ grammar: false }).renderWithMentions('@usernode-capture'), '@usernode-capture');
});

test('Messages links the whole name, and its refs are unchanged', () => {
  const channels = loadTsx('frontend/src/features/messages/channels.ts');
  const known = new Set(['general']);
  assert.deepEqual(channels.tokenizeRefs('thanks @usernode-capture. see #general and PR#9', known), [
    { type: 'text', value: 'thanks ' },
    { type: 'mention', name: 'usernode-capture' },
    { type: 'text', value: '. see ' },
    { type: 'channel', handle: 'general' },
    { type: 'text', value: ' and ' },
    { type: 'ref', isPr: true, num: '9', label: 'PR#9' },
  ]);
  assert.deepEqual(channels.tokenizeRefs('@bob#12 x#general', known), [
    { type: 'mention', name: 'bob' },
    { type: 'text', value: '#12 x#general' },
  ], 'a ref still needs a boundary before it');
});
