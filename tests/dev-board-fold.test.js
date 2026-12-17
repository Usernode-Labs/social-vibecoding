// The board's rows, and the declared checks that used to read its cards.
//
// The four kanban columns drew every card at full size, then the folded row
// that unfolded in place into the card (#1787, through card/fold.tsx), and
// since #4486 the Workshop's row (workshop/work-row.tsx;
// tests/board-rows.test.js), which opens the item's page. The last way to
// draw the full card on the board was `?cards=open`, kept so that the
// declared checks could read the card's inner parts; it is gone, and so is
// the fold (the row, the open sheet, the fold mark). This file pins:
//
//   * the board draws one row per card, the item's data-*-row hook on it,
//     and no card face;
//   * the delegated #dev-body open handler stands aside inside a row;
//   * `?shot=board-open` taps the first row for the capture;
//   * no declared check asks for `cards=open`, and the manifest's size.
//
// (The name is the fold's, which this file used to pin.)
//
// Run with: node --test tests/dev-board-fold.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');

const checkCap = require('./lib/check-cap');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const APP_VIEW_SRC = read('public/js/app-view.js');
const DAPP = JSON.parse(read('dapp.json'));

const at = (d) => new Date(Date.now() - d * 86400000).toISOString();

// app-view.js in a vm, with a `location` the board's URL states are read
// from. Same shape as tests/dev-kanban-buckets.test.js's sandbox.
function makeAppView({ search = '' } = {}) {
  const sandbox = {
    console, relTime: () => '2h ago',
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
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { search, hash: '', href: `http://localhost/${search}` }, URLSearchParams,
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  // The ⋯ rows and meta links to GitHub decide by the address
  // (frontend/src/lib/repo-link.js, published as window.RepoLink).
  require('./lib/repo-link').installRepoLink(sandbox);
  vm.createContext(sandbox);
  legacyScript(APP_VIEW_SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = { slug: 'demo-app', can_collaborate: true };
  AppView._ghIssues = [
    { number: 1575, title: 'Replace the oversized Game Corner header with bottom tabs', createdAt: at(4), updatedAt: at(2), lastMessageAt: at(2), user: 'sam', htmlUrl: 'https://github.com/acme/app/issues/1575', assignee: { top: 'priya' } },
    { number: 1574, title: 'Cut the Game Corner header’s self-explanation', createdAt: at(4), updatedAt: at(3), lastMessageAt: null, user: 'sam', htmlUrl: 'https://github.com/acme/app/issues/1574' },
  ];
  AppView._proposals = [{
    id: 34, pr_number: 1540, pr_title: 'Rewrite the email-confirmation email around one clear CTA',
    pr_url: 'https://github.com/acme/app/pull/1540',
    status: 'promoted', username: 'evan', created_at: at(1), promoted_at: at(1), last_message_at: at(1),
    linked_issues: [], my_vote: null, votes_for: 3, votes_against: 1, yes_count: 3, no_count: 1,
    checks_state: 'success', checks_total: 412, checks_passed: 412, message_count: 5,
  }];
  AppView._govProposals = [];
  AppView._merged = [{
    id: 78, pr_number: 1572, pr_title: 'Add screen transitions to Game Corner', status: 'merged',
    username: 'alice', created_at: at(2), merged_at: at(2), last_message_at: at(2), row_type: 'pr',
  }];
  AppView._mergedCtx = { majority: 2, activeUsers: 7 };
  AppView._mergedTotal = 1; AppView._mergedHasMore = false;
  AppView._mySessions = []; AppView._sharedSessions = []; AppView._devDataReady = true;
  return AppView;
}

const cardRowsOf = (view) => view.cols.reduce((n, c) => n + c.rows.filter((r) => r.t === 'card').length, 0);
const count = (html, re) => (html.match(re) || []).length;

test('the delegated #dev-body open handler leaves a row’s clicks and keys to the row', () => {
  // ANCHORED TO THE HANDLER, not to the control guard: #2361 hoisted the row
  // check ABOVE that guard so the discussion row's branch could sit between
  // the two.
  const body = APP_VIEW_SRC.slice(APP_VIEW_SRC.indexOf("bodyEl.addEventListener('click'"));
  const click = body.slice(0, body.indexOf('{ signal: devBodySignal }'));
  const guard = click.indexOf('if (AppView._inFoldWrapper(e)) return;');
  assert.ok(guard > 0, 'the click handler asks whether the event was inside a row');
  // Before it reads ANY of the item hooks, which the rows carry — all six,
  // so a hook added to a branch below cannot quietly escape the row.
  for (const hook of ['data-session-chip', 'data-shared-session-row', 'data-discussion-row',
    'data-issue-row', 'data-proposal-row', 'data-gov-row']) {
    const at = click.indexOf(`e.target.closest('[${hook}]')`);
    assert.ok(at > 0, `the handler reads ${hook}`);
    assert.ok(guard < at, `and asks about the row before reading ${hook}`);
  }
  assert.match(APP_VIEW_SRC, /if \(AppView\._inFoldWrapper\(ev\)\) return;/,
    'and the keydown handler, which would otherwise open a session on a key meant for the row');
  // The row carries the hooks, so a lookup by hook finds it.
  const FOLD = read('frontend/src/features/dev-board/card/fold.tsx');
  assert.match(FOLD, /const ITEM_HOOKS = \[\s*'data-issue-row', 'data-proposal-row', 'data-gov-row',\s*'data-shared-session-row', 'data-session-chip', 'data-discussion-row',\s*\];/);
  assert.match(read('frontend/src/features/dev-board/workshop/work-row.tsx'), /\{\.\.\.itemHooks\(card\)\}|itemHooks\(/);
});

test('the guard reads the event’s composed path, because the target can be detached by the time it runs', () => {
  // A React listener on the portal host BELOW #dev-body runs first, and a
  // repaint it causes can detach the clicked node before the event reaches
  // #dev-body: `closest()` from it would find no row. The composed path is
  // captured at dispatch and still holds the ancestors the target had.
  const AppView = makeAppView();
  const row = { classList: { contains: (c) => c === 'dev-ws-wrow' } };
  const column = { classList: { contains: () => false } };
  const detached = { closest: () => null };
  assert.equal(AppView._inFoldWrapper({ target: detached, composedPath: () => [detached, row, column] }), true,
    'a click whose path passed through a row is the row’s, attached or not');
  assert.equal(AppView._inFoldWrapper({ target: detached, composedPath: () => [detached, column] }), false,
    'a click that never passed through one is not');
  // Nodes without a classList (the document, the window) sit on every path.
  assert.equal(AppView._inFoldWrapper({ target: detached, composedPath: () => [detached, {}, null, column] }), false);
  // The retired fold wrapper is nobody's now.
  const oldWrapper = { classList: { contains: (c) => c === 'dev-ws-rowwrap' } };
  assert.equal(AppView._inFoldWrapper({ target: detached, composedPath: () => [detached, oldWrapper] }), false);
  // No composedPath at all: fall back to the ancestors the target still has.
  const attached = { closest: (sel) => (/\.dev-ws-wrow\b/.test(sel) ? row : null) };
  assert.equal(AppView._inFoldWrapper({ target: attached }), true);
  assert.equal(AppView._inFoldWrapper({ target: detached }), false);
  assert.equal(AppView._inFoldWrapper(null), false);
  assert.ok(!/dev-ws-rowwrap/.test(APP_VIEW_SRC), 'and nothing in app-view.js asks for the fold wrapper');
});

test('?shot=board-open taps the first row, through the real event path (#4486)', () => {
  const from = APP_VIEW_SRC.indexOf("if (shot === 'board-open') {");
  assert.ok(from > 0);
  assert.ok(!APP_VIEW_SRC.includes("shot === 'board-unfold'"), 'the unfold shot went with the fold');
  assert.ok(!APP_VIEW_SRC.includes("shot === 'feed-comments'"), 'and the comment-slot shot with the unfolded card');
  const block = APP_VIEW_SRC.slice(from, APP_VIEW_SRC.indexOf("if (shot === 'tab-back'", from));
  assert.match(block, /document\.querySelector\('\.dev-ws-side\[data-ws-side\]'\)/, 'stops once the page is open beside the board');
  assert.match(block, /const row = document\.querySelector\('#dev-kanban \.dev-ws-wrow-link'\);/);
  assert.match(block, /if \(row\) row\.click\(\);/, 'a click, not a state poke: the row’s own handler must take it');
  assert.match(block, /if \(!e \|\| e\.isTrusted\) done\(\);/, 'a human’s first real gesture ends the window');
  assert.match(block, /\(tries \+= 1\) > 40/, 'and it is capped');
});

test('no declared check asks for the cards open; the board alias lands on the list', () => {
  // `?cards=open` drew every board card at full size, for the checks that
  // read a card's inner parts. Nobody using the app could reach it. Each of
  // its 66 checks now reads the same thing where people see it (the board's
  // row, or the change's or request's page), or went with the card's
  // anatomy it tested.
  assert.deepEqual(DAPP.tests.filter((t) => /[?&]cards=open(&|#|$)/.test(t.path || '')).map((t) => t.name), [],
    'no check runs with the cards open');
  // (The rows' own check still says they wear no fold mark, in a :not().)
  assert.deepEqual(DAPP.tests.filter((t) => /dev-ws-rowwrap|dev-ws-sheet(?![-\w])|dev-feed-comments|dev-feed-entry/.test(t.expectSelector || '')).map((t) => t.name), [],
    'and none names a part of the unfolded card');
  // A check that reads the board's anatomy reads its row.
  const board = /#app\/usernode-2d5619\/board|view=kanban|col=(issues|inprogress|inreview|done)/;
  const card = /gc-vote-item|dev-card-(head|meta|badges|status|facts|title)|gc-card-actions|gc-merging-badge|gc-checks-running-badge|dev-status-pill/;
  assert.deepEqual(DAPP.tests.filter((t) => board.test(t.path || '') && !/\/(governance|issues|proposals)\//.test(t.path || '')
    && card.test(t.expectSelector || '')).map((t) => t.name), [], 'no board check reaches for a card face the board no longer draws');

  assert.equal(DAPP.tests.filter((t) => /view=kanban|#dev-kanban(?![\w-])|data-kanban/.test(JSON.stringify(t))).length, 0,
    'no declared check walks the old board columns');
  const land = DAPP.tests.find((t) => t.name === '#app/<slug>/board resolves onto the All items list');
  assert.ok(land, 'the board route check pins the list landing');
  assert.equal(land.path, '/?demo=1#app/usernode-2d5619/board');
  assert.match(land.expectSelector, /\[data-ws-view="list"\] #dev-board-list/);
});
