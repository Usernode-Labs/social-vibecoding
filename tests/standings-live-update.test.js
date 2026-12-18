'use strict';
// Live standings updates: a rebuild tells open Leaderboard panes to re-read
// their numbers in place, and a quiet fallback catches up when the live
// socket is unavailable.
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

function stubModule(id, exports) {
  const resolved = require.resolve(id);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

const scorer = require('../src/services/topochain/challenge-scorer');

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const HOUR = 3_600_000;

function standingsPool({ at = NOW, fresh = NOW, newer = true, ahead = false } = {}) {
  return {
    async query(sql, params) {
      if (sql === scorer.LAST_AGGREGATE_SQL) {
        return { rows: at == null ? [] : [{ at: new Date(at), fresh: fresh == null ? null : new Date(fresh) }] };
      }
      if (sql === scorer.LEDGER_NEWER_SQL) {
        return { rows: [{ newer: typeof newer === 'function' ? newer(params[0]) : newer }] };
      }
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

function withBuilder(fn) {
  return stubModule('../src/services/topochain/snapshot-builder', {
    buildSnapshots: async () => ({ events: [{}] }),
  });
}
function withWs(push) {
  return stubModule('../src/services/ws', { pushStandingsUpdate: push });
}

test('a standings rebuild announces once, and an idle check announces nothing', async () => {
  const pushes = [];
  const restoreWs = withWs((payload) => pushes.push(payload));
  const restoreBuilder = withBuilder();
  try {
    const pool = standingsPool({ at: NOW, fresh: NOW, newer: true });
    assert.deepEqual(await scorer.maybeAggregate(pool, { hours: 6, now: NOW + HOUR }),
      { events: 1, refreshed: true });
    assert.equal(pushes.length, 1, 'one rebuild, one announcement');
    assert.equal(typeof pushes[0].at, 'string');
    assert.ok(!Number.isNaN(Date.parse(pushes[0].at)), 'the payload carries an ISO time');

    const idle = standingsPool({ at: NOW, fresh: NOW, newer: false, ahead: false });
    assert.equal(await scorer.maybeAggregate(idle, { hours: 6, now: NOW + HOUR }), null);
    assert.equal(pushes.length, 1, 'nothing rebuilt: no message');

    const ahead = standingsPool({ at: NOW, fresh: NOW + 10 * 60_000, newer: false, ahead: true });
    assert.deepEqual(await scorer.maybeAggregate(ahead, { hours: 6, now: NOW + HOUR }),
      { events: 1, refreshed: true, reason: 'ledger_ahead' });
    assert.equal(pushes.length, 2, 'the ledger-ahead rebuild announces too');

    const fresh = standingsPool({ at: null, fresh: null });
    assert.deepEqual(await scorer.maybeAggregate(fresh, { hours: 6, now: NOW }),
      { events: 1 });
    assert.equal(pushes.length, 3, 'and a new snapshot generation');
  } finally {
    restoreBuilder();
    restoreWs();
  }
});

test('a throwing push does not fail the rebuild', async () => {
  const restoreWs = withWs(() => { throw new Error('ws unavailable'); });
  const restoreBuilder = withBuilder();
  try {
    const pool = standingsPool({ at: NOW, fresh: NOW, newer: true });
    assert.deepEqual(await scorer.maybeAggregate(pool, { hours: 6, now: NOW + HOUR }),
      { events: 1, refreshed: true });
  } finally {
    restoreBuilder();
    restoreWs();
  }
});

test('standings_update reaches the global bus carrying only type and at', () => {
  const published = [];
  const restoreBus = stubModule('../src/services/ws-bus', {
    publish: (kind, routing, data) => published.push({ kind, routing, data }),
    publishBatched: () => {},
    start: () => {},
  });
  const wsPath = require.resolve('../src/services/ws');
  const previousWs = require.cache[wsPath];
  delete require.cache[wsPath];
  try {
    const ws = require(wsPath);
    ws.pushStandingsUpdate({ at: '2026-12-18T19:00:00.000Z' });
    assert.deepEqual(published, [{
      kind: 'global',
      routing: null,
      data: { type: 'standings_update', at: '2026-12-18T19:00:00.000Z' },
    }]);
    published.length = 0;
    ws.broadcastGlobal({
      type: 'standings_update',
      at: '2026-12-18T19:00:01.000Z',
      userId: 7,
      rank: 3,
      points: 99,
    });
    assert.deepEqual(published[0].data,
      { type: 'standings_update', at: '2026-12-18T19:00:01.000Z' },
      'no user, rank or points is sent to every socket');
  } finally {
    restoreBus();
    if (previousWs) require.cache[wsPath] = previousWs;
    else delete require.cache[wsPath];
  }
});

function loadLeaderboard() {
  const intervals = [];
  const ctx = {
    PlatformI18n: englishPlatformI18n(),
    console,
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState() {}, pushState() {} },
    document: {
      visibilityState: 'visible',
      getElementById: () => ({ classList: { toggle() {}, contains: () => false } }),
    },
    App: { eventsWs: { readyState: 1 } },
    TopochainLeaderboard: { open() {}, close() {}, loadLeaderboard: async () => {} },
    TopochainChallenges: { open() {}, close() {}, loadChallenges: async () => {} },
    TopochainEventContext: { open() {}, close() {} },
    MyStanding: { load: async () => {} },
    setInterval: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      intervals.push(timer);
      return timer;
    },
    clearInterval: (timer) => { if (timer) timer.cleared = true; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  const code = read('frontend/src/features/leaderboard/leaderboard.js').replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = Leaderboard;`, ctx);
  return { Leaderboard: ctx.__lb, ctx, intervals };
}

test('applyStandingsUpdate re-reads only the open pane', async () => {
  const { Leaderboard, ctx } = loadLeaderboard();
  const calls = [];
  ctx.TopochainLeaderboard.loadLeaderboard = async (opts) => { calls.push(['standings', opts]); };
  ctx.MyStanding.load = async (opts) => { calls.push(['standing', opts]); };
  ctx.TopochainChallenges.loadChallenges = async (opts) => { calls.push(['challenges', opts]); };

  Leaderboard._open = false;
  Leaderboard.section = 'challenges';
  await Leaderboard.applyStandingsUpdate();
  assert.deepEqual(calls, [], 'closed screen costs no read');

  Leaderboard._open = true;
  Leaderboard.section = 'kudos';
  await Leaderboard.applyStandingsUpdate();
  assert.deepEqual(calls, [], 'Kudos is not re-read');

  const plain = (value) => JSON.parse(JSON.stringify(value));
  Leaderboard.section = 'topochain';
  await Leaderboard.applyStandingsUpdate();
  assert.deepEqual(plain(calls), [['standings', { quiet: true }]]);

  calls.length = 0;
  Leaderboard.section = 'challenges';
  await Leaderboard.applyStandingsUpdate();
  assert.deepEqual(plain(calls).sort(), [
    ['challenges', { fresh: true }],
    ['standing', { quiet: true }],
  ]);

  calls.length = 0;
  Leaderboard.section = 'challenge-history';
  await Leaderboard.applyStandingsUpdate();
  assert.deepEqual(plain(calls).sort(), [
    ['challenges', { fresh: true }],
    ['standing', { quiet: true }],
  ]);
});

test('the fallback re-checks every 20 seconds only while visible and offline', async () => {
  const { Leaderboard, ctx, intervals } = loadLeaderboard();
  const calls = [];
  ctx.TopochainLeaderboard.loadLeaderboard = async (opts) => { calls.push(opts); };
  Leaderboard.section = 'topochain';
  await Leaderboard.open();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 20000);
  const tick = intervals[0].fn;

  ctx.App.eventsWs = { readyState: 1 };
  ctx.document.visibilityState = 'visible';
  tick();
  assert.equal(calls.length, 0, 'socket open: the live message does the work');

  ctx.App.eventsWs = { readyState: 3 };
  ctx.document.visibilityState = 'hidden';
  tick();
  assert.equal(calls.length, 0, 'hidden browser tab: no poll');

  ctx.document.visibilityState = 'visible';
  tick();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { quiet: true });

  Leaderboard.close();
  assert.equal(intervals[0].cleared, true, 'closing the screen clears the timer');
});

test('a quiet MyStanding load that fails keeps the card on screen', async () => {
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: url.includes('/me/ranking')
          ? { rank: 3, total_points: 100, season_id: 1, total_participants: 10 }
          : [{ activities_total: 100 }],
      }),
    });
    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'ready');
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready', 'the card stays');
    assert.equal(myStandingStore.get().ranking.rank, 3, 'with its numbers');
  } finally {
    globalThis.fetch = realFetch;
  }
});

function loadStandings() {
  const store = {
    state: { mounted: false, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
    get: () => store.state,
    subscribe: () => () => {},
    setFlush: () => {},
  };
  const sandbox = { window: {}, document: { getElementById: () => null }, console };
  sandbox.window.document = sandbox.document;
  const TL = new Function('window', 'document', 'module',
    `${read('frontend/src/features/leaderboard/topochain-leaderboard.js')}\nreturn TopochainLeaderboard;`)(
    sandbox.window, sandbox.document, undefined);
  TL._store = store;
  return { TL, store };
}

const ROW = {
  rank: 1, is_non_podium: false, display_name: 'Ada', identifier: 'ada***',
  total_points: 100, extra_points: 0, event_total_produced_blocks: 0,
  event_success_rate: 0, wallet_address: null, bech32m: null, discord: null,
  row_ref: 'ref-ada',
};
const EVENT = { id: 7, name: 'Season 1', display_leaderboard: true, type: 'season' };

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

test('a quiet standings reload swaps every page in at once and keeps the open row attached', async () => {
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  try {
    const { TL, store } = loadStandings();
    TL._open = true;
    TL._loading = false;
    TL._error = null;
    const oldRow = { ...ROW, total_points: 10 };
    TL._data = { event: EVENT, leaderboard: [oldRow] };
    TL._meta = { page: 1, per_page: 100, total: 1, total_pages: 1 };
    TL._drillRow = oldRow;
    TL._renderBody();

    let releasePageTwo;
    const pageTwo = new Promise((resolve) => { releasePageTwo = resolve; });
    TL.fetchJson = (url) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page'));
      if (page === 1) {
        return Promise.resolve(boardPage([{ ...ROW, total_points: 99 }], 1, 2));
      }
      return pageTwo;
    };
    const loading = TL.loadLeaderboard({ quiet: true });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(TL._data.leaderboard.length, 1, 'page 1 does not paint a short board');
    assert.equal(TL._data.leaderboard[0].total_points, 10, 'old numbers stay until every page lands');

    releasePageTwo(boardPage([{ ...ROW, row_ref: 'ref-2', display_name: 'Grace', rank: 2, total_points: 50 }], 2, 2));
    await loading;
    assert.equal(TL._data.leaderboard.length, 2, 'all pages swapped in together');
    assert.equal(TL._data.leaderboard[0].total_points, 99);
    assert.equal(TL._drillRow, TL._data.leaderboard[0], 'the open row is the fresh object');
    assert.equal(TL._drillRow.total_points, 99, 'so its numbers moved');
    assert.equal(store.state.body.state, 'table');
    assert.ok(store.state.body.rows[0].points.includes('99'));
  } finally {
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
});

test('a quiet standings reload that fails keeps the rows and sets no error', async () => {
  const { TL, store } = loadStandings();
  TL._open = true;
  TL._loading = false;
  TL._error = null;
  TL._data = { event: EVENT, leaderboard: [{ ...ROW }] };
  TL._meta = { page: 1, per_page: 100, total: 1, total_pages: 1 };
  const before = TL._data;
  TL.fetchJson = async () => ({ status: 500, ok: false, data: { success: false, error: 'boom' } });
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, before, 'the rows already on screen stay');
  assert.equal(TL._error, null, 'no error state');
  assert.equal(TL._loading, false);
});
