/**
 * THE SHELL'S LAYOUT WIDTHS, IN ONE PLACE (Dec 2026).
 *
 * Every window width at which the shell lays itself out differently, the
 * media queries that ask for them, and the floors a pane is never drawn
 * narrower than. Before this they were written out wherever they were asked:
 * the phone's query alone was redefined in half a dozen modules and inlined
 * in more, as `767px` in some and `767.98px` in others.
 *
 * A RANGE ENDS 0.02px BELOW THE NEXT ONE STARTS: the phone is
 * `(max-width: 767.98px)` and the desktop `(min-width: 768px)`. With a plain
 * `767px` a window at a fractional width (a zoomed page, a pane of the iPhone
 * Duo) between 767 and 768 was in neither, so a part that asked one question
 * and a part that asked the other both drew their wide or both their narrow
 * layout. app.css writes its `@media` rules the same way.
 *
 * app.css cannot read these values (a custom property is not allowed in a
 * media query), so its rules spell the same numbers; a width changed here is
 * changed there in the same commit. tests/layout-widths.test.js holds the
 * two, and the classic scripts' copies, together.
 *
 * THE CLASSIC SCRIPTS (`public/js/**`) read the same values from
 * `window.PlatformLayout`, which this module publishes when the bundle runs.
 * The bundle is a module script, so it runs after them: a classic script
 * reads `PlatformLayout` when it asks (never while it is first evaluated),
 * and keeps the value written out beside the read for a page without the
 * bundle (the unit suite's sandboxes). The test above checks those copies
 * against this module.
 */

/** The widths, in CSS px, at which the shell's layout changes. Each is where the wider layout starts. */
export const WIDTH = {
  /** From here the kanban board shows its columns side by side and a sheet may be a popover. */
  narrow: 640,
  /** From here the Workshop's tab strip heads its column and its sheets stand beside it. */
  workshopWide: 700,
  /** The phone ends under this: from here the sidebar replaces the tab bar, and two panes stand side by side. */
  desktop: 768,
  /** From here the sidebar starts open, and a topic docks beside Homeroom bot's page. */
  large: 1024,
  /** From here the Workshop has room for its list and a 560px panel beside it. */
  workshopSide: 1180,
  /** From here a page has a desktop's reading width (a request's description beside its needs). */
  wide: 1280,
} as const;

/** The narrowest a pane is drawn, in CSS px. */
export const FLOOR = {
  /** A Messages reply thread standing beside its conversation. */
  replyPane: 320,
  /** The conversation left beside a reply thread. */
  replyChat: 360,
  /** The Workshop's card, for a compact list and a chat side by side (dev-board/workshop/side-room.ts). */
  workshopSideCompact: 700,
} as const;

/** `(min-width: Npx)`: the window is at least `px` wide. */
export function fromWidth(px: number): string {
  return `(min-width: ${px}px)`;
}

/** `(max-width: N.98px)`: the window is narrower than `px`, with no gap before `fromWidth(px)`. */
export function belowWidth(px: number): string {
  return `(max-width: ${Number((px - 0.02).toFixed(2))}px)`;
}

/** A phone's width: under 768px. */
export const PHONE_QUERY = '(max-width: 767.98px)';
/** The desktop's layout (the sidebar, no tab bar): 768px and up. */
export const DESKTOP_QUERY = '(min-width: 768px)';
/** A phone's width with a finger for a pointer (a desktop window dragged narrow is not a phone). */
export const PHONE_TOUCH_QUERY = '(max-width: 767.98px) and (pointer: coarse)';
/** Under 640px: the kanban board's one column. */
export const NARROW_QUERY = '(max-width: 639.98px)';
/** 640px and up. */
export const FROM_NARROW_QUERY = '(min-width: 640px)';
/** The Workshop's feed with its strip at the head: 700px and up. */
export const WORKSHOP_WIDE_QUERY = '(min-width: 700px)';
/** 1024px and up. */
export const LARGE_QUERY = '(min-width: 1024px)';
/** From the desktop's layout to under 1024px: where the sidebar starts as its strip. */
export const RAIL_MEDIUM_QUERY = '(min-width: 768px) and (max-width: 1023.98px)';
/** The Workshop's list with a panel beside it: 1180px and up. */
export const WORKSHOP_SIDE_QUERY = '(min-width: 1180px)';
/** 1280px and up. */
export const WIDE_QUERY = '(min-width: 1280px)';

/** Whether `query` matches now. False where there is no `matchMedia` (the prerender, the unit suite's vm). */
export function matchesQuery(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try { return window.matchMedia(query).matches; } catch { return false; }
}

/** A phone's width now. */
export function isPhoneWidth(): boolean {
  return matchesQuery(PHONE_QUERY);
}

/** The desktop's layout now. False where it cannot be read (see `matchesQuery`). */
export function isDesktopWidth(): boolean {
  return matchesQuery(DESKTOP_QUERY);
}

/** What the classic scripts read, as `window.PlatformLayout`. */
export const PlatformLayout = Object.freeze({
  WIDTH,
  FLOOR,
  PHONE_QUERY,
  DESKTOP_QUERY,
  NARROW_QUERY,
  FROM_NARROW_QUERY,
  LARGE_QUERY,
  WORKSHOP_SIDE_QUERY,
  matchesQuery,
  isPhoneWidth,
  isDesktopWidth,
});

if (typeof window !== 'undefined') {
  (window as unknown as { PlatformLayout: typeof PlatformLayout }).PlatformLayout = PlatformLayout;
}
