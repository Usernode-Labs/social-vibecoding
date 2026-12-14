// Fetch-on-demand recovery for opening a proposal that isn't in any cached
// client list (the Completed list is keyset-paginated, so a merged proposal
// beyond the first page is unresolvable from state). Covers the app-view.js
// changes:
//   1. _fetchProposalById() loads one proposal, caches it in _topicProposal,
//      and seeds the inline vote snapshot — so _findTopicItem() resolves it.
//   2. _findTopicItem() consults _topicProposal last, keyed by id (a stale
//      one from another topic never resolves).
//   3. _refreshTopicOnDemandRow re-reads a row the lists cannot supply.
// The full page's open, which tried the fetch before falling back to the
// forum, went with that page in stage 6 of one thread host (13 Dec 2026).
//
// app-view.js is a plain browser script; we load its source into a vm
// context with the external globals stubbed (same approach as
// merged-discussion.test.js).
//
// Run with: node --test tests/proposal-fetch-on-demand.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'),
  'utf8'
);

function makeEl(id) {
  return {
    id,
    innerHTML: '',
    scrollTop: 0,
    _handlers: {},
    addEventListener(type, fn) { this._handlers[type] = fn; },
    querySelector() { return null; },
    querySelectorAll() { return { forEach() {} }; },
    scrollTo() {},
  };
}

// `fetchImpl` lets each test script the network. `thread` is the element
// returned for #dev-topic-thread.
function makeAppView({ fetchImpl, thread = null } = {}) {
  const els = {};
  const getEl = (id) => {
    if (id in els) return els[id];
    els[id] = makeEl(id);
    return els[id];
  };
  const switchTabCalls = [];
  const sandbox = {
    console,
    relTime: () => 'just now',
    URLSearchParams,
    location: { search: '' },
    App: {
      user: { id: 1 }, currentApp: 'demo',
      switchTab(...a) { switchTabCalls.push(a); },
    },
    Kudos: { renderButton: () => '<button class="kudos">k</button>' },
    GroupChat: {
      unmountThread() {},
      mountThread(opts) { sandbox.__mountOpts = opts; },
      refreshVoteControls() { sandbox.__refreshed = (sandbox.__refreshed || 0) + 1; },
    },
    document: {
      getElementById: (id) => (id === 'dev-topic-thread' ? thread : getEl(id)),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
      addEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} },
    },
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => ({}) })),
    requestAnimationFrame: (fn) => fn(),
    alert() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = { slug: 'demo' };
  return { AppView, sandbox, els, switchTabCalls };
}

const mergedRow = (over) => ({
  id: 9100024,
  pr_number: 910124,
  pr_title: '[Mock] Completed: an older merged proposal',
  username: 'evan',
  user_id: 9,
  status: 'merged',
  created_at: '2026-05-01T00:00:00Z',
  yes_count: 2,
  no_count: 0,
  chat_count: 3,
  ...over,
});

test('_fetchProposalById caches the row, seeds voteState, and is resolvable', async () => {
  const row = mergedRow();
  const { AppView, sandbox } = makeAppView({
    fetchImpl: async (url) => {
      assert.match(url, /\/api\/apps\/demo\/proposals\/9100024/, 'hits the by-id endpoint');
      return { ok: true, json: async () => ({ proposal: row }) };
    },
  });
  AppView.voteState = { bySession: {}, byPrNumber: {} };

  const out = await AppView._fetchProposalById(9100024);
  assert.equal(out.id, 9100024, 'returns the row');
  assert.equal(AppView._topicProposal.id, 9100024, 'cached in _topicProposal');
  assert.equal(AppView.voteState.bySession['9100024'], row, 'vote snapshot seeded by id');
  assert.equal(AppView.voteState.byPrNumber['910124'], row, 'vote snapshot seeded by pr_number');
  assert.ok(sandbox.__refreshed >= 1, 'vote controls refreshed');

  // _findTopicItem now resolves it (nothing in _proposals/_merged).
  AppView._devTopic = { kind: 'proposal', id: 9100024 };
  AppView._proposals = [];
  AppView._merged = [];
  assert.equal(AppView._findTopicItem(), row, 'resolved via _topicProposal');
});

test('_findTopicItem ignores a stale _topicProposal from another topic', () => {
  const { AppView } = makeAppView();
  AppView._proposals = [];
  AppView._merged = [];
  AppView._topicProposal = mergedRow({ id: 777 });
  AppView._devTopic = { kind: 'proposal', id: 9100024 };
  assert.equal(AppView._findTopicItem(), null, 'mismatched id does not resolve');
});

test('_fetchProposalById returns null and leaves cache untouched on a 404', async () => {
  const { AppView } = makeAppView({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: 'Proposal not found' }) }),
  });
  const out = await AppView._fetchProposalById(123);
  assert.equal(out, null);
  assert.equal(AppView._topicProposal, null, 'cache untouched');
});

// ── The cache goes stale, and nothing refreshed it ─────────────────────
//
// _topicProposal is written once when the topic opens and cleared only by
// openTopic. _loadDevData refreshes the LISTS, so a topic resolving from
// _proposals or _merged repaints live on every WS event; one resolving from
// this cache repainted a snapshot frozen at page-open, forever. The checks
// badge, the vote tally and the merge state all sat still until reload.
//
// _refreshTopicOnDemandRow closes it, on the same trigger that refreshes the
// lists — and only when the lists genuinely do not hold the row.

test('_refreshTopicOnDemandRow re-fetches the row the lists cannot supply', async () => {
  let fetches = 0;
  const { AppView } = makeAppView({
    fetchImpl: async (url) => {
      fetches += 1;
      assert.match(url, /\/api\/apps\/demo\/proposals\/9100024/);
      return { ok: true, json: async () => ({ proposal: mergedRow({ check_state: 'pending' }) }) };
    },
  });
  AppView._proposals = [];
  AppView._merged = [];
  AppView._topicProposal = mergedRow({ check_state: 'passing' });
  AppView._devTopic = { kind: 'proposal', id: 9100024 };

  await AppView._refreshTopicOnDemandRow();
  assert.equal(fetches, 1, 'the stale row is re-fetched');
  assert.equal(AppView._findTopicItem().check_state, 'pending',
    'and the topic now resolves to the LIVE state, not the opening snapshot');
});

test('it costs nothing when a list already holds the row', async () => {
  let fetches = 0;
  const { AppView } = makeAppView({ fetchImpl: async () => { fetches += 1; return { ok: false }; } });
  AppView._devTopic = { kind: 'proposal', id: 9100024 };
  AppView._topicProposal = mergedRow();

  // _proposals wins in _findTopicItem, so a refetch would be a wasted
  // request for the row that is about to be ignored anyway.
  AppView._proposals = [mergedRow()];
  AppView._merged = [];
  await AppView._refreshTopicOnDemandRow();
  assert.equal(fetches, 0, 'no fetch while the open list holds it');

  AppView._proposals = [];
  AppView._merged = [mergedRow()];
  await AppView._refreshTopicOnDemandRow();
  assert.equal(fetches, 0, 'nor while the merged page holds it');
});

test('it does not fetch for kinds that have no on-demand cache', async () => {
  let fetches = 0;
  const { AppView } = makeAppView({ fetchImpl: async () => { fetches += 1; return { ok: false }; } });
  AppView._proposals = [];
  AppView._merged = [];
  AppView._topicProposal = mergedRow();

  for (const kind of ['issue', 'session']) {
    AppView._devTopic = { kind, id: 9100024 };
    await AppView._refreshTopicOnDemandRow();
  }
  assert.equal(fetches, 0, 'issues and sessions resolve from lists _loadDevData owns');
});

test('a mismatched cache is not refreshed on its own', async () => {
  let fetches = 0;
  const { AppView } = makeAppView({ fetchImpl: async () => { fetches += 1; return { ok: false }; } });
  AppView._proposals = [];
  AppView._merged = [];
  AppView._topicProposal = mergedRow({ id: 777 });
  AppView._devTopic = { kind: 'proposal', id: 9100024 };
  await AppView._refreshTopicOnDemandRow();
  assert.equal(fetches, 0,
    'the cache belongs to another topic — _findTopicItem would reject it anyway');
});

test('a shown topic refreshes its own row, not the board', () => {
  // #6604: what is shown re-reads its own row instead of loading the whole
  // board behind one thread. The topic page's branch of refreshDevData did
  // it there until stage 7 of one thread host; the panel's path is
  // refreshShownTopic.
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');
  const shown = src.slice(src.indexOf('  refreshShownTopic(live) {'), src.indexOf('  refreshOpenChangeForRelease(slug) {'));
  assert.doesNotMatch(shown, /_loadDevData/, 'no board load behind a thread');
  assert.match(shown, /if \(!live\.devRead\) AppView\._refreshOpenRequestRow\(\);/, 'a request re-reads its own row');
  assert.match(shown, /if \(!ids \|\| !ids\.has\(id\)\) AppView\._tellChangePage\(id\);/, 'a change page re-reads its own');
  assert.doesNotMatch(src, /App\.currentSubTab === 'topic'/);
});
