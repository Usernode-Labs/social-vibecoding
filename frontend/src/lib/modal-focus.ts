/**
 * FOCUS FOR AN OVERLAY THAT IS NOT A SHEET (part of #6510, keyboard only).
 *
 * The Sheet (./sheet.ts) and the dialogs (./static-modal.ts) take focus when
 * they open, keep Tab inside and give focus back when they close. A few
 * overlays are neither: they draw their own scrim over the page and are not
 * lifted into the kit (a change's Details, the bot's email viewer, the bot's
 * "Make this project"). Each closed on Escape and did nothing else for the
 * keyboard: focus stayed on the page underneath, Tab walked the page behind
 * the scrim, and closing left focus wherever it had wandered.
 *
 * `useModalFocus` is those three things and nothing more. It draws nothing,
 * lifts nothing and closes nothing: Escape, the scrim and the device's Back
 * stay each overlay's own.
 *
 *   - Open: what had focus is remembered, and focus goes to `initial`, else
 *     the overlay's `[autofocus]`, else its first tab stop, else the overlay
 *     itself when it can take focus. Never scrolled to.
 *   - Tab: wraps at the overlay's two ends, and comes in from nowhere (a
 *     press on the scrim drops focus on <body>). Focus that is somewhere
 *     else on purpose (a full-size picture opened above the overlay) is left
 *     alone, as is a key something else already handled.
 *   - Close: focus goes back to what had it, when that is still on the page
 *     and nothing else has taken focus since.
 */

import { useEffect, type RefObject } from 'react';

import { focusablesIn } from './sheet';

/**
 * Where Tab goes when it would leave the overlay, or null to let the browser
 * move it. `inside` says whether focus is in the overlay now; `lost` whether
 * nothing in particular has it.
 */
export function wrapTabStop<T>(
  stops: ReadonlyArray<T>,
  active: T | null,
  where: { inside: boolean; lost: boolean },
  backwards: boolean,
): T | null {
  if (!stops.length) return null;
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (where.lost) return backwards ? last : first;
  if (!where.inside) return null;
  if (backwards && active === first) return last;
  if (!backwards && active === last) return first;
  // Focus on the overlay itself (it took focus because nothing inside could).
  if (active !== null && !stops.includes(active)) return backwards ? last : first;
  return null;
}

function focusLost(active: Element | null): boolean {
  return !active || active === document.body || active === document.documentElement;
}

/**
 * Whether focus is in `el` or nowhere in particular: the test a small
 * question under its button makes before Escape hands focus back to it.
 */
export function focusInOrLost(el: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  return focusLost(active) || (!!el && el.contains(active));
}

export function useModalFocus(
  open: boolean,
  root: RefObject<HTMLElement | null>,
  initial?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!open) return undefined;
    const el = root.current;
    if (!el) return undefined;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const start = initial?.current
      || el.querySelector<HTMLElement>('[autofocus]')
      || focusablesIn(el)[0]
      || (el.hasAttribute('tabindex') ? el : null);
    // Something inside that asked for focus itself (React's autoFocus) keeps it.
    if (start && !el.contains(document.activeElement)) start.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const active = document.activeElement as HTMLElement | null;
      const to = wrapTabStop(
        focusablesIn(el),
        active,
        { inside: !!active && el.contains(active), lost: focusLost(active) },
        e.shiftKey,
      );
      if (!to) return;
      e.preventDefault();
      to.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const active = document.activeElement;
      if (!before || !before.isConnected) return;
      if (focusLost(active) || el.contains(active)) before.focus({ preventScroll: true });
    };
    // `root` and `initial` are refs: read when the overlay opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}
