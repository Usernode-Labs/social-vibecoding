/**
 * THE NEW WORKSHOP, AN EXPERIMENT (30 Nov 2026). Off unless the viewer
 * turns it on in Settings › Experimental (../features/settings/
 * new-workshop-control.tsx), and kept on the DEVICE, as Advanced mode is:
 * nothing is stored on the server, and off is exactly the Workshop as it
 * was.
 *
 * On, a project's Workshop is its list: the Workshop place draws what All
 * items drew (AppView._canonicalPlace sends `workshop` to `all`), with no
 * way back and no front page; the list opens as its own view, each section
 * a card with a peek (../features/dev-board/list/list-card.tsx) and every
 * row a picture row; and the filters' Yours is the one switch for your own
 * work on either view ("Assigned to you" and the List's "Only your work"
 * are not offered).
 *
 * `?newWorkshop=1` (or `0`) in the address turns it on (or off) for one
 * visit, never written back: a declared check, which runs with nothing
 * stored, can ask for either. public/js/app-view.js reads the same address
 * and key (AppView._newWorkshop), so the two halves always agree.
 *
 * The first render is off (the prerender's, and any hydrating one's); a
 * page reads the device after it mounts.
 */

import { useEffect, useSyncExternalStore } from 'react';

/** The device's setting: '1' on; anything else, or nothing, off. */
export const NEW_WORKSHOP_KEY = 'homeroom:newWorkshop';

/** Sent when the switch moves, so a page already up redraws. */
export const NEW_WORKSHOP_EVENT = 'usernode:new-workshop';

/** Pure: what an address asks for (`?newWorkshop=1` or `0`), or null when it names nothing. */
export function workshopAsked(search: string | null | undefined): boolean | null {
  let asked: string | null = null;
  try { asked = new URLSearchParams(String(search || '')).get('newWorkshop'); } catch { asked = null; }
  return asked === '1' ? true : asked === '0' ? false : null;
}

/** Whether the new Workshop is on here: the address for this visit, else the device. */
export function newWorkshopOn(): boolean {
  if (forced !== null) return forced;
  if (typeof window === 'undefined') return false;
  const asked = workshopAsked(window.location.search);
  if (asked !== null) return asked;
  try { return window.localStorage.getItem(NEW_WORKSHOP_KEY) === '1'; } catch { return false; }
}

/** Turn it on or off on this device; false when the device would not keep it. */
export function saveNewWorkshop(on: boolean): boolean {
  try {
    if (on) window.localStorage.setItem(NEW_WORKSHOP_KEY, '1');
    else window.localStorage.removeItem(NEW_WORKSHOP_KEY);
  } catch {
    return false;
  }
  try { window.dispatchEvent(new CustomEvent(NEW_WORKSHOP_EVENT, { detail: { on } })); } catch { /* the next page reads it */ }
  return true;
}

let forced: boolean | null = null;
let mounted = false;
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onChange = () => fn();
  const onStorage = (event: StorageEvent) => { if (event.key === NEW_WORKSHOP_KEY || event.key === null) fn(); };
  window.addEventListener(NEW_WORKSHOP_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener(NEW_WORKSHOP_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** Whether the new Workshop is on: off in the first render, the device's once mounted. */
export function useNewWorkshop(): boolean {
  const value = useSyncExternalStore(subscribe, () => (mounted ? newWorkshopOn() : forced ?? false), () => forced ?? false);
  useEffect(() => {
    if (mounted) return;
    mounted = true;
    listeners.forEach((fn) => fn());
  }, []);
  return value;
}

/** For a test: hold it on or off (null to read the address and the device again). */
export function setNewWorkshopForTest(on: boolean | null): void {
  forced = on;
  listeners.forEach((fn) => fn());
}
