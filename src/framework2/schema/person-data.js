'use strict';

// A person's data in a new-framework app (B10), answered by the platform
// without the app's code: the statements are built from the declarations,
// each one plain statement with the person's id as `$1`.
//
//   export  every row whose owner_id is the person, and every row with a
//           `user` column naming them, from each table and kept table.
//   erase   their stored answers in `_ops` (by user_id) and their keys in the
//           app's rooms, then, child tables
//           before the tables they refer to: a `user` column naming them set
//           to null (the row deleted when the column is required, since it
//           cannot be null); their own rows deleted, or kept with no owner
//           where the table declares `"onOwnerDeleted": "keep"`. A row of
//           theirs another row still refers to with `restrict` is kept with
//           no owner rather than deleted, so the erasure cannot fail on
//           someone else's reference.
//
// Two groups, because they need different roles: `live` (the app's tables
// and `_ops`) runs as <db>_fn through the data service with an `erase` pass,
// in one transaction (contract section 5); `kept` (tables and columns kept
// after a drop, B8) belongs to the owner, whom no request role reaches, so
// it runs on the platform's schema connection as the owner, first.

const N = require('./names');
const M = require('./model');
const { run } = require('./run');

const KEPT_SQL = `SELECT s."name", s."detail" FROM ${N.table(N.SCHEMA)} s
  JOIN pg_catalog.pg_class c ON c.relname = s."name" AND c.relnamespace = 'public'::pg_catalog.regnamespace
 WHERE s."kind" = 'kept' AND s."name" IS NOT NULL
 ORDER BY s."id"`;

/** The kept tables still there: [{ name, userColumns }]. */
async function readKept(client) {
  const { rows } = await run(client, KEPT_SQL);
  return rows
    .filter((r) => new RegExp(`^${N.KEPT_PREFIX}\\d+$`).test(r.name))
    .map((r) => ({ name: r.name, userColumns: ((r.detail && r.detail.userColumns) || []).filter((c) => N.IDENT_RE.test(c)) }));
}

/** The tables, each after every table that refers to it (children first). */
function childrenFirst(model) {
  const children = new Map([...model.tables.keys()].map((n) => [n, []]));
  for (const t of model.tables.values()) {
    for (const k of t.fks) if (k.to !== N.ZONES && children.has(k.to) && k.to !== t.name) children.get(k.to).push(t.name);
  }
  const out = [];
  const state = new Map();
  const visit = (name) => {
    if (state.get(name)) return;
    state.set(name, 'seen');
    for (const c of children.get(name)) visit(c);
    out.push(name);
  };
  for (const name of [...model.tables.keys()].sort()) visit(name);
  return out;
}

function whoClause(cols) {
  return ['"owner_id" = $1', ...cols.map((c) => `${N.ident(c)} = $1`)].join(' OR ');
}

/** Pure: the export's statements. */
function exportStatements(declarations, kept = []) {
  const model = M.build(declarations);
  const live = [];
  for (const t of model.tables.values()) {
    live.push({ table: t.name, sql: `SELECT * FROM ${N.table(t.name)} WHERE ${whoClause(t.userColumns)} ORDER BY "id"` });
  }
  return {
    kept: kept.map((k) => ({ table: k.name, sql: `SELECT * FROM ${N.table(k.name)} WHERE ${whoClause(k.userColumns)}` })),
    live,
  };
}

/** Pure: the erasure's statements. */
function eraseStatements(declarations, kept = []) {
  const model = M.build(declarations);
  const restrictRefs = new Map(); // table → [{ child, column }]
  for (const t of model.tables.values()) {
    for (const k of t.fks) {
      if (k.onDelete !== 'restrict') continue;
      if (!restrictRefs.has(k.to)) restrictRefs.set(k.to, []);
      restrictRefs.get(k.to).push({ child: t.name, column: k.column });
    }
  }
  const live = [{ table: N.OPS, sql: `DELETE FROM ${N.table(N.OPS)} WHERE "user_id" = $1` }];
  if (declarations.rooms) live.push({ table: N.ROOM_PEOPLE, sql: `DELETE FROM ${N.table(N.ROOM_PEOPLE)} WHERE "user_id" = $1` });
  for (const name of childrenFirst(model)) {
    const t = model.tables.get(name);
    const q = N.table(name);
    for (const c of t.columns.filter((col) => col.type === 'user')) {
      live.push({ table: name, sql: c.required
        ? `DELETE FROM ${q} WHERE ${N.ident(c.name)} = $1`
        : `UPDATE ${q} SET ${N.ident(c.name)} = NULL WHERE ${N.ident(c.name)} = $1` });
    }
    if (t.onOwnerDeleted === 'keep') {
      live.push({ table: name, sql: `UPDATE ${q} SET "owner_id" = NULL WHERE "owner_id" = $1` });
      continue;
    }
    const refs = restrictRefs.get(name) || [];
    if (!refs.length) {
      live.push({ table: name, sql: `DELETE FROM ${q} WHERE "owner_id" = $1` });
      continue;
    }
    const unreferenced = refs.map((r, i) => `NOT EXISTS (SELECT 1 FROM ${N.table(r.child)} hr_c${i} WHERE hr_c${i}.${N.ident(r.column)} = hr_t."id")`);
    live.push({ table: name, sql: `DELETE FROM ${q} hr_t WHERE hr_t."owner_id" = $1 AND ${unreferenced.join(' AND ')}` });
    live.push({ table: name, sql: `UPDATE ${q} SET "owner_id" = NULL WHERE "owner_id" = $1` });
  }
  return {
    kept: kept.map((k) => ({ table: k.name, sql: `DELETE FROM ${N.table(k.name)} WHERE ${whoClause(k.userColumns)}` })),
    live,
  };
}

module.exports = { readKept, exportStatements, eraseStatements, childrenFirst };
