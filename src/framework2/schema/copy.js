'use strict';

const N = require('./names');
const { run } = require('./run');
const { bootstrapStatements } = require('./platform');
const { read, lastSwitch } = require('./catalog');
const { build, policyStatements } = require('./model');

// A split provisioner and a clone's owner cannot call set_config in a sealed
// v2 database. Copy the finite set of objects the framework creates, reading
// one production snapshot and restoring as the new database's owner.
const columnsSql = `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
       a.attnotnull AS required, a.attidentity AS identity,
       CASE WHEN a.attcollation <> t.typcollation THEN a.attcollation::regcollation::text END AS collate,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expr,
       pg_catalog.col_description(a.attrelid, a.attnum) AS comment
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`;

async function makeTable(source, target, table) {
  const q = N.table(table.name);
  const { rows } = await run(source, columnsSql, [table.oid]);
  const definitions = rows.map(c => [
    N.ident(c.name), c.type, c.collate && `COLLATE ${c.collate}`,
    c.identity && `GENERATED ${c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`,
    c.expr && `DEFAULT ${c.expr}`, c.required && 'NOT NULL',
  ].filter(Boolean).join(' '));
  await run(target, `CREATE TABLE ${q} (${definitions.join(', ')})`);
  if (table.rls) await run(target, `ALTER TABLE ${q} ENABLE ROW LEVEL SECURITY`);
  if (table.comment) await run(target, `COMMENT ON TABLE ${q} IS ${N.text(table.comment)}`);
  for (const c of rows) {
    if (c.comment) await run(target, `COMMENT ON COLUMN ${q}.${N.ident(c.name)} IS ${N.text(c.comment)}`);
  }
}

async function copyRows(source, target, table) {
  const q = N.table(table.name);
  // Keep bigint/numeric values in their original text, including inside JSON.
  await run(source, `DECLARE hr_copy NO SCROLL CURSOR FOR SELECT pg_catalog.row_to_json(t)::text AS data FROM ${q} AS t`);
  for (;;) {
    const { rows } = await run(source, 'FETCH FORWARD 64 FROM hr_copy');
    if (!rows.length) break;
    await run(target, `INSERT INTO ${q} OVERRIDING SYSTEM VALUE
      SELECT * FROM pg_catalog.json_populate_recordset(NULL::${q}, $1::json)`,
    [`[${rows.map(row => row.data).join(',')}]`]);
  }
  await run(source, 'CLOSE hr_copy');
  if (!table.columns.has('id')) return;
  const { rows: [seq] } = await run(source, 'SELECT pg_catalog.pg_get_serial_sequence($1, $2) AS name', [q, 'id']);
  if (seq.name) {
    const { rows: [v] } = await run(source, `SELECT last_value::text, is_called FROM ${seq.name}`);
    await run(target, 'SELECT pg_catalog.setval(pg_catalog.pg_get_serial_sequence($1,$2)::regclass, $3::bigint, $4)',
      [q, 'id', v.last_value, v.is_called]);
  }
}

async function restoreObjects(source, target, tables) {
  const oids = tables.map(t => t.oid);
  const { rows: constraints } = await run(source, `SELECT c.relname AS tbl, k.conname AS name, k.contype AS kind,
       pg_catalog.pg_get_constraintdef(k.oid) AS def FROM pg_catalog.pg_constraint k
       JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
       WHERE k.conrelid = ANY($1::oid[]) AND k.contype IN ('p','u','c','f')`, [oids]);
  const add = k => run(target, `ALTER TABLE ${N.table(k.tbl)} ADD CONSTRAINT ${N.ident(k.name)} ${k.def}`);
  for (const k of constraints) if (k.kind !== 'f') await add(k);
  const { rows: indexes } = await run(source, `SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS def
       FROM pg_catalog.pg_index i WHERE i.indrelid = ANY($1::oid[]) AND i.indisvalid
       AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint k WHERE k.conindid = i.indexrelid
                        AND k.contype IN ('p','u','x'))`, [oids]);
  for (const index of indexes) await run(target, index.def);
  for (const k of constraints) if (k.kind === 'f') await add(k);
  const { rows: triggers } = await run(source, `SELECT pg_catalog.pg_get_triggerdef(oid) AS def
       FROM pg_catalog.pg_trigger WHERE tgrelid = ANY($1::oid[]) AND NOT tgisinternal`, [oids]);
  for (const trigger of triggers) await run(target, trigger.def);
}

async function copy(source, target, excludeData) {
  await run(source, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await run(source, 'SET LOCAL row_security = off');
    await run(target, 'BEGIN');
    const cur = await read(source);
    const app = [...cur.tables.values(), ...cur.kept.values()];
    for (const sql of bootstrapStatements()) await run(target, sql);
    for (const table of app) await makeTable(source, target, table);
    const excluded = new Set(excludeData);
    for (const table of [...cur.platform.values(), ...app]) {
      if (table.name === N.OPS || table.comment === 'staging:private' || excluded.has(`public.${table.name}`)) continue;
      await copyRows(source, target, table);
    }
    await restoreObjects(source, target, app);
    const last = lastSwitch(cur.records);
    if (last) {
      for (const table of build(last.declarations).tables.values()) {
        if (!cur.tables.has(table.name)) continue;
        for (const sql of policyStatements(table)) await run(target, sql);
      }
    }
    await run(source, 'COMMIT');
    await run(target, 'COMMIT');
  } catch (err) {
    await Promise.allSettled([run(source, 'ROLLBACK'), run(target, 'ROLLBACK')]);
    throw err;
  }
}

module.exports = { copy };
