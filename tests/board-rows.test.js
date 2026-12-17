// All items' board draws the Workshop's row (#4486).
//
// The four columns drew the folded card (card/fold.tsx), which unfolded in
// place under a ⇕. They draw the Workshop tab's row now
// (frontend/src/features/dev-board/workshop/work-row.tsx, variant `board`),
// each column one card of rows under the pipeline's steps. This file pins:
//
//   * a column draws the board variant: no tile, the line in the board's
//     words, the category chip and the 💬 count leading the tags, the card's
//     status bar and Vote across the row, and ☰ carrying the card's own menu
//     key; Done leads its tags with the short "✓ Live" bar instead;
//   * the row keeps the item's hooks, and opens the item's page;
//   * `?cards=open`, which drew every card unfolded, is gone;
//   * a private session on a request folds into that request's row, and one
//     on no request is its own row at the top of Underway, tagged "Only you";
//   * the column heads are one stage strip: steps with icon, count and arrow,
//     the phone's tabs;
//   * Waiting for approval keeps its order toggle, at the top of its card,
//     and Done's pager says "Show N more".
//
// Run with: node --test tests/board-rows.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { workshopHtml } = require('./lib/dev-card-html');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const APP_VIEW_SRC = read('public/js/app-view.js');
const ROW = read('frontend/src/features/dev-board/workshop/work-row.tsx');
const CSS = read('public/css/app.css');

const at = (d) => new Date(Date.now() - d * 86400000).toISOString();
const count = (html, re) => (html.match(re) || []).length;

function makeAppView({ search = '', mySessions = [] } = {}) {
  const store = {};
  const sandbox = {
    console, relTime: () => '2h ago',
    // app-view.js words its cards through the English runtime.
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

test('the row’s parts: its source', () => {
  assert.match(ROW, /\{board \? null : <span className="dev-ws-wrow-tile"/, 'the tile is the Workshop tab’s alone');
  assert.match(ROW, /\{\.\.\.\(board \? itemHooks\(card\) : \{\}\)\}/, 'the hooks, on the board only');
  assert.match(ROW, /<RowBand card=\{card\} chips=\{false\} trailing=\{specs \? <VoteButton yes=\{specs\.yes\} no=\{specs\.no\} \/> : null\} \/>/);
  assert.match(ROW, /\{menuKey \? <span className="dev-ws-wrow-menu"><MenuTrigger menuKey=\{menuKey\} \/><\/span> : null\}/);
  // The delegated card-open handler stands aside for a click in a row: the
  // row's own link opens the page, beside the board on a wide window.
  assert.match(APP_VIEW_SRC, /n\.classList && n\.classList\.contains\('dev-ws-wrow'\)/);
  const AppView = makeAppView();
  const row = { classList: { contains: (c) => c === 'dev-ws-wrow' } };
  const leaf = { closest: () => null };
  assert.equal(AppView._inFoldWrapper({ target: leaf, composedPath: () => [leaf, row] }), true);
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

test('#7101: a vote with no cached row still repaints once the server saves it', async () => {
  const AppView = makeAppView();
  // The board read this row from a list `_findItem` does not consult (or its
  // lists were not current), so no optimistic target existed and nothing
  // repainted when the vote was cast.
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
  // The hairline is the row's top border: a corner on the row bent both ends
  // of it down, and every row read as the top of a card of its own.
  assert.match(CSS, /\.dev-ws-wrow \{\s*position: relative; display: flex; align-items: flex-start; gap: 12px;\s*padding: 12px 2px; min-width: 0; border-radius: 0;\s*\}/);
  assert.match(CSS, /\.dev-ws-wrow \+ \.dev-ws-wrow,\s*\.dev-ws-week \+ \.dev-ws-week \{ border-top: 1px solid var\(--app-sheet-line\); \}/);
  // Lit (hovered, open beside the board, focused) it takes its corners, and
  // its own line goes clear as the next row's does.
  assert.match(CSS, /\.dev-ws-wrow:is\(:hover, \[data-on\], :has\(> \.dev-ws-wrow-main > \.dev-ws-wrow-link:focus-visible\)\) \{ border-radius: 12px; border-top-color: transparent; \}/);
  // A board row's title wraps without leaving one word ("ago", "now") on a
  // line of its own; its line in words keeps to one line (phone review #77:
  // wrapped in a narrow column, every line of it began with a stray "·").
  assert.match(CSS, /\.dev-ws-brow \.dev-ws-wrow-link \{ -webkit-line-clamp: 3; text-wrap: pretty; \}/);
  assert.match(CSS, /\.dev-ws-brow \.dev-ws-wrow-sub \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/);
});

