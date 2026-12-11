'use strict';

// computeOwnStanding (services/topochain/standings.js, #2777) is the one-row
// answer /me/ranking uses instead of computeStandings(...).find(). It is a
// second copy of the §4.10 aggregate, so this suite holds it to the first on
// a real Postgres: for every user and every scope — ties on points, podium-
// excluded users (true and NULL), several snapshots per (user, event) with the
// latest not the highest, internal events, a user with no row — the rank,
// points, extra points, events, blocks and participant count must be exactly
// what computeStandings() produced.
//
// Mock pools cannot say anything about SQL semantics, which is the whole risk
// here. TEST_DATABASE_URL selects a local test database, like the other
// *-postgres tests; the suite skips when none is reachable.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, Pool } = require('pg');

const { computeStandings, computeOwnStanding, assignSharedRanks } = require('../src/services/topochain/standings');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@localhost:5432/postgres';

// Only the columns the two queries read. leaderboard_snapshots keeps the
// production UNIQUE (season_event_id, user_id, snapshot_at): the one-row query
// relies on it to make MAX(snapshot_at) name exactly one snapshot.
const DDL = `
  CREATE TABLE users (
    id BIGINT PRIMARY KEY,
    exclude_podium BOOLEAN,
    email TEXT, telegram TEXT, discord TEXT, display_name TEXT, username TEXT
  );
  CREATE TABLE season_events (
    id BIGINT PRIMARY KEY,
    season_id BIGINT NOT NULL,
    internal BOOLEAN NOT NULL DEFAULT FALSE,
    starts_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE leaderboard_snapshots (
    id BIGSERIAL PRIMARY KEY,
    season_event_id BIGINT NOT NULL REFERENCES season_events(id),
    user_id BIGINT NOT NULL REFERENCES users(id),
    total_points NUMERIC(15,2) NOT NULL DEFAULT 0,
    extra_points NUMERIC(15,2) NOT NULL DEFAULT 0,
    event_total_produced_blocks BIGINT NOT NULL DEFAULT 0,
    snapshot_at TIMESTAMPTZ NOT NULL,
    UNIQUE (season_event_id, user_id, snapshot_at)
  );
`;

// A small deterministic PRNG so a failure reproduces.
function rng(seed) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

async function seed(pool) {
  const rand = rng(2777);
  const users = [];
  for (let id = 1; id <= 60; id += 1) {
    // Every seventh user is podium-excluded, every eleventh has NULL.
    const exclude = id % 7 === 0 ? true : id % 11 === 0 ? null : false;
    users.push(`(${id}, ${exclude === null ? 'NULL' : exclude}, 'u${id}')`);
  }
  // User 61 exists but never appears in a snapshot.
  users.push('(61, FALSE, \'u61\')');
  await pool.query(`INSERT INTO users (id, exclude_podium, username) VALUES ${users.join(',')}`);

  const events = [
    [1, 1, false], [2, 1, false], [3, 1, true], // season 1, one internal
    [4, 2, false], [5, 2, false],               // season 2
    [6, 3, true],                               // season 3: internal only
  ];
  await pool.query(
    `INSERT INTO season_events (id, season_id, internal, starts_at)
     VALUES ${events.map(([id, s, internal]) => `(${id}, ${s}, ${internal}, NOW() - INTERVAL '${id} days')`).join(',')}`,
  );

  const rows = [];
  for (const [eventId] of events) {
    for (let user = 1; user <= 60; user += 1) {
      if (rand() < 0.3) continue; // not everyone takes part in every event
      const snapshots = 1 + Math.floor(rand() * 4);
      for (let k = 0; k < snapshots; k += 1) {
        // Points drawn from a handful of values so ties are common, and the
        // LATEST snapshot is not necessarily the largest.
        const points = [0, 10, 25, 25, 40, 100][Math.floor(rand() * 6)];
        const extra = Math.floor(rand() * 5);
        const blocks = Math.floor(rand() * 9);
        rows.push(`(${eventId}, ${user}, ${points}, ${extra}, ${blocks}, NOW() - INTERVAL '${k} hours')`);
      }
    }
  }
  await pool.query(
    `INSERT INTO leaderboard_snapshots
       (season_event_id, user_id, total_points, extra_points, event_total_produced_blocks, snapshot_at)
     VALUES ${rows.join(',')}`,
  );
}

// #6964: the standings as of the scope's previous history point, worked out
// here in plain JS from the raw rows: the newest snapshot_at below the scope's
// newest is the point, each (user, event)'s latest snapshot at or before it is
// what counted then, and the rank rule is the shared one. Map of user -> rank.
async function previousRanks(pool, seasonId) {
  const { rows } = await pool.query(
    `SELECT ls.user_id, ls.season_event_id, ls.total_points, ls.snapshot_at, u.exclude_podium
       FROM leaderboard_snapshots ls
       JOIN season_events se ON se.id = ls.season_event_id
       JOIN users u ON u.id = ls.user_id
      WHERE se.internal = FALSE AND ($1::bigint IS NULL OR se.season_id = $1)`,
    [seasonId],
  );
  const at = (r) => new Date(r.snapshot_at).getTime();
  const times = [...new Set(rows.map(at))].sort((a, b) => b - a);
  if (times.length < 2) return new Map();
  const cut = times[1];
  const latest = new Map();
  for (const r of rows) {
    if (at(r) > cut) continue;
    const key = `${r.season_event_id}:${r.user_id}`;
    if (!latest.has(key) || at(latest.get(key)) < at(r)) latest.set(key, r);
  }
  const totals = new Map();
  for (const r of latest.values()) {
    const id = Number(r.user_id);
    const row = totals.get(id) || { user_id: id, total_points: 0, is_non_podium: !!r.exclude_podium };
    row.total_points += Number(r.total_points);
    totals.set(id, row);
  }
  const ordered = [...totals.values()].sort((a, b) => b.total_points - a.total_points || a.user_id - b.user_id);
  return new Map(assignSharedRanks(ordered).map((r) => [r.user_id, r.rank]));
}

test('computeOwnStanding matches computeStandings for every user and scope', async (t) => {
  const admin = new Client({ connectionString: DSN });
  try {
    await admin.connect();
  } catch (error) {
    await admin.end().catch(() => {});
    return t.skip(`no postgres reachable at ${DSN}: ${error.message || error.code || error}`);
  }
  const schema = `own_standing_${process.pid}_${Date.now()}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: DSN, options: `-c search_path=${schema}`, max: 4 });
  try {
    await pool.query(DDL);
    await seed(pool);

    let sawNext = false;
    let sawExcludedNext = false;
    let sawUp = false;
    let sawDown = false;
    let sawNoPrevious = false;
    for (const seasonId of [null, 1, 2, 3]) {
      const standings = await computeStandings(pool, { seasonId });
      const before = await previousRanks(pool, seasonId);
      if (seasonId === 1 || seasonId === null) {
        assert.ok(standings.some((s) => s.is_non_podium), 'the fixture exercises podium exclusion');
        const byPoints = new Map();
        for (const s of standings) byPoints.set(s.total_points, (byPoints.get(s.total_points) || 0) + 1);
        assert.ok([...byPoints.values()].some((n) => n > 1), 'the fixture exercises ties');
      }
      for (let userId = 1; userId <= 61; userId += 1) {
        const { own, totalParticipants, next, previousRank } = await computeOwnStanding(pool, { seasonId, userId });
        const expected = standings.find((s) => s.user_id === userId) || null;
        const label = `season ${seasonId}, user ${userId}`;
        assert.equal(totalParticipants, standings.length, `${label}: participants`);
        if (!expected) {
          assert.equal(own, null, `${label}: no row`);
          assert.equal(next, null, `${label}: no row, no place ahead`);
          assert.equal(previousRank, null, `${label}: no row, no earlier place`);
          continue;
        }
        const was = before.has(userId) ? before.get(userId) : null;
        assert.equal(previousRank, was, `${label}: rank at the previous history point`);
        if (was == null) sawNoPrevious = true;
        else if (was < expected.rank) sawDown = true;
        else if (was > expected.rank) sawUp = true;
        // #6964: the place to catch is the nearest row ahead with strictly
        // more points that holds a place of its own (not podium-excluded).
        const ahead = standings.filter((s) => !s.is_non_podium && s.total_points > expected.total_points);
        const target = ahead[ahead.length - 1] || null;
        assert.deepEqual(next, target
          ? { rank: target.rank, points: target.total_points - expected.total_points }
          : null, `${label}: place ahead`);
        if (next) {
          sawNext = true;
          assert.ok(next.rank < expected.rank, `${label}: the place ahead is a better one`);
          if (expected.is_non_podium) sawExcludedNext = true;
        }
        assert.deepEqual(own, {
          user_id: expected.user_id,
          rank: expected.rank,
          total_points: expected.total_points,
          extra_points: expected.extra_points,
          events_participated: expected.events_participated,
          total_produced_blocks: expected.total_produced_blocks,
        }, label);
      }
    }
    assert.ok(sawNext, 'the fixture exercises a place ahead');
    assert.ok(sawExcludedNext, 'and one for a podium-excluded user');
    assert.ok(sawUp && sawDown, 'the fixture exercises a move up and a move down');
    assert.ok(sawNoPrevious, 'and a user who had no row at the previous point');

    // One history point only: there is no point before it, so no earlier rank.
    await pool.query(
      `DELETE FROM leaderboard_snapshots
        WHERE snapshot_at < (SELECT MAX(snapshot_at) FROM leaderboard_snapshots)`,
    );
    for (const s of await computeStandings(pool, { seasonId: null })) {
      const one = await computeOwnStanding(pool, { seasonId: null, userId: s.user_id });
      assert.equal(one.own.rank, s.rank, `user ${s.user_id}: one point, same rank`);
      assert.equal(one.previousRank, null, `user ${s.user_id}: one point, no earlier rank`);
    }
  } finally {
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
