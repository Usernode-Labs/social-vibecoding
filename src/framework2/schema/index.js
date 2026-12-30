'use strict';

// The schema of a new-framework app's database (app framework v2, step 2,
// build step 5): one module the platform uses, and the Homeroom CLI's dev
// host will use, so both make the same roles, grants and policies from the
// same declarations. Design: app-reviews/STEP2-BACKEND-DESIGN.md B3, B8,
// B10, B11, B12; the seams: app-reviews/STEP2-BUILD-CONTRACT.md section 4.
//
//   names.js        role and object names, literals
//   wall.js         the six roles, the UTF8 database, the revokes and their check
//   model.js        declarations → columns, rules, keys, indexes, grants, policies
//   platform.js     _ops, _homeroom_schema, _homeroom_zones and the triggers
//   zones.js        _homeroom_zones' rows (tzdata-links.json)
//   catalog.js      what a database holds now
//   apply.js        expand, migrate, validate, switch, contract
//   person-data.js  export and erasure statements (B10)
//   split.js        a data migration file split into statements
//
// Connections are the caller's: `admin` is a node-postgres client on the
// server's maintenance database, `connect(db)` answers one on `db`, both as
// the platform's administrative login, which must be a superuser (wall.js).
// db-manager.js holds the platform's side (which server, which password);
// nothing here reads the environment.

const N = require('./names');
const wall = require('./wall');
const model = require('./model');
const platform = require('./platform');
const apply = require('./apply');
const catalog = require('./catalog');
const personData = require('./person-data');
const zones = require('./zones');
const { splitStatements } = require('./split');
const { run } = require('./run');

class WallError extends Error {
  constructor(db, problems) {
    super(`The database ${db} is not walled as a new-framework database: ${problems.map((p) => `${p.role} ${p.problem}`).join('; ')}`);
    this.name = 'WallError';
    this.code = 'wall_open';
    this.problems = problems;
  }
}

/** Every way the wall is open, as [{ role, problem }]; [] when it holds. */
async function checkWall(client, db) {
  const { rows } = await run(client, wall.checkSql(db));
  return rows.map((r) => ({ role: r.role, problem: r.problem }));
}

// The database's own privileges are written again too (they are shared
// across the server, so any connection may), so a TEMPORARY granted by hand
// is taken back as a revoke inside it is.
async function revokeAndCheck(client, db, { prewalled = false } = {}) {
  for (const sql of [...wall.databaseGrantStatements(db), ...(prewalled ? [] : wall.revokeStatements())]) await run(client, sql);
  const problems = await checkWall(client, db);
  if (problems.length) throw new WallError(db, problems);
}

async function withClient(connect, db, fn) {
  const client = await connect(db);
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Makes a new-framework database: its six roles (the Wasm login with
 * `password`), the database UTF8 from template0, who may connect, then,
 * inside it, the revokes, checked. Throws WallError when a revoke did not
 * take (an administrative login that is not a superuser). The schema step
 * (`apply`) makes the tables afterwards.
 */
async function createDatabase({ admin, connect, db, password, connectionLimit = null, template = null }) {
  for (const sql of wall.roleStatements(db, password)) await run(admin, sql);
  try {
    await run(admin, wall.createDatabaseStatement(db, template || undefined));
  } catch (err) {
    // Made by an earlier attempt: the check below says whether it is ours.
    if (!err || err.code !== '42P04') throw err;
  }
  for (const sql of wall.databaseGrantStatements(db, { connectionLimit })) await run(admin, sql);
  await withClient(connect, db, async (client) => {
    await apply.checkDatabase(client);
    await revokeAndCheck(client, db, { prewalled: !!template });
  });
}

/**
 * A preview's copy of a new-framework database (B11), after db-manager's
 * clone: restored with --no-owner --no-privileges, so its roles, grants and
 * revokes did not travel, and its `staging:private` tables (`_ops`, the
 * private tables, kept tables of private ones) emptied. Makes the roles of
 * the copy's own name, sets its owner to NOLOGIN, writes the grants of the
 * declarations the copy last switched to, revokes and checks, and checks
 * that every private table is empty. Answers { declHash, tables }.
 */
async function prepareCopy({ admin, connect, db, password, prewalled = false }) {
  for (const sql of wall.roleStatements(db, password)) await run(admin, sql);
  for (const sql of wall.databaseGrantStatements(db)) await run(admin, sql);
  return withClient(connect, db, async (client) => {
    await apply.checkDatabase(client);
    await revokeAndCheck(client, db, { prewalled });
    const cur = await catalog.read(client);
    const last = catalog.lastSwitch(cur.records);
    let tables = 0;
    await apply.asOwner(client, db, async () => {
      await run(client, 'BEGIN');
      try {
        if (last) {
          const m = model.build(last.declarations);
          for (const fn of m.functions) {
            if (cur.functions.includes(fn.name)) for (const sql of model.functionGrants(db, fn)) await run(client, sql);
          }
          for (const t of m.tables.values()) {
            if (!cur.tables.has(t.name)) continue;
            await run(client, `ALTER TABLE ${N.table(t.name)} ENABLE ROW LEVEL SECURITY`);
            for (const sql of model.grantStatements(db, t)) await run(client, sql);
            tables += 1;
          }
        }
        if (cur.platform.has(N.OPS) && cur.platform.has(N.ZONES) && cur.platform.has(N.SCHEMA)) {
          for (const sql of platform.grantStatements(db, { rooms: cur.platform.has(N.ROOMS) })) await run(client, sql);
        }
        await run(client, 'COMMIT');
      } catch (err) {
        await run(client, 'ROLLBACK').catch(() => {});
        throw err;
      }
    });
    const full = [];
    for (const rel of [...cur.tables.values(), ...cur.kept.values(), ...cur.platform.values()]) {
      if (rel.comment !== 'staging:private') continue;
      const { rows: [r] } = await run(client, `SELECT EXISTS (SELECT 1 FROM ${N.table(rel.name)}) AS any`);
      if (r.any) full.push(rel.name);
    }
    if (full.length) throw new Error(`The copy ${db} still holds rows in its private tables: ${full.join(', ')}`);
    return { declHash: last ? last.decl : null, tables };
  });
}

/** The roles a new-framework database has besides its owner, dropped after it (the login first). */
function extraRoles(db) {
  const r = N.roles(db);
  return [r.wasm, r.fn, r.tbl, r.call, r.mig];
}

module.exports = {
  WallError,
  names: N, wall, model, platform, apply, catalog, personData, zones, splitStatements,
  roles: N.roles,
  checkWall, revokeAndCheck, createDatabase, prepareCopy, extraRoles,
  applySchema: apply.apply,
};
