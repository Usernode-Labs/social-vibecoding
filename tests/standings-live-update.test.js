// #7803: live points and ranks on the Leaderboard screen.
//
// A standings rebuild that credited points broadcasts `standings_update`
// over the events socket; the classic app switch hands it to
// Leaderboard.refreshStandings(), which quietly re-reads the open pane
// (Standings table, Challenges/History standing and points). A 20-second
// fallback tick covers a tab whose live socket is down.
//
// Run with: node --test tests/standings-live-update.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const cookieParser = require('cookie-parser');
const { WebSocket } = require('ws');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TOPO_SRC = read('frontend/src/features/leaderboard/topochain-leaderboard.js');
const LB_SRC = read('frontend/src/features/leaderboard/leaderboard.js');

// ── WebSocket + wsBus stub ─────────────────────────────────────────────
const VALID_SESSION = 'valid-session-token';
const USER = { user_id: 1, username: 'evan', is_admin: true };

const fakePool = {
  async query(sql, params = []) {
    if (/FROM jsonb_to_recordset/.test(sql)) return { rows: JSON.parse(params[0]).map(d => ({
      n: d.n, authenticated: d.token === VALID_SESSION, allowed: true, username: USER.username, is_admin: true,
    })) };
    if (/SELECT id FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0] }] };
    if (/FROM sessions s JOIN users u/.test(sql)) {
      if (params[0] !== VALID_SESSION) return { rows: [] };
      return { rows: [{ ...USER, expires_at: new Date(Date.now() + 3600e3).toISOString() }] };
    }
    return { rows: [] };
  },
};

const poolPath = require.resolve('../src/db/pool');
require.cache[poolPath] = {
  id: poolPath, filename: poolPath, loaded: true,
  exports: { getPool: () => fakePool },
};

const published = [];
const busPath = require.resolve('../src/services/ws-bus');
require.cache[busPath] = {
  id: busPath, filename: busPath, loaded: true,
  exports: {
    CHANNEL: 'test-bus',
    INSTANCE_ID: 'test-instance',
    start() {},
    publish(kind, routing, data) { published.push([kind, routing, data]); },
    publishBatched() {},
  },
};
delete require.cache[require.resolve('../src/services/ws')];
const ws = require('../src/services/ws');

let server;
let port;

test.before(async () => {
  const app = express();
  app.use(cookieParser());
  server = http.createServer(app);
  ws.attach(server, { jwtSecret: 'test-secret' });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function openEvents() {
  const sock = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, {
    headers: { cookie: `session=${VALID_SESSION}` },
  });
  sock.received = [];
  sock.on('message', (raw) => { sock.received.push(JSON.parse(String(raw))); });
  return new Promise((resolve, reject) => {
    sock.on('open', () => resolve(sock));
    sock.on('error', reject);
    sock.on('unexpected-response', (_req, res) =>
      reject(new Error(`handshake rejected with ${res.statusCode}`)));
  });
}

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));

test('standings_update reaches an events socket once and rides the global bus channel', async () => {
  const sock = await openEvents();
  try {
    await settle(50);
    sock.received.length = 0;
    published.length = 0;

    assert.equal(typeof ws.pushStandingsUpdate, 'function');
    ws.pushStandingsUpdate();
    await settle();
    assert.deepEqual(sock.received.filter((m) => m.type === 'standings_update'),
      [{ type: 'standings_update' }], 'the local events socket gets the content-free frame');
    assert.deepEqual(published, [['global', null, { type: 'standings_update' }]],
      'broadcastGlobal publishes on the global bus channel');

    // A receiving pod's bus handler delivers the same payload locally once
    // and does not publish it again.
    sock.received.length = 0;
    ws._onBusMessage({
      kind: 'global', routing: null, data: { type: 'standings_update' },
      oversize: false, fromWorkflow: false,
    });
    await settle();
    assert.deepEqual(sock.received.filter((m) => m.type === 'standings_update'),
      [{ type: 'standings_update' }], 'one delivery from a remote pod');
    assert.equal(published.length, 1, 'a bus message is never re-published');

    // Types outside the allow-list are still dropped.
    sock.received.length = 0;
    assert.equal(ws.broadcastGlobal({ type: 'not_a_global_frame' }), undefined);
    ws._onBusMessage({ kind: 'global', routing: null, data: { type: 'not_a_global_frame' }, oversize: false });
    await settle();
    assert.deepEqual(sock.received, []);
  } finally {
    sock.terminate();
  }
});

// ── Client wiring ──────────────────────────────────────────────────────
test('app.js dispatches standings_update to Leaderboard.refreshStandings', () => {
  const src = read('public/js/app.js');
  assert.match(src, /case 'standings_update':\s*window\.Leaderboard\?\.refreshStandings\?\.\(\);\s*break;/);
});

function loadLeaderboard() {
  const intervals = new Map();
  let nextTimer = 1;
  const cleared = [];
  const watchers = [];
  const unwatched = [];
  const calls = { topochain: [], challenges: [], standing: [] };
  const copy = (args) => args.map((arg) => ({ ...arg }));
  const live = {
    watch(fn) {
      watchers.push(fn);
      return () => { unwatched.push(fn); watchers.splice(watchers.indexOf(fn), 1); };
    },
  };
  const window = {
    App: { eventsWs: { readyState: 0 } },
    UsernodeReact: { liveReads: live },
    TopochainLeaderboard: { loadLeaderboard: (...args) => calls.topochain.push(copy(args)) },
    TopochainChallenges: { _open: true, loadChallenges: (...args) => calls.challenges.push(copy(args)) },
    MyStanding: { load: (...args) => calls.standing.push(copy(args)) },
  };
  const document = {
    visibilityState: 'visible',
    getElementById: () => null,
    addEventListener() {},
  };
  const sandbox = {
    window,
    document,
    console,
    location: { hash: '' },
    history: { replaceState() {}, pushState() {} },
    PlatformI18n: englishPlatformI18n(),
    setInterval(fn, ms) {
      const id = nextTimer++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      cleared.push(id);
      intervals.delete(id);
    },
  };
  window.window = window;
  window.document = document;
  vm.createContext(sandbox);
  vm.runInContext(LB_SRC, sandbox, { filename: 'leaderboard.js' });
  const LB = window.Leaderboard;
  LB.section = 'challenges';
  return { LB, window, document, intervals, cleared, watchers, unwatched, calls };
}

test('open() starts a 20 second re-check that skips while the socket is up or hidden, close() clears it', async () => {
  const h = loadLeaderboard();
  h.LB.open();
  assert.equal(h.intervals.size, 1, 'one fallback timer started by open()');
  const [[intervalId, timer]] = [...h.intervals.entries()];
  assert.equal(timer.ms, 20000);
  assert.equal(h.watchers.length, 1, 'live reads watcher registered while open');

  // Socket is connected: the fallback tick does nothing.
  h.window.App.eventsWs.readyState = 1;
  timer.fn();
  assert.deepEqual(h.calls, { topochain: [], challenges: [], standing: [] });

  // Socket down but tab hidden: still nothing.
  h.window.App.eventsWs.readyState = 0;
  h.document.visibilityState = 'hidden';
  timer.fn();
  assert.deepEqual(h.calls, { topochain: [], challenges: [], standing: [] });

  // Visible with no socket: re-reads the open pane.
  h.document.visibilityState = 'visible';
  timer.fn();
  assert.deepEqual(h.calls.challenges, [[{ fresh: true }]]);
  assert.deepEqual(h.calls.standing, [[{ quiet: true }]]);

  h.LB.section = 'topochain';
  timer.fn();
  assert.deepEqual(h.calls.topochain, [[{ quiet: true }]]);

  h.LB.section = 'kudos';
  const before = JSON.stringify(h.calls);
  timer.fn();
  assert.equal(JSON.stringify(h.calls), before, 'Kudos is untouched by the standings re-check');
  h.LB.refreshStandings();
  assert.equal(JSON.stringify(h.calls), before, 'refreshStandings never refreshes Kudos');

  // Closed screen: refreshStandings does nothing.
  h.LB.close();
  assert.deepEqual(h.cleared, [intervalId], 'close() clears the fallback timer');
  assert.equal(h.LB._recheckTimer, null);
  assert.equal(h.watchers.length, 0, 'close() unregisters the watcher');
  assert.equal(h.unwatched.length, 1);
  h.LB.section = 'topochain';
  h.LB.refreshStandings();
  assert.deepEqual(h.calls.topochain, [[{ quiet: true }]], 'no extra read after close()');
});

test('the live reads watcher quietly re-reads the open pane on reconnect, visible and online', async () => {
  const h = loadLeaderboard();
  h.LB.open();
  const watcher = h.watchers[0];

  h.LB.section = 'topochain';
  await watcher({ reason: 'reconnect', reasons: ['reconnect'], urls: null });
  assert.deepEqual(h.calls.topochain, [[{ quiet: true }]]);

  h.LB.section = 'challenges';
  await watcher({ reason: 'visible', reasons: ['visible'], urls: null });
  assert.deepEqual(h.calls.standing, [[{ quiet: true }]]);

  h.LB.section = 'kudos';
  const before = JSON.stringify(h.calls);
  await watcher({ reason: 'online', reasons: ['online'], urls: null });
  assert.equal(JSON.stringify(h.calls), before, 'Kudos keeps its own live path');

  h.LB.close();
});

// ── Quiet reads ────────────────────────────────────────────────────────
const ROW = {
  rank: 4, is_non_podium: false, display_name: 'jules', identifier: 'j***',
  total_points: 3000, extra_points: 150, wallet_address: null, bech32m: null, discord: null,
  is_viewer: true,
};
const payloadFor = (points) => ({
  event: { id: 7, name: 'Season 1', display_leaderboard: true, type: 'regular' },
  leaderboard: [{ ...ROW, total_points: points }],
  non_podium_count: 0,
  viewer_row: { ...ROW, total_points: points, pending_points: 150 },
});
const META = { page: 1, per_page: 100, total: 1, total_pages: 1 };

function loadTopo(fetchImpl) {
  const renders = [];
  const store = {
    state: { mounted: true, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; renders.push(patch); },
    get: () => store.state,
    subscribe: () => () => {},
    setFlush() {},
  };
  const window = {};
  const document = { getElementById: () => null, addEventListener() {} };
  window.document = document;
  const sandbox = {
    window, document, console,
    fetch: fetchImpl,
    PlatformI18n: englishPlatformI18n(),
    URLSearchParams,
  };
  vm.createContext(sandbox);
  vm.runInContext(TOPO_SRC, sandbox, { filename: 'topochain-leaderboard.js' });
  const TL = window.TopochainLeaderboard;
  TL._store = store;
  return { TL, store, renders };
}

test('loadLeaderboard({ quiet: true }) skips the loading state and keeps the table when a re-read fails', async () => {
  let fail = true;
  let fetchCount = 0;
  let loadingDuringFetch = null;
  const ok = (data) => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ success: true, data, meta: META }),
  });
  let h;
  h = loadTopo(async (url) => {
    fetchCount += 1;
    loadingDuringFetch = h.TL._loading;
    if (fail === 'throw') throw new Error('network down');
    if (fail) {
      return { ok: false, status: 500, headers: { get: () => 'application/json' },
        json: async () => ({ success: false, error: 'boom' }) };
    }
    return ok(String(url).includes('/leaderboard') ? payloadFor(3100) : null);
  });
  const { TL, store, renders } = h;
  const dataA = payloadFor(3000);
  TL._open = true;
  TL._data = dataA;
  TL._meta = META;
  TL._loading = false;
  TL._error = null;
  TL._renderBody();
  const bodyA = store.state.body;
  assert.equal(bodyA.state, 'table');
  renders.length = 0;

  // Non-ok answer: nothing changes, no loading render.
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(fetchCount, 1);
  assert.equal(loadingDuringFetch, false, 'quiet never turns on the loading state');
  assert.equal(renders.length, 0, 'no loading skeleton or error render');
  assert.equal(TL._data, dataA);
  assert.equal(TL._meta, META);
  assert.equal(TL._error, null);
  assert.equal(store.state.body, bodyA);

  // Network failure: same.
  fail = 'throw';
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(fetchCount, 2);
  assert.equal(TL._data, dataA);
  assert.equal(store.state.body, bodyA);

  // Success: replaces data and meta and renders the new table in place.
  fail = false;
  await TL.loadLeaderboard({ quiet: true });
  assert.equal(TL._data.leaderboard[0].total_points, 3100);
  assert.equal(TL._data.viewer_row.pending_points, 150);
  assert.equal(store.state.body.state, 'table');
  assert.equal(store.state.body.rows[0].points, '3,100');
});

test('MyStanding.load({ quiet: true }) keeps a ready store on failure, skips loading, and window.MyStanding is published', async (t) => {
  const savedFetch = global.fetch;
  const hadWindow = Object.prototype.hasOwnProperty.call(global, 'window');
  const savedWindow = global.window;
  global.window = global;
  t.after(() => {
    global.fetch = savedFetch;
    if (hadWindow) global.window = savedWindow;
    else delete global.window;
  });

  const mod = loadTsx('frontend/src/features/leaderboard/my-standing.js');
  assert.equal(global.window.MyStanding, mod.MyStanding, 'published for the classic Leaderboard refresh');

  const ranking = { rank: 4, total_points: 3000, total_participants: 86, season_id: 1 };
  mod.myStandingStore.set({ status: 'ready', ranking, pending: 150, revealed: false });

  global.fetch = async () => ({
    ok: false, status: 500, json: async () => ({ success: false }),
  });
  await mod.MyStanding.load({ quiet: true });
  const kept = mod.myStandingStore.get();
  assert.equal(kept.status, 'ready', 'a quiet failure keeps the card on screen');
  assert.equal(kept.ranking, ranking);
  assert.equal(kept.pending, 150);

  // Quiet read from idle does not flip the store to loading.
  mod.myStandingStore.set({ status: 'idle', ranking: null, pending: 0 });
  let release;
  global.fetch = () => new Promise((resolve) => { release = resolve; });
  const pending = mod.MyStanding.load({ quiet: true });
  assert.equal(mod.myStandingStore.get().status, 'idle', 'quiet skips the loading state');
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ success: true, data: [] }),
  });
  release({
    ok: true, status: 200,
    json: async () => ({ success: true, data: ranking }),
  });
  await pending;
  assert.equal(mod.myStandingStore.get().status, 'ready');
  assert.equal(mod.myStandingStore.get().ranking.rank, 4);
});
