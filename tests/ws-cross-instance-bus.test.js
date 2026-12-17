'use strict';

// Cross-instance fan-out for the WebSocket layer (services/ws-bus.js).
//
// Every broadcast in services/ws.js walks an in-memory Set of THIS process's
// sockets. That is complete at one pod — `platform.replicas: 1`, the shipped
// default — and silently loses roughly 1-1/N of every live update at N pods,
// with no error logged anywhere. The bus carries each event to the other
// instances over PostgreSQL LISTEN/NOTIFY.
//
// These tests drive the seam WITHOUT a database: `_handleNotification` is the
// listener's entry point, so a fabricated notification exercises the exact
// path a real one takes. The parts that genuinely need postgres — that LISTEN
// stays subscribed, that a dropped connection reconnects — are integration
// concerns and are not simulated here, which is stated rather than implied.
//
// Run with: node --test tests/ws-cross-instance-bus.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { WebSocket } = require('ws');

const bus = require('../src/services/ws-bus');

function notify(env) {
  bus._handleNotification({ channel: bus.CHANNEL, payload: JSON.stringify(env) });
}

function collect() {
  const seen = [];
  bus.start({ pool: null, connectionString: null, onMessage: (m) => seen.push(m) });
  return seen;
}

test('an envelope from another instance is delivered', () => {
  const seen = collect();
  notify({ i: 'some-other-pod', k: 'global', r: null, d: { type: 'app_status' } });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    kind: 'global', routing: null, data: { type: 'app_status' }, oversize: false,
  });
});

test('our OWN echo is dropped, so nothing paints twice', () => {
  const seen = collect();
  // The emitter delivers locally and THEN publishes; the publish comes back
  // to it as a notification like any other. Instance id is what tells them
  // apart, and it is random per process rather than derived from a hostname —
  // two pods can share a host, and a collision would make one silently drop
  // the other's events as its own.
  notify({ i: bus.INSTANCE_ID, k: 'global', r: null, d: { type: 'app_status' } });
  assert.equal(seen.length, 0);
});

test('routing rides along for the audiences that need it', () => {
  const seen = collect();
  notify({ i: 'other', k: 'user', r: { userId: 42 }, d: { type: 'mention' } });
  notify({ i: 'other', k: 'room', r: { appId: 7 }, d: { type: 'chat' } });
  notify({ i: 'other', k: 'scoped', r: { appId: 7, appSlug: 'demo' }, d: { type: 'x' } });
  assert.deepEqual(seen.map((m) => [m.kind, m.routing]), [
    ['user', { userId: 42 }],
    ['room', { appId: 7 }],
    ['scoped', { appId: 7, appSlug: 'demo' }],
  ]);
});

test('an oversize envelope arrives flagged, carrying no payload', () => {
  const seen = collect();
  notify({ i: 'other', k: 'global', r: null, o: 1 });
  assert.equal(seen[0].oversize, true);
  assert.equal(seen[0].data, undefined,
    'the payload is absent by construction — a truncated event would be worse than none');
});

test('malformed and foreign notifications are ignored, not thrown on', () => {
  const seen = collect();
  bus._handleNotification({ channel: bus.CHANNEL, payload: 'not json' });
  bus._handleNotification({ channel: 'some_other_channel', payload: '{"i":"x","k":"global"}' });
  bus._handleNotification(null);
  bus._handleNotification({ channel: bus.CHANNEL });
  assert.equal(seen.length, 0);
});

test('a handler that throws cannot kill the listener', () => {
  bus.start({
    pool: null,
    connectionString: null,
    onMessage: () => { throw new Error('boom'); },
  });
  assert.doesNotThrow(() => notify({ i: 'other', k: 'global', r: null, d: { type: 'x' } }));
});

// ── The wiring in ws.js ───────────────────────────────────────────────
//
// Source assertions, because exercising the real thing needs a live
// WebSocketServer and a database. What matters is the SHAPE: local delivery
// and fan-out are separate functions, and the bus handler calls the local one
// — a bus message that re-entered the publishing wrapper would loop.

const WS_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'services', 'ws.js'), 'utf8');

test('every fan-out point delivers locally AND publishes', () => {
  for (const [wrapper, deliver, kind] of [
    ['broadcast', 'deliverToRoom', 'room'],
    ['broadcastGlobal', 'deliverGlobal', 'global'],
    ['broadcastGlobalScoped', 'deliverGlobalScoped', 'scoped'],
    ['broadcastToAdmins', 'deliverToAdmins', 'admins'],
    ['pushToUser', 'deliverToUser', 'user'],
  ]) {
    const at = WS_SRC.indexOf(`function ${wrapper}(`);
    assert.ok(at > 0, `${wrapper} exists`);
    const body = WS_SRC.slice(at, WS_SRC.indexOf('\n}', at));
    assert.ok(body.includes(`${deliver}(`), `${wrapper} delivers locally via ${deliver}`);
    // Directly, or batched under a key (pushToUser: one ordered stream).
    assert.match(body, new RegExp(`wsBus\\.publish(\\('${kind}'|Batched\\('[^']+', '${kind}')`),
      `${wrapper} publishes as '${kind}'`);
  }
});

test('the bus handler routes into the LOCAL half, never the publisher', () => {
  const at = WS_SRC.indexOf('function _onBusMessage(');
  const body = WS_SRC.slice(at, WS_SRC.indexOf('\nfunction attach(', at));
  for (const local of ['deliverGlobal', 'deliverToRoom', 'deliverGlobalScoped',
    'deliverToAdmins', 'deliverToUser']) {
    assert.ok(body.includes(`${local}(`), `routes to ${local}`);
  }
  // The loop this prevents: a remote event that re-entered broadcastGlobal
  // would publish itself straight back out, and every instance would answer
  // every other one forever.
  assert.doesNotMatch(body, /wsBus\.publish/, 'a bus message is never re-published');
  assert.doesNotMatch(body, /\bbroadcast(Global|ToAdmins|GlobalScoped)?\(/,
    'and never re-enters a publishing wrapper');
});

test('excludeWs is not published — it names a socket in one process', () => {
  const at = WS_SRC.indexOf('function broadcast(appId');
  const body = WS_SRC.slice(at, WS_SRC.indexOf('\n}', at));
  assert.match(body, /wsBus\.publish\('room', \{ appId \}, data\)/,
    'the room publish carries appId and data only');
});

test('the client answers the oversize nudge with its existing recovery path', () => {
  const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(APP, /case 'resync_hint':\s*\n\s*App\._resyncFromHint\(\);/,
    'resync_hint reuses resyncCurrentView, the same repair a dropped socket runs');
});

// #6791: several nudges in a row are one sweep. A burst of writes over the
// NOTIFY budget sends a hint apiece, and each used to run the whole catch-up.
function hintHarness() {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const slice = (sig) => {
    const start = SRC.indexOf(`\n  ${sig}`);
    assert.ok(start >= 0, `${sig} is defined`);
    const end = SRC.indexOf('\n  },', start);
    return SRC.slice(start + 1, end + 5);
  };
  const timers = [];
  const sweeps = [];
  let now = 1_000_000;
  const sandbox = {
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { const t = timers[id - 1]; if (t) t.cleared = true; },
    Date: { now: () => now },
    window: {
      dispatchEvent: () => {},
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`var App = {\n${
    [
      '_lastResyncAt: 0,',
      'RESYNC_SETTLE_MS: 5000,',
      '_resyncHintTimer: null,',
      'currentApp: null,',
      '_isScreenVisible: function () { return false; },',
      '_syncViewer: function () {},',
      'loadVersion: function () {},',
      slice('_resyncFromHint() {'),
      slice('resyncCurrentView() {'),
    ].join('\n')
  }\n};\nglobalThis.__App = App;`, sandbox);
  // Count the sweeps from outside rather than in the source under test.
  const App = sandbox.__App;
  const realResync = App.resyncCurrentView;
  App.resyncCurrentView = function resyncCurrentView() {
    sweeps.push(Date.now());
    return realResync.call(App);
  };
  return {
    App, timers, sweeps,
    advance: (ms) => { now += ms; },
    runDue: () => timers.splice(0).filter((t) => !t.cleared).forEach((t) => t.fn()),
  };
}

test('#6791: several resync hints in a row are one sweep, at the settle gap', () => {
  const h = hintHarness();
  h.App._resyncFromHint();
  assert.equal(h.sweeps.length, 1, 'the first, well past the gap, sweeps at once');
  h.advance(1000);
  h.App._resyncFromHint();
  h.App._resyncFromHint();
  h.App._resyncFromHint();
  assert.equal(h.sweeps.length, 1, 'hints inside the gap sweep nothing yet');
  assert.equal(h.timers.length, 1, 'and share one trailing timer');
  assert.equal(h.timers[0].ms, 4000, 'the rest of the 5 s gap');
  h.runDue();
  assert.equal(h.sweeps.length, 2, 'one sweep for all of them');
  assert.equal(h.App._resyncHintTimer, null, 'and nothing left waiting');
});

test('#6791: a reconnect sweep absorbs a waiting hint', () => {
  const h = hintHarness();
  h.advance(10000);
  h.App._resyncFromHint();
  h.advance(1000);
  h.App._resyncFromHint();
  assert.equal(h.timers.length, 1, 'one waiting');
  h.App.resyncCurrentView();
  assert.equal(h.timers[0].cleared, true, 'the reconnect sweep clears it');
  h.runDue();
  assert.equal(h.sweeps.length, 2, 'the reconnect\'s own sweep, and no second one');
});

test('the payload budget sits under the NOTIFY hard cap', () => {
  // 8000 is the server's limit and it REJECTS anything larger, so the
  // envelope's own bytes have to come out of the budget rather than out of
  // luck.
  assert.ok(bus.MAX_PAYLOAD_BYTES < 8000, 'leaves room for the envelope');
});

// ── The SEND side ─────────────────────────────────────────────────────

function fakePool() {
  const calls = [];
  return {
    calls,
    query: (sql, params) => { calls.push({ sql, params }); return Promise.resolve({ rows: [] }); },
  };
}

test('publish sends the payload through pg_notify, stamped with this instance', () => {
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  bus.publish('global', null, { type: 'app_status', slug: 'demo' });

  assert.equal(pool.calls.length, 1);
  assert.match(pool.calls[0].sql, /pg_notify/);
  assert.equal(pool.calls[0].params[0], bus.CHANNEL);
  const env = JSON.parse(pool.calls[0].params[1]);
  assert.equal(env.i, bus.INSTANCE_ID, 'so the emitter can drop its own echo');
  assert.equal(env.k, 'global');
  assert.deepEqual(env.d, { type: 'app_status', slug: 'demo' });
  assert.ok(!env.o, 'not flagged oversize');
});

test('an oversize payload becomes a NUDGE, and the payload is not sent', () => {
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  // A cc_progress frame or a long chat body genuinely reaches this size.
  const huge = { type: 'session_event', event: 'cc_progress', blob: 'x'.repeat(9000) };
  bus.publish('global', null, huge);

  const env = JSON.parse(pool.calls[0].params[1]);
  assert.equal(env.o, 1, 'flagged as oversize');
  assert.equal(env.d, undefined, 'and carries no payload at all');
  assert.ok(Buffer.byteLength(pool.calls[0].params[1], 'utf8') < 8000,
    'what is actually sent fits the NOTIFY cap — the whole point of the nudge');
});

test('routing survives the downgrade, so the nudge reaches the right audience', () => {
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  bus.publish('user', { userId: 42 }, { type: 'mention', body: 'y'.repeat(9000) });
  const env = JSON.parse(pool.calls[0].params[1]);
  assert.equal(env.o, 1);
  assert.deepEqual(env.r, { userId: 42 },
    'an oversize mention still nudges that user, not everybody');
});

test('publish is a no-op with no pool, and never throws', () => {
  bus.start({ pool: null, connectionString: null, onMessage: () => {} });
  assert.doesNotThrow(() => bus.publish('global', null, { type: 'x' }));
  // A payload that cannot be serialised is dropped rather than thrown:
  // a broadcast that already reached this pod's sockets has done its job.
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  const cyclic = {}; cyclic.self = cyclic;
  assert.doesNotThrow(() => bus.publish('global', null, cyclic));
  assert.equal(pool.calls.length, 0, 'nothing published');
});

// ── #4318: batches, hellos, and skipping NOTIFY when alone ───────────

test('a batch envelope is replayed item by item, in order', () => {
  const seen = collect();
  notify({ i: 'other', k: 'batch', b: [
    { k: 'session', r: { sessionId: 5 }, d: { type: 'session_event', text: 'a' } },
    { k: 'session', r: { sessionId: 5 }, o: 1 },
    { k: 'session', r: { sessionId: 5 }, d: { type: 'session_event', text: 'c' } },
  ] });
  assert.deepEqual(seen.map((m) => [m.kind, m.routing.sessionId, m.data && m.data.text, m.oversize]), [
    ['session', 5, 'a', false],
    ['session', 5, undefined, true],
    ['session', 5, 'c', false],
  ]);
});

test('a hello is not an event, but it proves a peer exists', () => {
  const seen = collect();
  bus._peers.lastPeerAt = -Infinity;
  notify({ i: 'other', k: 'hello' });
  assert.equal(seen.length, 0, 'nothing for the sockets');
  assert.ok(Date.now() - bus._peers.lastPeerAt < 1000, 'the peer is remembered');
});

test('alone needs a settled listener, no peer heard, and a fresh look that found none', () => {
  const now = 1_000_000;
  const alone = { listenerSince: now - bus.PEER_TTL_MS, lastPeerAt: -Infinity, pollAt: now - 1000, pollAlone: true };
  assert.equal(bus._isAlone(alone, now), true);
  assert.equal(bus._isAlone({ ...alone, listenerSince: 0 }, now), false, 'not listening: cannot know');
  assert.equal(bus._isAlone({ ...alone, listenerSince: now - 1000 }, now), false, 'just (re)subscribed');
  assert.equal(bus._isAlone({ ...alone, lastPeerAt: now - 5000 }, now), false, 'a peer said hello');
  assert.equal(bus._isAlone({ ...alone, pollAlone: false }, now), false, 'pg_stat_activity saw a listener');
  assert.equal(bus._isAlone({ ...alone, pollAt: now - bus.PEER_POLL_MS * 3 }, now), false, 'the look is stale');
});

function withPeers(state, run) {
  const saved = { ...bus._peers };
  Object.assign(bus._peers, state);
  try { return run(); } finally { Object.assign(bus._peers, saved); }
}

test('an instance that knows it is alone sends no NOTIFY at all', () => {
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  const now = Date.now();
  withPeers({ listenerSince: now - bus.PEER_TTL_MS - 1, lastPeerAt: -Infinity, pollAt: now, pollAlone: true }, () => {
    bus.publish('global', null, { type: 'app_status' });
    bus.publishBatched('session:1', 'session', { sessionId: 1 }, { type: 'session_event' });
  });
  assert.equal(pool.calls.length, 0);
  // …and one that is not sure publishes exactly as before.
  withPeers({ listenerSince: now - bus.PEER_TTL_MS - 1, lastPeerAt: now, pollAt: now, pollAlone: true }, () => {
    bus.publish('global', null, { type: 'app_status' });
  });
  assert.equal(pool.calls.length, 1);
});

test('publishBatched sends the first event at once and batches the rest of its window', async () => {
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  for (let i = 0; i < 10; i++) bus.publishBatched('session:77', 'session', { sessionId: 77 }, { n: i });
  assert.equal(pool.calls.length, 1, 'the first goes out with no delay');
  const first = JSON.parse(pool.calls[0].params[1]);
  assert.equal(first.k, 'session', 'a lone event is an ordinary envelope');
  assert.deepEqual(first.d, { n: 0 });
  await new Promise((r) => setTimeout(r, bus.BATCH_WINDOW_MS + 50));
  assert.equal(pool.calls.length, 2, 'the other nine share one NOTIFY');
  assert.deepEqual(JSON.parse(pool.calls[1].params[1]).b.map((item) => item.d.n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const call of pool.calls) assert.ok(Buffer.byteLength(call.params[1], 'utf8') < 8000);
});

test('a session that goes quiet after a timed flush leaves no batch queue behind', async () => {
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  const key = `session:quiet-${Math.random()}`;
  for (let i = 0; i < 3; i++) bus.publishBatched(key, 'session', { sessionId: 5 }, { n: i });
  await new Promise((r) => setTimeout(r, bus.BATCH_WINDOW_MS + 50));
  assert.equal(pool.calls.length, 2, 'the first at once, the other two on the timer');
  assert.ok(bus._batches.has(key), 'kept for one more window after the timed flush');
  await new Promise((r) => setTimeout(r, bus.BATCH_WINDOW_MS + 50));
  assert.equal(bus._batches.has(key), false, 'forgotten once a window passes with nothing new');
});

test('a batch never outgrows the NOTIFY budget, and an oversize item still nudges', () => {
  const pool = fakePool();
  bus.start({ pool, connectionString: null, onMessage: () => {} });
  const key = `session:${Math.random()}`;
  bus.publishBatched(key, 'session', { sessionId: 9 }, { n: 0 });
  for (let i = 1; i <= 6; i++) bus.publishBatched(key, 'session', { sessionId: 9 }, { n: i, pad: 'x'.repeat(2000) });
  bus.publishBatched(key, 'session', { sessionId: 9 }, { n: 7, pad: 'y'.repeat(9000) });
  bus.flushBatches();
  for (const call of pool.calls) assert.ok(Buffer.byteLength(call.params[1], 'utf8') < 8000);
  const items = pool.calls.flatMap((call) => {
    const env = JSON.parse(call.params[1]);
    return env.k === 'batch' ? env.b : [env];
  });
  assert.deepEqual(items.map((item) => (item.o ? 'nudge' : item.d.n)), [0, 1, 2, 3, 4, 5, 6, 'nudge']);
  assert.deepEqual(items[7].r, { sessionId: 9 }, 'the nudge keeps its audience');
});

// A workflow machine's push (src/workflow/platform.ts publishPushes) is
// published inside its transition's transaction from no instance at all:
// every instance relays it, the one whose slot decided included, and none
// counts it as a peer.
test('a workflow push is delivered by every instance, its decider included, and proves no peer', () => {
  const seen = collect();
  bus._peers.lastPeerAt = -Infinity;
  bus._handleNotification({ channel: bus.CHANNEL, payload: bus.workflowBody('room', { appId: 7 }, { type: 'chat', id: 1 }) });
  assert.deepEqual(seen, [{ kind: 'room', routing: { appId: 7 }, data: { type: 'chat', id: 1 }, oversize: false, fromWorkflow: true }]);
  assert.equal(bus._peers.lastPeerAt, -Infinity, 'not a peer');
});

test('a workflow push over the NOTIFY budget becomes the same nudge, to the same audience', () => {
  const small = JSON.parse(bus.workflowBody('scoped', { appId: 3, appSlug: 'x' }, { type: 'vote_update' }));
  assert.deepEqual(small, { i: bus.WORKFLOW_SENDER, k: 'scoped', r: { appId: 3, appSlug: 'x' }, d: { type: 'vote_update' } });
  const big = bus.workflowBody('scoped', { appId: 3, appSlug: 'x' }, { type: 'vote_update', pad: 'z'.repeat(9000) });
  assert.ok(Buffer.byteLength(big, 'utf8') < 8000);
  assert.deepEqual(JSON.parse(big), { i: bus.WORKFLOW_SENDER, k: 'scoped', r: { appId: 3, appSlug: 'x' }, o: 1 });
});

// ── standings_update: a public global fact over a real events socket ───
//
// Real sockets against ws.attach, pool stubbed via require.cache — the same
// harness as tests/platform-version-push.test.js.

const SESSION = 'standings-live-session';
const eventsPool = {
  async query(sql, params = []) {
    if (/FROM jsonb_to_recordset/.test(sql)) {
      return { rows: JSON.parse(params[0]).map((d) => ({
        n: d.n, authenticated: d.token === SESSION, allowed: true, username: 'evan', is_admin: true,
      })) };
    }
    if (/SELECT id FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0] }] };
    if (/FROM sessions s JOIN users u/.test(sql)) {
      if (params[0] !== SESSION) return { rows: [] };
      return {
        rows: [{
          user_id: 1, username: 'evan', is_admin: true,
          expires_at: new Date(Date.now() + 3600e3).toISOString(),
        }],
      };
    }
    return { rows: [] };
  },
};
const poolPath = require.resolve('../src/db/pool');
require.cache[poolPath] = {
  id: poolPath, filename: poolPath, loaded: true,
  exports: { getPool: () => eventsPool },
};
const wsSvc = require('../src/services/ws');

let liveServer = null;
let livePort = 0;
const openSockets = [];

async function ensureEventsServer() {
  if (liveServer) return;
  liveServer = http.createServer();
  wsSvc.attach(liveServer, { jwtSecret: 'test-secret' });
  await new Promise((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
  livePort = liveServer.address().port;
}

test.after(async () => {
  for (const sock of openSockets) sock.terminate();
  if (liveServer) await new Promise((resolve) => liveServer.close(resolve));
});

async function openEvents() {
  await ensureEventsServer();
  const sock = new WebSocket(`ws://127.0.0.1:${livePort}/ws/events`, {
    headers: { cookie: `session=${SESSION}` },
  });
  openSockets.push(sock);
  sock.received = [];
  sock.on('message', (raw) => { sock.received.push(JSON.parse(String(raw))); });
  await new Promise((resolve, reject) => {
    sock.on('open', resolve);
    sock.on('error', reject);
    sock.on('unexpected-response', (_req, res) => reject(new Error(`handshake rejected with ${res.statusCode}`)));
  });
  // Wait for the handshake platform_version so later frames are ours.
  const started = Date.now();
  while (!sock.received.some((m) => m.type === 'platform_version')) {
    if (Date.now() - started > 2000) throw new Error('no handshake frame');
    await new Promise((r) => setTimeout(r, 10));
  }
  sock.received.length = 0;
  return sock;
}

const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

async function withPublished(run) {
  const real = bus.publish;
  const published = [];
  bus.publish = (kind, routing, data) => { published.push([kind, routing, data]); };
  try {
    return await run(published);
  } finally {
    bus.publish = real;
  }
}

test('pushStandingsUpdate is exported, delivered locally and published globally', async () => {
  assert.equal(typeof wsSvc.pushStandingsUpdate, 'function');
  const sock = await openEvents();
  await withPublished(async (published) => {
    wsSvc.pushStandingsUpdate();
    assert.deepEqual(published, [['global', null, { type: 'standings_update' }]],
      'published as one global fact, with no event id');
    await settle();
    assert.deepEqual(sock.received, [{ type: 'standings_update' }],
      'delivered locally to an open events socket');
  });
  sock.received.length = 0;
  await withPublished(async (published) => {
    wsSvc.broadcastGlobal({ type: 'standings_update', userId: 42, secret: 'nope' });
    assert.equal(published.length, 1);
    await settle();
    assert.deepEqual(sock.received, [{ type: 'standings_update' }],
      'deliverGlobal projects the payload to exactly the type');
  });
  sock.received.length = 0;
});

test('a remote standings_update bus message reaches local clients, sanitized', async () => {
  const sock = await openEvents();
  wsSvc._onBusMessage({
    kind: 'global', routing: null, data: { type: 'standings_update', secret: 'nope' }, oversize: false,
  });
  await settle();
  assert.deepEqual(sock.received, [{ type: 'standings_update' }]);
  sock.received.length = 0;
});

test('unknown global types stay dropped by broadcastGlobal and deliverGlobal', async () => {
  const sock = await openEvents();
  await withPublished(async (published) => {
    wsSvc.broadcastGlobal({ type: 'definitely_unknown_global', x: 1 });
    assert.equal(published.length, 0, 'nothing published');
    wsSvc._onBusMessage({
      kind: 'global', routing: null, data: { type: 'definitely_unknown_global' }, oversize: false,
    });
    await settle();
    assert.deepEqual(sock.received, [], 'nothing delivered to the socket');
  });
});
