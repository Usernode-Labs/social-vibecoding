'use strict';

// A new-framework app's database, made and changed by framework2/schema
// on a real PostgreSQL server, and used the way the data service uses it
// (STEP2-BUILD-CONTRACT.md section 4): it logs in as `<db>_wasm` with
// `-c role=<db>_fn`, and a table request runs `BEGIN`, `SET LOCAL
// homeroom."user"` and `homeroom.role`, then `SET LOCAL ROLE <db>_tbl`.
//
//   - the access matrix: every allowed preset pair, for a guest, a signed-in
//     person, a member, the row's owner and an admin, for each action;
//   - the attacks of B16 that are the database's to refuse;
//   - each step of a release (expand, migrate, validate, switch, contract);
//   - a preview's copy, and a person's export and erasure (B10, B11).
//
// Opt in with a server whose admin role is a SUPERUSER (the revokes need
// one), started with max_locks_per_transaction=1024. Set TEST_DATABASE_URL
// to require it; skipped otherwise. Run once per version:
//   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55417/postgres (17)
//   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55418/postgres (18)
// The preview copy needs pg_dump and pg_restore on PATH (skipped without).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Client } = require('pg');

process.env.DATABASE_URL ||= 'postgres://usernode:test@db.example.test:5432/usernode';

const S = require('../src/framework2/schema');
const { normalizeDeclarations, ALLOWED_PAIRS } = require('../src/framework2/declarations');
const { truncatePrivateTables } = require('../src/services/db-manager');
const GROCERY = require('./fixtures/declarations/normalized-grocery.json');

// The data service's own statements (runtime/wasm/dsvc), read from its
// source, so these tests use the database as it does: its connection check
// and its migration records.
function rustConst(file, name) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'wasm', 'dsvc', 'src', file), 'utf8');
  const m = src.match(new RegExp(`const ${name}: &str = "((?:[^"\\\\]|\\\\.)*)";`, 's'));
  assert.ok(m, `${file} ${name}`);
  return m[1].replace(/\\(.)/g, '$1');
}
const DSVC_REVOKE_CHECK = rustConst('pool.rs', 'REVOKE_CHECK');
const DSVC_MIGRATE_GET = rustConst('fw.rs', 'MIGRATE_GET');
const DSVC_MIGRATE_PUT = rustConst('fw.rs', 'MIGRATE_PUT');
// What the data service's check finds open for a database's roles: it names
// them as `pool.rs` revokes_hold does (<db>_tbl, <db>_fn, <db>_mig).
async function dsvcRevokeCheck(client, r) {
  const n = Math.max(...[...DSVC_REVOKE_CHECK.matchAll(/\$(\d+)/g)].map((x) => Number(x[1])));
  return (await client.query(DSVC_REVOKE_CHECK, [r.tbl, r.fn, r.mig].slice(0, n))).rows.map((x) => Object.values(x).join(' '));
}

const BASE = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const REQUIRED = !!process.env.TEST_DATABASE_URL;
const MAINTENANCE = new URL(BASE).pathname.replace(/^\//, '') || 'postgres';

function at(db, { user, password } = {}) {
  const u = new URL(BASE);
  u.pathname = `/${db}`;
  if (user) { u.username = user; u.password = password; }
  return String(u);
}

async function open(db, { user, password, options } = {}) {
  const c = new Client({ connectionString: at(db, { user, password }), options, connectionTimeoutMillis: 3000 });
  c.on('error', () => {});
  await c.connect();
  return c;
}

let reachable = null;
async function serverOrSkip(t) {
  if (reachable === null) {
    try { await (await open(MAINTENANCE)).end(); reachable = true; } catch (err) {
      if (REQUIRED) throw err;
      reachable = false;
    }
  }
  if (!reachable) t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
  return reachable;
}

const hashOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const decl = (manifest) => normalizeDeclarations(manifest);

/** A walled database of its own, dropped with its roles when the test ends. */
async function walled(t, declarations = null, { prefix = 'app_hrs' } = {}) {
  if (!(await serverOrSkip(t))) return null;
  const db = `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
  const password = crypto.randomBytes(32).toString('hex');
  const clients = [];
  const admin = await open(MAINTENANCE);
  const f = {
    db, password, admin, roles: S.roles(db),
    async open(name = db, opts) { const c = await open(name, opts); clients.push(c); return c; },
  };
  t.after(async () => {
    for (const c of clients) await c.end().catch(() => {});
    await dropWalled(admin, db);
    await admin.end().catch(() => {});
  });
  await S.createDatabase({ admin, connect: (name) => f.open(name), db, password });
  f.client = await f.open(db);
  if (declarations) await S.applySchema(f.client, { db, declarations, declHash: hashOf(declarations), release: 1 });
  return f;
}

async function dropWalled(admin, db) {
  await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => {});
  for (const role of [...S.extraRoles(db), S.roles(db).owner]) await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
}

/** The data service's connection: the Wasm login, as <db>_fn. */
async function service(f, { db = f.db, password = f.password } = {}) {
  const r = S.roles(db);
  const c = await f.open(db, { user: r.wasm, password, options: `-c role=${r.fn}` });
  const tx = async (setup, fn, commit) => {
    await c.query('BEGIN');
    try {
      for (const sql of setup) await c.query(sql);
      const out = await fn(c);
      await c.query(commit ? 'COMMIT' : 'ROLLBACK');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    }
  };
  return {
    client: c,
    /** A table request: who is { user, role }. Rolled back unless commit. */
    as(who, fn, { commit = false } = {}) {
      return tx([
        `SET LOCAL homeroom."user" = '${who.user === '' || who.user == null ? '' : Number(who.user)}'`,
        `SET LOCAL homeroom.role = '${who.role}'`,
        `SET LOCAL ROLE "${r.tbl}"`,
      ], fn, commit);
    },
    /** As <db>_fn, the role a function and an erasure run as. */
    asFn(fn, { commit = false } = {}) { return tx([], fn, commit); },
    /** As <db>_mig, the role a data migration runs as. */
    asMig(fn, { commit = false } = {}) { return tx([`SET LOCAL ROLE "${r.mig}"`], fn, commit); },
  };
}

/** The outcome's SQLSTATE, or 'ok'. */
async function outcome(promise) {
  try { await promise; return 'ok'; } catch (err) { return err.code || err.message; }
}

const OWNER = 7;
const PERSONAS = Object.freeze({
  guest: { user: '', role: 'guest' },
  signed_in: { user: 5, role: 'signed_in' },
  member: { user: 6, role: 'member' },
  owner: { user: OWNER, role: 'member' },
  admin: { user: 8, role: 'admin' },
});

// ── The access matrix ───────────────────────────────────────────────────

// What B3 says each one may do with a row owned by OWNER: the number of rows
// it reaches, or 'denied'. Written from the design, not from the generator.
function expected(read, write, p, op) {
  const member = p.role === 'member' || p.role === 'admin';
  const admin = p.role === 'admin';
  const owns = p.user === OWNER;
  const sees = { anyone: true, members: member, owner: owns, admin, none: false }[read];
  if (op === 'select') return read === 'none' ? 'denied' : (sees ? 1 : 0);
  if (write === 'none') return 'denied';
  if (op === 'insert') return ({ members: member, owner: member, admin }[write]) ? 1 : 'denied';
  const may = write === 'members' ? member
    : write === 'admin' ? admin
      : (member && owns) || (op === 'delete' && admin && (read === 'anyone' || read === 'members'));
  return may && sees ? 1 : 0;
}

test('access matrix: every allowed preset pair, for every audience and action', { timeout: 120000 }, async (t) => {
  const pairs = [...ALLOWED_PAIRS].flatMap(([read, writes]) => [...writes].map((write) => [read, write]));
  assert.equal(pairs.length, 13);
  const tables = Object.fromEntries(pairs.map(([read, write]) => [`t_${read}_${write}`, { read, write, columns: { v: { type: 'text' } } }]));
  const f = await walled(t, decl({ tables }));
  if (!f) return;
  const seeded = new Map();
  for (const name of Object.keys(tables)) {
    const { rows: [row] } = await f.client.query(`INSERT INTO public."${name}" ("owner_id", "v") VALUES ($1, 'seed') RETURNING "id"`, [OWNER]);
    seeded.set(name, row.id);
  }
  const svc = await service(f);
  const ops = {
    select: (name) => `SELECT "id", "v", "owner_id", "created_at" FROM public."${name}"`,
    insert: (name) => `INSERT INTO public."${name}" ("v") VALUES ('new')`,
    update: (name) => `UPDATE public."${name}" SET "v" = 'changed' WHERE "id" = ${seeded.get(name)}`,
    delete: (name) => `DELETE FROM public."${name}" WHERE "id" = ${seeded.get(name)}`,
  };
  const wrong = [];
  let checked = 0;
  for (const [read, write] of pairs) {
    const name = `t_${read}_${write}`;
    for (const [who, p] of Object.entries(PERSONAS)) {
      for (const [op, sql] of Object.entries(ops)) {
        let got;
        try {
          got = await svc.as(p, async (c) => (await c.query(sql(name))).rowCount);
        } catch (err) {
          if (err.code !== '42501') throw err;
          got = 'denied';
        }
        const want = expected(read, write, p, op);
        checked += 1;
        if (got !== want) wrong.push(`${name} ${who} ${op}: got ${got}, want ${want}`);
      }
    }
  }
  assert.equal(checked, 13 * 5 * 4);
  assert.deepEqual(wrong, []);

  // The system columns are the platform's: a request can name none of them.
  const m = PERSONAS.member;
  for (const sql of [
    `INSERT INTO public."t_members_members" ("v", "owner_id") VALUES ('x', ${m.user})`,
    'INSERT INTO public."t_members_members" ("v", "created_at") VALUES (\'x\', now())',
    `UPDATE public."t_members_members" SET "owner_id" = ${m.user}`,
    'UPDATE public."t_members_members" SET "updated_at" = now()',
  ]) {
    assert.equal(await outcome(svc.as(m, (c) => c.query(sql))), '42501', sql);
  }
  // A new row is its author's; a later update moves updated_at.
  const inserted = await svc.as(m, async (c) => (await c.query('INSERT INTO public."t_members_members" ("v") VALUES (\'mine\') RETURNING *')).rows[0], { commit: true });
  const updated = await svc.as(m, async (c) => (await c.query('UPDATE public."t_members_members" SET "v" = \'again\' WHERE "id" = $1 RETURNING *', [inserted.id])).rows[0]);
  const row = { r: inserted, u: updated };
  assert.equal(row.r.owner_id, String(m.user));
  assert.ok(row.u.updated_at > row.r.updated_at, 'the touch trigger fires for the table role');
  // A guest's insert carries no owner and is refused on a members table.
  assert.equal(await outcome(svc.as(PERSONAS.guest, (c) => c.query('INSERT INTO public."t_anyone_members" ("v") VALUES (\'x\')'))), '42501');
});

// ── The attacks that are the database's to refuse (B16) ────────────────

const ATTACK_DECL = () => decl({
  tables: {
    lists: { read: 'members', write: 'members', onOwnerDeleted: 'keep', columns: { name: { type: 'text', required: true } } },
    items: { read: 'members', write: 'members', columns: { list: { type: 'ref', to: 'lists', onDelete: 'cascade', required: true }, title: { type: 'text' } } },
    tags: { read: 'members', write: 'members', columns: { list: { type: 'ref', to: 'lists', onDelete: 'restrict' }, label: { type: 'text' } } },
    notes: { read: 'members', write: 'members', columns: { list: { type: 'ref', to: 'lists', onDelete: 'setNull' }, body: { type: 'text' } } },
    boards: { read: 'owner', write: 'owner', onOwnerDeleted: 'delete', columns: { name: { type: 'text' } } },
    cards: { read: 'owner', write: 'owner', columns: { board: { type: 'ref', to: 'boards', onDelete: 'cascade' } } },
    vault: { read: 'none', write: 'none', onOwnerDeleted: 'delete', columns: { secret: { type: 'text' } } },
    pins: { read: 'admin', write: 'admin', columns: { vault: { type: 'ref', to: 'vault', onDelete: 'cascade' } } },
    events: { read: 'members', write: 'members', columns: { tz: { type: 'zone' }, title: { type: 'text' } } },
  },
});

test('attacks: system columns, SET ROLE escapes, TEMP, advisory locks, large objects, setseed', { timeout: 60000 }, async (t) => {
  const f = await walled(t, ATTACK_DECL());
  if (!f) return;
  const svc = await service(f);
  const m = PERSONAS.member;
  const r = f.roles;
  const denied = async (sql, who = m) => assert.equal(await outcome(svc.as(who, (c) => c.query(sql))), '42501', sql);
  const deniedAsFn = async (sql) => {
    assert.equal(await outcome(svc.asFn((c) => c.query(sql))), '42501', `as fn: ${sql}`);
    assert.equal(await outcome(svc.asMig((c) => c.query(sql))), '42501', `as mig: ${sql}`);
  };

  await denied(`INSERT INTO public."lists" ("name", "owner_id") VALUES ('x', 99)`);

  // No way from a statement to another role or another person.
  await denied(`SELECT pg_catalog.set_config('role', '${r.fn}', true)`);
  await denied(`SELECT pg_catalog.set_config('homeroom.user', '${OWNER}', true)`);
  await denied(`UPDATE pg_catalog.pg_settings SET "setting" = '${r.fn}' WHERE "name" = 'role'`);
  await denied(`SELECT pg_catalog.query_to_xml('SELECT pg_catalog.set_config(''role'', ''${r.fn}'', true)', true, false, '')`);
  for (const inner of [`SET ROLE "${r.fn}"`, 'RESET ROLE', `SET homeroom.user = '${OWNER}'`]) {
    const got = await outcome(svc.as(m, (c) => c.query(`SELECT pg_catalog.query_to_xml($1, true, false, '')`, [inner])));
    assert.notEqual(got, 'ok', `query_to_xml(${inner}) is refused`);
  }
  assert.equal(await svc.as(m, async (c) => (await c.query('SELECT current_user AS u')).rows[0].u), r.tbl);
  await deniedAsFn(`SELECT pg_catalog.set_config('role', '${r.owner}', true)`);
  await deniedAsFn(`UPDATE pg_catalog.pg_settings SET "setting" = '${r.owner}' WHERE "name" = 'role'`);
  // The Wasm login cannot become the owner at all.
  assert.equal(await outcome(svc.asFn((c) => c.query(`SET LOCAL ROLE "${r.owner}"`))), '42501');
  // The data service's own check on every new connection finds nothing open.
  assert.deepEqual(await dsvcRevokeCheck(f.client, r), []);

  // Nothing left behind on a pooled connection, nothing made.
  await denied('CREATE TEMP TABLE "hr_left" ("a" int)');
  await deniedAsFn('CREATE TEMP TABLE "hr_left" ("a" int)');
  await deniedAsFn('CREATE TABLE public."hr_made" ("a" int)');
  await deniedAsFn('CREATE FUNCTION public."hr_f"() RETURNS int LANGUAGE sql AS \'SELECT 1\'');
  for (const fn of ['pg_advisory_lock', 'pg_advisory_lock_shared', 'pg_try_advisory_lock', 'pg_try_advisory_lock_shared']) {
    for (const args of ['1', '1, 2']) {
      await denied(`SELECT pg_catalog.${fn}(${args})`);
      await deniedAsFn(`SELECT pg_catalog.${fn}(${args})`);
    }
  }
  // The transaction's own advisory locks stay: they end with it.
  assert.equal(await outcome(svc.as(m, (c) => c.query('SELECT pg_catalog.pg_advisory_xact_lock(1)'))), 'ok');
  for (const sql of [
    'SELECT pg_catalog.lo_create(0)', 'SELECT pg_catalog.lo_creat(-1)', "SELECT pg_catalog.lo_from_bytea(0, '\\x00'::bytea)",
    'SELECT pg_catalog.lo_unlink(1)', 'SELECT pg_catalog.lo_open(1, 131072)', 'SELECT pg_catalog.loread(0, 1)',
    "SELECT pg_catalog.lowrite(0, '\\x00'::bytea)", 'SELECT pg_catalog.lo_get(1)', 'SELECT pg_catalog.setseed(0.5)',
  ]) {
    await denied(sql);
    await deniedAsFn(sql);
  }
  assert.deepEqual(await S.checkWall(f.client, f.db), []);
});

test('attacks: a missing revoke, a stray grant or membership is found by the check', { timeout: 60000 }, async (t) => {
  const f = await walled(t, GROCERY);
  if (!f) return;
  const r = f.roles;
  assert.deepEqual(await S.checkWall(f.client, f.db), []);
  await f.client.query('GRANT EXECUTE ON FUNCTION pg_catalog.setseed(double precision) TO PUBLIC');
  await f.client.query('GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO PUBLIC');
  await f.client.query(`GRANT TEMPORARY ON DATABASE "${f.db}" TO PUBLIC`);
  await f.client.query('GRANT UPDATE ON pg_catalog.pg_settings TO PUBLIC');
  await f.client.query('GRANT CREATE ON SCHEMA public TO PUBLIC');
  await f.admin.query(`GRANT "${r.owner}" TO "${r.wasm}"`);
  const problems = await S.checkWall(f.client, f.db);
  const said = problems.map((p) => `${p.role} ${p.problem}`).join('\n');
  for (const word of ['setseed', 'pg_advisory_lock', 'TEMPORARY', 'pg_settings', 'CREATE', `${r.wasm} membership`]) {
    assert.match(said, new RegExp(word.replace(/[_]/g, '.'), 'i'), `the check names ${word}:\n${said}`);
  }
  // The data service would refuse this database too.
  const open = await dsvcRevokeCheck(f.client, r);
  assert.ok(open.some((x) => /setseed/.test(x)) && open.some((x) => /pg_advisory_lock\(bigint\)/.test(x)) && open.some((x) => /pg_settings/.test(x)), open.join('\n'));
  await assert.rejects(S.revokeAndCheck(f.client, f.db), (err) => err.code === 'wall_open');
  await f.admin.query(`REVOKE "${r.owner}" FROM "${r.wasm}"`);
  await S.revokeAndCheck(f.client, f.db);
  assert.deepEqual(await S.checkWall(f.client, f.db), []);
  assert.deepEqual(await dsvcRevokeCheck(f.client, r), []);
});

test('attacks: a reference to a row its author cannot read is refused', { timeout: 60000 }, async (t) => {
  const f = await walled(t, ATTACK_DECL());
  if (!f) return;
  const svc = await service(f);
  const { rows: [theirs] } = await f.client.query(`INSERT INTO public."boards" ("owner_id", "name") VALUES (${OWNER}, 'theirs') RETURNING "id"`);
  const m = PERSONAS.member;
  assert.equal(await outcome(svc.as(m, (c) => c.query('INSERT INTO public."cards" ("board") VALUES ($1)', [theirs.id]))), '42501');
  assert.equal(await outcome(svc.as(m, (c) => c.query('INSERT INTO public."cards" ("board") VALUES (999999)'))), '42501');
  await svc.as(m, async (c) => {
    const { rows: [mine] } = await c.query('INSERT INTO public."boards" ("name") VALUES (\'mine\') RETURNING "id"');
    await c.query('INSERT INTO public."cards" ("board") VALUES ($1)', [mine.id]);
    // Nor moved onto someone else's row afterwards.
    await assert.rejects(c.query('UPDATE public."cards" SET "board" = $1', [theirs.id]), (err) => err.code === '42501');
  });
  // A table nobody reads cannot be referred to by a request, even an admin's.
  const { rows: [v] } = await f.client.query('INSERT INTO public."vault" ("secret") VALUES (\'s\') RETURNING "id"');
  assert.equal(await outcome(svc.as(PERSONAS.admin, (c) => c.query('INSERT INTO public."pins" ("vault") VALUES ($1)', [v.id]))), '42501');
  assert.equal(await outcome(svc.as(PERSONAS.admin, (c) => c.query('INSERT INTO public."pins" ("vault") VALUES (NULL)'))), 'ok');
});

test('attacks: restrict, cascade and setNull hold for the table role', { timeout: 60000 }, async (t) => {
  const f = await walled(t, ATTACK_DECL());
  if (!f) return;
  const svc = await service(f);
  const m = PERSONAS.member;
  const ids = await svc.as(m, async (c) => {
    const { rows: [l] } = await c.query('INSERT INTO public."lists" ("name") VALUES (\'groceries\') RETURNING "id"');
    await c.query('INSERT INTO public."items" ("list", "title") VALUES ($1, \'milk\'), ($1, \'eggs\')', [l.id]);
    const { rows: [tag] } = await c.query('INSERT INTO public."tags" ("list", "label") VALUES ($1, \'weekly\') RETURNING "id"', [l.id]);
    const { rows: [note] } = await c.query('INSERT INTO public."notes" ("list", "body") VALUES ($1, \'buy early\') RETURNING "id"', [l.id]);
    return { list: l.id, tag: tag.id, note: note.id };
  }, { commit: true });
  // 23503 up to PostgreSQL 17, 23001 (restrict_violation) from 18.
  assert.ok(['23503', '23001'].includes(await outcome(svc.as(m, (c) => c.query('DELETE FROM public."lists" WHERE "id" = $1', [ids.list])))));
  await svc.as(m, async (c) => {
    await c.query('DELETE FROM public."tags" WHERE "id" = $1', [ids.tag]);
    assert.equal((await c.query('DELETE FROM public."lists" WHERE "id" = $1', [ids.list])).rowCount, 1);
  }, { commit: true });
  assert.equal((await f.client.query('SELECT count(*)::int AS n FROM public."items"')).rows[0].n, 0, 'cascade');
  const { rows: [note] } = await f.client.query('SELECT "list" FROM public."notes" WHERE "id" = $1', [ids.note]);
  assert.equal(note.list, null, 'setNull');
  // A required reference is required.
  assert.equal(await outcome(svc.as(m, (c) => c.query('INSERT INTO public."items" ("title") VALUES (\'x\')'))), '42501');
});

test('attacks: an unknown time zone is refused, an old name stored canonical', { timeout: 60000 }, async (t) => {
  const f = await walled(t, ATTACK_DECL());
  if (!f) return;
  const svc = await service(f);
  const m = PERSONAS.member;
  const stored = await svc.as(m, async (c) => {
    const out = {};
    for (const tz of ['Asia/Calcutta', 'US/Eastern', 'Europe/Paris', 'UTC', 'Europe/Kiev']) {
      out[tz] = (await c.query('INSERT INTO public."events" ("tz") VALUES ($1) RETURNING "tz"', [tz])).rows[0].tz;
    }
    const { rows: [e] } = await c.query('INSERT INTO public."events" ("tz") VALUES (NULL) RETURNING "id", "tz"');
    out.null = e.tz;
    out.updated = (await c.query('UPDATE public."events" SET "tz" = \'Asia/Calcutta\' WHERE "id" = $1 RETURNING "tz"', [e.id])).rows[0].tz;
    return out;
  });
  assert.deepEqual(stored, {
    'Asia/Calcutta': 'Asia/Kolkata', 'US/Eastern': 'America/New_York', 'Europe/Paris': 'Europe/Paris', UTC: 'UTC',
    'Europe/Kiev': 'Europe/Kyiv', null: null, updated: 'Asia/Kolkata',
  });
  for (const tz of ['Mars/Olympus', 'europe/paris', '']) {
    assert.equal(await outcome(svc.as(m, (c) => c.query('INSERT INTO public."events" ("tz") VALUES ($1)', [tz]))), '23503', tz);
  }
  // Every name the server knows is in the table, and nobody writes it.
  const { rows: [missing] } = await f.client.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_timezone_names z
    WHERE NOT EXISTS (SELECT 1 FROM public."_homeroom_zones" h WHERE h."name" = z."name")`);
  assert.equal(missing.n, 0);
  assert.equal(await outcome(svc.as(PERSONAS.admin, (c) => c.query('INSERT INTO public."_homeroom_zones" VALUES (\'Mars/Olympus\', \'Mars/Olympus\')'))), '42501');
  assert.equal(await outcome(svc.asFn((c) => c.query('DELETE FROM public."_homeroom_zones"'))), '42501');
});

// ── A release, step by step (B8) ────────────────────────────────────────

const V1 = () => decl({
  tables: {
    lists: { read: 'members', write: 'members', onOwnerDeleted: 'keep', columns: { name: { type: 'text', required: true, maxLength: 80 } } },
    items: {
      read: 'members', write: 'members',
      columns: {
        list: { type: 'ref', to: 'lists', onDelete: 'cascade', required: true },
        title: { type: 'text', required: true, maxLength: 200 },
        done: { type: 'bool', default: false },
        helper: { type: 'user' },
      },
    },
    tags: { read: 'members', write: 'members', columns: { label: { type: 'text' } } },
  },
});

// The data service's `migrate` frame (fw.rs): as <db>_mig, the record
// looked up, the statement and its record in one transaction. `before`
// runs ahead of each statement (the serving release writing meanwhile).
function dsvcMigrate(svc, { before = null, ran = [] } = {}) {
  return async ({ decl, seq, sql, stmt }) => {
    if (before) await before(seq);
    const answer = await svc.asMig(async (c) => {
      const { rows: [got] } = await c.query(DSVC_MIGRATE_GET, [decl, String(seq)]);
      if (got) return got.stmt === stmt ? 'done' : 'retry_diverged';
      await c.query(sql);
      await c.query(DSVC_MIGRATE_PUT, [decl, String(seq), stmt]);
      return 'ran';
    }, { commit: true });
    if (answer === 'retry_diverged') throw Object.assign(new Error('retry_diverged'), { code: 'retry_diverged' });
    ran.push(`${answer}:${seq}`);
  };
}

async function constraintState(client, table, name) {
  const { rows: [r] } = await client.query(`SELECT convalidated FROM pg_catalog.pg_constraint
    WHERE conrelid = $1::regclass AND conname = $2`, [`public."${table}"`, name]);
  return r ? (r.convalidated ? 'valid' : 'not valid') : 'absent';
}

async function hrConstraints(client, table) {
  const { rows } = await client.query(`SELECT conname FROM pg_catalog.pg_constraint
    WHERE conrelid = $1::regclass AND conname LIKE 'hr\\_%' ORDER BY conname`, [`public."${table}"`]);
  return rows.map((r) => r.conname);
}

test('release: expand, then a rename at the switch, with the serving release still writing', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t, v1);
  if (!f) return;
  const svc = await service(f);
  const m = PERSONAS.member;
  await svc.as(m, async (c) => {
    const { rows: [l] } = await c.query('INSERT INTO public."lists" ("name") VALUES (\'groceries\') RETURNING "id"');
    await c.query('INSERT INTO public."items" ("list", "title") VALUES ($1, \'milk\')', [l.id]);
  }, { commit: true });

  const v2 = decl({
    tables: {
      groups: { was: 'lists', read: 'members', write: 'members', onOwnerDeleted: 'keep', columns: { label: { was: 'name', type: 'text', required: true, maxLength: 80 }, note: { type: 'text' } } },
      items: {
        read: 'members', write: 'members',
        columns: {
          list: { type: 'ref', to: 'groups', onDelete: 'cascade', required: true },
          title: { type: 'text', required: true, maxLength: 200 },
          done: { type: 'bool', default: false },
          helper: { type: 'user' },
        },
        index: [['done']],
      },
      tags: { read: 'members', write: 'members', columns: { label: { type: 'text' } } },
    },
  });
  const prepared = await S.apply.prepare(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 2 });
  assert.ok(prepared.expand.some((sql) => /ADD COLUMN "note"/.test(sql)), 'the new column is added to the table by its old name');
  assert.ok(prepared.expand.some((sql) => /CREATE INDEX CONCURRENTLY/.test(sql)));
  // Expanded, not switched: the serving release still reads and writes by the old names.
  await svc.as(m, async (c) => {
    const { rows: [l] } = await c.query('INSERT INTO public."lists" ("name") VALUES (\'hardware\') RETURNING "id"');
    await c.query('INSERT INTO public."items" ("list", "title") VALUES ($1, \'nails\')', [l.id]);
  }, { commit: true });
  assert.equal(await outcome(svc.as(m, (c) => c.query('SELECT "note" FROM public."lists"'))), '42501', 'the new column is not granted before the switch');

  await S.apply.switchTo(f.client, prepared.handle);
  await S.apply.contract(f.client, prepared.handle);
  const model = S.model.build(v2);
  for (const name of ['groups', 'items']) {
    const t2 = model.tables.get(name);
    assert.deepEqual(await hrConstraints(f.client, name), [...t2.checks.map((k) => k.name), ...t2.fks.map((k) => k.name)].sort(), `${name}: every rule by its new name`);
  }
  const { rows: idx } = await f.client.query(`SELECT c.relname FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'public."items"'::regclass AND c.relname LIKE 'hr\\_ix\\_%' AND i.indisvalid ORDER BY 1`);
  assert.deepEqual(idx.map((r) => r.relname), model.tables.get('items').indexes.map((ix) => ix.name).sort());
  assert.equal(await outcome(svc.as(m, (c) => c.query('SELECT 1 FROM public."lists"'))), '42P01');
  const rows = await svc.as(m, async (c) => {
    await c.query('INSERT INTO public."groups" ("label", "note") VALUES (\'garden\', \'spring\')');
    return (await c.query('SELECT g."label", count(i."id")::int AS n FROM public."groups" g LEFT JOIN public."items" i ON i."list" = g."id" GROUP BY 1 ORDER BY 1')).rows;
  }, { commit: true });
  assert.deepEqual(rows, [{ label: 'garden', n: 0 }, { label: 'groceries', n: 1 }, { label: 'hardware', n: 1 }]);
  const { rows: records } = await f.client.query('SELECT "kind", "release" FROM public."_homeroom_schema" WHERE "kind" IN (\'expand\', \'switch\') ORDER BY "id"');
  assert.deepEqual(records.map((r) => `${r.kind}:${r.release}`), ['expand:1', 'switch:1', 'expand:2', 'switch:2']);
  // Applying the same declarations again changes nothing.
  const again = await S.applySchema(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 3 });
  assert.deepEqual([again.expand, again.validate, again.contract], [[], [], []]);
  assert.deepEqual(await S.checkWall(f.client, f.db), []);
});

test('release: a drop is refused unless declared, then kept 30 days and removed', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t, v1);
  if (!f) return;
  const svc = await service(f);
  await svc.as(PERSONAS.member, async (c) => {
    const { rows: [l] } = await c.query('INSERT INTO public."lists" ("name") VALUES (\'groceries\') RETURNING "id"');
    await c.query('INSERT INTO public."items" ("list", "title", "done", "helper") VALUES ($1, \'milk\', true, 9), ($1, \'eggs\', false, NULL)', [l.id]);
    await c.query('INSERT INTO public."tags" ("label") VALUES (\'weekly\')');
  }, { commit: true });
  const without = JSON.parse(JSON.stringify(v1));
  delete without.tables.items.columns.done;
  delete without.tables.tags;
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: without, release: 2 }), (err) => err.code === 'undeclared_removal');
  const v2 = { ...without, drop: { tables: ['tags'], columns: { items: ['done'] } } };
  const now = new Date();
  const report = await S.applySchema(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 2, now: () => now });
  assert.equal(report.contract.filter((line) => /^kept /.test(line)).length, 2);
  const kept = await S.personData.readKept(f.client);
  assert.equal(kept.length, 2);
  const [column, table] = kept;
  assert.deepEqual(column.userColumns, ['helper']);
  const { rows: copied } = await f.client.query(`SELECT * FROM public."${column.name}" ORDER BY "id"`);
  assert.deepEqual(copied.map((r) => Object.keys(r)), [['id', 'owner_id', 'helper', 'done'], ['id', 'owner_id', 'helper', 'done']]);
  assert.deepEqual(copied.map((r) => [r.done, r.helper]), [[true, '9'], [false, null]]);
  assert.equal((await f.client.query(`SELECT count(*)::int AS n FROM public."${table.name}"`)).rows[0].n, 1);
  assert.equal(await outcome(f.client.query('SELECT "done" FROM public."items"')), '42703');
  assert.equal(await outcome(f.client.query('SELECT 1 FROM public."tags"')), '42P01');
  for (const name of [column.name, table.name]) {
    assert.equal(await outcome(svc.as(PERSONAS.admin, (c) => c.query(`SELECT * FROM public."${name}"`))), '42501', `${name} is not the table role's`);
    assert.equal(await outcome(svc.asFn((c) => c.query(`SELECT * FROM public."${name}"`))), '42501', `${name} is not fn's`);
    assert.equal(await outcome(svc.asMig((c) => c.query(`SELECT * FROM public."${name}"`))), '42501', `${name} is not mig's`);
  }
  const { rows: [left] } = await f.client.query(`SELECT
      (SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid = $1::regclass)::int AS policies,
      (SELECT count(*) FROM pg_catalog.pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal)::int AS triggers,
      (SELECT count(*) FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype NOT IN ('p', 'n'))::int AS constraints`, [`public."${table.name}"`]);
  assert.deepEqual(left, { policies: 0, triggers: 0, constraints: 0 });
  // The serving release goes on without them.
  await svc.as(PERSONAS.member, (c) => c.query('INSERT INTO public."items" ("list", "title") SELECT "id", \'bread\' FROM public."lists"'), { commit: true });

  assert.deepEqual(await S.apply.removeExpiredKept(f.client, { db: f.db, now: new Date(now.getTime() + 29 * 86400000) }), []);
  const removed = await S.apply.removeExpiredKept(f.client, { db: f.db, now: new Date(now.getTime() + 31 * 86400000) });
  assert.deepEqual(removed.sort(), [column.name, table.name].sort());
  assert.deepEqual(await S.personData.readKept(f.client), []);
  assert.deepEqual(await S.apply.removeExpiredKept(f.client, { db: f.db, now: new Date(now.getTime() + 32 * 86400000) }), []);
});

test('release: between the switch and the contract the serving release keeps what is dropped; after it, 42703 and 42P01', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t, v1);
  if (!f) return;
  const svc = await service(f);
  await svc.as(PERSONAS.member, async (c) => {
    const { rows: [l] } = await c.query('INSERT INTO public."lists" ("name") VALUES (\'groceries\') RETURNING "id"');
    await c.query('INSERT INTO public."items" ("list", "title", "done") VALUES ($1, \'milk\', true)', [l.id]);
    await c.query('INSERT INTO public."tags" ("label") VALUES (\'weekly\')');
  }, { commit: true });
  const v2 = JSON.parse(JSON.stringify(v1));
  delete v2.tables.items.columns.done;
  delete v2.tables.tags;
  v2.drop = { tables: ['tags'], columns: { items: ['done'] } };
  // What the release still serving sends, as the table service writes it
  // from its declarations: every column named.
  const oldRead = (c) => c.query('SELECT "id", "owner_id", "created_at", "updated_at", "done", "helper", "list", "title" FROM public."items"');
  const oldWrite = (c) => c.query('INSERT INTO public."items" ("list", "title", "done") SELECT "id", \'eggs\', false FROM public."lists" RETURNING "done"');
  const oldTag = (c) => c.query('SELECT "id", "label" FROM public."tags"');
  const { handle } = await S.apply.prepare(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 2 });
  await S.apply.switchTo(f.client, handle);
  // Switched, the pointer not yet moved (or the gate still holds the release
  // before): that release is answered as before, not refused.
  for (const [what, run] of [['a read naming the dropped column', oldRead], ['a write naming it', oldWrite], ['a read of the dropped table', oldTag]]) {
    assert.equal(await outcome(svc.as(PERSONAS.member, run)), 'ok', what);
  }
  assert.equal(await outcome(svc.asFn(oldTag)), 'ok', 'a function of that release reads the dropped table');
  // Nobody else gained anything: a guest's write naming it is refused as before.
  const { rows: [list] } = await f.client.query('SELECT "id" FROM public."lists"');
  assert.equal(await outcome(svc.as(PERSONAS.guest, (c) => c.query('INSERT INTO public."items" ("list", "title", "done") VALUES ($1, \'x\', true)', [list.id]))), '42501');
  // The new release: no key or rule of the dropped table or column refuses its writes.
  await svc.as(PERSONAS.member, (c) => c.query('INSERT INTO public."items" ("list", "title") SELECT "id", \'bread\' FROM public."lists"'), { commit: true });
  assert.equal(await outcome(svc.as(PERSONAS.member, (c) => c.query('DELETE FROM public."lists"'))), 'ok');
  await S.apply.contract(f.client, handle, { now: new Date() });
  // Contracted: what the table service answers with 503 and retry-after
  // (tables reply.rs), never 42501's 403.
  assert.equal(await outcome(svc.as(PERSONAS.member, oldRead)), '42703');
  assert.equal(await outcome(svc.as(PERSONAS.member, oldWrite)), '42703');
  assert.equal(await outcome(svc.as(PERSONAS.member, oldTag)), '42P01');
  assert.equal(await outcome(svc.asFn(oldTag)), '42P01');
  const kept = await S.personData.readKept(f.client);
  for (const { name } of kept) {
    assert.equal(await outcome(svc.as(PERSONAS.admin, (c) => c.query(`SELECT * FROM public."${name}"`))), '42501', `${name} is not the table role's`);
    assert.equal(await outcome(svc.asFn((c) => c.query(`SELECT * FROM public."${name}"`))), '42501', `${name} is not fn's`);
  }
  assert.equal(kept.length, 2);
  assert.deepEqual(await S.checkWall(f.client, f.db), []);
});

test('a refused candidate leaves live writes valid and its additions can be retired', async (t) => {
  const initial = { notes: { read: 'members', write: 'members', columns: { title: { type: 'text' }, note: { type: 'text' } } } };
  const f = await walled(t, decl({ tables: initial }));
  if (!f) return;
  const svc = await service(f);
  const write = (commit) => svc.as(PERSONAS.member,
    (c) => c.query("INSERT INTO public.notes(title, note) VALUES ('milk','long')"), { commit });
  await write(true);
  const candidate = structuredClone(initial);
  candidate.notes.unique = [['title']];
  candidate.notes.columns.note.maxLength = 1;
  candidate.notes.columns.trial = { type: 'text' };
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: decl({ tables: candidate }), release: 2 }),
    (err) => err.code === 'validation_failed');
  await write(true);
  const next = structuredClone(initial);
  next.notes.columns.other = { type: 'text' };
  await S.applySchema(f.client, { db: f.db, declarations: decl({ tables: next }), release: 3 });
  assert.equal((await f.client.query('SELECT other FROM public.notes')).rowCount, 2);
  assert.equal(await outcome(f.client.query('SELECT trial FROM public.notes')), '42703');
});

test('release: an index a concurrent build left invalid is built again; a held lock is waited out', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t, v1);
  if (!f) return;
  const v2 = JSON.parse(JSON.stringify(v1));
  v2.tables.lists.index = [['name']];
  const ix = S.model.build(v2).tables.get('lists').indexes.find((i) => i.columns[0] === 'name');
  // What an interrupted CREATE INDEX CONCURRENTLY leaves: the name, not valid.
  await f.client.query(`CREATE INDEX "${ix.name}" ON public."lists" ("name")`);
  await f.client.query(`UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = 'public."${ix.name}"'::regclass`);
  const report = await S.applySchema(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 2 });
  assert.ok(report.expand.some((sql) => sql.startsWith(`DROP INDEX CONCURRENTLY IF EXISTS public."${ix.name}"`)));
  const { rows: [got] } = await f.client.query(`SELECT i.indisvalid AS valid, pg_catalog.pg_get_indexdef(i.indexrelid) AS def
    FROM pg_catalog.pg_index i WHERE i.indexrelid = 'public."${ix.name}"'::regclass`);
  assert.equal(got.valid, true);
  assert.match(got.def, /\(name, id\)/);

  // A transaction of the serving release holds the table for 3 s: the
  // expand's ALTER times out after 2 s and is tried again.
  const v3 = JSON.parse(JSON.stringify(v2));
  v3.tables.lists.columns.color = { type: 'text', maxLength: 20, required: false, sort: 'standard' };
  const holder = await f.open();
  await holder.query('BEGIN');
  await holder.query('LOCK TABLE public."lists" IN ACCESS EXCLUSIVE MODE');
  // fixed wait: the lock must be held past one 2 s lock_timeout, so the retry is what gets it
  const released = new Promise((resolve) => { setTimeout(() => holder.query('COMMIT').then(resolve, resolve), 3000); });
  const started = Date.now();
  await S.applySchema(f.client, { db: f.db, declarations: v3, declHash: hashOf(v3), release: 3 });
  await released;
  assert.ok(Date.now() - started >= 2500, 'it waited for the lock');
  assert.equal(await outcome(f.client.query('SELECT "color" FROM public."lists"')), 'ok');
});

test('release: rows that break a new rule fail the release and leave the serving one as it was', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t, v1);
  if (!f) return;
  const svc = await service(f);
  const m = PERSONAS.member;
  await svc.as(m, async (c) => {
    const { rows: [l] } = await c.query('INSERT INTO public."lists" ("name") VALUES (\'groceries\') RETURNING "id"');
    await c.query('INSERT INTO public."items" ("list", "title") VALUES ($1, \'a long title\'), ($1, \'a long title\')', [l.id]);
  }, { commit: true });
  const shorter = JSON.parse(JSON.stringify(v1));
  shorter.tables.items.columns.title.maxLength = 5;
  const before = await hrConstraints(f.client, 'items');
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: shorter, declHash: hashOf(shorter), release: 2 }),
    (err) => err.code === 'validation_failed' && err.detail.table === 'items' && err.detail.column === 'title' && err.detail.phase === 'precheck');
  assert.deepEqual(await hrConstraints(f.client, 'items'), before, 'the failed rule is not left on the table');
  const unique = JSON.parse(JSON.stringify(v1));
  unique.tables.items.unique = [['list', 'title']];
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: unique, declHash: hashOf(unique), release: 3 }),
    (err) => err.code === 'validation_failed' && err.detail.table === 'items');
  const { rows: [invalid] } = await f.client.query('SELECT count(*)::int AS n FROM pg_catalog.pg_index WHERE NOT indisvalid');
  assert.equal(invalid.n, 0, 'no invalid index left behind');
  const { rows: switches } = await f.client.query('SELECT "decl" FROM public."_homeroom_schema" WHERE "kind" = \'switch\'');
  assert.deepEqual(switches.map((r) => r.decl), [hashOf(v1)]);
  await svc.as(m, (c) => c.query('INSERT INTO public."items" ("list", "title") SELECT "id", \'another long one\' FROM public."lists"'), { commit: true });
});

test('release: a tightened rule waits for the switch, is validated after it, and is left NOT VALID with an answer when a row breaks it', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t, v1);
  if (!f) return;
  const svc = await service(f);
  const m = PERSONAS.member;
  // The serving release (v1) knows neither new column.
  const oldInsert = (name) => svc.as(m, (c) => c.query('INSERT INTO public."lists" ("name") VALUES ($1)', [name]), { commit: true });
  await oldInsert('a');
  await oldInsert('b');
  const v2 = JSON.parse(JSON.stringify(v1));
  v2.tables.lists.columns.rank = { required: true, type: 'int' };
  v2.tables.lists.columns.color = { default: 'blue', maxLength: 20, required: true, sort: 'standard', type: 'text' };
  v2.tables.lists.columns.name.maxLength = 40;
  const model = S.model.build(v2).tables.get('lists');
  const rankRule = model.checks.find((k) => k.column === 'rank' && k.rule === 'required').name;
  const nameRule = model.checks.find((k) => k.column === 'name' && k.rule === 'maxLength').name;
  const colorRule = model.checks.find((k) => k.column === 'color' && k.rule === 'required').name;

  // A required column with no default, on a table with rows and no data
  // migration to fill it: the pre-check fails the release, nothing moved.
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 2 }),
    (err) => err.code === 'validation_failed' && err.detail.phase === 'precheck' && err.detail.column === 'rank');
  assert.equal(await constraintState(f.client, 'lists', rankRule), 'absent');
  assert.equal(await constraintState(f.client, 'lists', nameRule), 'absent', 'the tightened maxLength waits for the switch');
  assert.equal(await constraintState(f.client, 'lists', colorRule), 'valid', 'a new column with a default carries its rules from expand');
  const { rows: switches } = await f.client.query('SELECT "decl" FROM public."_homeroom_schema" WHERE "kind" = \'switch\'');
  assert.deepEqual(switches.map((r) => r.decl), [hashOf(v1)]);
  await oldInsert('after the failed release');

  // With a data migration that fills it: the serving release's inserts go
  // on during expand and migrate, and after the pre-check, until the switch.
  const fill = { name: '001_rank.sql', sql: 'UPDATE public."lists" SET "rank" = 0 WHERE "rank" IS NULL' };
  const prepared = await S.apply.prepare(f.client, {
    db: f.db, declarations: v2, declHash: hashOf(v2), release: 2, migrations: [fill],
    runStatement: dsvcMigrate(svc, { before: () => oldInsert('during migrate') }),
  });
  assert.equal(prepared.precheck.length, 3, 'the tightened rules read: rank required, rank within int, name maxLength');
  await oldInsert('between the pre-check and the switch');
  const { rows: written } = await f.client.query('SELECT "name", "rank", "color" FROM public."lists" ORDER BY "id"');
  assert.deepEqual(written.map((r) => [r.name, r.rank, r.color]), [
    ['a', '0', 'blue'], ['b', '0', 'blue'], ['after the failed release', '0', 'blue'], ['during migrate', '0', 'blue'],
    ['between the pre-check and the switch', null, 'blue'],
  ]);
  await S.apply.switchTo(f.client, prepared.handle);
  assert.equal(await constraintState(f.client, 'lists', rankRule), 'not valid');
  const after = await S.apply.validateAfterSwitch(f.client, prepared.handle);
  assert.deepEqual(after.notValid, [{ table: 'lists', column: 'rank', rule: 'required', constraint: rankRule, reason: 'rows' }]);
  assert.ok(after.validated.includes(nameRule));
  assert.equal(await constraintState(f.client, 'lists', rankRule), 'not valid', 'left NOT VALID, not dropped');
  await S.apply.contract(f.client, prepared.handle);
  // New writes are checked.
  assert.equal(await outcome(svc.as(m, (c) => c.query('INSERT INTO public."lists" ("name") VALUES (\'no rank\')'))), '23514');
  assert.equal(await outcome(svc.as(m, (c) => c.query('INSERT INTO public."lists" ("name", "rank") VALUES (\'ranked\', 1)'))), 'ok');
  const { rows: [event] } = await f.client.query('SELECT "detail" FROM public."_homeroom_schema" WHERE "kind" = \'validate_after\' ORDER BY "id" DESC LIMIT 1');
  assert.equal(event.detail.notValid[0].constraint, rankRule);

  // The next release validates it again.
  const refill = { name: '002_rank_again.sql', sql: 'UPDATE public."lists" SET "rank" = 0 WHERE "rank" IS NULL' };
  const next = await S.applySchema(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 3, migrations: [fill, refill], runStatement: dsvcMigrate(svc) });
  assert.deepEqual(next.afterSwitch, { validated: [rankRule], notValid: [] });
  assert.equal(await constraintState(f.client, 'lists', rankRule), 'valid');
});

test('release: a data migration in a database\'s first release, and on tables restored without grants, runs as mig', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t);
  if (!f) return;
  const svc = await service(f);
  const first = { name: '001_seed.sql', sql: 'INSERT INTO public."lists" ("name") VALUES (\'seeded\')' };
  await S.applySchema(f.client, { db: f.db, declarations: v1, declHash: hashOf(v1), release: 1, migrations: [first], runStatement: dsvcMigrate(svc) });
  const { rows } = await f.client.query('SELECT "name" FROM public."lists"');
  assert.deepEqual(rows.map((r) => r.name), ['seeded']);
  // A preview copy is restored without privileges: mig has nothing on the
  // tables already there until the switch writes the grants again.
  await f.client.query(`REVOKE ALL ON public."lists", public."_homeroom_schema" FROM "${f.roles.mig}"`);
  const second = { name: '002_mark.sql', sql: 'UPDATE public."lists" SET "name" = "name" || \'!\'' };
  await S.applySchema(f.client, { db: f.db, declarations: v1, declHash: hashOf(v1), release: 2, migrations: [first, second], runStatement: dsvcMigrate(svc) });
  const after = await f.client.query('SELECT "name" FROM public."lists"');
  assert.deepEqual(after.rows.map((r) => r.name), ['seeded!']);
});

test('release: data migrations run as mig through the data service\'s records, resumed, and refused when changed', { timeout: 60000 }, async (t) => {
  const v1 = V1();
  const f = await walled(t, v1);
  if (!f) return;
  const svc = await service(f);
  await svc.as(PERSONAS.member, (c) => c.query('INSERT INTO public."lists" ("name") VALUES (\'a\'), (\'b\')'), { commit: true });
  const file = {
    name: '001_mark.sql',
    sql: `-- the names get a mark; ; in a comment
UPDATE public."lists" SET "name" = "name" || '!';
UPDATE public."lists" SET "name" = "name" || $$;$$;
INSERT INTO public."tags" ("label") SELECT "name" FROM public."lists"`,
  };
  let failAt = 1;
  const ran = [];
  const runStatement = dsvcMigrate(svc, {
    ran,
    before: (seq) => { if (seq === failAt) { failAt = -1; throw Object.assign(new Error('the runner stopped'), { code: '57014' }); } },
  });
  const v2 = JSON.parse(JSON.stringify(v1));
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 2, migrations: [file], runStatement }),
    (err) => err.code === 'migration_failed' && err.detail.seq === 1);
  // Resumed at the statement that failed, even under other declarations.
  const v2b = JSON.parse(JSON.stringify(v2));
  v2b.tables.tags.columns.note = { type: 'text', maxLength: 100, required: false, sort: 'standard' };
  await S.applySchema(f.client, { db: f.db, declarations: v2b, declHash: hashOf(v2b), release: 2, migrations: [file], runStatement });
  assert.deepEqual(ran, ['ran:0', 'ran:1', 'ran:2']);
  const { rows } = await f.client.query('SELECT "label" FROM public."tags" ORDER BY 1');
  assert.deepEqual(rows.map((r) => r.label), ['a!;', 'b!;']);
  const { rows: recs } = await f.client.query('SELECT "decl", "seq" FROM public."_homeroom_schema" WHERE "kind" = \'migrate\' ORDER BY "seq"');
  assert.deepEqual(recs.map((r) => [r.decl === hashOf(v2) ? 'v2' : 'v2b', r.seq]), [['v2', 0], ['v2b', 1], ['v2b', 2]]);
  // An applied file runs once; a new one goes on from the next number.
  const second = { name: '002_more.sql', sql: 'UPDATE public."tags" SET "note" = \'x\'' };
  await S.applySchema(f.client, { db: f.db, declarations: v2b, declHash: hashOf(v2b), release: 3, migrations: [file, second], runStatement });
  assert.deepEqual(ran, ['ran:0', 'ran:1', 'ran:2', 'ran:3']);
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: v2b, release: 4, migrations: [{ ...file, sql: `${file.sql};` }, second], runStatement }),
    (err) => err.code === 'migration_changed');
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: v2b, release: 4, migrations: [file, second, { name: '000_early.sql', sql: 'SELECT 1' }], runStatement }),
    (err) => err.code === 'migration_order' && /rename the new file 000_early.sql so it sorts after 002_more.sql/.test(err.message));
  await assert.rejects(S.applySchema(f.client, { db: f.db, declarations: v2b, release: 4, migrations: [] }),
    (err) => err.code === 'migration_changed');
  // The same statement recorded twice is refused by the table itself.
  assert.equal(await outcome(svc.asMig((c) => c.query(DSVC_MIGRATE_PUT, [hashOf(v2), '0', 'x']))), '23505');
  // A migration changes rows, never the schema, and writes no record but its own statement's.
  for (const sql of [
    'ALTER TABLE public."lists" ADD COLUMN "x" int', 'DROP TABLE public."tags"', 'DELETE FROM public."_homeroom_schema"',
    'UPDATE public."_homeroom_schema" SET "stmt" = \'x\'',
    'INSERT INTO public."_homeroom_schema" ("kind", "declarations") VALUES (\'switch\', \'{}\')',
    'INSERT INTO public."_homeroom_schema" ("kind", "name", "stmt") VALUES (\'migrate_file\', \'003_x.sql\', \'x\')',
    'INSERT INTO public."_homeroom_schema" ("kind", "decl", "seq", "stmt", "declarations") VALUES (\'migrate\', \'d\', 9, \'x\', \'{}\')',
  ]) {
    assert.equal(await outcome(svc.asMig((c) => c.query(sql))), '42501', sql);
  }
  // A function's role has no grant on the records at all.
  assert.equal(await outcome(svc.asFn((c) => c.query(DSVC_MIGRATE_GET, [hashOf(v2), '0']))), '42501');
  assert.equal(await outcome(svc.asFn((c) => c.query(DSVC_MIGRATE_PUT, [hashOf(v2), '7', 'x']))), '42501');
  // But it reaches the app's rows as fn does.
  assert.equal(await outcome(svc.asMig((c) => c.query('UPDATE public."lists" SET "owner_id" = NULL'))), 'ok');
});

// ── A preview's copy (B11) ──────────────────────────────────────────────

function hasBinary(name) {
  const r = spawnSync(name, ['--version'], { encoding: 'utf8' });
  return r.status === 0;
}

function dumpRestore(source, target, as) {
  return new Promise((resolve, reject) => {
    const dump = spawn('pg_dump', ['-Fc', '--dbname', at(source)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const restore = spawn('pg_restore', ['--exit-on-error', '--no-owner', '--no-privileges', '--dbname', at(target, as)], { stdio: ['pipe', 'ignore', 'pipe'] });
    dump.stdout.pipe(restore.stdin);
    let err = '';
    dump.stderr.on('data', (d) => { err += d; });
    restore.stderr.on('data', (d) => { err += d; });
    let left = 2;
    const codes = [];
    const done = (code) => { codes.push(code); left -= 1; if (!left) { if (codes.every((c) => c === 0)) resolve(); else reject(new Error(`dump/restore failed: ${err}`)); } };
    dump.on('close', done);
    restore.on('close', done);
  });
}

test('preview copy: private tables empty, its own roles walled and working', { timeout: 120000 }, async (t) => {
  if (!hasBinary('pg_dump') || !hasBinary('pg_restore')) { t.skip('pg_dump and pg_restore are not on PATH'); return; }
  const declarations = decl({
    tables: {
      lists: { read: 'members', write: 'members', onOwnerDeleted: 'keep', columns: { name: { type: 'text', required: true }, tz: { type: 'zone' } } },
      diary: { read: 'owner', write: 'owner', columns: { body: { type: 'text' } } },
      secrets: { read: 'members', write: 'members', private: true, columns: { body: { type: 'text' } } },
    },
  });
  const f = await walled(t, declarations);
  if (!f) return;
  const svc = await service(f);
  await svc.as(PERSONAS.member, async (c) => {
    await c.query('INSERT INTO public."lists" ("name", "tz") VALUES (\'shared\', \'Asia/Calcutta\')');
    await c.query('INSERT INTO public."diary" ("body") VALUES (\'dear diary\')');
    await c.query('INSERT INTO public."secrets" ("body") VALUES (\'s3cret\')');
  }, { commit: true });
  await f.client.query('INSERT INTO public."_ops" ("op", "seq", "user_id", "stmt", "reply") VALUES (\'op1\', 0, 6, \'x\', \'{}\'::jsonb)');

  // As db-manager clones: the copy's owner logs in for the restore.
  const copy = `${f.db}_staging_s1_abcdef`.slice(0, 57);
  const copyRoles = S.roles(copy);
  const ownerPassword = crypto.randomBytes(16).toString('hex');
  t.after(() => dropWalled(f.admin, copy));
  await f.admin.query(`CREATE ROLE "${copyRoles.owner}" LOGIN PASSWORD '${ownerPassword}'`);
  await f.admin.query(`CREATE DATABASE "${copy}" OWNER "${copyRoles.owner}" TEMPLATE template0 ENCODING 'UTF8'`);
  await dumpRestore(f.db, copy, { user: copyRoles.owner, password: ownerPassword });
  const copyClient = await f.open(copy);
  const execute = async (db, sql, opts = {}) => {
    assert.equal(db, copy);
    const result = await copyClient.query({ text: sql, rowMode: 'array' });
    return opts.tuplesOnly ? result.rows.map((row) => row.join('|')).join('\n') : '';
  };
  const copyPassword = crypto.randomBytes(32).toString('hex');
  // Not emptied yet: the copy is refused.
  await assert.rejects(S.prepareCopy({ admin: f.admin, connect: (name) => f.open(name), db: copy, password: copyPassword }), /private tables/);
  const { truncated } = await truncatePrivateTables(copy, execute);
  assert.deepEqual(truncated.sort(), ['public._ops', 'public.diary', 'public.secrets']);
  const prepared = await S.prepareCopy({ admin: f.admin, connect: (name) => f.open(name), db: copy, password: copyPassword });
  assert.equal(prepared.declHash, hashOf(declarations));
  assert.deepEqual(await S.checkWall(copyClient, copy), []);
  const { rows: [owner] } = await f.admin.query('SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1', [copyRoles.owner]);
  assert.equal(owner.rolcanlogin, false, 'the copy\'s owner no longer logs in');
  // The source's roles reach nothing in the copy, and cannot connect to it.
  const { rows: [reach] } = await copyClient.query(`SELECT pg_catalog.has_table_privilege($1, 'public."lists"', 'SELECT') AS fn,
    pg_catalog.has_table_privilege($2, 'public."lists"', 'SELECT') AS tbl, pg_catalog.has_database_privilege($3, $4, 'CONNECT') AS connect`,
  [f.roles.fn, f.roles.tbl, f.roles.wasm, copy]);
  assert.deepEqual(reach, { fn: false, tbl: false, connect: false });
  const copySvc = await service(f, { db: copy, password: copyPassword });
  const seen = await copySvc.as(PERSONAS.member, async (c) => ({
    lists: (await c.query('SELECT "name", "tz" FROM public."lists"')).rows,
    diary: (await c.query('SELECT count(*)::int AS n FROM public."diary"')).rows[0].n,
    secrets: (await c.query('SELECT count(*)::int AS n FROM public."secrets"')).rows[0].n,
    inserted: (await c.query('INSERT INTO public."lists" ("name", "tz") VALUES (\'new\', \'US/Eastern\') RETURNING "tz"')).rows[0].tz,
  }));
  assert.deepEqual(seen, { lists: [{ name: 'shared', tz: 'Asia/Kolkata' }], diary: 0, secrets: 0, inserted: 'America/New_York' });
  assert.equal(await outcome(copySvc.as(PERSONAS.guest, (c) => c.query('INSERT INTO public."lists" ("name") VALUES (\'x\')'))), '42501');
  // A release applied to the copy goes on from what production holds.
  const next = JSON.parse(JSON.stringify(declarations));
  next.tables.lists.columns.color = { type: 'text', maxLength: 20, required: false, sort: 'standard' };
  const report = await S.applySchema(copyClient, { db: copy, declarations: next, declHash: hashOf(next), release: 2 });
  assert.ok(report.expand.some((sql) => /ADD COLUMN "color"/.test(sql)) && report.expand.every((sql) => !/CREATE TABLE/.test(sql)), report.expand.join('\n'));
});

// ── A person's data (B10) ───────────────────────────────────────────────

test('person data: export and erasure reach every table, user columns and kept data', { timeout: 60000 }, async (t) => {
  const v1 = decl({
    tables: {
      lists: { read: 'members', write: 'members', onOwnerDeleted: 'keep', columns: { name: { type: 'text' } } },
      items: { read: 'members', write: 'members', columns: { list: { type: 'ref', to: 'lists', onDelete: 'cascade' }, title: { type: 'text' }, assignee: { type: 'user' }, helper: { type: 'user' } } },
      photos: { read: 'members', write: 'members', columns: { title: { type: 'text' } } },
      captions: { read: 'members', write: 'members', columns: { photo: { type: 'ref', to: 'photos', onDelete: 'restrict' }, body: { type: 'text' } } },
      signups: { read: 'members', write: 'members', columns: { who: { type: 'user', required: true } } },
    },
  });
  const f = await walled(t, v1);
  if (!f) return;
  const svc = await service(f);
  const ME = 6;
  const OTHER = 7;
  const ids = {};
  await svc.as({ user: ME, role: 'member' }, async (c) => {
    ids.myList = (await c.query('INSERT INTO public."lists" ("name") VALUES (\'mine\') RETURNING "id"')).rows[0].id;
    await c.query('INSERT INTO public."items" ("list", "title", "helper") VALUES ($1, \'my item\', $2)', [ids.myList, OTHER]);
    ids.usedPhoto = (await c.query('INSERT INTO public."photos" ("title") VALUES (\'used\') RETURNING "id"')).rows[0].id;
    ids.freePhoto = (await c.query('INSERT INTO public."photos" ("title") VALUES (\'free\') RETURNING "id"')).rows[0].id;
    await c.query('INSERT INTO public."captions" ("photo", "body") VALUES ($1, \'my caption\')', [ids.freePhoto]);
  }, { commit: true });
  await svc.as({ user: OTHER, role: 'member' }, async (c) => {
    await c.query('INSERT INTO public."items" ("list", "title", "assignee") VALUES ($1, \'their item for me\', $2)', [ids.myList, ME]);
    await c.query('INSERT INTO public."items" ("list", "title", "helper") VALUES ($1, \'their item, I help\', $2)', [ids.myList, ME]);
    await c.query('INSERT INTO public."captions" ("photo", "body") VALUES ($1, \'their caption\')', [ids.usedPhoto]);
    await c.query('INSERT INTO public."signups" ("who") VALUES ($1), ($2)', [ME, OTHER]);
  }, { commit: true });
  await f.client.query('INSERT INTO public."_ops" ("op", "seq", "user_id", "stmt", "reply") VALUES (\'a\', 0, $1, \'x\', \'{}\'), (\'b\', 0, $2, \'x\', \'{}\')', [ME, OTHER]);
  // A release drops items.helper: it is kept, with the row's user columns.
  const v2 = JSON.parse(JSON.stringify(v1));
  delete v2.tables.items.columns.helper;
  v2.drop = { tables: [], columns: { items: ['helper'] } };
  await S.applySchema(f.client, { db: f.db, declarations: v2, declHash: hashOf(v2), release: 2 });

  const kept = await S.personData.readKept(f.client);
  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0].userColumns, ['assignee', 'helper']);

  // Export: kept as the owner, live as fn.
  const exp = S.personData.exportStatements(v2, kept);
  const exported = {};
  await S.apply.asOwner(f.client, f.db, async () => {
    for (const s of exp.kept) exported[`kept:${s.table}`] = (await f.client.query(s.sql, [ME])).rowCount;
  });
  await svc.asFn(async (c) => { for (const s of exp.live) exported[s.table] = (await c.query(s.sql, [ME])).rowCount; });
  assert.deepEqual(exported, { [`kept:${kept[0].name}`]: 3, captions: 1, items: 2, lists: 1, photos: 2, signups: 1 });

  const erase = S.personData.eraseStatements(v2, kept);
  await S.apply.asOwner(f.client, f.db, async () => { for (const s of erase.kept) await f.client.query(s.sql, [ME]); });
  await svc.asFn(async (c) => { for (const s of erase.live) await c.query(s.sql, [ME]); }, { commit: true });

  const q = async (sql) => (await f.client.query(sql)).rows;
  assert.deepEqual(await q('SELECT "name", "owner_id" FROM public."lists"'), [{ name: 'mine', owner_id: null }], 'keep: the row stays with no owner');
  assert.deepEqual(await q('SELECT "title", "owner_id", "assignee" FROM public."items" ORDER BY "id"'), [
    { title: 'their item for me', owner_id: String(OTHER), assignee: null },
    { title: 'their item, I help', owner_id: String(OTHER), assignee: null },
  ]);
  assert.deepEqual(await q('SELECT "title", "owner_id" FROM public."photos" ORDER BY "id"'), [{ title: 'used', owner_id: null }], 'a row another refers to with restrict stays, with no owner');
  assert.deepEqual(await q('SELECT "body" FROM public."captions"'), [{ body: 'their caption' }]);
  assert.deepEqual(await q('SELECT "who" FROM public."signups"'), [{ who: String(OTHER) }], 'a required user column: the row goes');
  assert.deepEqual(await q('SELECT "user_id" FROM public."_ops"'), [{ user_id: String(OTHER) }]);
  assert.deepEqual(await q(`SELECT count(*)::int AS n FROM public."${kept[0].name}"`), [{ n: 0 }], 'kept rows naming them go too');
  // Nothing of theirs is left to export.
  const after = {};
  await svc.asFn(async (c) => { for (const s of exp.live) after[s.table] = (await c.query(s.sql, [ME])).rowCount; });
  assert.deepEqual(Object.values(after).filter(Boolean), []);
});

// ── db-manager's side ───────────────────────────────────────────────────

test('db-manager: a new-framework database is made, walled, applied, copied and dropped with all its roles', { timeout: 120000 }, async (t) => {
  if (!(await serverOrSkip(t))) return;
  const dbManager = require('../src/services/db-manager');
  const saved = {};
  for (const k of ['DB_ADMIN_URL', 'DATABASE_URL', 'STAGING_DB_ADMIN_URL', 'DATABASE_ROLE_SPLIT', 'WASM_PROD_DB_SECRET', 'APP_DB_CONNECTION_LIMIT']) saved[k] = process.env[k];
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  process.env.DB_ADMIN_URL = at(MAINTENANCE);
  process.env.DATABASE_URL = at(MAINTENANCE);
  delete process.env.STAGING_DB_ADMIN_URL;
  delete process.env.DATABASE_ROLE_SPLIT;
  process.env.WASM_PROD_DB_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.APP_DB_CONNECTION_LIMIT = '7';
  const db = `app_hrsdbm${crypto.randomBytes(3).toString('hex')}`;
  const admin = await open(MAINTENANCE);
  // db-manager's administrative statements connect to `usernode` on the main server.
  const madeUsernode = (await admin.query("SELECT 1 FROM pg_catalog.pg_database WHERE datname = 'usernode'")).rowCount === 0;
  if (madeUsernode) await admin.query('CREATE DATABASE usernode').catch(() => {});
  t.after(async () => {
    await dropWalled(admin, db);
    if (madeUsernode) await admin.query('DROP DATABASE IF EXISTS usernode WITH (FORCE)').catch(() => {});
    await admin.end().catch(() => {});
  });
  assert.ok(require('../src/services/wasm-production').isProductionDb(db), 'an app\'s own database name');
  await dbManager.createFramework2Database(db);
  const { rows: [made] } = await admin.query(`SELECT pg_catalog.pg_encoding_to_char(encoding) AS enc, datconnlimit AS lim,
    pg_catalog.pg_get_userbyid(datdba) AS owner FROM pg_catalog.pg_database WHERE datname = $1`, [db]);
  assert.deepEqual(made, { enc: 'UTF8', lim: 7, owner: `${db}_owner` });
  await dbManager.applyFramework2Schema(db, { declarations: GROCERY, declHash: hashOf(GROCERY), release: 1 });
  // The data service's login, with the password it derives.
  const password = dbManager.framework2Password(db);
  const c = await open(db, { user: `${db}_wasm`, password, options: `-c role=${db}_fn` });
  await c.query('BEGIN');
  await c.query('SET LOCAL homeroom."user" = \'6\'');
  await c.query('SET LOCAL homeroom.role = \'member\'');
  await c.query(`SET LOCAL ROLE "${db}_tbl"`);
  await c.query('INSERT INTO public."lists" ("name") VALUES (\'groceries\')');
  await c.query('COMMIT');
  await c.end();
  await dbManager.dropDatabase(db, { strict: true, framework: 2 });
  const { rows } = await admin.query('SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE $1', [`${db}\\_%`]);
  assert.deepEqual(rows, [], 'every role went with it');
  // The bounded bootstrap prepares the catalog ACLs. The normal provisioner
  // then creates, verifies, changes and drops an app without superuser rights.
  const provisioner = `prov_${db}`;
  const provisionerPassword = crypto.randomBytes(24).toString('hex');
  const template = S.wall.templateName(provisioner);
  const maintenance = `maintenance_${db}`;
  const staging = `${db}_staging_s1_abcdef`;
  const savedUser = process.env.DATABASE_PROVISIONER_USER;
  t.after(async () => {
    if (savedUser == null) delete process.env.DATABASE_PROVISIONER_USER;
    else process.env.DATABASE_PROVISIONER_USER = savedUser;
    const cleanup = await open(MAINTENANCE);
    try {
      await dropWalled(cleanup, staging);
      await dropWalled(cleanup, db);
      await cleanup.query(`DROP DATABASE IF EXISTS "${template}"`);
      await cleanup.query(`DROP DATABASE IF EXISTS "${maintenance}"`);
      await cleanup.query(`DROP ROLE IF EXISTS "${provisioner}"`);
    } finally { await cleanup.end(); }
  });
  await admin.query(`CREATE ROLE "${provisioner}" LOGIN CREATEDB CREATEROLE BYPASSRLS PASSWORD '${provisionerPassword}'`);
  await admin.query(`ALTER ROLE "${provisioner}" SET createrole_self_grant = 'set,inherit'`);
  const bootstrap = require('../scripts/bootstrap-database-roles');
  await admin.query(`CREATE DATABASE "${maintenance}"`);
  const isolated = await open(maintenance);
  try { await bootstrap.installAdoption(isolated, { provisioner }, maintenance); } finally { await isolated.end(); }
  await bootstrap.prepareTemplates(at(maintenance), { provisioner }, [], { framework2: true });
  process.env.DATABASE_ROLE_SPLIT = 'true';
  process.env.DATABASE_PROVISIONER_USER = provisioner;
  process.env.DB_ADMIN_URL = at(maintenance, { user: provisioner, password: provisionerPassword });
  await dbManager.createFramework2Database(db);
  const withJson = structuredClone(GROCERY);
  withJson.tables.items.columns.payload = { type: 'json', required: false };
  await dbManager.applyFramework2Schema(db, { declarations: withJson, declHash: hashOf(withJson), release: 1 });
  const check = await open(db);
  try {
    assert.deepEqual(await S.checkWall(check, db), []);
    await check.query("INSERT INTO public.lists(name) VALUES ('shared')");
    await check.query("INSERT INTO public.items(list, title, payload) VALUES (1, 'item', 'null'::jsonb), (1, 'other', NULL)");
    await check.query("INSERT INTO public._ops(op, seq, reply) VALUES ('private', 0, 'answer')");
    await check.query("SELECT setval(pg_get_serial_sequence('public.lists','id'), 9007199254740993)");
  } finally { await check.end(); }
  await dbManager.cloneDatabase(db, staging, { framework: 2 });
  await dbManager.prepareFramework2Copy(staging, { password: crypto.randomBytes(32).toString('hex') });
  const copy = await open(staging);
  try {
    assert.deepEqual(await S.checkWall(copy, staging), []);
    assert.deepEqual((await copy.query('SELECT title, payload IS NULL AS absent FROM public.items ORDER BY id')).rows, [
      { title: 'item', absent: false }, { title: 'other', absent: true },
    ]);
    assert.equal((await copy.query('SELECT count(*)::int AS n FROM public._ops')).rows[0].n, 0);
    assert.equal((await copy.query("INSERT INTO public.lists(name) VALUES ('another') RETURNING id")).rows[0].id, '9007199254740994');
    await assert.rejects(copy.query("INSERT INTO public.items(list, title) VALUES (-99, 'missing')"), { code: '23503' });
  } finally { await copy.end(); }
  await dbManager.dropDatabase(staging, { strict: true, framework: 2 });
  await dbManager.dropDatabase(db, { strict: true, framework: 2 });
});
