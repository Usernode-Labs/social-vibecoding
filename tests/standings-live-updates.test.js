'use strict';
// #7803: leaderboard standings update live as points are counted.
//
// When the scorer rebuilds standings it broadcasts a content-free
// `standings_update`; the open Leaderboard re-reads its own figures in place,
// and a quiet 20-second fallback covers a dead events socket. These tests pin
// the server notification, the client handler, the coalescing refresh, the
// fallback's guards and the quiet reads that keep current figures on failure.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const scorer = require('../src/services/topochain/challenge-scorer');
const ws = require('../src/services/ws');
const builder = require('../src/services/topochain/snapshot-builder');

function withBuilder(fn) {
  const real = builder.buildSnapshots;
  builder.buildSnapshots = async () => ({ events: [{}] });
  return fn().finally(() => { builder.buildSnapshots = real; });
}

function withNotify(fn, impl) {
  const real = ws.pushStandingsUpdate;
  ws.pushStandingsUpdate = impl;
  return fn().finally(() => { ws.pushStandingsUpdate = real; });
}

function standingsPool({ at = null, fresh = null, newer = true, ahead = false } = {}) {
  return {
    async query(sql) {
      if (sql === scorer.LAST_AGGREGATE_SQL) {
        return { rows: at ? [{ at: new Date(at), fresh: new Date(fresh || at) }] : [] };
      }
      if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      return { rows: [] };
    },
  };
}

test('maybeAggregate broadcasts once after each rebuild and never when nothing rebuilt', async () => {
  await withBuilder(async () => {
    let calls = 0;
    await withNotify(async () => {
      await scorer.maybeAggregate(standingsPool(), { hours: 6, now: Date.now() });
      assert.equal(calls, 1, 'scheduled rebuild notifies once');
    }, () => { calls += 1; });
    assert.equal(calls, 1);

    calls = 0;
    await withNotify(async () => {
      await scorer.maybeAggregate(standingsPool({ at: Date.now() - 60_000, newer: true }), { hours: 6, now: Date.now() });
      assert.equal(calls, 1, 'ledger-newer rebuild notifies once');
    }, () => { calls += 1; });

    calls = 0;
    await withNotify(async () => {
      await scorer.maybeAggregate(
        standingsPool({ at: Date.now() - 60_000, newer: false, ahead: true }),
        { hours: 6, now: Date.now() }
      );
      assert.equal(calls, 1, 'ledger-ahead rebuild notifies once');
    }, () => { calls += 1; });

    calls = 0;
    const nullResult = await withNotify(async () => scorer.maybeAggregate(
      standingsPool({ at: Date.now() - 60_000, newer: false, ahead: false }),
      { hours: 6, now: Date.now() }
    ), () => { calls += 1; });
    assert.equal(nullResult, null);
    assert.equal(calls, 0, 'no rebuild, no broadcast');
  });
});

test('a failed standings broadcast does not fail the rebuild', async () => {
  await withBuilder(async () => {
    const result = await withNotify(
      () => scorer.maybeAggregate(standingsPool(), { hours: 6, now: Date.now() }),
      () => { throw new Error('socket fan-out failed'); }
    );
    assert.deepEqual(result, { events: 1 }, 'the rebuild result still comes back');
  });
});

test('the server allows standings_update platform-wide and projects only its type', () => {
  const src = read('src/services/ws.js');
  assert.match(src, /function pushStandingsUpdate\(\) \{\s*broadcastGlobal\(\{ type: 'standings_update' \}\);/,
    'pushStandingsUpdate broadcasts the content-free event');
  const deliver = src.slice(src.indexOf('function deliverGlobal(data) {'), src.indexOf('function broadcastGlobal(data) {'));
  assert.match(deliver, /data\?\.type === 'standings_update'\) publicData = \{ type: 'standings_update' \}/,
    'deliverGlobal projects only the type, carrying no app scope or personal fields');
  const broadcast = src.slice(src.indexOf('function broadcastGlobal(data) {'), src.indexOf('function broadcastGlobal(data) {') + 900);
  assert.match(broadcast, /\['resync_hint', 'platform_version', 'standings_update'\]/,
    'broadcastGlobal accepts the global type');
  assert.match(src, /pushStandingsUpdate,/);
});

test('the events socket handles standings_update only on the visible Leaderboard screen', () => {
  const appJs = read('public/js/app.js');
  const at = appJs.indexOf("case 'standings_update':");
  assert.ok(at > 0);
  const body = appJs.slice(at, appJs.indexOf('break;', at));
  assert.match(body, /if \(App\.visible\('leaderboard-screen'\)\)/);
  assert.match(body, /window\.Leaderboard\?\.refreshStandings\?\.\(\)/);
});

test('App.visible and App.eventsLive describe the screen and socket health', () => {
  const appJs = read('public/js/app.js');
  const slice = (sig) => {
    const start = appJs.indexOf(`\n  ${sig}`);
    assert.ok(start >= 0, `${sig} exists`);
    const end = appJs.indexOf('\n  },', start);
    return appJs.slice(start + 1, end + 4).replace(/,$/, '');
  };
  const sandbox = { document: { getElementById: () => null }, window: {} };
  vm.createContext(sandbox);
  vm.runInContext(`var App = {\n${slice('visible(id) {')},\n${slice('eventsLive() {')}\n};\nglobalThis.__App = App;`, sandbox);
  const App = sandbox.__App;
  const el = { classList: { contains: (c) => c === 'hidden' } };
  sandbox.document.getElementById = (id) => (id === 'leaderboard-screen' ? el : null);
  assert.equal(App.visible('leaderboard-screen'), false, 'hidden');
  el.classList.contains = () => false;
  assert.equal(App.visible('leaderboard-screen'), true, 'shown');
  assert.equal(App.visible('missing'), false, 'absent');

  App.eventsWs = null;
  assert.equal(App.eventsLive(), false, 'no socket');
  App.eventsWs = { readyState: 0 };
  assert.equal(App.eventsLive(), false, 'connecting');
  App.eventsWs = { readyState: 1 };
  App._eventsAwaiting = false;
  assert.equal(App.eventsLive(), true, 'open and not awaiting a pong');
  App._eventsAwaiting = true;
  assert.equal(App.eventsLive(), false, 'awaiting a pong');
});

function loadLeaderboard() {
  const lbJs = read('frontend/src/features/leaderboard/leaderboard.js');
  const intervals = [];
  const win = { TopochainEventContext: {}, App: { eventsLive: () => false } };
  const doc = { getElementById: () => null, visibilityState: 'visible' };
  const sandbox = {
    window: win,
    document: doc,
    console,
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false }; intervals.push(t); return t; },
    clearInterval: (t) => { if (t) t.cleared = true; },
    QRCode: () => {},
  };
  const LB = new Function('window', 'document', 'setInterval', 'clearInterval', 'console', 'QRCode',
    `${lbJs}\nreturn Leaderboard;`)(win, doc, sandbox.setInterval, sandbox.clearInterval, console, sandbox.QRCode);
  return { LB, win, doc, intervals };
}

test('refreshStandings reloads MyStanding and only the active Topochain pane, skipping Kudos and History', async () => {
  const { LB, win } = loadLeaderboard();
  const calls = [];
  win.LeaderboardStanding = { load: (opts) => { calls.push(['standing', opts]); return Promise.resolve(); } };
  win.TopochainLeaderboard = { loadLeaderboard: (opts) => { calls.push(['standings', opts]); return Promise.resolve(); } };
  win.TopochainChallenges = { loadChallenges: (opts) => { calls.push(['challenges', opts]); return Promise.resolve(); } };
  LB._open = true;

  LB.section = 'kudos';
  await LB.refreshStandings();
  LB.section = 'challenge-history';
  await LB.refreshStandings();
  assert.deepEqual(calls, [], 'Kudos and History are untouched');
  LB.section = 'topochain';
  await LB.refreshStandings({ quiet: true });
  assert.deepEqual(calls.map((c) => c[0]), ['standing', 'standings']);
  assert.deepEqual(calls[0][1], { quiet: true });
  assert.deepEqual(calls[1][1], { quiet: true });
  calls.length = 0;
  LB.section = 'challenges';
  await LB.refreshStandings({ quiet: true });
  assert.deepEqual(calls.map((c) => c[0]), ['standing', 'challenges']);
  LB._open = false;
  calls.length = 0;
  await LB.refreshStandings();
  assert.deepEqual(calls, [], 'closed screen does nothing');
});

test('refreshStandings coalesces triggers during a read into one trailing re-read', async () => {
  const { LB, win } = loadLeaderboard();
  let release;
  let paneCalls = 0;
  win.LeaderboardStanding = { load: () => Promise.resolve() };
  win.TopochainChallenges = {
    loadChallenges: () => {
      paneCalls += 1;
      if (paneCalls === 1) return new Promise((resolve) => { release = resolve; });
      return Promise.resolve();
    },
  };
  LB._open = true;
  LB.section = 'challenges';
  const first = LB.refreshStandings();
  await new Promise((r) => setImmediate(r));
  LB.refreshStandings();
  LB.refreshStandings();
  LB.refreshStandings();
  release();
  await first;
  assert.equal(paneCalls, 2, 'a burst during a read costs one trailing refresh');
});

test('the fallback interval runs only while open, visible and the socket is not live, and close clears it', () => {
  const { LB, win, doc, intervals } = loadLeaderboard();
  const calls = [];
  win.LeaderboardStanding = { load: (opts) => { calls.push(opts); return Promise.resolve(); } };
  win.TopochainChallenges = { loadChallenges: (opts) => { calls.push(opts); return Promise.resolve(); } };
  win.TopochainLeaderboard = { loadLeaderboard: () => Promise.resolve() };
  LB._open = true;
  LB.section = 'challenges';
  LB._startStandingsFallback();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 20000, 'every 20 seconds');
  const tick = intervals[0].fn;

  doc.visibilityState = 'hidden';
  tick();
  assert.deepEqual(calls, [], 'does not fetch while the tab is hidden');
  doc.visibilityState = 'visible';
  win.App.eventsLive = () => true;
  tick();
  assert.deepEqual(calls, [], 'does not fetch while the live socket is healthy');
  win.App.eventsLive = () => false;
  tick();
  assert.deepEqual(calls, [{ quiet: true }, { quiet: true }],
    'fetches standing and challenges quietly when the socket is down');

  LB._open = false;
  LB.close();
  assert.equal(intervals[0].cleared, true, 'close clears the interval');
  assert.equal(LB._standingsTimer, null);
});

test('a quiet standings read keeps the rows and You line on screen when the fetch fails', async () => {
  globalThis.PlatformI18n = englishPlatformI18n();
  const topoJs = read('frontend/src/features/leaderboard/topochain-leaderboard.js');
  const store = {
    state: { mounted: true, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
  };
  const sandbox = { window: {}, document: { getElementById: () => null }, console };
  sandbox.window.document = sandbox.document;
  const TL = new Function('window', 'document', 'module',
    `${topoJs}\nreturn TopochainLeaderboard;`)(sandbox.window, sandbox.document, undefined);
  TL._store = store;
  TL._open = true;
  TL._loading = false;
  TL._data = {
    event: { id: 7, name: 'Season 1', display_leaderboard: true, type: 'season' },
    leaderboard: [{ rank: 1, is_non_podium: false, display_name: 'Dana', total_points: 10760 }],
    viewer_row: { rank: 22, display_name: 'You', total_points: 10748 },
  };
  TL._meta = { page: 1, per_page: 100, total: 1, total_pages: 1 };
  TL._renderBody();
  const beforeData = TL._data;
  const beforeBody = store.state.body;
  TL.fetchJson = async () => ({ status: 500, ok: false, data: null });
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, beforeData, 'rows and You line are unchanged');
  assert.equal(store.state.body, beforeBody, 'no skeleton or error replaced the table');
  assert.equal(TL._error, null);
  assert.equal(TL._loading, false);
  delete globalThis.PlatformI18n;
});
