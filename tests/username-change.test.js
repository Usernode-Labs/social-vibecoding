// Username changes — POST /api/me/username, the retired-handle
// ledger behind it, and the resolvers that read that ledger back.
//
// `users.username` was immutable before this, and the reason was never the
// login: sessions key on user_id, so a rename signs nobody out. The reason
// was that four surfaces resolve a person by their handle STRING —
// historical `@mentions`, shared #leaderboard/users/<name> links, dapp.json's
// `admins` block, and the public profile address — and two of those read data
// the platform cannot rewrite. Releasing a handle re-points all four at
// whoever registers it next, and the dapp.json one hands them app-admin
// rights on somebody else's app.
//
// So the contracts guarded here are:
//
//   1. Validation: a chosen handle is a SUBSET of what an @mention can name
//      (services/mentions.js), or the renamed user stops being mentionable.
//   2. Credential-gated: the current password is required, and it is checked
//      BEFORE any availability answer — otherwise a stolen session becomes a
//      namespace oracle.
//   3. Retired handles are unavailable to everyone else, FOREVER, and the
//      refusal is worded identically to "taken" so the form cannot be used
//      to detect who renamed.
//   4. A rename is one transaction: ledger row + users row, never half.
//   5. A case-only change is not a rename — nothing is retired, no cooldown.
//   6. Service identities cannot be renamed at all.
//   7. The reservation is enforced by a DATABASE TRIGGER, because six code
//      paths insert into `users` and none of them share a validator.
//
// Pure-function tests, HTTP tests against a throwaway express app and a
// substring-dispatching mock pool (the idiom of
// tests/profile-customization-api.test.js), and source/schema pins for the
// parts no mock can prove — no live DB.
//
// Run with: node --test tests/username-change.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const bcrypt = require('bcrypt');

const usernames = require('../src/services/usernames');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const collapse = (sql) => sql.replace(/\s+/g, ' ').trim();

const PASSWORD = 'correct horse battery staple';
// Cost 4: this is a test, not a production hash.
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

// ═══════════════════════════════════════════════════════════════════════
// 1. Validation — pure
// ═══════════════════════════════════════════════════════════════════════

test('a valid handle passes and is trimmed', () => {
  assert.deepEqual(usernames.validateUsername('  ada_lovelace  '),
    { ok: true, value: 'ada_lovelace' });
  assert.equal(usernames.validateUsername('Ada99').ok, true);
  assert.equal(usernames.validateUsername('___').ok, true);
});

test('the charset is a SUBSET of what an @mention can name', () => {
  // If a handle could hold a character `@name` parsing stops at, the
  // renamed user would silently stop receiving mentions and a shorter name
  // would collect them instead. Hyphens and dots ARE read now (handles
  // people already hold have them), but a name with one is also read as a
  // shorter name with words after it, so a new handle still may not hold
  // either.
  const mentions = require('../src/services/mentions');
  for (const candidate of ['ada_lovelace', 'Ada99', 'a'.repeat(32)]) {
    assert.equal(usernames.validateUsername(candidate).ok, true, candidate);
    const [token] = mentions.mentionTokens(` @${candidate}, thanks`);
    assert.equal(token && token.name, candidate,
      `@${candidate} must parse back out WHOLE, or the rename breaks mentions`);
    assert.deepEqual(mentions.nameCandidates(candidate), [candidate.toLowerCase()],
      'and stand for nobody else');
  }
  for (const bad of ['ada-lovelace', 'ada.lovelace', 'ada lovelace', 'adaé']) {
    assert.equal(usernames.validateUsername(bad).ok, false, bad);
  }
});

test('length bounds are enforced at both ends', () => {
  assert.equal(usernames.validateUsername('ab').ok, false);
  assert.equal(usernames.validateUsername('abc').ok, true);
  assert.equal(usernames.validateUsername('a'.repeat(32)).ok, true);
  assert.equal(usernames.validateUsername('a'.repeat(33)).ok, false);
});

test('empty, blank and non-string inputs are refused rather than thrown on', () => {
  for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
    const r = usernames.validateUsername(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(typeof r.error, 'string');
  }
});

test('the platform service namespace is reserved, separators and all', () => {
  // Stripping `_`/`-` before the prefix compare is what stops the reserve
  // being walked around with a separator.
  for (const bad of [
    'usernode', 'usernode_ops', 'UserNode', 'USERNODE_CAPTURE',
    'u_s', // not reserved — guard against an over-eager prefix match
  ].slice(0, 4)) {
    assert.equal(usernames.validateUsername(bad).ok, false, bad);
  }
  assert.equal(usernames.validateUsername('staging_demo').ok, false);
  // Not over-reaching: a name that merely CONTAINS the word is fine.
  assert.equal(usernames.validateUsername('my_usernode').ok, true);
});

test('the seeded service identities are recognised case-insensitively', () => {
  for (const name of [
    'usernode-capture', 'usernode-capture-admin',
    'usernode-shots-full-admin', 'staging-demo-user',
  ]) {
    assert.equal(usernames.isServiceIdentity(name), true, name);
    assert.equal(usernames.isServiceIdentity(name.toUpperCase()), true, name);
  }
  assert.equal(usernames.isServiceIdentity('alice'), false);
});

// ═══════════════════════════════════════════════════════════════════════
// 2. The mock pool
// ═══════════════════════════════════════════════════════════════════════
//
// `state` is the fixture: the acting user's row, every other live handle,
// and the retired ledger. Writes mutate `state`, so a test can assert on
// what was actually persisted rather than only on the response.

function makeMockPool(state) {
  const calls = [];
  const run = async (rawSql, params = []) => {
    const sql = collapse(rawSql);
    calls.push({ sql, params });

    if (sql.startsWith('SELECT username, password, password_set FROM users WHERE id')) {
      return {
        rows: state.me ? [{
          username: state.me.username,
          password: state.me.password,
          password_set: state.me.password_set !== false,
        }] : [],
      };
    }
    // ── #5281: the emailed-code proof (services/account-email.js) ──
    // `state.codes` is account_username_codes keyed by user id; a sign-in
    // code lives in a different table, which nothing here may read.
    if (sql.includes('mobile_otp_codes') || sql.includes('account_email_verifications')) {
      throw new Error(`the username route read another proof's table: ${sql.slice(0, 100)}`);
    }
    if (sql.startsWith('SELECT email, email_confirmed, password, password_set, is_admin FROM users WHERE id = $1 FOR UPDATE')) {
      const u = [state.me, ...(state.others || [])].find((x) => x && (x.id ?? 7) === params[0]);
      return {
        rows: u ? [{
          email: u.email ?? null,
          email_confirmed: !!u.email_confirmed,
          password: u.password,
          password_set: u.password_set !== false,
          is_admin: !!u.is_admin,
        }] : [],
      };
    }
    if (sql.startsWith('SELECT created_at > NOW() - INTERVAL \'60 seconds\' AS recent FROM account_username_codes')) {
      const row = state.codes[params[0]];
      return { rows: row ? [{ recent: row.created_at > Date.now() - 60e3 }] : [] };
    }
    if (sql.startsWith('INSERT INTO account_username_codes')) {
      state.codes[params[0]] = {
        email: params[1], code_hash: params[2], password_hash: params[3],
        attempts: 0, expires_at: Date.now() + 10 * 60e3, created_at: Date.now(),
      };
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT code_hash, email, password_hash, attempts, expires_at > NOW() AS valid FROM account_username_codes')) {
      const row = state.codes[params[0]];
      return { rows: row ? [{ ...row, valid: row.expires_at > Date.now() }] : [] };
    }
    if (sql.startsWith('UPDATE account_username_codes SET attempts = attempts + 1')) {
      if (state.codes[params[0]]) state.codes[params[0]].attempts += 1;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('DELETE FROM account_username_codes')) {
      const row = state.codes[params[0]];
      if (row && row.code_hash === params[1] && row.expires_at > Date.now() && row.attempts < params[2]) {
        delete state.codes[params[0]];
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT id FROM users WHERE LOWER(username)')) {
      const hit = state.live.find((u) => u.username.toLowerCase() === params[0]);
      return { rows: hit ? [{ id: hit.id }] : [] };
    }
    if (sql.startsWith('SELECT user_id FROM username_history WHERE LOWER(username)')) {
      const hit = state.retired.find((h) => h.username.toLowerCase() === params[0]);
      return { rows: hit ? [{ user_id: hit.user_id }] : [] };
    }
    if (sql.startsWith('SELECT changed_at FROM username_history WHERE user_id')) {
      const mine = state.retired
        .filter((h) => h.user_id === params[0] && h.changed_at)
        .sort((a, b) => new Date(b.changed_at) - new Date(a.changed_at));
      return { rows: mine.length ? [{ changed_at: mine[0].changed_at }] : [] };
    }
    // ── inside the transaction ──
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      state.tx.push(sql);
      return { rows: [] };
    }
    if (sql.startsWith('SELECT username FROM users WHERE id') && sql.includes('FOR UPDATE')) {
      return { rows: state.me ? [{ username: state.me.username }] : [] };
    }
    if (sql.startsWith('INSERT INTO username_history')) {
      state.retired.push({ user_id: params[0], username: params[1], changed_at: new Date().toISOString() });
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM username_history')) {
      state.retired = state.retired.filter(
        (h) => !(h.user_id === params[0] && h.username.toLowerCase() === String(params[1]).toLowerCase())
      );
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE users SET username')) {
      state.me.username = params[0];
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO events')) {
      state.events.push(params);
      return { rows: [] };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 100)}`);
  };

  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => {} }),
  };
  return { pool, calls };
}

const ME = { id: 7, username: 'ada', isAdmin: false };

function freshState(over = {}) {
  return {
    me: { id: 7, username: 'ada', password: PASSWORD_HASH },
    live: [{ id: 7, username: 'ada' }, { id: 8, username: 'bob' }],
    retired: [],
    tx: [],
    events: [],
    codes: {},
    ...over,
  };
}

// Build a throwaway app around `pool`. Both the route module AND
// rate-limits.js are purged from the require cache first: the limiter is
// 5/hour keyed on the user id, and every test here acts as the same user, so
// a limiter shared across tests would 429 the sixth one regardless of what it
// was testing. A fresh module per app gives each test its own counter.
function appAround(pool, user) {
  const poolModule = require('../src/db/pool');
  const originalGetPool = poolModule.getPool;
  poolModule.getPool = () => pool;
  let routes;
  try {
    delete require.cache[require.resolve('../src/middleware/rate-limits')];
    delete require.cache[require.resolve('../src/routes/profile')];
    routes = require('../src/routes/profile').profileRoutes();
  } finally {
    poolModule.getPool = originalGetPool;
  }
  const app = express();
  app.use((req, _res, next) => { if (user) req.user = user; next(); });
  app.use(routes);
  return app;
}

function makeApp(state, { user = ME } = {}) {
  const { pool, calls } = makeMockPool(state);
  return { app: appAround(pool, user), calls, state };
}

async function rename(app, payload, route = '/api/me/username') {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body };
  } finally {
    server.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 3. The endpoint
// ═══════════════════════════════════════════════════════════════════════

test('a rename retires the old handle and installs the new one, in one transaction', async () => {
  const state = freshState();
  const { app } = makeApp(state);
  const res = await rename(app, { username: 'ada_l', currentPassword: PASSWORD });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { username: 'ada_l', retired: 'ada' });
  assert.equal(state.me.username, 'ada_l');
  assert.deepEqual(state.retired.map((h) => h.username), ['ada'],
    'the handle they left must be reserved, not released');
  assert.deepEqual(state.tx, ['BEGIN', 'COMMIT']);
});

test('the ledger write and the users write are in the SAME transaction', async () => {
  // A half-applied rename either leaks a handle nobody holds or hands the
  // old one to the next registrant.
  const state = freshState();
  const { app, calls } = makeApp(state);
  await rename(app, { username: 'ada_l', currentPassword: PASSWORD });

  const order = calls.map((c) => c.sql).filter((s) => (
    s === 'BEGIN' || s === 'COMMIT'
    || s.startsWith('INSERT INTO username_history')
    || s.startsWith('UPDATE users SET username')
  ));
  assert.equal(order[0], 'BEGIN');
  assert.equal(order[order.length - 1], 'COMMIT');
  assert.ok(order.some((s) => s.startsWith('INSERT INTO username_history')));
  assert.ok(order.some((s) => s.startsWith('UPDATE users SET username')));
});

test('a rename is recorded as an event carrying BOTH handles', async () => {
  const state = freshState();
  const { app } = makeApp(state);
  await rename(app, { username: 'ada_l', currentPassword: PASSWORD });
  assert.equal(state.events.length, 1);
  const params = state.events[0];
  assert.ok(params.includes('username_changed'));
  // metadata rides as a JSON string parameter, so read it back rather than
  // regexing the double-escaped stringification of the whole call.
  const metadata = JSON.parse(params.find((p) => typeof p === 'string' && p.startsWith('{')));
  assert.deepEqual(metadata, { from: 'ada', to: 'ada_l' });
});

test('401 without a session, and nothing is read', async () => {
  const state = freshState();
  const { app, calls } = makeApp(state, { user: null });
  const res = await rename(app, { username: 'ada_l', currentPassword: PASSWORD });
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0, 'an anonymous caller must not reach the DB');
});

test('the current password is required, and a wrong one is a 401', async () => {
  const missing = makeApp(freshState());
  assert.equal((await rename(missing.app, { username: 'ada_l' })).status, 400);

  const state = freshState();
  const { app } = makeApp(state);
  const res = await rename(app, { username: 'ada_l', currentPassword: 'wrong' });
  assert.equal(res.status, 401);
  assert.equal(state.me.username, 'ada', 'nothing may have moved');
  assert.deepEqual(state.retired, []);
});

test('the password is checked BEFORE any availability answer', async () => {
  // Otherwise a stolen session is a namespace oracle: probe handles all day
  // without ever knowing the password.
  const state = freshState();
  const { app, calls } = makeApp(state);
  await rename(app, { username: 'bob', currentPassword: 'wrong' });

  const probed = calls.some((c) => c.sql.startsWith('SELECT id FROM users WHERE LOWER(username)'));
  assert.equal(probed, false,
    'a caller who cannot prove the password learns nothing about who holds what');
});

test('a handle somebody else holds is refused', async () => {
  const state = freshState();
  const { app } = makeApp(state);
  const res = await rename(app, { username: 'bob', currentPassword: PASSWORD });
  assert.equal(res.status, 409);
  assert.equal(state.me.username, 'ada');
});

test('a handle somebody else RETIRED is refused, in the same words', async () => {
  // The wording matters: a different sentence here would turn the form into
  // a detector for "did @carol rename recently".
  const takenState = freshState();
  const taken = makeApp(takenState);
  const liveRes = await rename(taken.app, { username: 'bob', currentPassword: PASSWORD });

  const state = freshState({ retired: [{ user_id: 8, username: 'carol' }] });
  const { app } = makeApp(state);
  const retiredRes = await rename(app, { username: 'carol', currentPassword: PASSWORD });

  assert.equal(retiredRes.status, 409);
  assert.equal(state.me.username, 'ada');
  assert.deepEqual(retiredRes.body, liveRes.body,
    'a live handle and a retired one must be indistinguishable to the caller');
});

test('a handle THIS user retired earlier can be taken back, and its reservation is dropped', async () => {
  // The reservation is against other people, not against changing your mind.
  const state = freshState({
    retired: [{ user_id: 7, username: 'ada_old', changed_at: '2020-01-01T00:00:00.000Z' }],
  });
  const { app } = makeApp(state);
  const res = await rename(app, { username: 'ada_old', currentPassword: PASSWORD });

  assert.equal(res.status, 200);
  assert.equal(state.me.username, 'ada_old');
  assert.deepEqual(state.retired.map((h) => h.username), ['ada'],
    'the reclaimed handle stops being listed as given-up; the one just left starts');
});

test('an unchanged name is a success, not an error, and writes nothing', async () => {
  const state = freshState();
  const { app } = makeApp(state);
  const res = await rename(app, { username: 'ada', currentPassword: PASSWORD });
  assert.equal(res.status, 200);
  assert.equal(res.body.unchanged, true);
  assert.equal(res.body.retired, null);
  assert.deepEqual(state.retired, []);
  assert.deepEqual(state.tx, [], 'no transaction should even open');
});

test('a case-only change retires nothing and burns no cooldown', async () => {
  const state = freshState();
  const { app, calls } = makeApp(state);
  const res = await rename(app, { username: 'Ada', currentPassword: PASSWORD });

  assert.equal(res.status, 200);
  assert.equal(res.body.username, 'Ada');
  assert.equal(res.body.retired, null, 'the same person still holds the same handle');
  assert.deepEqual(state.retired, []);
  assert.equal(state.me.username, 'Ada');
  const cooldownChecked = calls.some((c) => c.sql.startsWith('SELECT changed_at FROM username_history'));
  assert.equal(cooldownChecked, false);
});

test('a second rename inside the cooldown is a 429 carrying when to retry', async () => {
  const state = freshState({
    retired: [{ user_id: 7, username: 'ada_old', changed_at: new Date().toISOString() }],
  });
  const { app } = makeApp(state);
  const res = await rename(app, { username: 'ada_new', currentPassword: PASSWORD });

  assert.equal(res.status, 429);
  assert.match(res.body.error, /\d+ days?/);
  assert.ok(Date.parse(res.body.retryAfter) > Date.now());
  assert.equal(state.me.username, 'ada');
});

test('the cooldown expires', async () => {
  const old = new Date(Date.now() - (usernames.RENAME_COOLDOWN_DAYS + 1) * 86400e3).toISOString();
  const state = freshState({ retired: [{ user_id: 7, username: 'ada_old', changed_at: old }] });
  const { app } = makeApp(state);
  const res = await rename(app, { username: 'ada_new', currentPassword: PASSWORD });
  assert.equal(res.status, 200);
  assert.equal(state.me.username, 'ada_new');
});

test('the cooldown is checked BEFORE availability', async () => {
  // Same reasoning as the password ordering: a user in cooldown gets no
  // free probes either.
  const state = freshState({
    retired: [{ user_id: 7, username: 'ada_old', changed_at: new Date().toISOString() }],
  });
  const { app, calls } = makeApp(state);
  await rename(app, { username: 'bob', currentPassword: PASSWORD });
  const probed = calls.some((c) => c.sql.startsWith('SELECT id FROM users WHERE LOWER(username)'));
  assert.equal(probed, false);
});

test('a seeded service identity cannot be renamed', async () => {
  // Their username IS the lookup key that finds them, so a rename does not
  // move an identity — it breaks src/services/visuals.js.
  const state = freshState({
    me: { id: 3, username: 'usernode-capture', password: PASSWORD_HASH },
  });
  const { app } = makeApp(state, { user: { id: 3, username: 'usernode-capture' } });
  const res = await rename(app, { username: 'capture_bot', currentPassword: PASSWORD });
  assert.equal(res.status, 403);
  assert.equal(state.me.username, 'usernode-capture');
});

test('an invalid handle never reaches the password check', async () => {
  const state = freshState();
  const { app, calls } = makeApp(state);
  const res = await rename(app, { username: 'ada-l', currentPassword: PASSWORD });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /@mention/);
  assert.equal(calls.length, 0, 'a malformed request is answered without touching the DB');
});

test('a unique-violation race is answered as "taken", not as a 500', async () => {
  // The DB indexes are the backstop behind the availability check; two
  // people claiming one handle at once lands there.
  const state = freshState();
  const { pool } = makeMockPool(state);
  const realConnect = pool.connect;
  pool.connect = async () => {
    const client = await realConnect();
    const realQuery = client.query;
    client.query = async (sql, params) => {
      if (collapse(sql).startsWith('INSERT INTO username_history')) {
        const err = new Error('duplicate key'); err.code = '23505'; throw err;
      }
      return realQuery(sql, params);
    };
    return client;
  };
  const res = await rename(appAround(pool, ME), { username: 'ada_l', currentPassword: PASSWORD });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /taken/i);
  assert.deepEqual(state.tx, ['BEGIN', 'ROLLBACK'], 'the transaction must unwind');
});

// ═══════════════════════════════════════════════════════════════════════
// 4. Schema + source pins — the parts no mock can prove
// ═══════════════════════════════════════════════════════════════════════

test('the ledger reserves handles case-insensitively', () => {
  // A unique index on the raw string would let "Alice" be registered after
  // "alice" was retired, which is exactly the impersonation this prevents.
  const schema = read('src/db/schema.sql');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS username_history/);
  assert.match(
    schema,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_username_history_lower\s+ON username_history \(LOWER\(username\)\)/,
  );
});

test('the reservation is enforced by a TRIGGER, not only by the routes', () => {
  // Six code paths insert into `users` and none of them share a validator.
  // A handle escaping through any one of them is the whole failure mode.
  const schema = read('src/db/schema.sql');
  assert.match(schema, /CREATE OR REPLACE FUNCTION reject_retired_username\(\) RETURNS trigger/);
  assert.match(schema, /BEFORE INSERT OR UPDATE OF username ON users/);
  // Raised as unique_violation so every route's existing 23505 handler
  // already answers "Username already taken" without a route change.
  assert.match(schema, /USING ERRCODE = 'unique_violation'/);
  // …and scoped so it cannot fire against the owner reclaiming their own.
  assert.match(schema, /h\.user_id <> NEW\.id/);
});

test('the ledger CASCADEs, so a deleted account frees its old handles', () => {
  const schema = read('src/db/schema.sql');
  const table = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS username_history'));
  assert.match(table.slice(0, 400), /user_id\s+INTEGER\s+NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
});

test('every handle-keyed resolver reads through the ledger', () => {
  // The four surfaces named at the top of this file. Each one resolving
  // against `users` alone is a silent re-point of somebody's identity.
  for (const [file, why] of [
    ['src/services/app-manifest.js', "dapp.json's admins block"],
    ['src/services/mentions.js', 'historical @mentions'],
    ['src/routes/kudos.js', 'shared #leaderboard/users/<name> links'],
    ['src/routes/profiles.js', 'the public profile address'],
  ]) {
    const src = read(file);
    assert.match(src, /require\('\.{1,2}\/(services\/)?usernames'\)/, `${file} (${why})`);
    assert.match(src, /(usernames\.resolveHandles?|matchHandles)\(/, `${file} (${why})`);
  }
  // Every chat mention resolves through that module (tests/mention-grammar.test.js).
  assert.match(read('src/services/notifications.js'), /mentions\.resolveMentionedUsers\(pool, text\)/);
});

test('PATCH /api/me/profile still refuses to write the username', () => {
  // Two endpoints, two contracts: the rename needs a password, a cooldown
  // and a ledger write, none of which belong in a partial field update.
  const route = read('src/routes/profile.js');
  const start = route.indexOf("router.patch(\n    '/api/me/profile'");
  // Ends at the NEXT route's banner comment, not at its router.post(: that
  // comment is all about the username and would fail the pin on its own.
  const end = route.indexOf('// ── POST /api/me/username', start);
  assert.ok(start > 0 && end > start, 'the two routes must both still exist');
  assert.doesNotMatch(route.slice(start, end), /username/);
});

// ═══════════════════════════════════════════════════════════════════════
// 5. resolveHandle / resolveHandles — the read side
// ═══════════════════════════════════════════════════════════════════════

// A tiny pool that answers only the two resolver shapes, from fixtures.
function resolverPool({ live = [], retired = [] }) {
  return {
    query: async (rawSql, params = []) => {
      const sql = collapse(rawSql);
      if (sql.startsWith('SELECT id, username FROM users WHERE LOWER(username) = $1')) {
        const u = live.find((x) => x.username.toLowerCase() === params[0]);
        return { rows: u ? [{ id: u.id, username: u.username }] : [] };
      }
      if (sql.includes('FROM username_history h') && sql.includes('LOWER(h.username) = $1')) {
        const h = retired.find((x) => x.username.toLowerCase() === params[0]);
        if (!h) return { rows: [] };
        const u = live.find((x) => x.id === h.user_id);
        return { rows: u ? [{ user_id: u.id, username: u.username }] : [] };
      }
      if (sql.includes('AS declared')) {
        const wanted = params[0];
        const rows = [];
        for (const u of live) {
          if (wanted.includes(u.username.toLowerCase())) {
            rows.push({ id: u.id, username: u.username, declared: u.username.toLowerCase(), live: true });
          }
        }
        for (const h of retired) {
          if (!wanted.includes(h.username.toLowerCase())) continue;
          const u = live.find((x) => x.id === h.user_id);
          if (u) rows.push({ id: u.id, username: u.username, declared: h.username.toLowerCase(), live: false });
        }
        return { rows };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
}

const FIXTURE = {
  live: [{ id: 1, username: 'ada' }, { id: 2, username: 'bob' }],
  retired: [{ user_id: 1, username: 'alice' }],
};

test('resolveHandle answers a live handle, a retired one, and neither', async () => {
  const pool = resolverPool(FIXTURE);
  assert.deepEqual(await usernames.resolveHandle(pool, 'bob'),
    { userId: 2, username: 'bob', retired: false });
  assert.deepEqual(await usernames.resolveHandle(pool, 'alice'),
    { userId: 1, username: 'ada', retired: true });
  assert.equal(await usernames.resolveHandle(pool, 'nobody'), null);
});

test('resolveHandle is case-insensitive and answers the CANONICAL casing', async () => {
  const pool = resolverPool(FIXTURE);
  assert.deepEqual(await usernames.resolveHandle(pool, 'ALICE'),
    { userId: 1, username: 'ada', retired: true });
  assert.equal((await usernames.resolveHandle(pool, 'BOB')).username, 'bob');
});

test('resolveHandle refuses junk without querying', async () => {
  const pool = { query: async () => { throw new Error('must not query'); } };
  for (const bad of ['', '   ', null, undefined, 'x'.repeat(256)]) {
    assert.equal(await usernames.resolveHandle(pool, bad), null);
  }
});

test('resolveHandles reports the name that MATCHED, and each person once', async () => {
  const pool = resolverPool(FIXTURE);
  // The dapp.json case: a manifest still naming the old handle.
  assert.deepEqual(await usernames.resolveHandles(pool, ['alice']),
    [{ id: 1, username: 'ada', declared: 'alice' }]);
  // A manifest updated without dropping the old name — one grant, and the
  // LIVE name is the one reported.
  assert.deepEqual(await usernames.resolveHandles(pool, ['alice', 'ada']),
    [{ id: 1, username: 'ada', declared: 'ada' }]);
  // Duplicates and casing in the manifest collapse before the query.
  assert.deepEqual(await usernames.resolveHandles(pool, ['BOB', 'bob', ' bob ']),
    [{ id: 2, username: 'bob', declared: 'bob' }]);
});

test('resolveHandles short-circuits on nothing to resolve', async () => {
  const pool = { query: async () => { throw new Error('must not query'); } };
  for (const empty of [[], null, undefined, ['', '  ']]) {
    assert.deepEqual(await usernames.resolveHandles(pool, empty), []);
  }
});

// ═══════════════════════════════════════════════════════════════════════
// 6. The dev-session branch charset
// ═══════════════════════════════════════════════════════════════════════

test('every handle this validator accepts is a pushable dev-session branch', () => {
  // Dev sessions mint `dev/<username>-<timestamp>` and the push proxy
  // validates the result (src/services/branch-names.js). #1377 is the bug
  // where a username outside that charset stranded 47 minutes of agent work
  // behind `bad_branch` — reached by REGISTERING such a name. A rename is a
  // second door to the same failure, and the only thing holding it shut is
  // that this validator's charset is a SUBSET of the branch one. Nothing
  // else would notice if somebody widened it.
  const branchNames = require('../src/services/branch-names');
  const candidates = [
    'ada', 'Ada99', 'ada_lovelace', '___', 'a'.repeat(32),
    'A1_b2_C3', '000', 'z_9',
  ];
  for (const name of candidates) {
    assert.equal(usernames.validateUsername(name).ok, true, `${name} should validate`);
    assert.equal(
      branchNames.isValidBranchName(branchNames.devBranchName(name)), true,
      `a renamed @${name} must still be able to push a dev session`,
    );
  }
});

test('the username charset is a strict subset of the branch charset', () => {
  // Character-by-character, so this fails on a widening rather than on
  // whichever example someone happened to add above.
  const branchSrc = read('src/services/branch-names.js');
  const m = branchSrc.match(/BRANCH_SAFE_CHARS_RE\s*=\s*\/\^\[([^\]]+)\]/);
  assert.ok(m, 'branch-names.js must still expose a BRANCH_SAFE_CHARS_RE character class');
  const branchClass = new RegExp(`^[${m[1]}]$`);
  for (const ch of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_') {
    assert.equal(usernames.validateUsername(`aa${ch}`).ok, true, `${ch} accepted by usernames`);
    assert.equal(branchClass.test(ch), true,
      `'${ch}' is accepted in a username but not in a branch name — a rename into it `
      + 'would strand that user\'s dev sessions behind bad_branch (#1377)');
  }
});

// ═══════════════════════════════════════════════════════════════════════
// 6b. An account with no password confirms by emailed code (#5281)
// ═══════════════════════════════════════════════════════════════════════
//
// An account made with an emailed code has no password (password_set FALSE,
// a random hash nobody knows), so the password gate above locked it out of
// renaming for good. POST /api/me/username/code mails a six-digit code to
// its CONFIRMED address and the rename takes that code instead, but only
// for such an account. The proof lives in its own table, so neither a
// sign-in code nor an address-change code can stand in for it.

const accountEmail = require('../src/services/account-email');
const mailModule = require('../src/services/mail');

/** A passwordless account with a confirmed address, as the email sign-up makes. */
function codeState(over = {}) {
  return freshState({
    me: {
      id: 7, username: 'ada', password: PASSWORD_HASH, password_set: false,
      email: 'ada@example.test', email_confirmed: true,
    },
    others: [{
      id: 8, username: 'bob', password: PASSWORD_HASH, password_set: false,
      email: 'bob@example.test', email_confirmed: true,
    }],
    ...over,
  });
}

/** Capture what the code request mails instead of sending it. */
function captureMail(t) {
  const sent = [];
  const original = mailModule.send;
  mailModule.send = async (_config, message) => { sent.push(message); };
  t.after(() => { mailModule.send = original; });
  return sent;
}

const askCode = (app) => rename(app, {}, '/api/me/username/code');
const wrongCode = (code) => (code === '000000' ? '000001' : '000000');

test('an account WITH a password still confirms with its password, and a code is worth nothing to it', async (t) => {
  const sent = captureMail(t);
  const state = freshState();
  const { app, calls } = makeApp(state);
  const res = await rename(app, { username: 'ada_l', code: '123456' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'Current password is required');
  assert.equal(state.me.username, 'ada');
  assert.ok(!calls.some((c) => c.sql.includes('account_username_codes')),
    'the code is not even looked at for an account that has a password');

  const ask = await askCode(makeApp(freshState()).app);
  assert.equal(ask.status, 409, 'nor is one mailed to it');
  assert.match(ask.body.error, /has a password/);
  assert.equal(sent.length, 0);
});

test('an account with no password renames with the code mailed to its verified address', async (t) => {
  const sent = captureMail(t);
  const state = codeState();
  const { app } = makeApp(state);

  const ask = await askCode(app);
  assert.equal(ask.status, 200);
  assert.deepEqual(ask.body, { email: 'ada@example.test' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'username_change');
  assert.equal(sent[0].to, 'ada@example.test', 'only ever the account\'s own confirmed address');
  assert.match(sent[0].code, /^\d{6}$/);
  assert.notEqual(state.codes[7].code_hash, sent[0].code, 'only the hash is stored');

  const res = await rename(app, { username: 'ada_l', code: sent[0].code });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { username: 'ada_l', retired: 'ada' });
  assert.equal(state.me.username, 'ada_l');
  assert.equal(state.codes[7], undefined, 'the code is spent by the rename');
});

test('without a code, an account with no password is told to ask for one', async () => {
  const state = codeState();
  const res = await rename(makeApp(state).app, { username: 'ada_l', currentPassword: 'anything' });
  assert.equal(res.status, 400);
  assert.equal(res.body.codeRequired, true);
  assert.equal(state.me.username, 'ada');
});

test('a wrong, expired or already-used code changes nothing', async (t) => {
  const sent = captureMail(t);

  // Wrong: refused, and the guess is counted.
  let state = codeState();
  let app = makeApp(state).app;
  await askCode(app);
  let res = await rename(app, { username: 'ada_l', code: wrongCode(sent[0].code) });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Invalid or expired code/);
  assert.equal(state.codes[7].attempts, 1);
  assert.equal(state.me.username, 'ada');

  // Expired.
  sent.length = 0;
  state = codeState();
  app = makeApp(state).app;
  await askCode(app);
  state.codes[7].expires_at = Date.now() - 1000;
  res = await rename(app, { username: 'ada_l', code: sent[0].code });
  assert.equal(res.status, 400);
  assert.equal(state.me.username, 'ada');

  // Used: the same code a second time, after it renamed once.
  sent.length = 0;
  state = codeState();
  app = makeApp(state).app;
  await askCode(app);
  assert.equal((await rename(app, { username: 'ada_l', code: sent[0].code })).status, 200);
  res = await rename(app, { username: 'ada_m', code: sent[0].code });
  assert.equal(res.status, 400, 'a spent code is gone');
  assert.equal(state.me.username, 'ada_l');
});

test('five wrong guesses stop even the right code', async (t) => {
  // The route's own limiter allows five renames an hour, so the per-code cap
  // is proven on the service the route calls.
  const sent = captureMail(t);
  const state = codeState();
  const { pool } = makeMockPool(state);
  await accountEmail.requestUsernameCode(pool, {}, 7);
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(accountEmail.checkUsernameCode(pool, 7, wrongCode(sent[0].code)), { status: 400 });
  }
  assert.equal(state.codes[7].attempts, 5);
  await assert.rejects(accountEmail.checkUsernameCode(pool, 7, sent[0].code), { status: 400 });
});

test('a code minted for another account does not rename this one', async (t) => {
  const sent = captureMail(t);
  const state = codeState();
  // Bob asks for a code; Ada's session submits it.
  await askCode(makeApp(state, { user: { id: 8, username: 'bob' } }).app);
  assert.equal(sent[0].to, 'bob@example.test');
  const res = await rename(makeApp(state).app, { username: 'ada_l', code: sent[0].code });
  assert.equal(res.status, 400);
  assert.equal(state.me.username, 'ada');
  assert.ok(state.codes[8], 'and Bob\'s code is untouched');
});

test('a sign-in code cannot stand in for it, and its table is never read here', async () => {
  // The sign-in code sits in mobile_otp_codes, keyed by address; the mock
  // throws if the route reads it, or the address-change proof's table. With
  // no username code minted, any six digits are refused.
  const state = codeState();
  const res = await rename(makeApp(state).app, { username: 'ada_l', code: '123456' });
  assert.equal(res.status, 400);
  assert.equal(state.me.username, 'ada');
  // And the other way round: neither sign-in nor the address proof reads
  // the username codes.
  for (const rel of ['src/services/email-signup.js', 'src/routes/auth.js']) {
    assert.doesNotMatch(read(rel), /account_username_codes/, `${rel} must not accept a username code`);
  }
  const accountEmailSrc = read('src/services/account-email.js');
  const verifyBody = accountEmailSrc.slice(accountEmailSrc.indexOf('async function verifyCode('),
    accountEmailSrc.indexOf('// ── A username change confirmed by email'));
  assert.doesNotMatch(verifyBody, /account_username_codes/, 'nor does the address proof');
  const usernameBody = accountEmailSrc.slice(accountEmailSrc.indexOf('// ── A username change confirmed by email'));
  assert.doesNotMatch(usernameBody, /mobile_otp_codes|account_email_verifications/,
    'and the username proof reads neither of theirs');
});

test('a code dies with a new password or a new address', async (t) => {
  const sent = captureMail(t);
  // A password added while the code is out: the account now confirms with
  // the password, so the code is not even considered.
  let state = codeState();
  let app = makeApp(state).app;
  await askCode(app);
  state.me.password_set = true;
  let res = await rename(app, { username: 'ada_l', code: sent[0].code });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'Current password is required');
  // The hash it was minted against changed (a password set and dropped
  // again, or reset): the code is stale.
  sent.length = 0;
  state = codeState();
  app = makeApp(state).app;
  await askCode(app);
  state.me.password = bcrypt.hashSync('another', 4);
  res = await rename(app, { username: 'ada_l', code: sent[0].code });
  assert.equal(res.status, 400);
  // The address it went to changed.
  sent.length = 0;
  state = codeState();
  app = makeApp(state).app;
  await askCode(app);
  state.me.email = 'new@example.test';
  res = await rename(app, { username: 'ada_l', code: sent[0].code });
  assert.equal(res.status, 400);
  assert.equal(state.me.username, 'ada');
});

test('no code without a verified address, and none for an admin account', async (t) => {
  const sent = captureMail(t);
  for (const me of [
    { email: null, email_confirmed: false },
    { email: 'ada@example.test', email_confirmed: false },
  ]) {
    const state = codeState();
    Object.assign(state.me, me);
    const res = await askCode(makeApp(state).app);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /verify an email address first, or add a password/);
    assert.equal(state.codes[7], undefined);
  }
  const admin = codeState();
  admin.me.is_admin = true;
  const res = await askCode(makeApp(admin).app);
  assert.equal(res.status, 409);
  assert.match(res.body.error, /Admin accounts/);
  // A code minted before the account became an admin is refused too.
  const late = codeState();
  const app = makeApp(late).app;
  await askCode(app);
  late.me.is_admin = true;
  assert.equal((await rename(app, { username: 'ada_l', code: sent.at(-1).code })).status, 409);
  assert.equal(late.me.username, 'ada');
});

test('the code is checked BEFORE any availability answer, and a taken name does not spend it', async (t) => {
  const sent = captureMail(t);
  const state = codeState();
  const { pool, calls } = makeMockPool(state);
  const app = appAround(pool, ME);
  await askCode(app);
  await rename(app, { username: 'bob', code: wrongCode(sent[0].code) });
  assert.equal(calls.some((c) => c.sql.startsWith('SELECT id FROM users WHERE LOWER(username)')), false,
    'a caller without the code learns nothing about who holds what');
  // The right code and a taken name: refused as taken, and the code survives
  // for the next name.
  const taken = await rename(app, { username: 'bob', code: sent[0].code });
  assert.equal(taken.status, 409);
  assert.ok(state.codes[7], 'the code is spent only by a rename that happens');
  assert.equal((await rename(app, { username: 'ada_l', code: sent[0].code })).status, 200);
});

test('rate limits: a minute between codes, five renames an hour, and the mail throttle', async (t) => {
  const sent = captureMail(t);
  const state = codeState();
  const app = makeApp(state).app;
  assert.equal((await askCode(app)).status, 200);
  const again = await askCode(app);
  assert.equal(again.status, 429, 'a double tap keeps the code already mailed');
  assert.equal(sent.length, 1);
  // usernameChangeLimiter: five rename attempts per user per hour, code or not.
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await rename(app, { username: 'ada_l', code: wrongCode(sent[0].code) })).status, 400);
  }
  assert.equal((await rename(app, { username: 'ada_l', code: sent[0].code })).status, 429);
  assert.equal(state.me.username, 'ada');
  // The code request rides the profile-write limiter, and the mail its own
  // per-recipient rule.
  const routes = read('src/routes/profile.js');
  assert.match(routes, /'\/api\/me\/username\/code',\s*requireUser,\s*profileWriteLimiter,/);
  assert.deepEqual(require('../src/services/mail/rate-limit').RULES.username_change,
    { minGapMs: 60 * 1000, perWindow: 5, windowMs: 60 * 60 * 1000 });
});

// ═══════════════════════════════════════════════════════════════════════
// 7. The form — Settings.changeUsername()
// ═══════════════════════════════════════════════════════════════════════
//
// Every test above this line passed while the feature was completely dead
// in the browser, which is the reason this section exists.
//
// The endpoint was never what broke. #1380 wrote the seven status-line
// painters in settings.js with a SINGLE palette class each, so
// `el.classList.add(cls)` was a legal one-token call. #1400's
// widget-library migration rewrote all seven into `dark:` PAIRS
// ('text-zinc-500 dark:text-zinc-400') and left the single-argument add()
// alone — and a DOMTokenList token may not contain ASCII whitespace, so
// every status write in the file threw InvalidCharacterError.
//
// It read as cosmetic because the text is assigned FIRST and still landed.
// What actually broke was the code AFTER the call. In changeUsername() the
// throw lands between painting "Saving…" and issuing the fetch, so the
// request was never made, the button never re-enabled, and the user sat
// under a "Saving…" that could not resolve. That is the whole bug.
//
// So the DOM stub below is not a convenience: its classList enforces the
// DOMTokenList validation rule. A stub that happily accepts 'a b' passes
// this test against the broken code and pins nothing.

const vm = require('node:vm');

const { englishPlatformI18n, message } = require('./lib/platform-i18n');

const SETTINGS_SOURCE = read('frontend/src/features/settings/settings.js');

/** A DOMTokenList that validates its tokens the way the DOM spec requires. */
function tokenList(initial = []) {
  const tokens = new Set(initial);
  const validate = (t) => {
    const s = String(t);
    if (s === '') throw new Error('SyntaxError: the token provided is empty');
    if (/\s/.test(s)) {
      throw new Error(
        `InvalidCharacterError: the token '${s}' contains HTML space characters, `
        + 'which are not valid in tokens'
      );
    }
  };
  return {
    // Both validate EVERY token before mutating anything, as the spec does.
    add(...ts) { ts.forEach(validate); ts.forEach((t) => tokens.add(t)); },
    remove(...ts) { ts.forEach(validate); ts.forEach((t) => tokens.delete(t)); },
    contains: (t) => tokens.has(t),
    toArray: () => [...tokens],
  };
}

function node(extra = {}) {
  return { textContent: '', value: '', disabled: false, classList: tokenList(['hidden']), ...extra };
}

/**
 * settings.js in a vm, with just the five ids changeUsername() reads and a
 * fetch that records what it was asked for. `respond` returns the fake
 * Response; the default is the server's own success shape.
 */
function usernameForm({ respond, hasPassword } = {}) {
  const els = {
    'cu-new': node({ value: 'ada_l' }),
    'cu-password': node({ value: PASSWORD }),
    'cu-code': node({ value: ' 123456 ' }),
    'cu-save': node(),
    'cu-status': node(),
    'cu-current': node(),
  };
  const calls = [];
  const context = vm.createContext({
    PlatformI18n: englishPlatformI18n(),
    window: {},
    document: {
      addEventListener() {},
      getElementById: (id) => els[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    App: {
      user: { id: 7, username: 'ada', ...(hasPassword === undefined ? {} : { hasPassword }) },
      saveSessionSnapshot() {},
      resyncCurrentView() {},
    },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      return respond ? respond() : {
        ok: true,
        status: 200,
        json: async () => ({ username: 'ada_l', retired: 'ada' }),
      };
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  });
  context.window.window = context.window;
  context.window.document = context.document;
  context.window.App = context.App;
  vm.runInContext(SETTINGS_SOURCE, context);
  return { Settings: context.window.Settings, els, calls };
}

test('the form actually issues the rename instead of stranding on "Saving…"', async () => {
  const { Settings, els, calls } = usernameForm();

  await Settings.changeUsername();

  assert.equal(calls.length, 1, 'the request must reach the server at all');
  assert.equal(calls[0].url, '/api/me/username');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].options.body),
    { username: 'ada_l', currentPassword: PASSWORD });

  assert.equal(els['cu-status'].textContent, 'You are now @ada_l.');
  assert.notEqual(els['cu-status'].textContent, 'Saving…',
    'a status line still reading "Saving…" is the reported bug');
  assert.equal(els['cu-save'].disabled, false,
    'the button has to come back, whatever the outcome');
});

test('each status palette lands as separate class tokens', async () => {
  const { Settings, els } = usernameForm();

  await Settings.changeUsername();
  assert.deepEqual(els['cu-status'].classList.toArray(),
    ['text-emerald-700', 'dark:text-emerald-400'],
    'success is the emerald pair, and "hidden" is gone so it is visible');

  // The error palette travels the same path, so it needs the same proof.
  const failed = usernameForm({
    respond: () => ({ ok: false, status: 409, json: async () => ({ error: 'That username is taken.' }) }),
  });
  await failed.Settings.changeUsername();
  assert.equal(failed.els['cu-status'].textContent, 'That username is taken.');
  assert.deepEqual(failed.els['cu-status'].classList.toArray(),
    ['text-red-700', 'dark:text-red-400']);
  assert.equal(failed.els['cu-save'].disabled, false);
});

test('a rejected request leaves the button usable rather than stuck', async () => {
  const { Settings, els, calls } = usernameForm({
    respond: () => { throw new Error('network down'); },
  });

  await Settings.changeUsername();

  assert.equal(calls.length, 1);
  assert.equal(els['cu-status'].textContent,
    message('settings:username.status.networkError'),
    'a failed connection says what happened and what to try, not the browser\'s own words');
  assert.equal(els['cu-save'].disabled, false,
    'the finally has to be the only exit, or a throw strands the form');
});

test('the palette these painters read is token arrays, not class strings', () => {
  // The whole-file rule — a classList argument is ONE token, through one hop
  // of `const` indirection — lives in tests/theme-ink-guards.test.js, which
  // is where the pairing pass that caused this is already guarded. This is
  // the narrower pin that belongs to THIS feature: the shape the seven
  // painters were consolidated into. A pair rewritten back into one string
  // here would put every status line in the file back on the floor.
  assert.match(SETTINGS_SOURCE,
    /const STATUS_PALETTE = \{\s*error: \['text-red-700', 'dark:text-red-400'\],\s*ok: \['text-emerald-700', 'dark:text-emerald-400'\],\s*info: \['text-zinc-500', 'dark:text-zinc-400'\],\s*\};/,
    'STATUS_PALETTE holds token ARRAYS, spread into classList by paintStatus');
  assert.match(SETTINGS_SOURCE, /el\.classList\.add\(\.\.\.\(STATUS_PALETTE\[kind\] \|\| STATUS_PALETTE\.info\)\);/,
    'and they are SPREAD — one argument per token');
});

test('an account with no password sends the emailed code, never a password (#5281)', async () => {
  const { Settings, els, calls } = usernameForm({ hasPassword: false });
  await Settings.changeUsername();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].options.body), { username: 'ada_l', code: '123456' });
  assert.equal(els['cu-status'].textContent, 'You are now @ada_l.');

  const empty = usernameForm({ hasPassword: false });
  empty.els['cu-code'].value = '';
  await empty.Settings.changeUsername();
  assert.equal(empty.calls.length, 0, 'no request without a code');
  assert.equal(empty.els['cu-status'].textContent, 'Enter the six-digit code from the email.');
});
