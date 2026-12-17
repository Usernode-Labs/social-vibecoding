'use strict';
// Live points and ranking updates on the Leaderboard screen (#7803).
//
// The server rebuilds the standings when a credit lands (maybeAggregate) and
// now tells every open screen through a platform-wide `standings_update`
// message carrying only the rebuild time. Open Leaderboard panes re-read their
// numbers in place through the reads they already use, and a 20-second
// fallback re-check covers a dropped live connection.
//
// Run with: node --test tests/standings-live-update.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { englishPlatformI18n } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ── ws.js with a stubbed pool and bus ──────────────────────────────────
{
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = {
    id: poolPath, filename: poolPath, loaded: true,
    exports: { getPool: () => ({ query: async () => ({ rows: [] }) }) },
  };
  const busPath = require.resolve('../src/services/ws-bus');
  globalThis.__wsBusPublished = [];
  require.cache[busPath] = {
    id: busPath, filename: busPath, loaded: true,
    exports: {
      publish: (kind, routing, data) => { globalThis.__wsBusPublished.push({ kind, routing, data }); },
      publishBatched: () => {},
      start: () => {},
      _handleNotification: () => {},
    },
  };
}
const ws = require('../src/services/ws');

test('broadcastGlobal lets standings_update through to the bus with only type and at', () => {
  globalThis.__wsBusPublished.length = 0;
  ws.broadcastGlobal({ type: 'standings_update', at: '2026-12-17T20:00:00.000Z', name: 'leak', points: 99, rank: 1 });
  assert.equal(globalThis.__wsBusPublished.length, 1);
  const sent = globalThis.__wsBusPublished[0];
  assert.equal(sent.kind, 'global');
  assert.deepEqual(sent.data, { type: 'standings_update', at: '2026-12-17T20:00:00.000Z' });
});

test('pushStandingsUpdate broadcasts only the rebuild time', () => {
  globalThis.__wsBusPublished.length = 0;
  ws.pushStandingsUpdate({ at: '2026-12-17T20:00:05.000Z', user: 'ada', points: 500 });
  assert.deepEqual(globalThis.__wsBusPublished.map((p) => p.data),
    [{ type: 'standings_update', at: '2026-12-17T20:00:05.000Z' }]);
});

// ── challenge-scorer maybeAggregate announces a rebuild ────────────────
{
  const locksPath = require.resolve('../src/db/session-locks');
  const { BUSY } = require(locksPath);
  require.cache[locksPath] = {
    id: locksPath, filename: locksPath, loaded: true,
    exports: {
      BUSY,
      ifSessionLockFree: async (pool, key, fn) => {
        const { rows: [r] } = await pool.query('SELECT pg_try_advisory_lock($1, $2) AS acquired', key);
        if (!r || r.acquired !== true) return BUSY;
        try { return await fn(); } finally { await pool.query('SELECT pg_advisory_unlock($1, $2)', key); }
      },
    },
  };
}
const scorer = require('../src/services/topochain/challenge-scorer');

function standingsPool({ newer = true, ahead = false } = {}) {
  const pool = {};
  pool.query = async (sql) => {
    if (sql === scorer.LAST_AGGREGATE_SQL) {
      const at = new Date(Date.now() - 10 * 60_000);
      return { rows: [{ at, fresh: at }] };
    }
    if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
    if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
    return { rows: [] };
  };
  return pool;
}

function withBuilder(fn) {
  const builder = require('../src/services/topochain/snapshot-builder');
  const real = builder.buildSnapshots;
  builder.buildSnapshots = async () => ({ events: [{}] });
  return fn().finally(() => { builder.buildSnapshots = real; });
}

test('a rebuild announces the standings update once, with only a time', () => withBuilder(async () => {
  const realPush = ws.pushStandingsUpdate;
  const calls = [];
  ws.pushStandingsUpdate = (data) => { calls.push(data); };
  try {
    await scorer.maybeAggregate(standingsPool({ newer: true }), { hours: 6 });
    assert.equal(calls.length, 1);
    assert.deepEqual(Object.keys(calls[0]), ['at']);
    assert.ok(!Number.isNaN(Date.parse(calls[0].at)), 'an ISO time');
  } finally {
    ws.pushStandingsUpdate = realPush;
  }
}));

test('a maybeAggregate that rebuilds nothing sends no update', () => withBuilder(async () => {
  const realPush = ws.pushStandingsUpdate;
  const calls = [];
  ws.pushStandingsUpdate = (data) => { calls.push(data); };
  try {
    assert.equal(await scorer.maybeAggregate(standingsPool({ newer: false, ahead: false }), { hours: 6 }), null);
    assert.equal(calls.length, 0);
  } finally {
    ws.pushStandingsUpdate = realPush;
  }
}));

test('a failing push does not fail the rebuild', () => withBuilder(async () => {
  const realPush = ws.pushStandingsUpdate;
  ws.pushStandingsUpdate = () => { throw new Error('bus down'); };
  try {
    const out = await scorer.maybeAggregate(standingsPool({ newer: true }), { hours: 6 });
    assert.deepEqual(out, { events: 1, refreshed: true });
  } finally {
    ws.pushStandingsUpdate = realPush;
  }
}));

// ── Leaderboard.applyStandingsUpdate and the fallback interval ─────────
function loadLeaderboard() {
  const timers = [];
  const sandbox = {
    console,
    PlatformI18n: englishPlatformI18n(),
    URLSearchParams,
    setInterval: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState() {}, pushState() {} },
    document: { addEventListener() {}, visibilityState: 'visible', getElementById: () => null },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const src = read('frontend/src/features/leaderboard/leaderboard.js');
  vm.runInContext(`${src.replace(/^export /gm, '')}\n;globalThis.__lb = Leaderboard;`, sandbox);
  return { lb: sandbox.__lb, sandbox, timers };
}

function spyPanes(sandbox) {
  const calls = [];
  sandbox.TopochainLeaderboard = { loadLeaderboard: async (opts) => { calls.push(['lb', opts]); } };
  sandbox.MyStanding = { load: async (opts) => { calls.push(['standing', opts]); } };
  sandbox.TopochainChallenges = { loadChallenges: async (opts) => { calls.push(['challenges', opts]); } };
  return calls;
}

test('applyStandingsUpdate re-reads the open pane in place', async () => {
  const { lb, sandbox } = loadLeaderboard();
  const calls = spyPanes(sandbox);
  lb._open = true;

  lb.section = 'topochain';
  await lb.applyStandingsUpdate();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['lb', { quiet: true }]]);

  calls.length = 0;
  lb.section = 'challenges';
  await lb.applyStandingsUpdate();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['standing', { quiet: true }], ['challenges', { fresh: true }]]);

  calls.length = 0;
  lb.section = 'challenge-history';
  await lb.applyStandingsUpdate();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['standing', { quiet: true }], ['challenges', { fresh: true }]]);
});

test('applyStandingsUpdate does nothing when closed or on Kudos', async () => {
  const { lb, sandbox } = loadLeaderboard();
  const calls = spyPanes(sandbox);

  lb._open = false;
  lb.section = 'challenges';
  await lb.applyStandingsUpdate();
  assert.equal(calls.length, 0);

  lb._open = true;
  lb.section = 'kudos';
  await lb.applyStandingsUpdate();
  assert.equal(calls.length, 0);

  // A previous call still running blocks a second one.
  calls.length = 0;
  lb.section = 'challenges';
  lb._standingsBusy = true;
  await lb.applyStandingsUpdate();
  assert.equal(calls.length, 0);
});

test('the fallback re-check runs only while the socket is down and the tab is visible', async () => {
  const { lb, sandbox, timers } = loadLeaderboard();
  const calls = spyPanes(sandbox);
  lb.section = 'challenges';
  await lb.open();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 20000);

  const tick = timers[0].fn;
  sandbox.document.visibilityState = 'visible';
  sandbox.App = { eventsWs: { readyState: 1 } };
  tick();
  assert.equal(calls.length, 0, 'live connection open: the event drives the update');

  sandbox.App = { eventsWs: { readyState: 3 } };
  sandbox.document.visibilityState = 'hidden';
  tick();
  assert.equal(calls.length, 0, 'hidden tab does not check');

  sandbox.document.visibilityState = 'visible';
  tick();
  assert.equal(calls.length, 2, 'socket down, visible: one check of the open pane');

  lb.close();
  assert.equal(timers[0].cleared, true, 'closing the screen clears the interval');
});

test('the live handler in app.js routes standings_update to Leaderboard', () => {
  const app = read('public/js/app.js');
  assert.match(app, /case 'standings_update':[\s\S]{0,300}?if \(window\.Leaderboard\?\.applyStandingsUpdate\) Leaderboard\.applyStandingsUpdate\(data\);/);
});

// ── Quiet reads keep what is on screen on failure ──────────────────────
test('a quiet MyStanding.load that fails keeps the standing on screen', async () => {
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const data = url.includes('/me/ranking')
        ? { rank: 3, total_points: 1750, total_participants: 12, season_id: 4 }
        : [];
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    };
    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'ready');

    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready', 'quiet failure keeps the card');
    assert.equal(myStandingStore.get().ranking.rank, 3);

    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'none', 'non-quiet failure is unchanged');
  } finally {
    globalThis.fetch = realFetch;
  }
});

function loadTopo(fetchStub) {
  const store = {
    state: { mounted: false, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
    get: () => store.state,
    subscribe: () => () => {},
  };
  const sandbox = {
    window: {},
    document: { addEventListener: () => {}, getElementById: () => null },
    console,
    PlatformI18n: englishPlatformI18n(),
    URLSearchParams,
    fetch: fetchStub,
  };
  sandbox.window.document = sandbox.document;
  sandbox.window.window = sandbox.window;
  const TL = new Function('window', 'document', 'console', 'PlatformI18n', 'URLSearchParams', 'fetch',
    `${read('frontend/src/features/leaderboard/topochain-leaderboard.js')}\nreturn TopochainLeaderboard;`)(
    sandbox.window, sandbox.document, sandbox.console, sandbox.PlatformI18n,
    sandbox.URLSearchParams, sandbox.fetch);
  TL._store = store;
  return { TL, store };
}

const response = (payload) => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  json: async () => payload,
});
const BOARD = (points) => ({
  success: true,
  data: {
    event: { id: 8, type: 'season', display_leaderboard: true },
    leaderboard: [
      { rank: 1, row_ref: 'r1', display_name: 'Ada', total_points: points, is_viewer: true },
      { rank: 2, row_ref: 'r2', display_name: 'Bea', total_points: 50 },
    ],
  },
  meta: { total_pages: 1 },
});

test('a quiet loadLeaderboard that fails keeps the rows and shows no error', async () => {
  const { TL } = loadTopo(async () => response(BOARD(100)));
  TL._open = true;
  TL._loading = false;
  TL._data = BOARD(100).data;
  TL._meta = { total_pages: 1 };
  TL._renderBody();

  TL.fetchJson = async () => ({ status: 500, ok: false, data: null });
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data.leaderboard.length, 2, 'rows stay');
  assert.equal(TL._error, null, 'no error shown');
  assert.equal(TL._loading, false);
});

test('a quiet loadLeaderboard swaps rows in place and refreshes an open drill row', async () => {
  let points = 100;
  const fetchStub = async () => response(BOARD(points));
  const { TL, store } = loadTopo(fetchStub);
  TL._open = true;
  TL._loading = false;
  TL._data = BOARD(100).data;
  TL._meta = { total_pages: 1 };
  TL._renderBody();
  const opened = TL._data.leaderboard[0];
  TL._drillRow = opened;
  points = 250;

  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data.leaderboard[0].total_points, 250, 'the new figures are in');
  assert.notEqual(TL._drillRow, opened, 'the open row is the fresh object');
  assert.equal(TL._drillRow.total_points, 250, 'and carries the new numbers');
  assert.equal(store.state.drill.figures.length >= 0, true);
  assert.equal(TL._error, null);
});
