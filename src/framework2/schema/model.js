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
const sharing = require('../sharing');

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
// `visitor` is a read by somebody outside the project whose answer hides who
// people are: the data service sets it only then (runtime/wasm/dsvc fw.rs).
const MAY_LOOK = `(${ROLE} = ANY (ARRAY['member', 'admin', 'visitor']))`;
const IS_OWNER = `("owner_id" = ${USER})`;

const ON_DELETE = Object.freeze({ cascade: 'CASCADE', restrict: 'RESTRICT', setNull: 'SET NULL' });

// The function the running call is of, set by the data service as the two
// above (runtime/wasm/dsvc fw.rs); empty for a table request.
const FN = "pg_catalog.current_setting('homeroom.fn', true)";
const FUNCTION_NAME_RE = /^[a-z][A-Za-z0-9]{0,63}$/;
const ROOM_NAME_RE = /^[a-z][A-Za-z0-9]{0,30}$/;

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
// `along`: the two tables' columns that name the shared row, for a reference
// between rows of the same one ([its own, the target's]).
const fkName = (column, to, action, along = null) => `hr_fk_${N.hash([column, to, action, ...(along ? [along] : [])], 20)}`;
const indexName = (tableName, columns, unique) => `hr_ix_${N.hash([tableName, columns, !!unique], 20)}`;

// ── Rows shared with chosen people (sharing.js) ──────────────────────────
//
// Who may see a club depends on clubs_people, and who may see clubs_people
// on the club. Written as policies, each would ask the other, which Postgres
// refuses. So a function answers instead, as the tables' owner: the ids of
// the shared rows the person asking is one of `parties` on. It takes no
// input and tells the caller only about themselves. A policy reads it once
// per statement, as a set the index can use.

/** A function's name and SQL, for one shared table and set of parties. */
function rowsFunction(root, parties) {
  const set = [...parties].sort();
  const name = `${N.ROWS_FN_PREFIX}${N.hash([root, set], 20)}`;
  const roles = set.filter((p) => p !== 'owner');
  const c = sharing.PEOPLE_COLUMNS;
  const parts = [];
  if (set.includes('owner')) parts.push(`SELECT t."id" FROM ${N.table(root)} t WHERE t."owner_id" = ${USER} AND ${IS_MEMBER}`);
  if (roles.length) {
    parts.push(`SELECT p.${N.ident(c.row)} FROM ${N.table(`${root}${sharing.PEOPLE_SUFFIX}`)} p WHERE p.${N.ident(c.person)} = ${USER} AND p.${N.ident(c.role)} = ANY (ARRAY[${roles.map(N.text).join(', ')}]) AND ${IS_MEMBER}`);
  }
  return {
    name,
    sql: `CREATE OR REPLACE FUNCTION public.${N.ident(name)}() RETURNS bigint[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $rows$ SELECT ARRAY(${parts.join(' UNION ')}) $rows$`,
  };
}

/** The four rights of a shared table as SQL conditions; null: nobody. */
function sharedRules(name, t, tables, functions) {
  const root = t.shared.table;
  const column = `${N.ident(name)}.${N.ident(t.shared.through || 'id')}`;
  const one = (parties) => {
    if (!parties.length) return null;
    if (parties.includes('members')) return IS_MEMBER;
    const fn = rowsFunction(root, parties);
    functions.set(fn.name, fn);
    return `(${column} = ANY ((SELECT public.${N.ident(fn.name)}())::bigint[]))`;
  };
  const either = (...conditions) => {
    const list = conditions.filter(Boolean);
    return list.length > 1 ? `(${list.join(' OR ')})` : list[0] || null;
  };
  const and = (a, b) => (a && b ? `(${a} AND ${b})` : null);
  if (t.shared.people) {
    const { roles, grants, join } = tables[root].shared;
    const c = sharing.PEOPLE_COLUMNS;
    const role = `${N.ident(name)}.${N.ident(c.role)}`;
    const self = `(${IS_MEMBER} AND ${N.ident(name)}.${N.ident(c.person)} = ${USER})`;
    // Who may give the same roles share one condition.
    const granters = new Map();
    for (const g of roles.filter((r) => Object.prototype.hasOwnProperty.call(grants, r))) {
      const key = JSON.stringify(grants[g]);
      granters.set(key, [...(granters.get(key) || []), g]);
    }
    const manage = either(one(['owner']), ...[...granters].map(([may, who]) => and(one(who), `${role} = ANY (ARRAY[${JSON.parse(may).map(N.text).join(', ')}])`)));
    // The owner's own entry (platform.js, _homeroom_owner_entry), whatever
    // its role. Read under the asker's rules: everyone who may change an
    // entry reads the row it is on (sharing.js, readRoot).
    const ownersEntry = `EXISTS (SELECT 1 FROM ${N.table(root)} hr_root WHERE hr_root."id" = ${N.ident(name)}.${N.ident(c.row)} AND hr_root."owner_id" = ${N.ident(name)}.${N.ident(c.person)})`;
    const notOwnerRole = `${role} <> ${N.text(sharing.OWNER_ROLE)}`;
    return {
      // A person sees their own place on a row as they take it: the row's
      // set of people is read as it was before.
      read: either(one(t.access.read.any), self),
      // Only Homeroom puts the owner on, as the row is added.
      add: and(either(manage, join ? and(self, `${role} = ${N.text(join)}`) : null), notOwnerRole),
      edit: manage,
      // The owner may hold a role and give it back; nobody else is the owner.
      editCheck: and(manage, `(${notOwnerRole} OR ${ownersEntry})`),
      // The owner stays on their row.
      remove: and(either(self, manage), `NOT ${ownersEntry}`),
    };
  }
  const right = ({ any, own }) => either(one(any), and(IS_OWNER, one(own)));
  return {
    // Likewise, whoever adds a shared row reads it back at once.
    read: t.shared.through ? right(t.access.read) : either(right(t.access.read), `(${IS_MEMBER} AND ${IS_OWNER})`),
    add: right(t.access.add),
    edit: right(t.access.edit),
    remove: right(t.access.remove),
  };
}

/** The columns of a shared table no request changes once the row is there. */
function fixedColumns(t) {
  if (t.shared.people) return [sharing.PEOPLE_COLUMNS.row, sharing.PEOPLE_COLUMNS.person];
  return t.shared.through && !sharing.movable(t) ? [t.shared.through] : [];
}

// ── What server functions are lent ───────────────────────────────────────
//
// A function's SQL runs as `<db>_call` with its caller's settings, so every
// policy below holds for it as for the caller's own table requests. `allow`
// lends one function more: a policy for `<db>_call` alone that holds while
// `homeroom.fn` names it, which only the data service sets. `viaFunctions`
// takes the caller's own right away: its policy is not written, for either
// role, and the function that has it in `allow` still does. A room's action is a
// call too, named `match.finish`: no function's name has a dot.

const COMMANDS = Object.freeze({ read: 'SELECT', add: 'INSERT', edit: 'UPDATE', remove: 'DELETE' });

/** Who is lent what: Map of table → Map of right → the SQL condition of the calls that have it. */
function lentRights(decl) {
  const callers = new Map();
  const calls = [
    ...Object.keys(decl.functions || {}).sort().map((f) => ({ f, ok: FUNCTION_NAME_RE.test(f), ...decl.functions[f] })),
    ...Object.keys(decl.rooms || {}).sort().flatMap((room) => Object.keys(decl.rooms[room].actions).sort()
      .map((action) => ({ f: `${room}.${action}`, ok: ROOM_NAME_RE.test(room) && ROOM_NAME_RE.test(action), call: 'members', allow: decl.rooms[room].actions[action].allow }))),
  ];
  for (const { f, ok, allow = {}, call } of calls) {
    for (const t of Object.keys(allow)) {
      if (!ok) throw new SchemaError('bad_declarations', `Unusable function name ${JSON.stringify(f)}`);
      if (!Object.prototype.hasOwnProperty.call(decl.tables, t)) throw new SchemaError('bad_declarations', `The function ${f} is allowed ${JSON.stringify(t)}, which is not declared`);
      for (const right of allow[t]) {
        if (!Object.prototype.hasOwnProperty.call(COMMANDS, right)) throw new SchemaError('bad_declarations', `The function ${f} is allowed ${JSON.stringify(right)} on ${t}, which is not a right`);
        if (!callers.has(t)) callers.set(t, new Map());
        const rights = callers.get(t);
        if (!rights.has(right)) rights.set(right, { members: [], admin: [] });
        rights.get(right)[call === 'members' ? 'members' : 'admin'].push(f);
      }
    }
  }
  const among = (who, names) => (names.length ? `(${who} AND ${FN} = ANY (ARRAY[${names.map(N.text).join(', ')}]))` : null);
  return new Map([...callers].map(([t, rights]) => [t, new Map([...rights].map(([right, { members, admin }]) => {
    const list = [among(IS_MEMBER, members), among(IS_ADMIN, admin)].filter(Boolean);
    return [right, list.length > 1 ? `(${list.join(' OR ')})` : list[0]];
  }))]));
}

/**
 * What a function lent a right on a shared table's people still may not do:
 * the owner stays on their row, and nobody else becomes its owner (as
 * sharedRules, except that it must see the shared row to say so).
 */
function peopleGuards(name, t) {
  if (!sharing.isPeople(t)) return {};
  const c = sharing.PEOPLE_COLUMNS;
  const [role, row, person] = [c.role, c.row, c.person].map((column) => `${N.ident(name)}.${N.ident(column)}`);
  const root = (is) => `EXISTS (SELECT 1 FROM ${N.table(t.shared.table)} hr_root WHERE hr_root."id" = ${row} AND hr_root."owner_id" ${is} ${person})`;
  const notOwnerRole = `${role} <> ${N.text(sharing.OWNER_ROLE)}`;
  return { add: notOwnerRole, edit: `(${notOwnerRole} OR ${root('=')})`, remove: root('IS DISTINCT FROM') };
}

/** Policies of a table: the caller's own rights less what is closed, then what functions are lent. */
function policies(name, t, tables, functions, lent) {
  const closed = new Set((t.viaFunctions || []).map((right) => COMMANDS[right]));
  const own = (forCalls) => ownPolicies(name, t, tables, functions, forCalls ? lent : null).filter((p) => !closed.has(p.command));
  const out = own(false);
  // A row pointing at a table only functions read: refused to a table
  // request whatever it names, to a call when it cannot read the row named.
  const plain = new Map(out.map((p) => [p.name, p.check]));
  for (const p of own(true)) if (p.check !== plain.get(p.name)) out.push({ ...p, name: p.name.replace('hr_', 'hr_call_'), calls: true });
  const refs = referenceChecks(name, t, tables, lent);
  const guards = peopleGuards(name, t);
  for (const [right, is] of lent.get(name) || []) {
    const guarded = [is, guards[right]].filter(Boolean);
    out.push({
      name: `hr_fn_${right}`,
      command: COMMANDS[right],
      using: right === 'add' ? null : right === 'edit' ? is : guarded.join(' AND '),
      check: right === 'add' || right === 'edit' ? [...guarded, ...refs].join(' AND ') : null,
      calls: true,
    });
  }
  return out;
}

/**
 * A reference may only name a row its writer can read, so it never tells of
 * one they cannot. `lent`: for a call, which may read a table nobody else does.
 */
function referenceChecks(name, t, tables, lent = null) {
  const q = N.ident(name);
  const refChecks = [];
  for (const [colName, col] of Object.entries(t.columns)) {
    if (col.type !== 'ref') continue;
    const target = tables[col.to];
    const outer = `${q}.${N.ident(colName)}`;
    const readable = target && (target.read !== 'none' || lent?.get(col.to)?.has('read'))
      ? `EXISTS (SELECT 1 FROM ${N.table(col.to)} hr_ref WHERE hr_ref."id" = ${outer})`
      : 'false';
    refChecks.push(col.required ? readable : `(${outer} IS NULL OR ${readable})`);
  }
  return refChecks;
}

/** The caller's own policies, by command, from the table's preset and its references (B3). */
function ownPolicies(name, t, tables, functions, lent) {
  const everyone = sharing.openToVisitors(t) ? MAY_LOOK : null;
  const refChecks = referenceChecks(name, t, tables, lent);
  const withRefs = (base) => [base, ...refChecks].join(' AND ');
  // Both of a person's rights end when they leave: their rows stay, and are
  // theirs again if they rejoin.
  const mine = `(${IS_MEMBER} AND ${IS_OWNER})`;
  if (sharing.isShared(t)) {
    const rule = sharedRules(name, t, tables, functions);
    const add = rule.add && withRefs(rule.add);
    return [
      { name: 'hr_select', command: 'SELECT', using: everyone || rule.read, check: null },
      { name: 'hr_insert', command: 'INSERT', using: null, check: add },
      { name: 'hr_update', command: 'UPDATE', using: rule.edit, check: (rule.editCheck || rule.edit) && withRefs(rule.editCheck || rule.edit) },
      { name: 'hr_delete', command: 'DELETE', using: rule.remove, check: null },
    ].filter((p) => p.using || p.check);
  }
  const read = { anyone: 'true', members: everyone || IS_MEMBER, owner: mine, admin: IS_ADMIN }[t.read] || null;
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

const follows = (t) => sharing.isShared(t) && !!t.shared.through && !t.shared.people;

/** The generator's own guard on a shared table's rules (sharing.js wrote them). */
function checkShared(name, t, tables) {
  const bad = (why) => { throw new SchemaError('bad_declarations', `${name}: ${why}`); };
  if (t.write !== 'shared' || !t.shared || !t.access) bad('a shared table without its rules');
  const root = Object.prototype.hasOwnProperty.call(tables, t.shared.table) ? tables[t.shared.table] : null;
  if (!root || !sharing.isShared(root) || root.shared.through) bad('does not follow a shared table');
  if (t.shared.through) {
    const col = t.columns[t.shared.through];
    if (!col || col.type !== 'ref' || col.to !== t.shared.table || !col.required) bad('is not tied to its shared row');
  } else if (root !== t) bad('names another table as itself');
  const people = `${t.shared.table}${sharing.PEOPLE_SUFFIX}`;
  if (root.shared.roles.length && !(tables[people] && sharing.isPeople(tables[people]))) bad(`the table ${people} is missing`);
  const known = ['owner', 'members', ...root.shared.roles];
  for (const right of sharing.RIGHTS) {
    const { any, own } = t.access[right] || {};
    if (!Array.isArray(any) || !Array.isArray(own) || [...any, ...own].some((who) => !known.includes(who))) bad(`unusable rule for ${right}`);
  }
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
    if (sharing.isShared(t)) checkShared(name, t, decl.tables);
    if (t.anonymous && t.write !== 'members') throw new SchemaError('bad_declarations', `${name}: anonymous on a table whose rows belong to somebody`);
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
        if (onDelete === 'restrict' && !sharing.everyMemberReads(t)) {
          throw new SchemaError('bad_declarations', `${name}.${colName}: restrict from a table not every member reads`);
        }
        if (target.private && !t.private) throw new SchemaError('bad_declarations', `${name} refers to the private table ${col.to} and must be private too`);
        // A reference between two tables that follow the same shared one
        // stays within one shared row: a comment is on a card of its board,
        // and moves with it.
        const along = follows(t) && follows(target) && t.shared.table === target.shared.table ? [t.shared.through, target.shared.through] : null;
        fks.push({ name: fkName(colName, col.to, onDelete, along), column: colName, to: col.to, onDelete, along });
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
      if (sharing.isShared(t) && !sharing.isPeople(t) && sharing.keyTells(t, u)) {
        throw new SchemaError('bad_declarations', `${name}: a unique key of a shared table would tell of a row its writer cannot see`);
      }
      indexes.push({ columns: [...u], unique: true });
    }
    // The rows of one shared row, in order; also what a reference between
    // two such tables points at (`key`: made before those references).
    if (follows(t)) indexes.push({ columns: [t.shared.through, 'id'], unique: true, key: true });
    // A declared index ends with `id`, so it also serves the cursor (B4).
    for (const ix of t.index || []) {
      checkCols(ix, 'index');
      if (follows(t) && ix[0] === t.shared.through && (ix.length === 1 || (ix.length === 2 && ix[1] === 'id'))) continue;
      indexes.push({ columns: ix.includes('id') ? [...ix] : [...ix, 'id'], unique: false });
    }
    // Every reference is indexed, so a parent's delete finds its children
    // (cascade, restrict, setNull): by a declared index that starts with it,
    // else by one of its own.
    for (const k of fks) {
      if (k.onDelete === 'zone' || indexes.some((ix) => ix.columns[0] === k.column)) continue;
      indexes.push({ columns: [k.column, 'id'], unique: false, auto: true });
    }
    // A person's own shared rows.
    if (sharing.isShared(t) && !t.shared.through) indexes.push({ columns: ['owner_id', 'id'], unique: false, auto: true });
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
      closed: [...(t.viaFunctions || [])],
      anonymous: !!t.anonymous,
      fixed: sharing.isShared(t) ? fixedColumns(t) : [],
      // A shared table with roles: the table of its people, where its owner goes.
      people: sharing.isShared(t) && !t.shared.through && t.shared.roles.length ? `${name}${sharing.PEOPLE_SUFFIX}` : null,
      onOwnerDeleted: t.onOwnerDeleted || 'delete',
      columns,
      checks,
      fks,
      indexes: uniqIndexes,
      zoneColumns: columns.filter((c) => c.type === 'zone').map((c) => c.name),
      // The rooms its rows have: what they saved goes with the row.
      rooms: Object.keys(decl.rooms || {}).filter((room) => decl.rooms[room].on === name).sort(),
      userColumns: columns.filter((c) => c.type === 'user').map((c) => c.name),
    });
  }
  const functions = new Map();
  const lent = lentRights(decl);
  for (const [name, t] of tables) {
    t.lent = [...(lent.get(name) || new Map()).keys()];
    t.policies = policies(name, decl.tables[name], decl.tables, functions, lent);
  }
  return { tables, functions: [...functions.values()], drop: decl.drop || { tables: [], columns: {} } };
}

/** The system columns of one table. Who added a row is its default alone: no role may write `owner_id`. */
const systemColumnsSql = (t) => [
  '"id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
  `"owner_id" bigint${t.anonymous ? '' : ` DEFAULT ${USER}`}`,
  '"created_at" timestamptz NOT NULL DEFAULT pg_catalog.now()',
  '"updated_at" timestamptz NOT NULL DEFAULT pg_catalog.now()',
];

/** Who may ask a shared table's functions: the roles whose policies do. */
function functionGrants(db, fn) {
  const f = `public.${N.ident(fn.name)}()`;
  return [`REVOKE ALL ON FUNCTION ${f} FROM PUBLIC`, `GRANT EXECUTE ON FUNCTION ${f} TO ${N.ident(N.roles(db).tbl)}, ${N.ident(N.roles(db).call)}`];
}

/**
 * Grants of columns of one table to the roles whose rights the policies
 * decide, each only for what some policy could let it do. `columns`: those
 * of each right (`remove`: whether to grant DELETE).
 */
function columnGrants(db, t, columns) {
  const r = N.roles(db);
  const q = N.table(t.name);
  const direct = (right) => (right === 'read' ? t.read !== 'none' : t.write !== 'none' && !t.closed.includes(right));
  const out = [];
  for (const [role, may] of [[r.tbl, direct], [r.call, (right) => direct(right) || t.lent.includes(right)]]) {
    const list = (right) => (may(right) && columns[right]?.length ? [`${COMMANDS[right]} (${columns[right].join(', ')})`] : []);
    const read = list('read');
    const write = [...list('add'), ...list('edit')];
    for (const what of [read, write]) if (what.length) out.push(`GRANT ${what.join(', ')} ON ${q} TO ${N.ident(role)}`);
    if (columns.remove && may('remove')) out.push(`GRANT DELETE ON ${q} TO ${N.ident(role)}`);
  }
  return out;
}

/** The grants of one table, for the switch (B3: column by column for <db>_tbl and <db>_call). */
function grantStatements(db, t) {
  const r = N.roles(db);
  const q = N.table(t.name);
  const out = [
    `REVOKE ALL ON ${q} FROM PUBLIC, ${N.servingRoles(db)}`,
    // An erasure's role and a data migration's reach every row (BYPASSRLS).
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${q} TO ${N.ident(r.fn)}, ${N.ident(r.mig)}`,
  ];
  const declared = t.columns.map((c) => N.ident(c.name));
  return [...out, ...columnGrants(db, t, {
    read: [...N.SYSTEM_COLUMNS.map(N.ident), ...declared],
    // `id`, `owner_id`, `created_at` and `updated_at` are never written by a
    // request or a call: no grant, so one that names them is refused (B3).
    add: declared,
    edit: t.columns.filter((c) => !t.fixed.includes(c.name)).map((c) => N.ident(c.name)),
    remove: true,
  })];
}

function policyStatements(db, t) {
  const q = N.table(t.name);
  return t.policies.map((p) => `CREATE POLICY ${N.ident(p.name)} ON ${q} AS PERMISSIVE FOR ${p.command} TO ${p.calls ? N.ident(N.roles(db).call) : 'PUBLIC'}`
    + (p.using ? ` USING (${p.using})` : '') + (p.check ? ` WITH CHECK (${p.check})` : ''));
}

module.exports = {
  INT_MAX, COLUMN_TYPES, ICU, USER, ROLE, ON_DELETE, systemColumnsSql,
  SchemaError, build, sqlType, catalogType, defaultSql, columnRules,
  checkName, fkName, indexName, functionGrants, columnGrants, grantStatements, policyStatements,
};
