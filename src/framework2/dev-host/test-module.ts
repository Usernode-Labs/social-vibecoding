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
//   const game = await ana.room('match', match.id);   // joins; game.state, .players, .me, .act.move({ x: 1 })
//   await game.advance(2);                 // a room's clock stands still in a test until it is moved
//   await game.restart();                  // stopped as by a crash, and back from what was saved
//   await reset();                         // every table empty again

import { homeroomFor, closeLive, type RoomSeen } from './node-sdk.ts';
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

const people = new Map<string, ReturnType<typeof person>>();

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
  const sdk = person(homeroomFor(url, { headers }));
  people.set(key, sdk);
  return sdk;
}

const ROOM_WAIT_MS = 10_000;
const rooms = new Set<{ end(): Promise<void> }>();

/** The person's SDK, whose `room` joins for the length of the file's tests. */
function person(sdk: ReturnType<typeof homeroomFor>) {
  const joined = new Map<string, Promise<TestRoom>>();
  return { ...sdk, room(name: string, id: number) {
    const key = `${name}/${id}`;
    let room = joined.get(key);
    if (!room) {
      room = join(sdk.room(name, id), `room ${key}`, () => joined.delete(key));
      joined.set(key, room);
      room.catch(() => joined.delete(key));
    }
    return room;
  } };
}

type TestRoom = Awaited<ReturnType<typeof join>>;

/** One person in one room, once they are in; throws the refusal of somebody who may not see it. */
async function join(link: ReturnType<ReturnType<typeof homeroomFor>['room']>, what: string, forget: () => void) {
  const stay = link.subscribe(() => {});
  const leave = () => { stay(); forget(); rooms.delete(own); };
  const own = { async end() {
    const over = lost();
    link.send({ t: 'restart' });
    leave();
    await over;
  } };
  rooms.add(own);
  /** Until the connection is gone. */
  const lost = () => (link.get().connected ? new Promise<void>((resolve) => { const stop = link.subscribe(() => { if (!link.get().connected) { stop(); resolve(); } }); }) : Promise.resolve());
  /** Until `test` holds for what this person sees. */
  function until(test: (seen: RoomSeen) => unknown, why = 'the room to be as expected'): Promise<RoomSeen> {
    return new Promise((resolve, reject) => {
      const done = (end: () => void) => { stop(); clearTimeout(timer); end(); };
      const look = () => {
        const seen = link.get();
        if (seen.error) return done(() => reject(seen.error));
        try { if (test(seen)) done(() => resolve(seen)); } catch (err) { done(() => reject(err)); }
      };
      const stop = link.subscribe(look);
      const timer = setTimeout(() => done(() => reject(new Error(`${what}: waited ${ROOM_WAIT_MS / 1000} s for ${why}. It has ${JSON.stringify(link.get().state)}`))), ROOM_WAIT_MS);
      look();
    });
  }
  const back = async (cut: () => void) => {
    const gone = lost();
    cut();
    await gone;
    await until((s) => s.connected, 'it to come back');
  };
  try { await until((s) => s.connected, 'it to open'); } catch (err) { leave(); throw err; }
  return {
    get state() { return link.get().state; },
    get players() { return link.get().players; },
    get me() { return link.get().me; },
    get connected() { return link.get().connected; },
    get error() { return link.get().error; },
    until,
    live: link.live,
    /** Each action by its name: `await room.act.move({ x: 1 })`. */
    act: new Proxy({} as Record<string, (input?: unknown) => Promise<any>>, { get: (_t, action) => (input?: unknown) => link.act(String(action), input) }),
    /** Moves the room's clock: every tick of those seconds runs, and then this person has the state after them. */
    advance: (seconds: number) => link.ask({ t: 'clock', v: seconds }),
    /** Loses this person's connection, and waits until they are back. */
    cut: () => back(link.cut),
    /** Stops the room at once, as a crash would, and waits until it is back from what was saved. */
    restart: () => back(() => link.send({ t: 'restart' })),
    leave,
  };
}

/** Someone not signed in, whom the app is not shared with. */
export function guest() {
  return as(undefined, 'guest');
}

/** Someone outside the project whom the app is shared with. */
export function visitor() {
  return as(undefined, 'visitor');
}

/** Empties every table of the app (its schema stays) and ends every room these tests are in. */
export async function reset() {
  need();
  await Promise.all([...rooms].map((r) => r.end()));
  const res = await fetch(new URL('/__homeroom_dev/reset', url), { method: 'POST' });
  if (!res.ok) throw new Error(`reset failed: ${res.status}`);
}
