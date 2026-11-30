/**
 * HOW A PERSON READS ALL ITEMS (28 Nov 2026): the board's columns or the
 * list (./board-list.tsx), and whether the list is narrowed to their own
 * work. Each is theirs and kept in this browser, so the page opens the way
 * they left it. (30 Nov 2026: the list's bands no longer fold, as the
 * Homeroom bot tab's never do, so which were open is no longer kept.)
 *
 * `?board=list` (or `board`) in the address names the view for one visit,
 * as `?ws=` names the page: a link to the list opens the list, and a
 * declared check, which runs with nothing stored, can ask for it. It is
 * read once and never written back.
 *
 * 30 Nov 2026: WITH THE NEW WORKSHOP ON (../../../lib/new-workshop.ts,
 * Settings › Experimental), the list is the Workshop's own view and the
 * board one press away: with nothing chosen it opens as the list (as the
 * board still, for a viewer whose retired view mode was the Board,
 * AppView._storedBoardPreference), and the board's old addresses ask for
 * the board for one visit (`viewAsked`: All items' `?ws=all`, the retired
 * `?view=kanban`; and the routes AppView hands over, `_boardViewForVisit`).
 * Off, nothing here changes: the board is the default. What is stored is
 * the viewer's choice, either way.
 *
 * Nothing is read in the first render, which is the prerender's and any
 * hydrating one's: the page starts as the board and `usePrefs` reads what
 * is stored after it mounts.
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react';

import { newWorkshopOn, useNewWorkshop } from '../../../lib/new-workshop';

export type BoardView = 'board' | 'list';

export interface BoardPrefs {
  view: BoardView;
  /** The list shows only the viewer's own work, as the Homeroom bot tab lists it. */
  yours: boolean;
}

export const DEFAULT_PREFS: BoardPrefs = {
  view: 'board',
  yours: false,
};

const KEYS = {
  view: 'devBoardView',
  yours: 'devBoardYours',
} as const;

/** What is held: the view chosen (or asked for this visit), or null when neither. */
interface Held {
  view: BoardView | null;
  yours: boolean;
}

const NOTHING_HELD: Held = { view: null, yours: false };

let held: Held = NOTHING_HELD;
let loaded = false;
const listeners = new Set<() => void>();

function stored(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function store(key: string, value: string | null): void {
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch { /* a private window keeps it for this visit only */ }
}

/**
 * Pure: the view an address asks for (`?board=list`), or null when it names
 * none. With the new Workshop on (`newWorkshop`), the board's old addresses
 * ask for the board: All items' `?ws=all`, which opened as the board, and
 * the retired `?view=kanban`.
 */
export function viewAsked(search: string | null | undefined, newWorkshop = false): BoardView | null {
  let params: URLSearchParams | null = null;
  try { params = new URLSearchParams(String(search || '')); } catch { params = null; }
  if (!params) return null;
  const asked = params.get('board');
  if (asked === 'list' || asked === 'board') return asked;
  if (newWorkshop && (params.get('ws') === 'all' || params.get('view') === 'kanban')) return 'board';
  return null;
}

/** Pure: what was stored, as a choice: the list or the board, else none. */
export function storedChoice(value: string | null): BoardView | null {
  return value === 'list' || value === 'board' ? value : null;
}

/**
 * Pure: the view with nothing chosen. The board; with the new Workshop on,
 * the list, unless the viewer's retired view mode was the Board.
 */
export function defaultView(newWorkshop: boolean, boardBefore = false): BoardView {
  return newWorkshop && !boardBefore ? 'list' : 'board';
}

/** The board a route asked AppView for (`#app/<slug>/board`), for this visit. */
function routeAsked(): BoardView | null {
  const view = (window as unknown as { AppView?: { _boardViewForVisit?: unknown } }).AppView?._boardViewForVisit;
  return view === 'board' ? 'board' : null;
}

/** The retired Board view mode, stored before the Workshop (AppView._storedBoardPreference). */
function boardBefore(): boolean {
  if (typeof window === 'undefined') return false;
  const view = (window as unknown as { AppView?: { _storedBoardPreference?: () => boolean } }).AppView;
  try { return !!view?._storedBoardPreference?.(); } catch { return false; }
}

function onRouteAsked(event: Event): void {
  const view = (event as CustomEvent<{ view?: unknown } | null>).detail?.view;
  if (view !== 'board' && view !== 'list') return;
  held = { ...held, view };
  listeners.forEach((fn) => fn());
}

function load(): void {
  if (loaded || typeof window === 'undefined') return;
  loaded = true;
  const asked = viewAsked(window.location.search, newWorkshopOn()) || routeAsked();
  held = {
    view: asked || storedChoice(stored(KEYS.view)),
    yours: stored(KEYS.yours) === '1',
  };
  // A board link followed while the page is up (AppView._askBoardView).
  window.addEventListener('usernode:board-view', onRouteAsked);
  listeners.forEach((fn) => fn());
}

export function setPrefs(patch: { view?: BoardView; yours?: boolean }): void {
  load();
  held = { view: patch.view ?? held.view, yours: patch.yours ?? held.yours };
  if (patch.view) store(KEYS.view, patch.view);
  if (patch.yours !== undefined) store(KEYS.yours, patch.yours ? '1' : null);
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** The viewer's choices: the defaults in the first render, theirs once mounted. */
export function usePrefs(): BoardPrefs {
  const now = useSyncExternalStore(subscribe, () => held, () => NOTHING_HELD);
  const newWorkshop = useNewWorkshop();
  useEffect(() => { load(); }, []);
  const before = newWorkshop && loaded ? boardBefore() : false;
  return useMemo(
    () => ({ view: now.view ?? defaultView(newWorkshop, before), yours: now.yours }),
    [now, newWorkshop, before],
  );
}

/** For a test: forget what was read. */
export function resetPrefsForTest(): void {
  if (loaded && typeof window !== 'undefined') window.removeEventListener('usernode:board-view', onRouteAsked);
  held = NOTHING_HELD;
  loaded = false;
}
