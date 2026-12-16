// Leaderboard points and rankings update in place as rebuilt standings land.
//
// A `standings_update` WS event reaches the open Leaderboard pane, which
// re-reads itself fresh and silently; when the live socket is down an open
// event tab quietly re-checks every 20 seconds while the tab is visible.
//
// Run with: node --test tests/standings-live-updates.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { englishPlatformI18n } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const LB_SRC = read('frontend/src/features/leaderboard/leaderboard.js');
const TOPO_SRC = read('frontend/src/features/leaderboard/topochain-leaderboard.js');
const APP_SRC = read('public/js/app.js');

const settle = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r));
};

function loadLeaderboard({ doc = { hidden: false, getElementById: () => null }, app = {} } = {}) {
  const intervals = new Map();
  let nextTimer = 1;
  const clearCalls = [];
  const documentObj = { ...doc, addEventListener() {} };
  const windowObj = {
    App: app,
    document: documentObj,
    location: { hash: '', startsWith: () => false },
    history: { replaceState() {}, pushState() {} },
    PlatformI18n: englishPlatformI18n(),
    setInterval: (fn, ms) => { const id = nextTimer++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { clearCalls.push(id); intervals.delete(id); },
  };
  // Classic scripts resolve their bare globals on window; `with` gives the
  // same dynamic lookup as a browser global.
  const LB = new Function('window', `with (window) {\n${LB_SRC}\n}\nreturn window.Leaderboard;`)(windowObj);
  return { LB, windowObj, documentObj, intervals, clearCalls };
}

function loadTopochain({ windowProps = {} } = {}) {
  const store = {
    state: { mounted: false, body: null, drill: null },
    patches: [],
    set(patch) { this.state = { ...this.state, ...patch }; this.patches.push(patch); },
    get() { return this.state; },
    subscribe: () => () => {},
    setFlush: () => {},
  };
  const windowObj = { ...windowProps };
  const documentObj = { addEventListener() {} };
  windowObj.document = documentObj;
  const TL = new Function(
    'window', 'document', 'PlatformI18n', 'URLSearchParams',
    `${TOPO_SRC}\nreturn TopochainLeaderboard;`,
  )(windowObj, documentObj, englishPlatformI18n(), URLSearchParams);
  TL._store = store;
  return { TL, store, windowObj };
}

const row = (rank, rowRef, extra = {}) => ({
  rank, row_ref: rowRef, display_name: `name-${rowRef}`, total_points: 1000 - rank,
  is_non_podium: false, two_factor: false, ...extra,
});

const boardPage = (rows, page, totalPages, extra = {}) => ({
  status: 200,
  ok: true,
  data: {
    success: true,
    data: {
      event: { id: 10, type: 'season', display_leaderboard: true, ...(extra.event || {}) },
      leaderboard: rows,
      ...(extra.viewer_row ? { viewer_row: extra.viewer_row } : {}),
    },
    meta: { page, total_pages: totalPages },
  },
});

test('app.js dispatches standings_update to Leaderboard.refreshStandings', () => {
  const start = APP_SRC.indexOf('App.eventsWs.onmessage =');
  const end = APP_SRC.indexOf('App.eventsWs.onclose', start);
  const body = APP_SRC.slice(start, end > start ? end : start + 20000);
  assert.match(body,
    /case 'standings_update':[\s\S]{0,400}?window\.Leaderboard\?\.refreshStandings\?\.\(data\);/,
    'the socket handler forwards the event with its payload');
});

test('refreshStandings routes each event tab and leaves Kudos-only refresh() untouched', () => {
  const { LB, windowObj } = loadLeaderboard();
  const calls = [];
  LB._open = true;
  LB.section = 'topochain';
  windowObj.TopochainLeaderboard = {
    _isSeasonBoard: () => false,
    loadLeaderboard(opts) { calls.push(['standings', opts]); },
  };
  windowObj.TopochainEventContext = { eventId: 5 };
  windowObj.TopochainChallenges = { loadChallenges(opts) { calls.push(['challenges', opts]); } };
  LB._myStanding = { load(opts) { calls.push(['standing', opts]); } };

  // Closed screen: nothing happens.
  LB._open = false;
  LB.refreshStandings({ eventIds: [5] });
  assert.equal(calls.length, 0);
  LB._open = true;

  // Kudos section: not an event tab, regardless of payload.
  LB.section = 'kudos';
  LB.refreshStandings({ eventIds: [5] });
  assert.equal(calls.length, 0);

  // A specific non-season event skips a rebuild that named other events only.
  LB.section = 'topochain';
  LB.refreshStandings({ eventIds: [4] });
  assert.equal(calls.length, 0, 'unrelated event update skipped');
  LB.refreshStandings({ eventIds: [4, 5] });
  assert.deepEqual(calls.pop(), ['standings', { fresh: true, silent: true }]);
  LB.refreshStandings();
  assert.deepEqual(calls.pop(), ['standings', { fresh: true, silent: true }], 'no eventIds: refresh');

  // Season board ignores the event scope filter.
  windowObj.TopochainLeaderboard._isSeasonBoard = () => true;
  LB.refreshStandings({ eventIds: [4] });
  assert.deepEqual(calls.pop(), ['standings', { fresh: true, silent: true }], 'season board refreshes for any rebuild');

  // Challenges: standing card + challenge grid both refresh fresh.
  LB.section = 'challenges';
  LB.refreshStandings({ eventIds: [10] });
  assert.deepEqual(calls, [
    ['standing', { fresh: true, silent: true }],
    ['challenges', { fresh: true }],
  ]);
  calls.length = 0;

  // History: challenges only, no standing card call.
  LB.section = 'challenge-history';
  LB.refreshStandings({ eventIds: [10] });
  assert.deepEqual(calls, [['challenges', { fresh: true }]]);

  // Kudos-only refresh() still bails on event sections.
  calls.length = 0;
  LB.section = 'topochain';
  LB.refresh();
  assert.equal(calls.length, 0, 'kudos_update never reloads an event tab');
});

test('the 20-second fallback re-checks only while open, visible and disconnected', () => {
  const app = { eventsWs: { readyState: 1 } };
  const { LB, windowObj, documentObj, intervals } = loadLeaderboard({ app });
  const refreshes = [];
  LB.refreshStandings = () => { refreshes.push('refresh'); };
  LB.section = 'challenges';
  windowObj.TopochainEventContext = { open() {}, close() {} };
  windowObj.TopochainChallenges = { open() {}, close() {} };

  LB.open();
  assert.equal(intervals.size, 1, 'one timer while an event tab is open');
  const timer = [...intervals.values()][0];
  assert.equal(timer.ms, 20_000);
  assert.equal(LB.STANDINGS_FALLBACK_MS, 20_000);

  // Socket open: no fallback call.
  timer.fn();
  assert.equal(refreshes.length, 0);

  // Socket closed: calls refreshStandings.
  app.eventsWs.readyState = 3;
  timer.fn();
  assert.deepEqual(refreshes, ['refresh']);

  // Hidden tab: skipped.
  documentObj.hidden = true;
  timer.fn();
  assert.equal(refreshes.length, 1, 'hidden tabs do not poll');
  documentObj.hidden = false;

  // Closing the screen clears the timer.
  LB.close();
  assert.equal(intervals.size, 0);
  assert.equal(LB._standingsFallbackTimer, null);

  // Switching to Kudos stops it while the screen stays open.
  windowObj.Kudos = {};
  LB._load = async () => {};
  LB._render = () => {};
  LB.open();
  assert.equal(intervals.size, 1);
  const before = [...intervals.keys()][0];
  LB._setSection('kudos');
  assert.equal(intervals.has(before), false, 'Kudos has no event dimension');
  assert.equal(LB._standingsFallbackTimer, null);

  // Back to an event tab starts it again.
  LB._setSection('topochain');
  assert.equal(intervals.size, 1);
});

test('a silent fresh standings reload swaps all pages in place without a loading flash', async () => {
  const { TL, store } = loadTopochain();
  TL._open = true;
  TL._eventId = () => 10;
  TL._data = {
    event: { id: 10, type: 'season', display_leaderboard: true },
    leaderboard: [row(1, 'a'), row(2, 'b')],
  };
  TL._meta = { page: 1, total_pages: 1 };
  TL._renderBody();
  store.patches.length = 0;

  const calls = [];
  let releasePage2;
  const page2 = new Promise((resolve) => { releasePage2 = resolve; });
  TL.fetchJson = (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/challenges')) {
      return Promise.resolve({ status: 200, ok: true, data: { success: true, data: [] } });
    }
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    if (page === 1) return Promise.resolve(boardPage([row(1, 'b'), row(2, 'a')], 1, 2));
    return page2;
  };

  const loading = TL.loadLeaderboard({ fresh: true, silent: true });
  await settle();
  assert.equal(TL._data.leaderboard.length, 2, 'current board stays until every page is in');
  assert.equal(TL._data.leaderboard[0].row_ref, 'a');
  assert.equal(store.patches.some((p) => p.body && p.body.state === 'loading'), false,
    'no loading placeholder during the in-place refresh');
  assert.ok(calls.some((c) => c.url.includes('page=2')), 'all pages are requested');

  releasePage2(boardPage([row(3, 'c')], 2, 2));
  await loading;
  await settle();
  assert.equal(TL._data.leaderboard.length, 3, 'pages are combined before the swap');
  assert.deepEqual(TL._data.leaderboard.map((r) => r.row_ref), ['b', 'a', 'c']);
  assert.deepEqual(TL._meta, { page: 1, total_pages: 2 });
  assert.equal(store.state.body.state, 'table');
  assert.deepEqual(store.state.body.rows.map((r) => r.user), ['name-b', 'name-a', 'name-c']);
  const challengeCalls = calls.filter((c) => c.url.includes('/api/v4/season-events/10/challenges'));
  assert.equal(challengeCalls.length, 1, 'challenge tally is re-read');
  for (const call of calls) {
    assert.deepEqual(call.init, { cache: 'no-cache' }, `${call.url} bypasses cached answers`);
  }
});

test('a failed silent refresh keeps the current table on screen', async () => {
  const { TL, store } = loadTopochain();
  TL._open = true;
  TL._eventId = () => 10;
  const original = [row(1, 'a'), row(2, 'b')];
  TL._data = { event: { id: 10, type: 'season', display_leaderboard: true }, leaderboard: original };
  TL._meta = { page: 1, total_pages: 2 };
  TL._renderBody();
  store.patches.length = 0;

  // Page 2 fails after page 1 succeeded.
  TL.fetchJson = (url) => {
    if (String(url).includes('/challenges')) return Promise.resolve({ status: 200, ok: true, data: { success: true, data: [] } });
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    if (page === 1) return Promise.resolve(boardPage([row(5, 'z')], 1, 2));
    return Promise.resolve({ status: 500, ok: false, data: { success: false, error: 'boom' } });
  };
  await TL.loadLeaderboard({ fresh: true, silent: true });
  await settle();
  assert.equal(TL._data.leaderboard, original, 'old rows preserved');
  assert.equal(TL._error, null, 'no error banner');
  assert.equal(store.state.body.state, 'table');
  assert.equal(store.state.body.rows[0].user, 'name-a');

  // Page 1 failure (network) is quiet too.
  TL.fetchJson = () => Promise.resolve({ status: 0, ok: false, data: null });
  await TL.loadLeaderboard({ fresh: true, silent: true });
  assert.equal(TL._data.leaderboard, original);
  assert.equal(TL._error, null);
  assert.equal(store.state.body.state, 'table');
});

test('an open drill panel follows the same person across an in-place refresh', async () => {
  const { TL, store } = loadTopochain();
  TL._open = true;
  TL._eventId = () => 10;
  const oldB = row(2, 'b');
  TL._data = {
    event: { id: 10, type: 'season', display_leaderboard: true },
    leaderboard: [row(1, 'a'), oldB],
  };
  TL._meta = { page: 1, total_pages: 1 };
  TL._drillRow = oldB;
  TL._drillActivities = { loading: false, error: null, data: null };
  TL._drillEpoch = { loading: false, error: null, data: null };
  TL._drillProfile = { loading: false, error: null, data: null };
  TL._renderBody();
  TL._renderDrill();
  store.patches.length = 0;

  const refreshedB = { ...row(1, 'b'), display_name: 'name-b' };
  TL.fetchJson = (url) => {
    if (String(url).includes('/challenges')) return Promise.resolve({ status: 200, ok: true, data: { success: true, data: [] } });
    return Promise.resolve(boardPage([refreshedB, row(2, 'a')], 1, 1));
  };
  await TL.loadLeaderboard({ fresh: true, silent: true });
  await settle();
  assert.equal(TL._drillRow, refreshedB, 'drill row rebound to the refreshed row object');
  assert.equal(TL._drillRow.rank, 1);
  assert.equal(TL.drillView().index, 0, 'details render under the moved row');
  assert.equal(store.state.drill.index, 0);

  // A person no longer on the board closes the panel cleanly.
  TL.fetchJson = (url) => {
    if (String(url).includes('/challenges')) return Promise.resolve({ status: 200, ok: true, data: { success: true, data: [] } });
    return Promise.resolve(boardPage([row(1, 'a'), row(2, 'c')], 1, 1));
  };
  await TL.loadLeaderboard({ fresh: true, silent: true });
  await settle();
  assert.equal(TL._drillRow, null, 'gone row closes the drill');
  assert.equal(store.state.drill, null);
});

test('the drill re-matches by wallet/identifier and keeps a viewer opened from viewer_row', async () => {
  const { TL } = loadTopochain();
  TL._open = true;
  TL._eventId = () => 10;
  const walletRow = row(3, null, { wallet_address: '0xabc' });
  TL._data = {
    event: { id: 10, type: 'season', display_leaderboard: true },
    leaderboard: [row(1, 'a'), walletRow],
  };
  TL._meta = { page: 1, total_pages: 1 };
  TL._drillRow = walletRow;
  TL.fetchJson = (url) => {
    if (String(url).includes('/challenges')) return Promise.resolve({ status: 200, ok: true, data: { success: true, data: [] } });
    return Promise.resolve(boardPage([row(1, 'a'), row(2, null, { wallet_address: '0xabc' })], 1, 1));
  };
  await TL.loadLeaderboard({ fresh: true, silent: true });
  await settle();
  assert.equal(TL._drillRow.rank, 2, 'matched by wallet_address when row_ref is absent');

  // Viewer opened from viewer_row while hidden from the shown list.
  const viewerRow = row(5, null, { is_viewer: true, is_non_podium: true });
  const newViewer = row(4, null, { is_viewer: true, is_non_podium: true, display_name: 'name-v' });
  TL._data.leaderboard = [row(1, 'a')];
  TL._data.viewer_row = viewerRow;
  TL._drillRow = viewerRow;
  TL.fetchJson = (url) => {
    if (String(url).includes('/challenges')) return Promise.resolve({ status: 200, ok: true, data: { success: true, data: [] } });
    return Promise.resolve(boardPage([row(1, 'a')], 1, 1, { viewer_row: newViewer }));
  };
  await TL.loadLeaderboard({ fresh: true, silent: true });
  await settle();
  assert.equal(TL._drillRow, newViewer, 'viewer drill stays on the refreshed viewer_row');
});

test('live reads watch the standings pane while open and unregister on close', async () => {
  const watchers = new Set();
  const watched = [];
  const live = {
    watch(fn, opts = {}) {
      watchers.add(fn);
      watched.push(opts);
      return () => watchers.delete(fn);
    },
  };
  const { TL } = loadTopochain({ windowProps: { UsernodeReact: { liveReads: live } } });
  TL._eventId = () => 10;
  const calls = [];
  TL.fetchJson = (url, init) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(boardPage([row(1, 'a')], 1, 1));
  };
  TL.open();
  await settle();
  assert.equal(watchers.size, 1, 'one live-reads watcher registered');
  const reads = watched[0].reads;
  assert.equal(typeof reads, 'function', 'declares the reads it owns');
  assert.equal(reads(new URL('https://x/api/v4/leaderboard?page=1')), true);
  assert.equal(reads(new URL('https://x/api/v4/season-events/10/challenges')), true);
  assert.equal(reads(new URL('https://x/api/v4/other')), false);

  calls.length = 0;
  await Promise.all([...watchers].map((fn) => fn({ reason: 'reconnect', reasons: ['reconnect'], urls: null })));
  assert.ok(calls.some((c) => c.url.includes('/api/v4/leaderboard') && c.init && c.init.cache === 'no-cache'),
    'a live-reads pass re-reads fresh');
  assert.equal(TL._loading, false);

  TL.close();
  assert.equal(watchers.size, 0, 'closing unregisters the watcher');
});
