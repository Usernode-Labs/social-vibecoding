/**
 * WHERE A PREVIEW STANDS BESIDE A THREAD, DECIDED ONCE (1 Dec 2026). The
 * Homeroom bot tab opens what a thread shows (a design, a plan, a change's
 * before and after: ./detail-pane.tsx) in a column beside it, and the
 * Workshop does the same beside its List. Both pages ask these two pure
 * functions, each measuring its OWN room:
 *
 *   previewFit         three    list | thread | preview, where the three
 *                               columns' floors fit in the page's room
 *                      halves   thread | preview, where they do not
 *                      full     the preview takes the whole screen (a phone)
 *
 *   previewArrangement what is drawn, given the person's choice to put the
 *                      list away: and whether the list steps aside for it
 *
 * The bot tab's room is the window (its rail is in its floors); the
 * Workshop's is the box its List starts in, to the window's far edge, so a
 * folded sidebar gives it the columns sooner. Nothing here reads the DOM but
 * the measuring hook at the end.
 */

import { useEffect, useState } from 'react';

export type DetailLayout = 'three' | 'halves' | 'full';

/** The narrowest each column is drawn in three, and what stands around them, in px. */
export interface PreviewFloors {
  list: number;
  thread: number;
  preview: number;
  /** The page's own chrome between and around the three (rail, insets, gaps). */
  chrome: number;
}

/**
 * The bot tab: the list's 480px, the thread's 320px and the preview's 360px
 * (app.css THE WIDTHS), the 212px rail and the tab's edges. They add to the
 * 1500px the tab has always made three columns from (THREE_COLUMNS).
 */
export const BOT_FLOORS: PreviewFloors = { list: 480, thread: 320, preview: 360, chrome: 340 };

/**
 * The Workshop, measured from where its List starts: the List's own floor
 * (360px, ./../dev-board/workshop/side-divider.tsx LIST_MIN), a thread and a
 * preview, and the gap after the List and the column's end inset. A 1440px
 * window beside the 212px sidebar has the room; 1280px does not.
 */
export const WORKSHOP_FLOORS: PreviewFloors = { list: 360, thread: 360, preview: 380, chrome: 52 };

/** What a page's room has to be for its three columns. */
export function threeNeeds(floors: PreviewFloors): number {
  return floors.list + floors.thread + floors.preview + floors.chrome;
}

/** Pure: how a preview stands beside the thread in this much room. */
export function previewFit({ phone, room, floors }: {
  /** A phone (under 768px): the preview takes the whole screen. */
  phone: boolean;
  /** The page's own room, in px; 0 before it has been measured. */
  room: number;
  floors: PreviewFloors;
}): DetailLayout {
  if (phone) return 'full';
  return room >= threeNeeds(floors) ? 'three' : 'halves';
}

/**
 * Pure: what is drawn (24 Nov 2026, from ../ai/list-closed.ts). `fits` is
 * what the room makes of a preview (above). The list's line snaps the list
 * away beside no preview, or beside one where three columns fit; put away
 * there, the list leaves the thread and the preview in halves, as a narrower
 * page draws them. Where the room makes halves, or on a phone, the choice
 * changes nothing and waits. `listAside`: the list is not drawn, either
 * because it was put away or because a preview in halves needs its room. A
 * preview's leaving ends the second: the list comes back by itself.
 */
export function previewArrangement({ closed, open, preview, fits, phone }: {
  /** The choice: the list is put away. */
  closed: boolean;
  /** Something is open beside the list on a wide screen. */
  open: boolean;
  /** A preview is beside the thread. */
  preview: boolean;
  fits: DetailLayout;
  phone: boolean;
}): { snaps: boolean; oneUp: boolean; layout: DetailLayout; listAside: boolean } {
  const snaps = !preview || fits === 'three';
  const oneUp = closed && open && snaps && !phone;
  const layout: DetailLayout = preview && oneUp ? 'halves' : fits;
  const listAside = !phone && open && (oneUp || (preview && layout === 'halves'));
  return { snaps, oneUp, layout, listAside };
}

/**
 * A page's room, measured now and whenever the window changes. `measure`
 * reads the page's own box; without one, the room is the window. 0 on the
 * server and in the first client render, so hydration agrees (halves).
 */
export function useRoom(measure?: () => number | null): number {
  const [room, setRoom] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const sync = () => {
      const own = measure ? measure() : null;
      setRoom(Math.round(own != null && own > 0 ? own : window.innerWidth || 0));
    };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [measure]);
  return room;
}

/**
 * The Workshop's room: from where its List starts to the window's far edge
 * (the left one in a right-to-left page). The List keeps its box while it is
 * put away (app.css hides it with `visibility`), so the room does not jump
 * when it steps aside. Null while there is no List to measure from.
 */
export function workshopRoom(): number | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  // The Workshop's list, or All workshop threads', the same list with every
  // project (../ai/index.tsx): whichever is on screen.
  const list = [document.querySelector<HTMLElement>('#ai-screen:not(.hidden) > .dev-ws'), document.getElementById('dev-workshop')]
    .find((el) => !!el && (el.getBoundingClientRect().width > 0 || el.getBoundingClientRect().height > 0));
  if (!list) return null;
  const box = list.getBoundingClientRect();
  const rtl = getComputedStyle(list).direction === 'rtl';
  return rtl ? box.right : window.innerWidth - box.left;
}
