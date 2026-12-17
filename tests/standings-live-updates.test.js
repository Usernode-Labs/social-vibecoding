// Real-time leaderboard updates (#7803): a rebuilt standings snapshot
// announces `standings_update`, the open Leaderboard screen re-reads only its
// active tab in place, and a 20-second fallback timer covers signed-out
// viewers and a closed live socket.
//
// Run with: node --test tests/standings-live-updates.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { englishPlatformI18n } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const LB_SRC = fs.readFileSync(
  path.join(root, 'frontend/src/features/leaderboard/leaderboard.js'), 'utf8');
const TOPO_SRC = fs.readFileSync(
  path.join(root, 'frontend/src/features/leaderboard/topochain-leaderboard.js'), 'utf8');

// ── Leaderboard screen: event dispatch and fallback timer ───────────────

function loadLeaderboard() {
  const timers = new Map();
  let nextTimer = 1;
  const calls = { challenges: [], standing: [], standings: [] };
  const topochainChallenges = {
    open: () => {},
    close: () => {},
    loadChallenges: (opts) => { calls.challenges.push(opts); },
  };
  const topochainLeaderboard = {
    open: () => {},
    close: () => {},
    loadLeaderboard: (opts) => { calls.standings.push(opts); },
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
    document: {
      hidden: false,
      getElementById: () => null,
      addEventListener: () => {},
    },
    TopochainChallenges: topochainChallenges,
    TopochainLeaderboard: topochainLeaderboard,
  };
  sandbox.window = {
    App: { eventsWs: { readyState: 0 } },
    TopochainChallenges: topochainChallenges,
    TopochainLeaderboard: topochainLeaderboard,
    MyStanding: {
      load: (opts) => { calls.standing.push(opts); },
    },
    Kudos: { Budget: { refresh: () => {} } },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  sandbox.window.window = sandbox.window;
  sandbox.window.document = sandbox.document;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = englishPlatformI18n();
  vm.createContext(sandbox);
  vm.runInContext(`${LB_SRC}\n;globalThis.__lb = Leaderboard;`, sandbox, { filename: 'leaderboard.js' });
  const Leaderboard = sandbox.__lb;
  const tick = () => {
    for (const [id, timer] of [...timers]) {
      if (timers.has(id)) timer.fn();
    }
  };
  return { Leaderboard, sandbox, timers, calls, tick };
}

test('open() starts a 20-second fallback re-check and close() clears it', () => {
  const { Leaderboard, timers } = loadLeaderboard();
  Leaderboard.open();
  assert.equal(timers.size, 1, 'one interval while open');
  const [timer] = [...timers.values()];
  assert.equal(timer.ms, 20_000, 'every 20 seconds');
  Leaderboard.close();
  assert.equal(timers.size, 0, 'no timer survives close');
  assert.equal(Leaderboard._liveTimer, null);
});

test('a tick skips when connected or hidden, and refreshes when the socket is missing or closed', () => {
  const { Leaderboard, sandbox, calls, tick } = loadLeaderboard();
  Leaderboard.open();
  Leaderboard.section = 'challenges';
  calls.challenges.length = 0;
  calls.standing.length = 0;

  sandbox.window.App.eventsWs.readyState = 1;
  tick();
  assert.equal(calls.challenges.length, 0, 'connected: the event itself refreshes');
  assert.equal(calls.standing.length, 0);

  sandbox.window.App.eventsWs.readyState = 3;
  sandbox.document.hidden = true;
  tick();
  assert.equal(calls.challenges.length, 0, 'hidden tab spends no requests');
  assert.equal(calls.standing.length, 0);

  sandbox.document.hidden = false;
  tick();
  assert.equal(calls.challenges.length, 1);
  assert.equal(calls.challenges[0].fresh, true, 'the challenge grid re-reads fresh');
  assert.equal(calls.standing.length, 1);
  assert.equal(calls.standing[0].quiet, true, 'the standing card re-reads quietly');

  sandbox.window.App.eventsWs = undefined;
  tick();
  assert.equal(calls.challenges.length, 2, 'no socket: the fallback still refreshes');
  assert.equal(calls.standing.length, 2);
  Leaderboard.close();
});

test('refreshOpenPane refreshes only the active tab and ignores kudos and history', () => {
  const { Leaderboard, sandbox, calls, tick } = loadLeaderboard();
  Leaderboard.open();
  calls.challenges.length = 0;
  calls.standing.length = 0;
  calls.standings.length = 0;

  Leaderboard.section = 'topochain';
  Leaderboard.refreshOpenPane();
  assert.equal(calls.standings.length, 1);
  assert.equal(calls.standings[0].quiet, true, 'quiet Standings re-read');
  assert.equal(calls.challenges.length, 0);
  assert.equal(calls.standing.length, 0);

  for (const section of ['kudos', 'challenge-history']) {
    Leaderboard.section = section;
    Leaderboard.refreshOpenPane();
    tick();
  }
  assert.equal(calls.standings.length, 1, 'kudos and history load nothing on a standings update');
  assert.equal(calls.challenges.length, 0);
  assert.equal(calls.standing.length, 0);

  Leaderboard.close();
  Leaderboard.section = 'challenges';
  Leaderboard.refreshOpenPane();
  assert.equal(calls.challenges.length, 0, 'a closed screen does nothing');
  assert.equal(calls.standing.length, 0);
  sandbox.document.hidden = false;
});

// ── Standings pane: quiet re-reads ───────────────────────────────────────

function loadStandings() {
  const store = {
    state: { mounted: false, body: null, drill: null },
    set(patch) { store.state = { ...store.state, ...patch }; },
    get: () => store.state,
    subscribe: () => () => {},
    setFlush: () => {},
  };
  const sandboxWindow = {};
  const sandboxDocument = { getElementById: () => null };
  sandboxWindow.document = sandboxDocument;
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  let TL;
  try {
    TL = new Function('window', 'document', 'module',
      `${TOPO_SRC}\nreturn TopochainLeaderboard;`)(sandboxWindow, sandboxDocument, undefined);
  } finally {
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
  TL._store = store;
  return { TL, store };
}

function boardPayload(points) {
  return {
    success: true,
    data: {
      event: { id: 1, name: 'Season 1', display_leaderboard: true, type: 'season' },
      leaderboard: [{ rank: 1, display_name: 'ada', total_points: points, is_viewer: false }],
    },
    meta: { page: 1, per_page: 25, total: 1, total_pages: 1 },
  };
}

test('a quiet loadLeaderboard keeps the rows on failure and replaces them on success', async () => {
  const { TL, store } = loadStandings();
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  try {
    TL._open = true;
    let fail = false;
    let points = 3500;
    TL.fetchJson = async () => (
      fail
        ? { status: 500, ok: false, data: { error: 'boom' } }
        : { status: 200, ok: true, data: boardPayload(points) }
    );

    await TL.loadLeaderboard();
    assert.equal(store.state.body.state, 'table');
    assert.equal(store.state.body.rows[0].points, '3,500');

    fail = true;
    await TL.loadLeaderboard({ quiet: true });
    assert.equal(TL._error, null, 'a failed quiet read sets no error');
    assert.equal(store.state.body.state, 'table', 'the existing table stays');
    assert.equal(store.state.body.rows[0].points, '3,500', 'with the same rows');

    fail = false;
    points = 4000;
    await TL.loadLeaderboard({ quiet: true });
    assert.equal(store.state.body.state, 'table');
    assert.equal(store.state.body.rows[0].points, '4,000', 'a successful quiet read replaces the rows in place');
    assert.equal(TL._data.leaderboard[0].total_points, 4000);
  } finally {
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
});

test('a quiet loadLeaderboard with no existing table still shows the normal loading and error states', async () => {
  const { TL, store } = loadStandings();
  const previous = globalThis.PlatformI18n;
  globalThis.PlatformI18n = englishPlatformI18n();
  try {
    TL._open = true;
    const bodies = [];
    const set = TL._store.set;
    TL._store.set = (patch) => { if ('body' in patch) bodies.push(patch.body.state); set(patch); };
    TL.fetchJson = async () => ({ status: 500, ok: false, data: { error: 'boom' } });
    await TL.loadLeaderboard({ quiet: true });
    assert.ok(bodies.includes('loading'), 'no table yet: the loading state still appears');
    assert.equal(store.state.body.state, 'error');
    assert.equal(TL._error, 'boom', 'and the error state is shown');
  } finally {
    if (previous === undefined) delete globalThis.PlatformI18n;
    else globalThis.PlatformI18n = previous;
  }
});
