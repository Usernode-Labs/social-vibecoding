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

import { useEffect, useSyncExternalStore } from 'react';

import { readListClosed, writeListClosed } from '../../side-panel/resize';
import type { ListScope } from '../../ai/list-closed';
import { closeDetail } from '../../ai/detail';
import { previewArrangement, type DetailLayout } from '../../detail/arrangement';

export const WS_LIST_CLOSED_KEY = 'homeroom:ws-side-list-closed';

let closed: boolean | null = null;
let drawn = 0;
/**
 * A PREVIEW BESIDE THE COLUMN (1 Dec 2026). What a thread opened to read
 * (a design, a plan, a change's before and after) stands beside it as on the
 * Homeroom bot tab: where the Workshop's room holds the List, the thread and
 * the preview, the three side by side, the List at its floor
 * (`data-ws-preview="three"`); where it does not, the thread and the preview
 * in halves and the List stepped aside (`aside`, drawn as the List put
 * away). `aside` is never kept: the preview closing brings the List back.
 */
let aside = false;
let previewAt: DetailLayout | null = null;
/**
 * THE CHAT OVER THE WORKSHOP (4 Dec 2026). Where there is no room beside
 * the Workshop for the chat (a window under 1180px, a phone, the board's
 * columns), New chat and a private thread's row used to leave the project
 * for the All workshop threads page. They open here now, in the Workshop's
 * own place: the column takes its width as it does with the List put away,
 * and the list button in the column's head, or Back, brings the Workshop
 * back. `over` is the way back while that is so (./workshop.tsx), and is
 * never kept: it is one visit's.
 */
let over: (() => void) | null = null;
const listeners = new Set<() => void>();

function isClosed(): boolean {
  if (closed == null) closed = readListClosed(undefined, WS_LIST_CLOSED_KEY);
  return closed;
}

/** Is the list hidden on screen now: chosen, and a divider drawn? */
export function wsListHidden(): boolean {
  return !!over || (drawn > 0 && (isClosed() || aside));
}

/** Is the chat drawn over the Workshop now (no room beside it)? */
export function wsChatOver(): boolean {
  return !!over;
}

/**
 * The chat stands over the Workshop; `leave` is its way back to it. Returns
 * its going.
 */
export function showWsChatOver(leave: () => void): () => void {
  over = leave;
  sync();
  return () => {
    if (over !== leave) return;
    over = null;
    sync();
  };
}

function sync(): void {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.toggleAttribute('data-ws-list-closed', wsListHidden());
    root.toggleAttribute('data-ws-chat-over', !!over);
    const at = drawn > 0 ? previewAt : null;
    if (at) root.setAttribute('data-ws-preview', at);
    else root.removeAttribute('data-ws-preview');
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

/**
 * Bring the List back. Stepped aside for a preview, it comes back by closing
 * the preview, as the bot tab's does (the tab, or the preview's ×).
 */
export function restoreWsList(): void {
  if (aside) closeDetail();
  // Over the Workshop the chat is the one thing hiding it: leaving it is the
  // way back, and the device's own choice for a wide window is left alone.
  if (over) { over(); return; }
  setWsListClosed(false);
}

/** What the column's heads bring back (../../ai/list-closed.ts ListScopeContext). */
export const WS_LIST: ListScope = { subscribe, shows: wsListHidden, restore: restoreWsList };

/**
 * Pure for tests and the hook: set where a preview stands beside the column
 * (null: none), by the one rule the bot tab asks (previewArrangement).
 * Returns what is drawn.
 */
export function placeWsPreview(fits: DetailLayout | null): DetailLayout | null {
  const preview = fits != null;
  const { layout, listAside } = previewArrangement({
    closed: isClosed(), open: true, preview, fits: fits ?? 'halves', phone: fits === 'full',
  });
  const nextAside = preview && listAside && !isClosed();
  const nextAt = preview ? layout : null;
  if (nextAside === aside && nextAt === previewAt) return nextAt;
  aside = nextAside;
  previewAt = nextAt;
  sync();
  return nextAt;
}

/**
 * A column beside the List (an item's panel, the chat) with a preview in it
 * or not: the List steps aside, or narrows to its floor, while it is, and
 * comes back when it goes. One column at a time, as the dividers are.
 */
export function useWsPreview(fits: DetailLayout | null): void {
  useEffect(() => {
    placeWsPreview(fits);
  }, [fits]);
  useEffect(() => () => { placeWsPreview(null); }, []);
}

/** For tests: forget the cached choice and the dividers. */
export function resetWsListClosed(): void {
  closed = null;
  drawn = 0;
  aside = false;
  previewAt = null;
  over = null;
  sync();
}
