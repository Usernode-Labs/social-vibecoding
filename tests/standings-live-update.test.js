'use strict';
// #7803: the Leaderboard's standing and rows update live when new points are
// counted.
//
// The scorer announces a completed rebuild (and only a rebuild), ws lets the
// data-free standings_update through to every instance, and an open
// Leaderboard re-reads the pane it shows in place. While the live socket is
// down it re-checks every 20 seconds.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const plain = (x) => JSON.parse(JSON.stringify(x));

// ── server: the scorer announces a rebuild, and only a rebuild ──────────

const wsPath = require.resolve('../src/services/ws');
const pushes = [];
let pushBehaviour = () => {};
require.cache[wsPath] = {
  id: wsPath, filename: wsPath, loaded: true, paths: [],
  exports: { pushStandingsUpdate: (data) => { pushes.push(data); pushBehaviour(data); } },
};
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
    return { rows: [] }; // snapshot builder: no events to sweep
  };
  return pool;
}

test('a rebuild calls pushStandingsUpdate once, a no-op calls it not at all', async () => {
  pushes.length = 0;
  const out = await scorer.maybeAggregate(standingsPool(), { hours: 6 });
  assert.ok(out, 'the ledger ahead rebuild happened');
  await scorer.maybeAggregate(standingsPool(), { hours: 6 });
  await scorer.maybeAggregate(standingsPool({ ahead: true }), { hours: 6 });
  assert.equal(pushes.length, 3, 'one message for each branch that rebuilt');
  for (const data of pushes) {
    assert.equal(Object.keys(data).join(','), 'at');
    assert.ok(!Number.isNaN(Date.parse(data.at)), 'at is an ISO time');
  }

  pushes.length = 0;
  assert.equal(await scorer.maybeAggregate(standingsPool({ newer: false, ahead: false }), { hours: 6 }), null);
  assert.equal(pushes.length, 0, 'nothing rebuilt: nothing announced');
});

test('a failing push never fails the rebuild', async () => {
  pushes.length = 0;
  pushBehaviour = () => { throw new Error('socket down'); };
  try {
    const out = await scorer.maybeAggregate(standingsPool(), { hours: 6 });
    assert.ok(out, 'the rebuild is still reported to its caller');
    assert.equal(pushes.length, 1);
  } finally {
    pushBehaviour = () => {};
  }
});

// ── server: broadcastGlobal lets standings_update through, stripped ─────

function loadWs(published) {
  const _origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'ws') return { WebSocketServer: class {} };
    if (request === 'jsonwebtoken') return { verify: () => ({}), sign: () => '' };
    return _origLoad.call(this, request, ...rest);
  };
  const stub = (id, exports) => {
    require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
  };
  const ids = {
    pool: require.resolve('../src/db/pool'),
    logger: require.resolve('../src/services/logger'),
    notifications: require.resolve('../src/services/notifications'),
    events: require.resolve('../src/services/events'),
    appAccess: require.resolve('../src/services/app-access'),
    wsBus: require.resolve('../src/services/ws-bus'),
    subject: require.resolve('../src/services/ws'),
  };
  const orig = {};
  for (const [k, id] of Object.entries(ids)) orig[k] = require.cache[id];
  stub(ids.pool, { getPool: () => ({ query: async () => ({ rows: [] }) }) });
  stub(ids.logger, { info() {}, warn() {}, error() {}, debug() {} });
  stub(ids.notifications, {});
  stub(ids.events, { record() {}, EVENT_TYPES: {} });
  stub(ids.appAccess, { checkAppAccess: async () => true });
  stub(ids.wsBus, {
    publish: (kind, routing, data) => { published.push({ kind, routing, data }); },
    start() {}, stop() {},
  });
  delete require.cache[ids.subject];
  const ws = require('../src/services/ws');
  Module._load = _origLoad;
  delete require.cache[ids.subject];
  for (const [k, id] of Object.entries(ids)) {
    if (orig[k]) require.cache[id] = orig[k]; else delete require.cache[id];
  }
  return ws;
}

test('broadcastGlobal carries standings_update to the bus with only type and at', () => {
  const published = [];
  const ws = loadWs(published);
  const at = '2026-11-12T17:00:00.000Z';
  ws.pushStandingsUpdate({ at, userId: 7, rank: 2, points: 500 });
  assert.equal(published.length, 1);
  assert.deepEqual(published[0], {
    kind: 'global', routing: null, data: { type: 'standings_update', at },
  });
  ws.broadcastGlobal({ type: 'standings_update', at, hidden: 'x' });
  assert.deepEqual(published[1].data, { type: 'standings_update', at },
    'no extra field rides along even when a caller supplies one');
});

// ── client: Leaderboard.applyStandingsUpdate and the fallback timer ─────

const lbSrc = read('frontend/src/features/leaderboard/leaderboard.js');

function loadLeaderboard({ kudos = true } = {}) {
  const calls = [];
  const classes = new Map();
  const el = (id) => {
    if (!classes.has(id)) classes.set(id, new Set());
    const set = classes.get(id);
    return { classList: { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) } };
  };
  const timers = [];
  const ctx = {
    App: {
      eventsWs: { readyState: 1 },
      setHeaderTitle() {},
      _leaderboardTitle: () => 'Leaderboard',
    },
    TopochainChallenges: {
      open() {}, close() {},
      loadChallenges: (opts) => { calls.push(['challenges', opts]); return Promise.resolve(); },
    },
    TopochainLeaderboard: {
      open() {}, close() {},
      loadLeaderboard: (opts) => { calls.push(['leaderboard', opts]); return Promise.resolve(); },
    },
    MyStanding: {
      load: (opts) => { calls.push(['standing', opts]); return Promise.resolve(); },
    },
    TopochainEventContext: { open() {}, close() {}, select() {} },
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState: (_s, _t, url) => { ctx.location.hash = url; } },
    document: { getElementById: el, visibilityState: 'visible', addEventListener() {} },
    console,
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
    setInterval: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timers.length;
    },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    PlatformI18n: {
      t: (id) => id,
      listText: (x) => String(x),
    },
  };
  if (kudos) ctx.Kudos = {};
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${lbSrc}\n;globalThis.__lb = Leaderboard; globalThis.__ms = Leaderboard.STANDINGS_RECHECK_MS;`, ctx);
  return { Leaderboard: ctx.__lb, ctx, calls, timers, ms: ctx.__ms };
}

test('applyStandingsUpdate re-reads the open pane, and ignores closed, kudos and a run in flight', async () => {
  {
    const { Leaderboard, calls } = loadLeaderboard();
    await Leaderboard.applyStandingsUpdate();
    assert.deepEqual(plain(calls), [], 'closed: no reads');
    Leaderboard._open = true;
    Leaderboard.section = 'kudos';
    await Leaderboard.applyStandingsUpdate();
    assert.deepEqual(plain(calls), [], 'kudos: no reads');
    Leaderboard.section = 'topochain';
    await Leaderboard.applyStandingsUpdate();
    assert.deepEqual(plain(calls), [['leaderboard', { quiet: true }]]);
    calls.length = 0;
    for (const section of ['challenges', 'challenge-history']) {
      Leaderboard.section = section;
      await Leaderboard.applyStandingsUpdate();
      assert.deepEqual(plain(calls), [
        ['standing', { quiet: true }],
        ['challenges', { fresh: true }],
      ], `${section}: standing and grid refresh`);
      calls.length = 0;
    }
  }
  {
    const { Leaderboard, ctx, calls } = loadLeaderboard();
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    ctx.TopochainLeaderboard.loadLeaderboard = (opts) => {
      calls.push(['leaderboard', opts]);
      return pending;
    };
    Leaderboard._open = true;
    Leaderboard.section = 'topochain';
    const first = Leaderboard.applyStandingsUpdate();
    const second = Leaderboard.applyStandingsUpdate();
    assert.equal(calls.length, 1, 'a second call while one runs does nothing');
    release();
    await Promise.all([first, second]);
    await Leaderboard.applyStandingsUpdate();
    assert.equal(calls.length, 2, 'the guard clears once the run settles');
  }
});

test('the fallback timer runs every 20s only while visible and the socket is not open', async () => {
  const { Leaderboard, ctx, calls, timers, ms } = loadLeaderboard();
  assert.equal(ms, 20000);
  Leaderboard.section = 'topochain';
  await Leaderboard.open();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 20000);

  ctx.App.eventsWs.readyState = 1;
  timers[0].fn();
  await tick();
  assert.deepEqual(plain(calls), [], 'socket open: no re-check');

  ctx.App.eventsWs.readyState = 3;
  ctx.document.visibilityState = 'hidden';
  timers[0].fn();
  await tick();
  assert.deepEqual(plain(calls), [], 'tab hidden: no re-check');

  ctx.document.visibilityState = 'visible';
  timers[0].fn();
  await tick();
  assert.deepEqual(plain(calls), [['leaderboard', { quiet: true }]]);

  Leaderboard.close();
  assert.equal(timers[0].cleared, true, 'closing clears the timer');
});

// ── client: quiet reads keep what is on screen on failure ───────────────

test('a quiet MyStanding.load failure keeps the ready standing', async () => {
  const { loadTsx } = require('./lib/render-tsx');
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const realFetch = globalThis.fetch;
  const ranking = { rank: 3, total_points: 1750, total_participants: 12, season_id: 4 };
  myStandingStore.set({ status: 'ready', ranking, pending: 20, revealed: false });
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  try {
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready');
    assert.deepEqual(myStandingStore.get().ranking, ranking);
    assert.equal(myStandingStore.get().pending, 20);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a quiet loadLeaderboard failure keeps the rows and sets no error', async () => {
  const store = {
    state: { mounted: true, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
    get: () => store.state,
    subscribe: () => () => {},
    setFlush: () => {},
  };
  const sandbox = {
    window: {}, document: { getElementById: () => null }, console,
    PlatformI18n: { t: (id) => id, listText: (x) => String(x) },
  };
  sandbox.window.document = sandbox.document;
  const topoJs = read('frontend/src/features/leaderboard/topochain-leaderboard.js');
  const TL = new Function('window', 'document', 'module',
    `${topoJs}\nreturn TopochainLeaderboard;`)(sandbox.window, sandbox.document, undefined);
  TL._store = store;
  TL._open = true;
  const previousData = {
    event: { id: 8, name: 'Season 1', display_leaderboard: true, type: 'regular' },
    leaderboard: [{ rank: 1, display_name: 'Ada', total_points: 500 }],
  };
  TL._data = previousData;
  TL._meta = { page: 1, total_pages: 1 };
  store.state.body = TL.bodyView();
  TL.fetchJson = async () => ({ status: 500, ok: false, data: { success: false, error: 'down' } });
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, previousData, 'the rows already on screen stay');
  assert.equal(TL._error, null, 'no error banner');
  assert.equal(store.state.body.state, 'table');
});
