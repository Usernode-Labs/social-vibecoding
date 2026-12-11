'use strict';

// The platform-wide session cap (config.maxGlobalSessions): one count, one
// gate, and a record of everybody it turns away.
//
// On 12 Oct 2026 every native proposal_start was refused "Platform is at
// capacity" for over an hour while the count the browser's starts and the
// admins' alert used read 62: routes/proposal-handoff.js had its own copy of
// the count, which included the Homeroom bot's proposals (105 of 100) where
// the others left them out. #4860 settled which is right (they hold preview
// pods like anyone's, and the cap is sized from the pod slots) and raised the
// cap; this keeps the count in one place so the copies cannot drift again.
// Nobody could see the refusals either: the alert samples its own count, and
// a refusal was recorded nowhere.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sessionCaps = require('../src/services/session-caps');
const lifecycle = require('../src/services/session-lifecycle');
const events = require('../src/services/events');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('one count spends the budget: active and promoted, whoever owns them, not imported', () => {
  const sql = sessionCaps.GLOBAL_SESSIONS_SQL;
  assert.match(sql, /status IN \('active', 'promoted'\)/);
  assert.match(sql, /source IS DISTINCT FROM 'imported'/);
  assert.doesNotMatch(sql, /is_synthetic/, 'the bot\'s sessions hold preview pods like anyone\'s (#4860)');
  // Nothing counts its own copy any more.
  for (const file of ['src/routes/sessions.js', 'src/routes/proposal-handoff.js', 'src/services/platform-limit-alerts.js']) {
    assert.doesNotMatch(read(file), /COUNT\(\*\)[^`]*FROM chat_sessions\s+WHERE status IN \('active', 'promoted'\)/, file);
  }
  assert.match(read('src/services/platform-limit-alerts.js'), /count: \(pool\) => require\('\.\/session-caps'\)\.countGlobalSessions\(pool\)/,
    'the admins\' alert reads the count the refusals do');
  // What the count sees, the eviction can free: an idle session of the bot's
  // is paused to make room like anyone's.
  const free = read('src/services/session-lifecycle.js');
  const freeSql = free.slice(free.indexOf('async function freeGlobalSlot'), free.indexOf('async function freeUserSlot'));
  assert.doesNotMatch(freeSql, /is_synthetic/);
});

test('every start, resume and reopen passes the same gate, and says where it asked', () => {
  const sessions = read('src/routes/sessions.js');
  // A change starts as a native proposal (proposal_start, below) or as
  // Homeroom bot's build: the change routes start none, so ask for no slot.
  assert.doesNotMatch(sessions, /claimGlobalSlot\(/);
  // A resume is the proposal machine's: it counts the same caps under locks
  // (R5) and refuses 'global_cap' over this one, and the route frees an idle
  // slot the same way, then records the refusal with its path, as the gate does.
  const resume = sessions.slice(sessions.indexOf('async function resumePausedSession'));
  assert.match(resume, /global: await require\('\.\.\/services\/session-limit'\)\.effective\(pool, config\),/);
  assert.match(resume, /reason === 'global_cap'[\s\S]*?sessionLifecycle\.freeGlobalSlot\(\{ pool, graceMs: config && config\.sessionPressureGraceMs, excludeSessionId: sessionId \}\)/);
  // #7683: and it carries a `code` the paused-update path turns into words.
  assert.match(resume, /recordCapacityRefusal\(pool, \{ cap: 'global', path: 'resume', userId: user\.id \}\);\n\s+return \{ ok: false, status: 429, code: 'global_cap', error: sessionLifecycle\.PLATFORM_AT_CAPACITY \};/);
  const handoff = read('src/routes/proposal-handoff.js');
  assert.match(handoff, /claimGlobalSlot\(\{\s+pool, config, path: 'proposal_start', userId: req\.user\.id, appId: app\.id, discount: replacedActiveSlot,/);
  assert.match(handoff, /if \(!global\.ok\) return res\.status\(429\)\.json\(\{ error: sessionLifecycle\.PLATFORM_AT_CAPACITY \}\);/);
  // The per-user cap's refusals are recorded too.
  const userRefusals = [...`${sessions}\n${handoff}\n${read('src/services/connector-limits.js')}`
    .matchAll(/recordCapacityRefusal\(pool, \{\s*cap: 'user', path: '([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(userRefusals.sort(), ['connector', 'proposal_start', 'resume', 'resume']);
  // A slot Homeroom has not freed in time is no cap: every gate answers it
  // with the retryable 503 before its 429 (tests/session-not-decided-routes
  // drives them).
  const gates = `${sessions}\n${handoff}`;
  assert.match(handoff, /if \(global\.notDecided\) return sessionLifecycle\.answerNotDecided\(res, sessionLifecycle\.SLOT_NOT_DECIDED\);\n\s*if \(!global\.ok\)/);
  assert.equal((gates.match(/if \(notDecided\) return sessionLifecycle\.answerNotDecided\(res, sessionLifecycle\.SLOT_NOT_DECIDED\);/g) || []).length, 1,
    'the user-cap free: proposal_start');
});

function capPool({ count, idle = [] }) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (sql === sessionCaps.GLOBAL_SESSIONS_SQL) return { rows: [{ cnt: count }] };
      if (/SELECT id FROM chat_sessions\s+WHERE status = 'active'/.test(sql)) return { rows: idle };
      return { rows: [], rowCount: 1 };
    },
  };
}

test('under the cap a start goes ahead; at it, a refusal is recorded with its cap and path', async () => {
  const config = { maxGlobalSessions: 100, sessionPressureGraceMs: 15 * 60 * 1000 };
  const under = capPool({ count: 99 });
  assert.deepEqual(await lifecycle.claimGlobalSlot({ pool: under, config, path: 'start', userId: 7 }), { ok: true });
  // The cap is the session limit (services/session-limit.js): its setting
  // is read, then the one count; nothing paused, nothing recorded.
  assert.equal(under.calls.length, 2);
  assert.match(under.calls[0].sql, /FROM platform_settings s/);
  assert.equal(under.calls[1].sql, sessionCaps.GLOBAL_SESSIONS_SQL);

  const full = capPool({ count: 100 });
  assert.deepEqual(await lifecycle.claimGlobalSlot({ pool: full, config, path: 'proposal_start', userId: 7, appId: 10 }), { ok: false });
  const insert = full.calls.find((c) => /INSERT INTO events/.test(c.sql));
  assert.ok(insert, 'the refusal is an event');
  assert.deepEqual(insert.params.slice(0, 4), [7, 10, null, events.EVENT_TYPES.SESSION_CAPACITY_REFUSED]);
  assert.deepEqual(JSON.parse(insert.params[4]), { cap: 'global', path: 'proposal_start' });

  // A replaced session gives its slot back.
  const replacing = capPool({ count: 100 });
  assert.deepEqual(await lifecycle.claimGlobalSlot({ pool: replacing, config, path: 'proposal_start', discount: 1 }), { ok: true });
  assert.equal(PLATFORM_AT_CAPACITY_TEXT, lifecycle.PLATFORM_AT_CAPACITY);
});

const PLATFORM_AT_CAPACITY_TEXT = 'Platform is at capacity right now. Try again in a few minutes.';

test('recording a refusal never throws, even when the write fails', async () => {
  const pool = { query: async () => { throw new Error('db down'); } };
  await assert.doesNotReject(lifecycle.recordCapacityRefusal(pool, { cap: 'user', path: 'resume', userId: 3 }));
});

// #7683: an update submitted to a paused change opens it under the same caps
// as the Build it button. When it cannot, the refusal names its reason in a
// code the tool can turn into words, and a resume that succeeds builds the
// version the change kept unbuilt. A sync never races that build.
test('#7683: a resume refusal names its reason, and an accepted resume builds an unbuilt head', () => {
  const src = read('src/routes/sessions.js');
  // Each refusal the paused-update path words carries a code of its own,
  // including the teardown that used to fall into the generic 404.
  for (const code of ['global_cap', 'user_cap', 'tearing_down']) {
    assert.match(src, new RegExp(`code: '${code}'`), code);
  }
  // syncBehind: false is what a paused update passes, so no sync races the
  // build it starts. The route only kicks one for an ordinary reopen.
  assert.match(src, /async function resumePausedSession\(\{ pool, config, user, sessionId, syncBehind = true \}\)/);
  assert.match(src, /if \(!syncBehind\) return \{ ok: true \};/);
  // The Build it button resumes, and an unbuilt head is built after it.
  assert.match(src, /if \(opened && opened\.unbuilt_version\) \{\s*await proposalUpdate\.buildUnbuiltHead\(/);
});
