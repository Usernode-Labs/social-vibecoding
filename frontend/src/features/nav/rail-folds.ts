/**
 * THE SIDEBAR'S TWO PARTS FOLD (request #7543, 11 Dec 2026).
 *
 * On the desktop the sidebar is the main navigation, then the communities
 * you pinned under a Pinned heading (./rail-pinned.tsx) and the ones you
 * opened lately under Recents (./rail-communities.tsx). Each heading is a
 * button that folds its part shut and open. This file keeps which parts are
 * shut.
 *
 * ── What a folded part still shows ───────────────────────────────────
 *
 * Its heading, the community you are in with its places (you never lose
 * your place), and on the heading the count of what waits for you in the
 * rows put away, so a folded part does not hide that something asks for
 * you. A row put away is marked `data-rail-away` and app.css hides it, and
 * the part nested under it, only while the menu is open or peeked: the strip
 * of icons draws no headings, so it ignores the fold and keeps every logo.
 *
 * ── Where the choice is kept ─────────────────────────────────────────
 *
 * In this browser, per person: `{ owner, shut }` under one key. Another
 * person's record is not read, so they start with every part open. It is
 * read in an effect once the viewer is named, never during a render: the
 * prerender and the first client render both draw every part open. A
 * browser that refuses storage folds for the visit and forgets.
 */

import { useEffect } from 'react';

import { createStore } from '../../lib/plain-store.js';
import { useStoreState } from '../../lib/use-store-state';
import { navStore } from './nav-store.js';

export type RailPart = 'pinned' | 'recents';

const PARTS: readonly RailPart[] = ['pinned', 'recents'];

const KEY = 'usernode_rail_folds_v1';

interface Folds { owner: string | null; shut: RailPart[] }

export const railFoldsStore = createStore({ owner: null, shut: [] } as Folds);

/** The parts `viewer` left shut in this browser. */
export function readRailFolds(viewer: string | null): RailPart[] {
  if (!viewer) return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) || 'null');
    if (!raw || raw.owner !== viewer || !Array.isArray(raw.shut)) return [];
    return PARTS.filter((part) => raw.shut.includes(part));
  } catch {
    return [];
  }
}

/** The parts shut after `part` is pressed. Pure. */
export function foldsAfter(shut: readonly RailPart[], part: RailPart): RailPart[] {
  return PARTS.filter((p) => (p === part ? !shut.includes(p) : shut.includes(p)));
}

/** Fold `part` shut, or open again, and keep the choice for `viewer`. */
export function toggleRailFold(part: RailPart, viewer: string | null): void {
  const now = railFoldsStore.get() as Folds;
  const shut = foldsAfter(now.owner === viewer ? now.shut : [], part);
  railFoldsStore.set({ owner: viewer, shut });
  if (!viewer) return;
  try { window.localStorage.setItem(KEY, JSON.stringify({ owner: viewer, shut })); } catch { /* folded for this visit */ }
}

/**
 * Whether `part` is folded, and the press that turns it. Open on the first
 * render whatever was kept; the kept choice lands in an effect.
 */
export function useRailFold(part: RailPart): { folded: boolean; toggle: () => void } {
  const { viewer } = useStoreState(navStore) as { viewer: string | null };
  const folds = useStoreState(railFoldsStore) as Folds;
  useEffect(() => {
    if ((railFoldsStore.get() as Folds).owner === viewer) return;
    railFoldsStore.set({ owner: viewer, shut: readRailFolds(viewer) });
  }, [viewer]);
  return {
    folded: !!viewer && folds.owner === viewer && folds.shut.includes(part),
    toggle: () => toggleRailFold(part, viewer),
  };
}

/**
 * What waits for you in the rows a folded part put away: the votes of every
 * community in it but the one you are in, whose row stays. Pure.
 */
export function awayCount(
  slugs: readonly string[],
  inside: readonly (string | null)[],
  info: Record<string, { needs?: number | null; unchosen?: boolean } | undefined>,
): number {
  let total = 0;
  for (const slug of slugs) {
    if (inside.includes(slug)) continue;
    const c = info[slug];
    if (c && !c.unchosen) total += Number(c.needs) || 0;
  }
  return total;
}
