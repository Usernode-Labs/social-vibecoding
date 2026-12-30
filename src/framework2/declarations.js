'use strict';

// A new-framework app's backend declarations (app framework v2, step 2):
// dapp.json's `tables`, `functions` and `drop`, read, checked and written out
// in one NORMALIZED form, its canonical JSON and SHA-256, and the comparison
// of two releases' declarations. One module, used by the platform (the build,
// the release record, the explicit-approval rule) and by the CLI's dev host,
// so both read a declaration the same way. Design: app-reviews/
// STEP2-BACKEND-DESIGN.md B3, B6, B8, B10, B11; the seams in
// app-reviews/STEP2-BUILD-CONTRACT.md section 3.
//
// Nothing here touches a database or the network: it is pure, and every
// other module (the schema generator, the table service, the runner's
// function entry) reads the normalized form it returns, never dapp.json.
//
// ───────────────────────────── THE NORMALIZED SHAPE ─────────────────────────
//
// What a release stores (releases.declarations) and what the table service
// and the runner fetch by hash (GET /internal/declarations/<hash>). Every
// shorthand is expanded, every rule that has a default is written out, keys
// are sorted, system columns (id, owner_id, created_at, updated_at) are never
// listed. A rule with no default (`default`, `min`, `max`, `oneOf`, `was`) is
// present only when declared. tests/fixtures/declarations/normalized-grocery.json
// is a complete example.
//
// @typedef {Object} NormalizedDeclarations
// @property {1} v                 this shape's version
// @property {Object<string, NormalizedTable>} tables       by table name
// @property {Object<string, NormalizedFunction>} functions by function name
// @property {Object<string, NormalizedRoom>} [rooms] by room name; present only
//           when there is one
// @property {NormalizedDrop} drop what this change removes (B8); kept in the
//           release so the schema step knows a removal was meant. An entry
//           that names nothing the base release has is a leftover and means
//           nothing.
//
// @typedef {Object} NormalizedTable
// @property {'anyone'|'members'|'owner'|'admin'|'none'|'shared'} read
// @property {'members'|'owner'|'admin'|'none'|'shared'} write   an allowed
//           pair (B3); `shared` only with itself, and then `access` and
//           `shared` say who may do what (sharing.js)
// @property {{read: Right, add: Right, edit: Right, remove: Right}} [access]
//           shared only. A Right is { any: string[], own: string[] }: who may
//           on any row, and who else on rows they added. Each is `owner`,
//           `members` (alone where it is listed) or one of the roles.
// @property {Object} [shared]     shared only, one of three:
//           { table: itself, through: null, roles, grants: {role: roles},
//             join?: role } on the table people share;
//           { table, through: column } on one that follows it;
//           { table, through: 'row', people: true } on `<table>_people`,
//             which Homeroom adds (columns row, person, role) and an app
//             never declares
// @property {boolean} private     kept to the project's members: visitors never
//           read it (sharing.js, openToVisitors) and its rows stay out of a
//           preview's copy (B11). Always true when not every member reads
//           them; true when declared; a table with a ref to a private table
//           must declare it.
// @property {'delete'|'keep'} onOwnerDeleted   what erasing a person does to
//           their rows (B10). Declared on every table a cascade ref points at;
//           `delete` elsewhere unless declared.
// @property {Object<string, NormalizedColumn>} columns  the declared ones
// @property {string[][]} unique   each a list of column names (declared or
//           system), in the declared order; the lists sorted. On a table read
//           `owner`, each includes `owner_id`; on a shared one, none tells of
//           a row its writer cannot see.
// @property {string[][]} index    the same shape as `unique`
// @property {string} [was]        the table's name in the release before
// @property {string[]} [viaFunctions]  what people do only through a server
//           function, whatever `write` says: some of 'add', 'edit' and
//           'remove', in that order; present only when it takes something away
// @property {true} [anonymous]    nobody is recorded as who added a row: its
//           `owner_id` is null. Only on a table members write whose `add` is
//           left to functions; present only when declared
//
// @typedef {Object} NormalizedColumn
// @property {'text'|'int'|'number'|'bool'|'timestamp'|'date'|'json'|'ref'|'user'|'zone'} type
// @property {boolean} required
// @property {number} [maxLength]  text only, always present (10000 unless set)
// @property {'standard'|'natural'} [sort]  text only, always present:
//           `standard` is COLLATE "und-x-icu", `natural` "homeroom_natural"
// @property {string} [to]         ref only, always present: a declared table
// @property {'cascade'|'restrict'|'setNull'} [onDelete]  ref only, always
//           present: `cascade` from a table not every member reads (read
//           owner, admin or none), `restrict` from any other, unless set
// @property {number} [min]        int and number
// @property {number} [max]        int and number
// @property {Array<string|number>} [oneOf]  text, int and number; declared order
// @property {*} [default]         a value of the type: a JSON value for json,
//           'now' or an ISO 8601 time with its offset for timestamp,
//           'YYYY-MM-DD' for date; never on ref or user
// @property {string} [was]        the column's name in the release before
//
// @typedef {Object} NormalizedFunction
// @property {'members'|'admin'} call
// @property {Object<string, NormalizedParam>} input   by parameter name
// @property {Object<string, string[]>} [allow]  by table, what the function
//           may do there beyond what its caller may, on any row: some of
//           'read', 'add', 'edit' and 'remove', in that order; present only
//           when it lends something. Its SQL runs with its caller's rights.
//
// @typedef {Object} NormalizedRoom   what happens live on one row (rooms.js):
// @property {string} on           the table whose rows have this room, one each
// @property {string[]} act        who may take part: 'members' alone, or
//           'owner' and roles of the shared table, of those who see the row
// @property {number} ticksPerSecond   0 for a room with no clock
// @property {number} version      of its saved state, 1 unless set
// @property {boolean} view        it says what each person is sent
// @property {boolean} upgrade     it takes a state saved by a lower version
// @property {Object<string, NormalizedParam>} live   what a person sends often
//           and nobody saves
// @property {Object<string, {input, allow?}>} actions  as a function's
//
// @typedef {Object} NormalizedParam   a column's rules without `default`,
//           `sort`, `onDelete` and `was`:
// @property {string} type         as a column's
// @property {boolean} required
// @property {number} [maxLength]  text only, always present
// @property {string} [to]         ref only
// @property {number} [min]
// @property {number} [max]
// @property {Array<string|number>} [oneOf]
//
// @typedef {Object} NormalizedDrop
// @property {string[]} tables     sorted
// @property {Object<string, string[]>} columns  by the table's (new) name,
//           each list sorted; no empty list
//
// ─────────────────────────────── THE SOURCE FORM ────────────────────────────
//
// In dapp.json, beside today's keys:
//
//   "tables": { "<name>": {
//       "read": "...", "write": "...",          or "preset": "<shorthand>"
//       "private": true, "onOwnerDeleted": "keep", "was": "<old name>",
//       "viaFunctions": ["add"], "anonymous": true,
//       "columns": { "<name>": { "type": "...", ...rules } },
//       "unique": [["a", "b"]], "index": [["a", "created_at"]] } },
//   "functions": { "<name>": { "call": "members", "input": {
//       "<param>": { "type": "int", "required": true },
//       "<param>": "int",                       required, B6's shorthand
//       "<param>?": "int" },                  optional
//       "allow": { "<table>": ["read", "add"] } } },
//   "drop": { "tables": ["old"], "columns": { "items": ["note"] } }
//
// Shorthands (B3): public = anyone/members, members = members/members, owner
// = members/owner, private = owner/owner, admin = members/admin, hidden =
// none/none (only functions reach it), shared = rows shared with chosen
// people, with "roles", "join", "grants", "access" and "through"
// (sharing.js). Unknown keys are refused, not ignored, so a typo fails at
// once.

const crypto = require('crypto');
const sharing = require('./sharing');

const FORMAT_VERSION = 1;

const TYPES = Object.freeze(['text', 'int', 'number', 'bool', 'timestamp', 'date', 'json', 'ref', 'user', 'zone']);
const READ_RULES = Object.freeze(['anyone', 'members', 'owner', 'admin', 'none']);
const WRITE_RULES = Object.freeze(['members', 'owner', 'admin', 'none']);
const CALL_RULES = Object.freeze(['members', 'admin']);
const ON_DELETE = Object.freeze(['cascade', 'restrict', 'setNull']);
const ON_OWNER_DELETED = Object.freeze(['delete', 'keep']);
const SORTS = Object.freeze(['standard', 'natural']);

// B3's allowed pairs: whoever may change a row may also see it.
const ALLOWED_PAIRS = Object.freeze(new Map([
  ['anyone', new Set(['members', 'owner', 'admin', 'none'])],
  ['members', new Set(['members', 'owner', 'admin', 'none'])],
  ['owner', new Set(['owner', 'none'])],
  ['admin', new Set(['admin', 'none'])],
  ['none', new Set(['none'])],
]));

// The words an agent picks per table (B3, the v2 page's), as read / write.
const SHORTHANDS = Object.freeze(new Map([
  ['public', Object.freeze({ read: 'anyone', write: 'members' })],
  ['members', Object.freeze({ read: 'members', write: 'members' })],
  ['owner', Object.freeze({ read: 'members', write: 'owner' })],
  ['private', Object.freeze({ read: 'owner', write: 'owner' })],
  ['admin', Object.freeze({ read: 'members', write: 'admin' })],
  ['hidden', Object.freeze({ read: 'none', write: 'none' })],
]));

const PRESETS = Object.freeze([...SHORTHANDS.keys(), 'shared']);

// Every table has these (B3 `owner_id`); a declaration never lists them.
const SYSTEM_COLUMNS = Object.freeze(new Set(['id', 'owner_id', 'created_at', 'updated_at']));
// Postgres's own per-row columns: a table cannot have a column of these names.
const POSTGRES_SYSTEM_COLUMNS = Object.freeze(new Set(['tableoid', 'xmin', 'cmin', 'xmax', 'cmax', 'ctid', 'oid']));

// Tables whose rows not every member reads (B3): a ref from one never takes
// `restrict`, and defaults to `cascade`; the table is private (B11).
const NOT_EVERY_MEMBER_READS = Object.freeze(new Set(['owner', 'admin', 'none']));

const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const FUNCTION_NAME_RE = /^[a-z][A-Za-z0-9]{0,63}$/;
// A room's name and an action's: joined by a dot, they are how the database
// knows whose rights a call has (schema/model.js), so each is short.
const ROOM_NAME_RE = /^[a-z][A-Za-z0-9]{0,30}$/;
const PARAM_NAME_RE = /^[a-z][A-Za-z0-9_]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MIGRATION_PATH_RE = /^migrations\/[^/]+\.sql$/;

const DEFAULT_MAX_LENGTH = 10000;
const INT_LIMIT = Number.MAX_SAFE_INTEGER; // ±(2^53 − 1), the column's check (contract 4)

// Bounds that keep one declaration a reasonable thing to build and serve.
const LIMITS = Object.freeze({
  tables: 100,
  columns: 100,
  functions: 100,
  rooms: 20,
  actions: 30, // in one room
  ticksPerSecond: 20,
  params: 50,
  keys: 16, // unique keys, and indexes, per table
  keyColumns: 8,
  oneOf: 200,
  maxLength: 1000000,
});

// Which keys each place may hold; anything else is refused by name.
const TABLE_KEYS = new Set(['read', 'write', 'preset', 'private', 'onOwnerDeleted', 'was', 'viaFunctions', 'anonymous', 'columns', 'unique', 'index']);
const SHARED_TABLE_KEYS = new Set([...TABLE_KEYS, ...sharing.SHARED_KEYS]);
const COLUMN_KEYS_ALL = new Set(['type', 'required', 'was']);
const COLUMN_KEYS_BY_TYPE = new Map([
  ['text', new Set(['default', 'maxLength', 'sort', 'oneOf'])],
  ['int', new Set(['default', 'min', 'max', 'oneOf'])],
  ['number', new Set(['default', 'min', 'max', 'oneOf'])],
  ['bool', new Set(['default'])],
  ['timestamp', new Set(['default'])],
  ['date', new Set(['default'])],
  ['json', new Set(['default'])],
  ['ref', new Set(['to', 'onDelete'])],
  ['user', new Set()],
  ['zone', new Set(['default'])],
]);
// A function's parameter: a column's rules without default, sort, onDelete, was.
const PARAM_KEYS_ALL = new Set(['type', 'required']);
const PARAM_KEYS_BY_TYPE = new Map([
  ['text', new Set(['maxLength', 'oneOf'])],
  ['int', new Set(['min', 'max', 'oneOf'])],
  ['number', new Set(['min', 'max', 'oneOf'])],
  ['bool', new Set()],
  ['timestamp', new Set()],
  ['date', new Set()],
  ['json', new Set()],
  ['ref', new Set(['to'])],
  ['user', new Set()],
  ['zone', new Set()],
]);
const FUNCTION_KEYS = new Set(['call', 'input', 'allow']);
const ACTION_KEYS = new Set(['input', 'allow']);
const ROOM_KEYS = new Set(['on', 'act', 'ticksPerSecond', 'version', 'view', 'upgrade', 'tick', 'live', 'actions']);
const DROP_KEYS = new Set(['tables', 'columns']);
// What a function may be allowed on a table, and what a table may leave to
// functions (reading is the preset's: `hidden` is read by functions only).
const FUNCTION_RIGHTS = sharing.RIGHTS;
const CLOSABLE_RIGHTS = Object.freeze(FUNCTION_RIGHTS.filter((right) => right !== 'read'));

class DeclarationError extends Error {
  /** @param {{path: string, message: string}[]} errors */
  constructor(errors) {
    const list = errors.map((e) => e.message);
    super(list.length === 1
      ? `dapp.json's declarations are refused: ${list[0]}`
      : `dapp.json's declarations are refused (${list.length} problems): ${list.join('; ')}`);
    this.name = 'DeclarationError';
    this.code = 'declarations_refused';
    this.errors = errors;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const quote = (v) => JSON.stringify(v);
const charLength = (s) => [...s].length;
const sortedKeys = (obj) => Object.keys(obj).sort();
const oneOfWords = (list) => list.map(quote).join(', ');

// ── Canonical JSON and the hash ──────────────────────────────────────────

/**
 * The canonical JSON of a value: object keys sorted (by UTF-16 code units,
 * as JavaScript sorts), no whitespace, arrays in their order, numbers as
 * JSON.stringify writes them. What `decl` and releases.declarations_hash are
 * the SHA-256 of (UTF-8 bytes, hex).
 */
function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: a number must be finite');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    const parts = [];
    for (const key of sortedKeys(value)) {
      if (value[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`canonicalJson: cannot write a ${typeof value}`);
}

/** hex(SHA-256(canonical JSON)) of normalized declarations. */
function declarationsHash(normalized) {
  return crypto.createHash('sha256').update(canonicalJson(normalized), 'utf8').digest('hex');
}

function isDeclarationsHash(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

// ── Reading one declaration ──────────────────────────────────────────────

// Collects refusals as it reads, so an agent sees every problem at once.
class Reader {
  constructor() { this.errors = []; }

  fail(path, message) {
    this.errors.push({ path, message: `${path}: ${message}` });
    return null;
  }

  unknownKeys(path, obj, allowed, what) {
    for (const key of Object.keys(obj)) {
      if (!allowed.has(key)) {
        this.fail(`${path}.${key}`, `${quote(key)} is not a key ${what} may have (it may have ${[...allowed].map(quote).join(', ')})`);
      }
    }
  }

  word(path, value, words) {
    if (typeof value === 'string' && words.includes(value)) return value;
    return this.fail(path, `${quote(value)} is not one of ${oneOfWords(words)}`);
  }

  bool(path, value) {
    if (typeof value === 'boolean') return value;
    return this.fail(path, `${quote(value)} is not true or false`);
  }
}

function checkString(r, path, value) {
  if (typeof value !== 'string') return r.fail(path, `${quote(value)} is not a string`);
  if (value.includes('\u0000')) return r.fail(path, 'a string may not hold the character U+0000');
  return value;
}

function isIsoDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function isIsoTimestamp(s) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (!m || !isIsoDate(m[1])) return false;
  return Number(m[2]) < 24 && Number(m[3]) < 60 && (m[4] === undefined || Number(m[4]) < 60) && Number.isFinite(Date.parse(s));
}

const ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

// A value of a column's type and within its rules (a default, or an entry of oneOf).
function checkValue(r, path, type, value, rules = {}) {
  switch (type) {
    case 'text': {
      if (checkString(r, path, value) == null) return null;
      if (rules.maxLength != null && charLength(value) > rules.maxLength) {
        return r.fail(path, `${quote(value)} is longer than maxLength (${rules.maxLength})`);
      }
      return value;
    }
    case 'int':
      if (!Number.isSafeInteger(value)) return r.fail(path, `${quote(value)} is not a whole number between −(2^53−1) and 2^53−1`);
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return r.fail(path, `${quote(value)} is not a number`);
      break;
    case 'bool':
      if (typeof value !== 'boolean') return r.fail(path, `${quote(value)} is not true or false`);
      return value;
    case 'timestamp':
      if (value === 'now') return value;
      if (typeof value !== 'string' || !isIsoTimestamp(value)) {
        return r.fail(path, `${quote(value)} is not "now" or an ISO 8601 time with its offset (2026-12-09T10:00:00Z)`);
      }
      return value;
    case 'date':
      if (typeof value !== 'string' || !isIsoDate(value)) return r.fail(path, `${quote(value)} is not a date written YYYY-MM-DD`);
      return value;
    case 'json':
      return checkJsonValue(r, path, value) ? value : null;
    case 'zone':
      if (checkString(r, path, value) == null) return null;
      if (!ZONE_RE.test(value)) return r.fail(path, `${quote(value)} is not a time-zone name (Europe/Paris, UTC)`);
      return value;
    default:
      return r.fail(path, `a ${type} column takes no value here`);
  }
  if (rules.min != null && value < rules.min) return r.fail(path, `${value} is below min (${rules.min})`);
  if (rules.max != null && value > rules.max) return r.fail(path, `${value} is above max (${rules.max})`);
  return value;
}

function checkJsonValue(r, path, value) {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') return checkString(r, path, value) != null;
  if (typeof value === 'number') return Number.isFinite(value) || !!r.fail(path, 'a JSON number must be finite');
  if (Array.isArray(value)) return value.every((v, i) => checkJsonValue(r, `${path}[${i}]`, v));
  if (isObject(value)) {
    return Object.keys(value).every((k) => (k.includes('\u0000') ? !!r.fail(path, 'a key may not hold U+0000') : checkJsonValue(r, `${path}.${k}`, value[k])));
  }
  return !!r.fail(path, `${quote(value)} is not a JSON value`);
}

// The rules a column and a parameter share: maxLength, min, max, oneOf, to.
function readRules(r, path, src, type, out) {
  if (type === 'text') {
    if (has(src, 'maxLength')) {
      const n = src.maxLength;
      if (Number.isInteger(n) && n >= 1 && n <= LIMITS.maxLength) out.maxLength = n;
      else r.fail(`${path}.maxLength`, `${quote(n)} is not a whole number from 1 to ${LIMITS.maxLength}`);
    } else {
      out.maxLength = DEFAULT_MAX_LENGTH;
    }
  }
  if (type === 'int' || type === 'number') {
    for (const key of ['min', 'max']) {
      if (!has(src, key)) continue;
      const v = checkValue(r, `${path}.${key}`, type, src[key]);
      if (v != null) out[key] = v;
    }
    if (out.min != null && out.max != null && out.min > out.max) r.fail(`${path}.min`, `min (${out.min}) is above max (${out.max})`);
  }
  if (has(src, 'oneOf')) {
    const list = src.oneOf;
    if (!Array.isArray(list) || list.length === 0 || list.length > LIMITS.oneOf) {
      r.fail(`${path}.oneOf`, `must be a list of 1 to ${LIMITS.oneOf} values`);
    } else {
      const seen = new Set();
      const values = [];
      list.forEach((v, i) => {
        const ok = checkValue(r, `${path}.oneOf[${i}]`, type, v, out);
        if (ok == null) return;
        if (seen.has(v)) { r.fail(`${path}.oneOf[${i}]`, `${quote(v)} is listed twice`); return; }
        seen.add(v);
        values.push(v);
      });
      if (values.length === list.length) out.oneOf = values;
    }
  }
  if (type === 'ref') {
    if (!has(src, 'to')) r.fail(`${path}.to`, 'a ref names the table it points at ("to": "<table>")');
    else if (typeof src.to !== 'string' || !NAME_RE.test(src.to)) r.fail(`${path}.to`, `${quote(src.to)} is not a table name`);
    else out.to = src.to;
  }
}

function readType(r, path, src) {
  if (!has(src, 'type')) return r.fail(`${path}.type`, `a type is required (one of ${oneOfWords(TYPES)})`);
  return r.word(`${path}.type`, src.type, TYPES);
}

function readColumn(r, path, name, src) {
  if (!NAME_RE.test(name)) {
    r.fail(path, `${quote(name)} is not a column name (lowercase letters, digits and _, starting with a letter, at most 63)`);
  } else if (SYSTEM_COLUMNS.has(name)) {
    r.fail(path, `${quote(name)} is a column every table already has; do not declare it`);
  } else if (POSTGRES_SYSTEM_COLUMNS.has(name)) {
    r.fail(path, `${quote(name)} is a name Postgres keeps for itself`);
  }
  if (!isObject(src)) return r.fail(path, 'a column is an object with at least a "type"');
  const type = readType(r, path, src);
  if (type == null) return null;
  const allowed = new Set([...COLUMN_KEYS_ALL, ...COLUMN_KEYS_BY_TYPE.get(type)]);
  for (const key of Object.keys(src)) {
    if (allowed.has(key)) continue;
    const owners = TYPES.filter((t) => COLUMN_KEYS_BY_TYPE.get(t).has(key));
    r.fail(`${path}.${key}`, owners.length
      ? `${quote(key)} does not apply to a ${type} column (only to ${owners.join(', ')})`
      : `${quote(key)} is not a key a column may have`);
  }
  const out = { type, required: false };
  if (has(src, 'required')) out.required = r.bool(`${path}.required`, src.required) ?? false;
  readRules(r, path, src, type, out);
  if (type === 'text') out.sort = has(src, 'sort') ? (r.word(`${path}.sort`, src.sort, SORTS) ?? 'standard') : 'standard';
  if (type === 'ref' && has(src, 'onDelete')) {
    const v = r.word(`${path}.onDelete`, src.onDelete, ON_DELETE);
    if (v) out.onDelete = v;
  }
  if (has(src, 'default')) {
    if (src.default === null) r.fail(`${path}.default`, 'leave "default" out for no default');
    else {
      const v = checkValue(r, `${path}.default`, type, src.default, out);
      if (v != null) {
        if (out.oneOf && !out.oneOf.includes(v)) r.fail(`${path}.default`, `${quote(v)} is not one of oneOf`);
        else out.default = v;
      }
    }
  }
  if (has(src, 'was')) {
    const w = src.was;
    if (typeof w !== 'string' || !NAME_RE.test(w)) r.fail(`${path}.was`, `${quote(w)} is not a column name`);
    else if (w === name) r.fail(`${path}.was`, 'names the column itself');
    else if (SYSTEM_COLUMNS.has(w)) r.fail(`${path}.was`, `${quote(w)} is a system column`);
    else out.was = w;
  }
  return out;
}

function readKeyLists(r, path, src, columns, what) {
  if (src === undefined) return [];
  if (!Array.isArray(src) || src.length > LIMITS.keys) {
    r.fail(path, `${what} is a list of at most ${LIMITS.keys} lists of column names`);
    return [];
  }
  const out = [];
  const seen = new Set();
  src.forEach((entry, i) => {
    const p = `${path}[${i}]`;
    if (!Array.isArray(entry) || entry.length === 0 || entry.length > LIMITS.keyColumns) {
      r.fail(p, `each entry is a list of 1 to ${LIMITS.keyColumns} column names`);
      return;
    }
    const names = new Set();
    let ok = true;
    entry.forEach((col, j) => {
      if (typeof col !== 'string' || (!has(columns, col) && !SYSTEM_COLUMNS.has(col))) {
        ok = false;
        r.fail(`${p}[${j}]`, `${quote(col)} is not a declared column or one of ${[...SYSTEM_COLUMNS].join(', ')}`);
      } else if (names.has(col)) {
        ok = false;
        r.fail(`${p}[${j}]`, `${quote(col)} is listed twice`);
      } else names.add(col);
    });
    if (!ok) return;
    const key = JSON.stringify(entry);
    if (seen.has(key)) { r.fail(p, `${key} is listed twice`); return; }
    seen.add(key);
    out.push([...entry]);
  });
  return out.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0));
}

/** A list of rights, in their own order; null when refused. */
function readRights(r, path, src, rights) {
  if (!Array.isArray(src)) return r.fail(path, `is a list of ${oneOfWords(rights)}`);
  let ok = true;
  src.forEach((right, i) => {
    if (!rights.includes(right)) { ok = false; r.fail(`${path}[${i}]`, `${quote(right)} is not one of ${oneOfWords(rights)}`); }
    else if (src.indexOf(right) !== i) { ok = false; r.fail(`${path}[${i}]`, `${quote(right)} is listed twice`); }
  });
  return ok ? rights.filter((right) => src.includes(right)) : null;
}

function readTable(r, path, name, src) {
  const shared = isObject(src) && src.preset === 'shared';
  if (!NAME_RE.test(name)) {
    r.fail(path, `${quote(name)} is not a table name (lowercase letters, digits and _, starting with a letter, at most 63)`);
  }
  if (!isObject(src)) return r.fail(path, 'a table is an object with its rules and columns');
  if (shared) r.unknownKeys(path, src, SHARED_TABLE_KEYS, 'a shared table');
  else {
    for (const key of sharing.SHARED_KEYS) if (has(src, key)) r.fail(`${path}.${key}`, `${quote(key)} is only for a table with "preset": "shared"`);
    r.unknownKeys(path, Object.fromEntries(Object.entries(src).filter(([key]) => !sharing.SHARED_KEYS.includes(key))), TABLE_KEYS, 'a table');
  }
  let read = null;
  let write = null;
  if (has(src, 'preset')) {
    if (has(src, 'read') || has(src, 'write')) {
      r.fail(`${path}.preset`, 'give either "preset" or "read" and "write", not both');
    }
    const p = src.preset;
    if (shared) { read = 'shared'; write = 'shared'; } // Who may do what is read once every table is (sharing.js).
    else if (typeof p === 'string' && SHORTHANDS.has(p)) ({ read, write } = SHORTHANDS.get(p));
    else r.fail(`${path}.preset`, `${quote(p)} is not one of ${oneOfWords(PRESETS)}`);
  } else if (!has(src, 'read') || !has(src, 'write')) {
    r.fail(path, `a table says who reads and who writes it: "read" and "write", or a "preset" (${oneOfWords(PRESETS)})`);
  } else {
    read = r.word(`${path}.read`, src.read, READ_RULES);
    write = r.word(`${path}.write`, src.write, WRITE_RULES);
    if (read && write && !ALLOWED_PAIRS.get(read).has(write)) {
      r.fail(path, `read ${quote(read)} with write ${quote(write)} is not an allowed pair: whoever may change a row must also be able to read it (with read ${quote(read)}, write is one of ${oneOfWords([...ALLOWED_PAIRS.get(read)])})`);
      write = null;
    }
  }

  const columns = {};
  if (has(src, 'columns')) {
    if (!isObject(src.columns)) r.fail(`${path}.columns`, 'is an object of columns by name');
    else {
      const names = Object.keys(src.columns);
      if (names.length > LIMITS.columns) r.fail(`${path}.columns`, `a table has at most ${LIMITS.columns} columns`);
      for (const col of names) {
        const c = readColumn(r, `${path}.columns.${col}`, col, src.columns[col]);
        if (c) columns[col] = c;
      }
      const was = new Map();
      for (const col of sortedKeys(columns)) {
        const w = columns[col].was;
        if (w == null) continue;
        if (has(columns, w)) r.fail(`${path}.columns.${col}.was`, `${quote(w)} is still declared; a renamed column is declared once, under its new name`);
        else if (was.has(w)) r.fail(`${path}.columns.${col}.was`, `${quote(w)} is also the "was" of ${quote(was.get(w))}`);
        else was.set(w, col);
      }
    }
  }

  const out = { read, write, private: false, onOwnerDeleted: 'delete', columns: {}, unique: [], index: [] };
  if (has(src, 'private')) {
    const p = r.bool(`${path}.private`, src.private);
    if (p != null) out.private = p;
  }
  if (read && NOT_EVERY_MEMBER_READS.has(read)) {
    if (has(src, 'private') && src.private === false) {
      r.fail(`${path}.private`, `a table read by ${quote(read)} is always private: a preview's unvoted functions would read its rows`);
    }
    out.private = true;
  }
  if (has(src, 'onOwnerDeleted')) {
    const v = r.word(`${path}.onOwnerDeleted`, src.onOwnerDeleted, ON_OWNER_DELETED);
    if (v) out.onOwnerDeleted = v;
  }
  if (has(src, 'was')) {
    const w = src.was;
    if (typeof w !== 'string' || !NAME_RE.test(w)) r.fail(`${path}.was`, `${quote(w)} is not a table name`);
    else if (w === name) r.fail(`${path}.was`, 'names the table itself');
    else out.was = w;
  }
  if (has(src, 'viaFunctions')) {
    const closed = readRights(r, `${path}.viaFunctions`, src.viaFunctions, CLOSABLE_RIGHTS);
    // Nobody changes the rows of a `none` table directly as it is.
    if (closed?.length && write !== 'none') out.viaFunctions = closed;
  }
  if (has(src, 'anonymous') && r.bool(`${path}.anonymous`, src.anonymous)) {
    // Under any other rule whose row it is decides what somebody may do.
    if (write && write !== 'members') r.fail(`${path}.anonymous`, 'is only for a table with the members preset: under the others a row belongs to somebody');
    else if (write && !out.viaFunctions?.includes('add')) r.fail(`${path}.anonymous`, 'is only for a table whose rows a server function adds: put "add" in its "viaFunctions"');
    else out.anonymous = true;
  }
  for (const col of sortedKeys(columns)) out.columns[col] = sortObject(columns[col]);
  out.unique = readKeyLists(r, `${path}.unique`, src.unique, columns, 'unique');
  out.index = readKeyLists(r, `${path}.index`, src.index, columns, 'index');
  if (out.anonymous && [...out.unique, ...out.index].some((key) => key.includes('owner_id'))) {
    r.fail(`${path}.anonymous`, 'its rows have no "owner_id", so "unique" and "index" cannot use it');
  }
  if (read === 'owner') {
    for (const key of out.unique) {
      if (!key.includes('owner_id')) {
        r.fail(`${path}.unique`, `${JSON.stringify(key)} must include "owner_id": on a table only a row's owner reads, a duplicate's refusal would tell one person another's value`);
      }
    }
  }
  return { table: out, declaredOnOwnerDeleted: has(src, 'onOwnerDeleted') };
}

function readParam(r, path, rawName, src) {
  let name = rawName;
  let required = null;
  let spec = src;
  if (typeof src === 'string') {
    // B6's shorthand: "shiftId": "int" is required, "shiftId?": "int" optional.
    if (name.endsWith('?')) { name = name.slice(0, -1); required = false; } else required = true;
    spec = { type: src };
  } else if (name.endsWith('?')) {
    r.fail(path, `the "?" ending is for the short form ("${name}": "int"); in the object form, say "required": false`);
    name = name.slice(0, -1);
  }
  if (!PARAM_NAME_RE.test(name)) r.fail(path, `${quote(name)} is not a parameter name (a letter, then letters, digits or _, at most 64)`);
  if (!isObject(spec)) return { name, param: r.fail(path, 'a parameter is a type ("int") or an object with a "type"') };
  const type = readType(r, path, spec);
  if (type == null) return { name, param: null };
  const allowed = new Set([...PARAM_KEYS_ALL, ...PARAM_KEYS_BY_TYPE.get(type)]);
  for (const key of Object.keys(spec)) {
    if (!allowed.has(key)) r.fail(`${path}.${key}`, `${quote(key)} is not a key a ${type} parameter may have`);
  }
  const out = { type, required: required ?? false };
  if (required == null && has(spec, 'required')) out.required = r.bool(`${path}.required`, spec.required) ?? false;
  readRules(r, path, spec, type, out);
  return { name, param: sortObject(out) };
}

function readFunction(r, path, name, src) {
  if (!FUNCTION_NAME_RE.test(name)) {
    r.fail(path, `${quote(name)} is not a function name (a lowercase letter, then letters and digits, at most 64)`);
  }
  if (!isObject(src)) return r.fail(path, 'a function is an object ({ "call": "members", "input": { … } })');
  r.unknownKeys(path, src, FUNCTION_KEYS, 'a function');
  const out = { call: 'members', input: {} };
  if (has(src, 'call')) out.call = r.word(`${path}.call`, src.call, CALL_RULES) ?? 'members';
  readInputAndAllow(r, path, src, out);
  return out;
}

function readParams(r, path, src) {
  const input = {};
  if (!isObject(src)) { r.fail(path, 'is an object of parameters by name'); return input; }
  const names = Object.keys(src);
  if (names.length > LIMITS.params) r.fail(path, `has at most ${LIMITS.params} parameters`);
  for (const raw of names) {
    const { name: p, param } = readParam(r, `${path}.${raw}`, raw, src[raw]);
    if (!param) continue;
    if (has(input, p)) r.fail(`${path}.${raw}`, `the parameter ${quote(p)} is declared twice`);
    else input[p] = param;
  }
  return sortObject(input);
}

// What a function and a room's action both say: their input, and what they may do beyond their caller.
function readInputAndAllow(r, path, src, out) {
  if (has(src, 'input')) out.input = readParams(r, `${path}.input`, src.input);
  if (!has(src, 'allow')) return;
  if (!isObject(src.allow)) { r.fail(`${path}.allow`, `is an object of tables, each with a list of ${oneOfWords(FUNCTION_RIGHTS)}`); return; }
  const allow = {};
  for (const t of sortedKeys(src.allow)) {
    const rights = readRights(r, `${path}.allow.${t}`, src.allow[t], FUNCTION_RIGHTS);
    if (rights?.length) allow[t] = rights;
  }
  if (Object.keys(allow).length) out.allow = allow;
}

function readRoom(r, path, name, src) {
  const named = (what, value) => {
    if (!ROOM_NAME_RE.test(value)) r.fail(path, `${quote(value)} is not ${what} name (a lowercase letter, then letters and digits, at most 31)`);
  };
  named('a room', name);
  if (!isObject(src)) return r.fail(path, 'a room is an object ({ "on": "<table>", … })');
  r.unknownKeys(path, src, ROOM_KEYS, 'a room');
  const out = { act: null, actions: {}, live: {}, on: null, ticksPerSecond: 0, upgrade: src.upgrade === true, version: 1, view: src.view === true };
  if (typeof src.on !== 'string') r.fail(`${path}.on`, 'names the table whose rows have this room, one each');
  else out.on = src.on;
  if (has(src, 'ticksPerSecond')) {
    const n = src.ticksPerSecond;
    if (Number.isInteger(n) && n >= 1 && n <= LIMITS.ticksPerSecond) out.ticksPerSecond = n;
    else r.fail(`${path}.ticksPerSecond`, `${quote(n)} is not a whole number from 1 to ${LIMITS.ticksPerSecond}, the most a room may have`);
  }
  if ((src.tick === true) !== has(src, 'ticksPerSecond')) r.fail(path, 'needs both tick and ticksPerSecond, or neither');
  if (has(src, 'version')) {
    if (Number.isInteger(src.version) && src.version >= 1 && src.version <= 1000000) out.version = src.version;
    else r.fail(`${path}.version`, `${quote(src.version)} is not a whole number from 1`);
  }
  if (out.version > 1 && !out.upgrade) r.fail(`${path}.version`, `${out.version} needs upgrade(old), which turns a state saved by an earlier version into today's`);
  if (has(src, 'act')) {
    if (Array.isArray(src.act) && src.act.length && src.act.every((w) => typeof w === 'string')) out.act = [...new Set(src.act)];
    else r.fail(`${path}.act`, 'is a list of who may take part, such as ["owner", "editor"]; leave it out for the usual people');
  }
  if (has(src, 'live')) out.live = readParams(r, `${path}.live`, src.live);
  if (has(src, 'actions')) {
    if (!isObject(src.actions)) r.fail(`${path}.actions`, 'is an object of actions by name');
    else {
      const names = sortedKeys(src.actions);
      if (names.length > LIMITS.actions) r.fail(`${path}.actions`, `a room has at most ${LIMITS.actions} actions`);
      for (const action of names) {
        const at = `${path}.actions.${action}`;
        named('an action', action);
        if (!isObject(src.actions[action])) { r.fail(at, 'an action is an object ({ "input": { … } })'); continue; }
        r.unknownKeys(at, src.actions[action], ACTION_KEYS, 'an action');
        out.actions[action] = { input: {} };
        readInputAndAllow(r, at, src.actions[action], out.actions[action]);
      }
    }
  }
  return out;
}

/** The shared table's own row a row belongs to: { root, roles }, or null when its table is not shared. */
function sharedBy(tables, table) {
  if (!sharing.isShared(table)) return null;
  const root = table.shared && has(tables, table.shared.table) ? tables[table.shared.table] : null;
  return root?.shared ? { roles: root.shared.roles } : { roles: [] };
}

// A room's `on` and `act`, once the tables are read; `act` is written out.
function settleRoom(r, path, room, tables) {
  if (room.on == null) return;
  const table = has(tables, room.on) ? tables[room.on] : null;
  if (!table || sharing.isPeople(table)) { r.fail(`${path}.on`, `${quote(room.on)} is not a declared table`); return; }
  if (table.read === 'none') r.fail(`${path}.on`, `nobody sees the rows of ${quote(room.on)}, so nobody could join`);
  const shared = sharedBy(tables, table);
  const roles = shared ? shared.roles : [];
  const known = ['owner', ...(shared ? ['people', ...roles] : []), 'members'];
  for (const who of room.act || []) if (!known.includes(who)) r.fail(`${path}.act`, `${quote(who)} is not one of ${oneOfWords(known)}`);
  let act = room.act;
  if (!act) {
    // Whoever may add to a list that follows this row; else who edits what is on it.
    const adders = shared ? Object.values(tables).filter((t) => t.shared?.through && !t.shared.people && t.access
      && t.shared.table === table.shared?.table).flatMap((t) => t.access.add.any) : [];
    act = !shared ? ['members'] : adders.length ? adders : roles.includes('editor') ? ['owner', 'editor'] : ['people'];
  }
  if (act.includes('people')) act = ['owner', ...roles, ...act];
  room.act = act.includes('members') ? ['members'] : ['owner', ...roles].filter((w) => act.includes(w));
}

function sortObject(obj) {
  const out = {};
  for (const key of sortedKeys(obj)) out[key] = obj[key];
  return out;
}

function readNameList(r, path, list, what) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { r.fail(path, `is a list of ${what} names`); return []; }
  const out = new Set();
  list.forEach((n, i) => {
    if (typeof n !== 'string' || !NAME_RE.test(n)) r.fail(`${path}[${i}]`, `${quote(n)} is not a ${what} name`);
    else if (out.has(n)) r.fail(`${path}[${i}]`, `${quote(n)} is listed twice`);
    else out.add(n);
  });
  return [...out].sort();
}

function readDrop(r, src, tables) {
  const out = { tables: [], columns: {} };
  if (src === undefined) return out;
  if (!isObject(src)) { r.fail('drop', 'is an object: { "tables": [...], "columns": { "<table>": [...] } }'); return out; }
  r.unknownKeys('drop', src, DROP_KEYS, '"drop"');
  const wasOf = new Map();
  for (const t of Object.keys(tables)) if (tables[t].was) wasOf.set(tables[t].was, t);
  for (const t of readNameList(r, 'drop.tables', src.tables, 'table')) {
    if (has(tables, t)) r.fail('drop.tables', `${quote(t)} is still declared; a dropped table is gone from "tables"`);
    else if (wasOf.has(t)) r.fail('drop.tables', `${quote(t)} is the "was" of ${quote(wasOf.get(t))}: it is renamed, not dropped`);
    else out.tables.push(t);
  }
  if (src.columns !== undefined) {
    if (!isObject(src.columns)) r.fail('drop.columns', 'is an object of column lists by table name');
    else {
      for (const t of sortedKeys(src.columns)) {
        const path = `drop.columns.${t}`;
        if (!has(tables, t)) {
          r.fail(path, `${quote(t)} is not a declared table (name the table as it is declared now; a dropped table's columns go with it)`);
          continue;
        }
        const cols = tables[t].columns;
        const colWas = new Map(Object.keys(cols).filter((c) => cols[c].was).map((c) => [cols[c].was, c]));
        const kept = [];
        for (const c of readNameList(r, path, src.columns[t], 'column')) {
          if (SYSTEM_COLUMNS.has(c)) r.fail(path, `${quote(c)} is a column every table has; it cannot be dropped`);
          else if (has(cols, c)) r.fail(path, `${quote(c)} is still declared in ${quote(t)}; a dropped column is gone from "columns"`);
          else if (colWas.has(c)) r.fail(path, `${quote(c)} is the "was" of ${quote(colWas.get(c))}: it is renamed, not dropped`);
          else kept.push(c);
        }
        if (kept.length) out.columns[t] = kept;
      }
    }
  }
  return out;
}

const everyMemberReads = (table) => (sharing.isShared(table)
  ? !!table.access && sharing.covers(table.access.read.any, 'members')
  : table.read == null || !NOT_EVERY_MEMBER_READS.has(table.read));

// The checks that read across tables: what a ref points at, private tables,
// onDelete, onOwnerDeleted (B3, B10, B11).
function crossTable(r, tables, declaredOnOwnerDeleted, functions, rooms) {
  const wasOf = new Map();
  for (const t of sortedKeys(tables)) {
    const w = tables[t].was;
    if (w == null) continue;
    if (has(tables, w)) r.fail(`tables.${t}.was`, `${quote(w)} is still declared; a renamed table is declared once, under its new name`);
    else if (wasOf.has(w)) r.fail(`tables.${t}.was`, `${quote(w)} is also the "was" of ${quote(wasOf.get(w))}`);
    else wasOf.set(w, t);
  }
  const cascadeTargets = new Map();
  for (const t of sortedKeys(tables)) {
    const table = tables[t];
    for (const c of sortedKeys(table.columns)) {
      const col = table.columns[c];
      if (col.type !== 'ref' || col.to == null) continue;
      const path = `tables.${t}.columns.${c}`;
      // Own keys only: a table named after an Object method is not declared.
      const target = has(tables, col.to) ? tables[col.to] : null;
      if (!target) {
        r.fail(`${path}.to`, `${quote(col.to)} is not a declared table`);
        continue;
      }
      const hidden = !everyMemberReads(table);
      if (col.onDelete == null) col.onDelete = hidden ? 'cascade' : 'restrict';
      if (hidden && col.onDelete === 'restrict') {
        r.fail(`${path}.onDelete`, `a ref from a table not every member reads (read ${quote(table.read)}) takes "cascade" or "setNull", never "restrict": its refusal would tell the deleter that a row they cannot see exists`);
      }
      if (col.onDelete === 'setNull' && col.required) {
        r.fail(`${path}.onDelete`, '"setNull" needs an optional ref: on a required one the parent\'s delete could never succeed');
      }
      if (target.private && !table.private) {
        r.fail(`tables.${t}.private`, `${quote(t)} refers to the private table ${quote(col.to)} (${path}), so it must be private too ("private": true): a preview empties a private table with everything that refers to it`);
      }
      // A table whose sharing is refused already says nothing more here.
      const settled = !sharing.isShared(table) || table.shared;
      if (col.onDelete === 'cascade' && settled && !cascadeTargets.has(col.to)) cascadeTargets.set(col.to, path);
      table.columns[c] = sortObject(col);
    }
  }
  for (const [t, from] of cascadeTargets) {
    // A shared row goes with its owner's account, and everything on it with it.
    if (!declaredOnOwnerDeleted.get(t) && !(sharing.isShared(tables[t]) && !tables[t].shared?.through)) {
      r.fail(`tables.${t}.onOwnerDeleted`, `${from} deletes its rows with a row of ${quote(t)}, so ${quote(t)} must say what erasing a person does to their rows: "onOwnerDeleted": "keep" (usual for a shared parent: their rows stay, with no owner) or "delete" (others' rows hanging off them go too)`);
    }
  }
  const checkInput = (path, input) => {
    for (const p of sortedKeys(input)) {
      const param = input[p];
      if (param.type === 'ref' && param.to != null && !has(tables, param.to)) {
        r.fail(`${path}.${p}.to`, `${quote(param.to)} is not a declared table`);
      }
    }
  };
  const checkCall = (path, call) => {
    checkInput(`${path}.input`, call.input);
    for (const [t, rights] of Object.entries(call.allow || {})) checkAllowed(r, `${path}.allow.${t}`, call, has(tables, t) ? tables[t] : null, t, rights);
  };
  for (const f of sortedKeys(functions)) checkCall(`functions.${f}`, functions[f]);
  for (const name of sortedKeys(rooms)) {
    const path = `rooms.${name}`;
    settleRoom(r, path, rooms[name], tables);
    checkInput(`${path}.live`, rooms[name].live);
    for (const [action, call] of Object.entries(rooms[name].actions)) checkCall(`${path}.actions.${action}`, call);
  }
}

// A function changes only rows it can read, so one that is lent a change of
// rows its caller may not see says `read` too: without it the change would
// find no row, and say nothing.
function checkAllowed(r, path, fn, table, name, rights) {
  if (!table) { r.fail(path, `${quote(name)} is not a declared table`); return; }
  if (rights.includes('read')) return;
  const seenByAll = new Set(['anyone', 'members', ...(fn.call === 'admin' ? ['admin'] : [])]);
  const seen = seenByAll.has(table.read) || !!table.access?.read.any.includes('members');
  const unseen = table.read === 'none' ? CLOSABLE_RIGHTS : seen ? [] : ['edit', 'remove'];
  const blind = rights.filter((right) => unseen.includes(right));
  if (blind.length) {
    r.fail(path, `needs "read" too, to ${blind.join(' and ')} rows of ${quote(name)} that whoever calls it may not see: ${JSON.stringify(['read', ...rights])}`);
  }
}

/**
 * Whether a dapp.json object declares a backend at all (any of tables,
 * functions, drop).
 */
function hasDeclarations(manifest) {
  return isObject(manifest) && (has(manifest, 'tables') || has(manifest, 'functions') || has(manifest, 'drop'));
}

/**
 * Read dapp.json's `tables`, `functions` and `drop` (the rest of the object
 * is not looked at) into the normalized declarations. Never throws:
 * `{ ok: true, declarations }` or `{ ok: false, errors: [{ path, message }] }`,
 * every problem listed, each message whole (it names its place).
 */
function checkDeclarations(manifest) {
  const r = new Reader();
  if (!isObject(manifest)) {
    r.fail('dapp.json', 'is not a JSON object');
    return { ok: false, errors: r.errors };
  }
  const tables = {};
  const declaredOnOwnerDeleted = new Map();
  const shared = new Map();
  if (has(manifest, 'tables')) {
    if (!isObject(manifest.tables)) r.fail('tables', 'is an object of tables by name');
    else {
      const names = Object.keys(manifest.tables);
      if (names.length > LIMITS.tables) r.fail('tables', `an app declares at most ${LIMITS.tables} tables`);
      for (const name of names) {
        const got = readTable(r, `tables.${name}`, name, manifest.tables[name]);
        if (!got) continue;
        tables[name] = got.table;
        if (got.table.read === 'shared') shared.set(name, manifest.tables[name]);
        declaredOnOwnerDeleted.set(name, got.declaredOnOwnerDeleted);
      }
    }
  }
  const functions = {};
  if (has(manifest, 'functions')) {
    if (!isObject(manifest.functions)) r.fail('functions', 'is an object of functions by name');
    else {
      const names = Object.keys(manifest.functions);
      if (names.length > LIMITS.functions) r.fail('functions', `an app declares at most ${LIMITS.functions} functions`);
      for (const name of names) {
        const f = readFunction(r, `functions.${name}`, name, manifest.functions[name]);
        if (f) functions[name] = f;
      }
    }
  }
  const rooms = {};
  if (has(manifest, 'rooms')) {
    if (!isObject(manifest.rooms)) r.fail('rooms', 'is an object of rooms by name');
    else {
      const names = Object.keys(manifest.rooms);
      if (names.length > LIMITS.rooms) r.fail('rooms', `an app declares at most ${LIMITS.rooms} rooms`);
      for (const name of names) {
        const room = readRoom(r, `rooms.${name}`, name, manifest.rooms[name]);
        if (room) rooms[name] = room;
      }
    }
  }
  if (shared.size) sharing.resolve(r, tables, shared);
  crossTable(r, tables, declaredOnOwnerDeleted, functions, rooms);
  const drop = readDrop(r, manifest.drop, tables);
  if (r.errors.length) return { ok: false, errors: r.errors };
  const declarations = {
    drop: { columns: sortObject(drop.columns), tables: drop.tables },
    functions: sortObject(functions),
    ...(Object.keys(rooms).length ? { rooms: sortObject(rooms) } : {}),
    tables: {},
    v: FORMAT_VERSION,
  };
  for (const t of sortedKeys(tables)) declarations.tables[t] = sortObject(tables[t]);
  return { ok: true, declarations };
}

/** checkDeclarations, throwing a DeclarationError (`.errors`) when refused. */
function normalizeDeclarations(manifest) {
  const got = checkDeclarations(manifest);
  if (!got.ok) throw new DeclarationError(got.errors);
  return got.declarations;
}

/** The empty declarations: a new-framework app with no backend. */
function emptyDeclarations() {
  return { drop: { columns: {}, tables: [] }, functions: {}, tables: {}, v: FORMAT_VERSION };
}

// ── Who may do what (B3), for comparing two rules ────────────────────────
//
// An audience is who is asking, against one row: a guest, a signed-in
// person who has not joined, a member who does not own the row, the row's
// owner (a member), and an admin who does not own it. A rule is narrower
// only if, for every audience and every action, it allows nothing the old
// one did not (the third review); anything else opens it wider.

const AUDIENCES = Object.freeze(['guest', 'signed_in', 'member', 'owner', 'admin']);
const TABLE_ACTIONS = Object.freeze(['read', 'create', 'update', 'delete']);
const FUNCTION_AUDIENCES = Object.freeze(['guest', 'signed_in', 'member', 'admin']);

const READERS = new Map([
  ['anyone', AUDIENCES],
  ['members', ['member', 'owner', 'admin']],
  ['owner', ['owner']],
  ['admin', ['admin']],
  ['none', []],
]);
const MEMBERS = ['member', 'owner', 'admin'];

/** Map of action → Set of audiences a table's read/write pair lets act on a row. */
function tableAccess(read, write) {
  const by = (members, owner, admin) => ({ members, owner, admin, none: [] })[write];
  const memberReads = read === 'anyone' || read === 'members';
  return new Map([
    ['read', new Set(READERS.get(read))],
    // Creating: any member under members and owner (the row is then theirs).
    ['create', new Set(by(MEMBERS, MEMBERS, ['admin']))],
    ['update', new Set(by(MEMBERS, ['owner'], ['admin']))],
    // An admin may delete, not edit, another's row in an owner-write table
    // that members can read (B3).
    ['delete', new Set(by(MEMBERS, memberReads ? ['owner', 'admin'] : ['owner'], ['admin']))],
  ]);
}

const ACTION_OF = new Map([['add', 'create'], ['edit', 'update'], ['remove', 'delete']]);

/** tableAccess, less what the table leaves to functions. */
function directAccess(table) {
  const access = tableAccess(table.read, table.write);
  for (const right of table.viaFunctions || []) access.set(ACTION_OF.get(right), new Set());
  return access;
}

/** Map of 'call' → Set of audiences a function's `call` lets call it (B6). */
function functionAccess(call) {
  return new Map([['call', new Set(call === 'members' ? ['member', 'admin'] : ['admin'])]]);
}

/** What `after` allows that `before` did not: [{ audience, action }]. */
function widened(before, after) {
  const out = [];
  for (const [action, who] of after) {
    for (const audience of who) if (!before.get(action).has(audience)) out.push({ audience, action });
  }
  return out;
}

const AUDIENCE_WORDS = new Map([
  ['guest', 'guests'], ['signed_in', 'signed-in people who have not joined'], ['member', 'members'],
  ['owner', "a row's owner"], ['admin', 'admins'],
]);
function widenedWords(list) {
  return list.map(({ audience, action }) => `${AUDIENCE_WORDS.get(audience)} may ${action}`).join(', ');
}

// ── Comparing two releases' declarations ─────────────────────────────────

const INT_TO_NUMBER = (from, to) => from === 'int' && to === 'number';

/**
 * Compare a release's normalized declarations (`base`, null for an app's
 * first release) with the next one's (B8, A4). Pure; never throws.
 *
 *   ok         no refusals
 *   refusals   [{ path, message }]: the build refuses the change: a table or
 *              column gone and not under `drop`, a `was` that names nothing
 *              the base has, a type change other than int → number
 *   renames    { tables: [{ from, to }], columns: [{ table, from, to }] }
 *              (`table` is the column's table by its new name)
 *   drops      { tables: [name], columns: [{ table, column }] }: what `drop`
 *              really removes (an entry naming nothing the base has is a
 *              leftover and is ignored)
 *   breaking   [{ kind, path, message }]: what an older frontend would call
 *              and no longer find (A4): a table or column removed or renamed,
 *              a column's type changed, a new required column with no default
 *              in an existing table, a function removed, a parameter removed,
 *              added as required, made required or given another type. A rule
 *              made stricter is not breaking.
 *   secondYes  [{ reason, path, message }]: why the change needs a second
 *              person's Yes (explicit-approval.js): `data_drop` (data that
 *              goes), `data_access` (a table's rule or a function's call
 *              opened wider, through renames, a right no longer left to
 *              functions, or a function allowed more on a table that was
 *              there before), `data_previews` (`private`
 *              removed), `data_migration` (a new data migration)
 *   reasons    the distinct secondYes reasons, in explicit-approval.js order
 *
 * `opts.addedMigrations`: the change's new (or changed) files under
 * migrations/, by path or name; each is a `data_migration`.
 */
function compareDeclarations(base, next, opts = {}) {
  const r = new Reader();
  const out = {
    ok: true,
    refusals: r.errors,
    renames: { tables: [], columns: [] },
    drops: { tables: [], columns: [] },
    breaking: [],
    secondYes: [],
    reasons: [],
  };
  const breaking = (kind, path, message) => out.breaking.push({ kind, path, message: `${path}: ${message}` });
  const second = (reason, path, message) => out.secondYes.push({ reason, path, message: `${path}: ${message}` });

  const renamed = new Map(); // base table name → next table name
  if (base && next) {
    const pairs = [];
    for (const t of sortedKeys(next.tables)) {
      const table = next.tables[t];
      if (has(base.tables, t)) {
        if (table.was != null && has(base.tables, table.was)) {
          r.fail(`tables.${t}.was`, `the release before has both ${quote(t)} and ${quote(table.was)}: a "was" names a table's old name, which it no longer has`);
        }
        pairs.push([t, t]);
      } else if (table.was != null) {
        if (has(base.tables, table.was)) pairs.push([table.was, t]);
        else r.fail(`tables.${t}.was`, `the release before has no table ${quote(table.was)} to rename`);
      }
    }
    for (const [from, to] of pairs) renamed.set(from, to);

    for (const t of sortedKeys(base.tables)) {
      if (renamed.has(t)) {
        if (sharing.isPeople(base.tables[t]) && !sharing.isPeople(next.tables[renamed.get(t)])) r.fail(`tables.${renamed.get(t)}`, `${quote(t)} held the people of ${quote(base.tables[t].shared.table)}: give this table another name`);
        continue;
      }
      // Homeroom's own table of a shared one's people goes when that one is
      // no longer shared by roles. It is part of the rule, not the author's.
      if (sharing.isPeople(base.tables[t]) && renamed.has(base.tables[t].shared.table)) {
        out.drops.tables.push(t);
        continue;
      }
      if (next.drop.tables.includes(t)) {
        out.drops.tables.push(t);
        breaking('table_removed', `tables.${t}`, `the table ${quote(t)} is dropped`);
        second('data_drop', `drop.tables`, `the table ${quote(t)} and its rows are dropped (kept 30 days, then gone)`);
      } else {
        r.fail(`tables.${t}`, `the table ${quote(t)} is gone from the declarations: list it under "drop": { "tables": [${quote(t)}] } to remove it and its rows, or give the table that replaces it "was": ${quote(t)}`);
      }
    }

    for (const [from, to] of pairs) {
      const before = base.tables[from];
      const after = next.tables[to];
      const path = `tables.${to}`;
      if (from !== to) {
        out.renames.tables.push({ from, to });
        breaking('table_renamed', path, `the table ${quote(from)} is renamed ${quote(to)}`);
      }
      const gained = before.read === 'shared' || after.read === 'shared' ? [] : widened(directAccess(before), directAccess(after));
      // The same rules, with less left to functions than before.
      const reopened = (before.viaFunctions || []).filter((right) => !(after.viaFunctions || []).includes(right)
        && before.read === after.read && before.write === after.write);
      // Two sharing rules are not compared: any difference asks for the Yes.
      const sharingOf = (t) => canonicalJson([t.read, t.write, t.access ?? null, t.shared ?? null]);
      if ((before.read === 'shared' || after.read === 'shared') && sharingOf(before) !== sharingOf(after)) {
        second('data_access', path, 'who may see and change its rows changes');
      } else if (reopened.length) {
        second('data_access', `${path}.viaFunctions`, `people may ${reopened.join(' and ')} rows directly again, not only through a function`);
      } else if (gained.length) {
        second('data_access', path, `read ${quote(before.read)} / write ${quote(before.write)} becomes read ${quote(after.read)} / write ${quote(after.write)}${from !== to ? ` (was ${quote(from)})` : ''}: now ${widenedWords(gained)}`);
      }
      if (before.private && !after.private) {
        second('data_previews', `${path}.private`, `the table${from !== to ? ` (was ${quote(from)})` : ''} is no longer private: production's rows would reach previews, where unvoted functions read them`);
      }
      compareColumns(r, base, next, from, to, renamed, out, breaking, second);
    }
  }

  if (base && next) {
    for (const f of sortedKeys(base.functions)) {
      const path = `functions.${f}`;
      const before = base.functions[f];
      const after = has(next.functions, f) ? next.functions[f] : null;
      if (!after) { breaking('function_removed', path, `the function ${quote(f)} is removed`); continue; }
      const gained = widened(functionAccess(before.call), functionAccess(after.call));
      if (gained.length) second('data_access', `${path}.call`, `call ${quote(before.call)} becomes ${quote(after.call)}: now ${gained.map((g) => AUDIENCE_WORDS.get(g.audience)).join(', ')} may call it`);
      compareParams(`${path}.input`, before.input, after.input, renamed, breaking);
    }
    compareRooms(r, base, next, renamed, breaking, second);
  }

  // What a function is lent on rows people already have. On a table this
  // release adds there is nothing yet to open.
  if (base && next) {
    const oldName = new Map([...renamed].map(([from, to]) => [to, from]));
    const lent = (path, what, had, allow, callers) => {
      for (const [t, rights] of Object.entries(allow || {})) {
        if (!oldName.has(t)) continue;
        const more = rights.filter((right) => !(had?.[oldName.get(t)] || []).includes(right));
        if (more.length) second('data_access', `${path}.allow.${t}`, `${what} may now ${more.join(', ')} any row of ${quote(t)}, for whoever may ${callers}`);
      }
    };
    for (const f of sortedKeys(next.functions)) {
      const had = has(base.functions, f) ? base.functions[f].allow : null;
      lent(`functions.${f}`, `the function ${quote(f)}`, had, next.functions[f].allow, `call it (${next.functions[f].call === 'admin' ? 'admins' : 'any member'})`);
    }
    for (const [name, room] of Object.entries(next.rooms || {})) {
      for (const [action, { allow }] of Object.entries(room.actions)) {
        const had = base.rooms?.[name]?.actions[action]?.allow;
        lent(`rooms.${name}.actions.${action}`, `the action ${quote(action)} of the room ${quote(name)}`, had, allow, `take part (${room.act.join(', ')})`);
      }
    }
  }

  for (const m of [...new Set(opts.addedMigrations || [])].sort()) {
    second('data_migration', m, 'a new data migration: it runs once at release and may change any row, private tables included');
  }

  out.ok = out.refusals.length === 0;
  const REASONS = ['data_access', 'data_previews', 'data_drop', 'data_migration'];
  const seen = new Set(out.secondYes.map((s) => s.reason));
  out.reasons = REASONS.filter((reason) => seen.has(reason));
  return out;
}

function compareParams(path, before, after, renamed, breaking) {
  for (const p of sortedKeys(before)) {
    const was = before[p];
    const now = has(after, p) ? after[p] : null;
    const pp = `${path}.${p}`;
    if (!now) { breaking('param_removed', pp, `the parameter ${quote(p)} is removed`); continue; }
    if (!was.required && now.required) breaking('param_made_required', pp, `the parameter ${quote(p)} is now required`);
    if (was.type !== now.type && !INT_TO_NUMBER(was.type, now.type)) {
      breaking('param_type_changed', pp, `the parameter ${quote(p)} changes from ${was.type} to ${now.type}`);
    } else if (was.type === 'ref' && now.type === 'ref' && now.to !== (renamed.get(was.to) ?? null)) {
      breaking('param_type_changed', pp, `the parameter ${quote(p)} now names a row of ${quote(now.to)}`);
    }
  }
  for (const p of sortedKeys(after)) {
    if (!has(before, p) && after[p].required) breaking('param_required_added', `${path}.${p}`, `a new required parameter ${quote(p)}`);
  }
}

// A room's saved states outlive the release that saved them, by its name.
function compareRooms(r, base, next, renamed, breaking, second) {
  for (const [name, before] of Object.entries(base.rooms || {})) {
    const path = `rooms.${name}`;
    const after = next.rooms && has(next.rooms, name) ? next.rooms[name] : null;
    if (!after) { breaking('room_removed', path, `the room ${quote(name)} is removed`); continue; }
    if (after.on !== (renamed.get(before.on) ?? null)) r.fail(`${path}.on`, `the room was on ${quote(before.on)} and is now on ${quote(after.on)}: its saved states belong to those rows, so give this one another name`);
    if (after.version < before.version) r.fail(`${path}.version`, `goes from ${before.version} to ${after.version}: it never goes down`);
    const covered = (who) => before.act.includes('members') || before.act.includes(who);
    const more = after.act.filter((who) => !covered(who));
    if (more.length) second('data_access', `${path}.act`, `${more.join(', ')} may now take part`);
    compareParams(`${path}.live`, before.live, after.live, renamed, breaking);
    for (const [action, was] of Object.entries(before.actions)) {
      const at = `${path}.actions.${action}`;
      if (!has(after.actions, action)) breaking('action_removed', at, `the action ${quote(action)} is removed`);
      else compareParams(`${at}.input`, was.input, after.actions[action].input, renamed, breaking);
    }
  }
}

function compareColumns(r, base, next, from, to, renamed, out, breaking, second) {
  const before = base.tables[from].columns;
  const after = next.tables[to].columns;
  const path = `tables.${to}.columns`;
  const pairs = [];
  for (const c of sortedKeys(after)) {
    const col = after[c];
    if (has(before, c)) {
      if (col.was != null && has(before, col.was)) {
        r.fail(`${path}.${c}.was`, `${quote(from)} had both ${quote(c)} and ${quote(col.was)} in the release before: a "was" names a column's old name, which it no longer has`);
      }
      pairs.push([c, c]);
    } else if (col.was != null) {
      if (has(before, col.was)) pairs.push([col.was, c]);
      else r.fail(`${path}.${c}.was`, `the table ${quote(from)} had no column ${quote(col.was)} in the release before`);
    } else if (col.required && col.default === undefined) {
      breaking('column_required_added', `${path}.${c}`, `a new required column ${quote(c)} with no default: an older frontend's creates leave it out`);
    }
  }
  const matched = new Set(pairs.map(([f]) => f));
  const dropped = has(next.drop.columns, to) ? next.drop.columns[to] : [];
  for (const c of sortedKeys(before)) {
    if (matched.has(c)) continue;
    if (dropped.includes(c)) {
      out.drops.columns.push({ table: to, column: c });
      breaking('column_removed', `${path}.${c}`, `the column ${quote(c)} is dropped`);
      second('data_drop', `drop.columns.${to}`, `the column ${quote(c)} and its values are dropped (kept 30 days, then gone)`);
    } else {
      r.fail(`${path}.${c}`, `the column ${quote(c)} of ${quote(to)} is gone from the declarations: list it under "drop": { "columns": { ${quote(to)}: [${quote(c)}] } } to remove it and its values, or give the column that replaces it "was": ${quote(c)}`);
    }
  }
  for (const [cf, ct] of pairs) {
    const was = before[cf];
    const now = after[ct];
    const p = `${path}.${ct}`;
    if (cf !== ct) {
      out.renames.columns.push({ table: to, from: cf, to: ct });
      breaking('column_renamed', p, `the column ${quote(cf)} is renamed ${quote(ct)}`);
    }
    if (was.type === now.type) {
      if (was.type === 'ref' && now.to !== (renamed.get(was.to) ?? null)) {
        r.fail(`${p}.to`, `the ref pointed at ${quote(was.to)} and now points at ${quote(now.to)}: a ref keeps its table; add a new column, a data migration and a drop`);
      }
    } else if (INT_TO_NUMBER(was.type, now.type)) {
      breaking('column_type_changed', p, `the column ${quote(ct)} changes from int to number`);
    } else {
      r.fail(`${p}.type`, `the column ${quote(ct)} changes from ${was.type} to ${now.type}: a type changes only from int to number; add a new column, a data migration and a drop instead`);
    }
  }
}

/**
 * The files of a change's migrations/ directory compared with its base's,
 * each side { path: blob sha (or any content id) }: which are new, which
 * changed (an applied file that changes fails the build, B8), which went.
 */
function migrationChanges(baseFiles, nextFiles) {
  const pick = (files) => new Map(Object.entries(files || {}).filter(([p]) => MIGRATION_PATH_RE.test(p)));
  const before = pick(baseFiles);
  const after = pick(nextFiles);
  const added = [];
  const changed = [];
  for (const [p, sha] of after) {
    if (!before.has(p)) added.push(p);
    else if (before.get(p) !== sha) changed.push(p);
  }
  const removed = [...before.keys()].filter((p) => !after.has(p));
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

function isMigrationPath(p) { return MIGRATION_PATH_RE.test(String(p || '')); }

module.exports = {
  FORMAT_VERSION,
  TYPES,
  READ_RULES,
  WRITE_RULES,
  CALL_RULES,
  ALLOWED_PAIRS,
  SHORTHANDS,
  PRESETS,
  FUNCTION_RIGHTS,
  CLOSABLE_RIGHTS,
  SYSTEM_COLUMNS,
  DEFAULT_MAX_LENGTH,
  INT_LIMIT,
  LIMITS,
  AUDIENCES,
  TABLE_ACTIONS,
  FUNCTION_AUDIENCES,
  DeclarationError,
  canonicalJson,
  declarationsHash,
  isDeclarationsHash,
  hasDeclarations,
  checkDeclarations,
  normalizeDeclarations,
  emptyDeclarations,
  tableAccess,
  functionAccess,
  widened,
  compareDeclarations,
  ROOM_NAME_RE,
  migrationChanges,
  isMigrationPath,
};
