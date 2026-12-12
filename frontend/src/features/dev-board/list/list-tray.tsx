/**
 * THE TRAY (11 Dec 2026): In progress and Done, out of the list and into one
 * tray docked at the foot of the list's panel, so the list itself is what
 * needs you: Needs you and Waiting on someone. Both lists draw it, the
 * Homeroom bot tab's All workshop threads and a project's Workshop
 * (./task-cards.tsx TaskCards), at every width.
 *
 *   closed   one bar, about 48px, the whole of it one button:
 *              ◌ In progress 4 · 2 new    Done 158 · 6 today         ⌃
 *            the spinner while something in progress is running; where
 *            the bar is too narrow for all of it, the "new" and "today"
 *            parts go before a name is cut (`data-tight`, measured, so a
 *            longer language fits the same way)
 *   half     the closed bar and, under it in the same sheet, the one row
 *            of the tray that is open beside the list, lit as the list
 *            draws it (11 Dec 2026, below)
 *   open     the bar raises the tray over the foot of the list, which is not
 *            pushed and still scrolls behind it, and stays its head: the
 *            same bar, its chevron turned down. Under it In progress, then
 *            Done, each under its own small-caps name, their rows as the
 *            list draws them, at most about half the panel, scrolling under
 *            the bar. Pressing anywhere on the bar shuts it, as Escape does
 *            (THE BAR IS THE OPEN TRAY'S HEAD, below); dragging it makes
 *            the tray taller or shorter (DRAG THE BAR, below)
 *
 * Docked: at the foot of the list's panel at every length of list, its bar
 * one 48px block whose bottom edge is the panel's foot, with nothing under
 * it: the card's foot from 768px, the top of the phone's tab bar or the
 * Resume strip, or the screen's foot where the folded Duo's tabs stand in
 * its column (app.css THE TRAY, FLUSH AT THE FOOT, 12 Dec 2026: it kept
 * the home-indicator strip under the bar before, a band of sheet under its
 * words). From 768px the panel scrolls and the tray is sticky at
 * its foot, the panel a column as tall as itself, so a short list or an
 * empty one leaves its space above the bar, never under it. Under 768px
 * only the rows scroll, in their own box between the head and the tray, and
 * the tray's sheet stands on the list's foot outside that box. A long list
 * scrolls behind it either way. Whether it is open
 * is the cards' own store (./open-cards.ts): open while In progress or Done
 * is, so `?cards=progress`, `?cards=done`, #workshop/history and a
 * door that opens Done open it, and it stays as it was left. A save from
 * before the tray opens nothing: it starts shut for everyone.
 *
 * Open, it is at most half the panel until its bar is dragged (below), and
 * never taller than the room between the pinned head (New chat, the
 * search, Filters) and the panel's foot, so the bar that shuts it is always
 * in sight (`trayCap`, measured while it is open and on every resize, and
 * written as `--ai-tray-room`).
 *
 * THE BAR IS THE OPEN TRAY'S HEAD (11 Dec 2026). Open, the tray used to
 * hide the bar and keep only its chevron, a 44px button at the top right,
 * while the whole bar had opened it. Now the bar stays, at the top of the
 * open sheet, looking as it does shut but for the chevron turned down, and
 * the whole of it is still the one button: pressing anywhere on it shuts the
 * tray (to half when its thread is still open beside the list). Its own
 * words name it, so it has no label of its own and no role but a button's;
 * `aria-expanded` says it is open. The rows scroll under it. Open, it is a
 * handle as well (DRAG THE BAR), which changes neither its name nor its
 * role: a slider's role would take the words away from the button they
 * name, so the keys that resize it are said in `aria-keyshortcuts` and its
 * tooltip. The sections' heads in the tray keep only
 * their names, which part In progress's rows from Done's: their numbers
 * and their "new" and "today" are the bar's, said once (app.css THE TRAY).
 *
 * A ZERO IS SAID ON THE BAR (11 Dec 2026). Elsewhere in the shell a zero
 * says nothing; here it does, deliberately: "In progress   Done 83" read as
 * if In progress were broken, so the bar always says a name and its number,
 * "In progress 0", "Done 0". Only the parts after the number stay silent at
 * zero (no "0 new", no "0 today"), and the number is missing only while it
 * is still being read (null). The sections' own heads in the open tray draw
 * their "0" too (./list-card.tsx), so the two agree.
 *
 * HALF OPEN (11 Dec 2026). When the thread open beside the list is one of
 * the tray's rows and the tray is not open, the shut bar shows that row
 * under it, and nothing else of the tray: the bar is still the one button,
 * its `aria-expanded` false, and pressing it opens the tray, the row lit in
 * its place. Shutting an open tray while that thread is still open goes back
 * to half; a thread that is not in the tray gives the plain bar. Half is
 * worked out on every render (`trayState`), never kept: it writes nothing,
 * so a reload on that thread is half again and never open. The slot the
 * tray stands in grows by the row (`--ai-tray-peek`), so the row covers
 * nothing of the list.
 *
 * IT MOVES BOTH WAYS (11 Dec 2026). The sheet's height moves between shut,
 * half and open, opening and shutting alike, in the same time and on the
 * same curve, a shut played as an open in reverse (`TRAY_MOTION_MS`,
 * `TRAY_EASE`). Before, nothing moved but the chevron: opening jumped in two
 * steps as the rows were laid out, shutting in one. A shrinking tray keeps
 * what it showed until it is down, so the rows are seen going. Nothing moves
 * before the person has pressed or typed on the page (no tray sliding in on
 * every reload, or growing its row as the lists arrive), nor under reduced
 * motion (lib/reduced-motion.ts: the device's setting or Settings' own).
 *
 * DRAG THE BAR (12 Dec 2026, the owner: "I should be able to drag the top
 * of the tray header when open up more to see more things in in-progress
 * and done at once"). Open, the bar is a handle as well as the button, at
 * every width, by touch and by mouse, with a short grip drawn on its top
 * edge (app.css THE TRAY; not drawn shut). Dragged up, the sheet follows the
 * pointer up to just under the pinned head (`trayRoom`: the room trayCap
 * measures, less TRAY_AIR); dragged down, it follows down to the bar; let
 * go under the bar and TRAY_SHUT_SLACK, the tray shuts, to half when its
 * thread is still open beside the list, as a press does (`dragRelease`).
 * A press that moves less than TRAY_PRESS_SLOP still shuts it, and a drag
 * never presses as well: the click a drag leaves behind is swallowed.
 * While it is dragged the sheet has no motion of its own, the bar takes
 * the pointer (`setPointerCapture`, `touch-action: none` on the open bar,
 * the kit's gesture lock, so neither the page's pull nor a row's swipe has
 * the finger too), nothing under it scrolls and no text is selected; let
 * go, the tray's own motion settles it (TRAY_MOTION_MS on TRAY_EASE, none
 * under reduced motion). The height it is let go at is kept in this browser
 * as a share of that room (./open-cards.ts `keepTrayShare`), so a resize
 * keeps the share and not a height that no longer fits, and it is the open
 * tray's height from then on (`trayCap` with the share), held between
 * TRAY_OPEN_MIN and the room each time it opens and on every resize. With
 * the bar focused and the tray open, Arrow Up and Arrow Down make it
 * TRAY_KEY_STEP taller or shorter, kept the same way; Enter, Space and
 * Escape do what they did.
 *
 * A DRAG UP FROM THE SHUT BAR OPENS IT (12 Dec 2026, the owner: the one
 * thing left out first). Shut or half open, a press still opens the tray
 * at its kept height, as it did; a drag up past TRAY_PRESS_SLOP opens it
 * under the pointer, in the same gesture: the tray is opened and drawn open
 * at once, before the sheet grows (`flushSync`), so its sections are there
 * from the first frame and no frame shows an empty sheet; the sheet's top
 * then follows the pointer from where the bar rests, and from there it is
 * the open bar's drag, the same clamps, the same let-go (under the bar and
 * TRAY_SHUT_SLACK it settles back shut, or half), the height kept. A drag
 * down on the shut bar does nothing, not even the press it began as. The
 * gesture lock is claimed as the drag starts, whichever way it goes. While
 * a drag has the sheet the tray's own motion stands aside; under reduced
 * motion the sheet still follows the pointer, and only the settle is
 * instant.
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

import { ChevronUpIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { useIsomorphicLayoutEffect } from '../../../lib/legacy-dom';
import { reducedMotion } from '../../../lib/reduced-motion';
import { keepTrayShare, readTrayShare } from './open-cards';
import { ScrollDiag } from './scroll-diag';

/** The bar's height: an open tray is never shorter, so the bar is always there to shut it. */
export const TRAY_BAR = 48;

/** Air kept between the pinned head and an open tray's top. */
export const TRAY_AIR = 8;

/** How long the sheet takes to move between shut, half and open, either way. */
export const TRAY_MOTION_MS = 220;

/** The curve it moves on: opening eases out; shutting is the same played in reverse. */
export const TRAY_EASE = 'cubic-bezier(0.2, 0, 0, 1)';

/** A row's height, until the half-open row has been measured (the list's 44px row, its 8px under it). */
const PEEK_GUESS = 52;

/** A pointer on the open bar that moves less than this, in px, is a press (it shuts the tray); more is a drag. */
export const TRAY_PRESS_SLOP = 6;

/** Let go under the bar's height and this much more, a dragged tray shuts. */
export const TRAY_SHUT_SLACK = 32;

/** The shortest open tray a drag or a key leaves: the bar and the slack under which it would shut. */
export const TRAY_OPEN_MIN = TRAY_BAR + TRAY_SHUT_SLACK;

/** One Arrow Up or Arrow Down on the open bar, in px. */
export const TRAY_KEY_STEP = 48;

/** How long after a drag is let go the click it leaves behind is swallowed. */
const CLICK_AFTER_DRAG_MS = 500;

/** The tray's token in the kit's gesture lock. */
const TRAY_GESTURE = 'workshop-tray-bar';

/** Shut, the bar alone; half, the bar and the one row open beside the list; open, both sections. */
export type TrayState = 'shut' | 'half' | 'open';

const RANK: Readonly<Record<TrayState, number>> = { shut: 0, half: 1, open: 2 };

/**
 * Pure: which of the three the tray is in. `chosen`: open in the cards'
 * store, which is the person's own open (kept) or an address's ask for this
 * visit (`?cards=`, #workshop/history, a door). `matched`: a search or a
 * filter finds something only in the tray (not kept). `peek`: the row open
 * beside the list is one of the tray's, and the rows are read. Half is never
 * kept anywhere: it is this, worked out again on every render.
 */
export function trayState({ chosen, matched = false, peek }: { chosen: boolean; matched?: boolean; peek: boolean }): TrayState {
  if (chosen || matched) return 'open';
  return peek ? 'half' : 'shut';
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/**
 * Pure: the most an open tray may take, in px: from its foot up to just
 * under the list's pinned head (TRAY_AIR under it), or the panel's top where
 * the head is scrolled away, and never less than the bar itself. `foot` is
 * the tray's bottom edge (the panel's foot), `panelTop` the top of the panel
 * it is docked in as it is on screen, `headFoot` the bottom of the list's
 * pinned head, all from the top of the viewport. Null when it cannot be
 * measured.
 */
export function trayRoom(foot: number, panelTop: number, headFoot: number | null): number | null {
  if (![foot, panelTop].every(Number.isFinite) || foot <= panelTop) return null;
  const top = Math.max(panelTop, headFoot != null && Number.isFinite(headFoot) ? headFoot : panelTop);
  return Math.max(TRAY_BAR, Math.floor(foot - top - TRAY_AIR));
}

/** Pure: the open tray's height for a kept share of the room, held between TRAY_OPEN_MIN and the room. */
export function shareHeight(share: number, room: number): number {
  return Math.round(clamp(share * room, Math.min(TRAY_OPEN_MIN, room), room));
}

/** Pure: the share of the room a height is, to keep (0 to 1), or null when there is no room to measure by. */
export function trayShareOf(height: number, room: number): number | null {
  if (!(room > 0) || !Number.isFinite(height)) return null;
  return clamp(height / room, 0, 1);
}

/**
 * Pure: how tall an open tray may be, in px (`foot`, `panelTop`, `headFoot`
 * as for trayRoom). With nothing kept, at most half the panel, never above
 * the head, and never less than the bar itself. With a kept share of the
 * room (DRAG THE BAR), that share of it, held between TRAY_OPEN_MIN and the
 * room. Null when it cannot be measured.
 */
export function trayCap(foot: number, panelTop: number, headFoot: number | null, share: number | null = null): number | null {
  const room = trayRoom(foot, panelTop, headFoot);
  if (room == null) return null;
  if (share != null && Number.isFinite(share) && share > 0) return shareHeight(share, room);
  const half = (foot - panelTop) / 2;
  return Math.max(TRAY_BAR, Math.floor(Math.min(half, room)));
}

/** Pure: has a pointer on the open bar moved far enough to be a drag rather than a press? */
export function pastPress(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= TRAY_PRESS_SLOP;
}

/** Pure: the sheet's height while its bar is dragged: where it started, moved with the pointer (up grows it), between the bar and the room. */
export function dragHeight(startHeight: number, dy: number, room: number): number {
  return clamp(startHeight - dy, TRAY_BAR, Math.max(TRAY_BAR, room));
}

/** Pure: what letting go of the dragged bar at this height does: shut the tray, or keep it this tall. */
export function dragRelease(height: number): 'shut' | 'keep' {
  return height < TRAY_BAR + TRAY_SHUT_SLACK ? 'shut' : 'keep';
}

/** Pure: one Arrow Up (+1) or Arrow Down (-1) from this height, held between TRAY_OPEN_MIN and the room. */
export function stepHeight(height: number, step: 1 | -1, room: number): number {
  return Math.round(clamp(height + step * TRAY_KEY_STEP, Math.min(TRAY_OPEN_MIN, room), room));
}

/** The box the list scrolls in: the nearest ancestor that scrolls, or null where the page itself does. */
function scrollerOf(el: Element): Element | null {
  for (let at = el.parentElement; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(at).overflowY)) return at;
  }
  return null;
}

/**
 * The top of the panel as it is on screen: the scroller the list's pane is
 * in, or, where nothing around the pane scrolls (the page scrolls, or, under
 * 768px, only the rows do and the panel holds still: app.css THE TRAY), the
 * foot of the fixed header. Asked from the pane, so the rows' own scroller
 * under it is not taken for the panel.
 */
function panelTopOf(from: Element): number {
  const scroller = scrollerOf(from);
  if (scroller) return scroller.getBoundingClientRect().top;
  const header = document.getElementById('platform-header');
  return header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
}

/**
 * How much room the open tray has where it is now (`trayRoom`) and how tall
 * it is to be (`trayCap`, with the kept share), read off the page. Its foot
 * is the sheet's, which stands on the panel's foot: under 768px the slot it
 * is laid on ends the rows, which scroll, and the sheet is placed on the
 * list instead (app.css THE TRAY).
 */
function measureTray(tray: HTMLElement): { room: number | null; cap: number | null } {
  const pane = tray.closest('.dev-ws-pane');
  const head = pane?.querySelector('.dev-ws-pane-head') || null;
  const sheet = tray.querySelector('.ai-tray-sheet') || tray;
  const foot = sheet.getBoundingClientRect().bottom;
  const top = panelTopOf(pane || tray);
  const headFoot = head ? head.getBoundingClientRect().bottom : null;
  return { room: trayRoom(foot, top, headFoot), cap: trayCap(foot, top, headFoot, readTrayShare()) };
}

/** The kit's gesture lock, through PlatformUI; null where the kit is not loaded. */
type GestureLock = { claim: (seq: string | number, token: unknown) => boolean };
function gestureLock(): GestureLock | null {
  const ui = typeof window !== 'undefined'
    ? (window as unknown as { PlatformUI?: { gestures?: () => GestureLock | null } }).PlatformUI
    : undefined;
  try {
    const g = ui && typeof ui.gestures === 'function' ? ui.gestures() : null;
    return g && typeof g.claim === 'function' ? g : null;
  } catch {
    return null;
  }
}

/**
 * A pointer on the bar: where it went down, the sheet's height then, the
 * room, whether it went down on a shut (or half-open) bar, the height it
 * has dragged the sheet to (null while it is still a press), and whether it
 * is a drag that does nothing (down from the shut bar).
 */
interface BarDrag {
  id: number;
  seq: string | number;
  x: number;
  y: number;
  from: number;
  room: number;
  opens: boolean;
  height: number | null;
  idle: boolean;
}

/** One half of the closed bar: a section's name, its number and what moved in it. */
export interface TrayPart {
  name: string;
  /** Null while it is being read; zero says nothing. */
  count: number | null;
  /** "2 new", "6 today": the first thing dropped where the bar is narrow. */
  extra?: string | null;
  /** Something in it is running: the small spinner before its name. */
  running?: boolean;
}

export interface ListTrayProps {
  /** Shut, half or open (`trayState`). */
  state: TrayState;
  onToggle: (open: boolean) => void;
  progress: TrayPart;
  done: TrayPart;
  /** Half open: the one row open beside the list, as the list draws it. */
  peek?: ReactNode;
  /** The two sections (ListCards), drawn in the tray's sheet. */
  children: ReactNode;
}

function Part({ part, which }: { part: TrayPart; which: 'progress' | 'done' }): ReactNode {
  // A zero is said here (A ZERO IS SAID ON THE BAR, above); what follows it is not.
  const count = part.count;
  return (
    <span className="ai-tray-part" data-ai-tray-part={which}>
      {part.running ? <span className="dc-status-spinner-arc ai-tray-spin" aria-hidden="true" data-ai-tray-running="" /> : null}
      <span className="ai-tray-name">{part.name}</span>
      {count != null ? <span className="ai-tray-n" data-ai-tray-count="">{count}</span> : null}
      {count ? (part.extra ? <span className="ai-tray-extra" data-ai-tray-extra="">{part.extra}</span> : null) : null}
    </span>
  );
}

export function ListTray({ state, onToggle, progress, done, peek = null, children }: ListTrayProps): ReactNode {
  const t = useMessages('project');
  const bodyId = useId();
  const trayRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const peekRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const rowRef = useRef<HTMLSpanElement | null>(null);
  const fullRef = useRef<HTMLSpanElement | null>(null);
  // Too narrow for every part: the "new" and "today" parts go first.
  const [tight, setTight] = useState(false);
  // WHAT IS DRAWN: the state asked for, except while the sheet moves down
  // from a bigger one, which stays drawn until it is down (IT MOVES BOTH
  // WAYS, above). `open` is the open tray drawn: its sections in sight.
  const [drawn, setDrawn] = useState<TrayState>(state);
  const open = drawn === 'open';
  // The row last peeked, kept so a tray going down from half still shows it
  // after the thread beside the list has changed.
  const lastPeek = useRef<ReactNode>(null);
  if (peek) lastPeek.current = peek;
  const peekShown = drawn === 'half' ? (peek || lastPeek.current) : null;
  // The motion under way, the height the sheet rests at, and the height a
  // motion broken off was at, for the next to start from.
  const motion = useRef<Animation | null>(null);
  const restH = useRef<number | null>(null);
  const carry = useRef<number | null>(null);
  const peekH = useRef<number | null>(null);
  // DRAG THE BAR: the pointer on the open bar, whether it is dragging, until
  // when the click a drag leaves behind is swallowed, and the open tray's
  // measure, for a drag or a key to set its new height by.
  const barDrag = useRef<BarDrag | null>(null);
  const [dragging, setDragging] = useState(false);
  const swallowUntil = useRef(0);
  const measureRef = useRef<(() => void) | null>(null);
  // Nothing moves until the person has pressed or typed on the page.
  const armed = useRef(false);
  useEffect(() => {
    const arm = () => { armed.current = true; };
    window.addEventListener('pointerdown', arm, { capture: true, once: true });
    window.addEventListener('keydown', arm, { capture: true, once: true });
    return () => {
      window.removeEventListener('pointerdown', arm, { capture: true });
      window.removeEventListener('keydown', arm, { capture: true });
    };
  }, []);

  useEffect(() => {
    const row = rowRef.current;
    const full = fullRef.current;
    if (!row || !full || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => setTight(full.scrollWidth > row.clientWidth + 0.5);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(row);
    seen.observe(full);
    return () => seen.disconnect();
  }, []);

  // Open: how tall it may be, measured before it is painted and again when
  // the panel, the window or a scroll moves the head or the foot.
  useIsomorphicLayoutEffect(() => {
    const tray = trayRef.current;
    if (!open || !tray) return undefined;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const cap = measureTray(tray).cap;
      if (cap == null) tray.style.removeProperty('--ai-tray-room');
      else tray.style.setProperty('--ai-tray-room', `${cap}px`);
    };
    const soon = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measureRef.current = measure;
    measure();
    const seen = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon);
    const pane = tray.closest('.dev-ws-pane');
    if (seen) {
      seen.observe(tray);
      if (pane) seen.observe(pane);
    }
    window.addEventListener('resize', soon);
    document.addEventListener('scroll', soon, { capture: true, passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      seen?.disconnect();
      window.removeEventListener('resize', soon);
      document.removeEventListener('scroll', soon, { capture: true });
      if (measureRef.current === measure) measureRef.current = null;
      tray.style.removeProperty('--ai-tray-room');
    };
  }, [open]);

  // How tall the sheet rests, and its half-open row, kept as they change.
  useEffect(() => {
    const sheet = sheetRef.current;
    const tray = trayRef.current;
    if (!sheet || !tray || typeof ResizeObserver === 'undefined') return undefined;
    const seen = new ResizeObserver(() => {
      const row = peekRef.current;
      if (row) {
        peekH.current = row.getBoundingClientRect().height;
        tray.style.setProperty('--ai-tray-peek', `${peekH.current}px`);
      }
      if (!motion.current) restH.current = sheet.getBoundingClientRect().height;
    });
    seen.observe(sheet);
    if (peekRef.current) seen.observe(peekRef.current);
    return () => seen.disconnect();
  }, [drawn]);

  // The sheet from one height to another, on the tray's one curve: a
  // shrink is a growth played in reverse. `then` runs once it is there
  // (the state it was going to is drawn); without one it rests where the
  // page's own style puts it.
  const moveSheet = (sheet: HTMLElement, from: number, to: number, then: (() => void) | null) => {
    if (Math.abs(to - from) < 1) { then?.(); return; }
    const grows = to > from;
    const anim = sheet.animate(
      [{ height: `${Math.min(from, to)}px` }, { height: `${Math.max(from, to)}px` }],
      { duration: TRAY_MOTION_MS, easing: TRAY_EASE, direction: grows ? 'normal' : 'reverse', fill: 'forwards' },
    );
    motion.current = anim;
    anim.onfinish = () => {
      if (motion.current !== anim) return;
      if (then) { carry.current = to; then(); return; }
      anim.cancel();
      motion.current = null;
      restH.current = sheet.getBoundingClientRect().height;
    };
  };

  // THE MOTION, before each change is painted, and after the open tray's
  // room is measured (above), so it moves to where the tray will rest. Growing: the new state is
  // drawn at once and the sheet moves up to it from where it was. Shrinking:
  // what was drawn stays while the sheet moves down to the new state's
  // height (the bar, or the bar and its row), then the new state is drawn.
  useIsomorphicLayoutEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    // A drag has the sheet (DRAG THE BAR): no motion of its own, and the
    // tray a drag up opened is drawn open.
    if (barDrag.current?.height != null) {
      if (state === 'open' && drawn !== 'open') setDrawn('open');
      return;
    }
    const running = motion.current;
    const fromH = running ? sheet.getBoundingClientRect().height : (carry.current ?? restH.current);
    carry.current = null;
    if (running) { running.cancel(); motion.current = null; }
    const still = !armed.current || reducedMotion() || typeof sheet.animate !== 'function';
    if (still) {
      if (drawn !== state) { setDrawn(state); return; }
      restH.current = sheet.getBoundingClientRect().height;
      return;
    }
    const move = (from: number, to: number, then: (() => void) | null) => moveSheet(sheet, from, to, then);
    if (RANK[state] < RANK[drawn]) {
      // Down: to the bar, or to the bar and the row it keeps.
      let row = peekH.current;
      if (row == null) {
        const lit = sheet.querySelector('[data-ai-tray-body] [data-ai-lit]');
        const box = lit ? (lit.closest('[data-ai-row]') || lit) : null;
        row = box ? box.getBoundingClientRect().height + 8 : PEEK_GUESS;
      }
      // The bar, flush on the panel's foot with nothing under it (app.css FLUSH AT THE FOOT).
      const to = state === 'shut' ? TRAY_BAR : TRAY_BAR + row;
      if (fromH == null) { setDrawn(state); return; }
      move(fromH, to, () => setDrawn(state));
      return;
    }
    if (drawn !== state) { carry.current = fromH; setDrawn(state); return; }
    // Drawn as asked: from where it was to where it rests now.
    const to = sheet.getBoundingClientRect().height;
    if (fromH == null) { restH.current = to; return; }
    move(fromH, to, null);
  }, [state, drawn]);

  useEffect(() => () => { motion.current?.cancel(); }, []);

  // The bar says what was asked, at once, while the sheet is still moving.
  const asked = state === 'open';
  const toggle = () => onToggle(!asked);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' || !asked) return;
    e.stopPropagation();
    onToggle(false);
    toggleRef.current?.focus();
  };

  // ── DRAG THE BAR (above) ──
  // A handle only while it is open and drawn open.
  const handle = asked && open;

  // The open tray to the height it is kept at, from `from`, on the tray's
  // own motion (none under reduced motion): after a drag is let go, or a key.
  const settleOpen = (from: number) => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    if (motion.current) { motion.current.cancel(); motion.current = null; }
    sheet.style.removeProperty('height');
    sheet.style.removeProperty('max-height');
    measureRef.current?.();
    const to = sheet.getBoundingClientRect().height;
    restH.current = to;
    if (reducedMotion() || typeof sheet.animate !== 'function') return;
    moveSheet(sheet, from, to, null);
  };

  const onBarDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    swallowUntil.current = 0;
    barDrag.current = null;
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const tray = trayRef.current;
    const sheet = sheetRef.current;
    if (!tray || !sheet) return;
    const room = measureTray(tray).room;
    if (room == null) return;
    barDrag.current = {
      id: e.pointerId,
      // The kit's own name for the sequence: a finger is 'touch', anything else its pointer.
      seq: e.pointerType === 'touch' ? 'touch' : e.pointerId,
      x: e.clientX,
      y: e.clientY,
      from: sheet.getBoundingClientRect().height,
      room,
      // Shut or half open: a drag up opens it (A DRAG UP FROM THE SHUT BAR OPENS IT).
      opens: !handle,
      height: null,
      idle: false,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the moves still come while the pointer is over the bar */ }
  };

  const onBarMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = barDrag.current;
    const sheet = sheetRef.current;
    if (!drag || e.pointerId !== drag.id || !sheet || drag.idle) return;
    const dy = e.clientY - drag.y;
    if (drag.height == null) {
      if (!pastPress(e.clientX - drag.x, dy)) return;
      // The finger is the bar's now: the page's pull and a row's swipe back off it.
      const lock = gestureLock();
      if (lock && !lock.claim(drag.seq, TRAY_GESTURE)) { barDrag.current = null; return; }
      // Down, or across, from the shut bar: nothing, not even the press it began as.
      if (drag.opens && dy >= 0) { drag.idle = true; return; }
      if (motion.current) { motion.current.cancel(); motion.current = null; }
      drag.height = dragHeight(drag.from, dy, drag.room);
      if (drag.opens) {
        // Opened and drawn open before the sheet grows: its sections are
        // there from the first frame the sheet is taller than the bar.
        flushSync(() => {
          onToggle(true);
          setDrawn('open');
        });
      }
      setDragging(true);
    }
    e.preventDefault();
    drag.height = dragHeight(drag.from, dy, drag.room);
    sheet.style.height = `${drag.height}px`;
    sheet.style.maxHeight = 'none';
  };

  const onBarUp = (e: ReactPointerEvent<HTMLButtonElement>, cancelled = false) => {
    const drag = barDrag.current;
    if (!drag || e.pointerId !== drag.id) return;
    barDrag.current = null;
    // A drag down the shut bar: nothing, and no press either.
    if (drag.idle) { swallowUntil.current = Date.now() + CLICK_AFTER_DRAG_MS; return; }
    // Not moved: a press, whose click opens or shuts the tray as it always did.
    if (drag.height == null) return;
    swallowUntil.current = Date.now() + CLICK_AFTER_DRAG_MS;
    setDragging(false);
    const sheet = sheetRef.current;
    if (!sheet) return;
    // Let go low, or a drag that opened it taken away by the system: shut.
    if (cancelled ? drag.opens : dragRelease(drag.height) === 'shut') {
      // Down from where it was let go, as a press shuts it (to half when its thread is beside the list).
      sheet.style.removeProperty('height');
      sheet.style.removeProperty('max-height');
      carry.current = drag.height;
      onToggle(false);
      return;
    }
    if (!cancelled) keepTrayShare(trayShareOf(drag.height, drag.room));
    settleOpen(drag.height);
  };

  const onBarClick = () => {
    if (Date.now() < swallowUntil.current) { swallowUntil.current = 0; return; }
    toggle();
  };

  const onBarKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const tray = trayRef.current;
    const sheet = sheetRef.current;
    if (!handle || !tray || !sheet) return;
    const room = measureTray(tray).room;
    if (room == null) return;
    e.preventDefault();
    e.stopPropagation();
    const from = sheet.getBoundingClientRect().height;
    keepTrayShare(trayShareOf(stepHeight(from, e.key === 'ArrowUp' ? 1 : -1, room), room));
    settleOpen(from);
  };

  return (
    <div
      ref={trayRef}
      className="ai-tray"
      data-ai-tray={drawn}
      data-tight={tight ? '' : undefined}
      data-ai-tray-drag={dragging ? '' : undefined}
      onKeyDown={onKeyDown}
    >
      <div ref={sheetRef} className="ai-tray-sheet">
        <button
          ref={toggleRef}
          type="button"
          className="ai-tray-toggle"
          aria-expanded={asked}
          // Named only while open, as a section's body is (./list-card.tsx):
          // the shut tray is prerendered into the shell, which declares its ids.
          aria-controls={open ? bodyId : undefined}
          // Its own words name it, open or shut (THE BAR IS THE OPEN TRAY'S
          // HEAD): what pressing and dragging it do now is only a tooltip,
          // and the keys that resize it are said beside it (DRAG THE BAR).
          title={asked ? t('project:boardList.tray.hide') : undefined}
          aria-keyshortcuts={handle ? 'ArrowUp ArrowDown' : undefined}
          onClick={onBarClick}
          onKeyDown={onBarKey}
          onPointerDown={onBarDown}
          onPointerMove={onBarMove}
          onPointerUp={onBarUp}
          onPointerCancel={(e) => onBarUp(e, true)}
          data-ai-tray-toggle=""
        >
          <span ref={rowRef} className="ai-tray-parts">
            <Part part={progress} which="progress" />
            <Part part={done} which="done" />
          </span>
          {/* The whole of the bar at its natural width, unseen: what tells it that it is too narrow. */}
          <span ref={fullRef} className="ai-tray-parts ai-tray-measure" aria-hidden="true">
            <Part part={progress} which="progress" />
            <Part part={done} which="done" />
          </span>
          <ChevronUpIcon className="ai-tray-chev" aria-hidden="true" />
        </button>
        {/* Half open: the one row open beside the list, under the bar. */}
        {peekShown ? <div ref={peekRef} className="ai-tray-peek" data-ai-tray-peek="">{peekShown}</div> : null}
        {/* The two sections are in the page while it is shut as well (hidden),
            shut themselves, so a check can find them where they are. */}
        <div
          id={open ? bodyId : undefined}
          className="ai-tray-body"
          role="region"
          aria-label={t('project:boardList.tray.region')}
          hidden={!open}
          data-ai-tray-body=""
        >
          {children}
        </div>
      </div>
      {/* ?scrolldiag=1 only: a developer's readout of what scrolls and where the tray stands (./scroll-diag.tsx). */}
      <ScrollDiag />
    </div>
  );
}
