/**
 * The communities you hid from the desktop sidebar's Recents (#7544).
 *
 * Hiding is a choice about THIS SIDEBAR, not about the community: you stay a
 * member, it is still on the Communities page and in every search, and its
 * votes still reach you. It only stops taking one of Recents' five rows.
 *
 * - KEPT ON THIS BROWSER, per viewer, like the five's own order
 *   (./rail-communities.tsx `platformRailCommunities:v1`). A list written
 *   for anybody else reads as empty.
 * - A HIDDEN ONE YOU ARE IN STILL HAS A ROW while you are on its page or its
 *   app runs (`railRows` leads with it), so its places are never out of
 *   reach; it goes again when you leave.
 * - NEVER BOTH PINNED AND HIDDEN: only a row that is not pinned offers Hide,
 *   and pinning a hidden one shows it (./pin-actions.ts).
 * - NOTHING HIDDEN IS SILENT: Recents ends with one line, "2 hidden", which
 *   carries the votes the hidden ones wait on you for and opens the list
 *   that brings each back (./rail-communities.tsx `RailHiddenLine`).
 *
 * NOTHING HERE MAY BE CALLED DURING AN INITIAL RENDER: the store starts
 * empty, which is what the prerendered document shows, and the sidebar reads
 * storage in an effect.
 */

import { createStore } from '../../lib/plain-store.js';

const KEY = 'platformRailHidden:v1';

export interface RailHiddenState {
  /** Whose list `slugs` is. */
  viewer: string | null;
  slugs: string[];
  /** The one just shown again, which Recents puts first; cleared once it has. */
  restored: string | null;
}

const INITIAL: RailHiddenState = { viewer: null, slugs: [], restored: null };

export const railHiddenStore = createStore(INITIAL);

function stored(viewer: string | null): string[] {
  if (!viewer) return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) || 'null');
    return raw && raw.viewer === viewer && Array.isArray(raw.slugs)
      ? raw.slugs.filter((s: unknown): s is string => typeof s === 'string')
      : [];
  } catch {
    return [];
  }
}

function save(viewer: string | null, slugs: string[]): void {
  if (!viewer) return;
  try { window.localStorage.setItem(KEY, JSON.stringify({ viewer, slugs })); } catch { /* the choice lasts this visit */ }
}

/** Read this viewer's list from the browser. From an effect, never a render. */
export function readHidden(viewer: string | null): void {
  railHiddenStore.set({ viewer, slugs: stored(viewer), restored: null });
}

export function isHidden(slug: string): boolean {
  return railHiddenStore.get().slugs.includes(slug);
}

/**
 * The hidden ones the line counts: still yours and not pinned, in the order
 * they were hidden. `list` is every community you are in. Pure.
 */
export function hiddenRows(hidden: readonly string[], list: readonly string[] | null, pinned: readonly string[] = []): string[] {
  if (!list) return [];
  return hidden.filter((slug, at) => list.includes(slug) && !pinned.includes(slug) && hidden.indexOf(slug) === at);
}

/**
 * The list after `slug` is hidden: it joins the end, and the ones that are no
 * longer yours (`list`, when it is known) are forgotten, as leaving a
 * community forgets its pin. Pure.
 */
export function withHidden(hidden: readonly string[], slug: string, list: readonly string[] | null = null): string[] {
  const kept = hidden.filter((s) => s !== slug && (!list || list.includes(s)));
  return [...kept, slug];
}

/** Hide a community's row. With nobody signed in nothing is kept. */
export function hideCommunity(slug: string, viewer: string | null, list: readonly string[] | null = null): void {
  if (!slug || !viewer) return;
  const state = railHiddenStore.get();
  const slugs = withHidden(state.viewer === viewer ? state.slugs : stored(viewer), slug, list);
  save(viewer, slugs);
  railHiddenStore.set({ viewer, slugs, restored: null });
}

/**
 * Show it again. `first` puts it at the top of Recents' five, so the row is
 * there to see whatever the five held; a pin has its own place and passes
 * false.
 */
export function showCommunity(slug: string, viewer: string | null, first = true): void {
  const state = railHiddenStore.get();
  if (!viewer || state.viewer !== viewer || !state.slugs.includes(slug)) return;
  const slugs = state.slugs.filter((s) => s !== slug);
  save(viewer, slugs);
  railHiddenStore.set({ viewer, slugs, restored: first ? slug : null });
}

/** Recents has placed the one shown again. */
export function clearRestored(): void {
  if (railHiddenStore.get().restored) railHiddenStore.set({ restored: null });
}
