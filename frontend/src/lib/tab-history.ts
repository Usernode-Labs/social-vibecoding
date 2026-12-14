/**
 * THE PAGES INSIDE A COMMUNITY, AS BACK STEPS.
 *
 * A project's page has five places — Hub, Discussion, Needs you, Workshop and
 * All items — and the Communities screen has its list and the Needs you page.
 * The page they are on is React state (`tab` in DevWorkshop and in
 * workshopStore), not part of the address, so until now moving between them
 * left no trace in the browser: the next Back left the community altogether
 * and landed on whatever came before it (the home screen, the community list,
 * a previous app). The viewer was reading the Workshop and pressing Back put
 * them on Home.
 *
 * ── One record per page change, at the same address ────────────────────
 *
 * A page change pushes one history record at the SAME address, naming the tab
 * it shows. The address is deliberately unchanged: every page keeps its URL, a
 * copied link and a reload behave exactly as before, and `?ws=` deep links
 * keep working. The record exists only so Back has somewhere to land, and the
 * entry it was pressed from is stamped with its own tab first, so Back
 * returns to the page you left and Forward walks the pages in order.
 *
 * Popping between two of these records must not reach the shell router
 * (`App._routeFromHash`), the same rule `lib/back-stack.ts` states for
 * dialogs: re-running the router at an unchanged address rebuilds
 * `#dev-workshop` from scratch and blanks the page for a moment. The
 * listener at the bottom of `useBackTabs` runs in the capture phase and stops
 * the event when the traversal stayed at the same address and the page is on
 * screen.
 *
 * ── Scopes and standing down ───────────────────────────────────────────
 *
 * Records carry their scope (`app:<slug>`, `communities`) so a project's tab
 * cannot be applied to another page that happens to be mounted. They stand
 * down entirely when there is no window (the SSG prerender), in the side
 * panel beside a running app (its history is the top window's), and while a
 * dialog or sheet holds a record in `lib/back-stack.ts` — the open surface
 * keeps the next Back.
 *
 * The hook touches `window` only from effects and handlers, and mounts with
 * `useEffect`, not `useLayoutEffect`, so the prerender stays silent.
 */

import { useEffect, useRef } from 'react';

import { backStack } from './back-stack';
import { isEmbeddedPanel } from './side-panel-mode';

/** The tab key this history entry shows (see `recordTabMove`). */
export const TAB_STATE_KEY = '__unTab';
/** Which page the record belongs to: `app:<slug>` or `communities`. */
export const TAB_SCOPE_KEY = '__unTabScope';
/** The address the record was written at; a traversal that moved is not ours. */
export const TAB_HREF_KEY = '__unTabHref';

type State = Record<string, unknown>;

/** The browser's address, or null where the host has none (the prerender). */
function address(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.location ? window.location.href : null;
  } catch {
    return null;
  }
}

/** Whether a record may be written or read at all right now. */
function enabled(): boolean {
  if (typeof window === 'undefined') return false;
  if (isEmbeddedPanel()) return false;
  const stack = backStack();
  return !(stack && stack.size > 0);
}

function readState(): State | null {
  if (typeof window === 'undefined') return null;
  try {
    const state = window.history ? window.history.state : null;
    return state && typeof state === 'object' ? (state as State) : null;
  } catch {
    return null;
  }
}

function writeState(state: State): void {
  try {
    window.history.replaceState(state, '');
  } catch {
    /* A history a sandbox will not let us write is not worth throwing over. */
  }
}

/** Stamp the entry the page is standing on with the tab it shows. */
function stamp(scope: string, tab: string): void {
  if (!enabled()) return;
  const href = address();
  if (href === null) return;
  const prev = readState() || {};
  writeState({ ...prev, [TAB_STATE_KEY]: tab, [TAB_SCOPE_KEY]: scope, [TAB_HREF_KEY]: href });
}

/**
 * A page change: the entry being left remembers its tab, and one record is
 * pushed at the same address carrying the tab it opens. A move to the page
 * already showing records nothing.
 */
export function recordTabMove(scope: string | null, from: string, to: string): void {
  if (!scope || from === to || !enabled()) return;
  const href = address();
  if (href === null) return;
  const prev = readState() || {};
  // The entry being left has to say which page it was, or Back onto it would
  // find no answer and leave the reader where they started.
  writeState({ ...prev, [TAB_STATE_KEY]: from, [TAB_SCOPE_KEY]: scope, [TAB_HREF_KEY]: href });
  try {
    const landed = readState() || {};
    window.history.pushState({ ...landed, [TAB_STATE_KEY]: to }, '');
  } catch {
    /* See writeState. */
  }
}

/** The tab the entry the page is standing on names, for this scope. */
export function tabFromEntry(scope: string | null): string | null {
  if (!scope || !enabled()) return null;
  const state = readState();
  if (!state || state[TAB_SCOPE_KEY] !== scope) return null;
  const tab = state[TAB_STATE_KEY];
  return typeof tab === 'string' ? tab : null;
}

export interface TabPop {
  /** The tab the entry a traversal landed on names. */
  tab: string;
  /** Whether the address stayed where it was (so the router has nothing to do). */
  inPlace: boolean;
}

/** What a traversal landed on, when it is a record of this page. */
export function tabFromPop(scope: string | null): TabPop | null {
  const tab = tabFromEntry(scope);
  if (tab === null) return null;
  const state = readState();
  const href = state && typeof state[TAB_HREF_KEY] === 'string' ? state[TAB_HREF_KEY] : null;
  return { tab, inPlace: href !== null && href === address() };
}

/**
 * The React half: stamp the entry as the page commits a tab, seed the page
 * from the entry it loads on (a reload or a remount), and apply the tab a
 * Back or Forward lands on. `active` says the page is the one on screen, so
 * the shell router is only stopped for it.
 */
export function useBackTabs(
  scope: string | null,
  tab: string,
  applyTab: (tab: string) => void,
  active = true,
): void {
  const applyRef = useRef(applyTab);
  const tabRef = useRef(tab);
  const activeRef = useRef(active);
  applyRef.current = applyTab;
  tabRef.current = tab;
  activeRef.current = active;

  // Seed from the entry this page loaded on: a reload on a tab record
  // reopens that page rather than the tab remembered elsewhere.
  useEffect(() => {
    if (!scope) return;
    const entry = tabFromEntry(scope);
    if (entry !== null && entry !== tabRef.current) applyRef.current(entry);
  }, [scope]);

  // The page has committed a tab: the entry it is on now shows it, so Back
  // from the next page lands here with an answer.
  useEffect(() => {
    if (!scope || !active) return;
    stamp(scope, tab);
  }, [scope, tab, active]);

  // A traversal onto one of this page's records applies the tab it names.
  // Same-address traversals never reach the shell router, exactly as
  // `lib/back-stack.ts` does for dialogs.
  useEffect(() => {
    if (!scope) return;
    const onPop = (event: PopStateEvent) => {
      const landed = tabFromPop(scope);
      if (!landed) return;
      if (landed.tab !== tabRef.current) applyRef.current(landed.tab);
      if (landed.inPlace && activeRef.current) event.stopImmediatePropagation();
    };
    window.addEventListener('popstate', onPop, true);
    return () => window.removeEventListener('popstate', onPop, true);
  }, [scope]);
}
