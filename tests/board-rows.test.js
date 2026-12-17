// All items is the list; the board by stage retired.
//
// This file used to pin the board's columns and their row markup (#4486).
// The board component is gone, so it now pins what survives:
//
//   * each column bucket (`_kanbanView()`) still carries its rows and briefs,
//     and `columnHtml` draws every card from the shared card component;
//   * the Workshop's WorkRow still carries the item hooks and the board row's
//     marks used by the categories pane;
//   * `?cards=open`, which drew every card unfolded, is gone;
//   * a private session on a request folds into that request's row, and one
//     on no request is its own row at the top of Underway, tagged "Only you";
//   * All items in the Workshop is the list, with no Board/List switch or
//     stage strip.
//
// Run with: node --test tests/board-rows.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { columnHtml, workshopHtml } = require('./lib/dev-card-html');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const APP_VIEW_SRC = read('public/js/app-view.js');
const ROW = read('frontend/src/features/dev-board/workshop/work-row.tsx');
const CSS = read('public/css/app.css');

const at = (d) => new Date(Date.now() - d * 86400000).toISOString();

function makeAppView({ search = '', mySessions = [] } = {}) {
  const store = {};
  const sandbox = {
    console, relTime: () => '2h ago',
    PlatformI18n: englishPlatformI18n(),
    escapeHtml: (s) => String(s == null ? '' : s), escapeAttr: (s) => String(s == null ? '' : s),
    App: { user: { id: 1, username: 'me' }, currentApp: 'demo-app', currentSubTab: 'forum', _appUrl: () => '#x', switchTab: () => {} },
    Kudos: { renderButton: () => '', attach: () => {} },
    document: {
      getElementById: () => null, querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }), addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }), alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval, addEventListener: () => {},
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { search, hash: '', href: `http://localhost/${search}` }, URLSearchParams,
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  legacyScript(APP_VIEW_SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = { slug: 'demo-app', can_collaborate: true };
  AppView._ghIssues = [
    {
      number: 1575, title: 'Replace the oversized Game Corner header with bottom tabs', createdAt: at(4), updatedAt: at(2),
      lastMessageAt: at(2), user: 'sam', created_by_username: 'sam', htmlUrl: 'x', chatCount: 3,
      category: { top: 'bug', count: 1, myValue: null },
      in_progress: {
        count: 0, users: [], peopleTotal: 1, mine: false, sessions: [],
        claims: [{ username: 'zura', userId: 9, mine: false, claimedAt: at(1), expiresAt: at(-6) }], target: null,
      },
    },
    { number: 1574, title: 'Cut the Game Corner header’s self-explanation', createdAt: at(4), updatedAt: at(3), lastMessageAt: null, user: 'sam', created_by_username: 'sam', htmlUrl: 'x' },
  ];
  AppView._proposals = [{
    id: 34, pr_number: 1540, pr_title: 'Rewrite the email-confirmation email around one clear CTA',
    pr_url: 'https://github.com/acme/app/pull/1540', category: { top: 'feature', count: 1, myValue: null },
    status: 'promoted', username: 'evan', user_id: 7, created_at: at(1), promoted_at: at(1), last_message_at: at(1),
    linked_issues: [1574], my_vote: null, votes_for: 0, votes_against: 0, yes_count: 0, no_count: 0,
    check_state: 'passing', message_count: 5,
  }];
  AppView._govProposals = [];
  AppView._merged = [{
    id: 78, pr_number: 1572, pr_title: 'Add screen transitions to Game Corner', status: 'merged',
    username: 'alice', created_at: at(2), merged_at: at(2), last_message_at: at(2), row_type: 'pr', linked_issues: [1500],
    yes_count: 3, no_count: 1, votes_required: 3,
  }];
  AppView._mergedCtx = { majority: 1, activeUsers: 2 };
  AppView._mergedTotal = 2750; AppView._mergedHasMore = true;
  AppView._mySessions = mySessions; AppView._sharedSessions = []; AppView._devDataReady = true;
  return AppView;
}

/** Every bucket's rows, drawn by the shared card component. */
function boardRows(AppView) {
  return AppView._kanbanView().cols.map((c) => columnHtml(AppView, c.key)).join('');
}

test('each bucket still carries its rows and briefs, and columnHtml draws them', () => {
  const AppView = makeAppView();
  const view = AppView._kanbanView();
  const cards = view.cols.reduce((n, c) => n + c.rows.filter((r) => r.t === 'card').length, 0);
  for (const col of view.cols) {
    for (const r of col.rows.filter((x) => x.t === 'card')) assert.ok(r.brief, `${r.key} carries its brief`);
  }
  const under = view.cols.find((c) => c.key === 'inprogress');
  const req = under.rows.find((r) => r.key === 'issue:1575');
  assert.match(JSON.stringify(req.card.attrs), /"data-issue-row":"1575"/, 'the item hook rides on the row');
  assert.ok(req.brief.tags.some((t) => /Picked up/.test(t.label)), 'who is on it in words');

  const wait = view.cols.find((c) => c.key === 'inreview');
  const change = wait.rows.find((r) => r.key === 'proposal:34');
  assert.ok(change.brief.tags.length || change.brief.vote, 'the waiting change carries its state and vote');

  const html = boardRows(AppView);
  assert.equal((html.match(/class="[^"]*gc-vote-item[^"]*"/g) || []).length, cards, 'one card row per card');
  assert.match(html, /data-card-menu="issue:1575"/, 'the card menu stays on its row');
  assert.match(html, /data-vote-btn="open"/, 'the vote button stays on its row');
  assert.ok(!html.includes('dev-ws-rowwrap') && !html.includes('dev-fold-mark'), 'nothing folds');
  assert.ok(!html.includes('data-cards-open'));
});

test('#6075: a live row with no counted votes shows no tally', () => {
  const AppView = makeAppView();
  AppView._merged = [{
    id: 79, pr_number: 1571, pr_title: 'Bump the image library', status: 'merged',
    username: 'dependabot', created_at: at(2), merged_at: at(2), last_message_at: at(2), row_type: 'pr',
  }];
  const done = columnHtml(AppView, 'done');
  assert.match(done, /Bump the image library/, 'the live card is drawn');
  assert.doesNotMatch(done, /yes and .* no/, 'no counted votes, no tally');
});

test('#6835: a deploying row in Done says "Going live" once', () => {
  const AppView = makeAppView();
  AppView._merged = [{
    id: 80, pr_number: 1573, pr_title: 'Draw the board as Home and the hub are drawn', status: 'merged',
    username: 'alice', created_at: at(2), merged_at: at(2), last_message_at: at(2), row_type: 'pr',
    linked_issues: [6834], deployment_state: 'deploying', live_at: null,
  }];
  const done = columnHtml(AppView, 'done');
  assert.match(done, /Draw the board as Home and the hub are drawn/, 'the deploying row is drawn');
  assert.ok(/Going live/i.test(done), 'the deploying state is said');
});

test('the row’s parts: its source', () => {
  assert.match(ROW, /\{board \? null : <span className="dev-ws-wrow-tile"/, 'the tile is the Workshop tab’s alone');
  assert.match(ROW, /\{\.\.\.\(board \? itemHooks\(card\) : \{\}\)\}/, 'the hooks, on the board only');
  assert.match(ROW, /<RowBand card=\{card\} chips=\{false\} trailing=\{specs \? <VoteButton yes=\{specs\.yes\} no=\{specs\.no\} \/> : null\} \/>/);
  assert.match(ROW, /\{menuKey \? <span className="dev-ws-wrow-menu"><MenuTrigger menuKey=\{menuKey\} \/><\/span> : null\}/);
  assert.match(APP_VIEW_SRC, /n\.classList && n\.classList\.contains\('dev-ws-wrow'\)/);
  const AppView = makeAppView();
  const row = { classList: { contains: (c) => c === 'dev-ws-wrow' } };
  const leaf = { closest: () => null };
  assert.equal(AppView._inFoldWrapper({ target: leaf, composedPath: () => [leaf, row] }), true);
});

test('?cards=open is gone: the rows are drawn whatever the address says', () => {
  const AppView = makeAppView({ search: '?cards=open&demo=1' });
  const view = AppView._kanbanView();
  assert.ok(!('unfolded' in view));
  const cards = view.cols.reduce((n, c) => n + c.rows.filter((r) => r.t === 'card').length, 0);
  const html = boardRows(AppView);
  assert.equal((html.match(/class="[^"]*gc-vote-item[^"]*"/g) || []).length, cards, 'one row per card');
  assert.ok(!html.includes('data-cards-open'));
});

test('a private session on a request folds into that request’s row; one on no request leads Underway, tagged Only you', () => {
  const sessions = [
    { id: 51, session_title: 'Spec for #1575', status: 'paused', pr_number: null, linked_issues: [1575], shared_at: null, created_at: at(1), last_activity_at: at(0) },
    { id: 52, session_title: 'A loose idea', status: 'paused', pr_number: null, linked_issues: [], shared_at: null, created_at: at(1), last_activity_at: at(0) },
  ];
  const AppView = makeAppView({ mySessions: sessions });
  const view = AppView._kanbanView();
  const under = view.cols.find((c) => c.key === 'inprogress');
  const keys = under.rows.map((r) => r.key);
  assert.ok(!keys.includes('my-session:51'), 'the session on #1575 is not a row of its own');
  assert.ok(!keys.some((k) => /^div:private/.test(k)), 'no "Yours · not shared" divider');
  assert.equal(keys[0], 'my-session:52', 'the session on no request leads the column');
  assert.equal(under.count, under.rows.filter((r) => r.t === 'card').length, 'and the count is the rows drawn');
  const req = under.rows.find((r) => r.key === 'issue:1575');
  assert.deepEqual(JSON.parse(JSON.stringify(req.brief.tags.map((t) => t.label))), ['Picked up · zura', 'Spec draft · only you']);
  const loose = under.rows.find((r) => r.key === 'my-session:52');
  assert.equal(loose.brief.tags[0].label, 'Only you');
  assert.equal(loose.brief.tags[0].glyph, 'lock');
  assert.ok(!boardRows(AppView).includes('Yours · not shared'));
});

test('a change whose checks failed carries its checks tag on the model (#7421)', () => {
  const session = {
    id: 40, session_title: 'Terjemahkan seluruh UI ke Bahasa Indonesia', status: 'paused',
    pr_number: 9172, linked_issues: [], shared_at: at(1), created_at: at(1), last_activity_at: at(0),
    check_state: 'failing',
    test_results: [
      { name: 'Home shows the welcome card', path: '/', status: 'fail', failureReason: 'Expected "Selamat datang".' },
      { name: 'Repo unit suite (npm test) passes', path: 'package.json', status: 'fail', index: -3, failureReason: '1 test failed | # tests 26' },
      { name: 'Content rules', path: 'README.md', status: 'fail', advisory: true, failureReason: 'No reason was recorded.' },
    ],
  };
  const AppView = makeAppView({ mySessions: [session] });
  const row = AppView._kanbanView().cols.flatMap((c) => c.rows).find((r) => r.key === 'my-session:40');
  const tag = row.brief.tags.find((t) => /^Checks failing/.test(t.label));
  assert.deepEqual(JSON.parse(JSON.stringify(tag.checks)), { sessionId: 40 },
    'the tag carries the change whose checks it opens');
  assert.match(tag.label, /^Checks failing · 3/, 'the tag carries the count');
});

test('By category folds a private session into its request the same way', () => {
  const sessions = [
    { id: 51, session_title: 'Spec for #1575', status: 'paused', pr_number: null, linked_issues: [1575], shared_at: null, created_at: at(1), last_activity_at: at(0) },
  ];
  const AppView = makeAppView({ mySessions: sessions });
  const v = AppView._workshopView();
  const rows = v.themes.flatMap((t) => t.lanes.flatMap((l) => l.rows));
  assert.ok(!rows.some((r) => r.key === 'my-session:51'), 'not a second item underway');
  const req = rows.find((r) => r.key === 'issue:1575');
  assert.ok(req.brief.tags.some((t) => t.label === 'Spec draft · only you'));
});

test('All items in the Workshop: the head is one row, the list is the body, no board switch or strip', () => {
  const AppView = makeAppView();
  const html = workshopHtml(AppView, 'all');
  assert.match(html, /<section class="dev-ws-pane" data-ws-pane=""><div class="dev-ws-pane-head"><div class="dev-ws-allbar" data-ws-allbar=""><div id="dev-actions"/,
    'no way back, no eyebrow, no grouping switch and no board switch');
  assert.ok(!html.includes('data-ws-pagehead'));
  assert.ok(!html.includes('data-board-view-option'));
  assert.ok(!html.includes('StageStrip') && !html.includes('dev-kanban-stages'));
  assert.match(html, /<div class="dev-ws-board" data-ws-stage="">/, 'the list in the body');
  assert.ok(html.includes('id="dev-board-list"'));
  assert.ok(!html.includes('id="dev-kanban"'), 'no board columns');
  assert.ok(!html.includes('data-ws-pagebar'), 'no back bar of its own above the pane');
});

test('#7101: a vote with no cached row still repaints once the server saves it', async () => {
  const AppView = makeAppView();
  AppView._proposals = [];
  AppView._mySessions = [];
  AppView._sharedSessions = [];
  AppView._merged = [];
  AppView._topicProposal = null;
  let repaints = 0;
  AppView._repaintDevBody = () => { repaints += 1; };
  AppView._publishVoteSaved = () => {};
  AppView.refreshDevData = () => {};
  AppView._sendVote = async () => ({ ok: true, status: 200, json: async () => ({}) });
  const ok = await AppView.castVote(7, 'yes');
  assert.equal(ok, true);
  assert.equal(repaints, 1, 'the board is repainted once, after the vote is saved');
});

test('a row is square at rest, so the hairline between rows runs straight', () => {
  assert.match(CSS, /\.dev-ws-wrow \{\s*position: relative; display: flex; align-items: flex-start; gap: 12px;\s*padding: 12px 2px; min-width: 0; border-radius: 0;\s*\}/);
  assert.match(CSS, /\.dev-ws-wrow \+ \.dev-ws-wrow,\s*\.dev-ws-week \+ \.dev-ws-week \{ border-top: 1px solid var\(--app-sheet-line\); \}/);
  assert.match(CSS, /\.dev-ws-wrow:is\(:hover, \[data-on\], :has\(> \.dev-ws-wrow-main > \.dev-ws-wrow-link:focus-visible\)\) \{ border-radius: 12px; border-top-color: transparent; \}/);
  assert.match(CSS, /\.dev-ws-brow \.dev-ws-wrow-link \{ -webkit-line-clamp: 3; text-wrap: pretty; \}/);
  assert.match(CSS, /\.dev-ws-brow \.dev-ws-wrow-sub \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/);
});
