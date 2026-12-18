/**
 * WHERE A COMMUNITY'S HUB GOES BACK TO: the page it was opened from (18 Dec
 * 2026). Opened from All communities (`#communities`), the Hub's way back is
 * All communities; opened from anywhere else, it is Home, as One Home
 * (#6361) made it.
 *
 * Two controls draw it and both read it here, so they cannot disagree: the
 * phone header's back disc on the Hub (../../nav-drawer/header-drawer.tsx
 * DrawerBack) and the chip over the Hub's banner from 768px
 * (./hub-home-chip.tsx).
 *
 * THE ROUTER SAYS WHERE A VISIT STARTED. `App.navigateToApp` calls
 * `enterCommunity` (published below as `UsernodeReact.hubBack.enter`) before
 * it names the app being opened, while the screen being left is still the
 * one it last revealed. A community's own places (the Workshop, a channel, a
 * change) open inside its page and never come through it, so they keep the
 * visit's way back. The rule, per community:
 *
 *   - from another community, or within one (the switcher, a link in a
 *     channel, the running app and its Workshop): the same level, so the
 *     way back of the community being left;
 *   - Back or Forward onto a community that already has one: kept, so Home,
 *     a community and Back to it still goes to Home, though the page Back
 *     left was All communities;
 *   - otherwise, from All communities: All communities; from anywhere else
 *     (Home, Messages, a notification, a cold link): Home.
 *
 * ITS PRESS is a step Back when that page is the entry below (App._stepBackTo,
 * the rule the header's arrow follows, #3620), so it comes back where it was
 * left, scroll and all; anything else opens it.
 */

import { createStore } from '../../../lib/plain-store.js';
import { useStoreState } from '../../../lib/use-store-state';

export type HubOrigin = 'home' | 'communities';

/** What the router knows as a community's page is opened. */
export interface CommunityEntry {
  /** The screen being left: another community's page (or this one's), All communities, or anything else. */
  from: 'community' | 'communities' | 'other';
  /** The community on screen before this one, when `from` is 'community'. */
  prev?: string | null;
  /** A Back, Forward or address the router is restoring, rather than a press. */
  restoring?: boolean;
}

interface State {
  /** Each community's way back, for this document's visits. */
  origins: Record<string, HubOrigin>;
}

export const hubOriginStore = createStore<State>({ origins: {} });

/** The rule above: where `slug`'s Hub goes back to, given what it is opened from. Pure. */
export function originFor(
  origins: Record<string, HubOrigin>, slug: string, at: CommunityEntry,
): HubOrigin {
  const had = origins[slug];
  if (at.from === 'community') {
    const across = at.prev && at.prev !== slug ? origins[at.prev] : undefined;
    return across || had || 'home';
  }
  if (at.restoring && had) return had;
  return at.from === 'communities' ? 'communities' : 'home';
}

/** A community's page is being opened (App.navigateToApp). */
export function enterCommunity(slug: string | null | undefined, at: CommunityEntry): void {
  if (!slug) return;
  const { origins } = hubOriginStore.get();
  const next = originFor(origins, slug, at);
  if (origins[slug] !== next) hubOriginStore.set({ origins: { ...origins, [slug]: next } });
}

/** Where `slug`'s Hub goes back to: Home unless it was opened from All communities. */
export function hubOrigin(slug: string | null | undefined): HubOrigin {
  return (slug && hubOriginStore.get().origins[slug]) || 'home';
}

/** The same, for a component. */
export function useHubOrigin(slug: string | null | undefined): HubOrigin {
  const { origins } = useStoreState(hubOriginStore);
  return (slug && origins[slug]) || 'home';
}

/** Each origin's address, as App._stepBackTo matches the entry below. */
export const ORIGIN_HREF: Readonly<Record<HubOrigin, string>> = Object.freeze({
  home: '/',
  communities: '#communities',
});

type AppApi = {
  _stepBackTo?: (href: string) => boolean;
  navigateHome?: () => void;
  _forgetWorkshopView?: () => void;
};

function app(): AppApi | undefined {
  return (window as unknown as { App?: AppApi }).App;
}

/** Home, opened (One Home, #6361). */
export function toHome(): void {
  const a = app();
  if (a?.navigateHome) a.navigateHome();
  else window.location.hash = '#home';
}

/**
 * All communities, opened as the switcher's All row opens it
 * (../../workshop/community-scope.ts openCommunitiesPage, not imported: the
 * header must not pull that module in): the page the tab last reopened is
 * forgotten, and the address routes to it.
 */
export function toAllCommunities(): void {
  try { app()?._forgetWorkshopView?.(); } catch { /* nothing stored to forget */ }
  if (window.location.hash !== '#communities') window.location.hash = '#communities';
}

/** The Hub's back: where it was opened from, by a step Back when that is the entry below, else by opening it. */
export function backFromHub(slug: string | null | undefined): void {
  const origin = hubOrigin(slug);
  try {
    if (app()?._stepBackTo?.(ORIGIN_HREF[origin])) return;
  } catch { /* open it instead */ }
  if (origin === 'communities') toAllCommunities();
  else toHome();
}

if (typeof window !== 'undefined') {
  const w = window as unknown as { UsernodeReact?: Record<string, unknown> };
  w.UsernodeReact = w.UsernodeReact || {};
  w.UsernodeReact.hubBack = { enter: enterCommunity, origin: hubOrigin };
}
