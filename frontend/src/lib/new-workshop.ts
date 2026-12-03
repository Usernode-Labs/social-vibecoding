/**
 * THE NEW WORKSHOP IS EVERYONE'S (1 Dec 2026). It began as an experiment
 * (30 Nov 2026), a device switch in Settings › Experimental, off by default;
 * the switch is gone and the new Workshop is the only one offered.
 *
 * A project's Workshop is its list: the Workshop place draws what All items
 * drew (AppView._canonicalPlace sends `workshop` to `all`), with no way back
 * and no front page; the list opens as its own view, each section a card
 * with a peek (../features/dev-board/list/list-card.tsx) and every row a
 * picture row; and the filters' Yours is the one switch for your own work on
 * either view ("Assigned to you" and the List's "Only your work" are not
 * offered).
 *
 * THE ESCAPE HATCH: `?newWorkshop=0` in the address still draws the old
 * Workshop for that one visit, never written back (`?newWorkshop=1`, which
 * declared checks still ask for, is simply the default now).
 * public/js/app-view.js reads the same address (AppView._newWorkshop), so
 * the two halves always agree. TEMPORARY: `?newWorkshop=0`, and the old
 * Workshop's code it reaches, go after 8 Dec 2026, in their own cleanup
 * proposal.
 *
 * The first render is off (the prerender's, and any hydrating one's, as it
 * was while this was a switch); a page turns it on once it mounts, unless the
 * address asks for the old Workshop. The Workshop draws its rows in effects,
 * so the first render has nothing of either to show.
 */

import { useEffect, useSyncExternalStore } from 'react';

/** Pure: what an address asks for (`?newWorkshop=1` or `0`), or null when it names nothing. */
export function workshopAsked(search: string | null | undefined): boolean | null {
  let asked: string | null = null;
  try { asked = new URLSearchParams(String(search || '')).get('newWorkshop'); } catch { asked = null; }
  return asked === '1' ? true : asked === '0' ? false : null;
}

/** Whether the new Workshop is on here: on, unless this visit's address asks for the old one (after 8 Dec 2026: always on). Off with no window: the prerender's. */
export function newWorkshopOn(): boolean {
  if (forced !== null) return forced;
  if (typeof window === 'undefined') return false;
  return workshopAsked(window.location.search) !== false;
}

let forced: boolean | null = null;
let mounted = false;
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Whether the new Workshop is on: off in the first render, on once mounted unless the address says `?newWorkshop=0`. */
export function useNewWorkshop(): boolean {
  const value = useSyncExternalStore(subscribe, () => (mounted ? newWorkshopOn() : forced ?? false), () => forced ?? false);
  useEffect(() => {
    if (mounted) return;
    mounted = true;
    listeners.forEach((fn) => fn());
  }, []);
  return value;
}

/** For a test: hold it on or off (null to read the address again). */
export function setNewWorkshopForTest(on: boolean | null): void {
  forced = on;
  listeners.forEach((fn) => fn());
}
