/**
 * ONE YELLOW MAIN ACTION ON A THREAD PAGE, AND ALWAYS ONE TO REACH
 * (11 Dec 2026).
 *
 * #7686 gave the description card a Vote of its own, decided once from the
 * layout, beside the status card's over the reply box, and the pinned head
 * drew a yellow shortcut ("Build it ↓", "Vote ↓") that only scrolled down to
 * the card. On a page of middling length two or three yellow buttons asked
 * for the same thing at once. The rule now, for a request's page and a
 * change's alike, wherever they are drawn (the full page, a project's
 * Workshop panel, the column beside All workshop threads; a desktop or a
 * phone):
 *
 *   Whatever the state expects of the viewer, the status card's one primary
 *   button (status-card-model.ts EXPECTED: the request's next step, Build
 *   it, Fix it, Let it try again, Vote, See what's wrong, Open the app, and
 *   Join for a non-member), is in three places, always: the thread's head
 *   (beside its ⋯), the description card (with the buttons that belong
 *   beside it, as Try it sits beside Vote) and the status card. Exactly one
 *   is the yellow primary, the other two the grey secondary, and all three
 *   do the same thing:
 *     - the description card's, while it is on screen;
 *     - else the status card's, while it is on screen;
 *     - else the head's (the top of a long page, the middle of a long
 *       discussion).
 *
 *   A state that expects nothing of the viewer keeps every button grey, and
 *   the head draws none. Once the viewer has done the thing, its state moves
 *   on and no copy of it is left; a vote stays up for everyone else, so
 *   after voting the head says "You voted yes" (or no) with a check, and the
 *   two cards offer Take back my vote and Try it with the count.
 *
 *   An action that needs something chosen first must not act blind from a
 *   place that does not show the choice: Build it on a plan with choices
 *   (they are picked in the plan's card) and answering Homeroom bot's
 *   question (it is answered in the replies). There the head's and the
 *   description card's copies take the viewer to the place where they
 *   choose, as the old shortcut did (`StatusButton.choose`, the page's own),
 *   and the status card's acts.
 *
 * THIS IS THE ONE PLACE THAT DECIDES IT. The page's head component (a
 * request's ./request-head.tsx, a change's ./change-head.tsx) calls
 * `useActionPlaces` once and hands the answer to all three: the head's
 * `StatusHead`, the description card's `StatusVoteRow` (its action row) and
 * the `StatusCard` (./status-card.tsx). They are drawn by that one
 * component (the head and the card through portals), so the three change
 * together, in one commit.
 *
 * "ON SCREEN" is the button itself, in the part of the scroller a reader can
 * see: below the pinned head card laid over its top, above the reply box at
 * its foot and above a phone's tab bar. It is read off the layout
 *
 *   - after every commit of the page's head, before the browser paints (a
 *     layout effect), so the first frame already has its one yellow button;
 *   - on every scroll of the scroller, and whenever the scroller, a part of
 *     it, the head or the reply box changes size (a ResizeObserver, which
 *     also runs before paint), committed at once (`flushSync`), so the
 *     swap lands in the frame that caused it.
 *
 * At an edge it does not flicker: a button counts as on screen once three
 * quarters of it shows and stops counting only when less than a quarter
 * does (`nextSeen`), so a button half under the head stays whatever it was
 * until the reader scrolls on.
 */

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

import type { StatusAction, StatusActionId, StatusView } from './status-card-model';

/** Where a copy of the main action stands on the page. */
export type ActionPlace = 'head' | 'description' | 'card';

/**
 * What the three places draw: the state's main action (`act`, by its id),
 * the viewer's vote once cast (`voted`, no Vote anywhere), or nothing of
 * their own (null: every button grey, no head button).
 */
export type ActionStanding =
  | { kind: 'act'; id: StatusActionId }
  | { kind: 'voted'; mine: 'yes' | 'no' }
  | null;

/**
 * Pure: the page's main action, from the status card's own view. The card's
 * primary button whatever the state (`act`); a vote this viewer has cast and
 * can take back while it is up for a vote (`voted`); else null.
 */
export function actionStanding(view: Pick<StatusView, 'key' | 'vote' | 'actions' | 'primary'>): ActionStanding {
  if (view.primary) return { kind: 'act', id: view.primary };
  const mine = view.vote?.mine || null;
  if (view.key === 'vote' && mine && view.actions.some((a) => a.id === 'takeBack')) return { kind: 'voted', mine };
  return null;
}

/** Whether each card's copy is on screen; null before it is read. */
export interface ActionSeen {
  description: boolean | null;
  card: boolean | null;
}

/**
 * Pure: which of the three copies is the yellow one. The description card's
 * while it is on screen, else the status card's while it is, else the
 * head's, which is always on screen. Never none, never two.
 */
export function primaryPlace(seen: ActionSeen): ActionPlace {
  if (seen.description) return 'description';
  if (seen.card) return 'card';
  return 'head';
}

/** Three quarters of a button showing makes it on screen; under a quarter, off. */
export const SEEN_ENTER = 0.75;
export const SEEN_LEAVE = 0.25;

/**
 * Pure: whether a button is on screen now, from how much of it shows
 * (`ratio`, 0 to 1) and what it was before. The first reading (`before`
 * null) splits at half. After it, the two thresholds apart keep a button at
 * an edge from swapping back and forth.
 */
export function nextSeen(before: boolean | null, ratio: number): boolean {
  if (before === null) return ratio >= 0.5;
  return before ? ratio > SEEN_LEAVE : ratio >= SEEN_ENTER;
}

/** Pure: how much of a box shows (0 to 1) between `top` and `bottom`. */
export function shownRatio(box: { top: number; bottom: number; height: number; width: number }, band: { top: number; bottom: number }): number {
  if (!(box.height > 0) || !(box.width > 0)) return 0;
  const shown = Math.min(box.bottom, band.bottom) - Math.max(box.top, band.top);
  return shown > 0 ? Math.min(1, shown / box.height) : 0;
}

/**
 * Pure: a place's buttons with the main action's `primary` set by the rule:
 * filled where the yellow copy is (`place === here`), grey anywhere else.
 * The order and every other button stay as they were, so nothing moves when
 * it changes colour. With nothing to act on, the buttons are left alone.
 */
export function placeActions(actions: readonly StatusAction[], places: Pick<ActionPlaces, 'standing' | 'place'> | null | undefined, here: ActionPlace): StatusAction[] {
  const standing = places?.standing;
  if (!places || !standing || standing.kind !== 'act') return actions.slice();
  const primary = places.place === here;
  return actions.map((a) => (a.id === standing.id ? { ...a, primary } : a));
}

/** What the page's head component hands to the three places. */
export interface ActionPlaces {
  standing: ActionStanding;
  /** Which copy is the yellow one (only meaningful while `standing` is `act`). */
  place: ActionPlace;
  /**
   * Put on a node inside the page (the description card's row's slot,
   * ./status-card.tsx StatusVoteRow): the page and its scroller are found
   * from it.
   */
  anchor: RefObject<HTMLDivElement | null>;
}

/** The thread page a node is in, its scroller, its pinned head and its reply box. */
function pageParts(node: Element | null): { page: HTMLElement; scroller: HTMLElement; head: HTMLElement | null; foot: HTMLElement | null } | null {
  const page = node?.closest<HTMLElement>('.dev-request') || null;
  const scroller = page?.querySelector<HTMLElement>(':scope > .dev-request-sheet > .dev-request-scroll') || null;
  if (!page || !scroller) return null;
  return {
    page,
    scroller,
    head: page.querySelector<HTMLElement>(':scope > .dev-request-sheet > .dev-request-bar .messages-thread-header'),
    foot: page.querySelector<HTMLElement>(':scope > .dev-request-sheet > :is(.messages-composer, .platform-safe-bar)'),
  };
}

/**
 * A place's copy: the element marked with its id, or the button inside it
 * when it is a box-less wrapper (a button drawn by its owner, such as the
 * vote picker's own).
 */
function copyOf(scope: ParentNode, selector: string): HTMLElement | null {
  const marked = scope.querySelector<HTMLElement>(selector);
  if (!marked) return null;
  return marked.classList.contains('contents') ? marked.querySelector<HTMLElement>('button, a[href]') : marked;
}

/** The two cards' copies of action `id`, as ./status-card.tsx marks them. */
export const descriptionCopy = (id: StatusActionId): string => `[data-status-vote-act="${id}"]`;
export const cardCopy = (id: StatusActionId): string => `#gc-thread-status [data-status-act="${id}"]`;

/**
 * The part of the scroller a reader can see: under the head laid over its
 * top, over the reply box at its foot, over a phone's tab bar, inside the
 * window.
 */
function bandOf(parts: NonNullable<ReturnType<typeof pageParts>>): { top: number; bottom: number } {
  const box = parts.scroller.getBoundingClientRect();
  let top = box.top;
  let bottom = box.bottom;
  const head = parts.head?.getBoundingClientRect();
  if (head && head.height > 0 && head.bottom > top && head.top < bottom) top = Math.max(top, head.bottom);
  const foot = parts.foot?.getBoundingClientRect();
  if (foot && foot.height > 0 && foot.top < bottom && foot.bottom > top) bottom = Math.min(bottom, foot.top);
  const tabs = typeof document !== 'undefined' ? document.getElementById('platform-tabs') : null;
  const bar = tabs?.getBoundingClientRect();
  if (bar && bar.height > 0 && bar.top > top && bar.top < bottom && bar.left < box.right && bar.right > box.left) bottom = Math.min(bottom, bar.top);
  if (typeof window !== 'undefined' && window.innerHeight > 0) bottom = Math.min(bottom, window.innerHeight);
  return { top, bottom };
}

/**
 * Where the yellow copy of the main action is on this page, for its three
 * places. Called once, by the page's head component, with the status card's
 * view. See the top of this file for when it is read.
 */
export function useActionPlaces(view: Pick<StatusView, 'key' | 'vote' | 'actions' | 'primary'>): ActionPlaces {
  const standing = actionStanding(view);
  const acting = standing && standing.kind === 'act' ? standing.id : null;
  const anchor = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<ActionPlace>('head');
  const placeRef = useRef<ActionPlace>(place);
  placeRef.current = place;
  const seen = useRef<ActionSeen>({ description: null, card: null });
  // The action the readings above were taken of: a new one starts afresh.
  const of = useRef<StatusActionId | null>(null);
  const actingRef = useRef<StatusActionId | null>(acting);
  actingRef.current = acting;
  const bound = useRef<{ scroller: HTMLElement; off: () => void } | null>(null);

  // Reads the two cards' copies where they stand now, and says which is yellow.
  const read = useRef<() => ActionPlace | null>(() => null);
  read.current = () => {
    const id = actingRef.current;
    const parts = id ? pageParts(anchor.current) : null;
    if (!id || !parts) return null;
    if (of.current !== id) {
      of.current = id;
      seen.current = { description: null, card: null };
    }
    const band = bandOf(parts);
    const ratio = (selector: string) => {
      const node = copyOf(parts.page, selector);
      return node ? shownRatio(node.getBoundingClientRect(), band) : 0;
    };
    const next: ActionSeen = {
      description: nextSeen(seen.current.description, ratio(descriptionCopy(id))),
      card: nextSeen(seen.current.card, ratio(cardCopy(id))),
    };
    seen.current = next;
    return primaryPlace(next);
  };

  // Every commit of the page's head, before the browser paints: a new state,
  // the cards' buttons drawn or redrawn, the page found for the first time.
  useLayoutEffect(() => {
    const parts = actingRef.current ? pageParts(anchor.current) : null;
    if (bound.current && bound.current.scroller !== parts?.scroller) {
      bound.current.off();
      bound.current = null;
    }
    if (!parts) {
      of.current = null;
      seen.current = { description: null, card: null };
      return;
    }
    if (!bound.current) bound.current = { scroller: parts.scroller, off: watch(parts, () => {
      const next = read.current();
      if (!next || next === placeRef.current) return;
      placeRef.current = next;
      flushSync(() => setPlace(next));
    }) };
    const next = read.current();
    if (next && next !== placeRef.current) {
      placeRef.current = next;
      setPlace(next);
    }
  });
  useEffect(() => () => {
    bound.current?.off();
    bound.current = null;
  }, []);

  return { standing, place, anchor };
}

/**
 * Calls `update` whenever what is on screen in the page may have changed: a
 * scroll, the window's size, or the size of the scroller, any part of it,
 * the head or the reply box. Returns the way to stop.
 */
function watch(parts: NonNullable<ReturnType<typeof pageParts>>, update: () => void): () => void {
  const { scroller } = parts;
  scroller.addEventListener('scroll', update, { passive: true });
  if (typeof window !== 'undefined') window.addEventListener('resize', update);
  const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(() => update()) : null;
  const observeAll = () => {
    if (!sizes) return;
    sizes.disconnect();
    sizes.observe(scroller);
    for (const part of Array.from(scroller.children)) sizes.observe(part);
    const fresh = pageParts(scroller);
    if (fresh?.head) sizes.observe(fresh.head);
    if (fresh?.foot) sizes.observe(fresh.foot);
  };
  observeAll();
  // A part put in or taken out (a host the thread fills later).
  const kids = typeof MutationObserver === 'function' ? new MutationObserver(() => { observeAll(); update(); }) : null;
  kids?.observe(scroller, { childList: true });
  return () => {
    scroller.removeEventListener('scroll', update);
    if (typeof window !== 'undefined') window.removeEventListener('resize', update);
    sizes?.disconnect();
    kids?.disconnect();
  };
}
