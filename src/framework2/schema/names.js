'use strict';

// Names and literals for a new-framework app database (app framework v2,
// step 2; app-reviews/STEP2-BUILD-CONTRACT.md section 4). Every name the
// generator writes is quoted and schema-qualified, and every value it writes
// is a literal it made itself from a checked value, so nothing a declaration
// says can reach SQL as SQL.

const crypto = require('crypto');

// A database name the platform makes (db-manager's names): lowercase, at
// most 57 bytes, so `<db>_owner`, the longest suffix, fits Postgres's 63.
const DB_RE = /^[a-z_][a-z0-9_]{0,56}$/;
// A declared table or column (B8): never starting with `_`, which the
// platform's own tables and kept tables use.
const DECLARED_RE = /^[a-z][a-z0-9_]{0,62}$/;
// Anything this module names: a declared name, a platform table, a hashed
// constraint or index name.
const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

const ROLE_SUFFIXES = Object.freeze({ owner: '_owner', fn: '_fn', tbl: '_tbl', call: '_call', mig: '_mig', wasm: '_wasm' });
const SYSTEM_COLUMNS = Object.freeze(['id', 'owner_id', 'created_at', 'updated_at']);

// The platform's own tables in every new-framework database (B5, B8, B11).
const OPS = '_ops';
const SCHEMA = '_homeroom_schema';
const ZONES = '_homeroom_zones';
// What happens live on a row: each room's saved state, and who its players are.
const ROOMS = '_homeroom_rooms';
const ROOM_PEOPLE = '_homeroom_room_people';
const KEPT_PREFIX = '_dropped_';
const NATURAL = 'homeroom_natural';
// A shared table's functions (model.js, rowsFunction).
const ROWS_FN_PREFIX = '_homeroom_rows_';

/** The six roles of a new-framework database (B3; `call`: wall.js). */
function roles(db) {
  if (!DB_RE.test(String(db || ''))) throw new Error(`app-schema: unusable database name ${JSON.stringify(db)}`);
  return {
    owner: `${db}${ROLE_SUFFIXES.owner}`,
    fn: `${db}${ROLE_SUFFIXES.fn}`,
    tbl: `${db}${ROLE_SUFFIXES.tbl}`,
    call: `${db}${ROLE_SUFFIXES.call}`,
    mig: `${db}${ROLE_SUFFIXES.mig}`,
    wasm: `${db}${ROLE_SUFFIXES.wasm}`,
  };
}

/** The roles that serve requests and migrations, quoted, for a REVOKE of all of them. */
function servingRoles(db) {
  const r = roles(db);
  return [r.fn, r.tbl, r.call, r.mig].map(ident).join(', ');
}

/** A quoted identifier, for a name this module accepts and nothing else. */
function ident(name) {
  if (!IDENT_RE.test(String(name || ''))) throw new Error(`app-schema: unusable name ${JSON.stringify(name)}`);
  return `"${name}"`;
}

/** A table in the app's schema: `public."items"`. */
function table(name) {
  return `public.${ident(name)}`;
}

function declared(name) {
  return DECLARED_RE.test(String(name || '')) && !SYSTEM_COLUMNS.includes(name);
}

/** A string literal (standard_conforming_strings, always on since 9.1). */
function text(value) {
  const s = String(value);
  if (s.includes('\u0000')) throw new Error('app-schema: a text value holds a NUL character');
  return `'${s.replace(/'/g, "''")}'`;
}

/** A number literal, only for a finite number. */
function number(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`app-schema: not a finite number ${JSON.stringify(value)}`);
  return String(value);
}

/** Short and stable: the first `n` hex characters of SHA-256 over the parts. */
function hash(parts, n = 16) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, n);
}

/** SHA-256 hex of a text, as the data service records a statement's (B5). */
function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

module.exports = {
  DB_RE, DECLARED_RE, IDENT_RE, ROLE_SUFFIXES, SYSTEM_COLUMNS,
  OPS, SCHEMA, ZONES, ROOMS, ROOM_PEOPLE, KEPT_PREFIX, NATURAL, ROWS_FN_PREFIX,
  roles, servingRoles, ident, table, declared, text, number, hash, sha256,
};
