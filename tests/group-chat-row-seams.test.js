// The two contracts a group chat row hands back to public/js/group-chat.js:
// the pair a row about a change carries (which `refreshVoteControls` reads
// to patch the row's model) and the quoted-reply block.
//
// ── Why this file is new ──────────────────────────────────────────────
//
// Both are places where the React row and the module have to agree on an
// attribute, and both were silently wrong after the transcript's conversion:
//
//   * The vote row rendered `<span data-gc-vote-controls="5">` — but
//     `refreshVoteControls` selected `[data-vote-controls]` and read
//     `data-session-id` / `data-pr-number` off the element it found. The
//     selector matched nothing, so every vote row showed a plain activity
//     line with no tally pill and no Yes/No pair. (#6236 retired that
//     module-filled host altogether: the row renders `data-vote-session` /
//     `data-vote-pr`, the module patches the MODEL, and the card is React's.)
//   * The quoted reply rendered `ThreadReplySummary` — the widget language's
//     "N replies" control for a THREAD — so it read "1 reply alice", lost the
//     snippet and the source icon, and carried none of the `data-quote-*`
//     attributes `_handleQuotedClick` dispatches on. Its onClick called a
//     `scrollToMessage` that is not a method of the module.
//
// An attribute contract is exactly the kind of thing a renderer swap breaks
// without breaking anything that was being watched, so it gets watched here:
// the module's selectors are read out of group-chat.js and matched against
// what the component actually renders.
//
// Run with: node --test tests/group-chat-row-seams.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const { loadTsx, renderComponent } = require('./lib/render-tsx');

const TRANSCRIPT = 'frontend/src/features/group-chat/transcript.tsx';
const gcJs = read('public/js/group-chat.js');
const stripped = gcJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

const base = {
  id: 5, kind: 'system', username: '', time: '', bodyHtml: '', systemText: 'admin promoted PR #12 for a vote',
  mine: false, editedTitle: null, unread: false, bookmarked: false, canEdit: false, flash: false,
  showEdit: false, showBookmark: true, showReact: true, quote: null, reactions: [],
  attachments: [], voteRowClass: '', voteRef: null, specShare: null,
};

const syncNotice = 'PR #12 is now synced with main and conflict-free. It needs 1/2 yes votes needed to merge.';

test('#1926: persisted and live conflict notices use the system row and fold together', () => {
  const gc = loadGroupChat();
  const { foldRepeats } = loadTsx(TRANSCRIPT);
  const rows = [
    { id: 1, msg_type: 'conflict', content: syncNotice },
    { id: 2, msg_type: 'conflict', content: syncNotice },
    { id: 3, msgType: 'conflict', content: syncNotice },
  ].map((row) => gc._messageView(row));
  assert.ok(rows.every((row) => row.kind === 'system' && !row.showEdit));
  const folded = foldRepeats(rows);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].id, 3, 'the latest notice owns the visible row');
  assert.equal(folded[0].repeat, 3);
  assert.equal(rows.length, 3, 'raw history stays intact for pagination');
  assert.ok(rows.every((row) => row.repeat === undefined), 'folding does not mutate stored rows');
  const html = renderComponent(TRANSCRIPT, 'SystemRow', { msg: folded[0] });
  assert.match(html, /×3/);
  assert.equal(html.split(syncNotice).length - 1, 1);
});

test('#1926: changed status, human replies and votes separate repeat runs', () => {
  const gc = loadGroupChat();
  const { foldRepeats } = loadTsx(TRANSCRIPT);
  for (const middle of [
    { msg_type: 'conflict', content: 'PR #12 still conflicts with main.' },
    { msg_type: 'conflict', content: syncNotice.replace('1/2', '2/2') },
    { msg_type: 'message', username: 'alice', content: syncNotice },
    { msg_type: 'vote', content: syncNotice },
  ]) {
    const rows = [
      { id: 1, msg_type: 'conflict', content: syncNotice },
      { id: 2, ...middle },
      { id: 3, msg_type: 'conflict', content: syncNotice },
    ].map((row) => gc._messageView(row));
    assert.equal(foldRepeats(rows).length, 3);
  }
  const human = [1, 2].map((id) => gc._messageView({ id, msg_type: 'message', content: syncNotice }));
  assert.equal(foldRepeats(human).length, 2, 'identical human replies never fold');
});

test('#1926: folding updates after earlier history or a live notice joins the run', () => {
  const gc = loadGroupChat();
  const { foldRepeats } = loadTsx(TRANSCRIPT);
  const row = (id) => gc._messageView({ id, msg_type: 'conflict', content: syncNotice });
  const history = [row(2), row(3)];
  assert.equal(foldRepeats(history)[0].repeat, 2);
  history.unshift(row(1));
  assert.equal(foldRepeats(history)[0].repeat, 3);
  history.push(row(4));
  assert.equal(foldRepeats(history)[0].repeat, 4);
  assert.equal(foldRepeats(history)[0].id, 4);
});

// ── A row about a change ──────────────────────────────────────────────
//
// #6236: the vote-controls host is gone. A vote row, or a message whose
// metadata names the proposal, renders the pair it is about as
// `data-vote-session` / `data-vote-pr`, and `refreshVoteControls` READS
// those to resolve the row against AppView.voteState and patch the MODEL
// (`vote`, plus a vote row's tint and phase). The card itself is React's
// (features/group-chat/vote-card.tsx, tests/vote-row-card.test.js).

test('a vote row carries exactly what refreshVoteControls selects and reads, and no host', () => {
  const html = renderComponent(TRANSCRIPT, 'SystemRow', {
    msg: { ...base, kind: 'vote', voteRef: { sessionId: '9000401', prNumber: '12' } },
  });
  // Read the selector out of the module rather than restating it, so a change
  // at either end has to be a change at both.
  const selector = stripped.match(/document\.querySelectorAll\('([^']*data-vote-session[^']*)'\)/);
  assert.ok(selector, 'located the refresh selector');
  assert.match(selector[1], /#gc-messages \[data-vote-session\]\[data-msg-id\]/);
  assert.match(selector[1], /#gc-thread-messages \[data-vote-session\]\[data-msg-id\]/);

  assert.match(html, /class="gc-msg-system gc-msg-vote[^"]*" data-msg-id="5" data-vote-session="9000401" data-vote-pr="12"/);
  // The attributes it reads back, named in the module, present on the row.
  assert.match(stripped, /el\.dataset\.voteSession/);
  assert.match(stripped, /el\.dataset\.votePr/);
  assert.match(stripped, /el\.dataset\.msgId/);
  // No module-filled host anywhere in the row, and nothing to fill one with.
  assert.doesNotMatch(html, /data-vote-controls|gc-vote-inline/);
  assert.doesNotMatch(stripped, /data-vote-controls|_voteInnerHtml|voteButtonsHtml/);
  // The card is there instead.
  assert.match(html, /<div class="gc-vote-card" role="group"/);
});

test('the pair is rendered for rows about a change and nothing else', () => {
  const plain = renderComponent(TRANSCRIPT, 'SystemRow', { msg: base });
  assert.ok(!plain.includes('data-vote-session'), 'an ordinary system row carries none');
  assert.ok(!plain.includes('gc-vote-card'));
  // A vote row whose ref could not be derived draws no card either — the same
  // "nothing to resolve, fall back to a plain activity line" the module has.
  const unrefd = renderComponent(TRANSCRIPT, 'SystemRow', { msg: { ...base, kind: 'vote' } });
  assert.ok(!unrefd.includes('data-vote-session'));
  assert.ok(!unrefd.includes('gc-vote-card'));
});

test('the module derives the ref from metadata, then from the row text', () => {
  const GroupChat = loadGroupChat();
  const view = (msg) => JSON.parse(JSON.stringify(GroupChat._messageView(msg)));
  const tagged = view({
    id: 5, userId: 2, username: 'admin', content: 'admin promoted PR #12 for a vote',
    msgType: 'vote', createdAt: '2026-07-20T12:00:00.000Z',
    metadata: { vote: { sessionId: 9000401 } },
  });
  assert.equal(tagged.kind, 'vote');
  assert.deepEqual(tagged.voteRef, { sessionId: '9000401', prNumber: '12' });
  assert.equal(tagged.vote, null, 'no snapshot yet: the facts come with refreshVoteControls');

  // Older rows predate the metadata tag and carry only the parsed number.
  const parsed = view({
    id: 6, userId: 2, username: 'admin', content: 'admin promoted PR #7 for a vote',
    msgType: 'vote', createdAt: '2026-07-20T12:00:00.000Z', metadata: {},
  });
  assert.deepEqual(parsed.voteRef, { sessionId: '', prNumber: '7' });

  // #6322: a vote on closing a request names no change, so there is no card.
  const closeVote = view({
    id: 8, userId: 2, username: 'snait', content: 'snait voted up on close proposal for issue #436',
    msgType: 'vote', createdAt: '2026-07-20T12:00:00.000Z', metadata: {},
  });
  assert.equal(closeVote.kind, 'vote');
  assert.equal(closeVote.voteRef, null, 'nothing for the card to name or open');

  const chat = view({
    id: 7, userId: 2, username: 'bob', content: 'hi',
    msgType: 'message', createdAt: '2026-07-20T12:00:00.000Z',
  });
  assert.equal(chat.voteRef, null, 'ordinary rows carry none');
  assert.ok(!('vote' in chat), 'and no facts key at all');
});

test('the tint and the facts go through the model, and nothing is written to the row', () => {
  const refresh = stripped.match(/refreshVoteControls\(\) \{([\s\S]*?)\n {2}\},/);
  assert.ok(refresh, 'refreshVoteControls() found');
  // Nothing is written onto a row the transcript renders.
  assert.doesNotMatch(refresh[1], /innerHTML|classList\.(add|remove|toggle)|setAttribute/,
    'no node React renders is written');
  // The facts are patched on every row about a change; the tint and the
  // phase only on a vote row (a bot's post is a message row).
  assert.match(refresh[1], /const patch = \{ vote: GroupChat\._voteView\(pr\) \};/);
  assert.match(refresh[1], /if \(el\.classList\.contains\('gc-msg-vote'\)\) \{\s*patch\.voteRowClass = GroupChat\._rowVoteClass\(pr\);\s*patch\.votePhase = GroupChat\._votePhase\(pr\);\s*\}/);
  assert.match(refresh[1], /patchTranscriptMessage\(id, patch\)/);
  // And the component renders that class.
  const html = renderComponent(TRANSCRIPT, 'SystemRow', {
    msg: { ...base, kind: 'vote', voteRowClass: 'gc-vote-voted', voteRef: { sessionId: '1', prNumber: '' } },
  });
  assert.match(html, /class="gc-msg-system gc-msg-vote gc-vote-voted"/);
});

// #6109: the facts on a vote card follow other people's votes. The burst's
// read (public/js/app.js _flushLiveRefresh) calls AppView.loadVoteState,
// which rewrites AppView.voteState and calls refreshVoteControls — so the
// count on a row already on screen changes in place, through the model.
function loadVoteModules(rows, patches) {
  const sandbox = {
    PlatformI18n: englishPlatformI18n(),
    console,
    relTime: () => 'just now',
    escapeHtml: (s) => String(s == null ? '' : s),
    escapeAttr: (s) => String(s == null ? '' : s),
    App: { user: { id: 42, username: 'alice' }, currentApp: 'demo', currentTab: 'messages' },
    Kudos: { renderButton: () => '', attach: () => {} },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      // refreshVoteControls' own selector, answered with the rows on screen.
      querySelectorAll: (sel) => (String(sel).includes('data-vote-session') ? rows : []),
      addEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    alert() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    location: { search: '', hash: '', href: 'http://localhost/' },
    URLSearchParams,
    PlatformUI: { toast() {} },
    navigator: {},
  };
  sandbox.window = sandbox;
  sandbox.window.matchMedia = () => ({ matches: false });
  // The React API the module patches the model through.
  sandbox.window.UsernodeReact = { groupChat: { patchTranscriptMessage: (id, patch) => patches.push({ id, patch }) } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${read('public/js/app-view.js')}\n${gcJs}\n;globalThis.__M = { AppView, GroupChat };`,
    sandbox,
  );
  return sandbox.__M;
}

/** A row as the transcript renders it: a vote row (`.gc-msg-vote`) or the bot's message row. */
const rowOnScreen = (msgId, { vote = true, sessionId = '9000401', pr = '12' } = {}) => ({
  dataset: { msgId: String(msgId), voteSession: sessionId, votePr: pr },
  classList: { contains: (c) => vote && c === 'gc-msg-vote' },
  // What the old host had, and what must never be written now.
  set innerHTML(v) { throw new Error('refreshVoteControls wrote innerHTML onto a React row'); },
});

test('a new vote snapshot patches the facts onto the same row, without remounting', () => {
  const patches = [];
  const { AppView, GroupChat } = loadVoteModules([rowOnScreen(7), rowOnScreen(8, { vote: false })], patches);
  let mounts = 0;
  GroupChat.mountThread = () => { mounts += 1; };
  const snapshot = (yes) => ({
    bySession: {
      9000401: {
        id: 9000401, pr_number: 12, pr_title: 'Dark mode', status: 'promoted', yes_count: yes, no_count: 0, my_vote: null,
        check_state: 'passing', staging_url: 'https://stg.example.test',
      },
    },
    byPrNumber: {},
    majority: 3,
    activeUsers: 3,
  });
  AppView._merged = [];
  AppView.voteState = snapshot(1);
  GroupChat.refreshVoteControls();
  assert.equal(patches.length, 2, 'both rows about the change are patched');
  const [voteRow, botRow] = patches;
  assert.equal(voteRow.id, 7);
  // Through JSON: the module's objects come from the vm context, whose
  // Object is not this one's, and strict deep equality compares prototypes.
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(voteRow.patch.vote), {
    sessionId: 9000401, number: 12, title: 'Dark mode', status: 'promoted', yes: 1, needed: 3,
    needsOtherMember: false, myVote: null, checks: 'passing', preview: { kind: 'live', url: 'https://stg.example.test' },
  });
  assert.equal(voteRow.patch.voteRowClass, 'gc-vote-unvoted', 'a vote row gets its tint');
  assert.equal(voteRow.patch.votePhase, 'open');
  assert.deepEqual(Object.keys(botRow.patch), ['vote'], 'a message row gets the facts alone');

  patches.length = 0;
  AppView.voteState = snapshot(2);
  GroupChat.refreshVoteControls();
  assert.equal(patches[0].patch.vote.yes, 2, 'and the next snapshot carries the other member\'s vote');
  assert.equal(mounts, 0, 'the thread was never remounted');
});

test('_voteView: the threshold the tally pill picks, settled rows, and a change gone from the set', () => {
  const { AppView, GroupChat } = loadVoteModules([], []);
  AppView.voteState = { bySession: {}, byPrNumber: {}, majority: 2, activeUsers: 2 };
  const promoted = { id: 5, status: 'promoted', yes_count: 1, no_count: 0 };
  assert.equal(GroupChat._voteView(promoted).needed, 2, 'the live majority when the row has no snapshot');
  assert.equal(GroupChat._voteView({ ...promoted, votes_required: 4 }).needed, 4, 'the row\'s own snapshot first');
  assert.equal(GroupChat._voteView({ ...promoted, votes_required: 4, approvals_required: 1 }).needed, 1, 'an at-least-N project\'s approvals win');
  assert.equal(GroupChat._voteView({ ...promoted, qualified_yes_count: 0, yes_count: 3 }).yes, 0, 'only the votes that count (#646)');
  assert.equal(GroupChat._voteView({ ...promoted, my_vote: 'no' }).myVote, 'no');
  assert.equal(GroupChat._voteView({ ...promoted, requires_explicit_approval: true, needs_other_member_yes: true }).needsOtherMember, true);
  assert.deepEqual(JSON.parse(JSON.stringify(GroupChat._voteView({ ...promoted, staging_building: true }).preview)), { kind: 'building' });
  assert.equal(GroupChat._voteView({ ...promoted, check_state: 'weird' }).checks, null);
  const merging = GroupChat._voteView({ ...promoted, status: 'merging' });
  assert.equal(merging.status, 'merging');
  assert.equal(merging.yes, null, 'a settled row has no live tally');
  assert.equal(GroupChat._voteView({ status: 'merged', pr_number: 12, id: 9, _settled: true }).status, 'merged', 'a recently-merged row');
  assert.equal(GroupChat._voteView(null), null, 'gone from the votable set: the card keeps the name and the doors');
});

test('a patch that says nothing new is not a state change, facts included', () => {  // The loop guard. `refreshVoteControls` runs from an effect after the
  // transcript renders, and it patches every vote row's tint and facts — so a
  // patch that always produced a new object would render, patch, render, forever.
  const api = loadTsx('tests/fixtures/group-chat-transcript-api.ts');
  const facts = () => ({ sessionId: 1, number: 12, title: 'x', status: 'promoted', yes: 1, needed: 2, needsOtherMember: false, myVote: null, checks: null, preview: null });
  const row = { ...base, id: 11, kind: 'vote', voteRowClass: 'gc-vote-unvoted', vote: facts() };
  api.publishTranscript([row]);
  const before = api.transcriptStore.get();

  api.patchTranscriptMessage(11, { voteRowClass: 'gc-vote-unvoted' });
  assert.equal(api.transcriptStore.get(), before, 'an identical patch changes nothing at all');
  // #6236: `vote` is a plain object built afresh on every refresh, so the
  // same facts in a new object are the same value here.
  api.patchTranscriptMessage(11, { vote: facts() });
  assert.equal(api.transcriptStore.get(), before, 'the same facts in a new object change nothing either');

  api.patchTranscriptMessage(11, { vote: { ...facts(), yes: 2 } });
  const moved = api.transcriptStore.get();
  assert.notEqual(moved, before, 'a fact that moved does');
  assert.equal(moved.byKey.main.messages[0].vote.yes, 2);

  api.patchTranscriptMessage(11, { voteRowClass: 'gc-vote-voted' });
  const after = api.transcriptStore.get();
  assert.notEqual(after, moved, 'a real one does');
  assert.equal(after.byKey.main.messages[0].voteRowClass, 'gc-vote-voted');

  // A patch for a row that is not there is a no-op, not an append.
  api.patchTranscriptMessage(999, { voteRowClass: 'gc-vote-voted' });
  assert.equal(api.transcriptStore.get(), after);
  assert.equal(api.transcriptStore.get().byKey.main.messages.length, 1);
});

test('the transcript resolves new rows about a change itself', () => {
  // `AppView.loadVotePanel` refreshes when the vote state moves, which does
  // not cover a vote row ARRIVING on a transcript that already rendered, nor
  // a first paint after the panel finished loading.
  const tsx = read(TRANSCRIPT);
  assert.match(tsx, /controller\(\)\?\.refreshVoteControls\?\.\(\)/);
  // Keyed on which vote rows are present, not on every render.
  assert.match(tsx, /\}, \[voteRows\]\)/);
  // #5458: a vote row, or an ordinary message whose metadata names the
  // proposal — both draw the card, and either can be the row that arrives
  // after the snapshot landed.
  assert.match(tsx, /\.filter\(\(m\) => m\.kind === 'vote' \|\| m\.voteRef\)/);
});

// ── The quoted reply ──────────────────────────────────────────────────

const quote = (over) => ({
  icon: '↩', username: 'alice', excerpt: 'the original message',
  source: 'message', href: null, targetId: 42, ...over,
});

const quoted = (over) => renderComponent(TRANSCRIPT, 'MessageRow', {
  msg: {
    ...base, kind: 'message', username: 'bob', time: '10:00', bodyHtml: 'hi',
    quote: quote(over),
  },
});

test('a quoted reply draws its icon, who, and the snippet', () => {
  const html = quoted();
  assert.match(html, /<span class="gc-quoted-author">↩ alice<\/span>/);
  assert.match(html, /<span class="gc-quoted-snippet">the original message<\/span>/);
  // Not "1 reply", which is the thread control and a different sentence. The
  // quote block is what is checked: the row around it now carries the shared
  // hover bar (#2387), whose Reply button is a different control.
  const at = html.indexOf('<div class="gc-quoted"');
  const block = html.slice(at, html.indexOf('</div>', at));
  assert.ok(at >= 0 && !/\breply\b/i.test(block), 'no thread-reply wording');

  assert.match(quoted({ source: 'pr', username: 'PR #12', icon: '🔀', href: '/x' }),
    /class="gc-quoted-author">🔀 PR #12</);
  assert.match(quoted({ source: 'spec', icon: '📋' }), /class="gc-quoted-author">📋 alice</);
});

test('the block carries what _handleQuotedClick dispatches on', () => {
  const handler = stripped.match(/_handleQuotedClick\(quoted\) \{([\s\S]*?)\n {2}\},/);
  assert.ok(handler, '_handleQuotedClick() found');
  assert.match(handler[1], /quoted\.dataset\.quoteSource === 'pr'/);
  assert.match(handler[1], /quoted\.dataset\.quoteHref/);
  assert.match(handler[1], /quoted\.dataset\.quoteRef/);
  // The delegated listener finds it by class, before its "real links and
  // buttons win" rule.
  assert.match(stripped, /const quoted = e\.target\.closest\('\.gc-quoted'\)/);

  const jump = quoted();
  assert.match(jump, /class="gc-quoted" data-quote-source="message" data-quote-ref="42"/);
  assert.ok(!jump.includes('data-quote-href'), 'a jump quote has no href');

  const pr = quoted({ source: 'pr', href: 'https://example.test/pr/12' });
  assert.match(pr, /data-quote-source="pr" data-quote-href="https:\/\/example.test\/pr\/12"/);
  assert.ok(!pr.includes('data-quote-ref'), 'a PR quote opens a link instead');
});

test('a hostile author or snippet reaches the DOM as text', () => {
  const html = quoted({ username: '<img src=x onerror=alert(1)>', excerpt: '</div><script>x</script>' });
  assert.ok(!html.includes('<img'), 'the tag never lands as markup');
  assert.ok(!html.includes('<script'), 'nor does the script');
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('the jump highlight is a field, not a class written onto the row', () => {
  const handler = stripped.match(/_handleQuotedClick\(quoted\) \{([\s\S]*?)\n {2}\},/)[1];
  assert.doesNotMatch(handler, /classList/, 'nothing writes a class onto a React-rendered row');
  assert.match(handler, /patchTranscriptMessage\(ref, \{ flash: true \}\)/);
  assert.match(handler, /setTimeout\(\(\) => [\s\S]{0,60}?patchTranscriptMessage\(ref, \{ flash: false \}\), 1500\)/);
  assert.match(handler, /scrollIntoView/, 'and the scroll is still a DOM call, which is fine');

  // Every row kind can be the target of a jump, so every row kind draws it.
  for (const [name, msg] of [
    ['MessageRow', { ...base, kind: 'message', username: 'bob', time: '1', bodyHtml: 'x' }],
    ['SystemRow', { ...base }],
  ]) {
    assert.ok(!renderComponent(TRANSCRIPT, name, { msg }).includes('gc-msg-flash'));
    assert.match(renderComponent(TRANSCRIPT, name, { msg: { ...msg, flash: true } }), /gc-msg-flash/);
  }
});

// group-chat.js is a classic script with no exports.
function loadGroupChat() {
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
    App: { user: { id: 1, username: 'alice' } },
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  legacyScript(gcJs, '\nglobalThis.__M = { GroupChat };').runInContext(sandbox);
  return sandbox.__M.GroupChat;
}

// T2.12 (19 Nov 2026): _voteView carries the change's stored row's words
// (the proposal row's `work`) only while that row is not up for a vote.
test('T2.12: _voteView carries the stored row\'s words while the change is not up for a vote', () => {
  const { AppView, GroupChat } = loadVoteModules([], []);
  AppView.voteState = { bySession: {}, byPrNumber: {}, majority: 2, activeUsers: 2 };
  const promoted = { id: 5, status: 'promoted', yes_count: 1, no_count: 0 };
  const shots = {
    stage: 'checking', line: { code: 'shots' },
    words: { stage: { id: 'core:work.stage.shots' }, stageOthers: { id: 'core:work.stage.shots' }, line: { id: 'core:work.line.shots' } },
  };
  const held = GroupChat._voteView({ ...promoted, work: shots });
  assert.deepEqual(JSON.parse(JSON.stringify(held.work)), { stage: { id: 'core:work.stage.shots' }, line: { id: 'core:work.line.shots' } });
  const open = GroupChat._voteView({ ...promoted, work: { stage: 'up_for_vote', words: { stage: { id: 'core:work.stage.upForVote' }, line: null } } });
  assert.equal(open.work, undefined, 'up for a vote: the tally');
  assert.equal(GroupChat._voteView(promoted).work, undefined, 'no row: the tally');
});
