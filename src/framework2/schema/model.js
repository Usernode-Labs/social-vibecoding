'use strict';

// From the normalized declarations (src/framework2/declarations.js) to what
// the app's database must hold: each table's columns and their SQL types,
// its rules as named constraints, its keys and indexes, its grants and its
// row policies (B3, B4, B8). Pure: no connection, no catalog. apply.js
// compares this with what the database holds and writes the steps.
//
// Names. A rule's constraint, a reference's foreign key and an index are
// named by a hash of what they are, in terms of the declared names:
// `hr_ck_…`, `hr_fk_…`, `hr_ix_…`. The same declaration always gives the
// same name, so the difference is read off the catalog by name, and a
// rename (`was`) is a rename of the constraint too: the name the old
// declared names would give is looked for and renamed, rather than the
// rule made again.

const N = require('./names');

const INT_MAX = 9007199254740991; // 2^53 − 1: an `int` is a JSON number (B4)

const COLUMN_TYPES = Object.freeze({
  text: 'text', int: 'bigint', number: 'double precision', bool: 'boolean', timestamp: 'timestamp with time zone',
  date: 'date', json: 'jsonb', ref: 'bigint', user: 'bigint', zone: 'text',
});
const ICU = 'und-x-icu';

// Settings the data service sets with SET LOCAL (B3, contract section 4).
const USER = "NULLIF(pg_catalog.current_setting('homeroom.user', true), '')::bigint";
const ROLE = "pg_catalog.current_setting('homeroom.role', true)";
const IS_MEMBER = `(${ROLE} = ANY (ARRAY['member', 'admin']))`;
const IS_ADMIN = `(${ROLE} = 'admin')`;
const IS_OWNER = `("owner_id" = ${USER})`;

const ON_DELETE = Object.freeze({ cascade: 'CASCADE', restrict: 'RESTRICT', setNull: 'SET NULL' });

class SchemaError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'SchemaError';
    this.code = code;
    this.detail = detail;
  }
}

/** The SQL type of a declared column, with its collation for text. */
function sqlType(col) {
  if (col.type === 'text') {
    return col.sort === 'natural' ? `text COLLATE public.${N.ident(N.NATURAL)}` : `text COLLATE pg_catalog."${ICU}"`;
  }
  const t = COLUMN_TYPES[col.type];
  if (!t) throw new SchemaError('bad_declarations', `Unknown column type ${JSON.stringify(col.type)}`);
  return t === 'timestamp with time zone' ? 'timestamptz' : t;
}

/** What the catalog says for a column of this type (format_type, collation). */
function catalogType(col) {
  return {
    type: COLUMN_TYPES[col.type],
    collation: col.type === 'text' ? (col.sort === 'natural' ? N.NATURAL : ICU) : (col.type === 'zone' ? 'default' : null),
  };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A declared default as a SQL expression; null when there is none. */
function defaultSql(col) {
  if (!Object.prototype.hasOwnProperty.call(col, 'default')) return null;
  const v = col.default;
  if (v === null) return null;
  switch (col.type) {
    case 'text': case 'zone':
      if (typeof v !== 'string') break;
      return N.text(v);
    case 'int':
      if (!Number.isSafeInteger(v)) break;
      return N.number(v);
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) break;
      return N.number(v);
    case 'bool':
      if (typeof v !== 'boolean') break;
      return v ? 'true' : 'false';
    case 'timestamp':
      if (v === 'now') return 'pg_catalog.now()';
      if (typeof v !== 'string' || !ISO_TIME.test(v)) break;
      return `${N.text(v)}::timestamptz`;
    case 'date':
      if (typeof v !== 'string' || !ISO_DATE.test(v)) break;
      return `${N.text(v)}::date`;
    case 'json':
      return `${N.text(JSON.stringify(v))}::jsonb`;
    default:
  }
  throw new SchemaError('bad_declarations', `The default of a ${col.type} column is not a value of its type`);
}

function oneOfSql(col, c) {
  const values = col.oneOf.map((v) => {
    if (col.type === 'text') { if (typeof v !== 'string') throw new SchemaError('bad_declarations', 'oneOf on a text column lists text'); return N.text(v); }
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new SchemaError('bad_declarations', 'oneOf on a number column lists numbers');
    return N.number(v);
  });
  // A literal's collation is the weakest, so the comparison is the column's.
  return `${c} = ANY (ARRAY[${values.join(', ')}]::${col.type === 'text' ? 'text' : COLUMN_TYPES[col.type]}[])`;
}

/**
 * A column's rules as check constraints, each `{ rule, params, sql(colName) }`:
 * the SQL written for whatever name the column has when it is added.
 */
function columnRules(col) {
  const rules = [];
  const add = (rule, params, sql) => rules.push({ rule, params, sql });
  if (col.required) add('required', null, (c) => `${c} IS NOT NULL`);
  if (col.type === 'text' && Number.isSafeInteger(col.maxLength)) {
    add('maxLength', col.maxLength, (c) => `pg_catalog.char_length(${c}) <= ${N.number(col.maxLength)}`);
  }
  if (col.type === 'int') add('int53', null, (c) => `${c} >= -${INT_MAX} AND ${c} <= ${INT_MAX}`);
  if ((col.type === 'int' || col.type === 'number') && col.min != null) add('min', col.min, (c) => `${c} >= ${N.number(col.min)}`);
  if ((col.type === 'int' || col.type === 'number') && col.max != null) add('max', col.max, (c) => `${c} <= ${N.number(col.max)}`);
  if (Array.isArray(col.oneOf) && col.oneOf.length) add('oneOf', col.oneOf, (c) => oneOfSql(col, c));
  return rules;
}

const checkName = (column, rule, params) => `hr_ck_${N.hash([column, rule, params], 20)}`;
const fkName = (column, to, action) => `hr_fk_${N.hash([column, to, action], 20)}`;
const indexName = (tableName, columns, unique) => `hr_ix_${N.hash([tableName, columns, !!unique], 20)}`;

/** Policies of a table, by command, from its preset and its references (B3). */
function policies(name, t, tables) {
  const q = N.ident(name);
  const refChecks = [];
  for (const [colName, col] of Object.entries(t.columns)) {
    if (col.type !== 'ref') continue;
    const target = tables[col.to];
    const outer = `${q}.${N.ident(colName)}`;
    const readable = target && target.read !== 'none'
      ? `EXISTS (SELECT 1 FROM ${N.table(col.to)} hr_ref WHERE hr_ref."id" = ${outer})`
      : 'false';
    refChecks.push(col.required ? readable : `(${outer} IS NULL OR ${readable})`);
  }
  const withRefs = (base) => [base, ...refChecks].join(' AND ');
  // Both of a person's rights end when they leave: their rows stay, and are
  // theirs again if they rejoin.
  const mine = `(${IS_MEMBER} AND ${IS_OWNER})`;
  const read = { anyone: 'true', members: IS_MEMBER, owner: mine, admin: IS_ADMIN }[t.read] || null;
  const out = [];
  if (read) out.push({ name: 'hr_select', command: 'SELECT', using: read, check: null });
  if (t.write === 'members' || t.write === 'admin') {
    const who = t.write === 'members' ? IS_MEMBER : IS_ADMIN;
    out.push({ name: 'hr_insert', command: 'INSERT', using: null, check: withRefs(who) });
    out.push({ name: 'hr_update', command: 'UPDATE', using: who, check: withRefs(who) });
    out.push({ name: 'hr_delete', command: 'DELETE', using: who, check: null });
  } else if (t.write === 'owner') {
    out.push({ name: 'hr_insert', command: 'INSERT', using: null, check: withRefs(mine) });
    out.push({ name: 'hr_update', command: 'UPDATE', using: mine, check: withRefs(mine) });
    // An app admin may delete, not edit, another person's row that members
    // can read (B3, "Two choices inside the presets").
    const adminToo = t.read === 'anyone' || t.read === 'members';
    out.push({ name: 'hr_delete', command: 'DELETE', using: adminToo ? `(${mine} OR ${IS_ADMIN})` : mine, check: null });
  }
  return out;
}

/**
 * The model of one release's database from its normalized declarations.
 * Throws SchemaError for a declaration the generator cannot hold (the
 * declarations module refuses these first; this is the generator's own
 * guard, so it never writes a wall with a gap).
 */
function build(decl) {
  if (!decl || decl.v !== 1 || !decl.tables || typeof decl.tables !== 'object') {
    throw new SchemaError('bad_declarations', 'Not normalized declarations (v 1)');
  }
  const tables = new Map();
  for (const name of Object.keys(decl.tables).sort()) {
    if (!N.declared(name)) throw new SchemaError('bad_declarations', `Unusable table name ${JSON.stringify(name)}`);
    const t = decl.tables[name];
    if (t.was != null && !N.declared(t.was)) throw new SchemaError('bad_declarations', `Unusable was ${JSON.stringify(t.was)}`);
    const columns = [];
    const checks = [];
    const fks = [];
    const indexes = [];
    for (const colName of Object.keys(t.columns || {}).sort()) {
      if (!N.declared(colName)) throw new SchemaError('bad_declarations', `Unusable column name ${name}.${JSON.stringify(colName)}`);
      const col = t.columns[colName];
      if (col.was != null && !N.declared(col.was)) throw new SchemaError('bad_declarations', `Unusable was ${name}.${JSON.stringify(col.was)}`);
      columns.push({ name: colName, was: col.was || null, type: col.type, sql: sqlType(col), catalog: catalogType(col), default: defaultSql(col), required: !!col.required, decl: col });
      for (const r of columnRules(col)) checks.push({ name: checkName(colName, r.rule, r.params), column: colName, rule: r.rule, params: r.params, sql: r.sql });
      if (col.type === 'ref') {
        const target = decl.tables[col.to];
        if (!target) throw new SchemaError('bad_declarations', `${name}.${colName} refers to ${JSON.stringify(col.to)}, which is not declared`);
        const onDelete = col.onDelete || 'restrict';
        if (!ON_DELETE[onDelete]) throw new SchemaError('bad_declarations', `Unknown onDelete ${JSON.stringify(onDelete)}`);
        if (onDelete === 'setNull' && col.required) throw new SchemaError('bad_declarations', `${name}.${colName}: setNull on a required reference`);
        if (onDelete === 'restrict' && !['anyone', 'members'].includes(t.read)) {
          throw new SchemaError('bad_declarations', `${name}.${colName}: restrict from a table not every member reads`);
        }
        if (target.private && !t.private) throw new SchemaError('bad_declarations', `${name} refers to the private table ${col.to} and must be private too`);
        fks.push({ name: fkName(colName, col.to, onDelete), column: colName, to: col.to, onDelete });
      }
      if (col.type === 'zone') fks.push({ name: fkName(colName, N.ZONES, 'zone'), column: colName, to: N.ZONES, onDelete: 'zone' });
    }
    const known = new Set([...N.SYSTEM_COLUMNS, ...columns.map((c) => c.name)]);
    const checkCols = (list, what) => {
      if (!Array.isArray(list) || !list.length || list.some((c) => !known.has(c))) {
        throw new SchemaError('bad_declarations', `${name}: ${what} ${JSON.stringify(list)} names an unknown column`);
      }
    };
    for (const u of t.unique || []) {
      checkCols(u, 'unique');
      // A unique key on a table whose rows only their owner reads includes
      // owner_id (B3), or a duplicate's refusal tells about another's row.
      if (t.read === 'owner' && !u.includes('owner_id')) {
        throw new SchemaError('bad_declarations', `${name}: a unique key on a table only its owners read must include owner_id`);
      }
      indexes.push({ columns: [...u], unique: true });
    }
    // A declared index ends with `id`, so it also serves the cursor (B4).
    for (const ix of t.index || []) {
      checkCols(ix, 'index');
      indexes.push({ columns: ix.includes('id') ? [...ix] : [...ix, 'id'], unique: false });
    }
    // Every reference is indexed, so a parent's delete finds its children
    // (cascade, restrict, setNull): by a declared index that starts with it,
    // else by one of its own.
    for (const k of fks) {
      if (k.onDelete === 'zone' || indexes.some((ix) => ix.columns[0] === k.column)) continue;
      indexes.push({ columns: [k.column, 'id'], unique: false, auto: true });
    }
    const seen = new Set();
    const uniqIndexes = [];
    for (const ix of indexes) {
      const key = JSON.stringify([ix.columns, ix.unique]);
      if (seen.has(key)) continue;
      seen.add(key);
      uniqIndexes.push({ ...ix, name: indexName(name, ix.columns, ix.unique) });
    }
    tables.set(name, {
      name,
      was: t.was || null,
      read: t.read,
      write: t.write,
      private: !!t.private,
      onOwnerDeleted: t.onOwnerDeleted || 'delete',
      columns,
      checks,
      fks,
      indexes: uniqIndexes,
      zoneColumns: columns.filter((c) => c.type === 'zone').map((c) => c.name),
      userColumns: columns.filter((c) => c.type === 'user').map((c) => c.name),
    });
  }
  for (const [name, t] of tables) t.policies = policies(name, decl.tables[name], decl.tables);
  return { tables, drop: decl.drop || { tables: [], columns: {} } };
}

const SYSTEM_COLUMNS_SQL = [
  '"id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
  `"owner_id" bigint DEFAULT ${USER}`,
  '"created_at" timestamptz NOT NULL DEFAULT pg_catalog.now()',
  '"updated_at" timestamptz NOT NULL DEFAULT pg_catalog.now()',
];

/** The grants of one table, for the switch (B3: column by column for <db>_tbl). */
function grantStatements(db, t) {
  const r = N.roles(db);
  const q = N.table(t.name);
  const out = [
    `REVOKE ALL ON ${q} FROM PUBLIC, ${N.ident(r.fn)}, ${N.ident(r.tbl)}, ${N.ident(r.mig)}`,
    // A function's role and a data migration's reach every row (BYPASSRLS).
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${q} TO ${N.ident(r.fn)}, ${N.ident(r.mig)}`,
  ];
  const declaredCols = t.columns.map((c) => N.ident(c.name));
  if (t.read !== 'none') {
    out.push(`GRANT SELECT (${[...N.SYSTEM_COLUMNS.map(N.ident), ...declaredCols].join(', ')}) ON ${q} TO ${N.ident(r.tbl)}`);
  }
  if (t.write !== 'none') {
    // `id`, `owner_id`, `created_at` and `updated_at` are never written by a
    // table request: no grant, so a body naming one is refused (B3).
    if (declaredCols.length) {
      out.push(`GRANT INSERT (${declaredCols.join(', ')}), UPDATE (${declaredCols.join(', ')}) ON ${q} TO ${N.ident(r.tbl)}`);
    }
    out.push(`GRANT DELETE ON ${q} TO ${N.ident(r.tbl)}`);
  }
  return out;
}

function policyStatements(t) {
  const q = N.table(t.name);
  return t.policies.map((p) => `CREATE POLICY ${N.ident(p.name)} ON ${q} AS PERMISSIVE FOR ${p.command} TO PUBLIC`
    + (p.using ? ` USING (${p.using})` : '') + (p.check ? ` WITH CHECK (${p.check})` : ''));
}

module.exports = {
  INT_MAX, COLUMN_TYPES, ICU, USER, ROLE, ON_DELETE, SYSTEM_COLUMNS_SQL,
  SchemaError, build, sqlType, catalogType, defaultSql, columnRules,
  checkName, fkName, indexName, grantStatements, policyStatements,
};
