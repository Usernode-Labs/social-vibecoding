'use strict';

// tests/lib/schema-db.js ensureTemplate — the shared template's build lock is
// polled with a deadline, not waited on without one. Pinned here:
//
//   * a waiter that never gets the lock fails within its deadline, and its
//     message names the template and the process holding the lock;
//   * a waiter copies a template that is finished while the lock is still
//     held, without taking the lock itself: it returns that very database,
//     on its next look once the template is there. Its looks are recorded
//     and ordered against the hand-over, so no step here is timed;
//   * create() leaves the lock free, so the next suite is not delayed.
//
// Every case is skipped where no pg driver or server is available, as the
// postgres parts of tests/unit-suite-reuse.test.js are.

const test = require('node:test');
const assert = require('node:assert/strict');
const schemaDb = require('./lib/schema-db');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/postgres';

// How long a connection may take to open, and how long a pool may keep a
// query waiting for its one client. A shard's Postgres shares its CPUs with
// seven test files; at 3 s, pg-pool rejected a waiter's look that waited
// behind this file's own CREATE DATABASE (#7709), and a slow connect here
// skips the test. A server that is not there refuses at once whatever this
// is, so only a slow one waits it out, inside each test's 60 s budget.
// ensureTemplate's lock connection reads it off the pool it is given.
const CONNECT_TIMEOUT_MS = 20000;

async function connect() {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return null; }
  const pool = new Pool({ connectionString: DSN, connectionTimeoutMillis: CONNECT_TIMEOUT_MS, max: 1 });
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    await pool.end().catch(() => {});
    return { error: err.message || err.code || String(err) };
  }
  return { pool };
}

// A connection to one database on the same server. Advisory locks are per
// database, and schema-db's locker takes its lock in `postgres`.
function clientFor(database) {
  const { Client } = require('pg');
  const url = new URL(DSN);
  url.pathname = `/${database}`;
  return new Client({ connectionString: url.toString(), connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
}

// A promise's outcome as a value, so a waiter that fails while the test is
// busy elsewhere is reported by the assertion that reads it, with its own
// error, rather than as an unhandled rejection (#7709).
const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

// The admin a waiter is given, on a pool of its own, recording each look it
// takes for a template: the name it asked about, whether it was there, and
// when the look started on one clock with the test's own steps (`mark()`),
// so "after the template was there" is an order, not a time. Its own pool,
// because a pool of one shared with the test queued the waiter's look behind
// the test's CREATE DATABASE until pg-pool gave up on it (#7709).
function recordingAdmin(pool) {
  let clock = 0;
  const looks = [];
  const pending = [];
  const admin = {
    // ensureTemplate opens its lock connection with these settings.
    options: pool.options,
    async query(text, params) {
      const seq = (clock += 1);
      const res = await pool.query(text, params);
      if (/FROM pg_database WHERE datname = \$1/.test(String(text))) {
        looks.push({ seq, name: params[0], found: res.rowCount > 0 });
        for (const p of pending.splice(0)) {
          if (p.until(looks)) p.resolve();
          else pending.push(p);
        }
      }
      return res;
    },
  };
  return {
    admin,
    looks,
    mark: () => (clock += 1),
    // Resolves once `until(looks)` holds; never on a timer.
    seen: (until) => (until(looks) ? Promise.resolve() : new Promise((resolve) => pending.push({ until, resolve }))),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// How often these tests look again; every loop here stops at a deadline.
const POLL_MIN_MS = 50;
const POLL_MAX_MS = 150;
const pollDelay = () => POLL_MIN_MS + Math.random() * (POLL_MAX_MS - POLL_MIN_MS);
const identifier = /^[a-z_][a-z0-9_]*$/;

// Drop a template, waiting out a copy another process is still finishing.
// Only called while this process holds the build lock, so no builder can
// recreate the database underneath us.
async function dropDatabase(admin, name) {
  assert.match(name, identifier);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await admin.query(`ALTER DATABASE ${name} IS_TEMPLATE false`).catch((err) => {
        if (err.code !== '3D000') throw err;
      });
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      return;
    } catch (err) {
      if ((err.code !== '55006' && err.code !== '3D000') || attempt >= 200) throw err;
      await sleep(pollDelay());
    }
  }
}

// Copy a template, retrying while another process is closing a copy of it
// (55006) or it is briefly gone (3D000), as schema-db's own create() does.
async function copyDatabase(admin, to, from) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await admin.query(`CREATE DATABASE ${to} TEMPLATE ${from}`);
      return;
    } catch (err) {
      if ((err.code !== '55006' && err.code !== '3D000') || attempt >= 50) throw err;
      await sleep(pollDelay());
    }
  }
}

async function takeLock(client, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [schemaDb.LOCK_KEY]);
    if (rows[0].ok) return;
    if (Date.now() > deadline) throw new Error('schema-db-tests: could not take the template build lock');
    await sleep(pollDelay());
  }
}

// A schema-loaded template under a private name, to make the template the
// waiter finds a whole one: another suite may copy it the moment it appears.
async function saveTemplate(admin, source, saved) {
  await dropDatabase(admin, saved);
  const sourceExists = (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [source])).rowCount > 0;
  if (sourceExists) {
    await copyDatabase(admin, saved, source);
  } else {
    const before = process.env.USERNODE_TEST_SCHEMA_TEMPLATE;
    process.env.USERNODE_TEST_SCHEMA_TEMPLATE = '0';
    try {
      await schemaDb.create(admin, saved);
    } finally {
      if (before === undefined) delete process.env.USERNODE_TEST_SCHEMA_TEMPLATE;
      else process.env.USERNODE_TEST_SCHEMA_TEMPLATE = before;
    }
  }
  await admin.query(`ALTER DATABASE ${saved} WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`);
}

async function withLockWait(ms, fn) {
  const before = process.env.USERNODE_TEST_SCHEMA_LOCK_WAIT_MS;
  process.env.USERNODE_TEST_SCHEMA_LOCK_WAIT_MS = String(ms);
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.USERNODE_TEST_SCHEMA_LOCK_WAIT_MS;
    else process.env.USERNODE_TEST_SCHEMA_LOCK_WAIT_MS = before;
  }
}

test('postgres: create() leaves the build lock free', { timeout: 60000 }, async (t) => {
  const conn = await connect();
  if (!conn) return t.skip('the pg driver is not installed in this environment');
  if (conn.error) return t.skip(`no postgres reachable at ${DSN}: ${conn.error}`);
  const { pool: admin } = conn;
  const dbName = `schema_lock_create_${process.pid}`;
  t.after(async () => {
    await dropDatabase(admin, dbName).catch(() => {});
    await admin.end().catch(() => {});
  });
  await dropDatabase(admin, dbName);
  await schemaDb.create(admin, dbName);

  const copy = clientFor(dbName);
  await copy.connect();
  try {
    const { rows } = await copy.query("SELECT to_regclass('public.users') AS users");
    assert.ok(rows[0].users, 'the copied database has the users table');
  } finally {
    await copy.end().catch(() => {});
  }

  // Another process may be building the template for this window; wait for
  // it to let go, then the lock must be free: create() kept none of its own.
  const probe = clientFor('postgres');
  await probe.connect();
  try {
    let ok = false;
    for (let attempt = 0; attempt < 200 && !ok; attempt += 1) {
      const { rows } = await probe.query('SELECT pg_try_advisory_lock($1) AS ok', [schemaDb.LOCK_KEY]);
      ok = rows[0].ok;
      if (!ok) await sleep(pollDelay());
    }
    assert.equal(ok, true, 'the build lock is free after create()');
    await probe.query('SELECT pg_advisory_unlock($1)', [schemaDb.LOCK_KEY]).catch(() => {});
  } finally {
    await probe.end().catch(() => {});
  }
});

test('postgres: a waiter that never gets the build lock fails with the holder named', { timeout: 60000 }, async (t) => {
  const conn = await connect();
  if (!conn) return t.skip('the pg driver is not installed in this environment');
  if (conn.error) return t.skip(`no postgres reachable at ${DSN}: ${conn.error}`);
  const { pool: admin } = conn;
  const holder = clientFor('postgres');
  t.after(async () => {
    await holder.end().catch(() => {});
    await admin.end().catch(() => {});
  });
  await holder.connect();
  await takeLock(holder);
  // The template this call will look for must be missing, and only a lock
  // holder can build it.
  const { name: first } = schemaDb.schemaText();
  await dropDatabase(admin, first);
  const { name } = schemaDb.schemaText();
  if (name !== first) await dropDatabase(admin, name);

  const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
  await withLockWait(500, async () => {
    const started = Date.now();
    await assert.rejects(schemaDb.ensureTemplate(admin), (err) => {
      assert.match(err.message, /waited \d+ ms for template ut_schema_/);
      assert.match(err.message, new RegExp(`pid ${pid}\\b`), 'names the holder');
      return true;
    });
    assert.ok(Date.now() - started < 2000, 'bounded by the short wait');
  });
  await holder.query('SELECT pg_advisory_unlock($1)', [schemaDb.LOCK_KEY]).catch(() => {});
});

test('postgres: a waiter copies a template finished while the lock is held', { timeout: 60000 }, async (t) => {
  const conn = await connect();
  if (!conn) return t.skip('the pg driver is not installed in this environment');
  if (conn.error) return t.skip(`no postgres reachable at ${DSN}: ${conn.error}`);
  const { pool: admin } = conn;
  const { Pool } = require('pg');
  const waiterPool = new Pool({ connectionString: DSN, connectionTimeoutMillis: CONNECT_TIMEOUT_MS, max: 1 });
  const holder = clientFor('postgres');
  const saved = `ut_schema_save_${process.pid}`;
  t.after(async () => {
    await dropDatabase(admin, saved).catch(() => {});
    await holder.end().catch(() => {});
    await waiterPool.end().catch(() => {});
    await admin.end().catch(() => {});
  });
  await holder.connect();
  await takeLock(holder);
  const { rows: [{ pid: holderPid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
  const { name: source } = schemaDb.schemaText();
  await saveTemplate(admin, source, saved);
  const { name: first } = schemaDb.schemaText();
  await dropDatabase(admin, first);
  // The waiter must be looking at the missing template before it appears.
  const { name } = schemaDb.schemaText();
  if (name !== first) await dropDatabase(admin, name);
  const { rows: [{ oid: handedOver }] } = await admin.query('SELECT oid FROM pg_database WHERE datname = $1', [saved]);
  // The waiter's connection is open before it starts: its looks are polls,
  // not a connect.
  await waiterPool.query('SELECT 1');

  const rec = recordingAdmin(waiterPool);
  // The waiter's deadline. Nothing is timed against it: it only has to
  // outlast two looks and a rename on a loaded server, and it ends a broken
  // waiter well inside this test's 60 s budget.
  await withLockWait(30000, async () => {
    const outcome = settle(schemaDb.ensureTemplate(rec.admin));
    // It must be polling first: a second empty look is one from inside its
    // poll loop, after a refused lock (the first is the check it makes
    // before opening its lock connection).
    const polling = await Promise.race([
      rec.seen((looks) => looks.filter((l) => !l.found).length >= 2).then(() => true),
      outcome.then(() => false),
    ]);
    if (!polling) {
      const early = await outcome;
      assert.fail(`the waiter ended before it was seen polling for the missing template: ${early.error ? early.error.message : `it returned ${early.value}`}`);
    }
    // The template it is polling for: `name`, or the next window's if the
    // window turned since `name` was read. Either way it is missing.
    const wanted = rec.looks[0].name;
    assert.match(wanted, identifier);

    // Hand it over the way a builder does, whole and closed, renamed into
    // place, while the holder still has the build lock.
    await admin.query(`ALTER DATABASE ${saved} RENAME TO ${wanted}`);
    const appeared = rec.mark();
    const result = await outcome;
    assert.ifError(result.error);
    assert.equal(result.value, wanted, 'the waiter returned the template it was polling for');

    // It noticed the template on its next look, rather than at its deadline
    // or once the lock came free: every look but its last missed, the last
    // found it, and no look after that one began once the template was there.
    const { looks } = rec;
    assert.ok(looks.every((l) => l.name === wanted), 'every look was for the one template');
    assert.deepEqual(looks.slice(0, -1).filter((l) => l.found), [], 'it returned on the first look that found the template');
    assert.equal(looks[looks.length - 1].found, true, 'its last look found the template');
    const firstAfter = looks.findIndex((l) => l.seq > appeared);
    assert.ok(firstAfter === -1 || firstAfter === looks.length - 1, 'it looked once at most after the template appeared');
    // The database it returned is the one handed over, not one it built.
    const { rows: [returned] } = await admin.query('SELECT oid FROM pg_database WHERE datname = $1', [wanted]);
    assert.equal(returned && returned.oid, handedOver, 'the waiter returned the template it was handed');
  });
  // The holder kept the build lock throughout, so the waiter never had it.
  const { rows: lockHolders } = await admin.query(
    "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND objsubid = 1 AND granted",
    [schemaDb.LOCK_KEY]);
  assert.deepEqual(lockHolders.map((r) => r.pid), [holderPid], 'the holder still has the build lock, and only the holder');
  await holder.query('SELECT pg_advisory_unlock($1)', [schemaDb.LOCK_KEY]).catch(() => {});
  await dropDatabase(admin, saved);
});

