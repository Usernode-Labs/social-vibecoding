/**
 * THE WORKSHOP'S LIST, DRAGGED AWAY (1 Dec 2026). The line between the list
 * and the column beside it (./side-divider.tsx) snaps the list away as the
 * Homeroom bot tab's does (#6963, ../../ai/list-closed.ts): dragged past the
 * list's floor by the same distance (../../side-panel/resize.ts `snapsAway`),
 * the list goes and the column takes the Workshop's width; dragged back out,
 * a double-click, the opposite arrow key, or the list button in the column's
 * head brings it back. The choice is this device's, under the Workshop's own
 * key, apart from the tab's: hiding one list never hides the other.
 *
 * `drawn` counts the dividers on screen (the chat beside the list, the empty
 * box, an item's panel: one at a time, but one can mount before the last
 * unmounts). The list is hidden only while one is, so the choice waits on a
 * narrow window, the board's other tabs and every other page. While it is,
 * <html> carries `data-ws-list-closed`, which app.css lays the page out by;
 * <html> because it is not React-owned (main.tsx hydrates <body>).
 *
 * The server snapshot is false, so the prerender and the first client render
 * carry the split and hydration has nothing to disagree about.
 */

import { useSyncExternalStore } from 'react';

import { readListClosed, writeListClosed } from '../../side-panel/resize';
import type { ListScope } from '../../ai/list-closed';

export const WS_LIST_CLOSED_KEY = 'homeroom:ws-side-list-closed';

let closed: boolean | null = null;
let drawn = 0;
const listeners = new Set<() => void>();

function isClosed(): boolean {
  if (closed == null) closed = readListClosed(undefined, WS_LIST_CLOSED_KEY);
  return closed;
}

/** Is the list hidden on screen now: chosen, and a divider drawn? */
export function wsListHidden(): boolean {
  return drawn > 0 && isClosed();
}

function sync(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.toggleAttribute('data-ws-list-closed', wsListHidden());
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Hide the list, or bring it back, and keep that on this device. */
export function setWsListClosed(next: boolean): void {
  if (isClosed() === next) return;
  closed = next;
  writeListClosed(next, undefined, WS_LIST_CLOSED_KEY);
  sync();
}

/** A divider is on screen; returns its leaving. */
export function drawWsDivider(): () => void {
  drawn += 1;
  sync();
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    drawn -= 1;
    sync();
  };
}

export function useWsListHidden(): boolean {
  return useSyncExternalStore(subscribe, wsListHidden, () => false);
}

/** What the column's heads bring back (../../ai/list-closed.ts ListScopeContext). */
export const WS_LIST: ListScope = { subscribe, shows: wsListHidden, restore: () => setWsListClosed(false) };

/** For tests: forget the cached choice and the dividers. */
export function resetWsListClosed(): void {
  closed = null;
  drawn = 0;
  sync();
}
