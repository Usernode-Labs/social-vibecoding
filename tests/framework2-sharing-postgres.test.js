'use strict';

// Rows shared with chosen people, in a real database: five differently
// shaped apps go through the schema step, then every kind of person tries
// every action as the table service would run it (always reading the row
// back), and the answer is compared with the declaration as its author
// reads it (tests/lib/shared-shapes.js, which knows no SQL).
// Runs against TEST_DATABASE_URL, or a PostgreSQL on 127.0.0.1:5432.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');

process.env.DATABASE_URL ||= 'postgres://usernode:test@db.example.test:5432/usernode';

const S = require('../src/framework2/schema');
const D = require('../src/framework2/declarations');
const { changeProblems } = require('../src/framework2/tables-only');
const { SHAPES, rootOf, followersOf, allowed, mayGive, movable } = require('./lib/shared-shapes');

const BASE = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const MAINTENANCE = new URL(BASE).pathname.replace(/^\//, '') || 'postgres';
const declare = (tables) => D.normalizeDeclarations({ tables });

async function open(db) {
  const u = new URL(BASE);
  u.pathname = `/${db}`;
  const c = new Client({ connectionString: String(u), connectionTimeoutMillis: 3000 });
  c.on('error', () => {});
  await c.connect();
  return c;
}

/** A walled database holding `tables`, dropped when the test ends. */
async function database(t, tables) {
  let admin;
  try { admin = await open(MAINTENANCE); } catch (err) {
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return null;
  }
  const db = `app_hrsh_${crypto.randomBytes(5).toString('hex')}`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => {});
    for (const role of [...S.extraRoles(db), S.roles(db).owner]) await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await admin.end().catch(() => {});
  });
  const connect = async (name) => { const c = await open(name); clients.push(c); return c; };
  await S.createDatabase({ admin, connect, db, password: crypto.randomBytes(32).toString('hex') });
  const client = await connect(db);
  let release = 0;
  const apply = async (next) => {
    const declarations = declare(next);
    release += 1;
    return S.applySchema(client, { db, declarations, declHash: D.declarationsHash(declarations), release });
  };
  await apply(tables);
  const q = async (sql, params) => (await client.query(sql, params)).rows;
  const attempt = async (who, sql, { keep, role }) => {
    await client.query('BEGIN');
    try {
      await client.query(`SELECT pg_catalog.set_config('homeroom.user', $1, true), pg_catalog.set_config('homeroom.role', $2, true)`, [String(who.id ?? ''), who.platform]);
      await client.query(`SET LOCAL ROLE "${role}"`);
      const { rowCount } = await client.query(sql);
      await client.query(keep ? 'COMMIT' : 'ROLLBACK');
      return rowCount > 0;
    } catch (err) {
      await client.query('ROLLBACK');
      // A policy, a column nobody may write, or a reference that is not there.
      if (['42501', '23503'].includes(err.code)) return false;
      throw err;
    }
  };
  /** One statement as a person through the table role, undone unless `keep`:
   *  a server function's statement, run as its caller, comes to the same. */
  const as = async (who, sql, { keep = false } = {}) => {
    const { tbl, call } = S.roles(db);
    if (!keep) {
      const [direct, called] = [await attempt(who, sql, { role: tbl }), await attempt(who, sql, { role: call })];
      assert.equal(called, direct, `a function does what its caller may: ${sql}`);
      return direct;
    }
    return attempt(who, sql, { keep, role: tbl });
  };
  return { db, client, admin, connect, apply, q, as };
}

const member = (p) => ({ platform: 'member', inProject: true, role: null, ...p });
const outside = (p) => ({ platform: 'signed_in', inProject: false, role: null, ...p });

function everyone({ roles }) {
  return [
    member({ who: 'the owner', id: 1, role: 'owner' }),
    ...roles.map((role, i) => member({ who: `a ${role}`, id: 10 + i, role })),
    member({ who: 'a member on nothing', id: 50 }),
    member({ who: 'a project admin on nothing', id: 51, platform: 'admin' }),
    outside({ who: 'the owner, who left the project', id: 1, role: 'owner' }),
    ...roles.map((role, i) => outside({ who: `a ${role} who left the project`, id: 10 + i, role })),
    outside({ who: 'a guest', id: null, platform: 'guest' }),
    outside({ who: 'a visitor', id: null, platform: 'visitor', visitor: true }),
    outside({ who: 'the owner, who left and visits', id: 1, role: 'owner', platform: 'visitor', visitor: true }),
  ];
}

for (const [app, tables] of Object.entries(SHAPES)) {
  test(`${app}: every person and action, as its declaration reads`, { timeout: 120000 }, async (t) => {
    const f = await database(t, tables);
    if (!f) return;
    const { q, as } = f;
    const root = rootOf(tables);
    const R = `public."${root.name}"`;
    const P = `public."${root.name}_people"`;
    const wrong = [];
    let checks = 0;
    const expect = (got, want, what) => { checks += 1; if (got !== want) wrong.push(`${what}: ${got ? 'allowed' : 'refused'}`); };

    // Row 1 has a person in every role; 2 and 3 are somebody else's.
    await q(`INSERT INTO ${R} ("owner_id", "note") VALUES (1, 'one'), (99, 'two'), (99, 'three')`);
    for (const [i, role] of root.roles.entries()) await q(`INSERT INTO ${P} ("owner_id", "row", "person", "role") VALUES (1, 1, $1, $2)`, [10 + i, role]);
    const people = everyone(root);
    const put = async (name, owner, shared) => {
      const { through } = tables[name];
      const cols = { owner_id: owner, [through]: shared };
      for (const [c, d] of Object.entries(tables[name].columns)) if (d.type === 'ref' && c !== through) cols[c] = await put(d.to, 1, shared);
      return (await q(`INSERT INTO public."${name}" (${Object.keys(cols).map((c) => `"${c}"`)}) VALUES (${Object.values(cols)}) RETURNING "id"`))[0].id;
    };

    for (const p of people) {
      const at = (x) => `${p.who} ${x}`;
      const stranger = { ...p, role: null };
      for (const [id, who] of [[1, p], [2, stranger]]) {
        const which = id === 1 ? 'the shared row' : 'a shared row they are not on';
        const mine = id === 1 && p.id === 1;
        expect(await as(p, `SELECT "id" FROM ${R} WHERE "id" = ${id}`), allowed(tables, root.name, 'read', who, mine), at(`sees ${which}`));
        expect(await as(p, `UPDATE ${R} SET "note" = 'x' WHERE "id" = ${id} RETURNING "id"`), allowed(tables, root.name, 'edit', who, mine), at(`edits ${which}`));
        expect(await as(p, `DELETE FROM ${R} WHERE "id" = ${id} RETURNING "id"`), allowed(tables, root.name, 'remove', who, mine), at(`removes ${which}`));
      }
      expect(await as(p, `INSERT INTO ${R} ("note") VALUES ('n') RETURNING "id"`), p.inProject, at('adds a shared row'));
      if (!root.roles.length) continue;
      expect(await as(p, `SELECT "id" FROM ${P} WHERE "row" = 1`), p.inProject && p.role !== null, at('sees who is on the row'));
      for (const [i, role] of root.roles.entries()) {
        const seat = 10 + i;
        const self = p.inProject && p.id === seat;
        expect(await as(p, `INSERT INTO ${P} ("row", "person", "role") VALUES (1, 77, '${role}') RETURNING "id"`), mayGive(tables, p, role), at(`puts on a ${role}`));
        expect(await as(p, `DELETE FROM ${P} WHERE "row" = 1 AND "person" = ${seat} RETURNING "id"`), self || mayGive(tables, p, role), at(`takes off the ${role}`));
        for (const next of root.roles) {
          if (next !== role) expect(await as(p, `UPDATE ${P} SET "role" = '${next}' WHERE "row" = 1 AND "person" = ${seat} RETURNING "id"`), mayGive(tables, p, role) && mayGive(tables, p, next), at(`turns the ${role} into a ${next}`));
        }
        expect(await as(p, `UPDATE ${P} SET "person" = 77 WHERE "row" = 1 AND "person" = ${seat}`), false, at(`gives the ${role}'s place to another`));
        if (p.id === null) continue;
        expect(await as(p, `INSERT INTO ${P} ("row", "person", "role") VALUES (2, ${p.id}, '${role}') RETURNING "id"`), p.inProject && root.join === role, at(`puts themselves on another row as ${role}`));
      }
    }

    for (const { name, through } of followersOf(tables)) {
      const T = `public."${name}"`;
      for (const p of people) {
        const stranger = { ...p, role: null };
        const at = (x) => `${p.who} ${x} in ${name}`;
        for (const mine of [true, false]) {
          if (mine && p.id === null) continue;
          const owner = mine ? p.id : 98;
          const whose = mine ? 'their own row' : "another's row";
          for (const [shared, who] of [[1, p], [2, stranger]]) {
            const id = await put(name, owner, shared);
            const where = shared === 1 ? '' : ' under a shared row they are not on';
            expect(await as(p, `SELECT "id" FROM ${T} WHERE "id" = ${id}`), allowed(tables, name, 'read', who, mine), at(`sees ${whose}${where}`));
            expect(await as(p, `UPDATE ${T} SET "note" = 'e' WHERE "id" = ${id} RETURNING "id"`), allowed(tables, name, 'edit', who, mine), at(`edits ${whose}${where}`));
            expect(await as(p, `DELETE FROM ${T} WHERE "id" = ${id} RETURNING "id"`), allowed(tables, name, 'remove', who, mine), at(`removes ${whose}${where}`));
          }
        }
        for (const [shared, who] of [[1, p], [2, stranger]]) {
          const others = Object.entries(tables[name].columns).filter(([c, d]) => d.type === 'ref' && c !== through);
          const cols = { [through]: shared };
          for (const [c, d] of others) cols[c] = await put(d.to, 1, shared);
          expect(await as(p, `INSERT INTO ${T} (${Object.keys(cols).map((c) => `"${c}"`)}) VALUES (${Object.values(cols)}) RETURNING "id"`), allowed(tables, name, 'add', who, true), at(`adds a row${shared === 1 ? '' : ' under a shared row they are not on'}`));
        }
      }
      // To a third shared row, where the same person sits in each role in
      // turn: both ends must allow it, and adding there too. A row that is
      // on another row of the shared one moves only with that.
      const tied = Object.entries(tables[name].columns).some(([c, d]) => d.type === 'ref' && c !== through);
      for (const p of people.filter((x) => x.inProject && x.role)) {
        for (const role of [...root.roles, null]) {
          if (root.roles.length) await q(`DELETE FROM ${P} WHERE "row" = 3`);
          if (role) await q(`INSERT INTO ${P} ("owner_id", "row", "person", "role") VALUES (99, 3, $1, $2)`, [p.id, role]);
          for (const mine of [true, false]) {
            const id = await put(name, mine ? p.id : 98, 1);
            const want = !tied && movable(tables, name) && allowed(tables, name, 'edit', p, mine) && allowed(tables, name, 'edit', { ...p, role }, mine);
            expect(await as(p, `UPDATE ${T} SET "${through}" = 3 WHERE "id" = ${id} RETURNING "id"`), want, `${p.who} here and ${role ?? 'nothing'} there moves ${mine ? 'their own' : "another's"} row of ${name}`);
          }
        }
      }
    }

    // Taken off, a person's access ends with the next statement, their own rows included.
    if (root.roles.length) {
      const gone = member({ id: 10 });
      const old = [];
      for (const { name } of followersOf(tables)) old.push([name, await put(name, 10, 1)]);
      await q(`DELETE FROM ${P} WHERE "person" = 10`);
      for (const [name, id] of old) {
        expect(await as(gone, `SELECT "id" FROM public."${name}" WHERE "id" = ${id}`), allowed(tables, name, 'read', gone, true), `somebody taken off sees their old row of ${name}`);
        expect(await as(gone, `UPDATE public."${name}" SET "note" = 'late' WHERE "id" = ${id}`), allowed(tables, name, 'edit', gone, true), `somebody taken off edits their old row of ${name}`);
      }
    }
    assert.deepEqual(wrong, []);
    assert.ok(checks > 80, `${checks} checks`);
    t.diagnostic(`${checks} checks`);
  });
}

test('rows of one shared row stay together: a comment is on a card of its own board, and moves with it', { timeout: 60000 }, async (t) => {
  const f = await database(t, SHAPES['project board with comments']);
  if (!f) return;
  const { q, as } = f;
  const owner = member({ id: 1 });
  await q('INSERT INTO boards (owner_id) VALUES (1), (1)');
  const [{ id: here }, { id: there }] = await q('INSERT INTO cards (owner_id, board) VALUES (1, 1), (1, 2) RETURNING id');
  assert.equal(await as(owner, `INSERT INTO comments (board, card) VALUES (1, ${here}) RETURNING id`, { keep: true }), true);
  assert.equal(await as(owner, `INSERT INTO comments (board, card) VALUES (1, ${there}) RETURNING id`), false, 'both are theirs, and still not on one board');
  assert.equal(await as(owner, `UPDATE cards SET board = 2 WHERE id = ${here} RETURNING id`, { keep: true }), true);
  assert.deepEqual(await q('SELECT board::int FROM comments'), [{ board: 2 }]);
  await q('DELETE FROM cards');
  assert.deepEqual(await q('SELECT id FROM comments'), []);
});

test('person data: an account that goes takes its shared rows, and leaves the others its places', { timeout: 60000 }, async (t) => {
  const tables = SHAPES['club chat'];
  const f = await database(t, tables);
  if (!f) return;
  const { q } = f;
  await q("INSERT INTO clubs (owner_id, note) VALUES (1, 'theirs'), (2, 'other')");
  // 1 put 3 on club 2 as well, and is a member there.
  await q(`INSERT INTO clubs_people (owner_id, "row", person, role) VALUES (1, 1, 3, 'member'), (1, 2, 3, 'member'), (2, 2, 1, 'leader')`);
  await q("INSERT INTO messages (owner_id, club, note) VALUES (3, 1, 'a'), (3, 2, 'b'), (1, 2, 'c')");
  const { live } = S.personData.eraseStatements(declare(tables));
  for (const s of live) await q(s.sql, [1]);
  assert.deepEqual(await q('SELECT note FROM clubs'), [{ note: 'other' }]);
  assert.deepEqual(await q('SELECT owner_id, person::int, role FROM clubs_people ORDER BY person'), [
    { owner_id: '2', person: 2, role: 'owner' },
    { owner_id: null, person: 3, role: 'member' },
  ], 'who added a person may go; the person stays; the owner of the club that went goes with it');
  assert.deepEqual(await q('SELECT note FROM messages'), [{ note: 'b' }]);
});

test('the functions behind the rules: only the roles of requests and calls ask them, a copy keeps that, and unused ones go', { timeout: 60000 }, async (t) => {
  const tables = SHAPES['club chat'];
  const f = await database(t, tables);
  if (!f) return;
  const { q, db } = f;
  const r = S.roles(db);
  const functions = `SELECT p.proname::text AS name, p.prosecdef AS definer, pg_catalog.pg_get_userbyid(p.proowner)::text AS owner, p.proconfig::text AS config,
      pg_catalog.has_function_privilege('${r.tbl}', p.oid, 'EXECUTE') AS tbl, pg_catalog.has_function_privilege('${r.call}', p.oid, 'EXECUTE') AS call, pg_catalog.has_function_privilege('${r.fn}', p.oid, 'EXECUTE') AS fn,
      EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS everyone
    FROM pg_catalog.pg_proc p WHERE p.proname LIKE '\\_homeroom\\_rows\\_%' ORDER BY 1`;
  const made = await q(functions);
  assert.ok(made.length >= 3 && made.length <= 6, `${made.length} functions`);
  for (const fn of made) assert.deepEqual({ ...fn, name: 0 }, { name: 0, definer: true, owner: r.owner, config: '{"search_path=pg_catalog, pg_temp"}', tbl: true, call: true, fn: false, everyone: false });
  // A preview's copy is restored without privileges, which leaves a function open to everyone.
  for (const fn of made) await q(`GRANT EXECUTE ON FUNCTION public."${fn.name}"() TO PUBLIC`);
  await S.prepareCopy({ admin: f.admin, connect: f.connect, db, password: crypto.randomBytes(32).toString('hex') });
  assert.deepEqual((await q(functions)).map((fn) => [fn.tbl, fn.everyone]), made.map(() => [true, false]));
  // The next release adds a table that follows, and nothing is made again.
  const more = { ...tables, events: { preset: 'shared', through: 'club', access: { read: ['people'], add: ['owner', 'member'], edit: ['leader'], remove: ['leader'] }, columns: { club: { type: 'ref', to: 'clubs' } } } };
  const report = await f.apply(more);
  assert.ok(!report.expand.some((sql) => /messages|clubs"/.test(sql) && /CREATE TABLE/.test(sql)));
  const after = (await q(functions)).map((fn) => fn.name);
  assert.ok(made.every((fn) => after.includes(fn.name)) && after.length === made.length + 1);
  await f.apply(tables).then(() => assert.fail('a removal must be declared'), (err) => assert.equal(err.code, 'undeclared_removal'));
  const declarations = D.normalizeDeclarations({ tables, drop: { tables: ['events'] } });
  await S.applySchema(f.client, { db, declarations, release: 9 });
  assert.deepEqual((await q(functions)).map((fn) => fn.name), made.map((fn) => fn.name));
});

test('a duplicate is refused without telling of a row the person cannot see', { timeout: 60000 }, async (t) => {
  const f = await database(t, {
    clubs: { preset: 'shared', columns: { name: { type: 'text' } }, unique: [['owner_id', 'name']] },
    picks: { preset: 'shared', through: 'club', columns: { club: { type: 'ref', to: 'clubs' }, name: { type: 'text' } }, unique: [['club', 'name']] },
  });
  if (!f) return;
  const { q, as } = f;
  await q("INSERT INTO clubs (owner_id, name) VALUES (1, 'a'), (2, 'a')");
  await q("INSERT INTO picks (owner_id, club, name) VALUES (2, 2, 'x')");
  const one = member({ id: 1 });
  assert.equal(await as(one, "INSERT INTO picks (club, name) VALUES (2, 'x') RETURNING id"), false, 'refused by the rules, as any row there would be');
  assert.equal(await as(one, "INSERT INTO picks (club, name) VALUES (1, 'x') RETURNING id", { keep: true }), true);
  await assert.rejects(as(one, "INSERT INTO picks (club, name) VALUES (1, 'x') RETURNING id"), { code: '23505' });
});

test('the owner is on their row\'s people: listed as it is added, never taken off, and nobody else is the owner', { timeout: 60000 }, async (t) => {
  const groups = { preset: 'shared', roles: ['member', 'tutor'], join: 'member', grants: { tutor: ['member'] }, access: { read: ['members'] }, columns: { name: { type: 'text' } } };
  const f = await database(t, { groups });
  if (!f) return;
  const { q, as } = f;
  const ana = member({ id: 1 });
  const ben = member({ id: 2 });
  const cy = member({ id: 3 });
  const entries = async () => (await q('SELECT owner_id::int, person::int, role FROM groups_people WHERE "row" = 1 ORDER BY person'));

  // Added through the table role, as a request: Ana is on it, and reads her place.
  assert.equal(await as(ana, "INSERT INTO groups (name) VALUES ('Biology') RETURNING id", { keep: true }), true);
  assert.deepEqual(await entries(), [{ owner_id: 1, person: 1, role: 'owner' }]);
  assert.equal(await as(ana, 'SELECT id FROM groups_people WHERE "row" = 1 AND person = 1'), true);
  assert.equal(await as(ben, 'SELECT id FROM groups_people WHERE "row" = 1'), false, 'somebody not on it sees nobody there');
  assert.equal(await as(ana, 'DELETE FROM groups_people WHERE person = 1 RETURNING id'), false, 'the owner cannot leave');
  assert.equal(await as(ana, "INSERT INTO groups_people (\"row\", person, role) VALUES (1, 1, 'member') RETURNING id").catch((err) => err.code), '23505', 'already on it');

  // Ben joins; nobody makes him the owner, and he cannot make himself one.
  assert.equal(await as(ben, "INSERT INTO groups_people (\"row\", person, role) VALUES (1, 2, 'member') RETURNING id", { keep: true }), true);
  assert.equal(await as(ben, "UPDATE groups_people SET role = 'owner' WHERE person = 2 RETURNING id"), false);
  assert.equal(await as(ana, "UPDATE groups_people SET role = 'owner' WHERE person = 2 RETURNING id"), false);
  assert.equal(await as(ana, "INSERT INTO groups_people (\"row\", person, role) VALUES (1, 3, 'owner') RETURNING id"), false);
  assert.equal(await as(cy, "INSERT INTO groups_people (\"row\", person, role) VALUES (1, 3, 'owner') RETURNING id"), false, 'nor join as one');

  // Ana takes a role and gives it back.
  assert.equal(await as(ana, "UPDATE groups_people SET role = 'member' WHERE person = 1 RETURNING id", { keep: true }), true);
  assert.equal(await as(ana, "UPDATE groups_people SET role = 'tutor' WHERE person = 2 RETURNING id", { keep: true }), true);
  // A tutor may take a member off, but not the owner in the member's role, and may not make her the owner again.
  assert.equal(await as(ben, 'DELETE FROM groups_people WHERE person = 1 RETURNING id'), false, 'the owner stays, whatever her role');
  assert.equal(await as(ben, "UPDATE groups_people SET role = 'owner' WHERE person = 1 RETURNING id"), false);
  assert.equal(await as(ana, "UPDATE groups_people SET role = 'owner' WHERE person = 1 RETURNING id", { keep: true }), true);
  assert.deepEqual(await entries(), [{ owner_id: 1, person: 1, role: 'owner' }, { owner_id: 2, person: 2, role: 'tutor' }]);
  // The role grants nothing: a tutor's rights stay a tutor's.
  assert.equal(await as(ben, "UPDATE groups SET name = 'x' WHERE id = 1 RETURNING id"), false);

  // The row goes, and its people with it; a function's insert gets its owner too.
  await q('DELETE FROM groups WHERE id = 1');
  assert.deepEqual(await entries(), []);
  await q("INSERT INTO groups (owner_id, name) VALUES (7, 'by a function'), (NULL, 'nobody''s')");
  assert.deepEqual(await q('SELECT person::int, role FROM groups_people ORDER BY person'), [{ person: 7, role: 'owner' }]);
});

test('rows already there get their owner\'s entry once, and an owner already on in a role keeps it', { timeout: 60000 }, async (t) => {
  const groups = { preset: 'shared', roles: ['member', 'tutor'], access: { read: ['members'] }, columns: { name: { type: 'text' } } };
  const f = await database(t, { groups });
  if (!f) return;
  const { q, apply } = f;
  await q("INSERT INTO groups (owner_id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')");
  // As a database from before: no trigger, no owner entries, and one owner who took a role.
  await q('DROP TRIGGER hr_people_owner ON groups');
  await q('DELETE FROM groups_people');
  await q("INSERT INTO groups_people (owner_id, \"row\", person, role) VALUES (2, 2, 2, 'tutor'), (1, 1, 5, 'member')");
  const report = await apply({ groups });
  assert.equal(report.switch.filter((sql) => /INSERT INTO public\."groups_people"/.test(sql)).length, 1);
  const rows = async () => q('SELECT "row"::int, person::int, role FROM groups_people ORDER BY "row", person');
  assert.deepEqual(await rows(), [
    { row: 1, person: 1, role: 'owner' }, { row: 1, person: 5, role: 'member' },
    { row: 2, person: 2, role: 'tutor' },
    { row: 3, person: 3, role: 'owner' },
  ]);
  // The next release finds the trigger and fills nothing again.
  await q("DELETE FROM groups_people WHERE \"row\" = 3");
  const again = await apply({ groups });
  assert.equal(again.switch.filter((sql) => /INSERT INTO public\."groups_people"/.test(sql)).length, 0);
  assert.equal((await rows()).length, 3);
});

// What a person may do to a row under each preset, written by hand.
const MAY = {
  members: () => ({ read: true, edit: true, remove: true }),
  owner: ({ mine, admin }) => ({ read: true, edit: mine, remove: mine || admin }),
  private: ({ mine }) => ({ read: mine, edit: mine, remove: mine }),
  shared: ({ mine }) => ({ read: mine, edit: mine, remove: mine }),
  hidden: () => ({ read: false, edit: false, remove: false }),
};

test('a table with rows takes any other rules, and gives them back, without touching a row', { timeout: 120000 }, async (t) => {
  const tables = (preset, more = {}) => ({ notes: { preset, columns: { t: { type: 'text' } }, ...more } });
  const f = await database(t, tables('members'));
  if (!f) return;
  const { q, as, apply } = f;
  await q("INSERT INTO notes (owner_id, t) VALUES (1, 'one'), (2, 'two'), (NULL, 'nobody''s')");
  const rows = () => q('SELECT * FROM notes ORDER BY id');
  const before = await rows();
  const people = [
    { who: 'the author', id: 1, platform: 'member' }, { who: 'another member', id: 5, platform: 'member' },
    { who: 'an admin', id: 6, platform: 'admin' }, { who: 'the author, who left', id: 1, platform: 'signed_in' },
  ];
  const wrong = [];
  let last = declare(tables('members'));
  const change = async (next, what) => {
    const cmp = D.compareDeclarations(last, declare(next));
    assert.deepEqual([changeProblems(last, declare(next)), cmp.refusals, cmp.breaking], [[], [], []], what);
    last = declare(next);
    return apply(next);
  };
  const names = Object.keys(MAY);
  for (const from of names) for (const to of names) {
    if (from === to) continue;
    await change(tables(from), `to ${from}`);
    await change(tables(to), `${from} to ${to}`);
    assert.deepEqual(await rows(), before, `${from} to ${to} keeps every row`);
    for (const p of people) for (const [id, owner] of [[1, 1], [2, 2], [3, null]]) {
      const inProject = p.platform !== 'signed_in';
      const may = MAY[to]({ mine: p.id === owner, admin: p.platform === 'admin' });
      for (const [right, sql] of [['read', 'SELECT id FROM notes WHERE id = $'], ['edit', "UPDATE notes SET t = 'x' WHERE id = $ RETURNING id"], ['remove', 'DELETE FROM notes WHERE id = $ RETURNING id']]) {
        const got = await as(p, sql.replace('$', id));
        if (got !== (inProject && may[right])) wrong.push(`${from} to ${to}: ${p.who} ${got ? 'may' : 'may not'} ${right} row ${id}`);
      }
    }
  }
  assert.deepEqual(wrong, []);

  // Left to functions, with nobody recorded, and taken back.
  await change(tables('members', { viaFunctions: ['add', 'edit', 'remove'], anonymous: true }), 'closed');
  const ana = people[0];
  assert.equal(await as(ana, "INSERT INTO notes (t) VALUES ('n')"), false);
  assert.equal(await as(ana, 'DELETE FROM notes WHERE id = 1'), false);
  assert.deepEqual(await rows(), before, 'the names already recorded stay');
  await change(tables('owner'), 'open again');
  assert.equal(await as(ana, "INSERT INTO notes (t) VALUES ('mine')", { keep: true }), true);
  assert.equal(String((await q("SELECT owner_id FROM notes WHERE t = 'mine'"))[0].owner_id), '1');
});

test('a shared table made private leaves its rows and lets go of its people, and can be shared again', { timeout: 60000 }, async (t) => {
  const lists = (rule) => ({ lists: { ...rule, columns: { name: { type: 'text' } } } });
  const shared = lists({ preset: 'shared' });
  const f = await database(t, shared);
  if (!f) return;
  const { q, as, apply } = f;
  await q("INSERT INTO lists (owner_id, name) VALUES (1, 'a')");
  await q('INSERT INTO lists_people (owner_id, "row", person, role) VALUES (1, 1, 5, \'viewer\')');
  const ben = { id: 5, platform: 'member' };
  const sees = () => as(ben, 'SELECT id FROM lists WHERE id = 1');
  assert.equal(await sees(), true);
  await apply(lists({ preset: 'private' }));
  assert.equal(await sees(), false);
  const [kept] = await q("SELECT name, detail FROM _homeroom_schema WHERE kind = 'kept'");
  assert.equal(kept.detail.table, 'lists_people');
  assert.equal((await q(`SELECT person::int FROM "${kept.name}" WHERE role = 'viewer'`))[0].person, 5, 'kept for a while, as anything removed');
  await apply(shared);
  assert.equal(await sees(), false, 'nobody is let in again by the way back');
  assert.deepEqual(await q('SELECT person::int, role FROM lists_people'), [{ person: 1, role: 'owner' }]);
  // Without roles there is nobody but the owner to share with.
  await apply(lists({ preset: 'shared', roles: [], access: { read: ['members'] } }));
  assert.equal(await sees(), true);
});

test('what a table\'s new rules need of the rest is changed with them, or refused before anything is', { timeout: 60000 }, async (t) => {
  const tables = (preset, onDelete, more = {}) => ({
    lists: { preset: 'members', columns: { name: { type: 'text' } }, onOwnerDeleted: 'keep' },
    items: { preset, ...more, columns: { list: { type: 'ref', to: 'lists', onDelete }, t: { type: 'text' } } },
  });
  const f = await database(t, tables('members', 'restrict'));
  if (!f) return;
  const { q, as, apply } = f;
  await q("INSERT INTO lists (owner_id, name) VALUES (1, 'a')");
  await q("INSERT INTO items (owner_id, list, t) VALUES (1, 1, 'x'), (1, 1, 'x')");
  assert.throws(() => declare(tables('private', 'restrict')), /never "restrict"/);
  await apply(tables('private', 'setNull'));
  assert.equal(await as({ id: 5, platform: 'member' }, 'DELETE FROM lists WHERE id = 1', { keep: true }), true);
  assert.deepEqual((await q('SELECT list, t FROM items')), [{ list: null, t: 'x' }, { list: null, t: 'x' }]);
  // A rule its rows already break changes nothing.
  await assert.rejects(apply(tables('members', 'setNull', { unique: [['owner_id', 't']] })), (e) => e.name === 'SchemaError');
  assert.equal(await as({ id: 5, platform: 'member' }, 'SELECT id FROM items'), false, 'still private');
});

test('visitors read what every member reads, whatever else, and "private" opens and closes it', { timeout: 60000 }, async (t) => {
  const columns = { note: { type: 'text' } };
  const tables = (notes = {}) => ({
    notes: { preset: 'members', ...notes, columns }, votes: { preset: 'owner', columns }, kept: { preset: 'members', private: true, columns },
    diaries: { preset: 'private', columns }, answers: { preset: 'hidden', columns }, lists: { preset: 'shared', columns },
    clubs: { preset: 'shared', roles: [], access: { read: ['members'] }, columns },
  });
  const f = await database(t, tables());
  if (!f) return;
  const { q, as } = f;
  const names = Object.keys(tables());
  for (const name of names) await q(`INSERT INTO "${name}" (owner_id, note) VALUES (1, 'x')`);
  const visitor = outside({ id: 1, platform: 'visitor' });
  const reads = async (who) => {
    const seen = [];
    for (const name of names) if (await as(who, `SELECT id FROM "${name}"`)) seen.push(name);
    return seen;
  };
  const open = ['notes', 'votes', 'clubs'];
  assert.deepEqual(await reads(visitor), open, 'not even their own private rows, once out of the project');
  assert.deepEqual(await reads(outside({ id: 1 })), [], 'somebody the app is not shared with');
  for (const name of names) {
    for (const sql of [`INSERT INTO "${name}" (note) VALUES ('v') RETURNING id`, `UPDATE "${name}" SET note = 'v' RETURNING id`, `DELETE FROM "${name}" RETURNING id`]) {
      assert.equal(await as(visitor, sql), false, sql);
    }
  }
  await f.apply(tables({ private: true }));
  assert.deepEqual(await reads(visitor), open.slice(1));
  assert.equal(await as(member({ id: 2 }), 'SELECT id FROM notes'), true, 'members see it as before');
  await f.apply(tables());
  assert.deepEqual(await reads(visitor), open);

  // A database from before visitors: its rules name members alone.
  const rules = () => q("SELECT tablename::text AS name, policyname::text AS rule, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2");
  const now = await rules();
  for (const name of open) await q(`ALTER POLICY hr_select ON "${name}" USING (pg_catalog.current_setting('homeroom.role', true) = ANY (ARRAY['member', 'admin']))`);
  assert.deepEqual(await reads(visitor), []);
  assert.deepEqual((await S.apply.openToVisitors(f.client, { db: f.db })).sort(), [...open].sort());
  assert.deepEqual(await rules(), now, 'the rules a release writes, and no other rule moved');
  assert.deepEqual(await S.apply.openToVisitors(f.client, { db: f.db }), [], 'once');
});
