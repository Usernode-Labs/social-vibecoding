'use strict';

// The wall of a new-framework app database (B3, "Roles in the app's
// database" and "No statement can change a setting or a role"): its five
// roles (`<db>_owner`, `<db>_fn`, `<db>_tbl`, `<db>_mig` and the login
// `<db>_wasm`), the database made UTF8 (B12), and the privileges revoked from
// PUBLIC so that nothing a request sends can change a setting or a role, or
// leave anything on a pooled connection. All of it is made by the
// platform's ADMINISTRATIVE connection, which must be a superuser: the
// functions revoked here belong to Postgres's bootstrap superuser, and a
// REVOKE run by anyone else warns, answers success and changes nothing (the
// third review). So every statement here is followed by `checkSql`, and the
// database's creation (or a preview copy's preparation) fails if anything
// is still granted.
//
// THE LIST of revoked functions lives here, in one place, and is read again
// at every Postgres major upgrade (B16).

const { roles, ident, text } = require('./names');

// pg_catalog functions whose EXECUTE is revoked from PUBLIC, by name: every
// overload of each (found in pg_proc, revoked by signature), plus every
// function whose name starts with `lo_` (lo_creat included). The
// transaction-level advisory locks stay: they end with the transaction, and
// the data service takes one for each write. This list is exactly what the
// data service checks on every new connection (runtime/wasm/dsvc/src/pool.rs
// REVOKE_CHECK), which refuses the database if any is still granted: change
// both together (tests/app-schema-postgres.test.js runs that query).
const REVOKED_FUNCTIONS = Object.freeze([
  'set_config', 'setseed',
  'pg_advisory_lock', 'pg_advisory_lock_shared', 'pg_try_advisory_lock', 'pg_try_advisory_lock_shared',
  'loread', 'lowrite',
]);
const REVOKED_PREFIX = 'lo\\_%';

// The pg_proc rows the revokes and the check cover. `$names` is
// REVOKED_FUNCTIONS, `$prefix` REVOKED_PREFIX.
const REVOKED_PROCS_SQL = `SELECT p.oid FROM pg_catalog.pg_proc p
 WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace
   AND (p.proname OPERATOR(pg_catalog.=) ANY (%NAMES%) OR p.proname OPERATOR(pg_catalog.~~) %PREFIX%)`;

function procsSql() {
  return REVOKED_PROCS_SQL
    .replace('%NAMES%', `ARRAY[${REVOKED_FUNCTIONS.map(text).join(', ')}]::pg_catalog.name[]`)
    .replace('%PREFIX%', text(REVOKED_PREFIX));
}

/**
 * Pure: the statements that make (or make again) the five roles, in the
 * maintenance database. `password` is the Wasm login's (hex, 64), derived
 * from the database's name as the data service derives it. A role of one of
 * these names that is not what this module makes (a superuser, a role that
 * may create roles or databases, a member of another role) is refused, never
 * altered. Idempotent.
 */
function roleStatements(db, password) {
  if (!/^[0-9a-f]{64}$/.test(String(password || ''))) throw new Error('app-schema: the Wasm login needs a 64-character hex password');
  const r = roles(db);
  const refuse = (name, why) => `RAISE EXCEPTION '%', ${text(`The role ${name} exists and ${why}; it is left as it is`)}`;
  const elevated = 'r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication';
  const memberOfOther = (allowed) => `EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
       JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      WHERE m.member = r.oid AND NOT (g.rolname OPERATOR(pg_catalog.=) ANY (ARRAY[${allowed.map(text).join(', ') || "''"}]::pg_catalog.name[])))`;
  const block = (name, create, alter, extra = 'false', why = 'is not one of this database\'s roles') => `
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = ${text(name)};
  IF NOT FOUND THEN ${create};
  ELSIF ${elevated} OR ${extra} THEN ${refuse(name, why)};
  ELSE ${alter};
  END IF;`;
  return [
    `DO $roles$
DECLARE r RECORD;
BEGIN${block(r.owner, `CREATE ROLE ${ident(r.owner)} NOLOGIN NOBYPASSRLS`,
    `ALTER ROLE ${ident(r.owner)} NOLOGIN NOBYPASSRLS PASSWORD NULL`, `r.rolbypassrls OR ${memberOfOther([])}`)}${block(r.fn, `CREATE ROLE ${ident(r.fn)} NOLOGIN BYPASSRLS`,
    `ALTER ROLE ${ident(r.fn)} NOLOGIN BYPASSRLS PASSWORD NULL`, memberOfOther([]))}${block(r.tbl, `CREATE ROLE ${ident(r.tbl)} NOLOGIN NOBYPASSRLS`,
    `ALTER ROLE ${ident(r.tbl)} NOLOGIN NOBYPASSRLS PASSWORD NULL`, `r.rolbypassrls OR ${memberOfOther([])}`)}${block(r.mig, `CREATE ROLE ${ident(r.mig)} NOLOGIN BYPASSRLS`,
    `ALTER ROLE ${ident(r.mig)} NOLOGIN BYPASSRLS PASSWORD NULL`, memberOfOther([]))}${block(r.wasm, `CREATE ROLE ${ident(r.wasm)} LOGIN NOINHERIT NOBYPASSRLS PASSWORD ${text(password)}`,
    `ALTER ROLE ${ident(r.wasm)} LOGIN NOINHERIT NOBYPASSRLS PASSWORD ${text(password)}`,
    `r.rolbypassrls OR ${memberOfOther([r.fn, r.tbl, r.mig])}
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datdba = r.oid)`)}
END $roles$`,
    `GRANT ${ident(r.fn)} TO ${ident(r.wasm)} WITH INHERIT FALSE, SET TRUE`,
    `GRANT ${ident(r.tbl)} TO ${ident(r.wasm)} WITH INHERIT FALSE, SET TRUE`,
    `GRANT ${ident(r.mig)} TO ${ident(r.wasm)} WITH INHERIT FALSE, SET TRUE`,
    // A setting put on one of them by hand (ALTER ROLE … SET) goes: the
    // data service's login starts as the platform made it (B3).
    ...[r.owner, r.fn, r.tbl, r.mig, r.wasm].map((name) => `ALTER ROLE ${ident(name)} RESET ALL`),
  ];
}

/** Pure: make the database, UTF8 from template0 (B12), owned by its owner role. */
function templateName(provisioner) {
  const hash = require('node:crypto').createHash('sha256').update(JSON.stringify([provisioner, 'UTF8', revokeStatements()])).digest('hex');
  return 'homeroom_framework2_' + hash.slice(0, 20);
}

function createDatabaseStatement(db, template = 'template0') {
  const r = roles(db);
  return `CREATE DATABASE ${ident(db)} OWNER ${ident(r.owner)} TEMPLATE ${template === 'template0' ? 'template0' : ident(template)} ENCODING 'UTF8'`;
}

/**
 * Pure: who may connect, in the maintenance database: the Wasm login only
 * (the owner never logs in), and nobody gets TEMPORARY or CREATE from PUBLIC.
 */
function databaseGrantStatements(db, { connectionLimit = null } = {}) {
  const r = roles(db);
  const limit = Number(connectionLimit);
  return [
    `REVOKE ALL ON DATABASE ${ident(db)} FROM PUBLIC`,
    `GRANT CONNECT ON DATABASE ${ident(db)} TO ${ident(r.wasm)}`,
    ...(Number.isSafeInteger(limit) && limit > 0 ? [`ALTER DATABASE ${ident(db)} CONNECTION LIMIT ${limit}`] : []),
  ];
}

/**
 * Pure: the revokes inside the app's database, run by the superuser while
 * connected to it. Each pg_catalog function by its signature, so every
 * overload goes (the `(integer, integer)` advisory locks too).
 */
function revokeStatements() {
  return [
    'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
    `DO $revoke$
DECLARE f pg_catalog.regprocedure;
BEGIN
  FOR f IN ${procsSql().replace('SELECT p.oid', 'SELECT p.oid::pg_catalog.regprocedure')} LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $revoke$`,
    'REVOKE UPDATE ON pg_catalog.pg_settings FROM PUBLIC',
  ];
}

/**
 * Pure: one query, run in the app's database, answering a row
 * `{ role, problem }` for every way the wall is not as made: a revoked
 * privilege still held by `<db>_fn`, `<db>_tbl` or `<db>_wasm`, a role
 * whose attributes or memberships are not B3's, the database not owned by
 * its owner role. No row: the wall holds.
 */
function checkSql(db) {
  const r = roles(db);
  const who = `(VALUES (${text(r.fn)}), (${text(r.tbl)}), (${text(r.mig)}), (${text(r.wasm)})) AS w(role)`;
  return `
SELECT w.role, 'execute ' || p.oid::pg_catalog.regprocedure::text AS problem
  FROM ${who} CROSS JOIN (${procsSql()}) p
 WHERE pg_catalog.has_function_privilege(w.role, p.oid, 'EXECUTE')
UNION ALL
SELECT w.role, 'update pg_settings' FROM ${who}
 WHERE pg_catalog.has_table_privilege(w.role, 'pg_catalog.pg_settings', 'UPDATE')
UNION ALL
SELECT w.role, 'temporary' FROM ${who}
 WHERE pg_catalog.has_database_privilege(w.role, pg_catalog.current_database(), 'TEMPORARY')
UNION ALL
SELECT w.role, 'create on the database' FROM ${who}
 WHERE pg_catalog.has_database_privilege(w.role, pg_catalog.current_database(), 'CREATE')
UNION ALL
SELECT w.role, 'create on schema public' FROM ${who}
 WHERE pg_catalog.has_schema_privilege(w.role, 'public', 'CREATE')
UNION ALL
SELECT x.role, x.problem FROM (VALUES
  (${text(r.owner)}, 'missing'), (${text(r.fn)}, 'missing'), (${text(r.tbl)}, 'missing'), (${text(r.mig)}, 'missing'),
  (${text(r.wasm)}, 'missing')) AS x(role, problem)
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles o WHERE o.rolname = x.role)
UNION ALL
SELECT o.rolname::text, 'attributes' FROM pg_catalog.pg_roles o
 WHERE o.rolname = ANY (ARRAY[${[r.owner, r.fn, r.tbl, r.mig, r.wasm].map(text).join(', ')}]::pg_catalog.name[])
   AND (o.rolsuper OR o.rolcreaterole OR o.rolcreatedb OR o.rolreplication
        OR (o.rolname = ANY (ARRAY[${text(r.fn)}, ${text(r.mig)}]::pg_catalog.name[])) IS DISTINCT FROM o.rolbypassrls
        OR (o.rolname = ${text(r.wasm)}) IS DISTINCT FROM o.rolcanlogin
        OR (o.rolname = ${text(r.wasm)} AND o.rolinherit))
UNION ALL
SELECT ${text(r.wasm)}, 'membership' WHERE
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_auth_members m
     JOIN pg_catalog.pg_roles g ON g.oid = m.roleid JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = ${text(r.wasm)}
      AND g.rolname = ANY (ARRAY[${text(r.fn)}, ${text(r.tbl)}, ${text(r.mig)}]::pg_catalog.name[])
      AND m.set_option AND NOT m.inherit_option AND NOT m.admin_option) <> 3
  OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
     JOIN pg_catalog.pg_roles g ON g.oid = m.roleid JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = ${text(r.wasm)} AND NOT (g.rolname = ANY (ARRAY[${text(r.fn)}, ${text(r.tbl)}, ${text(r.mig)}]::pg_catalog.name[])))
UNION ALL
SELECT u.rolname::text, 'membership' FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles u ON u.oid = m.member
 WHERE u.rolname = ANY (ARRAY[${text(r.owner)}, ${text(r.fn)}, ${text(r.tbl)}, ${text(r.mig)}]::pg_catalog.name[])
UNION ALL
SELECT ${text(r.owner)}, 'not the database owner'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles o ON o.oid = d.datdba
                    WHERE d.datname = pg_catalog.current_database() AND o.rolname = ${text(r.owner)})
ORDER BY 1, 2`.trim();
}

/** The SQL the revokes and the check both read, for a reader elsewhere (the data service). */
function revokedProcsSql() {
  return procsSql();
}

module.exports = {
  REVOKED_FUNCTIONS, REVOKED_PREFIX,
  roleStatements, templateName, createDatabaseStatement, databaseGrantStatements, revokeStatements, checkSql, revokedProcsSql,
};
