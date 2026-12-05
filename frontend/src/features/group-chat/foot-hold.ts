/**
 * THE END OF A THREAD DOES NOT BOUNCE (5 Dec 2026).
 *
 * On a thread's page the reply box is the discussion card's foot: one card,
 * the replies in the scroller and the box under it, outside the scroller
 * (app.css, "THE REPLY BOX IS THE DISCUSSION CARD'S FOOT"). The card runs on
 * 22px under the box and no further. An iPhone lets a scroller be pulled
 * past its end and springs it back, and that pull lifted the card off its
 * foot: a band of the page showed between the two, as deep as the pull, until
 * the spring closed it.
 *
 * A stylesheet cannot switch the bounce off at one end only
 * (`overscroll-behavior` has no per-edge value), and switched off at both the
 * top of a thread would stop dead, which no other page here does. So the
 * scroller says where it is, as the document does for Safari's bar
 * (`data-browser-past-top`): while it is at or near its end it carries
 * `data-foot-held`, and app.css gives that `overscroll-behavior-y: none`.
 * The end holds, the top still bounces.
 *
 * Near is `FOOT_HOLD_PX`, not the last pixel: a flick reaches the end before
 * a mark set on arrival would be read. A thread with less to scroll than
 * twice that holds within half its range, so its top still bounces too.
 */

import { useEffect, type RefObject } from 'react';

/** How far from its end a thread's scroller is held. */
export const FOOT_HOLD_PX = 240;

/** The attribute app.css reads on the scroller. */
export const FOOT_HELD_ATTR = 'data-foot-held';

export interface FootBox {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

/** Whether a scroller is close enough to its end for the end to be held. */
export function footHeld(box: FootBox): boolean {
  const range = Math.max(0, box.scrollHeight - box.clientHeight);
  // Nothing to scroll: iOS does not bounce a box that cannot scroll.
  if (range < 1) return false;
  const left = range - box.scrollTop;
  return left <= Math.min(FOOT_HOLD_PX, range / 2);
}

/** Keep `data-foot-held` on a thread's scroller in step with where it is. */
export function useFootHold(scroller: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    let held: boolean | null = null;
    const read = (): void => {
      const now = footHeld(el);
      if (now === held) return;
      held = now;
      if (now) el.setAttribute(FOOT_HELD_ATTR, '');
      else el.removeAttribute(FOOT_HELD_ATTR);
    };
    read();
    el.addEventListener('scroll', read, { passive: true });
    // The cards grow as replies load and arrive, which moves the end without
    // a scroll; the scroller's own box changes with the keyboard.
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(read) : null;
    if (sizes) {
      sizes.observe(el);
      for (const child of Array.from(el.children)) sizes.observe(child);
    }
    return () => {
      el.removeEventListener('scroll', read);
      if (sizes) sizes.disconnect();
      el.removeAttribute(FOOT_HELD_ATTR);
    };
  }, [scroller]);
}
