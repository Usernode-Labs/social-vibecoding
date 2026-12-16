'use strict';

// Live points and ranking updates on the Leaderboard screen: a
// standings_update frame re-reads only the open pane in place, the 20s
// fallback runs only while the socket is down, and a quiet standings refresh
// keeps the prior rows and error state when it fails.
//
// Run with: node --test tests/leaderboard-live-updates.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const lbSrc = read('frontend/src/features/leaderboard/leaderboard.js');
const topoSrc = read('frontend/src/features/leaderboard/topochain-leaderboard.js');

function loadLeaderboard({ section = 'challenges', socketLive = true } = {}) {
  const classes = new Map();
  const el = (id) => {
    if (!classes.has(id)) classes.set(id, new Set());
    const set = classes.get(id);
    return { classList: { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) } };
  };
  const calls = { standings: 0, standingsOpen: 0, challenges: 0, challengesFresh: 0, myStanding: 0, openChallenges: 0, openTopo: 0, closeTopo: 0, closeChallenges: 0 };
  const timers = [];
  const location = { hash: `#leaderboard/${section}` };
  const ctx = {
    App: { eventsWs: { readyState: socketLive ? 1 : 3 } },
    TopochainChallenges: {
      open() { calls.openChallenges += 1; },
      close() { calls.closeChallenges += 1; },
      loadChallenges(opts) { calls.challenges += 1; if (opts && opts.fresh) calls.challengesFresh += 1; },
      _detailChallenge: null,
    },
    TopochainLeaderboard: {
      open() { calls.openTopo += 1; },
      close() { calls.closeTopo += 1; },
      refreshStandings() { calls.standings += 1; },
    },
    TopochainEventContext: { open() {}, close() {} },
    UsernodeReact: { myStanding: { load() { calls.myStanding += 1; } } },
    location,
    history: { replaceState: (_s, _t, url) => { location.hash = url; } },
    document: {
      getElementById: el,
      visibilityState: 'visible',
    },
    console,
    setInterval: (fn, ms) => { const id = { fn, ms, cleared: false }; timers.push(id); return id; },
    clearInterval: (id) => { if (id) id.cleared = true; },
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  ctx.PlatformI18n = englishPlatformI18n();
  const code = lbSrc.replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = Leaderboard;`, ctx);
  const Leaderboard = ctx.__lb;
  Leaderboard.section = section;
  return { Leaderboard, calls, timers, ctx };
}

test('a live refresh re-reads only the open pane through its own controller', async () => {
  const lb = loadLeaderboard({ section: 'challenges' });
  await lb.Leaderboard.open();
  lb.Leaderboard.refreshStandings();
  assert.equal(lb.calls.challengesFresh, 1, 'challenges fresh read');
  assert.equal(lb.calls.challenges, 1);
  assert.equal(lb.calls.myStanding, 1, 'standing card re-read');
  assert.equal(lb.calls.standings, 0);

  lb.calls.challenges = lb.calls.challengesFresh = lb.calls.myStanding = 0;
  lb.Leaderboard.section = 'challenge-history';
  lb.Leaderboard.refreshStandings();
  assert.equal(lb.calls.challengesFresh, 1, 'history re-reads the challenges pane too');
  assert.equal(lb.calls.myStanding, 1);

  lb.calls.challenges = lb.calls.challengesFresh = lb.calls.myStanding = 0;
  lb.Leaderboard.section = 'topochain';
  lb.Leaderboard.refreshStandings();
  assert.equal(lb.calls.standings, 1, 'standings pane refreshed');
  assert.equal(lb.calls.challenges, 0);
  assert.equal(lb.calls.myStanding, 0);

  lb.calls.standings = 0;
  lb.Leaderboard.section = 'kudos';
  lb.Leaderboard.refreshStandings();
  assert.equal(lb.calls.standings, 0);
  assert.equal(lb.calls.challenges, 0);
  assert.equal(lb.calls.myStanding, 0);

  lb.Leaderboard.close();
  assert.equal(lb.timers[0].cleared, true, 'close clears the re-check timer');
});

test('the fallback timer refreshes while the socket is down and once after reconnect', async () => {
  const lb = loadLeaderboard({ section: 'challenges', socketLive: false });
  await lb.Leaderboard.open();
  assert.equal(lb.timers.length, 1);
  assert.equal(lb.timers[0].ms, 20000);
  const tick = () => lb.timers[0].fn();

  // Hidden browser tab: skipped entirely.
  lb.ctx.document.visibilityState = 'hidden';
  tick();
  assert.equal(lb.calls.challenges, 0);
  lb.ctx.document.visibilityState = 'visible';

  // Socket down: re-check every tick.
  tick();
  assert.equal(lb.calls.challengesFresh, 1);
  tick();
  assert.equal(lb.calls.challengesFresh, 2);

  // Socket back: the first tick catches up once, then stays quiet.
  lb.ctx.App.eventsWs.readyState = 1;
  tick();
  assert.equal(lb.calls.challengesFresh, 3, 'one refresh on reconnect');
  tick();
  tick();
  assert.equal(lb.calls.challengesFresh, 3, 'quiet while live');

  lb.Leaderboard.close();
});

test('MyStanding asks the network for fresh standings', async () => {
  const realFetch = globalThis.fetch;
  const inits = [];
  globalThis.fetch = async (url, init) => {
    inits.push(init);
    const data = String(url).includes('/me/ranking')
      ? { rank: 2, total_participants: 10, total_points: 100, season_id: 1 }
      : [{ activities_total: 100 }];
    return { ok: true, status: 200, json: async () => ({ success: true, data }) };
  };
  try {
    const { MyStanding } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
    await MyStanding.load();
    assert.ok(inits.length >= 2);
    for (const init of inits) assert.equal(init.cache, 'no-cache');
  } finally {
    globalThis.fetch = realFetch;
  }
});

function loadTopo(fetchJson) {
  const store = {
    state: { mounted: false, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
    get: () => store.state,
    subscribe: () => () => {},
    setFlush: () => {},
  };
  const sandbox = {
    window: {},
    document: { getElementById: () => null },
    console,
    PlatformI18n: englishPlatformI18n(),
  };
  sandbox.window.document = sandbox.document;
  sandbox.window.PlatformI18n = sandbox.PlatformI18n;
  const TL = new Function('window', 'document', 'module',
    `${topoSrc}\nreturn TopochainLeaderboard;`)(sandbox.window, sandbox.document, undefined);
  TL._store = store;
  TL._open = true;
  TL.fetchJson = fetchJson;
  return { TL, store };
}

const board = (rows, totalPages = 1) => ({
  status: 200,
  ok: true,
  data: {
    success: true,
    data: {
      event: { id: 8, name: 'Season', display_leaderboard: true, type: 'regular' },
      leaderboard: rows,
    },
    meta: { total_pages: totalPages },
  },
});

const row = (rank, username, extra = {}) => ({
  rank, username, display_name: username, total_points: rank * 100,
  row_ref: `ref-${username}`, is_viewer: false, is_non_podium: false, ...extra,
});

test('a quiet standings refresh re-reads in place and keeps rows on failure', async () => {
  let response = board([row(1, 'sam'), row(2, 'you', { is_viewer: true })]);
  const calls = [];
  const { TL, store } = loadTopo(async (url, init) => {
    calls.push({ url, init });
    return response;
  });

  await TL.loadLeaderboard();
  assert.equal(store.state.body.state, 'table');
  assert.deepEqual(store.state.body.rows.map((r) => r.user), ['sam', 'you']);
  assert.equal(TL._data.leaderboard[0].rank, 1);

  calls.length = 0;
  response = board([row(1, 'you', { is_viewer: true }), row(2, 'sam')]);
  await TL.refreshStandings();
  assert.deepEqual(calls.map((c) => c.init), [{ cache: 'no-cache' }],
    'the quiet read bypasses caches');
  assert.deepEqual(store.state.body.rows.map((r) => r.user), ['you', 'sam']);
  assert.equal(TL._data.leaderboard[0].rank, 1);
  assert.equal(TL._error, null, 'no error state while rows update');

  const before = TL._data;
  response = { status: 500, ok: false, data: { success: false, error: 'failed' } };
  await TL.refreshStandings();
  assert.equal(TL._data, before, 'a failed quiet read keeps the prior rows');
  assert.equal(TL._error, null, 'and does not enter the error state');
  assert.equal(store.state.body.state, 'table');
});

test('a quiet standings refresh remaps or closes an open row details', async () => {
  let response = board([row(1, 'sam'), row(2, 'you', { is_viewer: true })]);
  const { TL } = loadTopo(async () => response);
  await TL.loadLeaderboard();
  TL._drillRow = TL._data.leaderboard[0];
  response = board([row(2, 'sam'), row(1, 'you', { is_viewer: true })]);
  await TL.refreshStandings();
  assert.equal(TL._drillRow.rank, 2, 'the open row keeps its details when its rank moves');
  assert.equal(TL._drillRow.row_ref, 'ref-sam');

  response = board([row(1, 'you', { is_viewer: true })]);
  await TL.refreshStandings();
  assert.equal(TL._drillRow, null, 'the drill closes when its row is gone');
});
