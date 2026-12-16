'use strict';

// Live standings updates (#7803): a standings recount tells open Leaderboards
// to re-read their numbers in place, and the screen has a quiet fallback poll
// while its live connection is down.
//
// Run with: node --test tests/standings-live-update.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const cookieParser = require('cookie-parser');
const { WebSocket } = require('ws');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// ── The scorer announces every rebuild ──────────────────────────────────

test('the scorer announces each rebuild, never a no-op, and never fails on the announcement', async (t) => {
  const wsPath = require.resolve('../src/services/ws');
  const builderPath = require.resolve('../src/services/topochain/snapshot-builder');
  const scorerPath = require.resolve('../src/services/topochain/challenge-scorer');
  const savedWs = require.cache[wsPath];
  const savedBuilder = require.cache[builderPath];
  const savedScorer = require.cache[scorerPath];

  let pushCalls = 0;
  let pushThrows = false;
  let buildEvents = [{ season_event_id: 1, name: 'Season', users: 1 }];
  require.cache[wsPath] = {
    id: wsPath, filename: wsPath, loaded: true,
    exports: {
      pushStandingsUpdate() {
        if (pushThrows) throw new Error('socket unavailable');
        pushCalls += 1;
      },
    },
  };
  require.cache[builderPath] = {
    id: builderPath, filename: builderPath, loaded: true,
    exports: { buildSnapshots: async () => ({ events: buildEvents }) },
  };
  delete require.cache[scorerPath];

  t.after(() => {
    if (savedWs) require.cache[wsPath] = savedWs; else delete require.cache[wsPath];
    if (savedBuilder) require.cache[builderPath] = savedBuilder; else delete require.cache[builderPath];
    if (savedScorer) require.cache[scorerPath] = savedScorer; else delete require.cache[scorerPath];
  });

  const scorer = require(scorerPath);
  const recent = new Date(Date.now() - 10 * 60_000);
  const pool = ({ last = recent, newer = true, ahead = false } = {}) => ({
    query: async (sql) => {
      if (sql === scorer.LAST_AGGREGATE_SQL) return { rows: last ? [{ at: last, fresh: last }] : [] };
      if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      return { rows: [] };
    },
  });

  // 1. A new generation.
  buildEvents = [{ season_event_id: 1, name: 'Season', users: 1 }];
  let out = await scorer.maybeAggregate(pool({ last: null }), { hours: 6 });
  assert.deepEqual(out, { events: 1 });
  assert.equal(pushCalls, 1, 'a new generation is announced');

  // 2. An in-place refresh because the ledger is newer.
  out = await scorer.maybeAggregate(pool({ newer: true }), { hours: 6 });
  assert.deepEqual(out, { events: 1, refreshed: true });
  assert.equal(pushCalls, 2, 'a newer-ledger refresh is announced');

  // 3. An in-place refresh because the snapshot is behind the ledger.
  out = await scorer.maybeAggregate(pool({ newer: false, ahead: true }), { hours: 6 });
  assert.deepEqual(out, { events: 1, refreshed: true, reason: 'ledger_ahead' });
  assert.equal(pushCalls, 3, 'a ledger-ahead refresh is announced');

  // Nothing rebuilt: nothing announced.
  assert.equal(await scorer.maybeAggregate(pool({ newer: false, ahead: false }), { hours: 6 }), null);
  assert.equal(pushCalls, 3);

  // Every event skipped: nothing changed.
  buildEvents = [{ season_event_id: 1, name: 'Paused', skipped: 'paused' }];
  assert.deepEqual(await scorer.maybeAggregate(pool({ last: null }), { hours: 6 }), { events: 1 });
  assert.equal(pushCalls, 3, 'a rebuild that skipped every event announces nothing');

  // A failing socket call never changes the result.
  buildEvents = [{ season_event_id: 1, name: 'Season', users: 1 }];
  pushThrows = true;
  assert.deepEqual(await scorer.maybeAggregate(pool({ last: null }), { hours: 6 }), { events: 1 });
  assert.equal(pushCalls, 3);
});

// ── The ws event ────────────────────────────────────────────────────────

const VALID_SESSION = 'valid-session-token';
const USER = { user_id: 1, username: 'evan', is_admin: true };
const queries = [];
const fakePool = {
  async query(sql, params = []) {
    if (/FROM jsonb_to_recordset/.test(sql)) {
      return {
        rows: JSON.parse(params[0]).map((d) => ({
          n: d.n, authenticated: d.token === VALID_SESSION, allowed: true,
          username: USER.username, is_admin: true,
        })),
      };
    }
    if (/SELECT id FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0] }] };
    queries.push(sql);
    if (/FROM sessions s JOIN users u/.test(sql)) {
      if (params[0] !== VALID_SESSION) return { rows: [] };
      return { rows: [{ ...USER, expires_at: new Date(Date.now() + 3600e3).toISOString() }] };
    }
    if (/SELECT id, collab_visibility, view_visibility, moderation_suspended_at FROM apps WHERE slug/.test(sql)) {
      return { rows: [] };
    }
    return { rows: [] };
  },
};
const poolPath = require.resolve('../src/db/pool');
require.cache[poolPath] = {
  id: poolPath, filename: poolPath, loaded: true,
  exports: { getPool: () => fakePool },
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

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

test('pushStandingsUpdate writes only the update frame to events sockets and publishes global', async () => {
  const sock = await openEvents();
  await settle();
  sock.received.length = 0;
  const bus = require('../src/services/ws-bus');
  const realPublish = bus.publish;
  const published = [];
  bus.publish = (...args) => { published.push(args); };
  try {
    ws.pushStandingsUpdate();
    await settle();
    assert.deepEqual(sock.received, [{ type: 'standings_update' }]);
    assert.equal(Object.keys(sock.received[0]).length, 1, 'says only that the standings moved');
    assert.equal(published.length, 1);
    assert.equal(published[0][0], 'global');
    assert.deepEqual(published[0][2], { type: 'standings_update' });

    // A peer cannot widen the frame: deliverGlobal keeps only the type.
    sock.received.length = 0;
    ws._onBusMessage({
      kind: 'global',
      data: { type: 'standings_update', rank: 1, username: 'someone' },
    });
    await settle();
    assert.deepEqual(sock.received, [{ type: 'standings_update' }]);
  } finally {
    bus.publish = realPublish;
    sock.terminate();
  }
});

// ── The Leaderboard screen ──────────────────────────────────────────────

const LB_JS = read('frontend/src/features/leaderboard/leaderboard.js');

function makeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms = 0) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { fn, at: now + Number(ms), repeat: null });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms = 0) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { fn, at: now + Number(ms), repeat: Number(ms) });
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
        }
        if (!next) break;
        now = next.timer.at;
        if (next.timer.repeat != null) {
          next.timer.at = now + Math.max(next.timer.repeat, 1);
        } else {
          timers.delete(next.id);
        }
        next.timer.fn();
      }
      now = target;
    },
    pendingCount() { return timers.size; },
  };
}

function createLeaderboard({ section = 'challenges', socketState = 1, hidden = false } = {}) {
  const clock = makeClock();
  const documentListeners = new Map();
  const calls = { topoRefresh: [], challengeLoads: [], customEvents: [] };
  const doc = {
    visibilityState: hidden ? 'hidden' : 'visible',
    getElementById: () => null,
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { documentListeners.get(type)?.delete(fn); },
    dispatchEvent(event) {
      if (event && event.type === 'homeroom:standings-updated') calls.customEvents.push(event);
      for (const fn of [...(documentListeners.get(event.type) || [])]) fn(event);
      return true;
    },
  };
  const win = {
    App: { eventsWs: { readyState: socketState } },
    TopochainLeaderboard: { refresh() { calls.topoRefresh.push(1); } },
    TopochainChallenges: {
      loadChallenges(options) { calls.challengeLoads.push(options || null); return Promise.resolve(); },
    },
    location: { hash: '#leaderboard/challenges' },
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    window: win,
    App: win.App,
    document: doc,
    location: win.location,
    history: { pushState() {}, replaceState() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
    console,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(`${LB_JS}\n;globalThis.__Leaderboard = Leaderboard;`, context);
  const lb = context.__Leaderboard;
  lb.section = section;
  return { lb, win, doc, clock, calls, documentListeners };
}

test('a standings update re-reads the open pane in place and coalesces bursts', () => {
  const standings = createLeaderboard({ section: 'topochain' });
  standings.lb._open = true;
  standings.lb.applyStandingsUpdate();
  standings.clock.advance(499);
  assert.equal(standings.calls.topoRefresh.length, 0, 'waits a short random moment first');
  standings.clock.advance(1600);
  assert.equal(standings.calls.topoRefresh.length, 1, 'Standings re-reads its board');

  const challenges = createLeaderboard({ section: 'challenges' });
  challenges.lb._open = true;
  for (let i = 0; i < 5; i += 1) challenges.lb.applyStandingsUpdate();
  challenges.clock.advance(2000);
  assert.equal(challenges.calls.challengeLoads.length, 1, 'five events share one re-read');
  assert.equal(challenges.calls.challengeLoads[0] && challenges.calls.challengeLoads[0].fresh, true);
  assert.equal(challenges.calls.customEvents.length, 1);
  assert.equal(challenges.calls.customEvents[0].type, 'homeroom:standings-updated');

  const kudos = createLeaderboard({ section: 'kudos' });
  kudos.lb._open = true;
  kudos.lb.applyStandingsUpdate();
  kudos.clock.advance(3000);
  assert.equal(kudos.calls.topoRefresh.length, 0, 'Kudos is untouched');
  assert.equal(kudos.calls.challengeLoads.length, 0);
  assert.equal(kudos.clock.pendingCount(), 0, 'no timer is scheduled on Kudos');

  const closed = createLeaderboard({ section: 'topochain' });
  closed.lb._open = false;
  closed.lb.applyStandingsUpdate();
  closed.clock.advance(3000);
  assert.equal(closed.calls.topoRefresh.length, 0, 'a closed screen does nothing');
});

test('the 20 s fallback re-reads only while the socket is down, and close stops it', async () => {
  const s = createLeaderboard({ section: 'challenges', socketState: 1 });
  await s.lb.open();
  s.clock.advance(22000);
  assert.equal(s.calls.challengeLoads.length, 0, 'socket open: the live event is enough');

  s.win.App.eventsWs.readyState = 3;
  s.clock.advance(22000);
  assert.equal(s.calls.challengeLoads.length, 1, 'socket down: it checks again');

  s.lb.close();
  s.clock.advance(60000);
  assert.equal(s.calls.challengeLoads.length, 1, 'close stops the fallback');
  assert.equal(s.clock.pendingCount(), 0);
});

test('a hidden tab waits and catches up once when it is visible again', async () => {
  const s = createLeaderboard({ section: 'challenges', socketState: 3 });
  await s.lb.open();
  s.doc.visibilityState = 'hidden';
  s.lb.applyStandingsUpdate();
  s.clock.advance(2000);
  assert.equal(s.calls.challengeLoads.length, 0, 'a background tab does not re-read');
  assert.equal(s.lb._standingsStale, true);

  s.doc.visibilityState = 'visible';
  s.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(s.calls.challengeLoads.length, 1, 'it catches up once on return');
  assert.equal(s.lb._standingsStale, false);
  s.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(s.calls.challengeLoads.length, 1, 'and not again without a new update');
  s.lb.close();
});

// ── TopochainLeaderboard.refresh ────────────────────────────────────────

const TOPO_JS = read('frontend/src/features/leaderboard/topochain-leaderboard.js');
const EVENT = { id: 7, name: 'Season', display_leaderboard: true, type: 'regular' };
const row = (rank, name, points, extra = {}) => ({
  rank, username: name, display_name: name, total_points: points,
  is_non_podium: false, row_ref: `r-${name}`, ...extra,
});
const jsonResponse = (data) => ({
  ok: true, status: 200,
  headers: { get: (key) => (key.toLowerCase() === 'content-type' ? 'application/json' : '') },
  json: async () => data,
});
const failedResponse = () => ({
  ok: false, status: 500,
  headers: { get: () => '' },
  json: async () => ({ success: false }),
});
const pagePayload = (leaderboard, totalPages = 1) => jsonResponse({
  success: true,
  data: { event: EVENT, leaderboard },
  meta: { page: 1, total_pages: totalPages },
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

function loadTopo() {
  const store = {
    state: { mounted: true, body: null, drill: null },
    patches: [],
    set(patch) {
      this.patches.push(patch);
      this.state = { ...this.state, ...patch };
    },
    get() { return this.state; },
    subscribe() { return () => {}; },
    setFlush() {},
  };
  const sandbox = {
    window: { TopochainEventContext: { eventId: 7 } },
    document: { getElementById: () => null },
    console,
  };
  sandbox.window.document = sandbox.document;
  const TL = new Function('window', 'document', 'module', 'TopochainEventContext',
    `${TOPO_JS}\nreturn TopochainLeaderboard;`)(sandbox.window, sandbox.document, undefined,
      sandbox.window.TopochainEventContext);
  TL._store = store;
  return { TL, store };
}

function withPlatformI18nAndFetch(t) {
  const previousI18n = globalThis.PlatformI18n;
  const previousFetch = globalThis.fetch;
  globalThis.PlatformI18n = { t: (id) => id };
  t.after(() => {
    if (previousI18n === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previousI18n;
    globalThis.fetch = previousFetch;
  });
  return (handler) => { globalThis.fetch = async (url) => handler(url); };
}

test('refresh swaps only after the last page and never paints the loading body', async (t) => {
  const setFetch = withPlatformI18nAndFetch(t);
  const { TL, store } = loadTopo();
  TL._open = true;
  TL._loading = false;
  TL._data = { event: EVENT, leaderboard: [row(1, 'old', 10)] };
  TL._meta = { total_pages: 1 };
  store.patches.length = 0;

  let releasePage2;
  const page2 = new Promise((resolve) => { releasePage2 = resolve; });
  setFetch((url) => {
    if (url.includes('/challenges')) return failedResponse();
    const page = new URL(url, 'http://x').searchParams.get('page');
    if (page === '1') return pagePayload([row(1, 'new1', 50), row(2, 'new2', 40)], 2);
    if (page === '2') return page2;
    throw new Error(`unexpected ${url}`);
  });

  const pending = TL.refresh();
  await flush();
  assert.equal(TL._data.leaderboard[0].username, 'old', 'still showing rows while the walk runs');
  assert.deepEqual(store.patches, [], 'nothing is painted before the last page');

  releasePage2(pagePayload([row(3, 'new3', 30)], 2));
  await pending;
  assert.deepEqual(TL._data.leaderboard.map((r) => r.username), ['new1', 'new2', 'new3']);
  assert.equal(TL._data.leaderboard[0].total_points, 50);
  assert.ok(store.patches.length > 0);
  assert.ok(store.patches.every((p) => !p.body || p.body.state !== 'loading'),
    'the table never shows a loading skeleton');
  assert.ok(store.patches.some((p) => p.body && p.body.state === 'table'));
});

test('a failed page keeps the shown rows and paints nothing', async (t) => {
  const setFetch = withPlatformI18nAndFetch(t);
  const { TL, store } = loadTopo();
  TL._open = true;
  TL._loading = false;
  const shown = [row(1, 'keep', 10)];
  TL._data = { event: EVENT, leaderboard: shown };
  TL._meta = { total_pages: 2 };
  store.patches.length = 0;

  setFetch((url) => {
    if (url.includes('/challenges')) return failedResponse();
    const page = new URL(url, 'http://x').searchParams.get('page');
    return page === '1' ? pagePayload([row(1, 'fresh', 99)], 2) : failedResponse();
  });
  await TL.refresh();
  assert.deepEqual(TL._data.leaderboard, shown, 'the current rows stay up');
  assert.deepEqual(store.patches, []);
});

test('refresh keeps an open person\'s details across an update and closes them when they leave', async (t) => {
  const setFetch = withPlatformI18nAndFetch(t);
  const { TL, store } = loadTopo();
  TL._open = true;
  TL._loading = false;
  const oldRow = row(2, 'alex', 100, { row_ref: 'ref-a' });
  const other = row(1, 'mira', 150, { row_ref: 'ref-m' });
  TL._data = { event: EVENT, leaderboard: [other, oldRow] };
  TL._meta = { total_pages: 1 };
  TL._drillRow = oldRow;

  setFetch((url) => {
    if (url.includes('/challenges')) return failedResponse();
    return pagePayload([row(1, 'mira', 150, { row_ref: 'ref-m' }), row(1, 'alex', 140, { row_ref: 'ref-a' })], 1);
  });
  await TL.refresh();
  assert.equal(TL._drillRow, oldRow, 'the same object the open details read');
  assert.equal(oldRow.total_points, 140, 'its figures moved with the recount');
  assert.equal(oldRow.rank, 1);
  assert.equal(TL._data.leaderboard.find((r) => r.row_ref === 'ref-a'), oldRow, 'in its new slot');
  assert.ok(store.patches.some((p) => p.drill !== undefined));

  const byWallet = { rank: 3, username: 'theo', bech32m: 'tz1abc', total_points: 10 };
  TL._data = { event: EVENT, leaderboard: [byWallet] };
  TL._drillRow = byWallet;
  setFetch((url) => {
    if (url.includes('/challenges')) return failedResponse();
    return pagePayload([{ rank: 2, username: 'theo', bech32m: 'tz1abc', total_points: 20 }], 1);
  });
  await TL.refresh();
  assert.equal(TL._drillRow, byWallet, 'fallback match by wallet address');
  assert.equal(byWallet.total_points, 20);

  setFetch((url) => {
    if (url.includes('/challenges')) return failedResponse();
    return pagePayload([row(1, 'someone-else', 30)], 1);
  });
  await TL.refresh();
  assert.equal(TL._drillRow, null, 'no longer listed: the details close');
});

// ── app.js wiring ───────────────────────────────────────────────────────

test('app.js routes standings_update to the Leaderboard screen', () => {
  const appJs = read('public/js/app.js');
  assert.match(appJs,
    /case 'standings_update':\s*\n\s*if \(window\.Leaderboard\?\.applyStandingsUpdate\) Leaderboard\.applyStandingsUpdate\(\);\s*\n\s*break;/);
});
