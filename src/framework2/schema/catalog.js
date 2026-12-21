'use strict';

// What an app database holds now, read from its catalog and from
// `_homeroom_schema` (B8: the difference is taken against these, not only
// against the last release, so a preview copied from production starts from
// what production has, and a release that failed halfway is finished by the
// next attempt). Read on the schema step's own connection.

const N = require('./names');
const { run } = require('./run');

const TABLES_SQL = `SELECT c.oid::bigint AS oid, c.relname::text AS name,
       pg_catalog.obj_description(c.oid, 'pg_class') AS comment, c.relrowsecurity AS rls
  FROM pg_catalog.pg_class c
 WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relkind IN ('r', 'p')
 ORDER BY c.relname`;

const COLUMNS_SQL = `SELECT a.attrelid::bigint AS rel, a.attname::text AS name, a.attnum AS num,
       pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, co.collname::text AS collation,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS "default"
  FROM pg_catalog.pg_attribute a
  LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation AND a.attcollation <> 0
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attrelid = ANY ($1::bigint[]::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY a.attrelid, a.attnum`;

const CONSTRAINTS_SQL = `SELECT k.conrelid::bigint AS rel, k.conname::text AS name, k.contype::text AS type,
       k.convalidated AS valid, k.confrelid::bigint AS ref
  FROM pg_catalog.pg_constraint k
 WHERE k.conrelid = ANY ($1::bigint[]::oid[])
 ORDER BY k.conrelid, k.conname`;

const INDEXES_SQL = `SELECT i.indrelid::bigint AS rel, ic.relname::text AS name, i.indisvalid AS valid,
       i.indisunique AS unique, i.indisprimary AS primary
  FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
 WHERE ic.relnamespace = 'public'::pg_catalog.regnamespace
 ORDER BY ic.relname`;

const POLICIES_SQL = `SELECT p.polrelid::bigint AS rel, p.polname::text AS name
  FROM pg_catalog.pg_policy p WHERE p.polrelid = ANY ($1::bigint[]::oid[])`;

const TRIGGERS_SQL = `SELECT t.tgrelid::bigint AS rel, t.tgname::text AS name
  FROM pg_catalog.pg_trigger t WHERE t.tgrelid = ANY ($1::bigint[]::oid[]) AND NOT t.tgisinternal`;

// The functions a shared table's policies ask (model.js, rowsFunction).
const FUNCTIONS_SQL = `SELECT p.proname::text AS name FROM pg_catalog.pg_proc p
 WHERE p.pronamespace = 'public'::pg_catalog.regnamespace AND pg_catalog.starts_with(p.proname::text, $1) AND p.pronargs = 0
 ORDER BY p.proname`;

const RECORDS_SQL = `SELECT "id"::bigint AS id, "kind", "release"::bigint AS release, "decl", "name", "seq", "stmt",
       "declarations", "detail", "at"
  FROM public."_homeroom_schema" ORDER BY "id"`;

/**
 * The database as it is: app tables (by name: columns, constraints,
 * indexes, policies, triggers), kept tables, every index of the schema by
 * name, the shared tables' functions, and the schema step's records.
 */
async function read(client) {
  const { rows: rels } = await run(client, TABLES_SQL);
  const byOid = new Map();
  const tables = new Map();
  const kept = new Map();
  const platform = new Map();
  for (const r of rels) {
    const entry = { oid: String(r.oid), name: r.name, comment: r.comment, rls: r.rls, columns: new Map(), constraints: new Map(), policies: [], triggers: [] };
    byOid.set(entry.oid, entry);
    if (r.name.startsWith(N.KEPT_PREFIX)) kept.set(r.name, entry);
    else if (r.name.startsWith('_')) platform.set(r.name, entry);
    else tables.set(r.name, entry);
  }
  const oids = [...byOid.keys()];
  if (oids.length) {
    for (const c of (await run(client, COLUMNS_SQL, [oids])).rows) {
      byOid.get(String(c.rel)).columns.set(c.name, { name: c.name, num: c.num, type: c.type, collation: c.collation, default: c.default });
    }
    for (const k of (await run(client, CONSTRAINTS_SQL, [oids])).rows) {
      const ref = k.ref && k.ref !== '0' ? byOid.get(String(k.ref)) : null;
      byOid.get(String(k.rel)).constraints.set(k.name, { name: k.name, type: k.type, valid: k.valid, ref: ref ? ref.name : null });
    }
    for (const p of (await run(client, POLICIES_SQL, [oids])).rows) byOid.get(String(p.rel)).policies.push(p.name);
    for (const t of (await run(client, TRIGGERS_SQL, [oids])).rows) byOid.get(String(t.rel)).triggers.push(t.name);
  }
  const indexes = new Map();
  for (const i of (await run(client, INDEXES_SQL)).rows) {
    const rel = byOid.get(String(i.rel));
    indexes.set(i.name, { name: i.name, valid: i.valid, unique: i.unique, primary: i.primary, table: rel ? rel.name : null });
  }
  const records = platform.has(N.SCHEMA) ? (await run(client, RECORDS_SQL)).rows : [];
  const functions = (await run(client, FUNCTIONS_SQL, [N.ROWS_FN_PREFIX])).rows.map((r) => r.name);
  return { tables, kept, platform, indexes, functions, records };
}

/** The declarations of the last switch recorded, or null. */
function lastSwitch(records) {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i].kind === 'switch' && records[i].declarations) return records[i];
  }
  return null;
}

module.exports = { read, lastSwitch };
