'use strict';

// The workflow runtime's wake-up listener reconnects by itself when its
// connection is lost. Stopping it must cancel the reconnect it scheduled and
// wait for one already under way: otherwise it opens a connection to a pool
// its caller has closed ("Cannot use a pool after calling end on the pool"),
// which is how the governance routes check failed once in a while.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Signals } = require('../src/workflow/kernel/stream.ts');

const log = { info() {}, warn() {}, error() {} };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeClient() {
  const listeners = new Map();
  const state = { queries: [], releases: 0 };
  return {
    state,
    on(event, fn) { listeners.set(event, fn); },
    removeListener(event, fn) { if (listeners.get(event) === fn) listeners.delete(event); },
    async query(sql) { state.queries.push(String(sql)); },
    release() { state.releases += 1; },
    // What pg does to an idle connection whose server went away.
    emit(event, payload) { listeners.get(event)?.(payload); },
  };
}

// A pool whose connect() resolves only when the test says so.
function controlledPool() {
  const waiting = [];
  const pool = {
    connects: 0,
    connect() {
      pool.connects += 1;
      return new Promise((resolve) => waiting.push(resolve));
    },
    resolveNext() {
      assert.ok(waiting.length, 'a connect() is waiting');
      const client = fakeClient();
      waiting.shift()(client);
      return client;
    },
  };
  return pool;
}

test('stop() during a connection attempt waits for it and gives its client back', async () => {
  const pool = controlledPool();
  const signals = new Signals(pool, log);
  const starting = signals.start();
  assert.equal(signals.listening, false);

  let stopped = false;
  const stopping = signals.stop().then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false, 'stop waits for the connection attempt');

  const client = pool.resolveNext();
  await Promise.all([starting, stopping]);
  assert.equal(client.state.releases, 1, 'the client stop overtook is given back');
  assert.ok(!client.state.queries.includes('LISTEN wf_events'), 'it never starts listening');
  assert.equal(signals.listening, false);
});

test('stop() cancels a reconnect it scheduled, and nothing connects afterwards', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pool = controlledPool();
  const signals = new Signals(pool, log);
  const starting = signals.start();
  const client = pool.resolveNext();
  await starting;
  assert.equal(signals.listening, true);

  // Count a reconnect the scheduled timer would start.
  let restarted = 0;
  const reconnect = signals.start.bind(signals);
  signals.start = () => { restarted += 1; return reconnect(); };

  client.emit('error', new Error('connection lost'));
  assert.equal(pool.connects, 1);

  await signals.stop();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(restarted, 0, 'the scheduled reconnect never runs after stop');
  assert.equal(pool.connects, 1, 'the reconnect timer did not connect after stop');
});

test('stop() during a reconnect it had scheduled waits for that connect too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pool = controlledPool();
  const signals = new Signals(pool, log);
  const starting = signals.start();
  const first = pool.resolveNext();
  await starting;

  first.emit('error', new Error('connection lost'));
  t.mock.timers.tick(1000);
  assert.equal(pool.connects, 2, 'the reconnect is under way');

  let stopped = false;
  const stopping = signals.stop().then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false, 'stop waits for the reconnect in flight');

  const second = pool.resolveNext();
  await stopping;
  assert.equal(second.state.releases, 1, 'the reconnected client is given back');
  assert.ok(!second.state.queries.includes('LISTEN wf_events'));
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(pool.connects, 2, 'and no further reconnect follows');
});
