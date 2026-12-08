/**
 * THE COMMUNITY'S COLOUR ON THE HEADER, while you are on a project's pages
 * under the Communities tab: the Hub, Discussion, Needs you, the Workshop,
 * and a card or a session under them (#852). NOT in the running app: there
 * the bar is the standard one, taking the app's tone as it always has.
 *
 * The colour is lib/community-color.ts's, from the header's own record of
 * the app (../improve/improve-store.js). It lands on <html> as
 * `--community-tint` with `data-community-tint`, so app.css paints the bar
 * from it ("The project's colour"), and the page's band and Open app read
 * the same property rather than working it out a second time.
 *
 * WHICH HALF is the store's `tab`: 'dev' is the project's pages, anything
 * else with a target is the running app.
 *
 * HELD ACROSS A SWITCH. Going from one community to another clears the
 * header's record while the next app loads (improve-status.js publishes no
 * target for a pending load, and setTarget(null) resets `tab` to 'app'), and
 * an icon the colour is read from takes a moment more. Dropping the tint for
 * that gap flashed the bar back to its own surface between the two colours;
 * so while the app view is up and no target is known, the last colour stays
 * until the next is.
 */

import { useEffect, useRef } from 'react';

import { darkBarColor, takesLightInk, useResolvedCommunityColor } from '../../lib/community-color';
import { useIsomorphicLayoutEffect } from '../../lib/legacy-dom';
import { useStoreState } from '../../lib/use-store-state';
import { improveStore } from '../improve/improve-store.js';
import { navStore } from '../nav/nav-store.js';

/** Where the last bar colour of each project is kept (head.html reads it before the first paint). */
export const PROJECT_BAR_KEY = 'homeroom:project-bar:';

/** Whether the address is a project's page, the one head.html reads a colour back for. */
function onProjectAddress(): boolean {
  return /^\/app\/[^/]/.test(window.location.pathname) || /^#app\//.test(window.location.hash);
}

export function useCommunityHeaderTint(): string | null {
  const { slug, tab, iconUrl, iconEmoji, iconColor } = useStoreState(improveStore) as {
    slug: string | null; tab: string; iconUrl: string | null; iconEmoji: string | null; iconColor: string | null;
  };
  const { screen } = useStoreState(navStore) as { screen: string | null };
  const inView = screen === 'app-view';
  // A project's pages are a target on its Dev half; the running app: a target on any other half. No target is the gap
  // between two, which is neither.
  const inRunningApp = inView && !!slug && tab !== 'dev';
  const live = useResolvedCommunityColor(inView && slug ? { color: iconColor, iconUrl, iconEmoji, key: slug } : null);
  const held = useRef<string | null>(null);
  const heldAll = useRef<string | null>(null);
  if (!inView || inRunningApp) held.current = null;
  else if (live) held.current = live;
  if (!inView) heldAll.current = null;
  else if (live) heldAll.current = live;
  const tint = inView && !inRunningApp ? (live || held.current) : null;
  // The desktop bar's colour: any place of the project, the running app too.
  const project = inView ? (live || heldAll.current) : null;
  // The router shows Home for a moment before a reload's project page: the
  // colour head.html put back stays through that until the app view has
  // been up once (or the address is no longer a project's).
  const seenView = useRef(false);
  if (inView) seenView.current = true;
  useIsomorphicLayoutEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const root = document.documentElement;
    if (project) {
      const dark = darkBarColor(project) || project;
      const ink = takesLightInk(project) ? 'light' : 'dark';
      root.style.setProperty('--project-color', project);
      root.style.setProperty('--project-color-dark', dark);
      root.setAttribute('data-project-color', '');
      root.setAttribute('data-project-ink', ink);
      // head.html reads it back on a reload of this project's address.
      if (live && slug) {
        try { window.localStorage.setItem(`${PROJECT_BAR_KEY}${slug}`, JSON.stringify({ c: project, d: dark, ink })); } catch { /* best effort */ }
      }
      return undefined;
    }
    // In the app view while its project loads, the colour it shows stays.
    if (inView || screen === null) return undefined;
    const clear = () => {
      root.style.removeProperty('--project-color');
      root.style.removeProperty('--project-color-dark');
      root.removeAttribute('data-project-color');
      root.removeAttribute('data-project-ink');
    };
    if (seenView.current || !onProjectAddress()) { clear(); return undefined; }
    // Still booting onto a project's address: give the app view its moment,
    // and never let a remembered colour outstay a page that is not coming.
    const timer = window.setTimeout(() => { if (!seenView.current) clear(); }, 4000);
    return () => window.clearTimeout(timer);
  }, [project, live, slug, screen, inView]);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (tint) {
      root.style.setProperty('--community-tint', tint);
      root.setAttribute('data-community-tint', '');
    } else {
      root.style.removeProperty('--community-tint');
      root.removeAttribute('data-community-tint');
    }
  }, [tint]);
  return tint;
}
