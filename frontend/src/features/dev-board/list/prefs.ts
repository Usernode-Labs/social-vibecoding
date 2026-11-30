/**
 * HOW A PERSON READS THE WORKSHOP (28 Nov 2026): the list (./board-list.tsx)
 * or the board's columns. It is theirs and kept in this browser, so the
 * page opens the way they left it. (30 Nov 2026: the list's own "Only your
 * work" is gone: the viewer's own work alone is the filters' Yours chip, on
 * either view, kept with the board's other filters, so this file no longer
 * keeps it. Which of the list's cards are open is the list's own,
 * ./board-list.tsx.)
 *
 * 30 Nov 2026: THE LIST IS THE WORKSHOP'S OWN VIEW, and the board is one
 * press away. It was All items, a page under the Workshop that opened as
 * the board; the Workshop draws it now and opens as the list, unless the
 * viewer chose the board. What is stored is the viewer's choice; with none,
 * a viewer who last left the Dev screen on the retired Board view mode
 * (AppView._storedBoardPreference, which opened All items) opens on the
 * board, as that mode meant the columns.
 *
 * `?board=list` (or `board`) in the address names the view for one visit,
 * as `?ws=` names the page: a link to the list opens the list, and a
 * declared check, which runs with nothing stored, can ask for it. The
 * board's old addresses ask for the board the same way (viewAsked: All
 * items' `?ws=all`, the retired `?view=kanban`; and the routes AppView
 * hands over, `_boardViewForVisit`). None is ever written back.
 *
 * Nothing is read in the first render, which is the prerender's and any
 * hydrating one's: the page starts as the list and `usePrefs` reads what
 * is stored after it mounts.
 */

import { useEffect, useSyncExternalStore } from 'react';

export type BoardView = 'board' | 'list';

export interface BoardPrefs {
  view: BoardView;
}

export const DEFAULT_PREFS: BoardPrefs = {
  view: 'list',
};

const KEYS = {
  view: 'devBoardView',
} as const;

/** Where "Only your work" was kept until 30 Nov 2026: dropped on the first load. */
const RETIRED_YOURS_KEY = 'devBoardYours';

let prefs: BoardPrefs = DEFAULT_PREFS;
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
 * Pure: the view an address asks for, or null when it names none.
 * `?board=list` or `?board=board` names it; otherwise one of the board's
 * old addresses asks for the board: All items' `?ws=all`, which opened as
 * the board, and the retired `?view=kanban`.
 */
export function viewAsked(search: string | null | undefined): BoardView | null {
  let params: URLSearchParams | null = null;
  try { params = new URLSearchParams(String(search || '')); } catch { params = null; }
  if (!params) return null;
  const asked = params.get('board');
  if (asked === 'list' || asked === 'board') return asked;
  if (params.get('ws') === 'all' || params.get('view') === 'kanban') return 'board';
  return null;
}

/** The board a route asked AppView for (`#app/<slug>/board`), for this visit. */
function routeAsked(): BoardView | null {
  const view = (window as unknown as { AppView?: { _boardViewForVisit?: unknown } }).AppView?._boardViewForVisit;
  return view === 'board' ? 'board' : null;
}

/**
 * Pure: what was stored, read as a view. Nothing stored is the list, unless
 * the viewer's retired view mode was the Board (`boardBefore`).
 */
export function storedView(value: string | null, boardBefore = false): BoardView {
  if (value === 'board' || value === 'list') return value;
  return boardBefore ? 'board' : 'list';
}

/** The retired Board view mode, stored before the Workshop (AppView._storedBoardPreference). */
function boardBefore(): boolean {
  const view = (window as unknown as { AppView?: { _storedBoardPreference?: () => boolean } }).AppView;
  try { return !!view?._storedBoardPreference?.(); } catch { return false; }
}

function onRouteAsked(event: Event): void {
  const view = (event as CustomEvent<{ view?: unknown } | null>).detail?.view;
  if (view !== 'board' && view !== 'list') return;
  prefs = { view };
  listeners.forEach((fn) => fn());
}

function load(): void {
  if (loaded || typeof window === 'undefined') return;
  loaded = true;
  const asked = viewAsked(window.location.search) || routeAsked();
  prefs = {
    view: asked || storedView(stored(KEYS.view), boardBefore()),
  };
  store(RETIRED_YOURS_KEY, null);
  // A board link followed while the page is up (AppView._askBoardView).
  window.addEventListener('usernode:board-view', onRouteAsked);
  listeners.forEach((fn) => fn());
}

export function setPrefs(patch: { view?: BoardView }): void {
  load();
  prefs = { view: patch.view ?? prefs.view };
  if (patch.view) store(KEYS.view, patch.view);
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/**
 * The viewer's choices: the defaults in the first render, theirs once
 * mounted. (The server snapshot is what is held, which is the defaults
 * until something is read: the Workshop mounts client-side and never
 * hydrates, so only a test's static render reads it.)
 */
export function usePrefs(): BoardPrefs {
  const value = useSyncExternalStore(subscribe, () => prefs, () => prefs);
  useEffect(() => { load(); }, []);
  return value;
}

/** For a test's static render: the view an address would ask for. */
export function setPrefsForTest(patch: { view: BoardView }): void {
  prefs = { view: patch.view };
}

/** For a test: forget what was read. */
export function resetPrefsForTest(): void {
  if (loaded && typeof window !== 'undefined') window.removeEventListener('usernode:board-view', onRouteAsked);
  prefs = DEFAULT_PREFS;
  loaded = false;
}
