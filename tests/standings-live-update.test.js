'use strict';
// #7803: standings rebuilt by the scorer are pushed to open Leaderboard
// screens, which re-read their numbers quietly; a fallback re-check covers a
// dropped live connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { englishPlatformI18n } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const scorer = require('../src/services/topochain/challenge-scorer');
const ws = require('../src/services/ws');
const wsBus = require('../src/services/ws-bus');

// ── Server: a rebuild announces itself; nothing newer stays silent ─────
function standingsPool({ newer = true, ahead = false } = {}) {
  const pool = { seen: [] };
  pool.query = async (sql) => {
    pool.seen.push(sql);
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

function withStubWs(push, fn) {
  const wsPath = require.resolve('../src/services/ws');
  const saved = require.cache[wsPath];
  require.cache[wsPath] = {
    id: wsPath,
    filename: wsPath,
    loaded: true,
    exports: { pushStandingsUpdate: push },
  };
  return Promise.resolve().then(fn).finally(() => {
    if (saved) require.cache[wsPath] = saved;
    else delete require.cache[wsPath];
  });
}

test('a standings rebuild calls pushStandingsUpdate once, and a null pass does not', async () => {
  let calls = [];
  await withStubWs((payload) => calls.push(payload), async () => {
    const rebuilt = await scorer.maybeAggregate(standingsPool({ newer: true }), { hours: 6 });
    assert.equal(rebuilt.refreshed, true);
    assert.equal(calls.length, 1, 'one announcement for the rebuild');
    assert.match(calls[0].at, /^\d{4}-\d{2}-\d{2}T/, 'carries the rebuild time');
    assert.deepEqual(Object.keys(calls[0]), ['at'], 'only the time is passed to the push');

    const silent = await scorer.maybeAggregate(standingsPool({ newer: false, ahead: false }), { hours: 6 });
    assert.equal(silent, null);
    assert.equal(calls.length, 1, 'nothing rebuilt: no announcement');
  });

  // The ledger-ahead branch rebuilds too and announces once.
  calls = [];
  await withStubWs((payload) => calls.push(payload), async () => {
    const out = await scorer.maybeAggregate(standingsPool({ newer: false, ahead: true }), { hours: 6 });
    assert.equal(out.reason, 'ledger_ahead');
    assert.equal(calls.length, 1);
  });
});

test('a failing announcement never fails the rebuild', async () => {
  await withStubWs(() => { throw new Error('ws down'); }, async () => {
    const out = await scorer.maybeAggregate(standingsPool({ newer: true }), { hours: 6 });
    assert.equal(out.refreshed, true, 'the standings still rebuilt');
  });
});

test('broadcastGlobal lets standings_update through to the bus with only type and at', () => {
  const original = wsBus.publish;
  const published = [];
  wsBus.publish = (kind, routing, data) => { published.push({ kind, routing, data }); };
  try {
    const at = '2026-11-12T12:00:00.000Z';
    ws.pushStandingsUpdate({ at });
    assert.deepEqual(published, [
      { kind: 'global', routing: null, data: { type: 'standings_update', at } },
    ]);
    published.length = 0;
    ws.broadcastGlobal({ type: 'standings_update', at, userId: 9, rank: 2, points: 999 });
    assert.deepEqual(published, [
      { kind: 'global', routing: null, data: { type: 'standings_update', at } },
    ], 'nothing personal or point-shaped rides along');
    published.length = 0;
    ws.broadcastGlobal({ type: 'not_a_global_event' });
    assert.equal(published.length, 0, 'other types are still refused');
  } finally {
    wsBus.publish = original;
  }
});

// ── Client: the open pane re-reads, and the fallback checks only offline ──
function loadLeaderboardClient() {
  const calls = [];
  const sandbox = {
    console,
    PlatformI18n: englishPlatformI18n(),
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState() {}, pushState() {} },
    document: { visibilityState: 'visible', getElementById: () => null },
    MyStanding: { load: async (opts) => { calls.push(['standing', opts]); } },
    TopochainLeaderboard: { loadLeaderboard: async (opts) => { calls.push(['standings', opts]); } },
    TopochainChallenges: { loadChallenges: async (opts) => { calls.push(['challenges', opts]); } },
    App: { eventsWs: { readyState: 1 } },
  };
  let interval = null;
  let nextId = 1;
  sandbox.setInterval = (fn, ms) => { interval = { id: nextId++, fn, ms, cleared: false }; return interval.id; };
  sandbox.clearInterval = (id) => { if (interval && id === interval.id) interval.cleared = true; };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${read('frontend/src/features/leaderboard/leaderboard.js').replace(/^export .*$/gm, '')}\n;globalThis.__lb = Leaderboard;`, sandbox);
  return { L: sandbox.__lb, sandbox, calls, interval: () => interval };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('STANDINGS_RECHECK_MS is exported as 20 seconds', () => {
  const mod = loadTsx('frontend/src/features/leaderboard/leaderboard.js');
  assert.equal(mod.STANDINGS_RECHECK_MS, 20000);
});

test('applyStandingsUpdate re-reads the open section quietly and ignores closed or Kudos', async () => {
  const { L, calls } = loadLeaderboardClient();
  L._open = true;

  L.section = 'topochain';
  await L.applyStandingsUpdate();
  assert.deepEqual(plain(calls), [['standings', { quiet: true }]]);

  calls.length = 0;
  L.section = 'challenges';
  await L.applyStandingsUpdate();
  assert.deepEqual(plain(calls), [
    ['standing', { quiet: true }],
    ['challenges', { fresh: true }],
  ]);

  calls.length = 0;
  L.section = 'challenge-history';
  await L.applyStandingsUpdate();
  assert.deepEqual(plain(calls), [
    ['standing', { quiet: true }],
    ['challenges', { fresh: true }],
  ]);

  calls.length = 0;
  L._open = false;
  L.section = 'topochain';
  await L.applyStandingsUpdate();
  assert.equal(calls.length, 0, 'closed: ignored');

  L._open = true;
  L.section = 'kudos';
  await L.applyStandingsUpdate();
  assert.equal(calls.length, 0, 'Kudos already updates live and is skipped');
});

test('the fallback re-check runs while open only when visible and the socket is not open', async () => {
  const { L, sandbox, calls, interval } = loadLeaderboardClient();
  await L.open();
  const timer = interval();
  assert.ok(timer, 'open() starts the fallback');
  assert.equal(timer.ms, 20000);
  L.section = 'topochain';

  timer.fn();
  await Promise.resolve();
  assert.equal(calls.length, 0, 'socket open: the live message drives updates');

  sandbox.App.eventsWs.readyState = 3;
  timer.fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(plain(calls), [['standings', { quiet: true }]], 'socket down: it checks again');

  calls.length = 0;
  sandbox.document.visibilityState = 'hidden';
  timer.fn();
  await Promise.resolve();
  assert.equal(calls.length, 0, 'hidden tab: no check');

  sandbox.document.visibilityState = 'visible';
  L.section = 'challenges';
  timer.fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(plain(calls), [
    ['standing', { quiet: true }],
    ['challenges', { fresh: true }],
  ]);

  L.close();
  assert.equal(timer.cleared, true, 'close() clears the fallback');
});

// ── Quiet reads keep what is on screen when a request fails ─────────────
test('a quiet MyStanding load that fails keeps the ready standing', async () => {
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const ranking = { rank: 3, total_points: 1750, total_participants: 12, season_id: 4 };
  myStandingStore.set({ status: 'ready', ranking, pending: 0, revealed: false });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  try {
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready');
    assert.deepEqual(myStandingStore.get().ranking, ranking);
    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'none', 'a normal failed load still hides the card');
  } finally {
    globalThis.fetch = realFetch;
  }
});

function loadTopochain() {
  const store = {
    state: { mounted: false, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
  };
  const sandbox = {
    window: {},
    document: { getElementById: () => null },
    console,
  };
  sandbox.window.document = sandbox.document;
  const TL = new Function('window', 'document', 'module',
    `${read('frontend/src/features/leaderboard/topochain-leaderboard.js')}\nreturn TopochainLeaderboard;`)(sandbox.window, sandbox.document, undefined);
  TL._store = store;
  return { TL, store };
}

test('a quiet Standings reload that fails keeps the rows and sets no error', async () => {
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  const realFetch = globalThis.fetch;
  try {
    const { TL } = loadTopochain();
    const rows = [{ rank: 1, display_name: 'Ada', total_points: 40, row_ref: 'row-1' }];
    const old = {
      event: { id: 8, name: 'Season 1', display_leaderboard: true, type: 'regular' },
      leaderboard: rows,
    };
    TL._open = true;
    TL._loading = false;
    TL._data = old;
    TL._meta = { page: 1, total_pages: 1 };
    TL._error = null;
    TL._drillRow = rows[0];
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      headers: { get: () => 'application/json' },
      json: async () => ({ success: false }),
    });
    await TL.loadLeaderboard({ quiet: true });
    assert.equal(TL._data, old, 'the rows stay as they were');
    assert.equal(TL._error, null, 'no error is shown for a quiet failure');
    assert.equal(TL._drillRow, rows[0], 'the open row stays open');
    assert.equal(TL._loading, false);
  } finally {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
});

test('a quiet Standings reload fetches every page and swaps the open row for its fresh copy', async () => {
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  const realFetch = globalThis.fetch;
  const seen = [];
  try {
    const { TL, store } = loadTopochain();
    const oldRow = { rank: 2, display_name: 'Ada', total_points: 40, row_ref: 'row-1' };
    const old = {
      event: { id: 8, name: 'Season 1', display_leaderboard: true, type: 'regular' },
      leaderboard: [oldRow],
    };
    TL._open = true;
    TL._loading = false;
    TL._data = old;
    TL._meta = { page: 1, total_pages: 1 };
    TL._error = null;
    TL._drillRow = oldRow;
    const freshRow = { rank: 1, display_name: 'Ada', total_points: 75, row_ref: 'row-1' };
    const pageTwoRow = { rank: 3, display_name: 'Grace', total_points: 20, row_ref: 'row-2' };
    globalThis.fetch = async (url) => {
      seen.push(url);
      const page = new URL(url, 'http://localhost').searchParams.get('page');
      const leaderboard = page === '1' ? [freshRow] : [pageTwoRow];
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          success: true,
          data: {
            event: { id: 8, name: 'Season 1', display_leaderboard: true, type: 'regular' },
            leaderboard,
            viewer_row: null,
          },
          meta: { page: Number(page), total_pages: 2 },
        }),
      };
    };
    await TL.loadLeaderboard({ quiet: true });
    assert.equal(seen.length, 2, 'every page is read before the board is replaced');
    assert.deepEqual(TL._data.leaderboard, [freshRow, pageTwoRow]);
    assert.equal(TL._meta.total_pages, 2);
    assert.equal(TL._drillRow, freshRow, 'the open row is the fresh copy, so its numbers move');
    assert.equal(TL._drillRow.total_points, 75);
    assert.ok(store.state.body && store.state.body.state === 'table');
  } finally {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
});
