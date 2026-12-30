// Who is asking, on the dev host. The platform signs a pass for each
// request with the person and their role in the app (B3); locally the
// developer names them:
//
//   a page:   http://127.0.0.1:<port>/?as=ana&role=member   (remembered in a cookie)
//   a client: x-homeroom-dev-as: ana, x-homeroom-dev-role: admin   (the tests' SDK)
//
// role is guest, signed_in, member (the default), admin or visitor. A name is
// the person's username; their id is a number made from it, the same on every
// run, so rows keep their owner across restarts. A guest has neither. A
// visitor is a guest the app is shared with, so they read what every member
// reads; a guest and a signed_in are people it is not shared with.

import crypto from 'node:crypto';

import type { IncomingMessage } from 'node:http';

const ROLES = Object.freeze(['guest', 'signed_in', 'member', 'admin', 'visitor'] as const);
export type Role = (typeof ROLES)[number];
export interface Identity { name: string; role: Role }
export type Caller = ReturnType<typeof persona>;

function isRole(role: unknown): role is Role {
  return ROLES.some(value => value === role);
}
const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const COOKIE = 'homeroom_dev_as';
const DEFAULT = Object.freeze({ name: 'dev', role: 'member' });

/** The id the dev host gives a name: 1 to 2^48, from its SHA-256. */
function userId(name: string) {
  return parseInt(crypto.createHash('sha256').update(`homeroom-dev:${name}`).digest('hex').slice(0, 12), 16) || 1;
}

function persona(name: unknown, role: unknown) {
  const r = isRole(role) ? role : DEFAULT.role;
  if (r === 'guest' || r === 'visitor') return { id: null, username: null, role: 'guest' as const, visitor: r === 'visitor' };
  const n = NAME_RE.test(String(name || '')) ? String(name) : DEFAULT.name;
  return { id: userId(n), username: n, role: r, visitor: false };
}

function check(name?: string | null, role?: string | null) {
  if (role != null && !isRole(role)) throw new Error(`role is one of ${ROLES.join(', ')}`);
  if (name != null && !NAME_RE.test(name)) throw new Error('a name is 1 to 40 of a-z, 0-9, _, . and -, starting with a letter or digit');
}

function cookieValue(header?: string) {
  for (const part of String(header || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return null;
}

// The project's members on the dev host: a few to pick from, then every
// member who has asked for something since it started.
const members = new Map<string, number>([DEFAULT.name, 'ana', 'ben', 'cleo'].map(name => [name, userId(name)]));

function meet({ username, id, role }: Caller) {
  if (username && id && (role === 'member' || role === 'admin')) members.set(username, id);
}

function people() {
  return [...members].map(([username, id]) => ({ id, username }));
}

/** The person a request names: its headers, else its cookie, else the default. */
function fromRequest(req: IncomingMessage, fallback: Identity = DEFAULT) {
  const h = req.headers;
  if (h['x-homeroom-dev-as'] != null || h['x-homeroom-dev-role'] != null) {
    return persona(h['x-homeroom-dev-as'] || fallback.name, h['x-homeroom-dev-role'] || 'member');
  }
  // A room's socket from a test, which can send no header (node-sdk.ts).
  if (h.upgrade) {
    const q = new URL(req.url ?? '/', 'http://dev.localhost').searchParams;
    if (q.has('x-homeroom-dev-role')) return persona(q.get('x-homeroom-dev-as'), q.get('x-homeroom-dev-role'));
  }
  const c = cookieValue(h.cookie);
  if (c) {
    const [name, role] = c.split(':');
    return persona(name, role);
  }
  return persona(fallback.name, fallback.role);
}

/** A page's `?as=&role=`: the cookie to set, or null when it names nobody. */
function cookieFromQuery(searchParams: URLSearchParams) {
  const name = searchParams.get('as');
  const role = searchParams.get('role');
  if (name == null && role == null) return null;
  check(name || undefined, role || undefined);
  const p = persona(name || DEFAULT.name, role || 'member');
  return `${COOKIE}=${encodeURIComponent(`${p.username || 'guest'}:${p.visitor ? 'visitor' : p.role}`)}; Path=/; SameSite=Lax; HttpOnly`;
}

export { ROLES, DEFAULT, COOKIE, userId, persona, meet, people, fromRequest, cookieFromQuery, check };
