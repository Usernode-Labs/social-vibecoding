'use strict';

// Input validation for functions loaded by the local JavaScript worker.
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const DEFAULT_MAX_LENGTH = 10000;
const ZONE_MAX_LENGTH = 64;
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
const methodNotAllowed = () => new ApiError(405, 'method_not_allowed', 'this path does not take that method');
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
module.exports = { ApiError, badRequest, notFound, methodNotAllowed, Refusal, fromJson, DEFAULT_MAX_LENGTH, ZONE_MAX_LENGTH };
