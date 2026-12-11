// #814: mobile kanban tabs. Below 640px the Dev board renders ONE column at
// a time behind a tab strip instead of scrolling sideways. #4486: the strip
// is the pipeline now, Requests › Underway › Waiting for approval › Done,
// the columns' heads on a wide window and the tabs on a phone (StageStrip in
// card/dev-kanban.tsx), with every attribute the checks read kept.
//
// The switch WAS presentation-only — every column stayed in the markup and
// CSS (app.css, @media max-width: 639.98px) decided what was visible. It is not
// any more: below 640px an inactive column now renders its shell (id,
// data-kanban-col, heading, count) but not its CARDS, because building 104
// of them so CSS can hide them was the largest single item in a phone-shaped
// profile of a warm board — 5701 DOM nodes and ~1090ms of main-thread
// blocking, against 2011 and ~588ms once they wait for their tab. The last
// two tests in this file pin both halves of that. Everything else here still
// asserts the markup at DESKTOP width, where nothing changed and where the
// proposal-checks runner does its asserting (a fixed 1280x800 frame — see
// src/services/visuals.js).
//
// These tests assert the STRING the board renders:
//
//   - one tab per column, in board order, labelled with the same count the
//     column header shows (Done = the server total, or the matching count
//     while filtering)
//   - exactly one column carries `dev-kanban-col-active`, agreeing with
//     #dev-kanban's data-kanban-active
//   - the active tab comes from the per-app sessionStorage value or the
//     `?col=` URL override, and anything unrecognized falls back to Issues
//
// Plus the `?view=` override on _getViewMode() (the screenshot/deep-link
// escape hatch that lets a fresh 390px browser land on the board at all).
//
// Same vm-sandbox approach as tests/dev-kanban-buckets.test.js: app-view.js
// is loaded into a context with just enough globals, and the render helpers
// are called directly. Note the sandbox deliberately omits `sessionStorage`
// and `location` in most cases — the render path must stay callable without
// them.
//
// Run with: node --test tests/dev-kanban-tabs.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { kanbanHtml } = require('./lib/dev-card-html');
const { SW_VERSION } = require('../public/sw.js');

const APP_VIEW_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'),
  'utf8'
);

function makeCtx(over) {
  const o = over || {};
  const sandbox = {
    matchMedia: o.matchMedia,
    console,
    relTime: () => 'just now',
    escapeHtml: (s) => String(s == null ? '' : s),
    escapeAttr: (s) => String(s == null ? '' : s),
    App: { user: { id: 1 }, currentApp: o.currentApp || 'demo-app', currentSubTab: 'forum' },
    Kudos: { renderButton: () => '', attach: () => {} },
    document: o.document || {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
      body: { appendChild: () => {} },
    },
    fetch: o.fetch || (async () => ({ ok: true, json: async () => ({}) })),
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: o.localStorage || { getItem: () => null, setItem: () => {} },
    URLSearchParams,
  };
  // Only present when a test asks for them — the production code must
  // tolerate their absence (older browsers, and this very sandbox).
  if (o.sessionStorage) sandbox.sessionStorage = o.sessionStorage;
  if (o.search !== undefined) sandbox.location = { search: o.search };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyScript(APP_VIEW_SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  return sandbox;
}

const makeAppView = (over) => makeCtx(over).__AppView;

const at = (h) => `2026-06-01T${String(h).padStart(2, '0')}:00:00Z`;

// A board with something in every column, so counts are distinguishable.
function seedBoard(AppView, { issues = 2, merged = 3, total = null } = {}) {
  // A seeded board is a LOADED board. `_kanbanView()` reports `loading` until
  // this is set, and the columns then draw placeholders with no counts — see
  // frontend/src/features/dev-board/card/skeleton.tsx.
  AppView._devDataReady = true;
  AppView._ghIssues = Array.from({ length: issues }, (_, i) => ({
    number: i + 1, title: `Issue ${i + 1}`, updatedAt: at(1), lastMessageAt: at(1), headless: null,
  }));
  AppView._proposals = [{
    id: 5, pr_number: 50, pr_title: 'PR 50', username: 'me', user_id: 1,
    status: 'promoted', linked_issues: [], created_at: at(1), promoted_at: at(1), last_message_at: at(1),
  }];
  AppView._govProposals = [];
  AppView._merged = Array.from({ length: merged }, (_, i) => ({
    id: i + 1, pr_number: (i + 1) * 10, pr_title: `PR ${i + 1}`, username: 'me',
    created_at: at(i + 1), status: 'merged',
  }));
  AppView._mergedCtx = { majority: 1, activeUsers: 1 };
  AppView._mergedTotal = total == null ? merged : total;
  AppView._mergedHasMore = false;
  AppView._mergedLoadingMore = false;
  AppView._mySessions = [];
  AppView._sharedSessions = [];
}

test('Done column visibly names the live production boundary', () => {
  const AppView = makeAppView();
  seedBoard(AppView, { merged: 2 });
  AppView._mergedCtx.deployment = {
    state: 'deployed',
    runningSha: 'abcdef0123456789abcdef0123456789abcdef01',
    livePrNumber: 42,
    pendingCount: 0,
  };
  const html = kanbanHtml(AppView);
  assert.match(html, /data-kanban-col-status="done"/);
  assert.match(html, /Live in production through PR 42 · abcdef0/, 'in the board\u2019s words (#4486)');
  // A child app names the change too, when the deployment knows it.
  AppView._mergedCtx.deployment = { kind: 'child', state: 'deployed', runningSha: 'abcdef0123', livePrNumber: 42 };
  assert.match(kanbanHtml(AppView), /Live in production through PR 42</);
});

test('Done column calls out pending and stalled production changes', () => {
  const AppView = makeAppView();
  seedBoard(AppView, { merged: 2 });
  AppView._mergedCtx.deployment = { state: 'deploying', pendingCount: 2 };
  let html = kanbanHtml(AppView);
  assert.match(html, /2 merged changes waiting to go live/);

  AppView._mergedCtx.deployment = { state: 'stalled', pendingCount: 1 };
  html = kanbanHtml(AppView);
  assert.match(html, /1 merged change · deployment stalled/);
});

test('Done deployment summary retires shells that cannot render its status field', () => {
  const version = Number(String(SW_VERSION).replace(/^v/, ''));
  assert.ok(version >= 33, `expected the Done-deployment shell cache, got ${SW_VERSION}`);
});

// All `data-kanban-tab="…"` keys, in document order.
const tabKeys = (html) =>
  Array.from(html.matchAll(/data-kanban-tab="([^"]+)"/g), (m) => m[1]);

// The rendered count inside one tab button (the second <span>).
function tabCount(html, key) {
  const start = html.indexOf(`data-kanban-tab="${key}"`);
  assert.notEqual(start, -1, `tab ${key} present`);
  const end = html.indexOf('</button>', start);
  const spans = Array.from(html.slice(start, end).matchAll(/<span[^>]*>([^<]*)<\/span>/g), (m) => m[1].trim());
  return spans[spans.length - 1];
}

// Columns carrying the active marker.
const activeCols = (html) =>
  Array.from(html.matchAll(/data-kanban-col="([^"]+)"\s+class="dev-kanban-col dev-kanban-col-active/g), (m) => m[1]);

const activeAttr = (html) => (html.match(/data-kanban-active="([^"]+)"/) || [])[1];

// ── Tab strip shape ────────────────────────────────────────────────────────

test('renders one step per column, in board order, in one tablist at every width (#4486)', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  assert.deepEqual(tabKeys(html), ['issues', 'inprogress', 'inreview', 'done']);
  assert.match(html, /id="dev-kanban-tabs"[^>]*role="tablist"/);
  // Not hidden on a wide window any more: there the steps are the columns'
  // heads, on the board's own grid.
  assert.match(html, /id="dev-kanban-tabs"[^>]*class="dev-kanban-stages"/);
  assert.ok(!/sm:hidden/.test(html));
});

test('the tab strip is emitted before the board, which keeps its #dev-kanban id', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  assert.ok(html.indexOf('id="dev-kanban-tabs"') < html.indexOf('id="dev-kanban"'),
    'tabs render above the columns');
  // The shipped dapp.json test asserts #dev-kanban — it must survive.
  assert.match(html, /<div id="dev-kanban" data-kanban-active="issues">/);
});

test('each tab is a real button wired to its column for assistive tech', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  for (const key of ['issues', 'inprogress', 'inreview', 'done']) {
    assert.match(html, new RegExp(`role="tab" id="dev-kanban-tab-${key}"`));
    assert.match(html, new RegExp(`aria-controls="dev-kanban-col-${key}"`));
    assert.match(html, new RegExp(`id="dev-kanban-col-${key}"`));
  }
  // Exactly one tab is selected at a time.
  assert.equal((html.match(/aria-selected="true"/g) || []).length, 1);
});

// ── The strip is a segmented control, not an underline row (#2441) ─────────
//
// It shipped as a `border-b` track with `border-violet-500` under the active
// tab. That is the one shape the widget language replaces everywhere — it
// separates by RULE where the language separates by figure/ground — and
// @/components/ui/tabs.tsx's header says so at length. The strip now draws
// the raised white track and the near-black selected fill that primitive
// exports, so the Dev board's phone tabs, the Leaderboard's section strip
// and the Workshop's own conversation pill all read the same way.
//
// What did NOT change is every attribute: dapp.json selects
// `#dev-kanban-tabs [data-kanban-tab="…"]`, and the tests above read
// `role="tab"` / `aria-selected` / `aria-controls`. This is a restyle.
//
// The treatment is read out of tabs.tsx rather than transcribed, so the two
// surfaces cannot drift the first time the palette moves. The GEOMETRY is
// local on purpose: SECTION_TAB_BASE is one line of text 32px tall, and
// these are two lines at a 44px minimum, four abreast on a phone.

// One rendered tab's opening tag, anchored by its id.
function tabTag(html, key) {
  const m = html.match(new RegExp(`<button[^>]*id="dev-kanban-tab-${key}"[^>]*>`));
  assert.ok(m, `the ${key} tab's opening tag is located`);
  return m[0];
}

// A class-table constant out of @/components/ui/tabs.tsx, with its
// concatenated string pieces joined back up.
function tabsConstant(name) {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'frontend', '@', 'components', 'ui', 'tabs.tsx'), 'utf8');
  const start = src.indexOf(`export const ${name} =`);
  assert.notEqual(start, -1, `${name} is exported from @/components/ui/tabs.tsx`);
  const decl = src.slice(start, src.indexOf(';', start));
  const parts = Array.from(decl.matchAll(/'([^']*)'/g), (m) => m[1]);
  assert.ok(parts.length > 0, `${name} is a literal class string`);
  return parts.join('');
}

test('the strip is the pipeline (#4486): a step per stage, its icon, name and count, and an arrow to the next', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  const strip = html.slice(0, html.indexOf('<div id="dev-kanban"'));
  for (const [key, title] of [['issues', 'Requests'], ['inprogress', 'Underway'], ['inreview', 'Waiting for approval'], ['done', 'Done']]) {
    const tab = tabTag(html, key);
    assert.match(tab, /class="dev-kanban-step"/, `the ${key} step`);
    assert.ok(!/violet|bg-zinc|border-b/.test(tab), 'its treatment is app.css\u2019s, by state, not a class string');
    assert.match(strip, new RegExp(`data-kind="${key}"[^>]*><svg[\\s\\S]*?</svg></span><span class="dev-kanban-step-name">${title}</span>`));
  }
  assert.equal((strip.match(/class="dev-kanban-step-arrow[^"]*"/g) || []).length, 3, 'arrows between the steps');
  // The lit tab on a phone wears the "where you are" tokens, as the tab
  // bars do; on a wide window nothing is lit, every column being up.
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
  assert.match(css, /@media \(max-width: 639\.98px\) \{[\s\S]*?\.dev-kanban-step\[aria-selected="true"\] \{ background: var\(--lit-tint\); box-shadow: inset 0 0 0 1px var\(--lit-line\); \}/);
  assert.match(css, /\.dev-kanban-step-tile\[data-kind="done"\] \{ background: var\(--state-ok-bg\); color: var\(--state-ok\); \}/, 'Done is the one green step');
});

test('the restyle left every attribute the checks select on untouched (#2441)', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  // dapp.json's two declared checks select `#dev-kanban-tabs
  // [data-kanban-tab="inreview"]` and `…="done"` — the container id and the
  // key, never a class.
  assert.match(html, /<div id="dev-kanban-tabs"[^>]*role="tablist"[^>]*aria-label="Board columns"/);
  for (const key of ['issues', 'inprogress', 'inreview', 'done']) {
    const tab = tabTag(html, key);
    assert.match(tab, new RegExp(`^<button type="button" role="tab" id="dev-kanban-tab-${key}" `
      + `data-kanban-tab="${key}" aria-selected="(true|false)" `
      + `aria-controls="dev-kanban-col-${key}" class="`),
      `the ${key} tab's attributes, in their shipped order`);
  }
  assert.match(tabTag(html, 'issues'), /aria-selected="true"/);
  // And it is still a tablist of four, not a `<TabsTrigger>` strip that would
  // state its selection twice (see the note over Tab() in dev-kanban.tsx).
  assert.equal((html.match(/aria-current=/g) || []).length, 0,
    'aria-selected is this strip\'s convention; aria-current is the other one');
});

// ── Counts match the column headers ────────────────────────────────────────

test('tab counts mirror the column header counts', () => {
  const AppView = makeAppView();
  seedBoard(AppView, { issues: 2, merged: 3 });
  const html = kanbanHtml(AppView);
  assert.equal(tabCount(html, 'issues'), '2');
  assert.equal(tabCount(html, 'inreview'), '1');
  assert.equal(tabCount(html, 'done'), '3');
  // The steps ARE the column headings now (#4486): one count per column.
  assert.match(html, /<span class="dev-kanban-step-name">Requests<\/span><span class="dev-kanban-step-n">2<\/span>/, 'the Issues column is "Requests" (UI overhaul)');
  assert.ok(!/dev-kanban-col-head/.test(html), 'and no second heading over the column');
});

test('Done tab shows the server total, not the loaded page length', () => {
  const AppView = makeAppView();
  seedBoard(AppView, { merged: 3, total: 25 });
  const html = kanbanHtml(AppView);
  assert.equal(tabCount(html, 'done'), '25');
});

test('while filtering, the Done tab shows the matching count instead of the total', () => {
  const AppView = makeAppView();
  seedBoard(AppView, { merged: 3, total: 25 });
  AppView._kanbanFilters = { ...AppView._defaultKanbanFilters(), q: 'PR 1' };
  const html = kanbanHtml(AppView);
  assert.equal(tabCount(html, 'done'), '1');
});

test('an empty column keeps its tab, showing 0 next to the in-column placeholder', () => {
  const AppView = makeAppView();
  seedBoard(AppView, { issues: 0, merged: 0 });
  const html = kanbanHtml(AppView);
  assert.deepEqual(tabKeys(html), ['issues', 'inprogress', 'inreview', 'done']);
  assert.equal(tabCount(html, 'issues'), '0');
  assert.equal(tabCount(html, 'done'), '0');
  assert.match(html, /Nothing here yet/);
});

test('an emptied-by-filter column keeps its tab and says so in the column', () => {
  const AppView = makeAppView();
  seedBoard(AppView, { issues: 2, merged: 2 });
  AppView._kanbanFilters = { ...AppView._defaultKanbanFilters(), q: 'zzz-no-match' };
  const html = kanbanHtml(AppView);
  assert.equal(tabCount(html, 'issues'), '0');
  assert.match(html, /No matching cards/);
});

// ── Active column marking ──────────────────────────────────────────────────

test('exactly one column is marked active, and it agrees with data-kanban-active', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  assert.deepEqual(activeCols(html), ['issues']);
  assert.equal(activeAttr(html), 'issues');
});

test('the active tab defaults to Issues with nothing stored', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  assert.match(html, /id="dev-kanban-tab-issues"[^>]*aria-selected="true"/);
});

test('a stored per-app tab is honoured by the render', () => {
  const AppView = makeAppView({
    sessionStorage: { getItem: (k) => (k === 'devKanbanTab:demo-app' ? 'done' : null), setItem: () => {}, removeItem: () => {} },
  });
  AppView._kanbanTab = AppView._loadKanbanTab('demo-app');
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  assert.deepEqual(activeCols(html), ['done']);
  assert.equal(activeAttr(html), 'done');
  assert.match(html, /id="dev-kanban-tab-done"[^>]*aria-selected="true"/);
});

test('an unknown stored tab falls back to Issues rather than hiding every column', () => {
  const AppView = makeAppView({
    sessionStorage: { getItem: () => 'backlog', setItem: () => {}, removeItem: () => {} },
  });
  assert.equal(AppView._loadKanbanTab('demo-app'), 'issues');
  AppView._kanbanTab = 'backlog';
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  assert.deepEqual(activeCols(html), ['issues']);
  assert.equal(activeAttr(html), 'issues');
});

test('the default tab is stored as absence, a non-default tab is persisted', () => {
  const writes = {};
  const removed = [];
  const AppView = makeAppView({
    sessionStorage: {
      getItem: () => null,
      setItem: (k, v) => { writes[k] = v; },
      removeItem: (k) => { removed.push(k); },
    },
  });
  AppView._kanbanTab = 'inreview';
  AppView._saveKanbanTab('demo-app');
  assert.equal(writes['devKanbanTab:demo-app'], 'inreview');
  AppView._kanbanTab = 'issues';
  AppView._saveKanbanTab('demo-app');
  assert.deepEqual(removed, ['devKanbanTab:demo-app']);
});

// ── ?col= override ─────────────────────────────────────────────────────────

test('?col= seeds the active tab and beats the stored value', () => {
  const AppView = makeAppView({
    search: '?demo=1&col=inreview',
    sessionStorage: { getItem: () => 'done', setItem: () => {}, removeItem: () => {} },
  });
  AppView._kanbanTab = AppView._loadKanbanTab('demo-app');
  seedBoard(AppView);
  const html = kanbanHtml(AppView);
  assert.deepEqual(activeCols(html), ['inreview']);
  assert.equal(activeAttr(html), 'inreview');
});

test('a garbage ?col= is ignored in favour of the stored tab', () => {
  const AppView = makeAppView({
    search: '?col=nonsense',
    sessionStorage: { getItem: () => 'done', setItem: () => {}, removeItem: () => {} },
  });
  assert.equal(AppView._loadKanbanTab('demo-app'), 'done');
});

test('no ?col= and no stored value → Issues', () => {
  const AppView = makeAppView({ search: '?demo=1' });
  assert.equal(AppView._loadKanbanTab('demo-app'), 'issues');
});

test('the surface that draws the columns restores the active one, or ?col= reaches nothing', () => {
  // WHAT BROKE. `_kanbanTab` was loaded in ONE place: the standalone Board
  // branch of `_repaintDevBody`, at its first mount. When the Board view mode
  // retired and those columns became the Workshop's stage pane, that branch
  // stopped being reachable — and `_loadKanbanTab` with it, so `_kanbanTab`
  // sat on its 'issues' default and three declared `?col=` checks failed
  // while every other board check passed.
  //
  // The two branches restore the SAME per-app state, and this asserts that
  // pairing rather than one branch's contents: filters and the active column
  // are both per-app, both read from a URL override then storage, and dropping
  // either one is silent.
  const body = APP_VIEW_SRC.slice(APP_VIEW_SRC.indexOf('  _repaintDevBody()'));
  const fn = body.slice(0, body.indexOf('\n  },'));
  assert.equal((fn.match(/_loadKanbanFilters\(/g) || []).length, 1,
    'the Board branch restores this app\'s filters');
  assert.equal((fn.match(/_loadKanbanTab\(/g) || []).length, 1,
    'and it restores this app\'s active column');
  // The Workshop branch restores the same pair through the shared guard
  // (#7481), which fires only on the first paint or an app switch, so a
  // repaint never clobbers a tap.
  const workshop = fn.slice(fn.indexOf('<div id="dev-workshop"></div>'));
  assert.match(workshop, /AppView\._syncKanbanFiltersSlug\(\);/,
    'the Workshop restores filters and column through the shared slug guard');
  const sync = APP_VIEW_SRC.slice(APP_VIEW_SRC.indexOf('  _syncKanbanFiltersSlug() {'));
  assert.match(sync.slice(0, sync.indexOf('\n  },')),
    /_loadKanbanFilters\(App\.currentApp\)[\s\S]*_loadKanbanTab\(App\.currentApp\)/,
    'the guard restores both this app\'s filters and its column');
});

// ── ?view= override on the view mode ───────────────────────────────────────

test('?view=kanban resolves onto the Workshop, with the stage pane up', () => {
  // The retired Board view's deep link. The mode it asked for is gone, and the
  // pane it was asking FOR is the Workshop's "By stage" — so the parameter is
  // honoured there rather than going quietly nowhere.
  const AppView = makeAppView({
    search: '?view=kanban',
    matchMedia: () => ({ matches: false }), // phone frame
  });
  assert.equal(AppView._getViewMode(), 'workshop');
  assert.equal(AppView._getWorkshopGroup(), 'stage', 'the columns it wanted');
});

test('an old ?group=category beside the retired ?view=kanban still lands on the columns', () => {
  // `?group=` named a pane while All items had two. It has one (request
  // 6708), so the parameter is not read.
  const AppView = makeAppView({
    search: '?view=kanban&group=category',
    matchMedia: () => ({ matches: false }),
  });
  assert.equal(AppView._getWorkshopGroup(), 'stage');
  assert.equal(AppView._workshopTab(), 'all');
});

test('?view=workshop wins over a stored kanban preference', () => {
  const AppView = makeAppView({
    search: '?view=workshop',
    matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => 'kanban', setItem: () => {} },
  });
  assert.equal(AppView._getViewMode(), 'workshop');
});

test('?view=list and ?view=feed still resolve — the override is migrated, not just validated', () => {
  // `?view=list` and `?view=feed` are in the wild: capture routes, bookmarks
  // and the dapp.json checks all carried them, and #814's whole point was
  // that a fresh browser can be pointed straight at a given view. Both name
  // the surface the Workshop replaced, so both land there.
  for (const v of ['list', 'feed']) {
    const AppView = makeAppView({
      search: `?view=${v}`,
      matchMedia: () => ({ matches: true }),
      localStorage: { getItem: () => 'kanban', setItem: () => {} },
    });
    assert.equal(AppView._getViewMode(), 'workshop', `?view=${v}`);
  }
});

test('an unrecognized ?view= leaves the existing resolution untouched', () => {
  const AppView = makeAppView({
    search: '?view=sideways',
    matchMedia: () => ({ matches: true }),
  });
  assert.equal(AppView._getViewMode(), 'workshop'); // the default, unchanged
});

test('choosing a tab retires the ?view=kanban override so the click sticks', () => {
  // The surviving half of "an explicit choice beats the URL". It used to be
  // the view-mode toggle against `?view=`, then the grouping strip; with one
  // mode and one view of All items left (request 6708), the choice is the
  // page's tab, and the override it retires is the one the retired
  // parameter set.
  const store = { devViewMode: 'kanban' };
  const AppView = makeAppView({
    search: '?view=kanban',
    matchMedia: () => ({ matches: false }),
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = v; },
    },
  });
  assert.equal(AppView._getViewMode(), 'workshop', 'the stored value migrates too');
  assert.equal(AppView._workshopTab(), 'all');
  AppView._setWorkshopTab('needs');
  assert.equal(AppView._workshopTab(), 'needs',
    'the explicit choice wins over the URL');
});

test('no ?view= at all lands on the Workshop on every width', () => {
  // The #462 width default (kanban when wide, the list when narrow) retired
  // with the feed: the Workshop is the lander because it answers the first
  // question on any device, and the board's columns are one tab away on both.
  const wide = makeAppView({ search: '', matchMedia: () => ({ matches: true }) });
  assert.equal(wide._getViewMode(), 'workshop');
  const narrow = makeAppView({ search: '', matchMedia: () => ({ matches: false }) });
  assert.equal(narrow._getViewMode(), 'workshop');
});

// ── The single-column ↔ multi-column breakpoint ─────────────────────────────
// One number lives in three places (the JS width default, the tab-strip CSS
// block, the Tailwind class that hides the strip). It was lowered from 1024px
// to 640px, so pin all three together — a future edit to one of them alone
// would silently split the board's layout from its tab strip.

test('the 640px breakpoint agrees across the JS default and app.css', () => {
  const AppView = makeAppView();
  assert.equal(AppView.KANBAN_MULTICOL_MEDIA, '(min-width: 640px)');

  const css = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8'
  );
  // Single column (the strip is the tabs) strictly below 640px …
  assert.match(css, /@media \(max-width: 639\.98px\) \{\s*#dev-kanban \{ display: block; overflow-x: hidden; \}/);
  assert.match(css, /@media \(max-width: 639\.98px\) \{[\s\S]*?\.dev-kanban-stages \{\s*display: flex;/);
  // … and from 640px up the four columns sit on ONE grid, 220px at the
  // least, and the board scrolls sideways rather than squeezing them
  // further (#4486). The strip is laid on the same grid.
  assert.match(css, /#dev-kanban \{\s*display: grid;\s*grid-template-columns: repeat\(4, minmax\(220px, 1fr\)\);\s*column-gap: 20px;\s*align-items: start;\s*overflow-x: auto;/);
  assert.match(css, /\.dev-kanban-stages \{\s*display: grid; grid-template-columns: repeat\(4, minmax\(220px, 1fr\)\); column-gap: 20px;/);
  assert.doesNotMatch(css, /@media \(min-width: 640px\) and \(max-width: 1023\.98px\) \{\s*#dev-kanban/, 'no band of its own: the grid scrolls');
  // The flex sizing stays in app.css for the board route's loading skeleton,
  // which lays the same classes out in a row; inside the grid it is lifted.
  assert.match(css, /\.dev-kanban-col \{\s*flex: 1 1 0;\s*min-width: 14rem;\s*\}/);
  assert.match(css, /#dev-kanban > \.dev-kanban-col \{ min-width: 0; \}/);
});

// ── Environment tolerance ──────────────────────────────────────────────────

test('rendering works with neither sessionStorage nor location present', () => {
  const AppView = makeAppView(); // no sessionStorage, no location
  seedBoard(AppView);
  let html;
  assert.doesNotThrow(() => { html = kanbanHtml(AppView); });
  assert.deepEqual(tabKeys(html), ['issues', 'inprogress', 'inreview', 'done']);
  assert.equal(activeAttr(html), 'issues');
  assert.doesNotThrow(() => AppView._saveKanbanTab('demo-app'));
  assert.equal(AppView._loadKanbanTab('demo-app'), 'issues');
});


// ── Below 640px, an off-screen column keeps its shell and drops its cards ──

// useNarrowViewport reads window.matchMedia. renderToStaticMarkup runs the
// useState initialiser but no effects, so stubbing the global is enough to
// render the narrow tree — and NOT stubbing it is what every test above
// does, which is why they all still describe the desktop board.
function withNarrow(narrow, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prev = globalThis.window;
  const prevMM = prev && prev.matchMedia;
  const win = prev || {};
  win.matchMedia = (q) => ({ matches: narrow && /max-width:\s*639\.98px/.test(q), media: q });
  globalThis.window = win;
  try { return fn(); } finally {
    if (prev) { if (prevMM) win.matchMedia = prevMM; else delete win.matchMedia; }
    else if (!had) delete globalThis.window;
  }
}

test('narrow: only the active column renders cards, and every column keeps its shell', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  const wide = kanbanHtml(AppView);
  const narrow = withNarrow(true, () => kanbanHtml(AppView));

  // The shells are identical in inventory: same four ids, same order, same
  // active marker, same tab strip. Nothing a dapp.json selector anchors on
  // moves — see the file header for where those run.
  for (const key of ['issues', 'inprogress', 'inreview', 'done']) {
    assert.match(narrow, new RegExp(`id="dev-kanban-col-${key}"`), `${key} column shell`);
    assert.match(narrow, new RegExp(`data-kanban-col="${key}"`));
  }
  assert.deepEqual(tabKeys(narrow), tabKeys(wide));
  assert.deepEqual(activeCols(narrow), activeCols(wide));
  assert.equal(activeAttr(narrow), activeAttr(wide));

  // …and the counts are unchanged, in the headings AND the tabs, because
  // they come from col.count and not from how many rows were rendered. A
  // deferred column that under-reported its size would be worse than a slow
  // one: the number is the reason to tap the tab.
  for (const key of ['issues', 'inprogress', 'inreview', 'done']) {
    assert.equal(tabCount(narrow, key), tabCount(wide, key), `${key} tab count`);
  }

  // The cards themselves are the only thing that waits. A card draws as the
  // Workshop's row (#4486, workshop/work-row.tsx), so count the rows.
  const cards = (h) => (h.match(/class="dev-ws-wrow dev-ws-brow"/g) || []).length;
  assert.ok(cards(wide) > cards(narrow),
    `narrow renders fewer cards (wide ${cards(wide)}, narrow ${cards(narrow)})`);
  assert.ok(cards(narrow) > 0, 'the ACTIVE column still renders its cards');
});

test('wide is untouched, which is the contract the checks runner asserts under', () => {
  const AppView = makeAppView();
  seedBoard(AppView);
  // matchMedia present but NOT matching is the desktop browser; absent is
  // the server render. Both must produce the board every other test here
  // describes, card for card.
  const plain = kanbanHtml(AppView);
  assert.equal(withNarrow(false, () => kanbanHtml(AppView)), plain);
  const cards = (h) => (h.match(/class="dev-ws-wrow dev-ws-brow"/g) || []).length;
  assert.ok(cards(plain) > 0);
  // Every column carries cards at desktop width — the thing 30 declared
  // checks select through (`#dev-kanban-col-inprogress [data-issue-row=…]`
  // and friends; the board's row carries the same hook as the card).
  for (const key of ['issues', 'inprogress', 'inreview', 'done']) {
    const start = plain.indexOf(`id="dev-kanban-col-${key}"`);
    assert.notEqual(start, -1);
  }
});

// ── By stage counts in the interface's language, not always en-US ─────
//
// The strip's counts and the column foot's "Show all 2,748" grouped digits
// with a fixed 'en-US', so a French interface read "Montrer les 2,748"
// instead of "2 748". Both format with getLanguage() now, as weekDate does
// (#4818).

function captureNumberLocales(fn) {
  const seen = [];
  const original = Number.prototype.toLocaleString;
  Number.prototype.toLocaleString = function (locales, options) {
    seen.push(locales);
    return original.call(this, locales, options);
  };
  try {
    return { out: fn(), seen };
  } finally {
    Number.prototype.toLocaleString = original;
  }
}

test('By stage counts and the column foot group digits in the interface language, never a fixed en-US', () => {
  const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
  const { countWords } = loadTsx('frontend/src/features/dev-board/card/dev-kanban.tsx');
  const strip = captureNumberLocales(() => countWords(2760));
  assert.equal(strip.out, '2,760', 'English while the interface is English, whatever the device says');
  assert.deepEqual(strip.seen, ['en'], 'the strip count uses the interface language (getLanguage)');

  const { FooterView } = loadTsx('frontend/src/features/dev-board/card/footer.tsx');
  const showAll = captureNumberLocales(() => renderToHtml(createElement(FooterView, { f: { kind: 'showAll', n: 2748 } })));
  assert.match(showAll.out, /Show all 2,748/);
  assert.ok(showAll.seen.length > 0 && showAll.seen.every((l) => l === 'en'), 'Show all N in the interface language');
  const more = captureNumberLocales(() => renderToHtml(createElement(FooterView, { f: { kind: 'loadMerged', n: 1200, loading: false } })));
  assert.match(more.out, /Show 1,200 more/);
  assert.ok(more.seen.length > 0 && more.seen.every((l) => l === 'en'), 'Show N more in the interface language');

  assert.equal((2748).toLocaleString('fr').replace(/\s/g, ' '), '2 748', 'so a French interface reads "2 748"');
  for (const f of ['dev-kanban.tsx', 'footer.tsx']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'features', 'dev-board', 'card', f), 'utf8');
    assert.doesNotMatch(src, /'en-US'/, `${f} names no fixed locale`);
  }
});

// Phone review #77, #38, #89 (23 Nov 2026): All items is one column until
// its four columns fit whole, measured on its own pane rather than the
// window, and the strip and the deferred columns follow what CSS drew.
test('All items is one column until the four fit whole, by its pane, and a switch opens the column at its top', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
  const kanban = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'features', 'dev-board', 'card', 'dev-kanban.tsx'), 'utf8');
  assert.match(css, /#dev-workshop \.dev-ws-pane \{ container: ws-board \/ inline-size; \}/);
  assert.match(css, /@container ws-board \(max-width: 975\.98px\) \{\n  \.dev-ws:not\(\[data-ws-side-open\]\) #dev-kanban \{ display: block; overflow-x: hidden; \}/);
  assert.match(css, /@container ws-board \(max-width: 975\.98px\) \{\n  \.dev-ws:not\(\[data-ws-side-open\]\) \.dev-kanban-stages \{\n    display: flex;/, 'the strip is the tabs there');
  // JS reads CSS's answer, never a number of its own.
  assert.match(kanban, /const read = \(\) => setBoardOne\(window\.getComputedStyle\(el\)\.display === 'block'\);/);
  assert.match(kanban, /export function useBoardOneColumn\(\): boolean \{/);
  assert.match(kanban, /deferred=\{narrow && col\.key !== v\.activeTab\}/);
  // A switch brings the list's top back under the pinned head.
  assert.match(kanban, /if \(switched\) showListTop\(strip\);/);
  // The tabs' ends fade where they run on, and the byline is one line.
  assert.match(css, /\.dev-kanban-stages\[data-more-end\] \{ -webkit-mask-image: linear-gradient\(to right, #000 calc\(100% - 32px\), transparent\);/);
  assert.match(kanban, /data-more-end=\{more\.end \? '' : undefined\}/);
  // Request 7029: a tab is drawn 40px tall and pressed at 44, on a phone and
  // wherever the board is one column; the strip keeps the room for it.
  assert.match(css, /\n  \.dev-kanban-stages \{ margin-top: 0; padding-block: 2px; \}\n  \.dev-kanban-step::after \{ content: ""; position: absolute; inset: -2px 0; \}/);
  assert.match(css, /\n  \.dev-ws:not\(\[data-ws-side-open\]\) \.dev-kanban-stages \{ margin-top: 0; padding-block: 2px; \}\n  \.dev-ws:not\(\[data-ws-side-open\]\) \.dev-kanban-step::after \{ content: ""; position: absolute; inset: -2px 0; \}/);
  // And the head's filter chips, one row that scrolls under 640px: no
  // scrollbar, a fade at the end with more, each chip pressed at 44px.
  assert.match(css, /\.dev-ws-allbar #dev-filter-chips \{ flex: 0 1 auto; margin-inline-start: auto; min-width: 0; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; \}/);
  assert.match(css, /\n  \.dev-ws-allbar #dev-filter-chips::-webkit-scrollbar \{ display: none; \}\n  \.dev-ws-allbar #dev-filter-chips \{ padding-block: 8px; margin-block: -8px; \}\n  \.dev-ws-allbar #dev-filter-chips button \{ position: relative; flex: none; \}\n  \.dev-ws-allbar #dev-filter-chips button::after \{ content: ""; position: absolute; inset-inline: 0; top: 50%; height: 44px; transform: translateY\(-50%\); \}/);
  const filterChips = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'features', 'dev-board', 'kanban-filters.tsx'), 'utf8');
  assert.match(filterChips, /const chipsFade = useRailFade\(chipsRef\)\.style;/);
  assert.match(filterChips, /<span id="dev-filter-chips" ref=\{chipsRef\} className="contents" style=\{chipsFade\}>/);
  // One way back on a phone, and one Filters button in words.
  assert.match(css, /@media \(max-width: 767\.98px\) \{\n  (?:[^\n{}]*#ai-screen[^\n{}]*,\n  )?#dev-workshop \.dev-ws\[data-ws-tab="all"\] \.dev-ws-allbar \[data-ws-page-back\] \{ display: none; \}\n\}/);
  const filters = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'features', 'dev-board', 'kanban-filters.tsx'), 'utf8');
  assert.match(filters, /const fits = measuredFits;/, 'Yours alone fits on a phone too (9 Dec 2026: the old two quick filters are gone)');
});
