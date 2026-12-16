'use strict';
// #6964: "the leaderboard takes about 10 minutes to reflect new points".
//
// A scheduled scoring pass rebuilds the standings in the pass that wrote
// credits (runOnce), but the on-the-spot doors (a join, a vote, a report, an
// app's heartbeat), the zkPassport completion and the partner API write the
// ledger directly, and their points waited for the schedule's next standings
// check. Each of them now asks challenge-scorer.js refreshStandingsSoon,
// which queues one bounded, lock-guarded maybeAggregate a moment later.
//
// This file pins the queue, its bounds and the doors against scripted pools;
// tests/challenge-scoring.test.js already pins maybeAggregate itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The scorer's lock lives on the process's lock connection; its stand-in asks
// the fake pool whether it is held (as tests/challenge-on-the-spot.test.js).
{
  const locksPath = require.resolve('../src/db/session-locks');
  const { BUSY } = require(locksPath);
  require.cache[locksPath] = { id: locksPath, filename: locksPath, loaded: true, exports: {
    BUSY,
    ifSessionLockFree: async (pool, key, fn) => {
      const { rows: [r] } = await pool.query('SELECT pg_try_advisory_lock($1, $2) AS acquired', key);
      if (!r || r.acquired !== true) return BUSY;
      try { return await fn(); } finally { await pool.query('SELECT pg_advisory_unlock($1, $2)', key); }
    },
  } };
}
const scorer = require('../src/services/topochain/challenge-scorer');
const { CHALLENGE_SCORER_LOCK } = require('../src/services/advisory-locks');

// Stand-ins for the live broadcast: announceStandings calls this, and the
// tests count how often a rebuild announces itself.
const pushed = { count: 0 };
const wsPath = require.resolve('../src/services/ws');
require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: {
  pushStandingsUpdate: () => { pushed.count += 1; },
} };

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const ON = { challengeScorer: { intervalMinutes: 10, aggregateHours: 6 } };

// A pool whose latest snapshot is ten minutes old and whose ledger has a
// credit newer than it, so maybeAggregate rebuilds in place.
function standingsPool({ locked = false, newer = true } = {}) {
  const pool = { seen: [], locks: [], unlocks: [] };
  pool.query = async (sql, params) => {
    pool.seen.push(sql);
    if (sql.includes('pg_try_advisory_lock')) { pool.locks.push(params); return { rows: [{ acquired: !locked }] }; }
    if (sql.includes('pg_advisory_unlock')) { pool.unlocks.push(params); return { rows: [] }; }
    if (sql === scorer.LAST_AGGREGATE_SQL) {
      const at = new Date(Date.now() - 10 * 60_000);
      return { rows: [{ at, fresh: at }] };
    }
    if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
    if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead: false }] };
    return { rows: [] }; // the snapshot builder's event list: none to sweep
  };
  return pool;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a credit queues one refresh, and a burst of credits shares it', (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  const pool = standingsPool();
  assert.equal(scorer.refreshStandingsSoon(pool, ON), true);
  assert.equal(scorer.refreshStandingsSoon(pool, ON), false, 'already queued: that refresh counts this credit too');
  assert.equal(scorer.refreshStandingsSoon(pool, ON), false);
  assert.equal(pool.seen.length, 0, 'nothing is read on the request itself');
});

test('it is off where the schedule or the standings check is off, and on a config without the block', (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  const pool = standingsPool();
  assert.equal(scorer.refreshStandingsSoon(pool, {}), false);
  assert.equal(scorer.refreshStandingsSoon(pool, null), false);
  assert.equal(scorer.refreshStandingsSoon(pool, { challengeScorer: { intervalMinutes: 0 } }), false);
  assert.equal(scorer.refreshStandingsSoon(pool, { challengeScorer: { intervalMinutes: 10, aggregateHours: 0 } }), false);
  assert.equal(scorer.refreshStandingsSoon(null, ON), false);
});

test('the refresh rebuilds in place under the scorer\'s lock, and the next one waits the gap', async (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  const pool = standingsPool();
  assert.equal(scorer.refreshStandingsSoon(pool, ON, { delayMs: 0 }), true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const out = await scorer.standingsRefresh.running;
  assert.deepEqual(out, { events: 0, refreshed: true }, 'the same in-place rebuild as the schedule\'s check');
  assert.deepEqual(pool.locks, [[CHALLENGE_SCORER_LOCK, 0]], 'the lock the tick rebuilds under');
  assert.deepEqual(pool.unlocks, [[CHALLENGE_SCORER_LOCK, 0]], 'and given back');
  assert.ok(pool.seen.includes(scorer.LEDGER_NEWER_SQL), 'it asks whether the ledger is ahead first');
  assert.ok(scorer.standingsRefresh.lastAt > 0);

  // The next credit is queued no sooner than the gap after the last rebuild,
  // whatever delay it asks for.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = pool.locks.length;
  assert.equal(scorer.refreshStandingsSoon(pool, ON, { delayMs: 0, now: scorer.standingsRefresh.lastAt }), true);
  t.mock.timers.tick(scorer.STANDINGS_REFRESH_MIN_GAP_MS - 1);
  await tick();
  assert.equal(pool.locks.length, before, 'not before the gap');
  t.mock.timers.tick(1);
  await scorer.standingsRefresh.running;
  assert.equal(pool.locks.length, before + 1, 'and then once');
});

test('nothing newer in the ledger costs a read and no rebuild', async (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  const pool = standingsPool({ newer: false });
  assert.equal(await scorer.refreshStandingsNow(pool, ON), null);
  assert.ok(pool.seen.includes(scorer.LEDGER_AHEAD_SQL));
});

test('a held lock retries a few times, then leaves it to the schedule', async (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  const pool = standingsPool({ locked: true });
  for (let i = 0; i < scorer.STANDINGS_REFRESH_BUSY_RETRIES; i += 1) {
    assert.deepEqual(await scorer.refreshStandingsNow(pool, ON), { busy: true });
    assert.ok(scorer.standingsRefresh.timer, `retry ${i + 1} is queued`);
    clearTimeout(scorer.standingsRefresh.timer);
    scorer.standingsRefresh.timer = null;
  }
  assert.deepEqual(await scorer.refreshStandingsNow(pool, ON), { busy: true });
  assert.equal(scorer.standingsRefresh.timer, null, 'no retry after the last one');
  assert.equal(pool.unlocks.length, 0, 'a lock it never took is not released');
  assert.equal(pool.seen.includes(scorer.LAST_AGGREGATE_SQL), false, 'and nothing is read without it');
});

test('a failure is logged, never thrown', async (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  const pool = standingsPool();
  const query = pool.query;
  pool.query = async (sql, params) => {
    if (sql === scorer.LAST_AGGREGATE_SQL) throw new Error('connection reset');
    return query(sql, params);
  };
  assert.equal(await scorer.refreshStandingsNow(pool, ON), null);
  assert.deepEqual(pool.unlocks, [[CHALLENGE_SCORER_LOCK, 0]], 'the lock is still given back');
});

// A pool whose snapshot builder sweeps one event (a skip record is enough to
// make `events` non-empty), so a rebuild announces itself.
function rebuildingPool() {
  const pool = standingsPool();
  const query = pool.query;
  pool.query = async (sql, params) => {
    if (sql.includes('FROM season_events se')) {
      return { rows: [{ id: 1, name: 'Season 1', is_active: false, season_is_active: false }] };
    }
    return query(sql, params);
  };
  return pool;
}

test('a rebuild that swept events announces the new standings once', async (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  pushed.count = 0;
  const pool = rebuildingPool();
  assert.deepEqual(await scorer.refreshStandingsNow(pool, ON), { events: 1, refreshed: true });
  assert.equal(pushed.count, 1, 'one standings_update broadcast');
});

test('a no-op, a held lock or a failed rebuild announces nothing', async (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  pushed.count = 0;
  const stale = rebuildingPool();
  stale.query = (query) => async (sql, params) => {
    if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer: false }] };
    if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead: false }] };
    return query(sql, params);
  };
  assert.equal(await scorer.refreshStandingsNow(stale, ON), null);
  assert.equal(pushed.count, 0, 'the ledger is not ahead: no rebuild, no broadcast');

  const locked = rebuildingPool();
  const query = locked.query;
  locked.query = async (sql, params) => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: false }] };
    return query(sql, params);
  };
  for (let i = 0; i < scorer.STANDINGS_REFRESH_BUSY_RETRIES; i += 1) {
    const out = await scorer.refreshStandingsNow(locked, ON);
    assert.deepEqual(out, { busy: true });
    if (scorer.standingsRefresh.timer) {
      clearTimeout(scorer.standingsRefresh.timer);
      scorer.standingsRefresh.timer = null;
    }
  }
  assert.equal(pushed.count, 0, 'the lock was busy: no broadcast');

  const failing = rebuildingPool();
  const failingQuery = failing.query;
  failing.query = async (sql, params) => {
    if (sql.includes('FROM season_events se')) throw new Error('snapshot build failed');
    return failingQuery(sql, params);
  };
  assert.equal(await scorer.refreshStandingsNow(failing, ON), null);
  assert.equal(pushed.count, 0, 'a failed rebuild announces nothing');
});

test('a burst of queued refreshes announces once', async (t) => {
  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  pushed.count = 0;
  const pool = rebuildingPool();
  assert.equal(scorer.refreshStandingsSoon(pool, ON, { delayMs: 0 }), true);
  assert.equal(scorer.refreshStandingsSoon(pool, ON), false);
  assert.equal(scorer.refreshStandingsSoon(pool, ON), false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const out = await scorer.standingsRefresh.running;
  assert.deepEqual(out, { events: 1, refreshed: true });
  assert.equal(pushed.count, 1, 'the coalesced burst costs one broadcast');
});

test('every ledger writer outside a scheduled pass asks for the standings after it writes', () => {
  const src = read('src/services/topochain/challenge-scorer.js');
  const scoreOn = src.slice(src.indexOf('async function scoreOn('), src.indexOf('const scoreOnJoin'));
  assert.match(scoreOn, /summary\.credits > 0\) refreshStandingsSoon\(pool, config\)/,
    'an on-the-spot pass that wrote credits');

  const mobile = read('src/routes/topochain/mobile.js');
  const zk = mobile.slice(mobile.indexOf("'zkpassport', $8"), mobile.indexOf('leaderboard_refreshed: false,\n            already_recorded: false'));
  assert.ok(zk.indexOf("await client.query('COMMIT')") > 0);
  assert.ok(zk.indexOf('refreshStandingsSoon(pool, config)') > zk.indexOf("await client.query('COMMIT')"),
    'the zkPassport completion, after its commit');

  const partner = read('src/routes/topochain/partner.js');
  const insert = partner.indexOf('INSERT INTO user_activities');
  assert.ok(insert > 0);
  assert.ok(partner.indexOf('refreshStandingsSoon(pool, config)', insert) > insert, 'the partner API, after its insert');
});
