// Live standings updates: a rebuild broadcasts a content-free nudge, the open
// Leaderboard re-reads in place, and quiet reads never replace current figures
// with a skeleton or an error when a request fails.
//
// Run with: node --test tests/standings-live-updates.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const LB_SRC = fs.readFileSync(
  path.join(root, 'frontend/src/features/leaderboard/leaderboard.js'), 'utf8');
const TOPO_SRC = fs.readFileSync(
  path.join(root, 'frontend/src/features/leaderboard/topochain-leaderboard.js'), 'utf8');
const CHALLENGES_SRC = fs.readFileSync(
  path.join(root, 'frontend/src/features/leaderboard/topochain-challenges.js'), 'utf8');

function loadLeaderboard({ section = 'challenges', eventsLive = () => false } = {}) {
  const intervals = [];
  let nextTimer = 1;
  const document = {
    visibilityState: 'visible',
    addEventListener() {},
    getElementById() { return null; },
  };
  const App = { eventsLive };
  const sandbox = {
    console, Promise, URLSearchParams, setTimeout, clearTimeout,
    document,
    window: { App },
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState() {}, pushState() {} },
    PlatformI18n: { t: (key) => key },
    setInterval: (fn, ms) => {
      const id = nextTimer++;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const timer = intervals.find((t) => t.id === id);
      if (timer) timer.cleared = true;
    },
  };
  sandbox.window.window = sandbox.window;
  sandbox.window.document = document;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(LB_SRC, sandbox, { filename: 'leaderboard.js' });
  const lb = sandbox.window.Leaderboard;
  lb.section = section;
  lb._open = true;
  return { lb, sandbox, App, document, intervals };
}

function loadTopo() {
  const window = {};
  const document = { getElementById: () => null };
  const TL = new Function('window', 'document', 'module',
    `${TOPO_SRC}\nreturn TopochainLeaderboard;`)(window, document, undefined);
  TL._store = { set() {} };
  TL._open = true;
  return TL;
}

function loadChallenges() {
  const state = { grid: null, history: null };
  const sets = [];
  const context = { eventId: 10, onChange: () => () => {} };
  const sandbox = {
    console, setTimeout, clearTimeout, Promise,
    location: { hash: '', search: '' },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
    window: { TopochainEventContext: context, UsernodeReact: { liveReads: { watch: () => () => {} } } },
    PlatformI18n: {
      t: (key) => key,
      htmlText: (key) => key,
      listText: (items) => (items || []).join(', '),
    },
  };
  sandbox.window.window = sandbox.window;
  sandbox.window.addEventListener = () => {};
  sandbox.window.removeEventListener = () => {};
  sandbox.TopochainEventContext = context;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(CHALLENGES_SRC, sandbox, { filename: 'topochain-challenges.js' });
  const pane = sandbox.window.TopochainChallenges;
  pane._store = {
    get: () => state,
    set: (patch) => {
      sets.push(patch);
      Object.assign(state, patch);
    },
  };
  pane._open = true;
  pane._loadedEventId = 10;
  pane._challenges = [{
    id: 1,
    card_preview: { goal: 'Try three apps' },
    metric: { kind: 'apps_tried', target: 3, label: 'Apps tried' },
    progress: { done: false, current: 1, target: 3 },
  }];
  pane._mine = new Map([[1, { id: 1, points: 100, activities_total: 100 }]]);
  pane._mineState = 'ready';
  return { pane, state, sets };
}

test('eventsLive() is true only for an open events socket that is not awaiting a pong', () => {
  const match = APP_JS.match(/\n  eventsLive\(\) \{([\s\S]*?)\n  \},/);
  assert.ok(match, 'App.eventsLive is defined');
  const App = { eventsWs: null, _eventsAwaiting: false };
  const eventsLive = new Function('App', `return function () {${match[1]}};`)(App);
  App.eventsLive = eventsLive;
  assert.equal(eventsLive(), false, 'no socket');
  App.eventsWs = { readyState: 0 };
  assert.equal(eventsLive(), false, 'a connecting socket is not live');
  App.eventsWs = { readyState: 1 };
  assert.equal(eventsLive(), true, 'an open socket with no outstanding ping');
  App._eventsAwaiting = true;
  assert.equal(eventsLive(), false, 'a socket waiting on a pong is not trusted');
});

test('refreshStandings re-reads MyStanding and only the active pane, coalescing a burst', async () => {
  const { lb, sandbox } = loadLeaderboard({ section: 'challenges' });
  const calls = [];
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  const wait = async () => {
    await gate;
  };
  sandbox.window.LeaderboardStanding = {
    load: async (opts) => { calls.push(['standing', opts.quiet]); await wait(); },
  };
  sandbox.window.TopochainLeaderboard = {
    loadLeaderboard: async (opts) => { calls.push(['topo', opts.quiet]); await wait(); },
  };
  sandbox.window.TopochainChallenges = {
    loadChallenges: async (opts) => {
      calls.push(['challenges', opts.quiet, opts.fresh]);
      await wait();
    },
  };

  const first = lb.refreshStandings({ quiet: true });
  await Promise.resolve();
  const second = lb.refreshStandings();
  const third = lb.refreshStandings({ quiet: true });
  await Promise.resolve();
  assert.deepEqual(calls, [['standing', true], ['challenges', true, true]],
    'one read in flight; the burst waits instead of starting parallel reads');

  release();
  await Promise.all([first, second, third]);
  assert.equal(calls.length, 4, 'one trailing re-read for the whole burst');
  assert.deepEqual(calls.slice(2), [['standing', false], ['challenges', false, true]],
    'the trailing re-read uses the non-quiet trigger');

  calls.length = 0;
  gate = Promise.resolve();
  lb.section = 'kudos';
  await lb.refreshStandings();
  assert.deepEqual(calls, [], 'Kudos is never re-read by a standings update');
  lb.section = 'challenge-history';
  await lb.refreshStandings();
  assert.deepEqual(calls, [], 'the retired History tab reads nothing');

  lb.section = 'topochain';
  await lb.refreshStandings();
  assert.deepEqual(calls, [['standing', false], ['topo', false]],
    'the Standings tab reads MyStanding and the standings pane, not Challenges');
});

test('the 20-second fallback runs only while open, visible and without a live socket', () => {
  const { lb, App, document, intervals } = loadLeaderboard({ section: 'challenges' });
  const triggered = [];
  lb.refreshStandings = (opts) => { triggered.push(opts); return Promise.resolve(); };
  lb.open();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 20000);
  const tick = () => intervals[0].fn();

  tick();
  assert.equal(triggered.length, 1, 'open, visible, no live socket: fallback read');
  assert.equal(triggered[0].quiet, true, 'the fallback read is quiet');

  App.eventsLive = () => true;
  tick();
  assert.equal(triggered.length, 1, 'a healthy live socket suppresses the fallback');

  App.eventsLive = () => false;
  document.visibilityState = 'hidden';
  tick();
  assert.equal(triggered.length, 1, 'a hidden document does not poll');
  document.visibilityState = 'visible';

  lb.section = 'kudos';
  tick();
  assert.equal(triggered.length, 1, 'Kudos does not need standings polling');
  lb.section = 'challenges';

  lb.close();
  assert.equal(intervals[0].cleared, true, 'closing clears the fallback timer');
  tick();
  assert.equal(triggered.length, 1, 'and a closed screen reads nothing');
});

test('a quiet standings read swaps rows only on success and never shows a skeleton or error', async () => {
  const TL = loadTopo();
  let renders = 0;
  TL._renderBody = () => { renders += 1; };
  TL._loadChallengeCounts = async () => {};
  const initial = {
    event: { id: 7, name: 'Season 1', display_leaderboard: true, type: 'season' },
    leaderboard: [{ rank: 1, display_name: 'Old', total_points: 10 }],
  };
  TL._data = initial;
  TL._error = null;
  TL._empty = null;
  TL._loading = false;

  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  TL.fetchJson = () => pending;
  const quiet = TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._loading, false, 'no loading state while the quiet read is in flight');
  assert.equal(TL._data, initial, 'old rows stay on screen until the answer arrives');
  release({
    ok: true,
    data: {
      success: true,
      data: {
        event: { id: 7, name: 'Season 1', display_leaderboard: true, type: 'season' },
        leaderboard: [{ rank: 1, display_name: 'New', total_points: 25 }],
      },
      meta: { page: 1, per_page: 100, total: 1, total_pages: 1 },
    },
  });
  await quiet;
  assert.equal(TL._data.leaderboard[0].total_points, 25, 'success swaps in the fresh rows');
  assert.equal(renders, 1);

  const fresh = TL._data;
  renders = 0;
  TL.fetchJson = async () => ({ ok: false, status: 503, data: { success: false, error: 'down' } });
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, fresh, 'a failed quiet read keeps the current board');
  assert.equal(TL._error, null, 'and shows no error banner');
  assert.equal(TL._loading, false);
  assert.equal(renders, 0, 'nothing to redraw on failure');
});

test('a quiet challenges read applies list and personal rows together, or leaves both untouched', async () => {
  const { pane, state, sets } = loadChallenges();
  pane._detailChallenge = pane._challenges[0];
  let redraws = 0;
  pane._renderDetailOverlay = () => { redraws += 1; };
  const list = (credits) => ({
    ok: true,
    data: {
      success: true,
      data: [{
        id: 1,
        card_preview: { goal: 'Try three apps' },
        metric: { kind: 'apps_tried', target: 3, label: 'Apps tried' },
        progress: { done: credits >= 3, current: credits, target: 3 },
      }],
    },
  });
  const mine = (credits) => ({
    ok: true,
    data: { success: true, data: [{ id: 1, points: credits * 100, activities_total: credits * 100 }] },
  });
  let mode = { list: list(3), mine: mine(3) };
  pane.fetchJson = async (url) => (String(url).includes('/challenges-api/') ? mode.mine : mode.list);

  sets.length = 0;
  await pane.loadChallenges({ quiet: true, fresh: true });
  assert.equal(pane._challenges[0].progress.current, 3, 'fresh list row applied');
  assert.equal(pane._mine.get(1).activities_total, 300, 'fresh personal row applied');
  assert.equal(pane._detailChallenge.progress.current, 3, 'open detail object updated in place');
  assert.equal(redraws, 1);
  assert.equal(sets.length, 1);
  assert.equal(state.grid.kind, 'cards');

  const challenges = pane._challenges;
  const mineMap = pane._mine;
  const before = JSON.stringify({ grid: state.grid, history: state.history });

  mode = { list: { ok: false, status: 500, data: { success: false } }, mine: mine(4) };
  await pane.loadChallenges({ quiet: true, fresh: true });
  assert.equal(pane._challenges, challenges, 'failed list read keeps the cards');
  assert.equal(pane._mine, mineMap);
  assert.equal(JSON.stringify({ grid: state.grid, history: state.history }), before);
  assert.equal(redraws, 1);

  mode = { list: list(4), mine: { ok: false, status: 500, data: { success: false } } };
  await pane.loadChallenges({ quiet: true, fresh: true });
  assert.equal(pane._challenges, challenges, 'failed personal read does not apply the new list');
  assert.equal(pane._mine, mineMap, 'nor replace the viewer\'s rows');
  assert.equal(JSON.stringify({ grid: state.grid, history: state.history }), before);
  assert.equal(redraws, 1);
});
