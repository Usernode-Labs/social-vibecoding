'use strict';
// #7803: "add real-time points and ranking updates to the leaderboard".
//
// The server already rebuilds the standings within seconds of a credit
// (#6964). What was missing was telling open screens that it happened, so the
// Leaderboard sat on its old ranks until a pull or a reopen.
//
// This pins both halves: challenge-scorer.js announces a rebuild (and only a
// rebuild), ws.js carries `standings_update` platform-wide with nothing but a
// timestamp, and the Leaderboard controller re-reads the pane on screen in
// place — quietly, so a failed live read keeps the numbers already shown.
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

const scorer = require('../src/services/topochain/challenge-scorer');
const snapshotBuilder = require('../src/services/topochain/snapshot-builder');
const ws = require('../src/services/ws');
const wsBus = require('../src/services/ws-bus');

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 11, 15, 2, 0, 0);

// ── The scorer announces a rebuild ──────────────────────────────────────

// A pool whose latest snapshot is NOW and whose ledger may or may not be
// ahead of it, as tests/challenge-scoring.test.js scripts it.
function standingsPool({ newer = true, ahead = false } = {}) {
  return {
    async query(sql) {
      if (sql === scorer.LAST_AGGREGATE_SQL) {
        return { rows: [{ at: new Date(NOW), fresh: new Date(NOW) }] };
      }
      if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

// The builder is what a rebuild calls, and the push is what the rebuild tells
// the sockets: stub the CALLEES, never the code under test.
async function withAggregateStubs(fn) {
  const realBuild = snapshotBuilder.buildSnapshots;
  const realPush = ws.pushStandingsUpdate;
  const pushed = [];
  snapshotBuilder.buildSnapshots = async () => ({ events: [{}] });
  ws.pushStandingsUpdate = (data) => { pushed.push(data); };
  try {
    await fn(pushed);
  } finally {
    snapshotBuilder.buildSnapshots = realBuild;
    ws.pushStandingsUpdate = realPush;
  }
}

test('a rebuild announces the standings once; nothing rebuilt announces nothing', async () => {
  await withAggregateStubs(async (pushed) => {
    const out = await scorer.maybeAggregate(standingsPool({ newer: true }), { hours: 6, now: NOW + HOUR });
    assert.deepEqual(out, { events: 1, refreshed: true });
    assert.equal(pushed.length, 1, 'one rebuild is one message');
    assert.deepEqual(Object.keys(pushed[0]), ['at'], 'only when it happened: no user, rank or points');
    assert.match(pushed[0].at, /^\d{4}-\d{2}-\d{2}T/);

    assert.equal(await scorer.maybeAggregate(
      standingsPool({ newer: false, ahead: false }), { hours: 6, now: NOW + HOUR }
    ), null);
    assert.equal(pushed.length, 1, 'the null path sends nothing');
  });
});

test('a push that throws does not fail the rebuild', async () => {
  const realBuild = snapshotBuilder.buildSnapshots;
  const realPush = ws.pushStandingsUpdate;
  snapshotBuilder.buildSnapshots = async () => ({ events: [{}] });
  ws.pushStandingsUpdate = () => { throw new Error('no sockets here'); };
  try {
    assert.deepEqual(
      await scorer.maybeAggregate(standingsPool(), { hours: 6, now: NOW + HOUR }),
      { events: 1, refreshed: true },
      'the points were counted whatever the announcement did'
    );
  } finally {
    snapshotBuilder.buildSnapshots = realBuild;
    ws.pushStandingsUpdate = realPush;
  }
});

test('the message reaches the bus platform-wide, carrying only type and at', () => {
  const published = [];
  const realPublish = wsBus.publish;
  wsBus.publish = (kind, routing, data) => { published.push({ kind, routing, data }); };
  try {
    ws.pushStandingsUpdate({ at: '2026-12-15T02:00:00.000Z', extra: 'not sent' });
  } finally {
    wsBus.publish = realPublish;
  }
  assert.deepEqual(published, [{
    kind: 'global',
    routing: null,
    data: { type: 'standings_update', at: '2026-12-15T02:00:00.000Z' },
  }]);
});

// ── The Leaderboard controller re-reads in place ───────────────────────

const LB_SRC = read('frontend/src/features/leaderboard/leaderboard.js');

function loadLeaderboard({ readyState = 1, visibility = 'visible' } = {}) {
  const calls = { topochain: [], standing: [], challenges: [] };
  const timers = [];
  const cleared = [];
  const document = { visibilityState: visibility, getElementById: () => null };
  const ctx = {
    document,
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState: (_s, _t, url) => { ctx.location.hash = url; } },
    console,
    setInterval: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length; },
    clearInterval: (id) => { cleared.push(id); },
    App: { setHeaderTitle() {}, eventsWs: { readyState } },
    TopochainLeaderboard: {
      open() {}, close() {},
      loadLeaderboard: async (opts) => { calls.topochain.push(opts); },
    },
    TopochainChallenges: {
      open() {}, close() {},
      loadChallenges: async (opts) => { calls.challenges.push(opts); },
    },
    TopochainEventContext: { open() {}, close() {} },
    MyStanding: { load: async (opts) => { calls.standing.push(opts); } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  ctx.PlatformI18n = englishPlatformI18n();
  vm.runInContext(`${LB_SRC}\n;globalThis.__lb = Leaderboard;`, ctx);
  return { Leaderboard: ctx.__lb, calls, timers, cleared, document, ctx };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('each tab re-reads its own pane, quietly, and kudos or a closed screen is left alone', async () => {
  const { Leaderboard, calls } = loadLeaderboard();
  Leaderboard._open = true;

  Leaderboard.section = 'topochain';
  Leaderboard.applyStandingsUpdate({ at: 'x' });
  await flush();
  assert.equal(calls.topochain.length, 1);
  assert.equal(calls.topochain[0].quiet, true, 'the rows replace in place');

  Leaderboard.section = 'challenges';
  Leaderboard.applyStandingsUpdate({ at: 'x' });
  await flush();
  assert.equal(calls.standing.length, 1);
  assert.equal(calls.standing[0].quiet, true, 'the standing card re-reads without hiding itself');
  assert.equal(calls.challenges.length, 1);
  assert.equal(calls.challenges[0].fresh, true, 'the challenge totals re-read in place');

  Leaderboard.section = 'challenge-history';
  Leaderboard.applyStandingsUpdate({ at: 'x' });
  await flush();
  assert.equal(calls.standing.length, 2);
  assert.equal(calls.challenges.length, 2);

  Leaderboard.section = 'kudos';
  Leaderboard.applyStandingsUpdate({ at: 'x' });
  await flush();
  assert.equal(calls.topochain.length, 1);
  assert.equal(calls.standing.length, 2, 'kudos already updates live and is skipped');

  Leaderboard.section = 'topochain';
  Leaderboard._open = false;
  Leaderboard.applyStandingsUpdate({ at: 'x' });
  await flush();
  assert.equal(calls.topochain.length, 1, 'a closed screen costs no read');
});

test('a burst is one read: a message while one is running is dropped', async () => {
  const { Leaderboard, calls } = loadLeaderboard();
  Leaderboard._open = true;
  Leaderboard.section = 'topochain';
  Leaderboard.applyStandingsUpdate();
  Leaderboard.applyStandingsUpdate();
  Leaderboard.applyStandingsUpdate();
  await flush();
  assert.equal(calls.topochain.length, 1);
});

test('the fallback re-checks every 20 seconds, only while visible and with the socket down', async () => {
  const first = loadLeaderboard({ readyState: 1 });
  assert.equal(first.Leaderboard.STANDINGS_RECHECK_MS, 20000);
  await first.Leaderboard.open();
  assert.equal(first.timers.length, 1, 'an open screen arms one beat');
  assert.equal(first.timers[0].ms, 20000);

  first.Leaderboard.section = 'topochain';
  first.timers[0].fn();
  await flush();
  assert.equal(first.calls.topochain.length, 0, 'the socket is open: the live message is the path');

  first.document.visibilityState = 'hidden';
  first.ctx.App.eventsWs.readyState = 3;
  first.timers[0].fn();
  await flush();
  assert.equal(first.calls.topochain.length, 0, 'a hidden tab checks nothing');

  first.document.visibilityState = 'visible';
  first.timers[0].fn();
  await flush();
  assert.equal(first.calls.topochain.length, 1, 'visible and disconnected: ask again');

  first.Leaderboard.close();
  assert.deepEqual(first.cleared, [first.timers[0].id], 'closing stops the beat');
  assert.equal(first.Leaderboard._standingsTimer, null);
});

// ── A failed quiet read keeps what is on screen ────────────────────────

test('a quiet standing read that fails keeps the card as it is', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  try {
    const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
    const ranking = { rank: 3, total_points: 1750, total_participants: 12 };
    myStandingStore.set({ status: 'ready', ranking, pending: 40, revealed: false });
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready', 'the card is not hidden by a failed live read');
    assert.deepEqual(myStandingStore.get().ranking, ranking);
    assert.equal(myStandingStore.get().pending, 40);
  } finally {
    global.fetch = realFetch;
  }
});

const TOPO_SRC = read('frontend/src/features/leaderboard/topochain-leaderboard.js');

function loadTopochain() {
  const store = {
    state: { mounted: true, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
    get: () => store.state,
    subscribe: () => () => {},
    setFlush: () => {},
  };
  const ctx = {
    window: {}, document: { getElementById: () => null }, console,
    URLSearchParams, PlatformI18n: englishPlatformI18n(),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${TOPO_SRC}\n;globalThis.__tl = TopochainLeaderboard;`, ctx);
  const TL = ctx.__tl;
  TL._store = store;
  return { TL, store };
}

const ROW = (rank, points) => ({
  rank, total_points: points, display_name: `person${rank}`, row_ref: `r${rank}`,
  is_non_podium: false, is_viewer: false,
});

test('a quiet standings read that fails keeps the rows and paints no error', async () => {
  const { TL } = loadTopochain();
  TL._open = true;
  const before = { event: { id: 7, display_leaderboard: true }, leaderboard: [ROW(1, 10)] };
  TL._data = before;
  TL._loading = false;
  TL._error = null;
  TL.fetchJson = async () => ({ ok: false, status: 500, data: { success: false } });
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, before, 'the rows already on screen stay');
  assert.equal(TL._error, null, 'no red banner from a failed live read');
  assert.equal(TL._loading, false);
});

test('a quiet standings read swaps every page in at once and keeps the open row', async () => {
  const { TL, store } = loadTopochain();
  TL._open = true;
  const oldRow = ROW(2, 50);
  TL._data = { event: { id: 7, display_leaderboard: true }, leaderboard: [ROW(1, 100), oldRow] };
  TL._loading = false;
  TL._error = null;
  TL._drillRow = oldRow;
  const freshRow = ROW(2, 90);
  TL.fetchJson = async (url) => (/[?&]page=1(&|$)/.test(url)
    ? { ok: true, data: { success: true, data: { event: { id: 7, display_leaderboard: true }, leaderboard: [ROW(1, 110), freshRow] }, meta: { total_pages: 2 } } }
    : { ok: true, data: { success: true, data: { leaderboard: [ROW(3, 70)] } } });
  await TL.loadLeaderboard({ quiet: true });
  assert.deepEqual(TL._data.leaderboard.map((r) => r.total_points), [110, 90, 70],
    'both pages land in one swap');
  assert.equal(TL._data.leaderboard[1], freshRow, 'the row object is the fresh one');
  assert.equal(TL._drillRow, freshRow, 'the open drill follows its user to the fresh row');
  assert.equal(store.state.drill !== undefined, true, 'and the drill is re-rendered');
});
