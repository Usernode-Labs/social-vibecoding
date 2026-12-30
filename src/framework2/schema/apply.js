'use strict';

// Applying a release's declarations to its database, in steps that each
// leave the database usable (B8):
//
//   1. expand    new tables, new columns (nullable or with a default), the
//                rules of a new column that has a default NOT VALID, new
//                indexes CONCURRENTLY; additive, so the release still
//                serving does not see them. Each statement under a 2 s
//                lock_timeout, tried again. An index a failed concurrent
//                build left invalid is dropped and built again.
//   2. migrate   the release's new data migrations, statement by statement,
//                through a runner the caller gives (the data service as
//                <db>_mig, scope `migrate`), each committed and recorded on
//                its own, so a failed run resumes where it failed.
//   3. validate  the rules expand added, over the rows already there; a row
//                that breaks one fails the release, and that rule is taken
//                off again. Then the pre-check of the TIGHTENED rules (a
//                column made `required`, a new `min`, `max`, `maxLength` or
//                `oneOf` on an existing column, and every rule of a new
//                column with no default; contract section 9): a plain read
//                for a row that breaks one, which fails the release before
//                anything moved.
//   4. switch    one short transaction: renames, the tightened rules added
//                NOT VALID (so the release still serving never met them),
//                then every table's grants, row policies, triggers and
//                marks written again whole; the caller then moves the
//                release pointer. What the release drops keeps its grants
//                until step 5, so the release still serving is answered as
//                before until then, and with 42703 or 42P01 (a 503 the SDK
//                retries) after, never with a refusal.
//   4b. validateAfterSwitch  the tightened rules validated. A row the old
//                release wrote after the pre-check leaves its rule NOT VALID
//                (new writes are still checked): answered, for the caller to
//                record as an event, never thrown; the next release tries
//                again.
//   5. contract  after the pointer moved: a dropped column copied out with
//                its row's id, owner_id and user columns into a kept table
//                and dropped; a dropped table stripped of its keys and
//                renamed; obsolete indexes dropped; kept data past 30 days
//                removed.
//
// Every step is recorded in `_homeroom_schema`, and each one starts from
// what the catalog and those records say, so a release that failed halfway
// is finished by the next attempt and a preview copied from production
// starts from what production holds.
//
// The caller hands a node-postgres client connected to the app's database
// as the platform's administrative login (a superuser, or a member of the
// owner role); the steps run as `<db>_owner` (SET ROLE), never as a role
// that serves requests.

const N = require('./names');
const M = require('./model');
const P = require('./platform');
const W = require('./wall');
const Z = require('./zones');
const catalog = require('./catalog');
const { splitStatements } = require('./split');
const { run } = require('./run');
const { OWNER_ROLE, isPeople } = require('../sharing');

// The trigger that puts a shared row's owner on its people (platform.js).
const OWNER_TRIGGER = 'hr_people_owner';

const { SchemaError } = M;
const LOCK_TIMEOUT = '2s';
const LOCK_TRIES = 6;
const KEEP_DAYS = 30;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function withLockRetry(fn, { tries = LOCK_TRIES, onRetry = null } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (err && err.code === '55P03' && attempt < tries) {
        if (onRetry) await onRetry(err);
        await sleep(150 * attempt);
        continue;
      }
      throw err;
    }
  }
}

async function inTransaction(client, fn) {
  await run(client, 'BEGIN');
  try {
    const out = await fn();
    await run(client, 'COMMIT');
    return out;
  } catch (err) {
    await run(client, 'ROLLBACK').catch(() => {});
    throw err;
  }
}

/** B12: refuse a database that is not UTF8 or a server without ICU's und-x-icu. */
async function checkDatabase(client) {
  const { rows: [r] } = await run(client, `SELECT pg_catalog.pg_encoding_to_char(d.encoding) AS encoding,
    EXISTS (SELECT 1 FROM pg_catalog.pg_collation c WHERE c.collname = 'und-x-icu' AND c.collprovider = 'i') AS icu
    FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()`);
  if (!r || r.encoding !== 'UTF8') throw new SchemaError('not_utf8', `The database is ${r ? r.encoding : 'missing'}, not UTF8`);
  if (!r.icu) throw new SchemaError('no_icu', 'The server has no ICU collation und-x-icu');
}

// The schema step's statements run as the database's owner, each waiting at
// most LOCK_TIMEOUT for its lock (and tried again), so a long transaction of
// the serving release delays a release rather than queueing every request
// behind a waiting ALTER.
async function asOwner(client, db, fn) {
  const owner = N.roles(db).owner;
  await run(client, `SET ROLE ${N.ident(owner)}`);
  await run(client, `SET lock_timeout = '${LOCK_TIMEOUT}'`);
  try {
    return await fn();
  } finally {
    await run(client, 'RESET lock_timeout').catch(() => {});
    await run(client, 'RESET ROLE').catch(() => {});
  }
}

/** A database made before `<db>_call` gets it with its next release (wall.js). */
async function ensureCallRole(client, db) {
  if ((await run(client, W.callRoleSql(db))).rows.length) return;
  for (const sql of W.callRoleStatements(db)) await run(client, sql);
}

async function record(client, row) {
  const { rows: [r] } = await run(client, `INSERT INTO ${N.table(N.SCHEMA)}
    ("kind", "release", "decl", "name", "seq", "stmt", "sql", "declarations", "detail")
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb) RETURNING "id"::bigint AS id`, [
    row.kind, row.release ?? null, row.declHash ?? null, row.name ?? null, row.seq ?? null, row.stmt ?? null,
    row.sql ?? null, row.declarations == null ? null : JSON.stringify(row.declarations),
    row.detail == null ? null : JSON.stringify(row.detail),
  ]);
  return String(r.id);
}

// Reading the catalog opens a table now and then (a column default's
// expression), so it waits on a lock like any statement here.
const readCatalog = (client) => withLockRetry(() => catalog.read(client));

// ── The platform's tables and the zones ────────────────────────────────

async function bootstrap(client) {
  for (const sql of P.bootstrapStatements()) await withLockRetry(() => run(client, sql));
}

async function fillZones(client) {
  const { rows } = await run(client, 'SELECT "name" FROM pg_catalog.pg_timezone_names');
  const pairs = Z.zoneRows(rows.map((r) => r.name));
  await run(client, P.ZONES_FILL_SQL, [JSON.stringify(pairs)]);
  return pairs.length;
}

// ── The difference ──────────────────────────────────────────────────────

function isRuleName(name) { return /^hr_ck_[0-9a-f]{20}$/.test(name); }
function isKeyName(name) { return /^hr_fk_[0-9a-f]{20}$/.test(name); }
function isIndexName(name) { return /^hr_ix_[0-9a-f]{20}$/.test(name); }

/**
 * Pure over what `catalog.read` answered: what each step must do to bring
 * the database to `model`. Refuses, before anything changes, a removal the
 * declarations do not list under `drop`, a type change that is not a
 * widening, and a name reused while its old holder is renamed away.
 */
function diff(model, cur) {
  const drop = model.drop || { tables: [], columns: {} };
  const plan = {
    newTables: [], renameTables: [], renameColumns: [], addColumns: [], alterTypes: [],
    addChecks: [], tightenChecks: [], addKeys: [], addIndexes: [], renameObjects: [],
    keepChecks: new Map(), keepKeys: new Map(), keepIndexes: new Set(),
    dropTables: [], dropColumns: [], pendingTables: Object.create(null),
  };
  const curName = new Map(); // desired table → its name in the database now (null: new)
  const takenOld = new Set();
  for (const t of model.tables.values()) {
    if (cur.tables.has(t.name)) curName.set(t.name, t.name);
    else if (t.was && cur.tables.has(t.was) && !model.tables.has(t.was) && !takenOld.has(t.was)) {
      curName.set(t.name, t.was);
      takenOld.add(t.was);
      plan.renameTables.push([t.was, t.name]);
    } else curName.set(t.name, null);
  }
  // A failed preparation can leave physical additions that no serving release owned.
  // Only additions journaled since the last switch may be retired implicitly.
  const last = catalog.lastSwitch(cur.records);
  const additions = cur.records.filter((r) => r.kind === 'expand_objects' && (!last || BigInt(r.id) > BigInt(last.id)));
  const retiring = last?.detail || {};
  const abandonedTable = (name) => additions.find((r) => r.detail.tables.includes(name))?.declarations.tables[name]
    || (Object.hasOwn(retiring.pendingTables || {}, name) && retiring.pendingTables[name]);
  const abandonedColumn = (table, column) => additions.find((r) =>
    r.detail.columns.some(([t, c]) => t === table && c === column));
  const mapped = new Set([...curName.values()].filter(Boolean));
  // The people of a table that is no longer shared by roles go with its rule
  // (compareDeclarations says so too).
  const leftBehind = (name) => {
    const was = last?.declarations?.tables[name];
    return !!was && isPeople(was) && mapped.has(was.shared.table);
  };
  for (const name of cur.tables.keys()) {
    if (mapped.has(name)) continue;
    const pending = abandonedTable(name);
    if (pending) plan.pendingTables[name] = pending;
    if (!(drop.tables || []).includes(name) && !pending && !leftBehind(name)) {
      throw new SchemaError('undeclared_removal', `The table ${name} is gone from the declarations but not listed under drop`, { table: name });
    }
    plan.dropTables.push(name);
  }
  const targetNow = (to) => (to === N.ZONES ? N.ZONES : (curName.get(to) || to));

  for (const t of model.tables.values()) {
    const tc = curName.get(t.name);
    t.cur = tc;
    if (!tc) {
      plan.newTables.push(t);
      for (const k of t.fks) plan.addKeys.push({ table: t, key: k, tableNow: t.name, columnNow: k.column, targetNow: targetNow(k.to) });
      for (const ix of t.indexes) plan.addIndexes.push({ table: t, index: ix, tableNow: t.name, columnsNow: ix.columns, concurrently: false });
      continue;
    }
    const have = cur.tables.get(tc);
    const colNow = new Map();
    const takenCols = new Set();
    for (const c of t.columns) {
      if (have.columns.has(c.name)) colNow.set(c.name, c.name);
      else if (c.was && have.columns.has(c.was) && !t.columns.some((o) => o.name === c.was) && !takenCols.has(c.was)) {
        colNow.set(c.name, c.was);
        takenCols.add(c.was);
        plan.renameColumns.push({ table: t.name, from: c.was, to: c.name });
      } else colNow.set(c.name, null);
    }
    const nowOf = (name) => (N.SYSTEM_COLUMNS.includes(name) ? name : (colNow.get(name) || name));
    const mappedCols = new Set([...colNow.values()].filter(Boolean));
    const dropped = (drop.columns && drop.columns[t.name]) || [];
    for (const name of have.columns.keys()) {
      if (N.SYSTEM_COLUMNS.includes(name) || mappedCols.has(name)) continue;
      const attempt = abandonedColumn(tc, name);
      const pending = attempt?.detail.columns.find(([table, column]) => table === tc && column === name)?.[2]
        || retiring.pendingColumns?.find((c) => c.table === tc && c.column === name)?.pending;
      if (!dropped.includes(name) && !pending) {
        throw new SchemaError('undeclared_removal', `The column ${t.name}.${name} is gone from the declarations but not listed under drop`, { table: t.name, column: name });
      }
      plan.dropColumns.push({ table: t.name, column: name, tableNow: tc, pending });
    }
    for (const c of t.columns) {
      const now = colNow.get(c.name);
      if (!now) { plan.addColumns.push({ table: t, column: c, tableNow: tc }); continue; }
      const got = have.columns.get(now);
      if (got.type !== c.catalog.type) {
        if (got.type === 'bigint' && c.catalog.type === 'double precision') plan.alterTypes.push({ table: t, column: c, tableNow: tc, columnNow: now });
        else throw new SchemaError('type_change', `${t.name}.${c.name} is ${got.type} and cannot become ${c.catalog.type}`, { table: t.name, column: c.name });
      } else if (c.catalog.collation && got.collation !== c.catalog.collation) {
        plan.alterTypes.push({ table: t, column: c, tableNow: tc, columnNow: now });
      }
    }
    // Rules, keys and indexes: kept by name, renamed from the name the old
    // declared names give, or added.
    for (const k of t.checks) {
      const colNowName = nowOf(k.column);
      const alt = M.checkName(colNowName, k.rule, k.params);
      if (have.constraints.has(k.name)) plan.keepChecks.set(`${tc}.${k.name}`, k);
      else if (alt !== k.name && have.constraints.has(alt)) {
        plan.keepChecks.set(`${tc}.${alt}`, k);
        plan.renameObjects.push({ kind: 'constraint', table: t.name, from: alt, to: k.name });
      } else {
        // A new column with a default carries its rules from expand on: the
        // serving release's inserts get the default. Any other new rule
        // tightens what is there, and waits for the switch.
        const column = t.columns.find((c) => c.name === k.column);
        const entry = { table: t, check: k, tableNow: tc, columnNow: colNowName };
        if (column && !colNow.get(column.name) && column.default) plan.addChecks.push(entry);
        else plan.tightenChecks.push(entry);
      }
    }
    for (const k of t.fks) {
      const alt = M.fkName(nowOf(k.column), targetNow(k.to), k.onDelete, k.along);
      if (have.constraints.has(k.name)) plan.keepKeys.set(`${tc}.${k.name}`, k);
      else if (alt !== k.name && have.constraints.has(alt)) {
        plan.keepKeys.set(`${tc}.${alt}`, k);
        plan.renameObjects.push({ kind: 'constraint', table: t.name, from: alt, to: k.name });
      } else plan.addKeys.push({ table: t, key: k, tableNow: tc, columnNow: nowOf(k.column), targetNow: targetNow(k.to) });
    }
    for (const ix of t.indexes) {
      const columnsNow = ix.columns.map(nowOf);
      const alt = M.indexName(tc, columnsNow, ix.unique);
      const found = cur.indexes.get(ix.name);
      const foundAlt = alt !== ix.name ? cur.indexes.get(alt) : null;
      if (found && found.valid && found.table === tc) plan.keepIndexes.add(ix.name);
      else if (foundAlt && foundAlt.valid && foundAlt.table === tc) {
        plan.keepIndexes.add(alt);
        plan.renameObjects.push({ kind: 'index', table: t.name, from: alt, to: ix.name });
      } else plan.addIndexes.push({ table: t, index: ix, tableNow: tc, columnsNow, concurrently: true, invalid: !!found });
    }
  }
  for (const t of plan.newTables) {
    if (cur.tables.has(t.name) || plan.renameTables.some(([from]) => from === t.name)) {
      throw new SchemaError('name_reused', `The new table ${t.name} has the name of a table being renamed`, { table: t.name });
    }
  }
  return plan;
}

// ── 1. Expand ───────────────────────────────────────────────────────────

function createTableSql(t) {
  const q = N.table(t.name);
  const cols = M.systemColumnsSql(t);
  for (const c of t.columns) cols.push(`${N.ident(c.name)} ${c.sql}${c.default ? ` DEFAULT ${c.default}` : ''}`);
  for (const k of t.checks) cols.push(`CONSTRAINT ${N.ident(k.name)} CHECK (${k.sql(N.ident(k.column))})`);
  return `CREATE TABLE ${q} (\n  ${cols.join(',\n  ')}\n)`;
}

function createTableStatements(db, t) {
  const q = N.table(t.name);
  return [
    createTableSql(t),
    `ALTER TABLE ${q} ENABLE ROW LEVEL SECURITY`,
    `CREATE TRIGGER "hr_touch" BEFORE UPDATE ON ${q} FOR EACH ROW EXECUTE FUNCTION public."_homeroom_touch"()`,
    `REVOKE ALL ON ${q} FROM PUBLIC`,
    // A data migration of this release may fill it before the switch
    // writes every grant again.
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${q} TO ${N.ident(N.roles(db).mig)}`,
    ...(t.private ? [`COMMENT ON TABLE ${q} IS 'staging:private'`] : []),
  ];
}

function keySql(tableNow, columnNow, key, targetNow) {
  const q = N.table(tableNow);
  if (key.onDelete === 'zone') {
    return `ALTER TABLE ${q} ADD CONSTRAINT ${N.ident(key.name)} FOREIGN KEY (${N.ident(columnNow)}) REFERENCES ${N.table(N.ZONES)} ("name") NOT VALID`;
  }
  if (key.along) {
    // Both rows are of one shared row, and stay so when the target moves.
    const [own, theirs] = key.along.map(N.ident);
    const gone = key.onDelete === 'setNull' ? `SET NULL (${N.ident(columnNow)})` : M.ON_DELETE[key.onDelete];
    return `ALTER TABLE ${q} ADD CONSTRAINT ${N.ident(key.name)} FOREIGN KEY (${N.ident(columnNow)}, ${own}) REFERENCES ${N.table(targetNow)} ("id", ${theirs}) ON DELETE ${gone} ON UPDATE CASCADE NOT VALID`;
  }
  return `ALTER TABLE ${q} ADD CONSTRAINT ${N.ident(key.name)} FOREIGN KEY (${N.ident(columnNow)}) REFERENCES ${N.table(targetNow)} ("id") ON DELETE ${M.ON_DELETE[key.onDelete]} NOT VALID`;
}

function indexSql(tableNow, columnsNow, ix, concurrently) {
  return `CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${concurrently ? 'CONCURRENTLY ' : ''}${N.ident(ix.name)} ON ${N.table(tableNow)} (${columnsNow.map(N.ident).join(', ')})`;
}

function uniqueFailure(err, { table, name }) {
  return new SchemaError('validation_failed',
    `Rows already in ${table} break a rule of this release`, { table, constraint: name, cause: err.code });
}

async function expand(client, plan, { db, log = [] } = {}) {
  const exec = async (sql) => { log.push(sql); await withLockRetry(() => run(client, sql)); };
  for (const t of plan.newTables) {
    const statements = createTableStatements(db, t);
    await withLockRetry(() => inTransaction(client, async () => {
      for (const sql of statements) await run(client, sql);
    }));
    log.push(...statements);
  }
  for (const a of plan.addColumns) {
    await exec(`ALTER TABLE ${N.table(a.tableNow)} ADD COLUMN ${N.ident(a.column.name)} ${a.column.sql}${a.column.default ? ` DEFAULT ${a.column.default}` : ''}`);
  }
  for (const a of plan.alterTypes) {
    await exec(`ALTER TABLE ${N.table(a.tableNow)} ALTER COLUMN ${N.ident(a.columnNow)} TYPE ${a.column.sql}`);
  }
  for (const a of plan.addChecks) {
    await exec(`ALTER TABLE ${N.table(a.tableNow)} ADD CONSTRAINT ${N.ident(a.check.name)} CHECK (${a.check.sql(N.ident(a.columnNow))}) NOT VALID`);
  }
  const build = async (a) => {
    const name = a.index.name;
    const dropInvalid = `DROP INDEX CONCURRENTLY IF EXISTS public.${N.ident(name)}`;
    if (a.invalid) await exec(dropInvalid);
    const sql = indexSql(a.tableNow, a.columnsNow, a.index, a.concurrently);
    log.push(sql);
    try {
      // A concurrent build that fails (its lock wait timed out, or it was
      // cut off) leaves an invalid index of this name: dropped, then built
      // again.
      await withLockRetry(() => run(client, sql), { onRetry: a.concurrently ? () => run(client, dropInvalid) : null });
    } catch (err) {
      if (a.concurrently) await run(client, dropInvalid).catch(() => {});
      if (err && err.code === '23505') throw uniqueFailure(err, { table: a.table.name, name });
      throw err;
    }
  };
  // First what a reference between two followers of a shared row points at.
  // No new rule for the serving release: `id` alone is unique already.
  for (const a of plan.addIndexes) if (a.index.key) await build(a);
  for (const a of plan.addKeys) await exec(keySql(a.tableNow, a.columnNow, a.key, a.targetNow));
  // Enforce a new uniqueness rule only in the switch transaction.
  for (const a of plan.addIndexes) if (!a.index.unique) await build(a);
  return log;
}

// ── 2. Data migrations ──────────────────────────────────────────────────

/**
 * Runs the release's data migrations not yet applied, in name order.
 * `migrations`: [{ name, sql }], every file of the release. Each statement
 * has a number, `seq`, counted over every file in name order, so a
 * statement keeps its number from release to release (an applied file
 * cannot change, and a new file must sort after the applied ones).
 * `runStatement({ decl, seq, sql, stmt, name })` sends it to the data
 * service's `migrate` scope (a pass naming `decl`), which runs it as
 * <db>_mig and records ('migrate', decl, seq, stmt) in `_homeroom_schema`
 * in the statement's own transaction, or answers that it is recorded
 * already. A statement recorded under any declarations is not sent again,
 * so a release resumes at the statement that failed even when its
 * declarations changed in between; one recorded with other text fails the
 * release. A file whose statements all ran is recorded, by the owner, as
 * 'migrate_file' with its hash.
 */
async function migrate(client, { migrations = [], runStatement = null, declHash = null, release = null } = {}) {
  const { rows } = await run(client, `SELECT "kind", "name", "seq", "stmt" FROM ${N.table(N.SCHEMA)}
    WHERE "kind" IN ('migrate', 'migrate_file') ORDER BY "id"`);
  const files = new Map(rows.filter((r) => r.kind === 'migrate_file').map((r) => [r.name, r.stmt]));
  const done = new Map(rows.filter((r) => r.kind === 'migrate').map((r) => [Number(r.seq), r.stmt]));
  const sorted = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lastApplied = sorted.filter((m) => files.has(m.name)).map((m) => m.name).pop();
  for (const name of files.keys()) {
    if (!sorted.some((m) => m.name === name)) throw new SchemaError('migration_changed', `The applied migration ${name} is gone`, { name });
  }
  let seq = 0;
  let ran = 0;
  for (const m of sorted) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\.sql$/.test(String(m.name || ''))) throw new SchemaError('bad_migration', `Unusable migration name ${JSON.stringify(m.name)}`);
    const fileHash = N.sha256(m.sql);
    const statements = splitStatements(m.sql);
    if (files.has(m.name)) {
      if (files.get(m.name) !== fileHash) throw new SchemaError('migration_changed', `The applied migration ${m.name} changed`, { name: m.name });
      seq += statements.length;
      continue;
    }
    if (lastApplied && m.name < lastApplied) {
      throw new SchemaError('migration_order',
        `Data migrations run once, in name order, and ${lastApplied} has already run: rename the new file ${m.name} so it sorts after ${lastApplied}`,
        { name: m.name, after: lastApplied });
    }
    for (const sql of statements) {
      const stmt = N.sha256(sql);
      const prior = done.get(seq);
      if (prior != null && prior !== stmt) throw new SchemaError('migration_changed', `The migration ${m.name} changed after part of it ran`, { name: m.name, seq });
      if (prior == null) {
        if (!runStatement) throw new SchemaError('no_migration_runner', 'Data migrations need the data service');
        try {
          await runStatement({ decl: declHash, seq, sql, stmt, name: m.name, release });
        } catch (err) {
          throw Object.assign(new SchemaError('migration_failed', `The migration ${m.name} failed: ${err.message}`,
            { name: m.name, seq, cause: err.code }), { cause: err });
        }
        ran += 1;
      }
      seq += 1;
    }
    await record(client, { kind: 'migrate_file', name: m.name, stmt: fileHash, release, declHash });
  }
  if ([...done.keys()].some((n) => n >= seq)) throw new SchemaError('migration_changed', 'An applied migration statement is gone');
  return { ran };
}

// ── 3. Validate ─────────────────────────────────────────────────────────

// `leftover`: the rules of the release already serving; one of them still
// NOT VALID is a tightened rule whose validation found a row after its
// switch, and is tried again after this release's switch, not here.
async function validate(client, model, { log = [], leftover = new Set() } = {}) {
  const cur = await readCatalog(client);
  for (const t of model.tables.values()) {
    const have = cur.tables.get(t.cur || t.name);
    if (!have) continue;
    for (const k of have.constraints.values()) {
      if (k.valid || !(isRuleName(k.name) || isKeyName(k.name)) || leftover.has(k.name)) continue;
      const sql = `ALTER TABLE ${N.table(have.name)} VALIDATE CONSTRAINT ${N.ident(k.name)}`;
      log.push(sql);
      try {
        await withLockRetry(() => run(client, sql));
      } catch (err) {
        if (!['23514', '23503', '23502'].includes(err && err.code)) throw err;
        // Taken off again: a rule this release could not hold is not left
        // on the serving release's writes.
        await withLockRetry(() => run(client, `ALTER TABLE ${N.table(have.name)} DROP CONSTRAINT IF EXISTS ${N.ident(k.name)}`)).catch(() => {});
        const rule = t.checks.find((c) => c.name === k.name) || t.fks.find((c) => c.name === k.name) || null;
        throw new SchemaError('validation_failed', `Rows already in ${t.name} break a rule of this release`,
          { table: t.name, constraint: k.name, column: rule ? rule.column : null, rule: rule ? (rule.rule || 'reference') : null, cause: err.code });
      }
    }
  }
  return log;
}

/**
 * The pre-check of the tightened rules: a plain read per rule for a row
 * that breaks it (a CHECK is broken when it is false; null passes), on the
 * tables and columns as they are named before the switch. Throws
 * validation_failed naming the first one broken; nothing has moved.
 */
async function precheck(client, plan, { log = [] } = {}) {
  for (const a of plan.tightenChecks) {
    const sql = `SELECT EXISTS (SELECT 1 FROM ${N.table(a.tableNow)} WHERE (${a.check.sql(N.ident(a.columnNow))}) IS FALSE) AS broken`;
    log.push(sql);
    const { rows: [r] } = await withLockRetry(() => run(client, sql));
    if (r.broken) {
      throw new SchemaError('validation_failed', `Rows already in ${a.table.name} break a rule of this release`, {
        table: a.table.name, column: a.check.column, rule: a.check.rule, constraint: a.check.name, phase: 'precheck',
      });
    }
  }
  return log;
}

// ── 4. Switch ───────────────────────────────────────────────────────────

function switchStatements(db, model, plan, cur) {
  const out = [`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`];
  for (const [from, to] of plan.renameTables) out.push(`ALTER TABLE ${N.table(from)} RENAME TO ${N.ident(to)}`);
  for (const r of plan.renameColumns) out.push(`ALTER TABLE ${N.table(r.table)} RENAME COLUMN ${N.ident(r.from)} TO ${N.ident(r.to)}`);
  for (const r of plan.renameObjects) {
    out.push(r.kind === 'index'
      ? `ALTER INDEX public.${N.ident(r.from)} RENAME TO ${N.ident(r.to)}`
      : `ALTER TABLE ${N.table(r.table)} RENAME CONSTRAINT ${N.ident(r.from)} TO ${N.ident(r.to)}`);
  }
  // Rules, keys and unique indexes this release no longer has: off before
  // the new release writes, so a dropped column's `required` does not
  // refuse its inserts.
  const renamedFrom = new Set(plan.renameObjects.map((r) => r.from));
  for (const t of model.tables.values()) {
    if (!t.cur) continue;
    const have = cur.tables.get(t.cur);
    const wanted = new Set([...t.checks.map((k) => k.name), ...t.fks.map((k) => k.name)]);
    for (const k of have.constraints.values()) {
      if ((isRuleName(k.name) || isKeyName(k.name)) && !wanted.has(k.name) && !renamedFrom.has(k.name)) {
        out.push(`ALTER TABLE ${N.table(t.name)} DROP CONSTRAINT IF EXISTS ${N.ident(k.name)}`);
      }
    }
  }
  const wantedIndexes = new Set([...model.tables.values()].flatMap((t) => t.indexes.map((ix) => ix.name)));
  for (const ix of cur.indexes.values()) {
    if (ix.unique && isIndexName(ix.name) && !wantedIndexes.has(ix.name) && !renamedFrom.has(ix.name)) {
      out.push(`DROP INDEX IF EXISTS public.${N.ident(ix.name)}`);
    }
  }
  // The tightened rules, NOT VALID: checked on every write from here on,
  // validated over the rows there once the pointer moved.
  for (const a of plan.tightenChecks) {
    out.push(`ALTER TABLE ${N.table(a.table.name)} ADD CONSTRAINT ${N.ident(a.check.name)} CHECK (${a.check.sql(N.ident(a.check.column))}) NOT VALID`);
  }
  // A dropped table blocks no write of this release from now on: its rules
  // and keys go. Its grants and policies stay as the release still serving
  // had them until the contract keeps it (keepTable), right after the
  // pointer moved: a request of that release in between is answered as
  // before, and one after the contract is told the app is being updated
  // (42P01, a 503 the SDK retries, then a 426), as for a rename. Revoked
  // here, such a request was refused instead (42501, a 403 nobody retries:
  // found by step 8's local run, 9 Dec).
  for (const name of plan.dropTables) {
    const have = cur.tables.get(name);
    for (const k of have.constraints.values()) {
      if (isRuleName(k.name) || isKeyName(k.name)) out.push(`ALTER TABLE ${N.table(name)} DROP CONSTRAINT IF EXISTS ${N.ident(k.name)}`);
    }
  }
  // Before the policies that ask them.
  for (const fn of model.functions) out.push(fn.sql, ...M.functionGrants(db, fn));
  for (const t of model.tables.values()) {
    const q = N.table(t.name);
    if (t.cur) {
      const defaults = t.columns.map((c) => `ALTER COLUMN ${N.ident(c.name)} ${c.default ? `SET DEFAULT ${c.default}` : 'DROP DEFAULT'}`);
      // A table may become anonymous, or stop being it.
      if (t.anonymous === !!cur.tables.get(t.cur).columns.get('owner_id')?.default) {
        defaults.push(`ALTER COLUMN "owner_id" ${t.anonymous ? 'DROP DEFAULT' : `SET DEFAULT ${M.USER}`}`);
      }
      if (defaults.length) out.push(`ALTER TABLE ${q} ${defaults.join(', ')}`);
      for (const p of cur.tables.get(t.cur).policies) out.push(`DROP POLICY IF EXISTS ${N.ident(p)} ON ${q}`);
    }
    out.push(`ALTER TABLE ${q} ENABLE ROW LEVEL SECURITY`);
    out.push(...M.grantStatements(db, t));
    // A column this release drops keeps the grants of the roles that serve
    // requests, under the
    // table's rules as they are now, until the contract copies it out and
    // drops it (keepColumn), for the same reason as a dropped table above:
    // its rules and key are already off, so it refuses no write of this
    // release.
    const dropped = plan.dropColumns.filter((d) => d.table === t.name && !d.pending).map((d) => N.ident(d.column));
    if (dropped.length) out.push(...M.columnGrants(db, t, { read: dropped, add: dropped, edit: dropped }));
    out.push(...M.policyStatements(db, t));
    out.push(`CREATE OR REPLACE TRIGGER "hr_touch" BEFORE UPDATE ON ${q} FOR EACH ROW EXECUTE FUNCTION public."_homeroom_touch"()`);
    out.push(t.zoneColumns.length
      ? `CREATE OR REPLACE TRIGGER "hr_zone" BEFORE INSERT OR UPDATE ON ${q} FOR EACH ROW EXECUTE FUNCTION public."_homeroom_zone"(${t.zoneColumns.map(N.text).join(', ')})`
      : `DROP TRIGGER IF EXISTS "hr_zone" ON ${q}`);
    // A shared row's owner is on its people (platform.js). The rows there
    // before the trigger get their owner's entry once, where the owner is
    // not on the row already in a role.
    if (t.people) {
      const people = N.table(t.people);
      if (t.cur && !cur.tables.get(t.cur).triggers.includes(OWNER_TRIGGER)) {
        out.push(`INSERT INTO ${people} ("owner_id", "row", "person", "role") SELECT r."owner_id", r."id", r."owner_id", ${N.text(OWNER_ROLE)} FROM ${q} r WHERE r."owner_id" IS NOT NULL ON CONFLICT ("row", "person") DO NOTHING`);
      }
      out.push(`CREATE OR REPLACE TRIGGER ${N.ident(OWNER_TRIGGER)} AFTER INSERT ON ${q} FOR EACH ROW EXECUTE FUNCTION public."_homeroom_owner_entry"(${N.text(t.people)})`);
    } else {
      out.push(`DROP TRIGGER IF EXISTS ${N.ident(OWNER_TRIGGER)} ON ${q}`);
    }
    out.push(t.rooms.length
      ? `CREATE OR REPLACE TRIGGER "hr_rooms" AFTER DELETE ON ${q} FOR EACH ROW EXECUTE FUNCTION public."_homeroom_row_gone"(${t.rooms.map(N.text).join(', ')})`
      : `DROP TRIGGER IF EXISTS "hr_rooms" ON ${q}`);
    out.push(`COMMENT ON TABLE ${q} IS ${t.private ? "'staging:private'" : 'NULL'}`);
  }
  out.push(...P.grantStatements(db));
  return out;
}

// ── 5. Contract ─────────────────────────────────────────────────────────

const keptUntil = (now) => new Date(now.getTime() + KEEP_DAYS * 86400000).toISOString();

/** The declared type of a column in a release's declarations, or null. */
function declaredType(declarations, table, column) {
  const t = declarations && declarations.tables && declarations.tables[table];
  const c = t && t.columns && t.columns[column];
  return c ? c.type : null;
}

async function keepColumn(client, { db, table, column, model, previous, pendingType, release, declHash, now }) {
  const t = model.tables.get(table);
  // Its declared type, from the release before (the table by its name then).
  const type = pendingType || declaredType(previous, (t && t.cur) || table, column) || declaredType(previous, table, column);
  const liveUsers = (t ? t.userColumns : []).filter((c) => c !== column);
  const copied = ['id', 'owner_id', ...liveUsers, column];
  const userColumns = type === 'user' ? [...liveUsers, column] : liveUsers;
  return inTransaction(client, async () => {
    await run(client, `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await run(client, `LOCK TABLE ${N.table(table)} IN SHARE ROW EXCLUSIVE MODE`);
    const id = await record(client, {
      kind: 'kept', release, declHash,
      detail: {
        what: 'column', table, column, type, columns: copied, userColumns,
        private: !!(t && t.private), until: keptUntil(now),
      },
    });
    const kept = `${N.KEPT_PREFIX}${id}`;
    await run(client, `CREATE TABLE ${N.table(kept)} AS SELECT ${copied.map(N.ident).join(', ')} FROM ${N.table(table)}`);
    await run(client, `REVOKE ALL ON ${N.table(kept)} FROM PUBLIC, ${N.servingRoles(db)}`);
    if (t && t.private) await run(client, `COMMENT ON TABLE ${N.table(kept)} IS 'staging:private'`);
    await run(client, `UPDATE ${N.table(N.SCHEMA)} SET "name" = $1 WHERE "id" = $2`, [kept, id]);
    await run(client, `ALTER TABLE ${N.table(table)} DROP COLUMN ${N.ident(column)}`);
    return kept;
  });
}

async function keepTable(client, { db, table, previous, release, declHash, now }) {
  const cur = await readCatalog(client);
  const have = cur.tables.get(table);
  if (!have) return null;
  const prevTable = previous && previous.tables && previous.tables[table];
  const columns = [...have.columns.keys()];
  const userColumns = prevTable
    ? Object.entries(prevTable.columns || {}).filter(([, c]) => c.type === 'user').map(([n]) => n).filter((n) => columns.includes(n))
    : [];
  return inTransaction(client, async () => {
    await run(client, `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    const id = await record(client, {
      kind: 'kept', release, declHash,
      detail: {
        what: 'table', table, columns, userColumns,
        types: prevTable ? Object.fromEntries(Object.entries(prevTable.columns || {}).map(([n, c]) => [n, c.type])) : null,
        private: have.comment === 'staging:private', until: keptUntil(now),
      },
    });
    const kept = `${N.KEPT_PREFIX}${id}`;
    const q = N.table(table);
    await run(client, `REVOKE ALL ON ${q} FROM PUBLIC, ${N.servingRoles(db)}`);
    for (const p of have.policies) await run(client, `DROP POLICY IF EXISTS ${N.ident(p)} ON ${q}`);
    for (const tg of have.triggers) await run(client, `DROP TRIGGER IF EXISTS ${N.ident(tg)} ON ${q}`);
    // Stripped of its keys, so it blocks no insert or delete anywhere: its
    // own constraints but the primary key and NOT NULL (PostgreSQL 18 lists
    // those as constraints, and the key's cannot go), and every key
    // pointing at it.
    for (const k of have.constraints.values()) {
      if (k.type !== 'p' && k.type !== 'n') await run(client, `ALTER TABLE ${q} DROP CONSTRAINT IF EXISTS ${N.ident(k.name)}`);
    }
    for (const other of cur.tables.values()) {
      for (const k of other.constraints.values()) {
        if (other.name !== table && k.type === 'f' && k.ref === table) {
          await run(client, `ALTER TABLE ${N.table(other.name)} DROP CONSTRAINT IF EXISTS ${N.ident(k.name)}`);
        }
      }
    }
    for (const ix of cur.indexes.values()) {
      if (ix.table === table && !ix.primary) await run(client, `DROP INDEX IF EXISTS public.${N.ident(ix.name)}`);
    }
    await run(client, `ALTER TABLE ${q} RENAME TO ${N.ident(kept)}`);
    for (const ix of cur.indexes.values()) {
      if (ix.table === table && ix.primary) await run(client, `ALTER INDEX public.${N.ident(ix.name)} RENAME TO ${N.ident(`${kept}_pkey`)}`);
    }
    const { rows: [seq] } = await run(client, "SELECT pg_catalog.pg_get_serial_sequence($1, 'id') AS s", [`public.${N.ident(kept)}`]);
    if (seq && seq.s) await run(client, `ALTER SEQUENCE ${seq.s} RENAME TO ${N.ident(`${kept}_id_seq`)}`);
    await run(client, `UPDATE ${N.table(N.SCHEMA)} SET "name" = $1 WHERE "id" = $2`, [kept, id]);
    return kept;
  });
}

/** Kept tables whose 30 days are over, dropped (B8). Answers their names. */
async function removeExpiredKept(client, { db, now = new Date() } = {}) {
  return asOwner(client, db, async () => {
    const { rows } = await run(client, `SELECT s."id"::bigint AS id, s."name" FROM ${N.table(N.SCHEMA)} s
      WHERE s."kind" = 'kept' AND s."name" IS NOT NULL AND (s."detail"->>'until')::timestamptz <= $1
        AND NOT EXISTS (SELECT 1 FROM ${N.table(N.SCHEMA)} x WHERE x."kind" = 'removed' AND x."name" = s."name")`, [now.toISOString()]);
    const removed = [];
    for (const r of rows) {
      if (!new RegExp(`^${N.KEPT_PREFIX}\\d+$`).test(r.name)) continue;
      await inTransaction(client, async () => {
        await run(client, `DROP TABLE IF EXISTS ${N.table(r.name)}`);
        await record(client, { kind: 'removed', name: r.name, detail: { kept: String(r.id) } });
      });
      removed.push(r.name);
    }
    return removed;
  });
}

// ── Reads by visitors ───────────────────────────────────────────────────

/** The tables whose read rule was written before visitors could read them (model.js, MAY_LOOK), as [name, rule]. */
async function closedToVisitors(client) {
  const { rows: [serving] } = await run(client, `SELECT "declarations" FROM ${N.table(N.SCHEMA)} WHERE "kind" = 'switch' ORDER BY "id" DESC LIMIT 1`);
  if (!serving) return [];
  const { rows } = await run(client, `SELECT c.relname AS name FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    WHERE c.relnamespace = 'public'::regnamespace AND p.polname = 'hr_select'
      AND pg_catalog.pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%''visitor''%'`);
  const old = new Set(rows.map((r) => r.name));
  return [...M.build(serving.declarations).tables.values()]
    .map((t) => [t.name, t.policies.find((p) => p.name === 'hr_select')?.using])
    .filter(([name, using]) => old.has(name) && using?.includes("'visitor'"));
}

/**
 * Opens a database of before to visitors, as its next release would: that
 * release may change no table, and then it writes no rule. Answers the names
 * of the tables it opened. The records are locked first, so no release
 * switches between reading its declarations and writing their rule.
 */
async function openToVisitors(client, { db }) {
  if (!(await closedToVisitors(client)).length) return [];
  return asOwner(client, db, () => withLockRetry(() => inTransaction(client, async () => {
    await run(client, `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await run(client, `LOCK TABLE ${N.table(N.SCHEMA)} IN SHARE MODE`);
    const tables = await closedToVisitors(client);
    for (const [name, using] of tables) await run(client, `ALTER POLICY "hr_select" ON ${N.table(name)} USING (${using})`);
    return tables.map(([name]) => name);
  })));
}

// ── The whole apply ─────────────────────────────────────────────────────

/**
 * Applies `declarations` (normalized, declarations.js) to the database
 * `client` is connected to. Steps 1 to 4, then `onSwitched` (the caller
 * moves the release pointer there), then validateAfterSwitch and step 5.
 * `migrations` and `runStatement` as `migrate`. Answers what each step ran;
 * `afterSwitch.notValid` lists the tightened rules left NOT VALID, for the
 * caller to record as an event.
 */
async function apply(client, {
  db, declarations, declHash = null, release = null,
  migrations = [], runStatement = null, onSwitched = null, now = () => new Date(),
} = {}) {
  const report = await prepare(client, { db, declarations, declHash, release, migrations, runStatement });
  await switchTo(client, report.handle);
  if (onSwitched) await onSwitched();
  report.afterSwitch = await validateAfterSwitch(client, report.handle);
  report.contract = await contract(client, report.handle, { now: now() });
  report.switch = report.handle.switchSql;
  return report;
}

/**
 * What <db>_mig needs before the release's data migrations run: what the
 * switch would grant it on the platform tables, and on every declared table
 * the database already has (a table this release adds got its grant in
 * expand). Kept tables are not declared, so they get nothing.
 */
function migrationGrants(db, model, cur) {
  const mig = N.ident(N.roles(db).mig);
  const out = [
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${N.table(N.OPS)} TO ${mig}`,
    `GRANT SELECT ON ${N.table(N.ZONES)} TO ${mig}`,
    `GRANT SELECT, INSERT ON ${N.table(N.SCHEMA)} TO ${mig}`,
  ];
  for (const t of model.tables.values()) {
    const name = t.cur || t.name;
    if (cur.tables.has(name)) out.push(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${N.table(name)} TO ${mig}`);
  }
  return out;
}

/** Steps 1 to 3. Answers a handle for `switchTo` and `contract`. */
async function prepare(client, { db, declarations, declHash = null, release = null, migrations = [], runStatement = null }) {
  N.roles(db);
  const model = M.build(declarations);
  await checkDatabase(client);
  await ensureCallRole(client, db);
  return asOwner(client, db, async () => {
    await bootstrap(client);
    const zones = await fillZones(client);
    let cur = await readCatalog(client);
    const previous = catalog.lastSwitch(cur.records);
    // Stored zone names whose canonical name changed are rewritten.
    if (previous) {
      const prevModel = M.build(previous.declarations);
      for (const t of prevModel.tables.values()) {
        if (!cur.tables.has(t.name)) continue;
        for (const c of t.zoneColumns) {
          if (cur.tables.get(t.name).columns.has(c)) await withLockRetry(() => run(client, P.zoneRewriteStatement(t.name, c)));
        }
      }
    }
    const plan = diff(model, cur);
    if (plan.newTables.length || plan.addColumns.length) {
      await record(client, { kind: 'expand_objects', release, declHash, declarations,
        detail: { tables: plan.newTables.map((t) => t.name), columns: plan.addColumns.map((a) => [a.tableNow, a.column.name, a.column.type]) } });
    }
    const expanded = await expand(client, plan, { db });
    if (expanded.length) await record(client, { kind: 'expand', release, declHash, sql: expanded.join(';\n') });
    // The switch writes every grant again, but data migrations run before
    // it: on a database's first release, a fresh preview copy (restored
    // without privileges) or a table declared before, <db>_mig would have
    // nothing yet. Grants only, never a revoke, so a request served
    // meanwhile keeps what it has.
    if (migrations.length) {
      for (const sql of migrationGrants(db, model, cur)) await withLockRetry(() => run(client, sql));
    }
    const migrated = await migrate(client, { migrations, runStatement, declHash, release });
    const leftover = new Set(previous ? [...M.build(previous.declarations).tables.values()].flatMap((t) => t.checks.map((k) => k.name)) : []);
    const validated = await validate(client, model, { leftover });
    if (validated.length) await record(client, { kind: 'validate', release, declHash, sql: validated.join(';\n') });
    const prechecked = await precheck(client, plan);
    cur = await readCatalog(client);
    return {
      zones, expand: expanded, migrations: migrated.ran, validate: validated, precheck: prechecked,
      handle: { db, model, declarations, declHash, release, previous: previous ? previous.declarations : null, plan },
    };
  });
}

/** Step 4, one transaction (tried again whole when a lock is busy). */
async function switchTo(client, handle) {
  const { db, model, declarations, declHash, release } = handle;
  return asOwner(client, db, async () => {
    await withLockRetry(async () => {
      const cur = await readCatalog(client);
      const plan = diff(model, cur);
      if (plan.newTables.length || plan.addColumns.length || plan.addChecks.length || plan.addKeys.length
        || plan.addIndexes.some((a) => !a.index.unique || a.index.key) || plan.alterTypes.length) {
        throw new SchemaError('not_expanded', 'The switch found the database not expanded for this release');
      }
      const sql = switchStatements(db, model, plan, cur);
      await inTransaction(client, async () => {
        for (const a of plan.addIndexes) {
          if (a.invalid) await run(client, `DROP INDEX IF EXISTS public.${N.ident(a.index.name)}`);
          try { await run(client, indexSql(a.tableNow, a.columnsNow, a.index, false)); }
          catch (err) {
            if (err.code === '23505') throw uniqueFailure(err, { table: a.table.name, name: a.index.name });
            throw err;
          }
        }
        for (const s of sql) await run(client, s);
        await record(client, { kind: 'switch', release, declHash, declarations, sql: sql.join(';\n'),
          detail: { pendingTables: plan.pendingTables, pendingColumns: plan.dropColumns.filter((c) => c.pending) } });
      });
      handle.switchSql = sql;
      handle.droppedTables = plan.dropTables;
      handle.pendingTables = plan.pendingTables;
      handle.droppedColumns = plan.dropColumns;
    });
  });
}

/**
 * After the pointer moved: every rule of this release still NOT VALID (the
 * tightened ones just added, and any an earlier release left) validated.
 * A row that breaks one, or a lock still busy after the retries, leaves it
 * NOT VALID and is answered in `notValid`, never thrown: the release is
 * live, new writes are checked, and the next release tries again.
 * Answers { validated: [names], notValid: [{ table, column, rule, constraint, reason }] }.
 */
async function validateAfterSwitch(client, handle) {
  const { db, model, declHash, release } = handle;
  return asOwner(client, db, async () => {
    const out = { validated: [], notValid: [] };
    const cur = await readCatalog(client);
    for (const t of model.tables.values()) {
      const have = cur.tables.get(t.name);
      if (!have) continue;
      for (const k of t.checks) {
        const got = have.constraints.get(k.name);
        if (!got || got.valid) continue;
        try {
          await withLockRetry(() => run(client, `ALTER TABLE ${N.table(t.name)} VALIDATE CONSTRAINT ${N.ident(k.name)}`));
          out.validated.push(k.name);
        } catch (err) {
          const reason = err && err.code === '23514' ? 'rows' : err && err.code === '55P03' ? 'busy' : null;
          if (!reason) throw err;
          out.notValid.push({ table: t.name, column: k.column, rule: k.rule, constraint: k.name, reason });
        }
      }
    }
    if (out.validated.length || out.notValid.length) {
      await record(client, { kind: 'validate_after', release, declHash, detail: out });
    }
    return out;
  });
}

/** Step 5: after the release pointer moved. */
async function contract(client, handle, { now = new Date() } = {}) {
  const { db, model, declHash, release, previous } = handle;
  return asOwner(client, db, async () => {
    const done = [];
    const cur = await readCatalog(client);
    const wanted = new Set([...model.tables.values()].flatMap((t) => t.indexes.map((ix) => ix.name)));
    for (const ix of cur.indexes.values()) {
      if (isIndexName(ix.name) && !wanted.has(ix.name) && model.tables.has(ix.table)) {
        const sql = `DROP INDEX CONCURRENTLY IF EXISTS public.${N.ident(ix.name)}`;
        await withLockRetry(() => run(client, sql));
        done.push(sql);
      }
    }
    for (const d of handle.droppedColumns || []) {
      if (!cur.tables.get(d.table) || !cur.tables.get(d.table).columns.has(d.column)) continue;
      const kept = await withLockRetry(() => keepColumn(client, { db, table: d.table, column: d.column, model, previous, pendingType: d.pending, release, declHash, now }));
      done.push(`kept ${d.table}.${d.column} as ${kept}`);
    }
    for (const name of handle.droppedTables || []) {
      const kept = await withLockRetry(() => keepTable(client, { db, table: name, previous: handle.pendingTables?.[name] ? { tables: handle.pendingTables } : previous, release, declHash, now }));
      if (kept) done.push(`kept ${name} as ${kept}`);
    }
    // No policy asks these any more: the tables that did are gone or switched.
    const asked = new Set(model.functions.map((fn) => fn.name));
    for (const name of cur.functions) {
      if (asked.has(name)) continue;
      const sql = `DROP FUNCTION IF EXISTS public.${N.ident(name)}()`;
      await withLockRetry(() => run(client, sql));
      done.push(sql);
    }
    // A room this release no longer has: what it saved, and who its players were.
    const goneRooms = Object.keys(previous?.rooms || {}).filter((name) => !handle.declarations.rooms?.[name]);
    if (goneRooms.length) {
      for (const table of [N.ROOMS, N.ROOM_PEOPLE]) {
        const sql = `DELETE FROM ${N.table(table)} WHERE "room" IN (${goneRooms.map(N.text).join(', ')})`;
        await run(client, sql);
        done.push(sql);
      }
    }
    if (done.length) await record(client, { kind: 'contract', release, declHash, sql: done.join(';\n') });
    return done;
  });
}

module.exports = {
  LOCK_TIMEOUT, KEEP_DAYS,
  apply, prepare, switchTo, validateAfterSwitch, contract, removeExpiredKept, openToVisitors,
  createTableSql, diff, expand, migrate, validate, precheck, switchStatements, checkDatabase, bootstrap, fillZones, asOwner, record,
};
