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
 * Open, it is as tall as what it holds (THE TRAY FITS WHAT IT HOLDS, below;
 * until 17 Dec 2026 at most half the panel), or the height its bar was
 * dragged to, and never taller than the room between the pinned head (New
 * chat, the search, Filters) and the panel's foot, so the bar that shuts it
 * is always in sight (`trayCap`, measured while it is open and on every
 * resize, and written as `--ai-tray-room`).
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
 * same curve (`TRAY_MOTION_MS`, `TRAY_EASE`; since 17 Dec 2026 played
 * forward both ways, NOTHING JUMPS AS IT MOVES below). Before, nothing moved but the chevron: opening jumped in two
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
 * tray's height from then on (`trayCap` with the share; since 17 Dec 2026
 * until Done folds or the tray shuts, THE TRAY FITS WHAT IT HOLDS), held
 * between TRAY_OPEN_MIN and the room each time it opens and on every resize. With
 * the bar focused and the tray open, Arrow Up and Arrow Down make it
 * TRAY_KEY_STEP taller or shorter, kept the same way (with TWO STOPS,
 * Arrow Up at the first stop unfolds Done, and a step that comes within
 * TRAY_STOP_SLACK of the first stop lands on it); Enter, Space and Escape
 * do what they did.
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
 *
 * TWO STOPS (17 Dec 2026, the owner, from a prototype: "it only opens up to
 * in progress" on the first press, then more). A press on the shut or half
 * open bar opens In progress alone, and under its rows Done is one summary
 * row, folded: a green tick, "41 went live this week", today's number after
 * it, and a chevron pointing up, the way the tray grows (./list-card.tsx,
 * the summary look). A press on that row unfolds Done's rows, Show more and
 * the earlier weeks under it, and again folds them away; a press on the bar
 * shuts the tray from either stop, and shutting folds Done too, so the next
 * open is In progress again. Which stop it is in is the cards' store, as
 * before (./open-cards.ts): In progress open is the first stop, Done open
 * the second, so `?cards=done`, #workshop/history and the hub's Done door
 * open the tray with Done unfolded. Done unfolded is `full`; it is drawn as
 * the tray is, kept while the sheet goes down and drawn at once as it grows.
 *
 * THE TRAY FITS WHAT IT HOLDS (17 Dec 2026). Open, it used to be at most
 * half the panel, so unfolding Done scrolled In progress away under the
 * bar. Now, with no height kept, it is as tall as what it holds, up to just
 * under the head (`trayCap`: the room): unfolding Done grows the tray by
 * what unfolds, In progress stays in sight over it, and only past the room
 * does it scroll inside. A height dragged to (DRAG THE BAR) holds until Done
 * folds or the tray shuts, and is then forgotten (./open-cards.ts
 * `forgetTrayShare`), so the next open fits again. A drag draws everything:
 * Done unfolds as it starts, and let go within TRAY_STOP_SLACK of the
 * height of the first stop, over it or under it, it folds back to it;
 * anywhere else that height holds, as before.
 *
 * NOTHING JUMPS AS IT MOVES (17 Dec 2026, the owner: "it looks a little odd /
 * jumpy"). Measured frame by frame, the motion had four faults, each fixed
 * here: (1) half open, the row under the bar jumped down to its place in In
 * progress on the first frame of opening, and the section's head popped in;
 * now that row slides from under the bar to its place as the sheet grows,
 * the rows over it sliding in with it, and back the same way as it shuts
 * (THE ROW SLIDES: the open tray's rows are drawn shifted up so the lit row
 * sits where the half-open row did, then let go, `litOffset`). Where the
 * row is not in sight in the open tray (a Done row, Done folded), or there
 * is no row, the rows fade in or out instead (TRAY_FADE_MS). (2) The colours
 * changed at the start of opening and the end of shutting, in one frame;
 * now the sheet's and the bar's follow what is asked (`data-ai-tray-to`)
 * and fade over the motion, and the bar's chevron turns at the press.
 * (3) A scroll bar came and went as the sheet moved, so every row narrowed
 * and widened again; now the rows do not scroll while the sheet moves or is
 * dragged, and their gutter is kept (app.css THE TRAY). (4) The curve put
 * half the distance in the first 45ms; now it eases in and out over 300ms
 * (`TRAY_EASE`), the same curve both ways, from where it is to where it goes.
 *
 * THE CLOSE CHIP (17 Dec 2026, the owner: "a close chip on an in-progress
 * item, when it is the selected one, and the tray is closed"). The half-open
 * row ends in × (./task-cards.tsx `closeLit`, ../../ai/lists.tsx Row),
 * which closes the thread beside the list as its own × does; the row then
 * fades as the sheet goes down to the bar, and focus is on the bar. The
 * open tray draws the same row with its chip folded away (app.css THE CLOSE
 * CHIP): where the row slides between the two, the chip folds as it slides
 * up and unfolds as it slides back (`foldChip`), on the sheet's time and
 * curve, so the row's end never jumps.
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

import { ChevronUpIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { useIsomorphicLayoutEffect } from '../../../lib/legacy-dom';
import { reducedMotion } from '../../../lib/reduced-motion';
import { forgetTrayShare, keepTrayShare, readTrayShare } from './open-cards';
import { ScrollDiag } from './scroll-diag';

/** The bar's height: an open tray is never shorter, so the bar is always there to shut it. */
export const TRAY_BAR = 48;

/** Air kept between the pinned head and an open tray's top. */
export const TRAY_AIR = 8;

/** How long the sheet takes to move between shut, half, In progress and everything, either way. */
export const TRAY_MOTION_MS = 300;

/** The curve it moves on, both ways: it eases in and out (NOTHING JUMPS AS IT MOVES). */
export const TRAY_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)';

/** How long the rows take to fade in or out where they do not slide: the first part of the sheet's motion. */
export const TRAY_FADE_MS = Math.round(TRAY_MOTION_MS * 0.6);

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

/** Let go of a drag, or step by key, less than this far from the first stop's height, over it or under it, and it lands there, Done folded (TWO STOPS). */
export const TRAY_STOP_SLACK = 40;

/** How long after a drag is let go the click it leaves behind is swallowed. */
const CLICK_AFTER_DRAG_MS = 500;

/** The tray's token in the kit's gesture lock. */
const TRAY_GESTURE = 'workshop-tray-bar';

/** Shut, the bar alone; half, the bar and the one row open beside the list; open, both sections (Done folded or not: `full`). */
export type TrayState = 'shut' | 'half' | 'open';

const RANK: Readonly<Record<TrayState, number>> = { shut: 0, half: 1, open: 2 };

/** Pure: how far open the tray is, from 0 (shut) to 3 (open with Done unfolded): what moves it up or down. */
export function trayRank(state: TrayState, full: boolean): number {
  return RANK[state] + (state === 'open' && full ? 1 : 0);
}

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
 * as for trayRoom). With nothing kept, the room: it is as tall as what it
 * holds up to just under the head (THE TRAY FITS WHAT IT HOLDS; until 17 Dec
 * 2026 at most half the panel), and never less than the bar itself. With a
 * kept share of the room (DRAG THE BAR), that share of it, held between
 * TRAY_OPEN_MIN and the room. Null when it cannot be measured.
 */
export function trayCap(foot: number, panelTop: number, headFoot: number | null, share: number | null = null): number | null {
  const room = trayRoom(foot, panelTop, headFoot);
  if (room == null) return null;
  if (share != null && Number.isFinite(share) && share > 0) return shareHeight(share, room);
  return room;
}

/**
 * Pure: how far the open tray's rows are shifted up while its sheet is
 * dragged from half open (THE ROW SLIDES): all the way (`-off`, the lit row
 * under the bar) at the half-open height `from`, none at the first stop's
 * height `stop` and over it, and in proportion between.
 */
export function slideAt(height: number, from: number, stop: number, off: number): number {
  if (!(off > 0)) return 0;
  const along = stop > from ? clamp((height - from) / (stop - from), 0, 1) : 1;
  // `|| 0`: in place is 0, never -0.
  return Math.round(-off * (1 - along)) || 0;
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
  /** The first stop's height, to fold Done back to when let go near it; null where Done cannot fold. */
  stop: number | null;
  /** The drag itself unfolded Done (it was folded when the drag began). */
  unfolded: boolean;
  /** Dragged up from half open: how far the lit row is below the open tray's top (THE ROW SLIDES), else null. */
  off: number | null;
}

/** What the open tray's rows do while the sheet moves: slide (from, to, in px) and fade (from, to, in opacity). */
interface BodyPlan {
  shift?: readonly [number, number];
  fade?: readonly [number, number];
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
  /** Open, Done is unfolded too: the second stop (TWO STOPS). */
  full?: boolean;
  /** Unfold or fold Done, where it can be: a drag draws everything, and folds it back when let go near the first stop. */
  onFull?: (full: boolean) => void;
  onToggle: (open: boolean) => void;
  progress: TrayPart;
  done: TrayPart;
  /** Half open: the one row open beside the list, as the list draws it. */
  peek?: ReactNode;
  /**
   * The two sections (ListCards), drawn in the tray's sheet; as a function,
   * told whether the tray is drawn open and Done drawn unfolded, each of
   * which stays so while the sheet goes down and is so at once as it grows
   * (`state` and `full` are what is asked).
   */
  children: ReactNode | ((drawn: { open: boolean; full: boolean }) => ReactNode);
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

export function ListTray({ state, full = false, onFull, onToggle, progress, done, peek = null, children }: ListTrayProps): ReactNode {
  const t = useMessages('project');
  const bodyId = useId();
  const trayRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const peekRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const rowRef = useRef<HTMLSpanElement | null>(null);
  const wholeRef = useRef<HTMLSpanElement | null>(null);
  // Too narrow for every part: the "new" and "today" parts go first.
  const [tight, setTight] = useState(false);
  // WHAT IS DRAWN: the state asked for, except while the sheet moves down
  // from a bigger one, which stays drawn until it is down (IT MOVES BOTH
  // WAYS, above). `open` is the open tray drawn: its sections in sight;
  // `drawnFull`, Done's rows drawn unfolded in it (TWO STOPS).
  const [drawn, setDrawn] = useState<TrayState>(state);
  const fullAsked = state === 'open' && full;
  const [drawnFull, setDrawnFull] = useState(fullAsked);
  const open = drawn === 'open';
  // The row last peeked, kept so a tray going down from half still shows it
  // after the thread beside the list has changed.
  const lastPeek = useRef<ReactNode>(null);
  if (peek) lastPeek.current = peek;
  const peekShown = drawn === 'half' ? (peek || lastPeek.current) : null;
  // The motion under way, the height the sheet rests at, and the height a
  // motion broken off was at, for the next to start from; the rows' own
  // slide or fade beside it (NOTHING JUMPS AS IT MOVES), and where a drag
  // let go of them.
  const motion = useRef<Animation | null>(null);
  const rowsMotion = useRef<Animation | null>(null);
  const chipMotion = useRef<Animation | null>(null);
  const restH = useRef<number | null>(null);
  const carry = useRef<number | null>(null);
  const carryShift = useRef<number | null>(null);
  const peekH = useRef<number | null>(null);
  // What was drawn before the tray grew, so the growth knows whether its rows slide or fade in;
  // and whether the half-open row is to fade in once drawn (it did not slide there).
  const grewFrom = useRef<TrayState | null>(null);
  const peekIn = useRef(false);
  // What was asked last: a dragged height is forgotten when Done folds or the tray shuts.
  const lastAsked = useRef<{ state: TrayState; full: boolean } | null>(null);
  // DRAG THE BAR: the pointer on the open bar, whether it is dragging, until
  // when the click a drag leaves behind is swallowed, and the open tray's
  // measure, for a drag or a key to set its new height by.
  const barDrag = useRef<BarDrag | null>(null);
  const [dragging, setDragging] = useState(false);
  const swallowUntil = useRef(0);
  const measureRef = useRef<(() => void) | null>(null);
  // Nothing moves until the person has pressed or typed on the page: not
  // the sheet, and not its colours either (`data-ai-tray-armed`, app.css).
  const armed = useRef(false);
  const [moves, setMoves] = useState(false);
  useEffect(() => {
    const arm = () => { armed.current = true; setMoves(true); };
    window.addEventListener('pointerdown', arm, { capture: true, once: true });
    window.addEventListener('keydown', arm, { capture: true, once: true });
    return () => {
      window.removeEventListener('pointerdown', arm, { capture: true });
      window.removeEventListener('keydown', arm, { capture: true });
    };
  }, []);

  useEffect(() => {
    const row = rowRef.current;
    const whole = wholeRef.current;
    if (!row || !whole || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => setTight(whole.scrollWidth > row.clientWidth + 0.5);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(row);
    seen.observe(whole);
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

  // The rows' shift and fade as they are drawn now (a motion under way may have moved them).
  const shiftNow = (): number => {
    const inner = innerRef.current;
    if (!inner || typeof DOMMatrixReadOnly === 'undefined') return 0;
    const at = getComputedStyle(inner).transform;
    if (!at || at === 'none') return 0;
    try { return new DOMMatrixReadOnly(at).m42; } catch { return 0; }
  };
  const fadeNow = (): number => {
    const inner = innerRef.current;
    const seen = inner ? Number(getComputedStyle(inner).opacity) : 1;
    return Number.isFinite(seen) ? seen : 1;
  };

  // Every motion stopped, the sheet's and the rows', and the rows scroll again.
  const stopMotion = () => {
    motion.current?.cancel();
    motion.current = null;
    rowsMotion.current?.cancel();
    rowsMotion.current = null;
    chipMotion.current?.cancel();
    chipMotion.current = null;
    bodyRef.current?.style.removeProperty('overflow-y');
  };

  // THE CLOSE CHIP: the lit row's chip in the open tray, folded there, from
  // `from` to `to` (1 unfolded, as under the shut bar; 0 folded), on the
  // sheet's time and curve, as the row slides. Its own width is the chip's.
  const foldChip = (from: 0 | 1, to: 0 | 1) => {
    const lit = bodyRef.current?.querySelector('[data-ai-lit]');
    const room = (lit?.closest('[data-ai-row]') || lit)?.querySelector<HTMLElement>('[data-ai-row-close-room]');
    const chip = room?.firstElementChild as HTMLElement | null | undefined;
    if (!room || !chip || typeof room.animate !== 'function') return;
    const w = chip.offsetWidth;
    const at = (i: 0 | 1): Keyframe => ({ width: `${w * i}px`, opacity: i, visibility: 'visible' });
    chipMotion.current = room.animate([at(from), at(to)], { duration: TRAY_MOTION_MS, easing: TRAY_EASE, fill: 'forwards' });
  };

  // THE ROW SLIDES: how far below the open tray's top the row lit beside the
  // list is, where it is one of In progress's; else null, and the rows fade.
  // A row of Done is under Done's summary row, too far down to slide there.
  const litOffset = (): number | null => {
    const body = bodyRef.current;
    if (!body || body.hidden) return null;
    const lit = body.querySelector('[data-ai-lit]');
    const row = lit ? (lit.closest('[data-ai-row]') || lit) : null;
    if (!row || row.closest('[data-fold="shut"], [data-board-card-sum]')) return null;
    const off = row.getBoundingClientRect().top - body.getBoundingClientRect().top - shiftNow();
    return off >= 0 ? Math.round(off) : null;
  };

  // The first stop's height (TWO STOPS): the bar and what the rows take
  // without Done's, up to the room, read off the rows as they are drawn.
  const stopHeight = (): number => {
    const body = bodyRef.current;
    const inner = innerRef.current;
    const tray = trayRef.current;
    if (!body || !inner || !tray) return TRAY_BAR;
    const fold = inner.querySelector<HTMLElement>('[data-board-card-sum] [data-board-card-body]');
    const pad = getComputedStyle(body);
    const rows = inner.offsetHeight - (fold ? fold.offsetHeight : 0);
    const natural = Math.ceil(TRAY_BAR + (parseFloat(pad.paddingTop) || 0) + rows + (parseFloat(pad.paddingBottom) || 0));
    const room = measureTray(tray).room;
    return clamp(natural, TRAY_BAR, room ?? natural);
  };

  // The sheet from one height to another, on the tray's one curve, both
  // ways, and its rows beside it (`plan`). `then` runs once it is there
  // (the state it was going to is drawn); without one it rests where the
  // page's own style puts it. The rows do not scroll while it moves, so no
  // scroll bar comes and goes on the way.
  const moveSheet = (sheet: HTMLElement, from: number, to: number, then: (() => void) | null, plan: BodyPlan = {}) => {
    const inner = innerRef.current;
    const rows = inner && (plan.shift || plan.fade) ? plan : null;
    if (Math.abs(to - from) < 1 && !rows) { then?.(); return; }
    bodyRef.current?.style.setProperty('overflow-y', 'hidden');
    const anim = sheet.animate(
      [{ height: `${from}px` }, { height: `${to}px` }],
      { duration: TRAY_MOTION_MS, easing: TRAY_EASE, fill: 'forwards' },
    );
    motion.current = anim;
    if (inner && rows) {
      const frame = (i: 0 | 1): Keyframe => ({
        ...(rows.shift ? { transform: `translateY(${rows.shift[i]}px)` } : {}),
        ...(rows.fade ? { opacity: rows.fade[i] } : {}),
      });
      // A slide keeps the sheet's time and curve, so the row and the sheet's edge move as one; a fade is quicker.
      const timing: KeyframeAnimationOptions = rows.shift
        ? { duration: TRAY_MOTION_MS, easing: TRAY_EASE, fill: 'forwards' }
        : { duration: TRAY_FADE_MS, easing: rows.fade && rows.fade[1] > rows.fade[0] ? 'ease-out' : 'ease', fill: 'forwards' };
      rowsMotion.current = inner.animate([frame(0), frame(1)], timing);
    }
    anim.onfinish = () => {
      if (motion.current !== anim) return;
      if (then) { carry.current = to; then(); return; }
      stopMotion();
      restH.current = sheet.getBoundingClientRect().height;
    };
  };

  // THE MOTION, before each change is painted, and after the open tray's
  // room is measured (above), so it moves to where the tray will rest. Growing: the new state is
  // drawn at once and the sheet moves up to it from where it was. Shrinking:
  // what was drawn stays while the sheet moves down to the new state's
  // height (the bar, the bar and its row, or the first stop), then the new state is drawn.
  useIsomorphicLayoutEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    // A height dragged to holds until Done folds or the tray shuts (THE TRAY FITS WHAT IT HOLDS).
    const was = lastAsked.current;
    lastAsked.current = { state, full: fullAsked };
    if (was && ((was.state === 'open' && state !== 'open') || (was.full && !fullAsked))) {
      forgetTrayShare();
      measureRef.current?.();
    }
    // A drag has the sheet (DRAG THE BAR): no motion of its own, and the
    // tray a drag up opened is drawn open.
    if (barDrag.current?.height != null) {
      if (state === 'open' && drawn !== 'open') setDrawn('open');
      if (fullAsked && !drawnFull) setDrawnFull(true);
      return;
    }
    const running = motion.current;
    const fromH = running ? sheet.getBoundingClientRect().height : (carry.current ?? restH.current);
    // Where a motion broken off, or a drag let go, left the rows.
    const fromShift = rowsMotion.current ? shiftNow() : (carryShift.current ?? 0);
    const fromFade = rowsMotion.current ? fadeNow() : 1;
    carry.current = null;
    carryShift.current = null;
    stopMotion();
    const still = !armed.current || reducedMotion() || typeof sheet.animate !== 'function';
    if (still) {
      if (drawn !== state || drawnFull !== fullAsked) {
        setDrawn(state);
        setDrawnFull(fullAsked);
        return;
      }
      restH.current = sheet.getBoundingClientRect().height;
      return;
    }
    const move = (from: number, to: number, then: (() => void) | null, plan?: BodyPlan) => moveSheet(sheet, from, to, then, plan);
    if (trayRank(state, fullAsked) < trayRank(drawn, drawnFull)) {
      // Down: to the first stop, Done's rows kept until it is there; or to
      // the bar, or the bar and the row it keeps.
      let to: number;
      let plan: BodyPlan = {};
      if (state === 'open') {
        to = stopHeight();
        if (fromShift) plan = { shift: [fromShift, 0] };
      } else {
        let row = peekH.current;
        if (row == null) {
          const lit = sheet.querySelector('[data-ai-tray-body] [data-ai-lit]');
          const box = lit ? (lit.closest('[data-ai-row]') || lit) : null;
          row = box ? box.getBoundingClientRect().height + 8 : PEEK_GUESS;
        }
        // The bar, flush on the panel's foot with nothing under it (app.css FLUSH AT THE FOOT).
        to = state === 'shut' ? TRAY_BAR : TRAY_BAR + row;
        if (open) {
          // THE ROW SLIDES back under the bar, where it is in sight; else the rows fade as the sheet goes down.
          const off = state === 'half' ? litOffset() : null;
          plan = off != null ? { shift: [fromShift, -off] } : { fade: [fromFade, 0] };
          peekIn.current = off == null;
          // Its close chip unfolds on the way, so the half-open row has it as it is drawn.
          if (off != null) foldChip(0, 1);
        }
      }
      const land = () => {
        setDrawn(state);
        setDrawnFull(fullAsked);
      };
      if (fromH == null) { land(); return; }
      move(fromH, to, land, plan);
      return;
    }
    if (drawn !== state || drawnFull !== fullAsked) {
      carry.current = fromH;
      carryShift.current = fromShift;
      grewFrom.current = drawn;
      setDrawn(state);
      setDrawnFull(fullAsked);
      return;
    }
    // Drawn as asked: from where it was to where it rests now. That is
    // where it rests, kept here: a sheet that ends a motion at the height it
    // already rests at never tells the size watcher above.
    const to = sheet.getBoundingClientRect().height;
    restH.current = to;
    const came = grewFrom.current;
    grewFrom.current = null;
    // The half-open row fades in where it did not slide there.
    if ((peekIn.current || (state === 'half' && came === 'shut')) && peekRef.current && typeof peekRef.current.animate === 'function') {
      peekRef.current.animate([{ opacity: 0 }, { opacity: 1 }], { duration: TRAY_FADE_MS, easing: 'ease-out' });
    }
    peekIn.current = false;
    if (fromH == null) { restH.current = to; return; }
    let plan: BodyPlan = {};
    if (state === 'open' && came != null && came !== 'open') {
      // Opened: THE ROW SLIDES from under the bar to its place, where it is in sight there; else the rows fade in.
      const off = came === 'half' ? litOffset() : null;
      plan = off != null ? { shift: [fromShift || -off, 0] } : { fade: [0, 1] };
      // The close chip the half-open row had folds away as the row slides to its place.
      if (off != null) foldChip(1, 0);
    } else if (state === 'open' && (fromShift || fromFade < 1)) {
      // A motion broken off: the rows go on from where it left them.
      plan = {
        ...(fromShift ? { shift: [fromShift, 0] as const } : {}),
        ...(fromFade < 1 ? { fade: [fromFade, 1] as const } : {}),
      };
    }
    move(fromH, to, null, plan);
  }, [state, fullAsked, drawn, drawnFull]);

  useEffect(() => () => {
    motion.current?.cancel();
    rowsMotion.current?.cancel();
    chipMotion.current?.cancel();
  }, []);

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
  // Rows a drag slid (`shift`) slide the rest of the way with it.
  const settleOpen = (from: number, shift = 0) => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    stopMotion();
    sheet.style.removeProperty('height');
    sheet.style.removeProperty('max-height');
    measureRef.current?.();
    const to = sheet.getBoundingClientRect().height;
    restH.current = to;
    if (reducedMotion() || typeof sheet.animate !== 'function') return;
    moveSheet(sheet, from, to, null, shift ? { shift: [shift, 0] } : {});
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
      stop: null,
      unfolded: false,
      off: null,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the moves still come while the pointer is over the bar */ }
  };

  // Where a drag up from half open has slid the rows (THE ROW SLIDES), at this height.
  const dragShift = (drag: BarDrag, height: number): number => (
    drag.off == null ? 0 : slideAt(height, drag.from, drag.stop ?? drag.from, drag.off)
  );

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
      stopMotion();
      drag.height = dragHeight(drag.from, dy, drag.room);
      const fromHalf = drawn === 'half';
      // A drag draws everything (THE TRAY FITS WHAT IT HOLDS): Done unfolds as it starts.
      const unfold = !!onFull && !fullAsked;
      if (drag.opens) {
        // Opened and drawn open before the sheet grows: its sections are
        // there from the first frame the sheet is taller than the bar.
        flushSync(() => {
          onToggle(true);
          setDrawn('open');
          if (unfold) { onFull?.(true); setDrawnFull(true); }
        });
      } else if (unfold) {
        flushSync(() => {
          onFull?.(true);
          setDrawnFull(true);
        });
      }
      // Where Done folds back to when let go near it, read off what is drawn now.
      drag.stop = onFull ? stopHeight() : null;
      drag.unfolded = unfold;
      // From half open, the lit row slides from under the bar to its place as the sheet grows.
      drag.off = drag.opens && fromHalf ? litOffset() : null;
      setDragging(true);
    }
    e.preventDefault();
    drag.height = dragHeight(drag.from, dy, drag.room);
    sheet.style.height = `${drag.height}px`;
    sheet.style.maxHeight = 'none';
    if (drag.off != null) innerRef.current?.style.setProperty('transform', `translateY(${dragShift(drag, drag.height)}px)`);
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
    // The rows go on from where the drag slid them.
    const shift = dragShift(drag, drag.height);
    innerRef.current?.style.removeProperty('transform');
    // Let go low, or a drag that opened it taken away by the system: shut.
    if (cancelled ? drag.opens : dragRelease(drag.height) === 'shut') {
      // Down from where it was let go, as a press shuts it (to half when its thread is beside the list).
      sheet.style.removeProperty('height');
      sheet.style.removeProperty('max-height');
      carryShift.current = shift;
      carry.current = drag.height;
      onToggle(false);
      return;
    }
    // Let go near the first stop (within TRAY_STOP_SLACK, over it or under
    // it), or a drag that unfolded Done taken away: Done folds, and the tray settles there.
    if (onFull && drag.stop != null && (cancelled ? drag.unfolded : Math.abs(drag.height - drag.stop) < TRAY_STOP_SLACK)) {
      sheet.style.removeProperty('height');
      sheet.style.removeProperty('max-height');
      carryShift.current = shift;
      carry.current = drag.height;
      onFull(false);
      return;
    }
    if (!cancelled) keepTrayShare(trayShareOf(drag.height, drag.room));
    settleOpen(drag.height, shift);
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
    const up = e.key === 'ArrowUp';
    const to = stepHeight(from, up ? 1 : -1, room);
    if (onFull) {
      // TWO STOPS by key: Arrow Up at the first stop unfolds Done; a step
      // that comes near the first stop lands on it, nothing kept.
      const stop = stopHeight();
      if (up && !fullAsked && from >= stop - 1) { onFull(true); return; }
      if (Math.abs(to - stop) < TRAY_STOP_SLACK) {
        if (fullAsked) { onFull(false); return; }
        forgetTrayShare();
        settleOpen(from);
        return;
      }
    }
    keepTrayShare(trayShareOf(to, room));
    settleOpen(from);
  };

  return (
    <div
      ref={trayRef}
      className="ai-tray"
      data-ai-tray={drawn}
      // What is asked, at once: the sheet's and the bar's colours and the chevron follow it, fading as the sheet moves.
      data-ai-tray-to={state}
      // The slot keeps the half-open row's room while there is one, so the list behind does not move as the tray opens or shuts.
      data-ai-tray-row-room={peek || drawn === 'half' ? '' : undefined}
      data-ai-tray-armed={moves ? '' : undefined}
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
          <span ref={wholeRef} className="ai-tray-parts ai-tray-measure" aria-hidden="true">
            <Part part={progress} which="progress" />
            <Part part={done} which="done" />
          </span>
          <ChevronUpIcon className="ai-tray-chev" aria-hidden="true" />
        </button>
        {/* Half open: the one row open beside the list, under the bar. Its
            close chip (THE CLOSE CHIP) takes the row away: focus goes to the bar. */}
        {peekShown ? (
          <div
            ref={peekRef}
            className="ai-tray-peek"
            data-ai-tray-peek=""
            onClick={(e) => { if ((e.target as Element).closest?.('[data-ai-row-close]')) toggleRef.current?.focus(); }}
          >
            {peekShown}
          </div>
        ) : null}
        {/* The two sections are in the page while it is shut as well (hidden),
            shut themselves, so a check can find them where they are. */}
        <div
          ref={bodyRef}
          id={open ? bodyId : undefined}
          className="ai-tray-body"
          role="region"
          aria-label={t('project:boardList.tray.region')}
          hidden={!open}
          data-ai-tray-body=""
        >
          {/* The rows' own box, which slides and fades as the sheet moves (NOTHING JUMPS AS IT MOVES). */}
          <div ref={innerRef} className="ai-tray-in" data-ai-tray-in="">
            {typeof children === 'function' ? children({ open, full: open && drawnFull }) : children}
          </div>
        </div>
      </div>
      {/* ?scrolldiag=1 only: a developer's readout of what scrolls and where the tray stands (./scroll-diag.tsx). */}
      <ScrollDiag />
    </div>
  );
}
