'use strict';

// The frontend server's database login (framework v2, step 2:
// app-reviews/STEP2-FRONTEND-DESIGN.md A1; scripts/serve-frontend.js): a
// read-only login that can read the frontend tables
// (src/db/migrations/frontend-releases.sql) and nothing else, so a frontend
// server that went wrong could read stored frontends and no person's data.
//
// It is made the way the platform's other logins are (docs/security/
// database-roles.md): the bounded bootstrap Job, a cluster administrator,
// makes the login with a password provisioned for it
// (scripts/bootstrap-database-roles.js, DATABASE_FRONTEND_PASSWORD), and the
// migration Job, as the tables' owner, grants it what it reads right after
// the schema (database-role-grants.js ensureRuntimeGrants). Both only when
// DATABASE_FRONTEND_USER names it; unset, the default, nothing here runs and
// no login exists.
//
// What it holds, and is brought back to on every release: CONNECT on the
// platform's database, USAGE on schema public, SELECT on
// public.frontend_files and public.frontend_lists, and no other privilege on
// any relation of the platform's schemas. Its login is read-only by default
// (default_transaction_read_only), inherits nothing, belongs to no role and
// has a connection limit (ensureReaderLogin). None of the other four logins'
// default privileges name it, so a table added later is not its until TABLES
// says so.

const access = require('../services/database-role-access');

const TABLES = Object.freeze(['frontend_files', 'frontend_lists']);

/** The login's name from DATABASE_FRONTEND_USER, or null when none is configured. */
function roleName(env = process.env) {
  const value = String(env.DATABASE_FRONTEND_USER || '').trim();
  if (!value) return null;
  access.identifier(value);
  if (Object.values(access.names(env)).includes(value)) {
    throw new Error('DATABASE_FRONTEND_USER must not be one of the platform\'s own logins');
  }
  return value;
}

// At most this many connections at once: two replicas' pools of four, and
// room for a rollout. Never the reserved connections the platform's own
// logins may use (bootstrap-database-roles.js ensureRole).
const CONNECTION_LIMIT = 20;
const STATEMENT_TIMEOUT = '10s';

/**
 * Makes the login, or brings it back to what it should be: no
 * administration, no inherited privileges, read-only, a statement timeout,
 * a connection limit, and `passwordVerifier` (a SCRAM verifier, never the
 * password, as bootstrap-database-roles.js verifier makes it) as its
 * password. `client` is the bootstrap Job's administrator connection.
 */
async function ensureReaderLogin(client, role, passwordVerifier) {
  const ident = access.identifier(role);
  if (!/^SCRAM-SHA-256\$/.test(String(passwordVerifier || ''))) throw new Error('The frontend login is given a SCRAM verifier');
  const { rows } = await client.query('SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = $1', [role]);
  if (rows[0]?.rolsuper) throw new Error('Refusing to repurpose an administrator as the frontend login');
  if (!rows.length) await client.query(`CREATE ROLE ${ident}`);
  await client.query(`ALTER ROLE ${ident} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT
    CONNECTION LIMIT ${CONNECTION_LIMIT} PASSWORD '${passwordVerifier.replace(/'/g, "''")}'`);
  await client.query(`ALTER ROLE ${ident} SET default_transaction_read_only = on`);
  await client.query(`ALTER ROLE ${ident} SET statement_timeout = '${STATEMENT_TIMEOUT}'`);
  const { rows: memberships } = await client.query(`SELECT r.rolname FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid JOIN pg_catalog.pg_roles u ON u.oid = m.member WHERE u.rolname = $1`, [role]);
  for (const { rolname } of memberships) await client.query(`REVOKE ${access.identifier(rolname)} FROM ${ident}`);
}

/**
 * Brings the login's grants to exactly what it needs. `pool` is a connection
 * of the tables' owner (the migration Job's, inside its grants'
 * transaction). Does nothing before the tables exist (a bootstrap ahead of
 * the release that adds them) or when the role does not.
 */
async function ensureReaderGrants(pool, role) {
  const ident = access.identifier(role);
  const { rows: [state] } = await pool.query(`SELECT
      EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS role_exists,
      (SELECT count(*)::int FROM unnest($2::text[]) t WHERE pg_catalog.to_regclass('public.' || t) IS NOT NULL) AS tables`,
  [role, TABLES]);
  if (!state.role_exists || state.tables !== TABLES.length) return { applied: 0 };
  const { rows: extra } = await pool.query(`
    SELECT c.oid::regclass::text AS name, c.relkind = 'S' AS sequence
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($2::text[]) AND c.relkind IN ('r','p','v','m','f','S')
       AND NOT (n.nspname = 'public' AND c.relname = ANY($3::text[]))
       AND (CASE WHEN c.relkind = 'S' THEN has_sequence_privilege($1, c.oid, 'USAGE,SELECT,UPDATE')
            ELSE has_table_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
              OR has_any_column_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES') END)`,
  [role, require('../services/database-role-grants').PLATFORM_SCHEMAS, TABLES]);
  const statements = extra.map((r) => `REVOKE ALL ON ${r.sequence ? 'SEQUENCE' : 'TABLE'} ${r.name} FROM ${ident}`);
  const tables = TABLES.map((t) => `public.${access.identifier(t)}`).join(', ');
  statements.push(`REVOKE ALL ON TABLE ${tables} FROM ${ident}`);
  statements.push(`GRANT USAGE ON SCHEMA public TO ${ident}`);
  statements.push(`GRANT SELECT ON TABLE ${tables} TO ${ident}`);
  await pool.query(statements.join(';\n'));
  return { applied: statements.length, revokedElsewhere: extra.length };
}

module.exports = { TABLES, CONNECTION_LIMIT, roleName, ensureReaderLogin, ensureReaderGrants };
