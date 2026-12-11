/**
 * ONE YELLOW VOTE ON A THREAD PAGE, AND ALWAYS ONE TO REACH (11 Dec 2026).
 *
 * #7686 gave the description card a Vote of its own, decided once from the
 * layout, beside the status card's over the reply box. On a page of middling
 * length both were on screen at once, both the primary yellow. The rule now,
 * for a request's page and a change's alike, wherever they are drawn (the
 * full page, a project's Workshop panel, the column beside All workshop
 * threads; a desktop or a phone):
 *
 *   While the viewer can vote and has not, Vote is in three places, always:
 *   the thread's head (beside its ⋯), the description card (Try it beside
 *   it) and the status card over the reply box (Try it beside it). Exactly
 *   one is the yellow primary, the other two the grey secondary, and all
 *   three open the same vote:
 *     - the description card's, while it is on screen;
 *     - else the status card's, while it is on screen;
 *     - else the head's (the top of a long page, the middle of a long
 *       discussion).
 *
 *   Once they voted, no Vote anywhere: the head says "You voted yes" (or
 *   no) with a check, and both cards offer Try it and Take back my vote
 *   with the count.
 *
 *   It is the rule of a change UP FOR A VOTE (the status card's `vote`
 *   state), the one state whose main button is the vote. Every other state
 *   keeps its buttons as they were: no vote open, a vote that is settled, a
 *   viewer who may not vote (Join stands in for it), and a change whose
 *   vote is open while its tests run or after they failed, where the vote
 *   was one of the grey buttons and stays one (a yellow Vote there would
 *   ask for a vote on a change that is still being tested, or broken).
 *
 * THIS IS THE ONE PLACE THAT DECIDES IT. The page's head component (a
 * request's ./request-head.tsx, a change's ./change-head.tsx) calls
 * `useVotePlaces` once and hands the answer to all three: the head's
 * `StatusHead`, the description card's `StatusVoteRow` and the `StatusCard`
 * (./status-card.tsx). They are drawn by that one component (the head and the
 * card through portals), so the three change together, in one commit.
 *
 * "ON SCREEN" is the button itself, in the part of the scroller a reader can
 * see: below the pinned head card laid over its top, above the reply box at
 * its foot and above a phone's tab bar. It is read off the layout
 *
 *   - after every commit of the page's head, before the browser paints (a
 *     layout effect), so the first frame already has its one yellow Vote;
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

import type { StatusAction, StatusView } from './status-card-model';

/** Where a Vote stands on the page. */
export type VotePlace = 'head' | 'description' | 'card';

/**
 * The page's vote, for these three places: one this viewer can cast
 * (`cast`), one they have cast and can take back (`voted`), or neither
 * (null: the page draws what it always drew).
 */
export type VoteStanding = 'cast' | 'voted' | null;

/**
 * Pure: the page's vote as the three places read it, from the status card's
 * own view. Only while it is up for a vote (`key` 'vote'): `cast` while the
 * card's main button is this viewer's vote, `voted` once they voted and can
 * take it back.
 */
export function voteStanding(view: Pick<StatusView, 'key' | 'vote' | 'actions' | 'primary'>): VoteStanding {
  const vote = view.vote;
  if (!vote || view.key !== 'vote') return null;
  if (vote.mine) return view.actions.some((a) => a.id === 'takeBack') ? 'voted' : null;
  // A non-member's main button is Join, and the vote is not theirs to cast.
  return view.primary === 'approve' ? 'cast' : null;
}

/** Whether each of the two cards' Votes is on screen; null before it is read. */
export interface VoteSeen {
  description: boolean | null;
  card: boolean | null;
}

/**
 * Pure: which of the three Votes is the yellow one. The description card's
 * while it is on screen, else the status card's while it is, else the
 * head's, which is always on screen. Never none, never two.
 */
export function primaryVotePlace(seen: VoteSeen): VotePlace {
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
 * Pure: a place's buttons with the vote's own `primary` set by the rule:
 * filled where the yellow Vote is (`place === here`), grey anywhere else.
 * The order and every other button stay as they were, so the Vote does not
 * move when it changes colour. Anything but a vote to cast is left alone.
 */
export function placeActions(actions: readonly StatusAction[], places: Pick<VotePlaces, 'standing' | 'place'> | null | undefined, here: VotePlace): StatusAction[] {
  if (!places || places.standing !== 'cast') return actions.slice();
  const primary = places.place === here;
  return actions.map((a) => (a.id === 'approve' ? { ...a, primary } : a));
}

/** What the page's head component hands to the three places. */
export interface VotePlaces {
  standing: VoteStanding;
  /** Which Vote is the yellow one (only meaningful while `standing` is `cast`). */
  place: VotePlace;
  /**
   * Put on a node inside the page (the description card's vote row's slot,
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
 * A place's Vote: the element marked with its id, or the button inside it
 * when it is a box-less wrapper (the vote picker's own button).
 */
function voteButton(scope: ParentNode, selector: string): HTMLElement | null {
  const marked = scope.querySelector<HTMLElement>(selector);
  if (!marked) return null;
  return marked.classList.contains('contents') ? marked.querySelector<HTMLElement>('button, a[href]') : marked;
}

/** The two cards' Votes, as ./status-card.tsx marks them. */
export const DESCRIPTION_VOTE = '[data-status-vote-act="approve"]';
export const CARD_VOTE = '#gc-thread-status [data-status-act="approve"]';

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
 * Where the yellow Vote is on this page, for its three places. Called once,
 * by the page's head component, with the status card's view. See the top of
 * this file for when it is read.
 */
export function useVotePlaces(view: Pick<StatusView, 'key' | 'vote' | 'actions' | 'primary'>): VotePlaces {
  const standing = voteStanding(view);
  const anchor = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<VotePlace>('head');
  const placeRef = useRef<VotePlace>(place);
  placeRef.current = place;
  const seen = useRef<VoteSeen>({ description: null, card: null });
  const active = useRef(false);
  active.current = standing === 'cast';
  const bound = useRef<{ scroller: HTMLElement; off: () => void } | null>(null);

  // Reads the two Votes where they stand now, and says which is yellow.
  const read = useRef<() => VotePlace | null>(() => null);
  read.current = () => {
    const parts = pageParts(anchor.current);
    if (!parts) return null;
    const band = bandOf(parts);
    const ratio = (selector: string) => {
      const node = voteButton(parts.page, selector);
      return node ? shownRatio(node.getBoundingClientRect(), band) : 0;
    };
    const next: VoteSeen = {
      description: nextSeen(seen.current.description, ratio(DESCRIPTION_VOTE)),
      card: nextSeen(seen.current.card, ratio(CARD_VOTE)),
    };
    seen.current = next;
    return primaryVotePlace(next);
  };

  // Every commit of the page's head, before the browser paints: a new state,
  // the cards' buttons drawn or redrawn, the page found for the first time.
  useLayoutEffect(() => {
    const parts = active.current ? pageParts(anchor.current) : null;
    if (bound.current && bound.current.scroller !== parts?.scroller) {
      bound.current.off();
      bound.current = null;
    }
    if (!parts) {
      seen.current = { description: null, card: null };
      return;
    }
    if (!bound.current) bound.current = { scroller: parts.scroller, off: watch(parts, () => {
      if (!active.current) return;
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
