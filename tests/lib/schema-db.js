'use strict';

// A database with the platform's whole schema in it, copied from a template
// instead of loaded statement by statement.
//
// Hundreds of postgres suites start the same way: CREATE DATABASE, then run
// src/db/schema.sql (1.2 MB, ~420 tables) into it. That load took 1.7 s on
// an idle local PostgreSQL 17, and CREATE DATABASE ... TEMPLATE of the
// loaded result 0.14 s. So the first suite on a server that asks for the
// schema loads it once into a template named for the schema's content
// (`ut_schema_<sha>`), and every suite after copies it.
//
// What a copy holds is what the load would have left: the template is made
// by the same load into an empty database, is closed to connections once
// made (ALLOW_CONNECTIONS false, IS_TEMPLATE true), and is named by a hash of
// the schema file, so an edited schema makes a new template rather than
// reusing a stale one. schema.sql sets nothing at the database or role level
// (a copy would not carry it). Two things differ, by design and bounded:
//
//   * Rows the load stamps with NOW() (reference-data.js's *_since
//     settings, created_at defaults of the rows it inserts) carry the
//     template's build time, not the copy's. A template is used for
//     TEMPLATE_TTL_MS at most (its name carries the time window it was built
//     in), so those stamps are at most that old; on the platform every
//     shard's server is new, so they are as old as the shard.
//   * Sequences, OIDs and planner statistics are the template's, then move
//     on in each copy.
//
// A suite that tests the load itself (a first load, a migration replayed
// over it, DDL event triggers firing) keeps loading schema.sql itself.
//
//   const schemaDb = require('./lib/schema-db');
//   await schemaDb.create(admin, dbName);   // in place of CREATE DATABASE + the load
//
// `admin` is a pg Pool or Client on the server's maintenance database; the
// template is built through a connection of its own to it.
// USERNODE_TEST_SCHEMA_TEMPLATE=0 makes create() the plain CREATE DATABASE and
// load, for comparing the two.
//
// The template's build is serialised across every process using the server by
// an advisory lock. A process waits for it by polling with a deadline
// (LOCK_WAIT_MS), not with an unbounded lock wait: a stalled builder makes the
// waiter fail with the holder's identity rather than hang until the suite's
// own time runs out. A waiter that sees a finished template copies it without
// the lock, because a builder only renames a whole one.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = path.join(__dirname, '..', '..', 'src', 'db', 'schema.sql');
// Any constant both sides agree on: serialises the template's build across
// every process using this server.
const LOCK_KEY = 0x5c4e3a;
// How long one template is used before the next is built (see above).
const TEMPLATE_TTL_MS = 10 * 60 * 1000;
// How long a process waits for the build lock before giving up. It stays
// under the 60 s budget every postgres test has, leaving room to copy the
// template and run the test body. USERNODE_TEST_SCHEMA_LOCK_WAIT_MS
// overrides it with a positive integer; read once per call.
const LOCK_WAIT_MS = 40 * 1000;
// A waiter looks again every 50 to 150 ms, with jitter so waiters that
// started together do not try in lockstep.
const LOCK_POLL_MIN_MS = 50;
const LOCK_POLL_MAX_MS = 150;

function lockWaitMs() {
  const raw = process.env.USERNODE_TEST_SCHEMA_LOCK_WAIT_MS;
  if (raw == null || raw === '') return LOCK_WAIT_MS;
  const ms = Number(raw);
  return Number.isInteger(ms) && ms > 0 ? ms : LOCK_WAIT_MS;
}
// The suites that use this depend on the schema the way a suite that loads
// schema.sql itself does; scripts/test-changed.js reads this marker for
// every suite that requires this file.
// test:changed: when src/db/schema.sql src/db/migrations/ src/db/reference-data.js src/db/schema-source.js

let cached = null;
function schemaText(now = Date.now()) {
  if (!cached) {
    const text = fs.readFileSync(SCHEMA, 'utf8');
    cached = { text, hash: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16) };
  }
  const window = Math.floor(now / TEMPLATE_TTL_MS);
  return { text: cached.text, prefix: `ut_schema_${cached.hash}_`, name: `ut_schema_${cached.hash}_${window}` };
}

function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`schema-db: not a plain database name: ${JSON.stringify(name)}`);
  return name;
}

// The admin connection's own settings, pointed at another database. A URL
// keeps its query (sslmode and the like). A Client's parameters are read one
// by one: pg keeps the password off the enumerable properties.
function urlFor(admin, database) {
  const opts = (admin && admin.options) || (admin && admin.connectionParameters) || {};
  const extra = {};
  for (const key of ['ssl', 'options', 'connectionTimeoutMillis']) if (opts[key] != null) extra[key] = opts[key];
  if (extra.connectionTimeoutMillis == null && admin && admin.connectionTimeoutMillis) extra.connectionTimeoutMillis = admin.connectionTimeoutMillis;
  if (opts.connectionString) {
    const u = new URL(opts.connectionString);
    u.pathname = `/${database}`;
    return { ...extra, connectionString: String(u) };
  }
  return { ...extra, host: opts.host, port: opts.port, user: opts.user, password: opts.password, database };
}

async function ensureTemplate(admin) {
  const { text, name, prefix } = schemaText();
  const exists = async () => (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount > 0;
  if (await exists()) return name;
  const { Client } = require('pg');
  // Advisory locks are per database: every process takes it in `postgres`.
  const locker = new Client(urlFor(admin, 'postgres'));
  await locker.connect();
  let held = false;
  const waitMs = lockWaitMs();
  const started = Date.now();
  try {
    // Poll for the build lock instead of blocking on it: a stalled builder
    // must not hold every waiting suite until its test budget runs out.
    for (;;) {
      const { rows } = await locker.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY]);
      if (rows[0] && rows[0].ok) { held = true; break; }
      // A builder renames only a whole template, so a finished one can be
      // copied without the lock.
      if (await exists()) return name;
      const waited = Date.now() - started;
      if (waited >= waitMs) {
        // Best effort: say who is building, so the failure names the wait
        // rather than looking like the reuse logic itself.
        const holder = await locker.query(
          "SELECT l.pid, a.state, a.query_start FROM pg_locks l LEFT JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'advisory' AND l.objid = $1 AND l.granted LIMIT 1",
          [LOCK_KEY]).catch(() => ({ rows: [] }));
        const h = holder.rows[0];
        const who = h
          ? `the build lock is held by pid ${h.pid} (${h.state || 'unknown'}, since ${h.query_start ? new Date(h.query_start).toISOString() : 'unknown'})`
          : 'the build lock is held by another process that could not be read';
        throw new Error(`schema-db: waited ${waited} ms for template ${name}; ${who}`);
      }
      await new Promise((r) => setTimeout(r, LOCK_POLL_MIN_MS + Math.random() * (LOCK_POLL_MAX_MS - LOCK_POLL_MIN_MS)));
    }
    if (await exists()) return name;
    // Built under another name and renamed when whole, so no process ever
    // copies a half-loaded template.
    const building = `${name}_b${crypto.randomBytes(4).toString('hex')}`;
    await locker.query(`CREATE DATABASE ${quoteIdent(building)}`);
    const c = new Client(urlFor(admin, building));
    await c.connect();
    try {
      await c.query(text);
    } finally {
      await c.end();
    }
    await locker.query(`ALTER DATABASE ${quoteIdent(building)} WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`);
    await locker.query(`ALTER DATABASE ${quoteIdent(building)} RENAME TO ${quoteIdent(name)}`);
    // This schema's earlier windows, and builds a crash left: best effort, as
    // a copy may be under way from one. Another schema's templates are left
    // alone: another checkout may be using the same server.
    const { rows } = await locker.query('SELECT datname FROM pg_database WHERE starts_with(datname, $1) AND datname <> $2', [prefix, name]);
    for (const { datname } of rows) {
      if (!/^ut_schema_[0-9a-f]{16}_\d+(_b[0-9a-f]{8})?$/.test(datname)) continue;
      await locker.query(`ALTER DATABASE ${quoteIdent(datname)} IS_TEMPLATE false`).catch(() => {});
      await locker.query(`DROP DATABASE IF EXISTS ${quoteIdent(datname)}`).catch(() => {});
    }
    return name;
  } finally {
    // Unlock only what this call took: a waiter that returned on a finished
    // template holds nothing.
    if (held) await locker.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    await locker.end();
  }
}

/** CREATE DATABASE `name` holding the whole schema, as a load of schema.sql would. */
async function create(admin, name) {
  quoteIdent(name);
  if (process.env.USERNODE_TEST_SCHEMA_TEMPLATE === '0') {
    await admin.query(`CREATE DATABASE ${name}`);
    const { Client } = require('pg');
    const c = new Client(urlFor(admin, name));
    await c.connect();
    try { await c.query(schemaText().text); } finally { await c.end(); }
    return;
  }
  // A template "being accessed by other users" (55006) is one a builder is
  // still closing; one that no longer exists (3D000) was a past window's,
  // dropped by the builder of the next. Either way, look again.
  for (let attempt = 0; ; attempt += 1) {
    const template = await ensureTemplate(admin);
    try {
      await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
      return;
    } catch (err) {
      if (err && (err.code === '55006' || err.code === '3D000') && attempt < 50) {
        await new Promise((r) => setTimeout(r, 20 + Math.random() * 40));
        continue;
      }
      throw err;
    }
  }
}

module.exports = { create, ensureTemplate, schemaText, lockWaitMs, LOCK_KEY, LOCK_WAIT_MS };
