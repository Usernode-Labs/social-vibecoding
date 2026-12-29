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
 *   - it is kept from what the page drew, once everything on it was in, and
 *     only when nothing that comes and goes stood between the banner and the
 *     doors (a first version being built, an update, a suggestion): it would
 *     push the doors down after they are drawn. The question about
 *     notifications, which stands there until it is answered, and the
 *     project's notices over the banner have their room held instead;
 *   - none is kept of a page opened from an invite link, or drawn for
 *     somebody it is not (`?shot=`, a made-up community);
 *   - the project, or its community's record, being refused deletes it.
 */
import { createContext, useContext, useEffect, useState } from 'react';

import { freshnessStore, noteFresh } from '../../../lib/freshness';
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
export type HubHeldPart = 'notice' | 'actions' | 'ask' | 'needs' | 'hearts' | 'discussion';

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
  if (freshnessStore.get().savedAt !== null) return;
  const hero = page.querySelector<HTMLElement>('.dev-ws-hero-summary');
  const rest = page.querySelector<HTMLElement>('.dev-ws-hub-cols');
  if (!hero || !rest) return;
  let ask = 0;
  let other = false;
  for (let el = hero.nextElementSibling; el && el !== rest; el = el.nextElementSibling) {
    // The question's own height, not that of the room it was given (./hub-cards.tsx HeldAsk).
    const box = (el.matches('[data-ws-hub-ask]') && el.firstElementChild) || el;
    const height = (box as HTMLElement).offsetHeight;
    if (el.matches('[data-notify-ask], [data-ws-hub-ask]')) ask += height;
    else if (height) other = true;
  }
  if (other || hubShot() || data.first_version || data.creator_draft || data.audience_change
    || hero.querySelector('[data-ws-invite]')) {
    forgetHub(slug);
    return;
  }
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
      needs: tall('[data-ws-hub-for-you] > .dev-ws-foryou > :is([data-ws-hub-needs], .dev-ws-week-note)'),
      hearts: tall('[data-ws-hub-popularity]'),
      discussion: tall('.dev-ws-hub-cols > [data-ws-hub-discussion]'),
    },
  } satisfies HubCopy);
  keepRecent('hub', slug, KEPT_HUBS);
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
