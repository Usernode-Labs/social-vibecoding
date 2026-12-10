'use strict';

// The table API on the dev host: a Node copy of the table service
// (runtime/wasm/tables, its README is the reference), so `social-vibecoding
// app dev` and `app test` answer a project's table requests as the platform
// does. Same paths, parameters, checks, statements, words and statuses:
//
//   GET    /_homeroom/v1/t/<table>?where=…&order=…&limit=…&cursor=…&select=…&mine=1
//   GET    /_homeroom/v1/t/<table>/count?where=…&mine=1
//   GET    /_homeroom/v1/t/<table>/<id>?select=…
//   POST   /_homeroom/v1/t/<table>             a row, or an array of 1 to 100
//   PATCH  /_homeroom/v1/t/<table>/<id>
//   DELETE /_homeroom/v1/t/<table>/<id>
//
// Every statement is built from the declarations alone and run by data.js
// the way the data service runs it: as <db>_tbl under the row policies, the
// person's settings `SET LOCAL`, a write under its operation's record in
// `_ops`. Mapped one to one from query.rs, sql.rs, values.rs, reply.rs and
// http.rs; a difference between the two is a bug in this copy.

const crypto = require('node:crypto');

const MAX_FILTERS = 10;
const MAX_IN = 100;
const MAX_ORDER = 2;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_CREATE = 100;
const MAX_BODY = 256 << 10;
const MAX_CURSOR = 64 << 10;
const COUNT_CAP = 10000;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const DEFAULT_MAX_LENGTH = 10000;
const ZONE_MAX_LENGTH = 64;
const SYSTEM = Object.freeze(['id', 'owner_id', 'created_at', 'updated_at']);
const CAST = new Map([
  ['text', 'text'], ['zone', 'text'], ['int', 'bigint'], ['ref', 'bigint'], ['user', 'bigint'],
  ['number', 'double precision'], ['bool', 'boolean'], ['timestamp', 'timestamptz'], ['date', 'date'], ['json', 'jsonb'],
]);
const INTEGER_TYPES = new Set(['int', 'ref', 'user']);
const OPS = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in', 'null']);
const OP_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;

const q = (s) => JSON.stringify(String(s));

// ── Answers (reply.rs) ───────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, code, message, { field = null, extra = null, retryAfter = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
    this.extra = extra;
    this.retryAfter = retryAfter;
  }

  body() {
    const e = { code: this.code, message: this.message };
    if (this.field != null) e.field = this.field;
    if (this.extra) Object.assign(e, this.extra);
    return JSON.stringify({ error: e });
  }
}

const badRequest = (message, field = null) => new ApiError(400, 'bad_request', message, { field });
const notFound = (message) => new ApiError(404, 'not_found', message);
const forbidden = (message) => new ApiError(403, 'forbidden', message);
const methodNotAllowed = () => new ApiError(405, 'method_not_allowed', 'this path does not take that method');
const unavailable = (message) => new ApiError(503, 'unavailable', message, { retryAfter: 1 });
const internal = () => new ApiError(500, 'internal', 'the request failed');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The name the schema step gives a zone column's key to _homeroom_zones. */
function zoneKeyName(column) {
  return `hr_fk_${sha256(JSON.stringify([column, '_homeroom_zones', 'zone'])).slice(0, 20)}`;
}

/** The name the schema step gives a unique rule's index. */
function uniqueIndexName(table, columns) {
  return `hr_ix_${sha256(JSON.stringify([table, columns, true])).slice(0, 20)}`;
}

function conflictColumns(t, constraint, detail) {
  if (constraint) {
    for (const u of t.unique) if (constraint === uniqueIndexName(t.name, u)) return [...u];
  }
  if (typeof detail !== 'string' || !detail.startsWith('Key (')) return [];
  const rest = detail.slice(5);
  const end = rest.indexOf(')=(');
  if (end < 0) return [];
  return rest.slice(0, end).split(', ').map((n) => n.replace(/^"+|"+$/g, '')).filter((n) => t.byName.has(n));
}

const isRef = (t, n) => t.byName.get(n)?.type === 'ref';
const isZone = (t, n) => t.byName.get(n)?.type === 'zone';

function zoneRefused(t, constraint, written) {
  const byName = constraint ? written.find((n) => isZone(t, n) && zoneKeyName(n) === constraint) : undefined;
  const zones = written.filter((n) => isZone(t, n));
  let field;
  if (byName) field = byName;
  else if (!zones.length || written.some((n) => isRef(t, n))) return null;
  else field = zones.length === 1 ? zones[0] : null;
  return badRequest('not a known time zone', field);
}

function refRefused(t, written) {
  const refs = written.filter((n) => isRef(t, n));
  return badRequest('no such row to refer to', refs.length === 1 ? refs[0] : null);
}

/** A Postgres error, as the table service answers it (from the SQLSTATE alone). */
function fromDataError(err, kind, t, written) {
  const code = String(err && err.code || '');
  const cls = code.slice(0, 2);
  if (code === '42703' || code === '42P01') return unavailable('the app is being updated; try again');
  if (code === '23505' && (kind === 'insert' || kind === 'update')) {
    const cols = conflictColumns(t, err.constraint, err.detail);
    const message = cols.length ? `another row already has these values of ${cols.join(', ')}` : 'another row already has these values';
    return new ApiError(409, 'conflict', message, { field: cols.length === 1 ? cols[0] : null, extra: { columns: cols } });
  }
  if (cls === '23' && kind === 'delete') return new ApiError(409, 'in_use', 'the row is in use and cannot be deleted');
  if (code === '23503') return zoneRefused(t, err.constraint, written) || refRefused(t, written);
  if (code === '42501' && (kind === 'insert' || kind === 'update') && written.some((n) => isRef(t, n))) return refRefused(t, written);
  if (code === '42501') return forbidden('not allowed');
  if (code === '23502') return badRequest('a required column is missing');
  if (code === '23514' || cls === '23') return badRequest('a value breaks one of the table\'s rules');
  if (cls === '22') return badRequest('a value is not valid for its column');
  if (code === '57014') return new ApiError(504, 'timeout', 'the request took too long');
  if (['40', '53', '08', '57'].includes(cls) || code === '') return unavailable('the database is busy; try again');
  return internal();
}

// ── The declarations (decl.rs) ───────────────────────────────────────────

function systemColumn(name, type, nullable) {
  return { name, type, system: true, nullable, required: !nullable, hasDefault: true, maxLength: null, min: null, max: null, oneOf: null, to: null };
}

/** The normalized declarations' tables, as the service reads them: Map name → table. */
function readTables(declarations) {
  const out = new Map();
  for (const [name, raw] of Object.entries(declarations.tables || {})) {
    if (!NAME_RE.test(name)) throw new Error(`table name ${q(name)} is not allowed`);
    const columns = [
      systemColumn('id', 'int', false),
      systemColumn('owner_id', 'user', true),
      systemColumn('created_at', 'timestamp', false),
      systemColumn('updated_at', 'timestamp', false),
    ];
    for (const cname of Object.keys(raw.columns || {}).sort()) {
      const c = raw.columns[cname];
      if (!NAME_RE.test(cname)) throw new Error(`table ${name}: column name ${q(cname)} is not allowed`);
      if (!CAST.has(c.type)) throw new Error(`table ${name}: column ${cname}: type ${q(c.type)} is unknown`);
      columns.push({
        name: cname,
        type: c.type,
        system: false,
        nullable: !c.required,
        required: !!c.required,
        hasDefault: c.default !== undefined && c.default !== null,
        maxLength: c.type === 'text' ? (c.maxLength ?? DEFAULT_MAX_LENGTH) : c.type === 'zone' ? ZONE_MAX_LENGTH : null,
        min: c.min ?? null,
        max: c.max ?? null,
        oneOf: Array.isArray(c.oneOf) ? c.oneOf : null,
        to: c.type === 'ref' ? c.to : null,
      });
    }
    out.set(name, {
      name,
      read: raw.read,
      write: raw.write,
      columns,
      byName: new Map(columns.map((c) => [c.name, c])),
      unique: (raw.unique || []).map((u) => [...u]),
      declared: columns.filter((c) => !c.system),
    });
  }
  return out;
}

// ── Values (values.rs) ───────────────────────────────────────────────────

function daysInMonth(y, m) {
  if ([1, 3, 5, 7, 8, 10, 12].includes(m)) return 31;
  if ([4, 6, 9, 11].includes(m)) return 30;
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return 0;
}

const digits = (s) => (/^[0-9]+$/.test(s) ? Number(s) : null);

function validDate(s) {
  if (typeof s !== 'string' || s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  const y = digits(s.slice(0, 4));
  const m = digits(s.slice(5, 7));
  const d = digits(s.slice(8, 10));
  return y != null && m != null && d != null && y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

function validTimestamp(s) {
  if (typeof s !== 'string' || s.length < 17 || !validDate(s.slice(0, 10)) || !'Tt '.includes(s[10])) return false;
  const rest = s.slice(11);
  const h = digits(rest.slice(0, 2));
  const mi = digits(rest.slice(3, 5));
  if (h == null || mi == null || rest.slice(0, 2).length < 2 || rest.slice(3, 5).length < 2 || rest[2] !== ':' || h > 23 || mi > 59) return false;
  let i = 5;
  if (rest[i] === ':') {
    const sec = digits(rest.slice(i + 1, i + 3));
    if (sec == null || rest.slice(i + 1, i + 3).length < 2 || sec > 59) return false;
    i += 3;
    if (rest[i] === '.') {
      const m = /^[0-9]*/.exec(rest.slice(i + 1))[0];
      if (m.length < 1 || m.length > 9) return false;
      i += 1 + m.length;
    }
  }
  const tail = rest.slice(i);
  if (tail === 'Z' || tail === 'z') return true;
  if (tail[0] !== '+' && tail[0] !== '-') return false;
  const off = tail.slice(1);
  let hh;
  let mm;
  if (/^[0-9]{2}$/.test(off)) { hh = Number(off); mm = 0; } else if (/^[0-9]{2}:[0-9]{2}$/.test(off)) {
    hh = Number(off.slice(0, 2)); mm = Number(off.slice(3));
  } else if (/^[0-9]{4}$/.test(off)) { hh = Number(off.slice(0, 2)); mm = Number(off.slice(2)); } else return false;
  return hh <= 15 && mm <= 59;
}

// An integral value under 10^15 as an integer, else JavaScript's shortest form.
function numberText(f) {
  return String(f);
}

function textOk(c, s) {
  if (s.includes('\0')) return 'may not hold a NUL character';
  if (c.maxLength != null && [...s].length > c.maxLength) return `is longer than ${c.maxLength} characters`;
  return null;
}

function rangeOk(c, f) {
  if (c.min != null && f < c.min) return `is below its minimum, ${numberText(c.min)}`;
  if (c.max != null && f > c.max) return `is above its maximum, ${numberText(c.max)}`;
  return null;
}

function oneOfOk(c, v) {
  if (!c.oneOf) return null;
  const same = (a) => (typeof a === 'number' && typeof v === 'number' ? a === v : a === v);
  return c.oneOf.some(same) ? null : 'is not one of the values the column allows';
}

class Refusal extends Error {}
const refuse = (why) => { throw new Refusal(why); };

/** A JSON value for a column (or a function's parameter): its text parameter, or null. */
function fromJson(c, v) {
  if (v === null) {
    if (c.required) refuse('is required');
    return null;
  }
  let text;
  switch (c.type) {
    case 'text':
    case 'zone': {
      if (typeof v !== 'string') refuse('must be a string');
      const why = textOk(c, v);
      if (why) refuse(why);
      text = v;
      break;
    }
    case 'int':
    case 'ref':
    case 'user': {
      if (typeof v !== 'number' || !Number.isInteger(v) || Math.abs(v) >= 2 ** 63) refuse('must be an integer');
      if (Math.abs(v) > MAX_SAFE) refuse('is outside ±9007199254740991');
      const why = rangeOk(c, v);
      if (why) refuse(why);
      text = String(v);
      break;
    }
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) refuse('must be a number');
      const why = rangeOk(c, v);
      if (why) refuse(why);
      text = numberText(v);
      break;
    }
    case 'bool':
      if (typeof v !== 'boolean') refuse('must be true or false');
      text = String(v);
      break;
    case 'timestamp':
      if (typeof v !== 'string' || !validTimestamp(v)) refuse('must be an ISO 8601 time with its offset, as 2026-12-09T10:00:00Z');
      text = v;
      break;
    case 'date':
      if (typeof v !== 'string' || !validDate(v)) refuse('must be a date, YYYY-MM-DD');
      text = v;
      break;
    case 'json': {
      const s = JSON.stringify(v);
      if (s.includes('\\u0000')) refuse('may not hold a NUL character');
      text = s;
      break;
    }
    default:
      refuse('has an unknown type');
  }
  const why = oneOfOk(c, v);
  if (why) refuse(why);
  return text;
}

function fromFilterText(c, s) {
  switch (c.type) {
    case 'text':
    case 'zone':
      if (s.includes('\0')) refuse('may not hold a NUL character');
      if ([...s].length > DEFAULT_MAX_LENGTH) refuse('is too long');
      return s;
    case 'int':
    case 'ref':
    case 'user': {
      if (!/^[+-]?[0-9]+$/.test(s)) refuse('must be an integer');
      const n = BigInt(s);
      if (n > BigInt(MAX_SAFE) || n < -BigInt(MAX_SAFE)) refuse('is outside ±9007199254740991');
      return n.toString();
    }
    case 'number': {
      const f = /^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(s) ? Number(s) : NaN;
      if (!Number.isFinite(f)) refuse('must be a number');
      return numberText(f);
    }
    case 'bool':
      if (s !== 'true' && s !== 'false') refuse('must be true or false');
      return s;
    case 'timestamp':
      if (!validTimestamp(s)) refuse('must be an ISO 8601 time with its offset');
      return s;
    case 'date':
      if (!validDate(s)) refuse('must be a date, YYYY-MM-DD');
      return s;
    default:
      return refuse('cannot be filtered on');
  }
}

function fromFilterJson(c, v) {
  if (v === null) refuse('lists null in `in`; use `null.true`');
  const probe = { ...c, required: false, oneOf: null, min: null, max: null, maxLength: c.maxLength != null ? DEFAULT_MAX_LENGTH : null };
  return fromJson(probe, v) ?? '';
}

/** A value as the data service answers it, shaped for its column's type. */
function valueOut(type, v) {
  if (v === null || v === undefined) return null;
  if (INTEGER_TYPES.has(type) && typeof v === 'string' && /^-?[0-9]+$/.test(v)) return Number(v);
  if (type === 'timestamp' && typeof v === 'number' && Number.isInteger(v)) return new Date(v).toISOString();
  return v;
}

// ── A request, read (query.rs) ───────────────────────────────────────────

function parseId(s) {
  if (!/^[1-9][0-9]*$/.test(s) || s.length > 16 || Number(s) > MAX_SAFE) throw badRequest(`${q(s)} is not a row id`);
  return Number(s);
}

/** `<table>[/count|/<id>]`: { table, target: 'table' | 'count' | id }. */
function target(rest) {
  const parts = rest.split('/');
  const table = parts[0] || '';
  const second = parts.length > 1 ? parts[1] : undefined;
  if (parts.length > 2 || !table || second === '') throw notFound('no such path');
  if (!NAME_RE.test(table)) throw notFound(`no table ${q(table)}`);
  if (second === undefined) return { table, target: 'table' };
  if (second === 'count') return { table, target: 'count' };
  return { table, target: parseId(second) };
}

function column(t, name, key) {
  const c = t.byName.get(name);
  if (!c) throw badRequest(`${key}: no column ${q(name)} in ${t.name}`, name);
  return c;
}

function readMine(v) {
  if (v == null || v === '0' || v === 'false') return false;
  if (v === '1' || v === 'true') return true;
  throw badRequest('mine is 1 or 0', 'mine');
}

function readSelect(t, v) {
  if (v == null) return null;
  const out = [];
  for (const name of v.split(',')) {
    column(t, name, 'select');
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function readFilters(t, pairs) {
  const out = [];
  for (const [k, w] of pairs) {
    if (k !== 'where') continue;
    if (out.length === MAX_FILTERS) throw badRequest(`at most ${MAX_FILTERS} filters`, 'where');
    const a = w.indexOf('.');
    const b = a < 0 ? -1 : w.indexOf('.', a + 1);
    if (a < 0 || b < 0) throw badRequest(`a filter is col.op.value, got ${q(w)}`, 'where');
    const name = w.slice(0, a);
    const op = w.slice(a + 1, b);
    const raw = w.slice(b + 1);
    const c = column(t, name, 'where');
    if (c.type === 'json') throw badRequest(`${name} is json and cannot be filtered on`, name);
    if (!OPS.has(op)) throw badRequest(`${q(op)} is not a filter (eq, ne, lt, lte, gt, gte, in, null)`, name);
    const bad = (why) => badRequest(`where ${name}: ${why}`, name);
    const read = (fn) => {
      try { return fn(); } catch (err) {
        if (err instanceof Refusal) throw bad(err.message);
        throw err;
      }
    };
    let value;
    if (op === 'null') {
      if (raw === 'true') value = { isNull: true };
      else if (raw === 'false') value = { isNull: false };
      else throw bad('null takes true or false');
    } else if (op === 'in') {
      let a2;
      try { a2 = JSON.parse(raw); } catch { a2 = null; }
      if (!Array.isArray(a2)) throw bad('in takes a JSON array, as [1,2]');
      if (!a2.length || a2.length > MAX_IN) throw bad(`in takes 1 to ${MAX_IN} values`);
      value = { many: a2.map((v) => read(() => fromFilterJson(c, v))) };
    } else {
      value = { one: read(() => fromFilterText(c, raw)) };
    }
    out.push({ col: c.name, type: c.type, op, value });
  }
  return out;
}

function readOrder(t, v) {
  const keys = [];
  let idDesc = null;
  if (v != null) {
    for (const part of v.split(',')) {
      const desc = part.startsWith('-');
      const name = desc ? part.slice(1) : part;
      if (idDesc != null) throw badRequest('order: id is the last column', 'order');
      const c = column(t, name, 'order');
      if (c.type === 'json') throw badRequest(`${name} is json and cannot be sorted on`, name);
      if (name === 'id') { idDesc = desc; continue; }
      if (keys.some((k) => k.col === name)) throw badRequest(`order names ${name} twice`, name);
      if (keys.length === MAX_ORDER) throw badRequest(`order takes at most ${MAX_ORDER} columns, then id`, 'order');
      keys.push({ col: name, type: c.type, nullable: c.nullable, desc });
    }
  }
  if (idDesc == null) idDesc = keys.length ? keys[keys.length - 1].desc : false;
  const text = [...keys.map((k) => `${k.desc ? '-' : ''}${k.col}`), `${idDesc ? '-' : ''}id`].join(',');
  return { keys, idDesc, text };
}

function encodeCursor(table, order, values, id) {
  const encoded = Buffer.from(JSON.stringify({ t: table, o: order.text, v: values, id })).toString('base64url');
  return encoded.length <= 2048 ? encoded
    : Buffer.from(JSON.stringify({ t: table, o: order.text, anchor: id })).toString('base64url');
}

function cursorValue(k, x) {
  if (x === null) return k.nullable ? { v: null } : null;
  switch (k.type) {
    case 'int':
    case 'ref':
    case 'user': {
      let i;
      if (typeof x === 'string') i = /^-?[0-9]+$/.test(x) ? x.replace(/^(-?)0+(?=[0-9])/, '$1') : null;
      else i = Number.isInteger(x) ? String(x) : null;
      return i == null ? null : { v: i };
    }
    case 'number':
      if (typeof x === 'number') return { v: numberText(x) };
      if (['NaN', 'Infinity', '-Infinity'].includes(x)) return { v: x };
      return null;
    case 'bool':
      return typeof x === 'boolean' ? { v: String(x) } : null;
    case 'text':
    case 'zone':
      return typeof x === 'string' && !x.includes('\0') ? { v: x } : null;
    case 'date':
    case 'timestamp':
      return typeof x === 'string' && x.length <= 64 && !x.includes('\0') ? { v: x } : null;
    default:
      return null;
  }
}

function decodeCursor(t, order, s) {
  const bad = () => badRequest('the cursor is not one of this list\'s', 'cursor');
  if (s.length > MAX_CURSOR || !/^[A-Za-z0-9_-]*=*$/.test(s)) throw bad();
  let v;
  try { v = JSON.parse(Buffer.from(s.replace(/=+$/, ''), 'base64url').toString('utf8')); } catch { throw bad(); }
  if (!v || typeof v !== 'object' || v.t !== t.name || v.o !== order.text) throw bad();
  if (Object.hasOwn(v, 'anchor')) {
    if (!order.keys.length || 'v' in v || 'id' in v || !Number.isSafeInteger(v.anchor) || v.anchor < 1) throw bad();
    return { values: [], id: v.anchor };
  }
  if (!Number.isInteger(v.id) || v.id < 1 || v.id > MAX_SAFE) throw bad();
  if (!Array.isArray(v.v) || v.v.length !== order.keys.length) throw bad();
  const values = order.keys.map((k, i) => {
    const got = cursorValue(k, v.v[i]);
    if (!got) throw bad();
    return got.v;
  });
  return { values, id: v.id };
}

function jsonBody(body) {
  if (!body.length) throw badRequest('the body is empty');
  try { return JSON.parse(body.toString('utf8')); } catch { throw badRequest('the body is not JSON'); }
}

function assignments(t, m) {
  for (const k of Object.keys(m)) {
    if (SYSTEM.includes(k)) {
      throw badRequest(k === 'owner_id' ? 'owner_id is set by Homeroom from who is asking' : `${k} is set by Homeroom`, k);
    }
    if (!t.byName.has(k)) throw badRequest(`no column ${q(k)} in ${t.name}`, k);
  }
  const out = [];
  for (const c of t.declared) {
    if (!Object.prototype.hasOwnProperty.call(m, c.name)) continue;
    try {
      out.push([c.name, fromJson(c, m[c.name])]);
    } catch (err) {
      if (err instanceof Refusal) throw badRequest(`${c.name} ${err.message}`, c.name);
      throw err;
    }
  }
  return out;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Reads one request against its table: the call it is. */
function parse(method, t, tgt, query, body) {
  const pairs = [...new URLSearchParams(query)];
  let allowed = [];
  if (method === 'GET' && tgt === 'table') allowed = ['where', 'order', 'limit', 'cursor', 'select', 'mine'];
  else if (method === 'GET' && tgt === 'count') allowed = ['where', 'mine'];
  else if (method === 'GET') allowed = ['select'];
  pairs.forEach(([k], i) => {
    if (!allowed.includes(k)) throw badRequest(`unknown parameter ${q(k)}`, k);
    if (k !== 'where' && pairs.slice(0, i).some(([k2]) => k2 === k)) throw badRequest(`${k} is given twice`, k);
  });
  const one = (k) => { const p = pairs.find(([k2]) => k2 === k); return p ? p[1] : null; };
  const noBody = () => { if (body.length) throw badRequest('this call takes no body'); };
  if (method === 'GET' && tgt === 'table') {
    noBody();
    const filters = readFilters(t, pairs);
    const order = readOrder(t, one('order'));
    let limit = DEFAULT_LIMIT;
    const l = one('limit');
    if (l != null) {
      if (!/^[0-9]+$/.test(l) || Number(l) < 1 || Number(l) > MAX_LIMIT) throw badRequest(`limit must be 1 to ${MAX_LIMIT}`, 'limit');
      limit = Number(l);
    }
    const c = one('cursor');
    const after = c == null ? null : decodeCursor(t, order, c);
    return { kind: 'list', q: { filters, mine: readMine(one('mine')), order, limit, after, select: readSelect(t, one('select')) } };
  }
  if (method === 'GET' && tgt === 'count') {
    noBody();
    return { kind: 'count', filters: readFilters(t, pairs), mine: readMine(one('mine')) };
  }
  if (method === 'GET') {
    noBody();
    return { kind: 'get', id: tgt, select: readSelect(t, one('select')) };
  }
  if (method === 'POST' && tgt === 'table') {
    const v = jsonBody(body);
    let objects;
    let many;
    if (Array.isArray(v)) { objects = v; many = true; } else if (isObject(v)) { objects = [v]; many = false; } else {
      throw badRequest('the body is a row (an object) or rows (an array)');
    }
    if (!objects.length || objects.length > MAX_CREATE) throw badRequest(`a create makes 1 to ${MAX_CREATE} rows`);
    const rows = objects.map((o) => {
      if (!isObject(o)) throw badRequest('each row is an object');
      const row = assignments(t, o);
      for (const c of t.declared) {
        if (c.required && !c.hasDefault && !row.some(([n]) => n === c.name)) throw badRequest(`${c.name} is required`, c.name);
      }
      return row;
    });
    return { kind: 'create', rows, many };
  }
  if (method === 'PATCH' && typeof tgt === 'number') {
    const m = jsonBody(body);
    if (!isObject(m)) throw badRequest('the body is an object of the columns to change');
    if (!Object.keys(m).length) throw badRequest('the body names no column to change');
    return { kind: 'update', id: tgt, set: assignments(t, m) };
  }
  if (method === 'DELETE' && typeof tgt === 'number') {
    noBody();
    return { kind: 'delete', id: tgt };
  }
  throw methodNotAllowed();
}

const isWriteCall = (call) => call.kind === 'create' || call.kind === 'update' || call.kind === 'delete';

// ── Statements (sql.rs) ──────────────────────────────────────────────────

const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;
const tableRef = (t) => `public.${ident(t.name)}`;

class Params {
  constructor() { this.list = []; }

  add(v, type) {
    this.list.push(v);
    return `$${this.list.length}::${CAST.get(type)}`;
  }
}

function outputColumns(t, select) {
  return t.columns.filter((c) => !select || c.name === 'id' || select.includes(c.name)).map((c) => c.name);
}

function cursorSources(order) {
  return order.keys.map((k, i) => (k.type === 'timestamp' ? `_k${i}` : k.col));
}

function listColumns(t, select, order) {
  const names = outputColumns(t, select);
  for (const k of order.keys) if (!names.includes(k.col)) names.push(k.col);
  const out = t.columns.filter((c) => names.includes(c.name)).map((c) => ident(c.name));
  order.keys.forEach((k, i) => { if (k.type === 'timestamp') out.push(`${ident(k.col)}::text AS ${ident(`_k${i}`)}`); });
  return out.join(', ');
}

const allColumns = (t) => t.columns.map((c) => ident(c.name)).join(', ');

function orderBy(order) {
  return [...order.keys.map((k) => `${ident(k.col)}${k.desc ? ' DESC' : ''}`), `"id"${order.idDesc ? ' DESC' : ''}`].join(', ');
}

function filterValue(p, type, v) {
  const x = p.add(v, type);
  return type === 'zone' ? `coalesce((SELECT z."canonical" FROM public."_homeroom_zones" AS z WHERE z."name" = ${x}), ${x})` : x;
}

const SYMBOLS = new Map([['eq', '='], ['in', '='], ['null', '='], ['ne', 'IS DISTINCT FROM'], ['lt', '<'], ['lte', '<='], ['gt', '>'], ['gte', '>=']]);

function filterSql(p, f) {
  const col = ident(f.col);
  if (f.value.isNull === true) return `${col} IS NULL`;
  if (f.value.isNull === false) return `${col} IS NOT NULL`;
  if (f.value.many) return `${col} IN (${f.value.many.map((v) => filterValue(p, f.type, v)).join(', ')})`;
  return `${col} ${SYMBOLS.get(f.op)} ${filterValue(p, f.type, f.value.one)}`;
}

function conditions(p, filters, mine, user) {
  const c = filters.map((f) => filterSql(p, f));
  if (mine) c.push(`"owner_id" = ${p.add(user == null ? null : String(user), 'user')}`);
  return c;
}

const whereOf = (conds) => (conds.length ? ` WHERE ${conds.join(' AND ')}` : '');

function after(k) {
  const c = k.col;
  if (!k.desc && k.at != null) return k.nullable ? `(${c} > ${k.at} OR ${c} IS NULL)` : `${c} > ${k.at}`;
  if (!k.desc) return null;
  return k.at != null ? `${c} < ${k.at}` : `${c} IS NOT NULL`;
}

const equal = (k) => (k.at != null ? `${k.col} = ${k.at}` : `${k.col} IS NULL`);

function rest(keys) {
  const k = keys[0];
  if (keys.length === 1) return after(k);
  const tail = rest(keys.slice(1));
  const a = after(k);
  return a != null ? `(${a} OR (${equal(k)} AND ${tail}))` : `(${equal(k)} AND ${tail})`;
}

function ranges(keys) {
  const k = keys[0];
  if (keys.length === 1) return [after(k)];
  const c = k.col;
  const tail = rest(keys.slice(1));
  const v = k.at;
  if (!k.desc && v != null) {
    const values = `${c} >= ${v} AND (${c} > ${v} OR (${c} = ${v} AND ${tail}))`;
    return k.nullable ? [values, `${c} IS NULL`] : [values];
  }
  if (k.desc && v != null) return [`${c} <= ${v} AND (${c} < ${v} OR (${c} = ${v} AND ${tail}))`];
  if (!k.desc) return [`${c} IS NULL AND ${tail}`];
  return [`${c} IS NULL AND ${tail}`, `${c} IS NOT NULL`];
}

function cursorKeys(p, keys, idDesc, pos) {
  const out = keys.map((k, i) => ({ col: ident(k.col), nullable: k.nullable, desc: k.desc, at: pos.values[i] == null ? null : p.add(pos.values[i], k.type) }));
  out.push({ col: '"id"', nullable: false, desc: idDesc, at: p.add(String(pos.id), 'int') });
  return out;
}

function listSql(t, lq, user) {
  const p = new Params();
  const conds = conditions(p, lq.filters, lq.mine, user);
  const cols = listColumns(t, lq.select, lq.order);
  const order = orderBy(lq.order);
  const n = lq.limit + 1;
  const from = tableRef(t);
  const page = (extra) => `SELECT ${cols} FROM ${from}${whereOf(extra ? [...conds, extra] : conds)} ORDER BY ${order} LIMIT ${n}`;
  const rs = lq.after ? ranges(cursorKeys(p, lq.order.keys, lq.order.idDesc, lq.after)) : [];
  let sql;
  if (!rs.length) sql = page(null);
  else if (rs.length === 1) sql = page(rs[0]);
  else sql = `SELECT * FROM (${rs.map((r) => `(${page(r)})`).join(' UNION ALL ')}) AS "r" ORDER BY ${order} LIMIT ${n}`;
  return { sql, params: p.list };
}

function getSql(t, id, select) {
  return { sql: `SELECT ${outputColumns(t, select).map(ident).join(', ')} FROM ${tableRef(t)} WHERE "id" = $1::bigint`, params: [String(id)] };
}

function countSql(t, filters, mine, user) {
  const p = new Params();
  const conds = conditions(p, filters, mine, user);
  return { sql: `SELECT count(*) AS "n" FROM (SELECT 1 FROM ${tableRef(t)}${whereOf(conds)} LIMIT ${COUNT_CAP + 1}) AS "c"`, params: p.list };
}

function insertSql(t, rows) {
  const p = new Params();
  let named = t.declared.filter((c) => rows.some((r) => r.some(([n]) => n === c.name)));
  const head = `INSERT INTO ${tableRef(t)}`;
  const returning = ` RETURNING ${allColumns(t)}`;
  if (!named.length) {
    if (rows.length === 1) return { sql: `${head} DEFAULT VALUES${returning}`, params: [] };
    named = t.declared.slice(0, 1);
    if (!named.length) throw badRequest('this table makes one row at a time');
  }
  const values = rows.map((r) => `(${named.map((c) => {
    const got = r.find(([n]) => n === c.name);
    return got ? p.add(got[1], c.type) : 'DEFAULT';
  }).join(', ')})`);
  return { sql: `${head} (${named.map((c) => ident(c.name)).join(', ')}) VALUES ${values.join(', ')}${returning}`, params: p.list };
}

function updateSql(t, id, set) {
  const p = new Params();
  const sets = set.map(([n, v]) => `${ident(n)} = ${p.add(v, t.byName.get(n)?.type || 'text')}`);
  const idp = p.add(String(id), 'int');
  return { sql: `UPDATE ${tableRef(t)} SET ${sets.join(', ')} WHERE "id" = ${idp} RETURNING ${allColumns(t)}`, params: p.list };
}

function deleteSql(t, id) {
  return { sql: `DELETE FROM ${tableRef(t)} WHERE "id" = $1::bigint RETURNING "id"`, params: [String(id)] };
}

function existsSql(t, id) {
  return { sql: `SELECT EXISTS (SELECT 1 FROM ${tableRef(t)} WHERE "id" = $1::bigint) AS "e"`, params: [String(id)] };
}

// ── Who may (http.rs may) ────────────────────────────────────────────────

function may(t, call, role) {
  if (!isWriteCall(call)) {
    if (t.read === 'none') throw forbidden(`${t.name} is read only by the app's functions`);
    return;
  }
  if (t.write === 'none') throw forbidden(`${t.name} is changed only by the app's functions`);
  if (t.write === 'admin') {
    if (role === 'admin') return;
    throw forbidden(`only the app's admins change ${t.name}`);
  }
  if (role === 'member' || role === 'admin') return;
  if (role === 'signed_in') throw new ApiError(403, 'join_required', 'join this community to make changes');
  throw new ApiError(401, 'account_required', 'sign in to make changes');
}

// ── A whole request (http.rs table) ──────────────────────────────────────

function writeRow(t, answer, row, keep) {
  const o = {};
  answer.f.forEach((f, i) => {
    if (f.startsWith('_') || (keep && !keep.includes(f))) return;
    o[f] = valueOut(t.byName.get(f)?.type || 'json', row[i]);
  });
  return o;
}

const intOf = (v) => (typeof v === 'string' ? (/^-?[0-9]+$/.test(v) ? Number(v) : null) : Number.isInteger(v) ? v : null);

/**
 * Answers one table request: { status, body (a JSON string), headers }.
 * `data` is data.js's service for the app's database; `person` { id,
 * username, role }; `op` the gate's operation id for a write.
 */
async function handleTable({ tables, data, person, method, rest: path, query, body, op }) {
  const { table: name, target: tgt } = target(path);
  const t = tables.get(name);
  if (!t) throw notFound(`no table ${q(name)}`);
  if (body.length > MAX_BODY) throw new ApiError(413, 'too_large', `a table write is at most ${MAX_BODY >> 10} KiB`);
  const m = method === 'HEAD' ? 'GET' : method;
  const call = parse(m, t, tgt, query, body);
  may(t, call, person.role);
  if (isWriteCall(call) && !(typeof op === 'string' && OP_RE.test(op))) {
    throw badRequest('a write needs its operation id (x-usernode-op)');
  }
  const send = async (st, kind, written = []) => {
    try {
      return kind === 'read' ? await data.read(person, st.sql, st.params) : await data.write(person, op, st.sql, st.params);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err && typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) throw fromDataError(err, kind, t, written);
      if (err && err.code === 'ECONNREFUSED') throw unavailable('the database could not be reached; try again');
      throw err;
    }
  };
  const noneChanged = async (id) => {
    const a = await send(existsSql(t, id), 'read');
    const e = a.rows[0] && a.rows[0][0];
    if (e === true) return forbidden('you may not change this row');
    if (e === false) return notFound('no such row');
    return internal();
  };
  switch (call.kind) {
    case 'list': {
      const lq = call.q;
      if (lq.after && !lq.after.values.length && lq.order.keys.length) {
        const cols = lq.order.keys.map((k) => `${ident(k.col)}::text`).join(', ');
        const anchor = await send({ sql: `SELECT ${cols} FROM ${tableRef(t)} WHERE "id" = $1::bigint`, params: [String(lq.after.id)] }, 'read');
        if (!anchor.rows.length) throw new ApiError(409, 'cursor_stale', 'The cursor row has gone; restart this list');
        lq.after.values = anchor.rows[0];
      }
      const a = await send(listSql(t, lq, person.id), 'read');
      const keep = outputColumns(t, lq.select);
      const more = a.rows.length > lq.limit;
      const page = a.rows.slice(0, lq.limit);
      let next = null;
      if (more && page.length) {
        const last = page[page.length - 1];
        const get = (n) => { const i = a.f.indexOf(n); return i < 0 ? null : last[i]; };
        const vals = cursorSources(lq.order).map(get);
        const id = intOf(get('id'));
        if (id == null) throw internal();
        next = encodeCursor(t.name, lq.order, vals, id);
      }
      return { status: 200, body: JSON.stringify({ rows: page.map((r) => writeRow(t, a, r, keep)), next }) };
    }
    case 'get': {
      const a = await send(getSql(t, call.id, call.select), 'read');
      if (!a.rows.length) throw notFound('no such row');
      return { status: 200, body: JSON.stringify(writeRow(t, a, a.rows[0], null)) };
    }
    case 'count': {
      const a = await send(countSql(t, call.filters, call.mine, person.id), 'read');
      const n = intOf(a.rows[0] && a.rows[0][0]);
      if (n == null) throw internal();
      return { status: 200, body: JSON.stringify({ count: Math.min(n, COUNT_CAP), more: n > COUNT_CAP }) };
    }
    case 'create': {
      const st = insertSql(t, call.rows);
      const written = call.rows.flat().filter(([, v]) => v != null).map(([n]) => n);
      const a = await send(st, 'insert', written);
      if (call.many) return { status: 201, body: JSON.stringify({ rows: a.rows.map((r) => writeRow(t, a, r, null)) }) };
      if (!a.rows.length) throw internal();
      return { status: 201, body: JSON.stringify(writeRow(t, a, a.rows[0], null)) };
    }
    case 'update': {
      const written = call.set.filter(([, v]) => v != null).map(([n]) => n);
      const a = await send(updateSql(t, call.id, call.set), 'update', written);
      if (!a.rows.length) throw await noneChanged(call.id);
      return { status: 200, body: JSON.stringify(writeRow(t, a, a.rows[0], null)) };
    }
    case 'delete': {
      const a = await send(deleteSql(t, call.id), 'delete');
      if (!a.rows.length) throw await noneChanged(call.id);
      return { status: 200, body: JSON.stringify({ id: call.id }) };
    }
    default:
      throw internal();
  }
}

module.exports = {
  ApiError, Refusal, MAX_BODY, MAX_SAFE, COUNT_CAP, DEFAULT_MAX_LENGTH, ZONE_MAX_LENGTH, CAST,
  readTables, fromJson, validDate, validTimestamp, fromDataError, uniqueIndexName, zoneKeyName,
  target, parse, may, encodeCursor, listSql, getSql, countSql, insertSql, updateSql, deleteSql, existsSql,
  handleTable, badRequest, notFound, forbidden, methodNotAllowed, internal, unavailable,
};
