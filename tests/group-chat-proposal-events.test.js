// The general chat's proposal events and quiet card.
//
// ── What this pins ─────────────────────────────────────────────────────
//
// An app's Discussion is where every proposal, vote, merge and closed request
// posts a line, so on a quiet app it was thirty lines of machine-written
// history in 11px with the two open votes buried in the middle, and nothing
// saying the place is for people. Two things fix that, both decided from
// DATA the module already publishes:
//
//   * the general chat draws only two of the notices: a proposal put up for
//     a vote and a proposal merged. `GroupChat._proposalEvent` decides which
//     rows those are from the row's kind and the server's own wording, and
//     features/group-chat/proposal-event.tsx draws each as a MESSAGE from
//     whoever did it — the transcript's named row, avatar, name and stamp
//     where a person's message puts them — with one box under it in the
//     Current status tab's surface, holding one glyph and one line, linking
//     to the proposal's page when its session is known. Every other notice
//     is left undrawn there; the topic threads keep them all;
//   * features/group-chat/quiet-card.tsx ends the general chat with a card
//     while no message from a person is among the loaded rows, worded from
//     three facts group-chat.js supplies on the transcript lead.
//
// And the module's seams that feed them: `_messageView` writes `event`,
// `eventHref` and `votePhase`, `refreshVoteControls` patches the phase, the
// link and (#6236) the vote card's facts when the vote snapshot lands, and
// `render()` publishes the quiet lead.
//
// Run with: node --test tests/group-chat-proposal-events.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const { loadTsx, renderComponent, renderToHtml, createElement } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const EVENT = 'frontend/src/features/group-chat/proposal-event.tsx';
const QUIET = 'frontend/src/features/group-chat/quiet-card.tsx';
const TRANSCRIPT = 'frontend/src/features/group-chat/transcript.tsx';
const SWATCH = 'frontend/src/features/group-chat/swatch.ts';
const gcJs = read('public/js/group-chat.js');
const stripped = gcJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

// ── Rows, as the module's view model spells them ──────────────────────

const base = {
  id: 1, kind: 'system', username: '', time: '09:05 AM', timeTitle: 'Sep 16, 2026, 09:05 AM',
  bodyHtml: '', systemText: 'a notice', mine: false, editedTitle: null, unread: false,
  bookmarked: false, canEdit: false, flash: false, showEdit: false, showBookmark: false,
  showReact: false, quote: null, reactions: [], attachments: [], voteRowClass: '',
  voteRef: null, specShare: null, event: null, eventHref: null,
};
let seq = 100;
const row = (over) => ({ ...base, id: (seq += 1), ...over });
/** A notice the general chat does not draw: a closed request, a check verdict. */
const notice = (text) => row({ kind: 'system', systemText: text || `notice ${seq + 1}` });
const icon = { tint: 'bg-sky-500/15 text-sky-700 dark:text-sky-400', path: 'M14 10h4', small: true };
/** A proposal put up for a vote, with the phase the snapshot gave it. */
const submitted = (votePhase, over) => row({
  kind: 'vote', systemText: 'evan promoted PR #12: Custom tier colors for voting',
  voteRef: { sessionId: '5', prNumber: '12' },
  ...(votePhase ? { votePhase } : {}),
  event: { type: 'submitted', sessionId: '5', prNumber: '12', title: 'Custom tier colors', actor: 'evan', sender: 'evan', mine: false, force: false, votes: '', icon },
  eventHref: '/app/recipe-app/dev/proposals/5',
  ...(over || {}),
});
/** A proposal merged, announced by the app. */
const merged = (over) => row({
  kind: 'system', systemText: `Custom tier colors is live (PR #${seq + 1}). Thanks to everyone who voted (2/3 votes)`,
  event: { type: 'merged', sessionId: '', prNumber: '12', title: 'Custom tier colors', actor: '', sender: 'Recipe App', mine: false, force: false, votes: '2/3', icon: { ...icon, path: 'M5 13l4 4L19 7' } },
  eventHref: null,
  ...(over || {}),
});
const human = (text) => row({
  kind: 'message', username: 'alice', bodyHtml: `<p>${text || 'hello'}</p>`, showReact: true,
});
const quietLead = { earlier: false, placeholder: null, quiet: { exhausted: true, canPost: true, appName: 'Recipe App' } };

// ── The event row ─────────────────────────────────────────────────────

test('a submission is a message from its proposer: their avatar, name and stamp up top, one box under it', () => {
  const msg = submitted('open');
  const html = renderComponent(EVENT, 'EventRow', { msg });
  const { swatchFor } = loadTsx(SWATCH);
  // The transcript's own named row, with the row's hooks on it.
  assert.match(html, new RegExp(`^<div class="flex gap-3 px-4 py-2 gc-event" data-msg-id="${msg.id}" data-event="submitted" data-session-id="5" data-pr-number="12" data-open="1">`));
  // The avatar is evan's round person picture (@/components/ui/feed.tsx
  // PersonAvatar), in the swatch evan wears everywhere. It was a rounded
  // square here, the chat's voice shape; a person is round everywhere now.
  assert.match(html, new RegExp(`<span class="relative flex shrink-0 items-center justify-center font-bold text-white rounded-full h-11 w-11 text-\\[1\\.0625rem\\]" style="background-color:${swatchFor('evan')}" aria-hidden="true">E</span>`));
  // Name and stamp on the header line, where a person's message puts them.
  assert.match(html, /<span class="max-w-full truncate text-\[1\.0625rem\] font-bold text-zinc-900 dark:text-zinc-100"><span data-event-sender="">evan<\/span><\/span><span class="max-w-full shrink-0 text-\[0\.9375rem\] text-zinc-500 dark:text-zinc-500"><span class="gc-msg-time" title="Sep 16, 2026, 09:05 AM">09:05 AM<\/span><\/span>/);
  // One box: the bare glyph, one line of text, the door's chevron.
  assert.match(html, /<a class="gc-event-box" href="\/app\/recipe-app\/dev\/proposals\/5" title="Open this change"><span class="w-7 h-7 rounded-lg dev-card-icon bg-sky-500\/15 [^"]*">[\s\S]*?<\/span><span class="gc-event-text">Asked for approval: Custom tier colors<\/span><svg class="w-4 h-4 text-zinc-500 dark:text-zinc-500 shrink-0[^"]*"/);
  // Nothing else: no controls host, no bookmark, no react button, no reactions.
  assert.doesNotMatch(html, /data-vote-session|gc-vote-card|gc-msg-save|gc-react-add|gc-reactions|gc-msg-system|gc-msg[" ]/);
});

test('a merge is a message from the app, its box saying how the change landed, with no door until its proposal is known', () => {
  const { eventText } = loadTsx(EVENT);
  const live = merged();
  const html = renderComponent(EVENT, 'EventRow', { msg: live });
  assert.match(html, /data-event="merged" data-session-id="" data-pr-number="12">/);
  assert.doesNotMatch(html, /data-open/, 'a merge is never open');
  assert.match(html, /<span data-event-sender="">Recipe App<\/span>/);
  assert.match(html, /<div class="gc-event-box"><span class="w-7 h-7 rounded-lg dev-card-icon [^"]*">[\s\S]*?d="M5 13l4 4L19 7"[\s\S]*?<\/span><span class="gc-event-text">Custom tier colors went live with 2\/3 votes<\/span><\/div>/);
  assert.doesNotMatch(html, /<a |href=|<svg class="w-4 h-4 text-zinc-500/, 'a plain box, with no chevron promising a destination');

  assert.equal(eventText(merged({ event: { ...merged().event, force: true, actor: 'dfk', sender: 'dfk', votes: '0/2' } })), 'An admin made “Custom tier colors” live (0/2 votes)');
  assert.equal(eventText(merged({ event: { ...merged().event, title: '', votes: '' } })), 'A change went live');
  assert.equal(eventText(submitted('open', { event: { ...submitted().event, title: '' } })), 'Asked for approval on a change');
  const settled = renderComponent(EVENT, 'EventRow', { msg: submitted('settled') });
  assert.doesNotMatch(settled, /data-open/, 'a submission whose vote is over is no longer marked open');
  assert.match(renderComponent(EVENT, 'EventRow', { msg: submitted('unknown') }), /data-open="1"/, 'and one whose phase is not known yet still is');
  assert.match(renderComponent(EVENT, 'EventRow', { msg: merged({ event: { ...merged().event, icon: null } }) }), /<div class="gc-event-box"><span class="gc-event-text">/, 'no glyph where app-view.js is not loaded');
});

test('the swatch is the transcript\'s own hash, so a proposer\'s event avatar matches their messages', () => {
  const { swatchFor } = loadTsx(SWATCH);
  const transcript = read(TRANSCRIPT);
  assert.match(transcript, /import \{ swatchFor \} from '\.\/swatch';/);
  assert.doesNotMatch(transcript, /const SWATCHES/, 'one copy, not two');
  // The event row draws its sender with the one person picture, which picks
  // the colour with lib/community-color.ts's swatchFor, the same function.
  assert.match(read(EVENT), /<PersonAvatar name=\{ev\.sender\} size=\{44\} aria-hidden="true" \/>/);
  // Audit Y06: the one pick every surface uses for a person, so a face on a
  // request's page is the colour it is in Messages and on the hub. Messages'
  // own copy of it (messages/format.tsx) is gone: one function, not two.
  assert.equal(swatchFor('alice'), swatchFor('alice'));
  const people = loadTsx('frontend/src/lib/community-color.ts');
  for (const name of ['cyrcle_0', 'audit_ada', 'pat_parrot', 'Launch crew']) {
    assert.equal(swatchFor(name), people.swatchFor(name), name);
  }
  assert.doesNotMatch(read('frontend/src/features/messages/format.tsx'), /function swatchFor|const SWATCHES/);
  assert.match(read(SWATCH), /export \{ swatchFor \} from '\.\.\/\.\.\/lib\/community-color';/);
});

test('the box is the Current status tab\'s surface: frosted fill, hairline, bare glyph, simple text', () => {
  const css = read('public/css/app.css');
  const box = css.match(/\.gc-event-box \{([\s\S]*?)\}/);
  assert.ok(box, 'the box rule');
  assert.match(box[1], /background-color: var\(--dc-sheet-fill\);/, 'the pane\'s fill, not white');
  assert.match(box[1], /backdrop-filter: var\(--dc-frost\);/);
  assert.match(box[1], /box-shadow: 0 0 0 1px var\(--app-sheet-line\) inset;/, 'a plain hairline, not a drop shadow');
  assert.match(box[1], /font-size: 13px;[^}]*color: var\(--text-secondary\);/, 'simple text');
  assert.doesNotMatch(box[1], /--dc-raised|--dev-edge|rgba\(0, 0, 0/, 'not the card\'s chrome');
  assert.match(css, /\.gc-event-box > \.dev-card-icon \{\s*flex: none; width: 20px; height: 20px;\s*background: transparent; border-radius: 0;\s*\}/, 'the glyph without its plate, as the discussion row carries it');
  assert.match(css, /\.gc-event\[data-open\] \.gc-event-box \{ color: var\(--text-primary\); \}/);
  assert.match(css, /a\.gc-event-box:hover > \.gc-event-text \{ color: var\(--text-primary\); \}/);
  assert.ok(!css.includes('gc-msg-card') && !css.includes('.gc-event.dev-ws-row'), 'the earlier boxed rows are gone');
  assert.ok(!fs.existsSync(path.join(root, 'frontend/src/features/group-chat/activity-digest.tsx')), 'and so is the digest');
  assert.doesNotMatch(read('public/js/app-view.js'), /activity-open/, 'with its capture deep link');
});

test('the viewer\'s own event is the same left-hand named row as anybody\'s, marked rather than moved (#2783)', () => {
  const msg = submitted('open', { event: { ...submitted().event, mine: true } });
  const html = renderComponent(EVENT, 'EventRow', { msg });
  assert.match(html, new RegExp(`^<div class="flex gap-3 px-4 py-2 gc-event gc-event-self" data-msg-id="${msg.id}"`));
  assert.doesNotMatch(html, /flex-row-reverse|justify-end|items-end/, 'no side of its own any more');
  // The avatar is the person's round picture (PersonAvatar) at the row's 44px.
  assert.match(html, /rounded-full h-11 w-11/, 'and the avatar, like every row');
  const theirs = renderComponent(EVENT, 'EventRow', { msg: submitted('open') });
  assert.match(theirs, /^<div class="flex gap-3 px-4 py-2 gc-event" /, 'somebody else\'s is the same row, unmarked');
  assert.match(theirs, /rounded-full h-11 w-11/);
});

// Dedupe step 2: a person's message in a project's chat is Messages' own
// row (frontend/src/features/messages/message-row.tsx MessageRowView), with
// the chat's hooks (gc-msg, gc-msg-self, gc-msg-end, data-msg-id, …) beside
// Messages' classes. These pin the same promises on that row: what was the
// primitive ChatMessageRow's markup is now Messages'.
test('a channel puts your own message on the right, picture and all; a thread keeps it on the left (#7163)', () => {
  const { MessageRow } = loadTsx(TRANSCRIPT);
  const theirs = renderToHtml(createElement(MessageRow, { msg: human('hello there') }));
  assert.match(theirs, /^<article data-msg-id="\d+" data-username="alice" class="messages-message group [^"]*\bgc-msg">/);
  // #7257: a person is the one round picture, here as on every other surface.
  assert.match(theirs, /<span class="[^"]*rounded-full h-9 w-9[^"]*"[^>]*aria-hidden="true">A<\/span>/, 'the avatar');
  assert.match(theirs, /<span dir="auto" class="messages-message-author ">alice<\/span>/);
  assert.match(theirs, /<div class="messages-markdown gc-msg-content"><p>hello there<\/p><\/div>/, 'the body flat under the name');
  assert.doesNotMatch(theirs, /gc-bubble|messages-message-bubble|messages-message-end|gc-msg-end/);

  const mine = renderToHtml(createElement(MessageRow, { msg: { ...human('mine'), username: 'evan', mine: true } }));
  assert.match(mine, /^<article data-msg-id="\d+" data-username="evan" class="messages-message group [^"]*messages-message-self messages-message-end [^"]*gc-msg gc-msg-self gc-msg-end">/,
    'on the right (app.css .messages-message-end), still gc-msg-self and gc-msg-end for the chat\'s own rules');
  assert.doesNotMatch(mine, /gc-bubble|messages-message-bubble/);
  assert.match(mine, /<span class="[^"]*rounded-full h-9 w-9[^"]*"[^>]*aria-hidden="true">E<\/span>/, 'your own face, drawn at the trailing edge beside your words');
  assert.match(mine, /<span dir="auto" class="messages-message-author ">evan<\/span>/);

  const inThread = renderToHtml(createElement(MessageRow, { msg: { ...human('mine'), username: 'evan', mine: true }, surface: 'thread' }));
  assert.match(inThread, /^<article data-msg-id="\d+" data-username="evan" class="messages-message group [^"]*\bgc-msg gc-msg-self">/,
    'a reply thread keeps the left-hand row');
  assert.doesNotMatch(inThread, /messages-message-end|gc-msg-end/);

  // A request's or a change's stream is a conversation: words in bubbles,
  // yours on the right without your face.
  const inStream = renderToHtml(createElement(MessageRow, { msg: { ...human('mine'), username: 'evan', mine: true }, surface: 'thread', stream: true }));
  assert.match(inStream, /class="messages-message group messages-message-bubble [^"]*messages-message-self/);
  assert.doesNotMatch(inStream, />E<\/span>/, 'no face beside your own bubble');
  assert.match(inStream, /<div class="messages-bubble" dir="auto"><div class="messages-markdown gc-msg-content"><p>mine<\/p><\/div><\/div>/);

  // A message you send straight after lines up under your words on the right.
  const mineGrouped = renderToHtml(createElement(MessageRow, { msg: { ...human('again'), username: 'evan', mine: true }, grouped: true }));
  assert.match(mineGrouped, /class="messages-message group messages-message-grouped [^"]*messages-message-end[^"]*gc-msg-end">/);
  assert.match(mineGrouped, /<time class="messages-message-gutter"/, 'its time in the gutter');

  const theirGrouped = renderToHtml(createElement(MessageRow, { msg: { ...human('again'), at: '2026-09-16T09:05:00Z' }, grouped: true }));
  assert.match(theirGrouped, /class="messages-message group messages-message-grouped [^"]*\bgc-msg">/, 'somebody else\'s continuation');
});

test('a continuation line drops the avatar and the name, and keeps its time in the gutter (#2783)', () => {
  const { MessageRow } = loadTsx(TRANSCRIPT);
  const html = renderToHtml(createElement(MessageRow, { msg: { ...human('again'), at: '2026-09-16T09:05:00Z' }, grouped: true }));
  assert.match(html, /^<article data-msg-id="\d+" data-username="alice" class="messages-message group messages-message-grouped /);
  assert.doesNotMatch(html, /aria-hidden="true" class="w-9/, 'no avatar');
  assert.doesNotMatch(html, /messages-message-author/, 'no name');
  assert.match(html, /<time class="messages-message-gutter" datetime="2026-09-16T09:05:00Z" title="[^"]+">[^<]+<\/time>/i, 'the time where the avatar would be');
  assert.match(html, /<p>again<\/p>/);
});

test('a grouped row\'s gutter is Messages\' own, sized with its avatar (#5165)', () => {
  // The topic thread's per-surface gutter widths went with the primitive's
  // row: the gutter is the shared row's, sized by Messages' rules for a
  // room's row and a conversation's bubble alike.
  const css = read('public/css/app.css');
  assert.doesNotMatch(css, /\.gc-msg\[data-grouped\] > \.gc-msg-gutter/);
  assert.match(css, /html:root \.messages-message\.messages-message-bubble > \.messages-message-gutter \{ flex: 0 0 44px; width: 44px; \}/);
});

test('consecutive messages from one person group; a gap, another person or a quote breaks the run (#2783)', () => {
  const at = (min) => `2026-09-16T09:${String(min).padStart(2, '0')}:00Z`;
  const row = (id, username, min, extra = {}) => ({ ...human(`m${id}`), id, username, at: at(min), ...extra });
  const messages = [
    row(1, 'alice', 0), row(2, 'alice', 1), row(3, 'alice', 3),
    row(4, 'bob', 4),
    row(5, 'bob', 30),
    row(6, 'bob', 31, { quote: { icon: '\u21A9', username: 'alice', excerpt: 'm1', source: 'message', href: null, targetId: 1 } }),
  ];
  const html = renderRows({ messages, lead: quietLead }, 'main');
  const grouped = [...html.matchAll(/data-msg-id="(\d+)"[^>]*class="messages-message group messages-message-grouped/g)].map((m) => Number(m[1]));
  assert.deepEqual(grouped, [2, 3], 'alice\'s second and third group under her first; bob after 26 minutes and a quoted reply do not');
});

test('the quiet card says "yet" only once history is exhausted, and asks only those who can post', () => {
  const html = renderComponent(QUIET, 'QuietCard', { exhausted: true, canPost: true, appName: 'Recipe App' });
  assert.match(html, /^<div class="gc-quiet [^"]*" data-quiet-chat="">/);
  assert.match(html, /Nobody has said anything here yet/);
  assert.match(html, /Say hi, ask a question, or share what you would like to see next in Recipe App\./);

  const lately = renderComponent(QUIET, 'QuietCard', { exhausted: false, canPost: true, appName: 'Recipe App' });
  assert.match(lately, /It has been quiet in here lately/);
  assert.doesNotMatch(lately, /Nobody has said/);

  const readOnly = renderComponent(QUIET, 'QuietCard', { exhausted: true, canPost: false, appName: 'Recipe App' });
  assert.doesNotMatch(readOnly, /Say hi/);
  assert.match(readOnly, /Messages from the people building Recipe App will show up here\./);

  // The app's name is user content and lands as text.
  const hostile = renderComponent(QUIET, 'QuietCard', { exhausted: true, canPost: true, appName: '<b>x</b>' });
  assert.ok(hostile.includes('&lt;b&gt;x&lt;/b&gt;') && !hostile.includes('<b>x</b>'));
});

test('no em dashes in the components\' copy', () => {
  for (const file of [EVENT, QUIET]) {
    const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
    assert.ok(!code.includes('—'), `${file}: user-facing strings carry no em dash`);
  }
});

// ── The transcript, end to end ────────────────────────────────────────

const renderRows = (view, source) => renderToHtml(createElement(loadTsx(TRANSCRIPT).TranscriptRows, { view, source }));

test('the general chat draws every event in order, hides the other notices, and ends with the quiet card', () => {
  const open = submitted('open');
  const messages = [
    submitted('settled'), notice('Issue #7 closed by group vote (1/1)'), merged(),
    submitted('settled'), notice('PR #9 reached the vote threshold but has 1 test failing'), merged(),
    open,
  ];
  const html = renderRows({ messages, lead: quietLead }, 'main');
  const events = [...html.matchAll(/class="flex gap-3 px-4 py-2 gc-event" data-msg-id="(\d+)" data-event="(\w+)"/g)];
  assert.deepEqual(events.map((m) => m[2]), ['submitted', 'merged', 'submitted', 'merged', 'submitted'], 'every event, none folded');
  assert.equal(events[4][1], String(open.id));
  assert.ok(html.indexOf('class="gc-quiet') > html.lastIndexOf('gc-event-box'), 'the card comes last');
  assert.doesNotMatch(html, /closed by group vote|reached the vote threshold|gc-msg-system|gc-activity/, 'a notice of another kind is not drawn at all, and nothing folds');
  assert.doesNotMatch(html, /gc-vote-card|data-vote-session/, 'no vote card anywhere in the general chat: its event rows open the page');
});

test('a message from a person sits among the events in the same grid, and dismisses the card', () => {
  const messages = [merged(), human('hello there'), merged()];
  const html = renderRows({ messages, lead: quietLead }, 'main');
  assert.match(html, /hello there/);
  assert.equal((html.match(/data-event="merged"/g) || []).length, 2);
  // The person is Messages' named row and the events are the chat's own
  // event rows, each with its sender's face, the words flat under the name.
  assert.equal((html.match(/class="messages-message group [^"]*\bgc-msg"/g) || []).length, 1);
  assert.equal((html.match(/rounded-full h-11 w-11 text-\[1\.0625rem\]" style="background-color:/g) || []).length, 2, 'the two events, each a person\'s round picture');
  assert.match(html, /<div class="messages-markdown gc-msg-content"><p>hello there<\/p>/);
  assert.doesNotMatch(html, /gc-quiet/, 'somebody has spoken');
});

test('the card needs the lead: a transcript published without `quiet` never draws it', () => {
  const html = renderRows({ messages: [merged(), merged()], lead: { earlier: false, placeholder: null } }, 'main');
  assert.doesNotMatch(html, /gc-quiet/);
  const nulled = renderRows({ messages: [], lead: { earlier: false, placeholder: null, quiet: null } }, 'main');
  assert.doesNotMatch(nulled, /gc-quiet/);
  const empty = renderRows({ messages: [], lead: quietLead }, 'main');
  assert.match(empty, /gc-quiet/, 'an empty general chat is the quietest of all');
  const onlyNotices = renderRows({ messages: [notice(), notice(), notice()], lead: quietLead }, 'main');
  assert.match(onlyNotices, /^<div class="gc-quiet/, 'a chat holding nothing the general chat draws is the card alone');
});

test('the thread transcript keeps every row, in the centred form, draws no event row and never the card', () => {
  const messages = [notice('one'), notice('two'), notice('three'), submitted('settled'), merged()];
  const html = renderRows({ messages, lead: quietLead }, 'thread');
  assert.doesNotMatch(html, /gc-quiet|gc-event|dev-card-icon|gc-bubble|flex-row-reverse/);
  for (const text of ['one', 'two', 'three']) assert.match(html, new RegExp(`>${text}<`));
  assert.match(html, /class="gc-msg-system gc-msg-vote" data-msg-id="\d+" data-vote-session="5" data-vote-pr="12"/, 'a vote row, carrying what refreshVoteControls reads back');
  // #6236: under it the vote card, not a module-filled host.
  assert.match(html, /<div class="gc-vote-card" role="group"/);
  assert.doesNotMatch(html, /data-vote-controls/);
});

// ── The module's half ─────────────────────────────────────────────────

function loadGroupChat(AppView, App) {
  const document = {
    createElement: () => ({ style: {}, set textContent(v) { this._t = v; }, get innerHTML() { return this._t || ''; } }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: { appendChild() {} },
  };
  const sandbox = {
    PlatformI18n: englishPlatformI18n(),
    location: { search: '', protocol: 'http:', host: 'localhost' },
    URLSearchParams,
    document,
    window: { matchMedia: () => ({ matches: false }) },
    navigator: {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    App: { user: { id: 1, username: 'alice' }, ...(App || {}) },
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON,
  };
  if (AppView) sandbox.AppView = AppView;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${gcJs}\nglobalThis.__M = { GroupChat };`, sandbox);
  return sandbox.__M.GroupChat;
}

// The module runs in a vm context, so its objects have another realm's
// prototype; spreading them makes a same-realm copy deepEqual can compare.
const plain = (o) => (o && typeof o === 'object'
  ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, plain(v)]))
  : o);

const promoted = { id: 5, status: 'promoted', pr_number: 12, my_vote: null };
const voteState = (pr) => ({
  bySession: pr ? { [String(pr.id)]: pr } : {},
  byPrNumber: pr && pr.pr_number != null ? { [String(pr.pr_number)]: pr } : {},
  majority: 1, activeUsers: 1,
});
const devIcons = {
  DEV_CARD_ICONS: { proposal: ['tint-proposal', 'M14 10h4'], done: ['tint-done', 'M5 13l4 4L19 7'], issue: ['tint-issue', 'M0 0'] },
  _devCardIcon(type, opts) {
    const [tint, d] = this.DEV_CARD_ICONS[type] || this.DEV_CARD_ICONS.issue;
    return { tint, path: d, small: opts && opts.small ? true : undefined, pulse: undefined, title: undefined };
  },
};

test('_proposalEvent: the server\'s two merge wordings and every vote row are events; nothing else is', () => {
  const gc = loadGroupChat();
  assert.deepEqual(
    plain(gc._proposalEvent({ content: 'evan promoted PR #12: Custom tier colors for voting', metadata: { vote: { sessionId: 5, prNumber: 12 } } }, 'vote')),
    { type: 'submitted', sessionId: '5', prNumber: '12', title: 'Custom tier colors', actor: 'evan', force: false, votes: '' },
  );
  assert.deepEqual(
    plain(gc._proposalEvent({ content: 'snait imported PR #2359: Show hosted assets (#2319) for voting' }, 'vote')),
    { type: 'submitted', sessionId: '', prNumber: '2359', title: 'Show hosted assets (#2319)', actor: 'snait', force: false, votes: '' },
  );
  assert.equal(gc._proposalEvent({ content: 'admin promoted PR #12 for a vote' }, 'vote').title, '', 'the older wording, no title');
  const odd = gc._proposalEvent({ content: 'Platform maintenance: "Bump" opened PR #77. Needs 2/3 votes to land.' }, 'vote');
  assert.equal(odd.type, 'submitted');
  assert.equal(odd.prNumber, '77', 'every vote row is a submission; the number comes from _voteRef then');
  assert.deepEqual(
    plain(gc._proposalEvent({ content: 'Custom tier colors is live (PR #12). Thanks to everyone who voted (2/3 votes)' }, 'system')),
    { type: 'merged', sessionId: '', prNumber: '12', title: 'Custom tier colors', actor: '', force: false, votes: '2/3' },
  );
  assert.deepEqual(
    plain(gc._proposalEvent({ content: 'PR #12 is live. Thanks to everyone who voted (1/1 votes)' }, 'system')),
    { type: 'merged', sessionId: '', prNumber: '12', title: '', actor: '', force: false, votes: '1/1' },
  );
  assert.deepEqual(
    plain(gc._proposalEvent({ content: 'PR #2355: Fix Dev chat mobile layout force-merged by admin dfk (0/2 votes at the time)' }, 'system')),
    { type: 'merged', sessionId: '', prNumber: '2355', title: 'Fix Dev chat mobile layout', actor: 'dfk', force: true, votes: '0/2' },
  );
  for (const text of [
    'Issue #2307 closed by admin override (dfk)',
    // 15 Dec 2026: and as it is written from then on.
    'Request #2307 closed by admin override (dfk)',
    'PR #2334: Turn off the check reached the vote threshold but has 1 test failing. Merge is blocked until checks pass.',
    'cyrcle_0 withdrew PR #2348: The asset-route check skips the platform’s own app',
    'main’s unit suite is green again after PR #2356 merged (0f390ac). Merges resume.',
    'PR #12 is now synced with main and conflict-free. It needs 1/2 yes votes needed to merge.',
  ]) {
    assert.equal(gc._proposalEvent({ content: text }, 'system'), null, `not an event: ${text}`);
  }
  assert.equal(gc._proposalEvent({ content: 'Custom tier colors is live (PR #12). Thanks to everyone who voted (2/3 votes)' }, 'message'), null, 'a person quoting the wording is a message');
});

test('_messageView carries the event with its sender, the board\'s glyph, the link and the phase; other rows carry none', () => {
  const voteRow = {
    id: 9, msg_type: 'vote', content: 'evan promoted PR #12: Custom tier colors for voting',
    metadata: { vote: { sessionId: 5, prNumber: 12 } }, created_at: '2026-09-16T09:05:00.000Z',
  };
  const warm = loadGroupChat({ ...devIcons, voteState: voteState(promoted), appData: { slug: 'recipe-app', name: 'Recipe App' } });
  const v = warm._messageView(voteRow);
  assert.equal(v.votePhase, 'open');
  assert.deepEqual(plain(v.event), {
    type: 'submitted', sessionId: '5', prNumber: '12', title: 'Custom tier colors', actor: 'evan', sender: 'evan', mine: false, force: false, votes: '',
    icon: { tint: 'tint-proposal', path: 'M14 10h4', small: true, pulse: undefined, title: undefined },
  });
  const ownRow = { ...voteRow, id: 14, content: 'alice promoted PR #12: Custom tier colors for voting' };
  assert.equal(warm._messageView(ownRow).event.mine, true, 'the viewer (alice) proposed it: theirs');
  assert.equal(warm._messageView(ownRow).event.sender, 'alice');
  assert.equal(v.eventHref, '/app/recipe-app/dev/proposals/5', 'the session id from the tag, the slug from the app');
  assert.equal(v.voteRef.sessionId, '5', 'the thread\'s controls host keeps its pair');
  assert.ok(!('live' in v), 'no live flag: nothing folds any more');

  // App._appUrl builds the link when app.js is present.
  const routed = loadGroupChat(
    { ...devIcons, voteState: voteState(promoted), appData: { slug: 'recipe-app' } },
    { _appUrl: (slug, tab, ref, sub) => `built:${slug}:${tab}:${ref.kind}:${ref.id}:${sub}` },
  );
  assert.equal(routed._messageView(voteRow).eventHref, 'built:recipe-app:dev:proposal:5:topic');

  const mergedRow = { id: 10, msg_type: 'system', content: 'Custom tier colors is live (PR #12). Thanks to everyone who voted (2/3 votes)' };
  const m = warm._messageView(mergedRow);
  assert.equal(m.event.type, 'merged');
  assert.equal(m.event.sender, 'Recipe App', 'a merge the vote decided is announced by the app');
  assert.equal(m.event.icon.tint, 'tint-done', 'the done tick once merged');
  assert.ok(!('votePhase' in m), 'a merge has no vote phase: it is settled by definition');
  const forcedRow = { id: 13, msg_type: 'system', content: 'PR #12: Custom tier colors force-merged by admin dfk (0/2 votes at the time)' };
  assert.equal(warm._messageView(forcedRow).event.sender, 'dfk', 'a force-merge is the admin\'s');
  assert.equal(m.event.mine, false, 'a merge the vote decided is nobody\'s');
  // The session behind an older merge comes from the merged list, once it has loaded.
  const withMerged = loadGroupChat({ ...devIcons, voteState: voteState(null), appData: { slug: 'recipe-app' }, _merged: [{ id: 5, pr_number: 12, status: 'merged' }] });
  assert.equal(withMerged._messageView(mergedRow).eventHref, '/app/recipe-app/dev/proposals/5');
  const unknownMerge = loadGroupChat({ ...devIcons, voteState: voteState(null), appData: { slug: 'recipe-app' } });
  assert.equal(unknownMerge._messageView(mergedRow).eventHref, null, 'and is null until then');
  assert.equal(unknownMerge._messageView(mergedRow).event.sender, 'System', 'no app name to hand: the transcript\'s old fallback');

  const cold = loadGroupChat();
  assert.equal(cold._messageView(voteRow).event.icon, null, 'no glyph without app-view.js');
  assert.equal(cold._messageView(voteRow).eventHref, null, 'no link without an app');
  assert.equal(cold._messageView({ id: 11, msg_type: 'system', content: 'Issue #7 closed by group vote (1/1)' }).event, null);
  assert.equal(cold._messageView({ id: 12, msg_type: 'message', username: 'bob', content: 'PR #12 is live. Thanks to everyone who voted (1/1 votes)' }).event, null);
});

test('_votePhase: unknown until the snapshot lands, open while promoted, settled otherwise', () => {
  const gc = loadGroupChat();
  assert.equal(gc._votePhase(promoted), 'unknown', 'no AppView at all');
  const cold = loadGroupChat({ voteState: null });
  assert.equal(cold._votePhase(promoted), 'unknown', 'AppView without a snapshot yet');
  const warm = loadGroupChat({ voteState: voteState(promoted) });
  assert.equal(warm._votePhase(promoted), 'open');
  assert.equal(warm._votePhase({ ...promoted, status: 'merging' }), 'settled');
  assert.equal(warm._votePhase({ ...promoted, status: 'merged' }), 'settled');
  assert.equal(warm._votePhase({ status: 'merged', pr_number: 12, _settled: true }), 'settled', 'a recently-merged row');
  assert.equal(warm._votePhase(null), 'settled', 'gone from the votable set: a plain activity line by now');
});

test('refreshVoteControls patches the phase with the tint on hosts, and the phase and link on event rows; render() supplies the quiet lead', () => {
  const refresh = stripped.match(/refreshVoteControls\(\) \{([\s\S]*?)\n {2}\},/);
  assert.ok(refresh, 'refreshVoteControls() found');
  // #6236: on a vote row the phase and the tint ride in the one patch with
  // the card's facts (`vote`), after the row is read, never written.
  assert.match(refresh[1], /patch\.votePhase = GroupChat\._votePhase\(pr\);/);
  assert.match(refresh[1], /patch\.voteRowClass = GroupChat\._rowVoteClass\(pr\);/);
  assert.match(refresh[1], /const patch = \{ vote: GroupChat\._voteView\(pr\) \};/);
  assert.doesNotMatch(refresh[1], /innerHTML|classList\.(add|remove|toggle)/);
  assert.match(refresh[1], /querySelectorAll\('#gc-messages \.gc-event\[data-msg-id\]'\)/);
  assert.match(refresh[1], /eventHref: GroupChat\._eventHref\(sid, pr\)/);
  assert.match(refresh[1], /if \(el\.dataset\.event === 'submitted'\) patch\.votePhase = GroupChat\._votePhase\(pr\);/);
  // The row carries what that loop reads back.
  const html = renderComponent(EVENT, 'EventRow', { msg: submitted('open') });
  assert.match(html, /data-session-id="5" data-pr-number="12"/);

  const render = stripped.match(/\n {2}render\((?:opts)?\) \{([\s\S]*?)\n {2}\},/);
  assert.ok(render, 'render() found');
  assert.match(render[1], /publishTranscript\(\s*GroupChat\.messages\.map\(GroupChat\._messageView\),\s*'main',/);
  assert.match(render[1], /exhausted: !GroupChat\.hasMore/);
  assert.match(render[1], /canPost: !GroupChat\._readOnly\(\)/);
  // THE MOUNTING CALLER'S APP, not AppView's (#2718 review). This read went
  // straight to AppView.appData, which is the app view's own state — correct
  // while that screen was the only surface mounting this module, and wrong
  // once the Messages screen mounts a discussion for an app the app view has
  // not opened. `_appName()` prefers what mount() was told and falls back to
  // AppView, so the app view's path is unchanged.
  assert.match(render[1], /appName: GroupChat\._appName\(\)/);

  const append = stripped.match(/\n {2}appendMessage\(msg\) \{([\s\S]*?)\n {2}\},/);
  assert.ok(append, 'appendMessage() found');
  assert.match(append[1], /appendTranscriptMessage\(GroupChat\._messageView\(msg\)\)/, 'a live row is a row like any other');
});

// ── The fixture and the declared checks ───────────────────────────────

test('the quiet fixture app has a channel nobody has spoken in and one open vote whose line is in its own thread; the checks read exactly them', () => {
  const migrate = read('src/db/migrate.js');
  assert.match(migrate, /await seedStagingQuietDiscussion\(pool\);/);
  const seed = migrate.match(/async function seedStagingQuietDiscussion\(pool\) \{([\s\S]*?)\n\}\n/);
  assert.ok(seed, 'seedStagingQuietDiscussion defined');
  assert.match(seed[1], /USERNODE_ENV !== 'staging'\) return;/, 'a no-op outside staging');
  assert.match(seed[1], /'staging-demo-quiet'/);
  assert.match(seed[1], /'staging-demo-quiet-builder'/);
  assert.match(seed[1], /ON CONFLICT DO NOTHING/);
  const gc = loadGroupChat();
  // A channel carries no activity (ws.sendSystemMessage): the one line the
  // fixture writes is the open proposal's, in that proposal's thread, under
  // an id none of the old channel lines had.
  const rows = [...seed[1].matchAll(/\((9001\d\d), 900110, NULL,\s*'((?:[^']|'')*)',\s*'(vote|system|message)', '([^']*)', '(session)', (\d+)/g)]
    .map(([, id, content, type, meta, threadType, ref]) => ({ id, content: content.replace(/''/g, "'"), type, meta, threadType, ref }));
  assert.deepEqual(rows.map((r) => [r.id, r.threadType, r.ref]), [['900118', 'session', '900110']]);
  assert.doesNotMatch(seed[1], /\(90011[1-7], 900110, NULL/, 'none of the channel lines it used to seed');
  const event = gc._threadEvent({ content: rows[0].content, metadata: JSON.parse(rows[0].meta) }, rows[0].type);
  assert.equal(event.type, 'submitted');
  assert.equal(event.actor, 'staging-demo-quiet-builder');
  assert.equal(event.here, true, 'on its own page, the row is no door');
  assert.match(seed[1], /INSERT INTO chat_sessions[\s\S]*?VALUES \(900110, 900110, 900110, [^)]*'promoted'/);

  const dapp = JSON.parse(read('dapp.json'));
  const checks = dapp.tests.filter((t) => /staging-demo-quiet/.test(t.path));
  assert.equal(checks.length, 3);
  assert.ok(!dapp.tests.some((t) => /activity-open|gc-activity/.test(`${t.path} ${t.expectSelector}`)), 'no digest anywhere in the manifest');
  const visual = checks.find((t) => t.visual);
  assert.ok(visual && visual.id === 'group-chat.proposal-event');
  // 12 Dec 2026 (stage 4b of one thread host): the change's own address,
  // which opens it in its project's Workshop, drawn in this document.
  assert.equal(visual.path, '/?demo=1#app/staging-demo-quiet/dev/proposals/900110');
  assert.ok(visual.impact.includes('frontend/src/features/group-chat/**'));
  assert.ok(visual.impact.includes('src/db/migrate.js'), 'the fixture is part of what the shot shows');
  // One selector asserting the whole row, not an OR of two halves. The
  // header line is the row primitive's markup (chat.tsx `ChatMessageRow`):
  // the name and the stamp each sit in their OWN wrapper span, so the sender
  // and `.gc-msg-time` are cousins, never siblings. On its own page the box
  // is a div, not a door: the proposal is the page.
  // #4455: on a change's own page the row is one quiet line in its stream,
  // naming who asked, with its stamp.
  assert.match(visual.expectSelector, /^#gc-thread-messages\[data-language="change"\] \.dev-request-event\[data-change-event="submitted"\]\[data-msg-id="900118"\] > \.dev-request-event-text > b \+ \.dev-request-event-time\[title\]$/);
  assert.ok(visual.expectSelector.length <= 256, 'app-manifest.js truncates a longer selector, silently breaking it');
  assert.equal(visual.expectText, 'staging-demo-quiet-builder asked for approval');
  // The channel is the Discussion (26 Nov 2026), in the project and by its
  // old Messages address: it says nothing was posted, and nothing else, no
  // event row and no message beside it. Both addresses open the Hub's own
  // card since the separate Discussion page went (6 Dec 2026).
  const quiet = checks.filter((t) => /staging-demo-quiet/.test(t.path) && /\[data-ws-discussion-empty\]$/.test(t.expectSelector));
  assert.deepEqual(quiet.map((t) => t.path), ['/app/staging-demo-quiet/dev/chat', '/#messages/app/staging-demo-quiet']);
  for (const t of quiet) {
    assert.equal(t.expectText, 'Nothing posted yet');
    assert.match(t.expectSelector, /\[data-ws-hub-discussion="full"\]:not\(:has\(\[data-ws-discussion-message\], \.gc-event\)\) \[data-ws-discussion-empty\]$/);
  }
});

test('every class in the components is a complete literal, so Tailwind compiles it', () => {
  for (const file of [EVENT, QUIET]) {
    const src = read(file);
    assert.doesNotMatch(src, /className=\{`/, `${file}: no template-literal class names`);
    for (const [, a, b] of src.matchAll(/className: '([^']+)'|className="([^"]+)"/g)) {
      for (const token of String(a || b || '').split(/\s+/)) {
        assert.doesNotMatch(token, /\$\{|\bgray-|\bindigo-/, `${file}: ${token}`);
      }
    }
  }
});

// ── #3411: a vote line that no longer counts says so ──────────────────
//
// The line is posted when the vote is cast and stays; the tally counts only
// votes on the current version. Once the proposal changed, the page read
// "Voted yes" beside "Yes 0". The roster the page already loads names the
// people whose vote is from an earlier version, and their lines say so.

const voteRow = (over) => row({
  kind: 'vote', systemText: 'bob voted yes on PR #12: Custom tier colors',
  voteRef: { sessionId: '5', prNumber: '12' },
  event: { type: 'vote', vote: 'yes', reason: '', here: true, sessionId: '5', prNumber: '12', title: '', actor: 'bob', sender: 'bob', mine: false, force: false, votes: '', icon: null },
  ...(over || {}),
});

test('a vote on an earlier version is marked "not counted"; a current one is not', () => {
  const { eventText, eventTail } = loadTsx(EVENT);
  const earlier = voteRow({ event: { ...voteRow().event, earlier: true } });
  assert.equal(eventText(earlier), 'Voted yes', 'the act itself is unchanged');
  assert.equal(eventTail(earlier), '· on an earlier version, not counted');
  const html = renderComponent(EVENT, 'EventRow', { msg: earlier });
  assert.match(html, /data-vote="yes" data-earlier="1"/);
  assert.match(html, /<span class="gc-event-text">Voted yes<span class="gc-event-tail"> · on an earlier version, not counted<\/span><\/span>/);

  const current = voteRow();
  assert.equal(eventTail(current), '');
  const plainHtml = renderComponent(EVENT, 'EventRow', { msg: current });
  assert.doesNotMatch(plainHtml, /data-earlier|not counted|gc-event-tail/);
  assert.match(plainHtml, /<span class="gc-event-text">Voted yes<\/span>/);
});

test('the Discussion reads who voted on an earlier version from the roster the page already loaded', () => {
  const roster = { phase: 'ready', earlierVoters: ['bob'] };
  const gc = loadGroupChat({ _voteRoster: { 5: roster }, voteState: voteState(promoted) });
  const meta = { vote: { sessionId: 5 } };
  const bob = gc._threadEvent({ content: 'bob voted yes on PR #12: Custom tier colors', metadata: meta }, 'vote');
  assert.equal(bob.type, 'vote');
  assert.equal(bob.earlier, true, 'bob\'s only vote is from before the change');
  // alice re-cast on the current version, so she is not on the roster's
  // earlier list and no line of hers is marked, even her older one.
  const alice = gc._threadEvent({ content: 'alice voted no: “needs a test”', metadata: meta }, 'vote');
  assert.equal(alice.earlier, false);
  assert.equal(alice.reason, 'needs a test');

  // A line from before the metadata tag resolves through the open thread.
  gc.activeThread = { type: 'session', ref: 5, language: 'chat' };
  assert.equal(gc._threadEvent({ content: 'bob voted yes on PR #12' }, 'vote').earlier, true);
  // Before the roster answers, nothing is marked.
  const bare = loadGroupChat({ _voteRoster: {}, voteState: voteState(promoted) });
  assert.equal(bare._threadEvent({ content: 'bob voted yes on PR #12', metadata: meta }, 'vote').earlier, false);

  // The roster keeps the names, and repaints the open thread when they move.
  const av = read('public/js/app-view.js');
  assert.match(av, /earlierVoters: \[\.\.\.earlierYes, \.\.\.earlierNo\],/);
  assert.match(av, /before !== \(view\.earlierVoters \|\| \[\]\)\.join\('\\n'\)\)\s*\{\s*GroupChat\.renderThread\(\);/);
});

// ── #4238: Homeroom bot's first-version line ──────────────────────────

test('#4238: the bot\'s first-version message draws its Open button, and leaves the quiet card', () => {
  const openApp = { label: 'Open Page Turners', target: '#app/page-turners/app' };
  const bot = human('I\'ve made the first version of Page Turners! Let me know if you need anything else.');
  const messages = [{ ...bot, username: 'homeroom_bot', openApp }];
  const html = renderRows({ messages, lead: quietLead }, 'main');
  assert.match(html, /data-gc-open-app=""[^>]*>Open Page Turners<\/button>/);
  assert.match(html, /gc-quiet/, 'the bot is not a person speaking: the card still asks people in');
  assert.doesNotMatch(renderRows({ messages: [human('hi')], lead: quietLead }, 'main'), /data-gc-open-app/, 'no button on a person\'s message');

  const gc = loadGroupChat();
  const action = { id: 'open_app', label: 'Open Page Turners', style: 'primary', type: 'open', target: '#app/page-turners/app' };
  const row = { id: 30, msg_type: 'message', username: 'homeroom_bot', content: 'I\'ve made the first version of Page Turners!' };
  assert.deepEqual(JSON.parse(JSON.stringify(gc._messageView({ ...row, metadata: { kind: 'first_version', actions: [action] } }).openApp)), openApp);
  assert.equal(gc._messageView({ ...row, metadata: { actions: [action] } }).openApp, null, 'only the first-version line');
  assert.equal(gc._messageView({ ...row, metadata: { kind: 'first_version', actions: [{ ...action, target: 'https://elsewhere.test' }] } }).openApp, null, 'only a way into the platform');
  assert.equal(gc._messageView({ ...row, thread_type: 'issue', thread_ref: 4, metadata: { kind: 'first_version', actions: [action] } }).openApp, null, 'the channel only');
});

// #7216: a No's reason handed to Homeroom bot is the voter's own reply, and
// the vote row names it so a request's page can join the two into one line.
test('#7216: a vote row reads the reply that carried its reason, and null when it names none', () => {
  const gc = loadGroupChat();
  const vote = gc._threadEvent({
    content: 'evan voted no on PR #7213: Tidy the request rows',
    metadata: { vote: { sessionId: 7213, prNumber: 7213, reason: null, reasonMessageId: 501 } },
  }, 'vote');
  assert.equal(vote.type, 'vote');
  assert.equal(vote.reason, '', 'the row itself carries no reason');
  assert.equal(vote.reasonMessageId, 501, 'the reply it points at');
  // An older row, or one not handed over, has no reply to name.
  assert.equal(gc._threadEvent({ content: 'evan voted no on PR #7213', metadata: { vote: { sessionId: 7213 } } }, 'vote').reasonMessageId, null);
  assert.equal(gc._threadEvent({ content: 'evan voted no on PR #7213' }, 'vote').reasonMessageId, null);
});
