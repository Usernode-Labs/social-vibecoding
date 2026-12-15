'use strict';
// The leaderboard moves live: a standings rebuild announces itself over the
// events socket, and an open leaderboard re-reads quietly. These tests pin
// the server announcement, the scorer's call on every rebuild branch, the
// client routing and quiet re-reads, and the fallback timer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const TOPO = 'frontend/src/features/leaderboard/topochain-leaderboard.js';
const STANDING = 'frontend/src/features/leaderboard/my-standing.js';
const LB = 'frontend/src/features/leaderboard/leaderboard.js';

// ── Server: ws broadcast and the scorer's rebuild announcement ──────────

const busCalls = [];
const busPath = require.resolve('../src/services/ws-bus');
const realBus = require.cache[busPath] || (require('../src/services/ws-bus'), require.cache[busPath]);
require.cache[busPath] = {
  id: busPath, filename: busPath, loaded: true, paths: [],
  exports: {
    publish: (...args) => { busCalls.push(args); },
    publishBatched: () => {},
    start: () => {},
    stop: () => {},
  },
};
const WS_PATH = require.resolve('../src/services/ws');
const realWs = require(WS_PATH);
const builderPath = require.resolve('../src/services/topochain/snapshot-builder');
const builder = require(builderPath);
const realBuildSnapshots = builder.buildSnapshots;
const scorer = require('../src/services/topochain/challenge-scorer');

test('pushStandingsUpdate sends only the event type and its timestamp', () => {
  busCalls.length = 0;
  realWs.pushStandingsUpdate({ at: '2026-12-15T12:00:00.000Z', user: 'ana', rank: 1, points: 99 });
  assert.deepEqual(busCalls, [
    ['global', null, { type: 'standings_update', at: '2026-12-15T12:00:00.000Z' }],
  ]);
  busCalls.length = 0;
  realWs.broadcastGlobal({ type: 'standings_update', at: '2026-12-15T12:01:00.000Z', token: 'secret' });
  assert.deepEqual(busCalls, [
    ['global', null, { type: 'standings_update', at: '2026-12-15T12:01:00.000Z' }],
  ]);
});

test('deliverGlobal projects a standings update down to type and at', () => {
  const src = read('src/services/ws.js');
  const at = src.indexOf('function deliverGlobal(');
  const body = src.slice(at, src.indexOf('\nfunction broadcastGlobal(', at));
  assert.match(body, /data\?\.type === 'standings_update'\)\s*publicData\s*=\s*\{\s*type:\s*'standings_update',\s*at:\s*data\.at\s*\}/,
    'the socket frame carries the entity type and timestamp, never ranks or people');
  assert.match(src, /\['resync_hint', 'platform_version', 'standings_update'\]/,
    'broadcastGlobal lets a standings update through');
  assert.ok(realWs.pushStandingsUpdate && typeof realWs.pushStandingsUpdate === 'function');
});

function standingsPool({ at, fresh, newer = () => true, ahead = true } = {}) {
  return {
    async query(sql, params) {
      if (sql === scorer.LAST_AGGREGATE_SQL) {
        return { rows: at ? [{ at: new Date(at), fresh: fresh ? new Date(fresh) : null }] : [] };
      }
      if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer: newer(params[0]) }] };
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

async function withScorerAnnounce(fake, fn) {
  const savedCache = require.cache[WS_PATH];
  const savedBuilder = builder.buildSnapshots;
  builder.buildSnapshots = async () => ({ events: [{}] });
  require.cache[WS_PATH] = {
    id: WS_PATH, filename: WS_PATH, loaded: true, paths: [], exports: fake,
  };
  try {
    return await fn();
  } finally {
    builder.buildSnapshots = savedBuilder;
    require.cache[WS_PATH] = savedCache;
  }
}

test('every rebuild branch announces one standings update; the idle path sends nothing', () => {
  const announced = [];
  return withScorerAnnounce({
    pushStandingsUpdate: (data) => { announced.push(data); },
  }, async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  // New chart point: no snapshot yet.
  assert.deepEqual(await scorer.maybeAggregate(standingsPool({ at: null }), { hours: 6, now }), { events: 1 });
  assert.equal(announced.length, 1);
  assert.match(announced[0].at, /^\d{4}-\d{2}-\d{2}T/);

  // Fresh credit: the latest snapshot is rewritten in place.
  announced.length = 0;
  const fresh = await scorer.maybeAggregate(
    standingsPool({ at: now, fresh: now, newer: () => true }), { hours: 6, now: now + 2 * 3600e3 },
  );
  assert.equal(fresh.refreshed, true);
  assert.equal(announced.length, 1);

  // Ledger ahead: a credit older than the last snapshot write still rebuilds.
  announced.length = 0;
  const ahead = await scorer.maybeAggregate(
    standingsPool({ at: now, fresh: now + 60000, newer: () => false, ahead: true }),
    { hours: 6, now: now + 2 * 3600e3 },
  );
  assert.equal(ahead.reason, 'ledger_ahead');
  assert.equal(announced.length, 1);

  // Nothing newer and nothing ahead: maybeAggregate returns null and sends nothing.
  announced.length = 0;
  assert.equal(await scorer.maybeAggregate(
    standingsPool({ at: now, fresh: now, newer: () => false, ahead: false }),
    { hours: 6, now: now + 2 * 3600e3 },
  ), null);
  assert.equal(await scorer.maybeAggregate(standingsPool({ at: null }), { hours: 0, now }), null);
  assert.equal(announced.length, 0);
  });
});

test('a throwing pushStandingsUpdate never fails the rebuild', () => withScorerAnnounce({
  pushStandingsUpdate: () => { throw new Error('socket layer down'); },
}, async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  assert.deepEqual(await scorer.maybeAggregate(standingsPool({ at: null }), { hours: 6, now }), { events: 1 });
}));

// ── Client: leaderboard live routing and fallback timer ────────────────

function loadLeaderboard() {
  const calls = {
    standings: [], challenges: [], standing: [], intervals: [],
  };
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        classList: {
          toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
        style: {},
      });
    }
    return elements.get(id);
  };
  let nextInterval = 1;
  const ctx = {
    console,
    PlatformI18n: englishPlatformI18n(),
    location: { hash: '#leaderboard/challenges' },
    history: { replaceState: () => {}, pushState: () => {} },
    document: { visibilityState: 'visible', getElementById: el },
    App: { eventsWs: { readyState: 1 }, user: null },
    TopochainLeaderboard: {
      open() {}, close() {}, _open: false,
      loadLeaderboard: async (opts) => { calls.standings.push(opts); },
    },
    TopochainChallenges: {
      open() {}, close() {},
      loadChallenges: async (opts) => { calls.challenges.push(opts); },
    },
    MyStanding: { load: async (opts) => { calls.standing.push(opts); } },
    TopochainEventContext: { open() {}, close() {}, eventId: null },
    setInterval: (fn, ms) => {
      const id = nextInterval++;
      calls.intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const timer = calls.intervals.find((t) => t.id === id);
      if (timer) timer.cleared = true;
    },
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${read(LB).replace(/^export .*$/gm, '')}\n;globalThis.__lb = Leaderboard;`, ctx);
  return { L: ctx.__lb, ctx, calls };
}

test('applyStandingsUpdate quietly re-reads the board the viewer is looking at', async () => {
  const { L, calls } = loadLeaderboard();
  await L.applyStandingsUpdate();
  assert.equal(calls.standings.length + calls.challenges.length + calls.standing.length, 0,
    'closed screen: nothing re-read');

  L._open = true;
  L.section = 'topochain';
  await L.applyStandingsUpdate();
  assert.equal(calls.standings.length, 1);
  assert.equal(calls.standings[0].quiet, true);
  assert.equal(calls.challenges.length, 0);
  assert.equal(calls.standing.length, 0);

  for (const section of ['challenges', 'challenge-history']) {
    calls.standing.length = 0;
    calls.challenges.length = 0;
    L.section = section;
    await L.applyStandingsUpdate();
    assert.equal(calls.standing.length, 1, `${section}: your standing updates`);
    assert.equal(calls.standing[0].quiet, true, `${section}: quietly`);
    assert.equal(calls.challenges.length, 1, `${section}: the challenges grid updates`);
    assert.equal(calls.challenges[0].fresh, true, `${section}: fresh`);
  }

  calls.standing.length = 0;
  calls.challenges.length = 0;
  L.section = 'kudos';
  await L.applyStandingsUpdate();
  assert.equal(calls.standing.length + calls.challenges.length, 0, 'kudos is not a standings surface');
});

test('applyStandingsUpdate ignores a second call while the first is still running', async () => {
  const { L, ctx, calls } = loadLeaderboard();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  ctx.TopochainLeaderboard = {
    loadLeaderboard: (opts) => { calls.standings.push(opts); return gate; },
  };
  L._open = true;
  L.section = 'topochain';
  const first = L.applyStandingsUpdate();
  const second = L.applyStandingsUpdate();
  assert.equal(calls.standings.length, 1, 'one re-read at a time');
  release();
  await Promise.all([first, second]);
  await L.applyStandingsUpdate();
  assert.equal(calls.standings.length, 2, 'the guard clears when the read finishes');
});

test('open starts the 20 s fallback timer; close clears it', async () => {
  const { L, ctx, calls } = loadLeaderboard();
  assert.equal(L.STANDINGS_RECHECK_MS, 20000);
  await L.open();
  assert.equal(calls.intervals.length, 1, 'open starts one timer');
  const timer = calls.intervals[0];
  assert.equal(timer.ms, 20000);

  L.section = 'topochain';
  ctx.TopochainLeaderboard.loadLeaderboard = async (opts) => { calls.standings.push(opts); };
  ctx.App.eventsWs.readyState = 1;
  timer.fn();
  await Promise.resolve();
  assert.equal(calls.standings.length, 0, 'socket open: the live event drives the refresh, not the timer');

  ctx.App.eventsWs.readyState = 3;
  ctx.document.visibilityState = 'hidden';
  timer.fn();
  await Promise.resolve();
  assert.equal(calls.standings.length, 0, 'hidden tab: no re-read');

  ctx.document.visibilityState = 'visible';
  timer.fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.standings.length, 1, 'socket down and visible: re-read');
  assert.equal(calls.standings[0].quiet, true, 'quietly');

  L.close();
  assert.equal(timer.cleared, true, 'closing the screen clears the timer');
});

test('the events socket routes standings_update to the leaderboard', () => {
  const app = read('public/js/app.js');
  assert.match(app, /case 'standings_update':\s*\n\s*if \(window\.Leaderboard\?\.applyStandingsUpdate\) Leaderboard\.applyStandingsUpdate\(data\);\s*\n\s*break;/);
});

// ── Client: quiet stores keep what is already on screen ────────────────

test('a quiet MyStanding.load failure leaves the drawn standing ready', async () => {
  const mod = loadTsx(STANDING, { cache: false });
  const ranking = {
    scope: 'season', season_name: 'Season 3', rank: 3, total_points: 1750,
    total_participants: 12, terms_accepted: true, total_tokens: 0,
  };
  mod.myStandingStore.set({ status: 'ready', ranking, pending: 0, revealed: false });
  const previousFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  try {
    await mod.MyStanding.load({ quiet: true });
    const after = mod.myStandingStore.get();
    assert.equal(after.status, 'ready', 'one failed quiet poll does not blank the card');
    assert.deepEqual(after.ranking, ranking);

    await mod.MyStanding.load();
    assert.equal(mod.myStandingStore.get().status, 'none', 'without quiet, a failure still means no card');
  } finally {
    global.fetch = previousFetch;
  }
});

function loadStandings() {
  const state = { mounted: false, body: null, drill: null };
  const store = {
    state,
    set(patch) { state.body = patch.body ?? state.body; state.drill = patch.drill ?? state.drill; store.sets.push(patch); },
    get: () => state,
    subscribe: () => () => {},
    setFlush: () => {},
    sets: [],
  };
  const sandbox = { window: {}, document: { getElementById: () => null }, console };
  sandbox.window.document = sandbox.document;
  sandbox.window.TopochainEventContext = globalThis.TopochainEventContext || { eventId: null };
  const TL = new Function('window', 'document', 'module',
    `${read(TOPO)}\nreturn TopochainLeaderboard;`)(sandbox.window, sandbox.document, undefined);
  TL._store = store;
  TL._loadChallengeCounts = () => {};
  return { TL, store };
}

function boardPage(rows, page, totalPages) {
  return {
    status: 200,
    ok: true,
    data: {
      success: true,
      data: {
        event: { id: 7, name: 'Season 1', display_leaderboard: true, type: 'season' },
        leaderboard: rows,
        non_podium_count: 0,
        viewer_row: null,
      },
      meta: { page, per_page: 100, total: rows.length, total_pages: totalPages },
    },
  };
}

async function withEnglish(fn) {
  const previous = globalThis.PlatformI18n;
  const previousContext = globalThis.TopochainEventContext;
  globalThis.PlatformI18n = englishPlatformI18n();
  globalThis.TopochainEventContext = { eventId: 7 };
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
    if (previousContext === undefined) delete globalThis.TopochainEventContext;
    else globalThis.TopochainEventContext = previousContext;
  }
}

const row = (rank, name, points, extra = {}) => ({
  rank, is_non_podium: false, display_name: name, identifier: `${name}***`,
  total_points: points, discord: name, row_ref: `REF-${name}`, ...extra,
});

test('a quiet standings reload replaces every page at once and moves the open drill row', () => withEnglish(async () => {
  const { TL, store } = loadStandings();
  TL._open = true;
  const oldA = row(2, 'ana', 100);
  const oldB = row(1, 'bo', 200);
  let urls = [];
  TL.fetchJson = (url) => {
    urls.push(url);
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    return Promise.resolve(page === 1 ? boardPage([oldA], 1, 2) : boardPage([oldB], 2, 2));
  };
  await TL.loadLeaderboard();
  assert.deepEqual(urls.map((u) => new URL(u, 'http://x').searchParams.get('page')), ['1', '2']);

  TL._drillRow = oldA;
  let drillRenders = 0;
  TL._renderDrill = () => { drillRenders += 1; };
  const freshA = row(1, 'ana', 150);
  const freshB = row(2, 'bo', 200);
  urls = [];
  TL.fetchJson = (url) => {
    urls.push(url);
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    return Promise.resolve(page === 1 ? boardPage([freshA], 1, 2) : boardPage([freshB], 2, 2));
  };
  const setsBefore = store.sets.length;
  await TL.loadLeaderboard({ quiet: true });

  assert.deepEqual(urls.map((u) => new URL(u, 'http://x').searchParams.get('page')), ['1', '2'],
    'quiet mode walks the same pages');
  for (const url of urls) {
    const q = new URL(url, 'http://x').searchParams;
    assert.equal(q.get('per_page'), '100');
    assert.equal(q.get('season_event_id'), '7');
  }
  assert.equal(TL._data.leaderboard.length, 2, 'page two was appended before the swap');
  assert.deepEqual(TL._data.leaderboard.map((r) => r.total_points), [150, 200]);
  assert.equal(store.state.body.rows[0].user, 'ana');
  assert.equal(store.state.body.rows[0].points, '150');
  assert.equal(store.sets.length - setsBefore, 1, 'one body replacement, never a page-by-page repaint');
  assert.equal(TL._drillRow, freshA, 'the open drill row is the fresh object');
  assert.equal(TL._drillRow.total_points, 150, 'so the drill moves with the board');
  assert.equal(drillRenders, 1, 'and the drill is repainted');
}));

test('a quiet standings reload failure keeps the rows and paints no error', () => withEnglish(async () => {
  const { TL, store } = loadStandings();
  TL._open = true;
  const oldA = row(1, 'ana', 100);
  const oldB = row(2, 'bo', 200);
  TL.fetchJson = (url) => {
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    return Promise.resolve(page === 1 ? boardPage([oldA], 1, 2) : boardPage([oldB], 2, 2));
  };
  await TL.loadLeaderboard();
  const dataBefore = TL._data;
  const metaBefore = TL._meta;
  const setsBefore = store.sets.length;
  TL._drillRow = oldA;
  let drillRenders = 0;
  TL._renderDrill = () => { drillRenders += 1; };

  TL.fetchJson = (url) => {
    const page = Number(new URL(url, 'http://x').searchParams.get('page'));
    return Promise.resolve(page === 1
      ? boardPage([row(1, 'ana', 999)], 1, 2)
      : { status: 500, ok: false, data: { success: false, error: 'boom' } });
  };
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, dataBefore, 'the rows on screen are untouched');
  assert.equal(TL._meta, metaBefore);
  assert.equal(TL._error, null, 'no error banner');
  assert.equal(TL._drillRow, oldA);
  assert.equal(drillRenders, 0);
  assert.equal(store.sets.length, setsBefore, 'no repaint');

  TL.fetchJson = () => { throw new Error('network down'); };
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data, dataBefore, 'a thrown read also keeps the rows');
  assert.equal(TL._error, null);
}));

test('quiet with no rows loaded falls back to a normal load; a running load is left alone', () => withEnglish(async () => {
  const { TL } = loadStandings();
  TL._open = true;
  let calls = 0;
  TL.fetchJson = (url) => {
    calls += 1;
    return Promise.resolve(boardPage([row(1, 'ana', 100)], 1, 1));
  };
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(calls, 1, 'first quiet call without rows walks the board normally');
  assert.equal(TL._data.leaderboard.length, 1);
  assert.equal(TL._error, null);

  TL._loading = true;
  calls = 0;
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(calls, 0, 'a load already running is not duplicated');
}));

test('the new copy says updates are live', () => {
  assert.equal(message('leaderboard:standing.updateNote'),
    'Your place updates live as new points are counted, so it can move even when you did nothing.');
  assert.equal(message('leaderboard:history.how.standings'),
    'Standings update live as new points are counted. Until then your new points show as pending.');
});
