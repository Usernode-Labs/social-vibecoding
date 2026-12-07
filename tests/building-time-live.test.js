'use strict';

// #7484: the payer's building time moves while their build runs.
//
// The Settings card read GET /api/me/building-time once when the section
// showed, so a build's spend (recorded only when it ended) reached it a
// minute late. services/building-time-live.js records a build's running
// cost and pushes the payer's whole week over the per-user socket app.js
// already routes, which the card applies in place.
//
// Pinned here:
//   1. A build's start pushes a fresh week to the payer alone.
//   2. noteRunCost writes the running cost (only upward) and pushes the
//      higher figure.
//   3. An uncharged run, or one with no payer, pushes nothing.
//   4. A failed read or push never throws: the build goes on.
//
// Run with: node --test tests/building-time-live.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const buildingTimeLive = require('../src/services/building-time-live');

const WEEK = (over = {}) => ({
  limited: true,
  usedShare: 0.4,
  usedUp: false,
  resetsAt: '2026-12-14T00:00:00.000Z',
  requests: [{ app: { slug: 'bread', name: 'Bread' }, issueNumber: 3, title: 'Rye', share: 0.3, asked: false, runs: 2 }],
  otherShare: 0,
  ...over,
});

/** A pool that answers the payer read and records the running-cost write. */
function fakePool({ payer = null } = {}) {
  const updates = [];
  const reads = [];
  return {
    updates,
    reads,
    async query(sql, params) {
      if (/UPDATE homeroom_bot_runs/.test(sql)) {
        updates.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }
      if (/FROM homeroom_bot_runs r/.test(sql)) {
        reads.push({ sql, params });
        return { rows: payer ? [{ payer }] : [] };
      }
      return { rows: [] };
    },
  };
}

/** Swap both collaborators for recorders, and put them back afterwards. */
function harness({ read = () => WEEK(), push = null } = {}) {
  const pushes = [];
  const userIds = [];
  const original = { readWeek: buildingTimeLive._deps.readWeek, push: buildingTimeLive._deps.push };
  buildingTimeLive._deps.readWeek = async (pool, userId) => {
    userIds.push(userId);
    return read(userId);
  };
  buildingTimeLive._deps.push = (userId, payload) => {
    if (push) return push(userId, payload);
    pushes.push({ userId, payload });
    return 1;
  };
  return {
    pushes,
    userIds,
    restore() {
      buildingTimeLive._deps.readWeek = original.readWeek;
      buildingTimeLive._deps.push = original.push;
    },
  };
}

test('a build\'s start pushes the payer a fresh week, and nobody else', async (t) => {
  const h = harness();
  t.after(h.restore);
  const pool = fakePool({ payer: 7 });
  const week = await buildingTimeLive.publish(pool, 42);
  assert.deepEqual(week, WEEK());
  assert.deepEqual(h.userIds, [7], 'the week is read for the payer');
  assert.match(pool.reads[0].sql, /AND r\.charged/, 'an uncharged run has no payer to push to');
  assert.equal(h.pushes.length, 1, 'one push');
  assert.deepEqual(h.pushes[0], { userId: 7, payload: { type: 'building_time_updated', week: WEEK() } });
});

test('noteRunCost records the running cost, only upward, then pushes the higher figure', async (t) => {
  let latest = null;
  const h = harness({
    read: () => WEEK({ usedShare: latest == null ? 0.4 : 0.4 + latest }),
  });
  t.after(h.restore);
  const pool = fakePool({ payer: 7 });
  const query = pool.query;
  pool.query = async (sql, params) => {
    if (/UPDATE homeroom_bot_runs/.test(sql)) latest = params[1];
    return query.call(pool, sql, params);
  };
  await buildingTimeLive.noteRunCost(pool, 42, 2.5);
  assert.equal(pool.updates.length, 1);
  assert.match(pool.updates[0].sql, /GREATEST\(COALESCE\(live_cost_usd, 0\), \$2\)/,
    'a figure that arrives out of order never walks backwards');
  assert.match(pool.updates[0].sql, /WHERE id = \$1 AND charged/, 'only a charged run is recorded');
  assert.deepEqual(pool.updates[0].params, [42, 2.5]);
  assert.equal(h.pushes.length, 1);
  assert.equal(h.pushes[0].payload.week.usedShare, 2.9, 'the card moves off the pushed week');
  assert.ok(h.pushes[0].payload.week.usedShare > 0.4, 'higher than before the build');
});

test('an uncharged run, or one with no payer, pushes nothing', async (t) => {
  const h = harness();
  t.after(h.restore);
  const nobody = fakePool({ payer: null });
  assert.equal(await buildingTimeLive.publish(nobody, 42), null);
  assert.equal(h.pushes.length, 0);
  assert.equal(h.userIds.length, 0, 'no week is read without a payer');
  // A charged run whose requester and payer are both missing.
  await buildingTimeLive.noteRunCost(nobody, 42, 1);
  assert.equal(h.pushes.length, 0, 'nothing to push to');
});

test('a bad figure, run id or pool does nothing; a throwing read or push never throws', async (t) => {
  const h = harness();
  t.after(h.restore);
  const pool = fakePool({ payer: 7 });
  assert.equal(await buildingTimeLive.noteRunCost(pool, 42, NaN), null);
  assert.equal(pool.updates.length, 0, 'a non-finite cost is not written');
  assert.equal(await buildingTimeLive.noteRunCost(pool, null, 1), null);
  assert.equal(await buildingTimeLive.publish(null, 42), null);
  assert.equal(h.pushes.length, 0);

  // A read that throws is the least important thing in a build.
  h.restore();
  const failingRead = harness({ read: () => { throw new Error('db down'); } });
  t.after(failingRead.restore);
  assert.equal(await buildingTimeLive.publish(pool, 42), null);
  assert.equal(await buildingTimeLive.noteRunCost(pool, 42, 1), null);

  // So is a push the socket refuses.
  failingRead.restore();
  const failingPush = harness({ push: () => { throw new Error('socket closed'); } });
  t.after(failingPush.restore);
  assert.equal(await buildingTimeLive.publish(pool, 42), null);
  assert.equal(await buildingTimeLive.noteRunCost(pool, 42, 1), null);
});

test('a run whose payer cannot be read pushes nothing', async (t) => {
  const h = harness();
  t.after(h.restore);
  const pool = {
    async query(sql) {
      if (/FROM homeroom_bot_runs r/.test(sql)) throw new Error('query failed');
      return { rows: [], rowCount: 1 };
    },
  };
  assert.equal(await buildingTimeLive.publish(pool, 42), null);
  assert.equal(h.pushes.length, 0);
});
