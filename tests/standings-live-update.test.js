'use strict';
// Real-time Leaderboard updates: after challenge-scorer rebuilds the standings
// it announces `standings_update` over the platform-wide events stream, and
// the open Leaderboard screen re-reads whichever pane's numbers it shows. A
// 20-second fallback re-check covers the screen while the event socket is
// down.
//
// Run with: node --test tests/standings-live-update.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { englishPlatformI18n, message } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const ws = require('../src/services/ws');
const wsBus = require('../src/services/ws-bus');
const scorer = require('../src/services/topochain/challenge-scorer');

// ── Server: maybeAggregate announces a rebuild ─────────────────────────────

function standingsPool({ newer = true, old = false } = {}) {
  const pool = { seen: [] };
  pool.query = async (sql) => {
    pool.seen.push(sql);
    if (sql === scorer.LAST_AGGREGATE_SQL) {
      const at = new Date(Date.now() - (old ? 7 * 3600_000 : 10 * 60_000));
      return { rows: [{ at, fresh: at }] };
    }
    if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
    if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead: false }] };
    return { rows: [] };
  };
  return pool;
}

test('maybeAggregate announces once after a rebuild, and not when nothing changed', async (t) => {
  const calls = [];
  const realPush = ws.pushStandingsUpdate;
  ws.pushStandingsUpdate = (data) => { calls.push(data); };
  t.after(() => { ws.pushStandingsUpdate = realPush; });

  const rebuilt = await scorer.maybeAggregate(standingsPool(), { hours: 6 });
  assert.deepEqual(rebuilt, { events: 0, refreshed: true });
  assert.equal(calls.length, 1, 'one announcement for one rebuild');
  assert.equal(typeof calls[0].at, 'string');
  assert.ok(Number.isFinite(Date.parse(calls[0].at)), 'an ISO time');

  calls.length = 0;
  const untouched = await scorer.maybeAggregate(standingsPool({ newer: false }), { hours: 6 });
  assert.equal(untouched, null);
  assert.equal(calls.length, 0, 'the null path sends nothing');

  calls.length = 0;
  await scorer.maybeAggregate(standingsPool({ old: true }), { hours: 6 });
  assert.equal(calls.length, 1, 'the periodic snapshot branch announces too');
});

test('a throwing announcement does not fail a rebuild that already happened', async (t) => {
  const realPush = ws.pushStandingsUpdate;
  ws.pushStandingsUpdate = () => { throw new Error('bus is down'); };
  t.after(() => { ws.pushStandingsUpdate = realPush; });
  const out = await scorer.maybeAggregate(standingsPool(), { hours: 6 });
  assert.deepEqual(out, { events: 0, refreshed: true });
});

test('broadcastGlobal lets standings_update through to the bus with only type and at', (t) => {
  const published = [];
  const realPublish = wsBus.publish;
  wsBus.publish = (...args) => { published.push(args); };
  t.after(() => { wsBus.publish = realPublish; });

  const at = '2026-12-15T22:00:00.000Z';
  ws.pushStandingsUpdate({ at });
  assert.deepEqual(published, [['global', null, { type: 'standings_update', at }]]);

  published.length = 0;
  ws.broadcastGlobal({ type: 'standings_update', at, userId: 7, points: 99 });
  assert.deepEqual(published, [['global', null, { type: 'standings_update', at }]],
    'no names, ranks or scores travel over the bus');

  published.length = 0;
  ws.broadcastGlobal({ type: 'not_a_public_event', at });
  assert.equal(published.length, 0, 'other global types are still refused');
});

// ── Client: Leaderboard re-reads the open pane ─────────────────────────────

const lbSrc = read('frontend/src/features/leaderboard/leaderboard.js');

function loadLeaderboard({ section = 'challenges', open = true } = {}) {
  const calls = { topochain: [], myStanding: [], challenges: [] };
  const timers = { intervals: [], cleared: [] };
  const sandbox = {
    document: { getElementById: () => null, visibilityState: 'visible' },
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState() {}, pushState() {} },
    App: { eventsWs: { readyState: 3 } },
    TopochainLeaderboard: {
      open() {}, close() {},
      loadLeaderboard(opts) { calls.topochain.push(opts); return Promise.resolve(); },
    },
    TopochainChallenges: {
      open() {}, close() {},
      loadChallenges(opts) { calls.challenges.push(opts); return Promise.resolve(); },
    },
    TopochainEventContext: { open() {}, close() {} },
    MyStanding: {
      load(opts) { calls.myStanding.push(opts); return Promise.resolve(); },
    },
    setInterval(fn, ms) {
      const id = timers.intervals.length + 1;
      timers.intervals.push({ id, fn, ms });
      return id;
    },
    clearInterval(id) { timers.cleared.push(id); },
    console,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  sandbox.PlatformI18n = englishPlatformI18n();
  const code = lbSrc.replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = Leaderboard;`, sandbox);
  const Leaderboard = sandbox.__lb;
  Leaderboard._open = open;
  Leaderboard.section = section;
  return { Leaderboard, calls, timers, sandbox };
}

test('applyStandingsUpdate re-reads the open tab in place, and ignores the rest', async () => {
  const topochain = loadLeaderboard({ section: 'topochain' });
  await topochain.Leaderboard.applyStandingsUpdate();
  assert.equal(topochain.calls.topochain.length, 1, 'standings rows reload once');
  assert.equal(topochain.calls.topochain[0].quiet, true, 'quietly');
  assert.equal(topochain.calls.myStanding.length + topochain.calls.challenges.length, 0);

  for (const section of ['challenges', 'challenge-history']) {
    const pane = loadLeaderboard({ section });
    await pane.Leaderboard.applyStandingsUpdate();
    assert.equal(pane.calls.myStanding.length, 1, `${section}: standing card reloads`);
    assert.equal(pane.calls.myStanding[0].quiet, true, `${section}: quietly`);
    assert.equal(pane.calls.challenges.length, 1, `${section}: challenge cards reload`);
    assert.equal(pane.calls.challenges[0].fresh, true, `${section}: fresh`);
    assert.equal(pane.calls.topochain.length, 0);
  }

  const closed = loadLeaderboard({ section: 'challenges', open: false });
  await closed.Leaderboard.applyStandingsUpdate();
  deepEqualEmpty(closed.calls);

  const kudos = loadLeaderboard({ section: 'kudos' });
  await kudos.Leaderboard.applyStandingsUpdate();
  deepEqualEmpty(kudos.calls);
});

function deepEqualEmpty(calls) {
  assert.equal(calls.topochain.length, 0);
  assert.equal(calls.myStanding.length, 0);
  assert.equal(calls.challenges.length, 0);
}

test('one refresh at a time: a second message while a reload is running is ignored', async () => {
  const { Leaderboard, calls, sandbox } = loadLeaderboard({ section: 'challenges' });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  sandbox.TopochainChallenges.loadChallenges = (opts) => {
    calls.challenges.push(opts);
    return gate;
  };
  const first = Leaderboard.applyStandingsUpdate();
  await Leaderboard.applyStandingsUpdate();
  assert.equal(calls.challenges.length, 1, 'the second call did nothing');
  assert.equal(calls.myStanding.length, 1);
  release();
  await first;
  await Leaderboard.applyStandingsUpdate();
  assert.equal(calls.challenges.length, 2, 'once the first finished the next one runs');
});

test('the fallback interval runs only while visible and the live socket is down', async () => {
  const { Leaderboard, calls, timers, sandbox } = loadLeaderboard({ section: 'challenges' });
  Leaderboard._open = false;
  Leaderboard.open();
  assert.equal(timers.intervals.length, 1);
  assert.equal(timers.intervals[0].ms, 20000);
  const tick = timers.intervals[0].fn;

  sandbox.document.visibilityState = 'hidden';
  tick();
  await Promise.resolve();
  assert.equal(calls.myStanding.length, 0, 'hidden tab: no check');

  sandbox.document.visibilityState = 'visible';
  sandbox.App.eventsWs.readyState = 1;
  tick();
  await Promise.resolve();
  assert.equal(calls.myStanding.length, 0, 'live socket open: no fallback check');

  sandbox.App.eventsWs.readyState = 3;
  tick();
  await Promise.resolve();
  assert.equal(calls.myStanding.length, 1, 'socket down: the screen checks again');
  assert.equal(calls.myStanding[0].quiet, true);
  assert.equal(calls.challenges[0].fresh, true);

  Leaderboard.close();
  assert.deepEqual(timers.cleared, [timers.intervals[0].id], 'close clears the interval');
});

test('the app socket dispatches standings_update to the Leaderboard', () => {
  const src = read('public/js/app.js');
  assert.match(src, /case 'standings_update':\s*if \(window\.Leaderboard\?\.applyStandingsUpdate\) Leaderboard\.applyStandingsUpdate\(data\);\s*break;/);
});

// ── Client: quiet reads keep what is on screen on a failure ────────────────

test('a quiet MyStanding read that fails keeps the card as it was', async () => {
  const { MyStanding, myStandingStore } = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  const ranking = { rank: 4, total_points: 500, total_participants: 10, terms_accepted: true, total_tokens: 0 };
  myStandingStore.set({ status: 'ready', ranking, pending: 40, revealed: false });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  try {
    await MyStanding.load({ quiet: true });
    assert.equal(myStandingStore.get().status, 'ready');
    assert.equal(myStandingStore.get().ranking, ranking);
    assert.equal(myStandingStore.get().pending, 40);

    await MyStanding.load();
    assert.equal(myStandingStore.get().status, 'none', 'a normal load keeps its old behaviour');
  } finally {
    globalThis.fetch = realFetch;
  }
});

const topoJs = read('frontend/src/features/leaderboard/topochain-leaderboard.js');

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
    `${topoJs}\nreturn TopochainLeaderboard;`)(sandbox.window, sandbox.document, undefined);
  TL._store = store;
  return { TL, store };
}

const boardPage = (rows, page, pages) => ({
  status: 200,
  ok: true,
  data: {
    success: true,
    data: {
      event: { id: 8, display_leaderboard: true, type: 'regular' },
      leaderboard: rows,
      non_podium_count: 0,
      viewer_row: null,
    },
    meta: { page, per_page: 100, total: rows.length, total_pages: pages },
  },
});

async function withEnglish(fn) {
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  try { return await fn(); } finally {
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
}

test('a quiet loadLeaderboard that fails keeps the rows and sets no error', () => withEnglish(async () => {
  const { TL, store } = loadStandings();
  const row = { rank: 1, row_ref: 'ref-ada', display_name: 'Ada', discord: 'ada', total_points: 100 };
  const oldData = {
    event: { id: 8, display_leaderboard: true, type: 'regular' },
    leaderboard: [row],
  };
  TL._open = true;
  TL._loading = false;
  TL._data = oldData;
  TL._meta = { page: 1, per_page: 100, total: 1, total_pages: 1 };
  TL._renderBody();
  TL.fetchJson = async () => ({ status: 500, ok: false, data: { success: false, error: 'down' } });

  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, oldData, 'the same rows stay on screen');
  assert.equal(TL._error, null, 'no error state');
  assert.equal(TL._loading, false);
  assert.equal(store.state.body.state, 'table');
  assert.equal(store.state.body.rows[0].points, '100');
}));

test('a quiet loadLeaderboard swaps the whole board at once and moves the open drill row', () => withEnglish(async () => {
  const { TL } = loadStandings();
  const oldRow = { rank: 1, row_ref: 'ref-ada', display_name: 'Ada', discord: 'ada', total_points: 100 };
  const other = { rank: 2, row_ref: 'ref-bo', display_name: 'Bo', discord: 'bo', total_points: 80 };
  TL._open = true;
  TL._loading = false;
  TL._data = {
    event: { id: 8, display_leaderboard: true, type: 'regular' },
    leaderboard: [oldRow, other],
  };
  TL._meta = { page: 1, per_page: 100, total: 2, total_pages: 2 };
  TL._drillRow = oldRow;
  TL._drillActivities = { loading: false, error: null, data: null };
  TL._drillEpoch = { loading: false, error: null, data: null };
  TL._drillProfile = { loading: false, error: null, data: null };
  TL._renderBody();

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  TL.fetchJson = async (url) => {
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    if (page === 1) return boardPage([{ ...oldRow, total_points: 150 }], 1, 2);
    await gate;
    return boardPage([{ ...other, total_points: 90 }], 2, 2);
  };

  const pending = TL.loadLeaderboard({ quiet: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(TL._data.leaderboard[0].total_points, 100, 'old rows stay until every page is in');

  release();
  await pending;
  assert.deepEqual(TL._data.leaderboard.map((r) => [r.row_ref, r.total_points]),
    [['ref-ada', 150], ['ref-bo', 90]]);
  assert.equal(TL._drillRow.row_ref, 'ref-ada', 'the drill row stays open');
  assert.notEqual(TL._drillRow, oldRow, 'and points at the fresh row object');
  assert.equal(TL._drillRow.total_points, 150, 'so its numbers move');
}));

test('both timing notes now say updates are live', () => {
  assert.equal(message('leaderboard:standing.updateNote'),
    'Your place updates live as new points are counted, so it can move even when you did nothing.');
  assert.equal(message('leaderboard:history.how.standings'),
    'Standings update live as new points are counted. Until then your new points show as pending.');
});
