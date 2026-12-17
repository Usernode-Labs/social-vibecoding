'use strict';
// #7803: live standings updates. A rebuilt leaderboard sends one content-free
// `standings_update` event to every connected events socket, across instances,
// through the global allowlist (not a scoped app audience).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('pushStandingsUpdate sends the content-free event on the global channel', () => {
  const ws = require('../src/services/ws');
  const bus = require('../src/services/ws-bus');
  const saved = bus.publish;
  const published = [];
  bus.publish = (channel, routing, data) => { published.push({ channel, routing, data }); };
  try {
    ws.pushStandingsUpdate();
  } finally {
    bus.publish = saved;
  }
  assert.deepEqual(published, [
    { channel: 'global', routing: null, data: { type: 'standings_update' } },
  ]);
  assert.equal(typeof ws.pushStandingsUpdate, 'function', 'exported from ws.js');
});

test('the global allowlists carry standings_update without app scope', () => {
  const src = read('src/services/ws.js');
  const deliver = src.slice(src.indexOf('function deliverGlobal(data)'), src.indexOf('function broadcastGlobal(data)'));
  assert.match(deliver, /data\?\.type === 'standings_update'\) publicData = \{ type: 'standings_update' \}/,
    'deliverGlobal forwards only the type, with no user data');
  const broadcast = src.slice(src.indexOf('function broadcastGlobal(data)'), src.indexOf('// ── Session events'));
  assert.match(broadcast, /\[[^\]]*'standings_update'[^\]]*\]\.includes\(data\?\.type\)/,
    'broadcastGlobal allows the event through');
  const push = src.slice(src.indexOf('function pushStandingsUpdate()'), src.indexOf('// Notify all clients that an app\'s metadata changed'));
  assert.match(push, /broadcastGlobal\(\{ type: 'standings_update' \}\)/);
  assert.ok(!/broadcastGlobalScoped/.test(push), 'a platform-wide board needs no app scope');
});

test('a rebuilt standings pass broadcasts once, nothing when nothing rebuilt, and a throw is swallowed', async (t) => {
  const wsPath = require.resolve('../src/services/ws');
  const savedWs = require.cache[wsPath];
  let broadcasts = 0;
  require.cache[wsPath] = {
    id: wsPath,
    filename: wsPath,
    loaded: true,
    exports: { pushStandingsUpdate: () => { broadcasts += 1; } },
  };
  t.after(() => {
    if (savedWs) require.cache[wsPath] = savedWs;
    else delete require.cache[wsPath];
  });
  const scorer = require('../src/services/topochain/challenge-scorer');
  const ON = { challengeScorer: { intervalMinutes: 10, aggregateHours: 6 } };
  const poolFor = ({ newer = true, ahead = false, ageMs = 10 * 60_000 } = {}) => {
    const pool = {};
    pool.query = async (sql) => {
      if (sql === scorer.LAST_AGGREGATE_SQL) {
        const at = new Date(Date.now() - ageMs);
        return { rows: [{ at, fresh: at }] };
      }
      if (sql === scorer.LEDGER_NEWER_SQL) return { rows: [{ newer }] };
      if (sql === scorer.LEDGER_AHEAD_SQL) return { rows: [{ ahead }] };
      return { rows: [] };
    };
    return pool;
  };

  scorer.resetStandingsRefresh();
  t.after(() => scorer.resetStandingsRefresh());
  const rebuilt = await scorer.maybeAggregate(poolFor(), { hours: 6 });
  assert.ok(rebuilt, 'the newer-ledger branch rebuilt');
  assert.equal(broadcasts, 1);

  const scheduled = await scorer.maybeAggregate(poolFor({ ageMs: 7 * 3600_000 }), { hours: 6 });
  assert.ok(scheduled, 'the scheduled branch rebuilt');
  assert.equal(broadcasts, 2);

  const ahead = await scorer.maybeAggregate(poolFor({ newer: false, ahead: true }), { hours: 6 });
  assert.ok(ahead, 'the ledger-ahead branch rebuilt');
  assert.equal(broadcasts, 3);

  const nothing = await scorer.maybeAggregate(poolFor({ newer: false, ahead: false }), { hours: 6 });
  assert.equal(nothing, null);
  assert.equal(broadcasts, 3, 'nothing rebuilt: no event');

  const before = broadcasts;
  require.cache[wsPath].exports.pushStandingsUpdate = () => { throw new Error('broadcast failed'); };
  const out = await scorer.refreshStandingsNow(poolFor(), ON);
  assert.ok(out && out.refreshed, 'a throwing broadcast does not fail the refresh');
  assert.equal(broadcasts, before);
});
