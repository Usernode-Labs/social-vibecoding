// Live points and ranking updates on the Leaderboard screen (#7803).
//
// When challenge-scorer.js rebuilds the standings it calls
// ws.pushStandingsUpdate(), which sends `{ type: 'standings_update' }` to
// every open /ws/events socket. Open Leaderboard screens re-read their current
// tab in place; a 20 second fallback re-checks while the socket is down.
//
// Real sockets against ws.attach, pool stubbed via require.cache — the same
// harness as tests/platform-version-push.test.js.
//
// Run with: node --test tests/standings-live-update.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const cookieParser = require('cookie-parser');
const { WebSocket } = require('ws');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const appJs = read('public/js/app.js');
const lbSrc = read('frontend/src/features/leaderboard/leaderboard.js');

// ── Server: real /ws/events sockets ──────────────────────────────────────

const VALID_SESSION = 'valid-session-token';
const USER = { user_id: 1, username: 'evan', is_admin: false };

const fakePool = {
  async query(sql, params = []) {
    if (/FROM jsonb_to_recordset/.test(sql)) {
      return { rows: JSON.parse(params[0]).map((d) => ({
        n: d.n,
        authenticated: d.token === VALID_SESSION,
        allowed: true,
        username: USER.username,
        is_admin: USER.is_admin,
      })) };
    }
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
  id: poolPath,
  filename: poolPath,
  loaded: true,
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

function openChat() {
  const sock = new WebSocket(`ws://127.0.0.1:${port}/ws/chat/chatapp`, {
    headers: { cookie: `session=${VALID_SESSION}` },
  });
  sock.received = [];
  sock.on('message', (raw) => { sock.received.push(JSON.parse(String(raw))); });
  return new Promise((resolve, reject) => {
    sock.on('open', () => resolve(sock));
    sock.on('error', reject);
  });
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

test('pushStandingsUpdate sends exactly { type: standings_update } to every events socket', async () => {
  const a = await openEvents();
  const b = await openEvents();
  const chat = await openChat();
  await settle();
  for (const sock of [a, b, chat]) sock.received.length = 0;

  ws.pushStandingsUpdate();
  await settle();

  for (const sock of [a, b]) {
    assert.deepEqual(sock.received, [{ type: 'standings_update' }],
      'signed-in events sockets receive the content-free nudge');
  }
  assert.deepEqual(chat.received, [], 'chat room sockets are not Leaderboard listeners');

  a.terminate(); b.terminate(); chat.terminate();
});

test('deliverGlobal strips extra fields and unknown global event types are dropped', async () => {
  const sock = await openEvents();
  await settle();
  sock.received.length = 0;

  ws.broadcastGlobal({ type: 'standings_update', userId: 7, secret: 'leak' });
  ws.broadcastGlobal({ type: 'not_a_real_global_event', foo: 1 });
  await settle();

  assert.deepEqual(sock.received, [{ type: 'standings_update' }],
    'only the projected event crosses the wire; unknown types are dropped');
  sock.terminate();
});

// ── Client: app.js dispatch and resync ───────────────────────────────────

test('app.js handles standings_update only while the Leaderboard is open', () => {
  assert.match(appJs, /case 'standings_update':[\s\S]{0,260}window\.Leaderboard\?\.isOpen\?\.\(\)[\s\S]{0,120}window\.Leaderboard\.refreshStandings\?\.\(\);/);
  const resync = appJs.slice(
    appJs.indexOf('  resyncCurrentView() {'),
    appJs.indexOf('  _resyncVoteSnapshot() {'),
  );
  assert.ok(resync.length > 100, 'resyncCurrentView located');
  assert.match(resync, /if \(window\.Leaderboard\?\.isOpen\?\.\(\)\) window\.Leaderboard\.refreshStandings\?\.\(\);/,
    'a reconnect resync refreshes an open Leaderboard once');
});

// ── Client: Leaderboard.refreshStandings and fallback timer ──────────────

function loadClient({ section = 'challenges' } = {}) {
  const classes = new Map();
  const el = (id) => {
    if (!classes.has(id)) classes.set(id, new Set());
    const set = classes.get(id);
    return { classList: { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) } };
  };
  const location = { hash: '#leaderboard/challenges' };
  const calls = { loadLeaderboard: 0, loadChallenges: [], myStanding: 0 };
  const ctx = {
    App: { eventsWs: null },
    TopochainChallenges: {
      open() {},
      close() {},
      _detailChallenge: null,
      loadChallenges(opts) { calls.loadChallenges.push(opts); },
    },
    TopochainLeaderboard: {
      open() {},
      close() {},
      loadLeaderboard() { calls.loadLeaderboard += 1; },
    },
    TopochainEventContext: { open() {}, close() {} },
    UsernodeReact: { myStanding: { load() { calls.myStanding += 1; } } },
    location,
    history: { replaceState: (_s, _t, url) => { location.hash = url; } },
    document: { getElementById: el, visibilityState: 'visible' },
    console,
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  ctx.PlatformI18n = englishPlatformI18n();
  const code = lbSrc.replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = Leaderboard;`, ctx);
  const Leaderboard = ctx.__lb;
  Leaderboard.section = section;
  return { Leaderboard, ctx, calls };
}

test('refreshStandings re-reads the open tab only, and ignores Kudos and a closed screen', () => {
  const topo = loadClient({ section: 'topochain' });
  topo.Leaderboard._open = true;
  topo.Leaderboard.refreshStandings();
  assert.equal(topo.calls.loadLeaderboard, 1);
  assert.deepEqual(topo.calls.loadChallenges, []);
  assert.equal(topo.calls.myStanding, 0);

  for (const section of ['challenges', 'challenge-history']) {
    const pane = loadClient({ section });
    pane.Leaderboard._open = true;
    pane.Leaderboard.refreshStandings();
    assert.equal(pane.calls.loadLeaderboard, 0, `${section}: no standings reload`);
    assert.equal(pane.calls.loadChallenges.length, 1, `${section}: one in-place re-read`);
    assert.equal(pane.calls.loadChallenges[0].fresh, true, `${section}: fresh in-place re-read`);
    assert.equal(pane.calls.myStanding, 1, `${section}: standing card reloads`);
  }

  const kudos = loadClient({ section: 'kudos' });
  kudos.Leaderboard._open = true;
  kudos.Leaderboard.refreshStandings();
  assert.equal(kudos.calls.loadLeaderboard, 0);
  assert.deepEqual(kudos.calls.loadChallenges, []);
  assert.equal(kudos.calls.myStanding, 0);

  const closed = loadClient({ section: 'topochain' });
  closed.Leaderboard._open = false;
  closed.Leaderboard.refreshStandings();
  assert.equal(closed.calls.loadLeaderboard, 0);
});

test('the 20 second fallback refreshes only while visible and the live socket is down', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { Leaderboard, ctx, calls } = loadClient({ section: 'topochain' });
  Leaderboard.open();
  Leaderboard.open(); // clears any old timer first: still one interval
  assert.ok(Leaderboard._standingsFallbackTimer);
  assert.equal(lbSrc.includes('const STANDINGS_FALLBACK_MS = 20_000'), true);

  ctx.App.eventsWs = { readyState: 0 };
  t.mock.timers.tick(19_999);
  assert.equal(calls.loadLeaderboard, 0, 'not before 20 seconds');
  t.mock.timers.tick(1);
  assert.equal(calls.loadLeaderboard, 1, 'socket connecting: fallback refreshes');

  ctx.App.eventsWs = { readyState: 1 };
  t.mock.timers.tick(20_000);
  assert.equal(calls.loadLeaderboard, 1, 'open socket: the live event is authoritative');

  ctx.document.visibilityState = 'hidden';
  ctx.App.eventsWs = { readyState: 3 };
  t.mock.timers.tick(20_000);
  assert.equal(calls.loadLeaderboard, 1, 'hidden tab does not poll');

  ctx.document.visibilityState = 'visible';
  t.mock.timers.tick(20_000);
  assert.equal(calls.loadLeaderboard, 2, 'closed socket while visible: fallback refreshes');

  Leaderboard.close();
  assert.equal(Leaderboard._standingsFallbackTimer, null);
  t.mock.timers.tick(60_000);
  assert.equal(calls.loadLeaderboard, 2, 'close clears the interval');
});

test('mount publishes MyStanding on the UsernodeReact bridge', () => {
  const mount = read('frontend/src/features/leaderboard/mount.ts');
  assert.match(mount, /import \{ MyStanding \} from '\.\/my-standing\.js';/);
  assert.match(mount, /bridge\.myStanding = MyStanding;/);
});
