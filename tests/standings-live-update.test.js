'use strict';
// #7803: live points and ranking updates on the Leaderboard screen.
//
// The server rebuilds the standings when new points land, then announces it
// with a global `standings_update` carrying only an ISO timestamp. Open
// Standings, Challenges and History panes re-read their own numbers in place,
// and a fallback timer checks every 20 seconds while the live socket is down.
//
// Server side: maybeAggregate announces after every rebuilt snapshot and
// never on the null path; broadcastGlobal lets only `type` and `at` reach the
// bus. Client side: Leaderboard.applyStandingsUpdate routes to the open pane,
// the fallback runs only while visible and disconnected, and a quiet read
// that fails keeps the numbers already on screen.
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

// The scorer's lock lives on the process's lock connection; its stand-in asks
// the fake pool whether it is held (as in tests/standings-refresh-on-credit.test.js).
{
  const locksPath = require.resolve('../src/db/session-locks');
  const { BUSY } = require(locksPath);
  require.cache[locksPath] = { id: locksPath, filename: locksPath, loaded: true, exports: {
    BUSY,
    ifSessionLockFree: async (pool, key, fn) => {
      const { rows: [r] } = await pool.query('SELECT pg_try_advisory_lock($1, $2) AS acquired', key);
      if (!r || r.acquired !== true) return BUSY;
      try { return await fn(); } finally { await pool.query('SELECT pg_advisory_unlock($1, $2)', key); }
    },
  } };
}

// Stub the live socket before the scorer loads so announceStandings() lands
// here instead of opening a socket registry. The socket registry's own
// broadcast path is tested below with the real module.
const pushCalls = [];
let pushThrows = false;
{
  const wsPath = require.resolve('../src/services/ws');
  require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: {
    pushStandingsUpdate(payload) {
      if (pushThrows) throw new Error('socket registry down');
      pushCalls.push(payload);
    },
  } };
}

const scorer = require('../src/services/topochain/challenge-scorer');
const snapshotBuilder = require('../src/services/topochain/snapshot-builder');

const NOW = Date.parse('2026-12-15T12:00:00Z');
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function standingsPool({ at = NOW, fresh = NOW, newer = true, ahead = false } = {}) {
  return {
    seen: [],
    async query(sql) {
      this.seen.push(sql);
      if (sql === scorer.LAST_AGGREGATE_SQL) {
        return { rows: at == null ? [] : [{ at: new Date(at), fresh: fresh == null ? null : new Date(fresh) }] };
      }
      if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      return { rows: [] };
    },
  };
}

function withBuilder(fn) {
  const real = snapshotBuilder.buildSnapshots;
  const calls = [];
  snapshotBuilder.buildSnapshots = async (_pool, opts = {}) => {
    calls.push(opts);
    return { events: [{}] };
  };
  return fn(calls).finally(() => { snapshotBuilder.buildSnapshots = real; });
}

test('a rebuilt snapshot announces the standings once, and an idle check announces nothing', () => withBuilder(async (calls) => {
  pushCalls.length = 0;
  pushThrows = false;

  const ahead = standingsPool({ newer: true });
  assert.deepEqual(await scorer.maybeAggregate(ahead, { hours: 6, now: NOW + MIN }),
    { events: 1, refreshed: true }, 'the ledger-newer branch rebuilds in place');
  assert.equal(calls.length, 1);
  assert.equal(pushCalls.length, 1, 'one rebuild, one live message');
  assert.deepEqual(Object.keys(pushCalls[0]), ['at'], 'only a timestamp crosses the wire');
  assert.equal(pushCalls[0].at, new Date(pushCalls[0].at).toISOString(), 'an ISO timestamp');

  const ledgerAhead = standingsPool({ fresh: NOW + 10 * MIN, newer: false, ahead: true });
  assert.deepEqual(await scorer.maybeAggregate(ledgerAhead, { hours: 6, now: NOW + HOUR }),
    { events: 1, refreshed: true, reason: 'ledger_ahead' });
  assert.equal(pushCalls.length, 2, 'the ledger-ahead branch announces too');

  const stale = standingsPool({ at: NOW - 7 * HOUR, fresh: NOW - 7 * HOUR, newer: true });
  assert.deepEqual(await scorer.maybeAggregate(stale, { hours: 6, now: NOW }), { events: 1 });
  assert.equal(pushCalls.length, 3, 'a new snapshot announces too');

  const idle = standingsPool({ newer: false, ahead: false });
  assert.equal(await scorer.maybeAggregate(idle, { hours: 6, now: NOW + HOUR }), null);
  assert.equal(pushCalls.length, 3, 'nothing rebuilt: no message');
  assert.equal(await scorer.maybeAggregate(idle, { hours: 0, now: NOW }), null);
  assert.equal(pushCalls.length, 3, 'hours 0 checks nothing and says nothing');
}));

test('a failed live announcement never fails the rebuilt standings', () => withBuilder(async () => {
  pushCalls.length = 0;
  pushThrows = true;
  try {
    const pool = standingsPool({ newer: true });
    assert.deepEqual(await scorer.maybeAggregate(pool, { hours: 6, now: NOW + MIN }),
      { events: 1, refreshed: true }, 'the points are counted whether or not the socket is up');
    assert.equal(pushCalls.length, 0);
  } finally {
    pushThrows = false;
  }
}));

// ── ws.js: the global announcement and the bus ─────────────────────────
//
// Run after the scorer tests above, because the scorer's lazy require('../ws')
// found the stub when it loaded. Replacing the cache here exercises the real
// module against a stubbed bus and pool.
test('pushStandingsUpdate goes to the bus as a global event carrying only type and at', () => {
  const wsPath = require.resolve('../src/services/ws');
  const busPath = require.resolve('../src/services/ws-bus');
  const poolPath = require.resolve('../src/db/pool');
  const savedWs = require.cache[wsPath];
  const savedBus = require.cache[busPath];
  const savedPool = require.cache[poolPath];
  const published = [];

  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true,
    exports: { getPool: () => null } };
  require.cache[busPath] = { id: busPath, filename: busPath, loaded: true, exports: {
    start() {},
    publish(kind, routing, data) { published.push({ kind, routing, data }); },
    publishBatched() {},
  } };
  delete require.cache[wsPath];

  try {
    const ws = require('../src/services/ws');
    const at = iso(NOW);
    ws.pushStandingsUpdate({ at });
    assert.deepEqual(published, [{
      kind: 'global', routing: null, data: { type: 'standings_update', at },
    }], 'every instance publishes one global notification');

    published.length = 0;
    ws.pushStandingsUpdate({ at, rank: 3, points: 250, userId: 7 });
    assert.deepEqual(published[0].data, { type: 'standings_update', at },
      'no rank, points or person rides along');

    published.length = 0;
    ws.broadcastGlobal({ type: 'standings_update', at, userId: 7 });
    assert.deepEqual(published[0].data, { type: 'standings_update', at },
      'broadcastGlobal projects the payload before the bus too');

    published.length = 0;
    ws.broadcastGlobal({ type: 'app_status', at });
    assert.equal(published.length, 0, 'events not on the global allowlist stay off the bus');
  } finally {
    if (savedWs) require.cache[wsPath] = savedWs; else delete require.cache[wsPath];
    if (savedBus) require.cache[busPath] = savedBus; else delete require.cache[busPath];
    if (savedPool) require.cache[poolPath] = savedPool; else delete require.cache[poolPath];
  }
});

// ── leaderboard.js: routing a live update and the fallback timer ───────

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function loadLeaderboard({ section = 'challenges' } = {}) {
  const calls = { topo: [], standing: [], challenges: [] };
  const classes = new Map();
  const el = (id) => {
    if (!classes.has(id)) classes.set(id, new Set());
    const set = classes.get(id);
    return { classList: { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) } };
  };
  const location = { hash: '#leaderboard/challenges' };
  const intervals = [];
  let nextTimer = 0;
  const ctx = {
    App: {
      setHeaderTitle() {},
      _leaderboardTitle: () => 'Challenges',
      eventsWs: { readyState: 1 },
    },
    TopochainChallenges: {
      open() {}, close() {}, _detailChallenge: null,
      loadChallenges(opts) { calls.challenges.push(opts); return Promise.resolve(); },
    },
    TopochainLeaderboard: {
      open() {}, close() {},
      loadLeaderboard(opts) { calls.topo.push(opts); return Promise.resolve(); },
    },
    MyStanding: {
      load(opts) { calls.standing.push(opts); return Promise.resolve(); },
    },
    TopochainEventContext: { open() {}, close() {} },
    location,
    history: { replaceState: (_s, _t, url) => { location.hash = url; } },
    document: { getElementById: el, visibilityState: 'visible' },
    setInterval(fn, ms) {
      const id = ++nextTimer;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval(id) {
      const interval = intervals.find((i) => i.id === id);
      if (interval) interval.cleared = true;
    },
    console,
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  ctx.PlatformI18n = englishPlatformI18n();
  const code = read('frontend/src/features/leaderboard/leaderboard.js')
    .replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = { Leaderboard, STANDINGS_RECHECK_MS };`, ctx);
  const { Leaderboard, STANDINGS_RECHECK_MS } = ctx.__lb;
  Leaderboard.section = section;
  return { ctx, Leaderboard, STANDINGS_RECHECK_MS, calls, intervals };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));

test('a live update re-reads only the Leaderboard pane that is open', async () => {
  const closed = loadLeaderboard();
  await closed.Leaderboard.applyStandingsUpdate();
  assert.deepEqual(closed.calls, { topo: [], standing: [], challenges: [] },
    'a closed screen costs no read');

  const kudos = loadLeaderboard({ section: 'kudos' });
  kudos.Leaderboard._open = true;
  await kudos.Leaderboard.applyStandingsUpdate();
  assert.deepEqual(kudos.calls, { topo: [], standing: [], challenges: [] },
    'Kudos already updates live and is left alone');

  const topo = loadLeaderboard({ section: 'topochain' });
  topo.Leaderboard._open = true;
  await topo.Leaderboard.applyStandingsUpdate();
  assert.deepEqual(plain(topo.calls.topo), [{ quiet: true }], 'the Standings rows refresh quietly');
  assert.deepEqual(topo.calls.standing, [], 'without touching the challenge card');
  assert.deepEqual(topo.calls.challenges, [], 'or the challenge grid');

  for (const section of ['challenges', 'challenge-history']) {
    const tab = loadLeaderboard({ section });
    tab.Leaderboard._open = true;
    await tab.Leaderboard.applyStandingsUpdate();
    assert.deepEqual(plain(tab.calls.standing), [{ quiet: true }], `${section}: the standing card refreshes quietly`);
    assert.deepEqual(plain(tab.calls.challenges), [{ fresh: true }], `${section}: the challenge cards re-read fresh`);
    assert.deepEqual(tab.calls.topo, [], `${section}: no standings walk`);
  }
});

test('a burst of live updates shares one refresh at a time', async () => {
  const { Leaderboard, ctx, calls } = loadLeaderboard({ section: 'challenges' });
  Leaderboard._open = true;
  const gate = deferred();
  ctx.TopochainChallenges.loadChallenges = (opts) => {
    calls.challenges.push(opts);
    return gate.promise;
  };

  const first = Leaderboard.applyStandingsUpdate();
  const second = Leaderboard.applyStandingsUpdate();
  await Promise.resolve();
  assert.equal(calls.challenges.length, 1, 'a second message while one read is in flight is ignored');
  assert.equal(calls.standing.length, 1, 'and so is its standing read');
  gate.resolve();
  await Promise.all([first, second]);

  await Leaderboard.applyStandingsUpdate();
  assert.equal(calls.challenges.length, 2, 'once it finishes, the next update reads again');
});

test('the fallback re-check runs every 20 seconds only while visible and disconnected', async () => {
  const { Leaderboard, ctx, calls, intervals, STANDINGS_RECHECK_MS } = loadLeaderboard({ section: 'challenges' });
  assert.equal(STANDINGS_RECHECK_MS, 20000, 'the documented fallback interval');
  await Leaderboard.open();
  assert.equal(intervals.length, 1, 'opening the screen starts one timer');
  assert.equal(intervals[0].ms, 20000);
  const tick = () => intervals[0].fn();

  tick();
  await flush();
  assert.equal(calls.challenges.length, 0, 'an open live socket makes the fallback a no-op');

  ctx.App.eventsWs.readyState = 3;
  ctx.document.visibilityState = 'hidden';
  tick();
  await flush();
  assert.equal(calls.challenges.length, 0, 'a hidden tab does not poll');

  ctx.document.visibilityState = 'visible';
  tick();
  await flush();
  assert.equal(calls.challenges.length, 1, 'visible and disconnected: the screen checks again');
  assert.deepEqual(plain(calls.standing), [{ quiet: true }]);

  Leaderboard.close();
  assert.equal(intervals[0].cleared, true, 'closing the screen stops the timer');
  tick();
  await flush();
  assert.equal(calls.challenges.length, 1, 'and the old callback does nothing once closed');
});

// ── my-standing.js: a quiet failed read keeps the card ────────────────

test('a quiet standing read keeps the card when it fails, and a normal one still hides it', async () => {
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const realFetch = globalThis.fetch;
  const ranking = (extra = {}) => ({
    scope: 'season', season_id: 4, rank: 3, total_points: 1750,
    total_participants: 12, next_rank: 2, points_to_next: 12, ...extra,
  });
  const fakeFetch = (rank, totalPoints, ledger) => async (url) => ({
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      data: url.includes('/me/ranking') ? ranking({ rank, total_points: totalPoints })
        : [{ activities_total: ledger }],
    }),
  });

  try {
    globalThis.fetch = fakeFetch(3, 1750, 1800);
    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'ready');
    assert.equal(myStandingStore.get().ranking.rank, 3);
    assert.equal(myStandingStore.get().pending, 50, 'the ledger is ahead of the standings');

    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready', 'a quiet failure leaves the card standing');
    assert.equal(myStandingStore.get().ranking.rank, 3);
    assert.equal(myStandingStore.get().pending, 50, 'and keeps the pending line');

    globalThis.fetch = fakeFetch(2, 1800, 1800);
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().ranking.rank, 2, 'the next successful quiet read moves it');
    assert.equal(myStandingStore.get().pending, 0);

    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'none', 'a normal failed read still hides the card');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a quiet standing read that fails before any data leaves the store idle', async () => {
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'idle', 'no loading state or hidden card from a quiet failure');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── topochain-leaderboard.js: quiet reloads in place ──────────────────

function loadStandings() {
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
  };
  sandbox.window.document = sandbox.document;
  const TL = new Function('window', 'document', 'module',
    `${read('frontend/src/features/leaderboard/topochain-leaderboard.js')}\nreturn TopochainLeaderboard;`)(
    sandbox.window, sandbox.document, undefined);
  TL._store = store;
  return { TL, store };
}

const EVENT = { id: 7, name: 'Season 1', display_leaderboard: true, type: 'season' };
const ROW = {
  rank: 1, row_ref: 'ref-1', is_non_podium: false, username: 'ada', display_name: 'Ada',
  identifier: 'ada***', total_points: 100, extra_points: 0, event_total_produced_blocks: 0,
  event_success_rate: 0, wallet_address: null, bech32m: null, discord: 'ada', is_viewer: false,
};

function pageOf(url) {
  return Number(new URL(url, 'http://x').searchParams.get('page'));
}

function boardPage(rows, page, totalPages) {
  return {
    status: 200,
    ok: true,
    data: {
      success: true,
      data: { event: EVENT, leaderboard: rows },
      meta: { page, per_page: 100, total: rows.length, total_pages: totalPages },
    },
  };
}

async function withEnglish(fn) {
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
}

test('a quiet standings read keeps the rows and shows no error when any page fails', async () => {
  await withEnglish(async () => {
    const { TL, store } = loadStandings();
    TL._open = true;
    const original = { event: EVENT, leaderboard: [{ ...ROW, total_points: 100 }] };
    TL._data = original;
    TL._meta = { page: 1, per_page: 100, total: 1, total_pages: 2 };
    TL._loading = false;
    TL._error = null;
    TL._renderBody();
    const bodyBefore = store.state.body;

    TL.fetchJson = (url) => Promise.resolve(pageOf(url) === 1
      ? boardPage([{ ...ROW, total_points: 150 }], 1, 2)
      : { status: 500, ok: false, data: { success: false, error: 'The season could not be read.' } });

    await TL.loadLeaderboard({ quiet: true });
    assert.equal(TL._data, original, 'the board already on screen stays');
    assert.equal(TL._error, null, 'no error is painted over real numbers');
    assert.equal(TL._loading, false, 'and no loading state replaces the rows');
    assert.equal(store.state.body, bodyBefore, 'nothing was re-rendered');
  });
});

test('a quiet standings read swaps the board in one step and refreshes its open row', async () => {
  await withEnglish(async () => {
    const { TL, store } = loadStandings();
    TL._open = true;
    const oldRow = { ...ROW, rank: 2, total_points: 100, extra_points: 0, is_viewer: true };
    TL._data = { event: EVENT, leaderboard: [oldRow] };
    TL._meta = { page: 1, per_page: 100, total: 1, total_pages: 2 };
    TL._loading = false;
    TL._error = null;
    TL._drillRow = oldRow;
    TL._renderBody();

    const gate = deferred();
    const urls = [];
    TL.fetchJson = (url) => {
      urls.push(url);
      if (pageOf(url) === 1) {
        return Promise.resolve(boardPage([{ ...ROW, rank: 1, total_points: 150, extra_points: 50, is_viewer: true }], 1, 2));
      }
      return gate.promise;
    };

    const pending = TL.loadLeaderboard({ quiet: true });
    await flush();
    assert.deepEqual(urls.map(pageOf), [1, 2], 'the reload walks every page, as a normal load does');
    assert.equal(TL._data.leaderboard[0].total_points, 100, 'the old board stays up until every page is in');

    gate.resolve(boardPage([{ ...ROW, rank: 3, row_ref: 'ref-3', username: 'bob', total_points: 40 }], 2, 2));
    await pending;

    assert.deepEqual(TL._data.leaderboard.map((r) => [r.rank, r.total_points]), [[1, 150], [3, 40]],
      'all pages arrive before the board is replaced');
    assert.equal(TL._meta.total_pages, 2);
    assert.equal(TL._drillRow, TL._data.leaderboard[0], 'the open row is the fresh row object');
    assert.equal(TL._drillRow.total_points, 150, 'so its numbers move');
    assert.equal(store.state.body.rows.length, 2, 'the rendered table was replaced in one step');
    assert.equal(store.state.body.rows[0].points, '150');
    assert.equal(store.state.drill.index, 0, 'the drill-down was re-rendered under the fresh row');
    assert.ok(store.state.drill.figures.some((f) => f.key === 'challenges' && f.value === '50'),
      'and shows its updated challenge points');
  });
});
