// `homeroom/test`: what an app's tests import under `social-vibecoding app
// test`. The page's own SDK (node-sdk.ts) for one person against the dev
// host the command started, and the database's reset.
//
//   import { as, reset } from 'homeroom/test';
//   const ana = as('ana');                 // a member named ana
//   const boss = as('boss', 'admin');      // 'member' | 'admin' | 'signed_in' | 'guest' | 'visitor'
//   await ana.table('notes').create({ body: 'Hi' });
//   await ana.people();                    // the members: dev, ana, ben, cleo and whoever has asked
//   const stop = ana.table('notes').live({}, (rows) => { ... });   // ends with the file's tests
//   await reset();                         // every table empty again

import { homeroomFor, closeLive } from './node-sdk.ts';
import { ROLES, check, type Role } from './persona.ts';
import { after } from 'node:test';

// When a file's tests are done, its live lists end with them, stopped or
// not, so the file's process can finish.
after(closeLive);

/** The dev host's address (HOMEROOM_DEV_URL, set by `app test`). */
export const url = process.env.HOMEROOM_DEV_URL || '';

function need() {
  if (!url) throw new Error('homeroom/test runs under `social-vibecoding app test`, which starts the dev host and sets HOMEROOM_DEV_URL');
}

const people = new Map<string, ReturnType<typeof homeroomFor>>();

/** The SDK as `name` with `role` (default 'member'): table(), me(), people(), HomeroomError. */
export function as(name = 'dev', role: Role = 'member') {
  need();
  if (!ROLES.includes(role)) throw new Error(`role is one of ${ROLES.join(', ')}`);
  const nameless = role === 'guest' || role === 'visitor';
  if (!nameless) check(name, role);
  const key = nameless ? role : `${name}:${role}`;
  const cached = people.get(key);
  if (cached) return cached;

  const headers: Record<string, string> = nameless ? { 'x-homeroom-dev-role': role } : { 'x-homeroom-dev-as': name, 'x-homeroom-dev-role': role };
  const sdk = homeroomFor(url, { headers });
  people.set(key, sdk);
  return sdk;
}

/** Someone not signed in, whom the app is not shared with. */
export function guest() {
  return as(undefined, 'guest');
}

/** Someone outside the project whom the app is shared with. */
export function visitor() {
  return as(undefined, 'visitor');
}

/** Empties every table of the app (its schema stays). */
export async function reset() {
  need();
  const res = await fetch(new URL('/__homeroom_dev/reset', url), { method: 'POST' });
  if (!res.ok) throw new Error(`reset failed: ${res.status}`);
}
