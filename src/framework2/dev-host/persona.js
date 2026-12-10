'use strict';

// Who is asking, on the dev host. The platform signs a pass for each
// request with the person and their role in the app (B3); locally the
// developer names them:
//
//   a page:   http://127.0.0.1:<port>/?as=ana&role=member   (remembered in a cookie)
//   a client: x-homeroom-dev-as: ana, x-homeroom-dev-role: admin   (the tests' SDK)
//
// role is guest, signed_in, member (the default) or admin. A name is the
// person's username; their id is a number made from it, the same on every
// run, so rows keep their owner across restarts. A guest has neither.

const crypto = require('node:crypto');

const ROLES = Object.freeze(['guest', 'signed_in', 'member', 'admin']);
const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const COOKIE = 'homeroom_dev_as';
const DEFAULT = Object.freeze({ name: 'dev', role: 'member' });

/** The id the dev host gives a name: 1 to 2^48, from its SHA-256. */
function userId(name) {
  return parseInt(crypto.createHash('sha256').update(`homeroom-dev:${name}`).digest('hex').slice(0, 12), 16) || 1;
}

function persona(name, role) {
  const r = ROLES.includes(role) ? role : DEFAULT.role;
  if (r === 'guest') return { id: null, username: null, role: 'guest' };
  const n = NAME_RE.test(String(name || '')) ? String(name) : DEFAULT.name;
  return { id: userId(n), username: n, role: r };
}

function check(name, role) {
  if (role != null && !ROLES.includes(role)) throw new Error(`role is one of ${ROLES.join(', ')}`);
  if (name != null && !NAME_RE.test(name)) throw new Error('a name is 1 to 40 of a-z, 0-9, _, . and -, starting with a letter or digit');
}

function cookieValue(header) {
  for (const part of String(header || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return null;
}

/** The person a request names: its headers, else its cookie, else the default. */
function fromRequest(req, fallback = DEFAULT) {
  const h = req.headers;
  if (h['x-homeroom-dev-as'] != null || h['x-homeroom-dev-role'] != null) {
    return persona(h['x-homeroom-dev-as'] || fallback.name, h['x-homeroom-dev-role'] || 'member');
  }
  const c = cookieValue(h.cookie);
  if (c) {
    const [name, role] = c.split(':');
    return persona(name, role);
  }
  return persona(fallback.name, fallback.role);
}

/** A page's `?as=&role=`: the cookie to set, or null when it names nobody. */
function cookieFromQuery(searchParams) {
  const name = searchParams.get('as');
  const role = searchParams.get('role');
  if (name == null && role == null) return null;
  check(name || undefined, role || undefined);
  const p = persona(name || DEFAULT.name, role || 'member');
  return `${COOKIE}=${encodeURIComponent(`${p.username || 'guest'}:${p.role}`)}; Path=/; SameSite=Lax; HttpOnly`;
}

module.exports = { ROLES, DEFAULT, COOKIE, userId, persona, fromRequest, cookieFromQuery, check };
