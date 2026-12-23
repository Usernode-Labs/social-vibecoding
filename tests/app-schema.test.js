'use strict';

// framework2/schema without a server: the statements it writes, the
// declarations it refuses, the zone table's rows, the migration splitter,
// a person's export and erasure statements, and db-manager's drop of a
// new-framework database (an old one's drop is unchanged). The same module
// on a real server: app-schema-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL ||= 'postgres://usernode:test@db.example.test:5432/usernode';

const S = require('../src/framework2/schema');
const { normalizeDeclarations } = require('../src/framework2/declarations');
const GROCERY = require('./fixtures/declarations/normalized-grocery.json');

const decl = (manifest) => normalizeDeclarations(manifest);
const codeOf = (fn) => { try { fn(); return 'ok'; } catch (err) { return err.code || err.message; } };

test('names: the six roles, quoting and the database name rule', () => {
  assert.deepEqual(S.roles('app_grocery'), { owner: 'app_grocery_owner', fn: 'app_grocery_fn', tbl: 'app_grocery_tbl', call: 'app_grocery_call', mig: 'app_grocery_mig', wasm: 'app_grocery_wasm' });
  assert.throws(() => S.roles('App'), /unusable database name/);
  assert.throws(() => S.roles(`a${'b'.repeat(57)}`), /unusable database name/, 'the owner role must fit 63 bytes');
  assert.equal(S.names.ident('lists'), '"lists"');
  assert.throws(() => S.names.ident('a"b'));
  assert.equal(S.names.text("it's"), "'it''s'");
  assert.throws(() => S.names.text('a\u0000b'));
});

test('wall: roles, database and revokes are written as the design says', () => {
  const password = 'a'.repeat(64);
  const sql = S.wall.roleStatements('app_grocery', password).join('\n');
  assert.match(sql, /CREATE ROLE "app_grocery_owner" NOLOGIN NOBYPASSRLS/);
  assert.match(sql, /CREATE ROLE "app_grocery_fn" NOLOGIN BYPASSRLS/);
  assert.match(sql, /CREATE ROLE "app_grocery_tbl" NOLOGIN NOBYPASSRLS/);
  assert.match(sql, /CREATE ROLE "app_grocery_wasm" LOGIN NOINHERIT NOBYPASSRLS PASSWORD/);
  assert.match(sql, /GRANT "app_grocery_fn" TO "app_grocery_wasm" WITH INHERIT FALSE, SET TRUE/);
  assert.match(sql, /GRANT "app_grocery_tbl" TO "app_grocery_wasm" WITH INHERIT FALSE, SET TRUE/);
  assert.match(sql, /CREATE ROLE "app_grocery_mig" NOLOGIN BYPASSRLS/);
  assert.match(sql, /GRANT "app_grocery_mig" TO "app_grocery_wasm" WITH INHERIT FALSE, SET TRUE/);
  assert.doesNotMatch(sql, /GRANT "app_grocery_owner"/, 'nobody is ever a member of the owner');
  assert.throws(() => S.wall.roleStatements('app_grocery', 'short'), /64-character hex/);
  assert.equal(S.wall.createDatabaseStatement('app_grocery'), 'CREATE DATABASE "app_grocery" OWNER "app_grocery_owner" TEMPLATE template0 ENCODING \'UTF8\'');
  assert.deepEqual(S.wall.databaseGrantStatements('app_grocery', { connectionLimit: 20 }), [
    'REVOKE ALL ON DATABASE "app_grocery" FROM PUBLIC',
    'GRANT CONNECT ON DATABASE "app_grocery" TO "app_grocery_wasm"',
    'ALTER DATABASE "app_grocery" CONNECTION LIMIT 20',
  ]);
  const revokes = S.wall.revokeStatements().join('\n');
  for (const what of ['set_config', 'setseed', 'pg_advisory_lock', 'pg_try_advisory_lock_shared', 'lo\\_%', 'loread', 'lowrite', 'pg_settings', 'SCHEMA public']) {
    assert.ok(revokes.includes(what), `the revokes cover ${what}`);
  }
  assert.ok(!S.wall.REVOKED_FUNCTIONS.includes('pg_advisory_xact_lock'), 'a transaction\'s own locks stay');
  // Exactly the data service's list (runtime/wasm/dsvc/src/pool.rs REVOKE_CHECK), which refuses a database otherwise.
  const pool = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'runtime', 'wasm', 'dsvc', 'src', 'pool.rs'), 'utf8');
  const listed = pool.match(/p\.proname IN \(([^)]*)\)/)[1].match(/'([a-z_]+)'/g).map((x) => x.slice(1, -1));
  assert.deepEqual([...listed].sort(), [...S.wall.REVOKED_FUNCTIONS].sort());
  assert.ok(pool.includes("p.proname LIKE 'lo\\\\_%'") && S.wall.REVOKED_PREFIX === 'lo\\_%');
});

test('model: the grocery fixture\'s columns, rules, keys, indexes, grants and policies', () => {
  const m = S.model.build(GROCERY);
  assert.deepEqual([...m.tables.keys()], ['items', 'lists']);
  const items = m.tables.get('items');
  assert.deepEqual(items.columns.map((c) => [c.name, c.sql, c.default]), [
    ['done', 'boolean', 'false'],
    ['list', 'bigint', null],
    ['title', 'text COLLATE pg_catalog."und-x-icu"', null],
  ]);
  assert.equal(m.tables.get('lists').columns[0].sql, 'text COLLATE public."homeroom_natural"');
  assert.deepEqual(items.fks.map((k) => [k.column, k.to, k.onDelete]), [['list', 'lists', 'cascade']]);
  assert.deepEqual(items.indexes.map((ix) => ix.columns), [['list', 'created_at', 'id']], 'the declared index starts with the reference, so it serves it');
  assert.ok(items.checks.every((k) => /^hr_ck_[0-9a-f]{20}$/.test(k.name)));
  const grants = S.model.grantStatements('app_grocery', items).join('\n');
  assert.match(grants, /GRANT SELECT \("id", "owner_id", "created_at", "updated_at", "done", "list", "title"\) ON public\."items" TO "app_grocery_tbl"/);
  assert.match(grants, /GRANT INSERT \("done", "list", "title"\)/);
  assert.doesNotMatch(grants.split('\n').filter((l) => /INSERT|UPDATE/.test(l) && /_tbl/.test(l)).join('\n'), /owner_id/);
  const policies = S.model.policyStatements('app_grocery', items).join('\n');
  assert.match(policies, /CREATE POLICY "hr_insert" ON public\."items" AS PERMISSIVE FOR INSERT TO PUBLIC WITH CHECK/);
  assert.match(policies, /EXISTS \(SELECT 1 FROM public\."lists" hr_ref WHERE hr_ref\."id" = "items"\."list"\)/);
  // Every name is a function of what it holds: the same declarations, the same names.
  assert.deepEqual(S.model.build(GROCERY).tables.get('items').checks.map((k) => k.name), items.checks.map((k) => k.name));
});

test('model: refuses what the generator cannot hold safely', () => {
  const base = () => JSON.parse(JSON.stringify(GROCERY));
  const setNullRequired = base();
  setNullRequired.tables.items.columns.list.onDelete = 'setNull';
  assert.equal(codeOf(() => S.model.build(setNullRequired)), 'bad_declarations');
  const leak = decl({ tables: { diary: { read: 'owner', write: 'owner', columns: { body: { type: 'text' } } } } });
  leak.tables.pages = { read: 'members', write: 'members', private: false, onOwnerDeleted: 'delete', unique: [], index: [], columns: { diary: { type: 'ref', to: 'diary', onDelete: 'cascade', required: false } } };
  assert.equal(codeOf(() => S.model.build(leak)), 'bad_declarations', 'a public table referring to a private one');
  const ownerUnique = decl({ tables: { diary: { read: 'owner', write: 'owner', columns: { day: { type: 'date' } } } } });
  ownerUnique.tables.diary.unique = [['day']];
  assert.equal(codeOf(() => S.model.build(ownerUnique)), 'bad_declarations', 'a unique key on owner rows without owner_id');
  const unknown = base();
  unknown.tables.items.index = [['nope']];
  assert.equal(codeOf(() => S.model.build(unknown)), 'bad_declarations');
  assert.equal(codeOf(() => S.model.build({ v: 2, tables: {} })), 'bad_declarations');
});

test('apply.diff: renames by was, removals only when declared, widening only', () => {
  const v1 = decl({ tables: { lists: { read: 'members', write: 'members', columns: { name: { type: 'text' }, n: { type: 'int' } } } } });
  const holds = (d) => {
    const m = S.model.build(d);
    const tables = new Map();
    for (const t of m.tables.values()) {
      const columns = new Map([['id', {}], ['owner_id', {}], ['created_at', {}], ['updated_at', {}]]);
      for (const c of t.columns) columns.set(c.name, { type: c.catalog.type, collation: c.catalog.collation });
      const constraints = new Map([...t.checks, ...t.fks].map((k) => [k.name, { name: k.name, valid: true }]));
      tables.set(t.name, { name: t.name, columns, constraints, policies: [], triggers: [] });
    }
    const indexes = new Map([...m.tables.values()].flatMap((t) => t.indexes.map((ix) => [ix.name, { valid: true, unique: ix.unique, table: t.name }])));
    return { tables, indexes, kept: new Map(), platform: new Map(), records: [] };
  };
  const cur = holds(v1);
  const renamed = decl({ tables: { groups: { was: 'lists', read: 'members', write: 'members', columns: { label: { type: 'text', was: 'name' }, n: { type: 'number' } } } } });
  const plan = S.apply.diff(S.model.build(renamed), cur);
  assert.deepEqual(plan.renameTables, [['lists', 'groups']]);
  assert.deepEqual(plan.renameColumns, [{ table: 'groups', from: 'name', to: 'label' }]);
  assert.equal(plan.alterTypes.length, 1, 'int to number is a widening');
  assert.ok(plan.renameObjects.every((r) => r.kind === 'constraint' || r.kind === 'index'));
  const gone = decl({ tables: { lists: { read: 'members', write: 'members', columns: { name: { type: 'text' } } } } });
  assert.equal(codeOf(() => S.apply.diff(S.model.build(gone), cur)), 'undeclared_removal');
  const narrowed = decl({ tables: { lists: { read: 'members', write: 'members', columns: { name: { type: 'text' }, n: { type: 'bool' } } } } });
  assert.equal(codeOf(() => S.apply.diff(S.model.build(narrowed), cur)), 'type_change');
  // Contract section 9: only a new column with a default takes its rules in
  // expand; a rule on an existing column, or on a new one with no default,
  // waits for the switch.
  const tightened = decl({ tables: { lists: { read: 'members', write: 'members', columns: {
    name: { type: 'text', maxLength: 10 }, n: { type: 'int', required: true },
    color: { type: 'text', required: true, default: 'blue' }, rank: { type: 'int', required: true },
  } } } });
  const t2 = S.apply.diff(S.model.build(tightened), cur);
  const rules = (list) => list.map((a) => `${a.check.column}:${a.check.rule}`).sort();
  assert.deepEqual(rules(t2.addChecks), ['color:maxLength', 'color:required']);
  assert.deepEqual(rules(t2.tightenChecks), ['n:required', 'name:maxLength', 'rank:int53', 'rank:required']);
  assert.ok(S.apply.switchStatements('app_x', S.model.build(tightened), t2, cur).some((sql) => /ADD CONSTRAINT "hr_ck_[0-9a-f]+" CHECK \("rank" IS NOT NULL\) NOT VALID/.test(sql)));
  const same = S.apply.diff(S.model.build(v1), cur);
  assert.deepEqual([same.newTables, same.addColumns, same.addChecks, same.addKeys, same.addIndexes, same.renameObjects].map((a) => a.length), [0, 0, 0, 0, 0, 0]);
});

test('zones: names the server knows, old link names mapped onto them, Etc kept', () => {
  const links = { 'Asia/Calcutta': 'Asia/Kolkata', 'US/Eastern': 'America/New_York', UTC: 'Etc/UTC', 'Old/Chain': 'Asia/Calcutta', 'Nowhere/Left': 'Gone/Zone' };
  const rows = new Map(S.zones.zoneRows(['Asia/Kolkata', 'America/New_York', 'UTC', 'Etc/UTC', 'US/Eastern'], links));
  assert.equal(rows.get('Asia/Calcutta'), 'Asia/Kolkata', 'a name the server lacks is added, as its zone');
  assert.equal(rows.get('US/Eastern'), 'America/New_York', 'a link the server knows is stored as its zone');
  assert.equal(rows.get('Old/Chain'), 'Asia/Kolkata', 'chains are followed');
  assert.equal(rows.get('UTC'), 'UTC', 'UTC stays UTC');
  assert.equal(rows.has('Nowhere/Left'), false, 'a link to a zone the server lacks is not accepted');
  assert.ok(S.zones.LINKS.links['Europe/Kiev'] === 'Europe/Kyiv' && Object.keys(S.zones.LINKS.links).length > 100);
});

test('split: a migration file into statements, as Postgres reads it', () => {
  const file = `-- a comment; with a semicolon
UPDATE t SET a = 'x;y';
/* block; /* nested; */ still */ INSERT INTO t VALUES (E'it\\'s;', "we;ird");
DO $body$ BEGIN PERFORM 1; END $body$;
SELECT $$;$$, $tag$ $$ ; $tag$
;;`;
  assert.deepEqual(S.splitStatements(file).map((s) => s.replace(/\s+/g, ' ').trim()), [
    "-- a comment; with a semicolon UPDATE t SET a = 'x;y'",
    `/* block; /* nested; */ still */ INSERT INTO t VALUES (E'it\\'s;', "we;ird")`,
    'DO $body$ BEGIN PERFORM 1; END $body$',
    'SELECT $$;$$, $tag$ $$ ; $tag$',
  ].map((s) => s.replace(/\s+/g, ' ').trim()));
  assert.deepEqual(S.splitStatements('-- only a comment\n'), []);
});

test('person data: erasure statements go children first and keep what others refer to', () => {
  const d = decl({
    tables: {
      lists: { read: 'members', write: 'members', onOwnerDeleted: 'keep', columns: { name: { type: 'text' } } },
      items: { read: 'members', write: 'members', columns: { list: { type: 'ref', to: 'lists', onDelete: 'cascade' }, who: { type: 'user', required: true }, helper: { type: 'user' } } },
      photos: { read: 'members', write: 'members', columns: { t: { type: 'text' } } },
      captions: { read: 'members', write: 'members', columns: { photo: { type: 'ref', to: 'photos', onDelete: 'restrict' } } },
    },
  });
  const { kept, live } = S.personData.eraseStatements(d, [{ name: '_dropped_4', userColumns: ['helper'] }]);
  assert.deepEqual(kept, [{ table: '_dropped_4', sql: 'DELETE FROM public."_dropped_4" WHERE "owner_id" = $1 OR "helper" = $1' }]);
  assert.equal(live[0].sql, 'DELETE FROM public."_ops" WHERE "user_id" = $1');
  const order = live.map((s) => s.table);
  assert.ok(order.indexOf('items') < order.indexOf('lists') && order.indexOf('captions') < order.indexOf('photos'), order.join(','));
  const sqls = live.map((s) => s.sql);
  assert.ok(sqls.includes('DELETE FROM public."items" WHERE "who" = $1'));
  assert.ok(sqls.includes('UPDATE public."items" SET "helper" = NULL WHERE "helper" = $1'));
  assert.ok(sqls.includes('UPDATE public."lists" SET "owner_id" = NULL WHERE "owner_id" = $1'));
  assert.ok(sqls.some((s) => /^DELETE FROM public\."photos" hr_t WHERE hr_t\."owner_id" = \$1 AND NOT EXISTS/.test(s)));
  assert.ok(sqls.every((s) => !/\$2/.test(s)), 'one parameter: the person');
  const exp = S.personData.exportStatements(d);
  assert.deepEqual(exp.live.find((s) => s.table === 'items').sql, 'SELECT * FROM public."items" WHERE "owner_id" = $1 OR "helper" = $1 OR "who" = $1 ORDER BY "id"');
});

test('db-manager: a new-framework drop takes its five extra roles, an old drop is unchanged', async () => {
  const dbManager = require('../src/services/db-manager');
  const run = async (options) => {
    const sqls = [];
    await dbManager.dropDatabase('app_demo', { ...options, execute: async (sql) => { sqls.push(sql); return ''; } });
    return sqls;
  };
  const old = await run({});
  assert.deepEqual(old.slice(1), [
    'DROP DATABASE IF EXISTS app_demo',
    'DROP ROLE IF EXISTS app_demo_wasm',
    'DROP OWNED BY app_demo_owner CASCADE',
    'DROP ROLE IF EXISTS app_demo_owner',
  ]);
  const v2 = await run({ framework: 2 });
  assert.deepEqual(v2.slice(1), [
    'DROP DATABASE IF EXISTS app_demo',
    'DROP ROLE IF EXISTS "app_demo_wasm"',
    'DROP ROLE IF EXISTS "app_demo_fn"',
    'DROP ROLE IF EXISTS "app_demo_tbl"',
    'DROP ROLE IF EXISTS "app_demo_call"',
    'DROP ROLE IF EXISTS "app_demo_mig"',
    'DROP OWNED BY app_demo_owner CASCADE',
    'DROP ROLE IF EXISTS app_demo_owner',
  ]);
  assert.equal(old[0], v2[0], 'sessions are ended the same way');
});
