'use strict';
// #7803: real-time points and ranking updates on the Leaderboard screen.
//
// When the scorer rebuilds the standings, it announces `standings_update`
// over the global WebSocket channel. The open Leaderboard screen re-reads the
// pane it is showing in place (quietly), with a 20 s fallback check while the
// live socket is not connected.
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
const ws = require('../src/services/ws');
const wsBus = require('../src/services/ws-bus');
const builder = require('../src/services/topochain/snapshot-builder');

const NOW = Date.UTC(2026, 11, 17, 20, 0, 0);
const HOUR = 3600_000;
const MIN = 60_000;

function standingsPool({ at = NOW, fresh = NOW, newer = () => false, ahead = false } = {}) {
  return {
    async query(sql) {
      if (sql === scorer.LAST_AGGREGATE_SQL) {
        return { rows: at ? [{ at: new Date(at), fresh: fresh ? new Date(fresh) : null }] : [] };
      }
      if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer: newer() }] };
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

function withBuilder(fn) {
  const real = builder.buildSnapshots;
  const calls = [];
  builder.buildSnapshots = async (pool, opts = {}) => { calls.push(opts); return { events: [{}] }; };
  return fn(calls).finally(() => { builder.buildSnapshots = real; });
}

test('a standings rebuild announces once; an idle check announces nothing', () => withBuilder(async () => {
  const realPush = ws.pushStandingsUpdate;
  const pushes = [];
  ws.pushStandingsUpdate = (payload) => { pushes.push(payload); };
  try {
    const rebuilt = await scorer.maybeAggregate(
      standingsPool({ newer: () => true }), { hours: 6, now: NOW + 10 * MIN });
    assert.deepEqual(rebuilt, { events: 1, refreshed: true });
    assert.equal(pushes.length, 1, 'one message per rebuild');
    assert.equal(typeof pushes[0].at, 'string');
    assert.ok(!Number.isNaN(Date.parse(pushes[0].at)), 'the payload carries an ISO time');

    const idle = await scorer.maybeAggregate(
      standingsPool({ newer: () => false, ahead: false }), { hours: 6, now: NOW + 10 * MIN });
    assert.equal(idle, null);
    assert.equal(pushes.length, 1, 'nothing rebuilt: nothing announced');
  } finally {
    ws.pushStandingsUpdate = realPush;
  }
}));

test('a throwing standings broadcast does not fail the rebuild', () => withBuilder(async () => {
  const realPush = ws.pushStandingsUpdate;
  ws.pushStandingsUpdate = () => { throw new Error('broadcast unavailable'); };
  try {
    const result = await scorer.maybeAggregate(
      standingsPool({ newer: () => true }), { hours: 6, now: NOW + 10 * MIN });
    assert.deepEqual(result, { events: 1, refreshed: true });
  } finally {
    ws.pushStandingsUpdate = realPush;
  }
}));

test('standings_update goes out globally with only type and at', (t) => {
  const realPublish = wsBus.publish;
  const published = [];
  wsBus.publish = (...args) => published.push(args);
  t.after(() => { wsBus.publish = realPublish; });
  const at = '2026-12-17T20:00:00.000Z';
  ws.pushStandingsUpdate({ at });
  assert.equal(published.length, 1);
  assert.equal(published[0][0], 'global', 'on the global bus channel');
  assert.equal(published[0][1], null);
  assert.deepEqual(published[0][2], { type: 'standings_update', at });
  ws.broadcastGlobal({ type: 'standings_update', at, username: 'dana', rank: 3, points: 12 });
  assert.deepEqual(published[1][2], { type: 'standings_update', at },
    'extra fields never reach the wire');
});

function loadLeaderboard({ section = 'challenges', readyState = 1, visibility = 'visible' } = {}) {
  const calls = { standing: [], challenges: [], leaderboard: [] };
  const timers = [];
  const el = () => ({ classList: { toggle() {} } });
  const ctx = {
    App: { eventsWs: { readyState } },
    TopochainChallenges: {
      open() {}, close() {},
      loadChallenges: (opts) => { calls.challenges.push(opts); return Promise.resolve(); },
      _detailChallenge: null,
    },
    TopochainLeaderboard: {
      open() {}, close() {},
      loadLeaderboard: (opts) => { calls.leaderboard.push(opts); return Promise.resolve(); },
    },
    MyStanding: {
      load: (opts) => { calls.standing.push(opts); return Promise.resolve(); },
    },
    TopochainEventContext: { open() {}, close() {} },
    Kudos: {},
    document: { visibilityState: visibility, getElementById: el },
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState: (_s, _t, url) => { ctx.location.hash = url; } },
    setInterval: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    console,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  ctx.PlatformI18n = englishPlatformI18n();
  const code = read('frontend/src/features/leaderboard/leaderboard.js').replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = Leaderboard; globalThis.__recheck = STANDINGS_RECHECK_MS;`, ctx);
  const Leaderboard = ctx.__lb;
  Leaderboard.section = section;
  Leaderboard._open = true;
  return { Leaderboard, calls, timers, ctx, STANDINGS_RECHECK_MS: ctx.__recheck };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('applyStandingsUpdate re-reads the open pane in place', async () => {
  const topo = loadLeaderboard({ section: 'topochain', readyState: 1 });
  await topo.Leaderboard.applyStandingsUpdate();
  assert.equal(topo.calls.leaderboard.length, 1);
  assert.equal(topo.calls.leaderboard[0].quiet, true);
  assert.equal(topo.calls.standing.length, 0);
  assert.equal(topo.calls.challenges.length, 0);

  for (const section of ['challenges', 'challenge-history']) {
    const lb = loadLeaderboard({ section, readyState: 1 });
    await lb.Leaderboard.applyStandingsUpdate();
    assert.equal(lb.calls.standing.length, 1, `${section}: standing quiet reload`);
    assert.equal(lb.calls.standing[0].quiet, true);
    assert.equal(lb.calls.challenges.length, 1, `${section}: challenges re-read`);
    assert.equal(lb.calls.challenges[0].fresh, true);
    assert.equal(lb.calls.leaderboard.length, 0);
  }
});

test('applyStandingsUpdate ignores a closed screen and the Kudos tab', async () => {
  const closed = loadLeaderboard({ section: 'topochain' });
  closed.Leaderboard._open = false;
  await closed.Leaderboard.applyStandingsUpdate();
  assert.equal(closed.calls.leaderboard.length, 0);

  const kudos = loadLeaderboard({ section: 'kudos' });
  await kudos.Leaderboard.applyStandingsUpdate();
  assert.equal(kudos.calls.leaderboard.length, 0);
  assert.equal(kudos.calls.standing.length, 0);
  assert.equal(kudos.calls.challenges.length, 0);
});

test('the fallback tick runs every 20 s only while open, visible and disconnected', async () => {
  const lb = loadLeaderboard({ section: 'topochain', readyState: 1, visibility: 'visible' });
  await lb.Leaderboard.open();
  assert.equal(lb.STANDINGS_RECHECK_MS, 20000);
  assert.equal(lb.timers.length, 1);
  assert.equal(lb.timers[0].ms, 20000);

  // Socket is open: the tick does nothing.
  lb.timers[0].fn();
  await tick();
  assert.equal(lb.calls.leaderboard.length, 0);

  // Socket down, tab visible: one quiet reload.
  lb.ctx.App.eventsWs.readyState = 3;
  lb.timers[0].fn();
  await tick();
  assert.equal(lb.calls.leaderboard.length, 1);
  assert.equal(lb.calls.leaderboard[0].quiet, true);

  // Hidden browser tab: no check.
  lb.ctx.document.visibilityState = 'hidden';
  lb.timers[0].fn();
  await tick();
  assert.equal(lb.calls.leaderboard.length, 1);

  lb.Leaderboard.close();
  assert.equal(lb.timers[0].cleared, true, 'closing stops the fallback timer');
});

test('a failed quiet MyStanding.load keeps the standing already shown', async () => {
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const realFetch = globalThis.fetch;
  let fail = false;
  globalThis.fetch = async (url) => {
    if (fail) return { ok: false, status: 500, json: async () => ({ success: false }) };
    const data = url.includes('/me/ranking')
      ? { season_id: 4, rank: 3, total_points: 1750, total_participants: 12 }
      : [{ activities_total: 1750 }];
    return { ok: true, status: 200, json: async () => ({ success: true, data }) };
  };
  try {
    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'ready');
    fail = true;
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready');
    assert.equal(myStandingStore.get().ranking.rank, 3, 'the old numbers stay on screen');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a failed quiet standings reload keeps the rows and sets no error', async () => {
  const store = {
    state: { mounted: true, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
    get() { return store.state; },
  };
  const sandbox = { window: {}, document: { getElementById: () => null }, console };
  sandbox.window.document = sandbox.document;
  const TL = new Function('window', 'document', 'module',
    `${read('frontend/src/features/leaderboard/topochain-leaderboard.js')}\nreturn TopochainLeaderboard;`)(
    sandbox.window, sandbox.document, undefined);
  TL._store = store;
  TL._open = true;
  TL._loading = false;
  TL._error = null;
  const rows = [{ rank: 1, display_name: 'dana', row_ref: 'REF-1', total_points: 100 }];
  TL._data = { event: { id: 8, display_leaderboard: true, type: 'season' }, leaderboard: rows };
  TL._meta = { page: 1, per_page: 100, total: 1, total_pages: 1 };
  TL.fetchJson = async () => ({ status: 500, ok: false, data: { success: false, error: 'boom' } });
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data.leaderboard, rows, 'the rows already on screen stay');
  assert.equal(TL._error, null, 'no error is painted');
  assert.equal(TL._loading, false);
});

test('the live socket dispatches standings_update to the open Leaderboard screen', () => {
  const appJs = read('public/js/app.js');
  assert.match(appJs, /case 'standings_update':[\s\S]{0,200}?Leaderboard\.applyStandingsUpdate\(/);
});
