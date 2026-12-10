'use strict';

// The dev host's way into an app's database, as the data service's (the
// `tables` and `migrate` scopes of runtime/wasm/dsvc/src/fw.rs): logged in
// as <db>_wasm acting as <db>_fn, a table read in `BEGIN READ ONLY` with the
// person's settings and `SET LOCAL ROLE <db>_tbl`, a table write under its
// operation's lock and record in `_ops`, a data migration statement as
// <db>_mig with its record in `_homeroom_schema`. Values come back as the
// data service answers them: int8 as text, a time as epoch milliseconds, a
// date as text, json as JSON.

const crypto = require('node:crypto');
const { Pool, Client, types } = require('pg');
const S = require('../schema');

const TIMESTAMPTZ = 1184;
const TIMESTAMP = 1114;
const DATE = 1082;
const parseTime = types.getTypeParser(TIMESTAMPTZ);
const SERVICE_TYPES = {
  getTypeParser(oid, format) {
    if (oid === TIMESTAMPTZ || oid === TIMESTAMP) return (s) => parseTime(s).getTime();
    if (oid === DATE) return (s) => s;
    return types.getTypeParser(oid, format);
  },
};

// fw.rs, word for word.
const OPS_GET = 'SELECT reply, stmt FROM public._ops WHERE op = $1 AND seq = $2';
const OPS_PUT = 'INSERT INTO public._ops (op, seq, user_id, stmt, reply) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (op, seq) DO NOTHING';
const OP_LOCK = 'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))';
const MIGRATE_GET = "SELECT stmt FROM public._homeroom_schema WHERE kind = 'migrate' AND decl = $1 AND seq = $2";
const MIGRATE_PUT = "INSERT INTO public._homeroom_schema (kind, decl, seq, stmt) VALUES ('migrate', $1, $2, $3)";
const MIGRATE_TIMEOUT = "SET LOCAL statement_timeout = '300s'";

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** sha256(user ":" op), the key of an operation's records (fw.rs op_key). */
function opKey(user, op) {
  return sha256(`${user == null ? '' : user}:${op}`);
}

function personSettings(db, person) {
  const user = person.id == null ? '' : String(Math.trunc(Number(person.id)));
  const role = ['guest', 'signed_in', 'member', 'admin'].includes(person.role) ? person.role : 'guest';
  return `SET LOCAL homeroom."user" = '${user}'; SET LOCAL homeroom.role = '${role}'; SET LOCAL ROLE ${S.names.ident(S.roles(db).tbl)}`;
}

/** The connection settings of the data service's login for `db`. */
function serviceConfig({ url, db, password }) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  u.username = S.roles(db).wasm;
  u.password = password;
  return {
    connectionString: String(u),
    options: `-c role=${S.roles(db).fn} -c statement_timeout=30000 -c idle_in_transaction_session_timeout=15000`,
  };
}

class DataService {
  /**
   * `url`: the server (any database on it), `db` the app's database,
   * `password` its Wasm login's. `onChange()` is called after a commit that
   * changed an app table's rows (the live signal, B7).
   */
  constructor({ url, db, password, onChange = () => {} }) {
    this.db = db;
    this.onChange = onChange;
    this.pool = new Pool({ ...serviceConfig({ url, db, password }), types: SERVICE_TYPES, max: 8 });
    this.pool.on('error', () => {});
  }

  async withClient(fn) {
    const c = await this.pool.connect();
    let broken = null;
    try {
      return await fn(c);
    } catch (err) {
      try { await c.query('ROLLBACK'); } catch (e) { broken = e; }
      throw err;
    } finally {
      c.release(broken || undefined);
    }
  }

  /** A table read: { f, rows } (rows as arrays). */
  async read(person, sql, params) {
    return this.withClient(async (c) => {
      await c.query(`BEGIN READ ONLY; ${personSettings(this.db, person)}`);
      const r = await c.query({ text: sql, values: params, rowMode: 'array' });
      await c.query('COMMIT');
      return { f: r.fields.map((x) => x.name), rows: r.rows };
    });
  }

  /** A table write under its operation: the stored answer when it already ran. */
  async write(person, op, sql, params) {
    const key = opKey(person.id, op);
    const out = await this.withClient(async (c) => {
      await c.query('BEGIN');
      await c.query(OP_LOCK, [key]);
      const stored = await c.query(OPS_GET, [key, 0]);
      if (stored.rows.length) {
        await c.query('ROLLBACK');
        return { answer: JSON.parse(stored.rows[0].reply), changed: false };
      }
      await c.query(personSettings(this.db, person));
      const r = await c.query({ text: sql, values: params, rowMode: 'array' });
      await c.query(`SET LOCAL ROLE ${S.names.ident(S.roles(this.db).fn)}`);
      const answer = { f: r.fields.map((x) => x.name), rows: r.rows };
      const put = await c.query(OPS_PUT, [key, 0, person.id == null ? null : String(person.id), sha256(sql), JSON.stringify(answer)]);
      if (put.rowCount === 0) {
        await c.query('ROLLBACK');
        const again = await c.query(OPS_GET, [key, 0]);
        return { answer: JSON.parse(again.rows[0].reply), changed: false };
      }
      await c.query('COMMIT');
      return { answer, changed: r.rowCount > 0 };
    });
    if (out.changed) this.onChange();
    return out.answer;
  }

  async close() {
    await this.pool.end().catch(() => {});
  }
}

/**
 * The schema step's `runStatement` for data migrations (B8), as the data
 * service's `migrate` scope runs one: its own transaction as <db>_mig, a
 * statement already recorded for its `decl` and `seq` not run again.
 */
function migrationRunner({ url, db, password }) {
  return async ({ decl, seq, sql, stmt }) => {
    const c = new Client(serviceConfig({ url, db, password }));
    c.on('error', () => {});
    await c.connect();
    try {
      await c.query(`BEGIN; ${MIGRATE_TIMEOUT}; SET LOCAL ROLE ${S.names.ident(S.roles(db).mig)}`);
      const done = await c.query(MIGRATE_GET, [decl, String(seq)]);
      if (done.rows.length) {
        await c.query('ROLLBACK');
        if (done.rows[0].stmt !== stmt) {
          throw Object.assign(new Error('the migration statement changed after it ran'), { code: 'retry_diverged' });
        }
        return;
      }
      await c.query(sql);
      await c.query(MIGRATE_PUT, [decl, String(seq), stmt]);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await c.end().catch(() => {});
    }
  };
}

module.exports = { DataService, migrationRunner, serviceConfig, opKey, personSettings, OPS_GET, OPS_PUT, OP_LOCK, MIGRATE_GET, MIGRATE_PUT };
