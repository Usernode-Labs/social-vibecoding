'use strict';

// tests/lib/schema-db.js ensureTemplate — the shared template's build lock is
// polled with a deadline, not waited on without one. Pinned here:
//
//   * a waiter that never gets the lock fails within its deadline, and its
//     message names the template and the process holding the lock;
//   * a waiter copies a template that is finished while the lock is still
//     held, without taking the lock itself;
//   * create() leaves the lock free, so the next suite is not delayed.
//
// Every case is skipped where no pg driver or server is available, as the
// postgres parts of tests/unit-suite-reuse.test.js are.

const test = require('node:test');
const assert = require('node:assert/strict');
const schemaDb = require('./lib/schema-db');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/postgres';

async function connect() {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return null; }
  const pool = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000, max: 1 });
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
  return new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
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
  const holder = clientFor('postgres');
  const saved = `ut_schema_save_${process.pid}`;
  t.after(async () => {
    await dropDatabase(admin, saved).catch(() => {});
    await holder.end().catch(() => {});
    await admin.end().catch(() => {});
  });
  await holder.connect();
  await takeLock(holder);
  const { name: source } = schemaDb.schemaText();
  await saveTemplate(admin, source, saved);
  const { name: first } = schemaDb.schemaText();
  await dropDatabase(admin, first);
  // The waiter must be looking at the missing template before it appears.
  const { name } = schemaDb.schemaText();
  if (name !== first) await dropDatabase(admin, name);

  let waiting = null;
  // Longer than a slow copy on a loaded server, and still bounded well
  // inside this test's 60 s budget: the waiter must not reach its deadline
  // while the copy it is waiting to see is still running.
  await withLockWait(30000, async () => {
    waiting = schemaDb.ensureTemplate(admin);
    // fixed wait: the waiter must see the lock held and the template missing first
    await sleep(200);
    // Hand the waiter the finished template under its real name, while the
    // holder still has the build lock. Copying the schema is what takes time
    // on a busy server, so time the waiter only from the moment the whole
    // template is there: it has to notice it, not wait out its poll.
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${saved}`);
    await admin.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`);
    const ready = Date.now();
    assert.equal(await waiting, name);
    assert.ok(Date.now() - ready < 5000, 'the waiter copied the finished template soon after it appeared');

    // The lock was never released to the waiter: another connection still
    // cannot take it.
    const probe = clientFor('postgres');
    await probe.connect();
    try {
      const { rows } = await probe.query('SELECT pg_try_advisory_lock($1) AS ok', [schemaDb.LOCK_KEY]);
      assert.equal(rows[0].ok, false, 'the holder still has the lock');
    } finally {
      await probe.end().catch(() => {});
    }
  });
  await holder.query('SELECT pg_advisory_unlock($1)', [schemaDb.LOCK_KEY]).catch(() => {});
  await dropDatabase(admin, saved);
});

