/**
 * THE TOP OF A HUB, FROM THIS DEVICE'S COPY (29 Dec 2026).
 *
 * A Hub opened before is drawn at once: its banner (what it is, who it is
 * for, who is around) and the doors under it whose words do not change with
 * the day. The project's own record, its community's and its lists are asked
 * for in the same moment, and the page goes on to what they say. It used to
 * stand as its outline until all of them had answered.
 *
 * WHAT WAITS FOR THE SERVER, in its own place and at its own size, is all
 * that has to be current: the buttons (Join, Open, Invite, the ⋯), what
 * waits on the viewer, hearts and plays, unread counts, what went live, the
 * Discussion, and any proposal about who the project is for. None of it is
 * in the copy (`hubCopyOf`), so none can be drawn from it.
 *
 * WHOSE A COPY IS, how old one may be and when it goes are lib/kept-copies.ts
 * ("Drawn first"). Besides:
 *   - it is kept from what the page drew, once everything on it was in.
 *     What came and went there has its room held, not its words: the notices
 *     over the banner, a change of who the project is for up for a vote, the
 *     cards between the banner and the doors (a first version being built, an
 *     update, a suggestion, an empty board's note) and the question about
 *     notifications. One that is gone gives its room back; a new one pushes
 *     the doors down as it comes;
 *   - none is kept of a page opened from an invite link, or drawn for
 *     somebody it is not (`?shot=`, a made-up community);
 *   - a community's record that does not come (15 s, lib/read-timeout.ts)
 *     leaves the copy's words and takes the held rooms away; the project, or
 *     that record, being refused deletes the copy.
 */
import { createContext, useContext, useEffect, useState } from 'react';

import { noteFresh, savedOn } from '../../../lib/freshness';
import { forgetKept, hasKept, keepCopy, keepRecent, recentCopy, recentReady } from '../../../lib/kept-copies';
import type { CommunityPayload, PlaceChannel } from './community-card';
import { hubShot } from './hub-shot';

/** How many projects' Hubs are kept, the last ones opened. */
export const KEPT_HUBS = 12;
/** How long after the last of a Hub is in it is kept as it stands. */
export const HUB_KEEP_MS = 800;

/** The project as the banner drew it: the page's own record of the app is not in yet. */
export interface HubFace {
  name: string | null;
  communityName: string | null;
  iconUrl: string | null;
  iconEmoji: string | null;
  /** It is Homeroom's own project, which has no app. */
  platform: boolean;
}

export interface HubCopy {
  face: HubFace;
  community: CommunityPayload;
  /** What stood under the banner, and is held as an outline: [part, height in px]. */
  held: Partial<Record<HubHeldPart, number>>;
}
export type HubHeldPart = 'notice' | 'actions' | 'audience' | 'between' | 'ask' | 'needs' | 'hearts' | 'discussion';

/**
 * A Hub on screen that this device's copy still stands in for: what of it the
 * server has yet to say. Given to its parts by the page (./workshop.tsx), and
 * null once all of it is in, or with no copy.
 */
export interface HubHeld {
  copy: HubCopy;
  /** The project's own record is on its way: its name and icon are the copy's. */
  record: boolean;
  /** Its community's is: the words are the copy's, and every button waits. */
  community: boolean;
  /** Its lists are: what waits on the viewer is not known. */
  lists: boolean;
}
export const HubHeldContext = createContext<HubHeld | null>(null);
export const useHubHeld = (): HubHeld | null => useContext(HubHeldContext);

/** A community's record for its words: the server's, else the copy's while it is asked. */
export function useHubWords(answered: CommunityPayload | null): CommunityPayload | null {
  const held = useHubHeld();
  return answered || (held?.community ? held.copy.community : null);
}

const nameOf = (slug: string) => `hub:${slug}:page`;

/** The words of a community's record that may be drawn before the server's answer (see the header). */
export function hubCopyOf(data: CommunityPayload): CommunityPayload {
  const faces = <T extends { id: number; username: string; avatarUrl?: string | null }>(people: T[] | null | undefined) => (people || [])
    .slice(0, 5).map(({ id, username, avatarUrl }) => ({ id, username, avatarUrl: avatarUrl ?? null }));
  const topics: PlaceChannel[] = (data.places?.channels || [])
    .filter((c) => c.kind === 'topic' && c.state === 'live')
    .map((c) => ({ ...c, unread: 0, requests: null }));
  return {
    slug: data.slug,
    name: data.name,
    description: data.description ?? null,
    cover: data.cover ?? null,
    charter: data.charter ? { text: data.charter.text, can_propose: false, change: null } : null,
    member_count: data.member_count,
    is_member: data.is_member,
    is_creator: data.is_creator,
    audience: data.audience,
    audience_label: data.audience_label,
    members: faces(data.members),
    activity: data.activity ? { active_week: data.activity.active_week, shipped_month: 0, active_people: faces(data.activity.active_people) } : null,
    shelf: data.shelf ?? null,
    template: data.template ?? null,
    made_from: data.made_from ?? null,
    versions: data.versions ?? null,
    places: topics.length ? { owed: null, channels: topics } : null,
    channel: null,
    // Only that there is no app to show yet, which the banner's picture goes by.
    first_version: data.first_version && data.first_version.line !== 'live'
      ? { line: data.first_version.line } as CommunityPayload['first_version'] : null,
    approval: null as unknown as CommunityPayload['approval'],
  };
}

/** How tall a held part may be: the Discussion runs past the screen, and only its start is held. */
const HELD_MAX = 1200;
/**
 * The notification question's room where it is owed and has not been drawn
 * here yet: what it takes with a title of two lines on a phone, and of one
 * from 768px, so that it fits and nothing under it moves as it comes. The
 * next time its own height is known.
 */
const askRoom = () => (window.innerWidth < 768 ? 160 : 120);
/** The notices over a project's page (../board-frame.tsx), and how tall they are now. */
const NOTICES = '#dev-main-pause-notice, #dev-release-stall-notice, #dev-code-pause-notice';
export function noticesHeight(): number {
  let tall = 0;
  // One that is not up is not measured: that would lay the page out for nothing.
  document.querySelectorAll<HTMLElement>(NOTICES).forEach((el) => { if (!el.classList.contains('hidden')) tall += el.offsetHeight; });
  return tall;
}
/** Tell `changed` when one of them comes, goes or changes size, before that is painted. */
export function watchNotices(changed: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {};
  const watch = new ResizeObserver(changed);
  document.querySelectorAll(NOTICES).forEach((el) => watch.observe(el));
  return () => watch.disconnect();
}

/**
 * Tell `changed` when a part of the Hub in `page` comes, goes or changes
 * size: the banner, its buttons, each card under it, what waits on the viewer.
 */
export function watchHub(page: HTMLElement, changed: () => void): () => void {
  if (typeof ResizeObserver !== 'function' || typeof MutationObserver !== 'function') return () => {};
  const sizes = new ResizeObserver(changed);
  const parts = () => page.querySelectorAll('.dev-ws-tabbody > :not(.dev-ws-hub-cols), [data-ws-hub-ask] > *, .dev-ws-hero-actions, [data-ws-hub-needs], [data-ws-hub-popularity]').forEach((el) => sizes.observe(el));
  const lists = new MutationObserver(() => { parts(); changed(); });
  page.querySelectorAll('.dev-ws-tabbody, [data-ws-hub-ask]').forEach((el) => lists.observe(el, { childList: true }));
  parts();
  return () => { sizes.disconnect(); lists.disconnect(); };
}

const HERO = '.dev-ws-hero-summary';
const REST = '.dev-ws-hub-cols';
const ASK = '.dev-ws-tabbody > :is([data-notify-ask], [data-ws-hub-ask])';
/**
 * The cards up between the banner and the doors, the question about
 * notifications apart: the part that follows them, and how much further down
 * it stands for them. A room held for them (`holdBetween`) is not counted.
 */
function cardsBetween(page: HTMLElement): { next: HTMLElement | null; tall: number } {
  const hero = page.querySelector<HTMLElement>(HERO);
  const ask = page.querySelector<HTMLElement>(ASK);
  const next = ask?.getClientRects().length ? ask : page.querySelector<HTMLElement>(REST);
  if (!hero || !next?.parentElement) return { next: null, tall: 0 };
  const gap = parseFloat(getComputedStyle(next.parentElement).rowGap) || 0;
  const held = parseFloat(next.style.marginTop) || 0;
  return { next, tall: Math.max(0, Math.round(next.getBoundingClientRect().top - held - hero.getBoundingClientRect().bottom - gap)) };
}

/**
 * Hold `room` px for the cards between the banner and the doors: what they
 * do not take of it is space over the part that follows them, set before it
 * is painted as they come. `over`: with none there, there is none to wait for.
 */
export function holdBetween(page: HTMLElement, room: number, over: boolean): () => void {
  const body = page.querySelector<HTMLElement>('.dev-ws-tabbody');
  if (!body || typeof ResizeObserver !== 'function' || typeof MutationObserver !== 'function') return () => {};
  let after: HTMLElement | null = null;
  const hold = () => {
    const { next, tall } = cardsBetween(page);
    if (after && after !== next) after.style.marginTop = '';
    after = next;
    if (next) next.style.marginTop = tall < room && (tall || !over) ? `${room - tall}px` : '';
  };
  const sizes = new ResizeObserver(hold);
  const parts = () => { for (const el of body.children) if (!el.matches(REST)) sizes.observe(el); };
  const lists = new MutationObserver(() => { parts(); hold(); });
  lists.observe(body, { childList: true });
  parts();
  hold();
  return () => { sizes.disconnect(); lists.disconnect(); if (after) after.style.marginTop = ''; };
}

/**
 * Keep the Hub as it stands on screen in `page` (the Workshop's root), once
 * all of it is in. One that a copy should not be drawn for (see the header)
 * leaves none behind, the last one included. `asks`: the question about
 * notifications is owed, though this page was drawn before it was known.
 */
export function keepHub(slug: string, page: HTMLElement | null, face: HubFace, data: CommunityPayload, asks = false): void {
  if (!page?.getClientRects().length) return;
  // What is on screen is the server's now, whatever is kept of it; or it is
  // what the service worker had saved, on a connection that does not answer,
  // which makes the copy no newer than it is.
  noteFresh(`kept:${nameOf(slug)}`);
  if (savedOn(`/api/apps/${slug}`)) return;
  const hero = page.querySelector<HTMLElement>(HERO);
  const rest = page.querySelector<HTMLElement>(REST);
  if (!hero || !rest) return;
  if (hubShot() || hero.querySelector('[data-ws-invite]')) {
    forgetHub(slug);
    return;
  }
  // The question's own height, not that of the room it was given (./hub-cards.tsx HeldAsk).
  const asked = page.querySelector<HTMLElement>(ASK);
  const ask = (asked?.matches('[data-ws-hub-ask]') ? asked.firstElementChild as HTMLElement | null : asked)?.offsetHeight || 0;
  const tall = (selector: string) => {
    const el = page.querySelector<HTMLElement>(selector);
    return el ? Math.min(HELD_MAX, el.offsetHeight) : 0;
  };
  keepCopy(nameOf(slug), {
    face,
    community: hubCopyOf(data),
    held: {
      notice: noticesHeight(),
      ask: ask || (asks ? askRoom() : 0),
      actions: tall('.dev-ws-hero-actions'),
      audience: tall('.dev-ws-hero-summary .dev-ws-hero-pending'),
      between: Math.min(HELD_MAX, cardsBetween(page).tall),
      needs: tall('[data-ws-hub-for-you] > .dev-ws-foryou > :is([data-ws-hub-needs], .dev-ws-week-note)'),
      hearts: tall('[data-ws-hub-popularity]'),
      discussion: tall('.dev-ws-hub-cols > [data-ws-hub-discussion]'),
    },
  } satisfies HubCopy);
  keepRecent('hub', slug, KEPT_HUBS);
  // For a test, or the before and after shots: from here a reload draws it.
  page.dataset.wsHubKept = slug;
}

const forgotten = new Set<() => void>();

/** The project was refused, or its Hub cannot be drawn from a copy any more. One on screen goes with it. */
export function forgetHub(slug: string): void {
  if (!slug) return;
  if (hasKept(nameOf(slug))) forgetKept(`hub:${slug}:`);
  for (const tell of [...forgotten]) tell();
}

function copyOf(slug: string): HubCopy | null {
  const copy = slug && !hubShot() ? recentCopy<HubCopy>(nameOf(slug)) : null;
  return copy && copy.community?.slug === slug && copy.face && copy.held ? copy : null;
}

/** Whether `slug`'s Hub can be drawn from its copy now. */
export function hasHubCopy(slug: string): boolean {
  return !!copyOf(slug);
}

/**
 * The copy of `slug`'s Hub while the page is loading, or null: none, too
 * old, or the server has not confirmed the session to this page yet (it is
 * looked for again once it has).
 */
export function useHubCopy(slug: string, loading: boolean): HubCopy | null {
  const wanted = loading ? slug : '';
  const [read, setRead] = useState<{ of: string; copy: HubCopy | null }>(() => ({ of: wanted, copy: copyOf(wanted) }));
  // Another project in the same page, or this one read again: looked for as
  // this render is drawn, not after it.
  const now = read.of === wanted ? read : { of: wanted, copy: copyOf(wanted) };
  if (now !== read) setRead(now);
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    const look = () => { if (live) setRead({ of: wanted, copy: copyOf(wanted) }); };
    if (!copyOf(wanted)) void recentReady().then(look);
    forgotten.add(look);
    return () => { live = false; forgotten.delete(look); };
  }, [wanted]);
  return now.copy;
}
