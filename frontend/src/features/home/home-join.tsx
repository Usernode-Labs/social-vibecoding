/**
 * Open apps on the signed-in Home (version H, 7 Dec 2026; Communities to
 * join before, One Home, #6361) over the public directory, less the apps in
 * Pinned apps above it (25 Dec 2026). An app you have joined but not pinned
 * is listed like any other, Featured included, and its card says "Joined":
 * joining does not put an app on Home, so leaving it out left it nowhere on
 * this page. A card opens the project's page, where Join lives; joining there
 * fires sv:membership-changed, the store reads the list back, and the card
 * says so.
 *
 * WHAT COUNTS AS PINNED is the grid's own answer (./grid-store.ts `pinned`,
 * Home.isYours), not the pins in ./home-pins-store.ts: those are the
 * Communities page's, and joining a community writes one, so leaving them out
 * would leave out everything you have joined.
 *
 * The section draws from the first paint, with the placeholders it already
 * has (the filter line, the Featured covers and four cards), so the bottom of
 * Home is never blank while it loads. The two reads about the viewer only
 * gate the real list: until they are in it is held back, so a pinned app
 * never flashes into it and a joined one is marked from the start.
 */
import { useEffect, useMemo, useState } from 'react';

import { useStoreState } from '../../lib/use-store-state';
import { useVisibility } from '../../lib/visibility-store';
import type { GuestApp } from '../guest/guest-data';
import { directoryMonth, readDirectory } from './communities-to-join';
import { OpenApps, PeopleBox } from './open-apps';
import { gridStore } from './grid-store';
import { homePinsStore } from './home-pins-store';
import { useSettledHomeQuery } from './use-home-query';

export function HomeJoin() {
  const pins = useStoreState(homePinsStore);
  const grid = useStoreState(gridStore);
  const query = useSettledHomeQuery();
  const [apps, setApps] = useState<GuestApp[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Read the directory as soon as Home mounts, not after the pins arrive
  // (#6604 review). The two reads are independent, and waiting for the pins
  // meant that when the directory had already failed, the section still drew
  // its four loading placeholders until the pins settled, so a failed read
  // looked like one still in flight. What the viewer has decides which apps
  // are left out and which are marked, so it gates the real list, not the
  // section: it draws its placeholders from the first paint (7 Dec 2026).
  //
  // Only while Home is the screen on show (#6591). Home stays mounted behind
  // every other screen, so reading at mount meant every page load, wherever
  // it landed, asked for the whole public directory: the slowest request the
  // shell makes. The read waits for the first time Home is shown; it includes
  // its own quiet retries (request #7285), and coming back to Home after a
  // failure reads again on its own, because a failed round clears the cache.
  const shown = useVisibility('home-screen', true);
  useEffect(() => {
    if (!shown) return undefined;
    let live = true;
    setFailed(false);
    void readDirectory(attempt > 0).then((list) => {
      if (!live) return;
      // #6354 review: null is a directory that could not be read, which is
      // not the same as one with nothing in it: say so, and let them retry.
      if (list) setApps(list);
      else { setApps(null); setFailed(true); }
    });
    return () => { live = false; };
  }, [attempt, shown]);

  // Every grid push carries a new array, a search keystroke's too, so the set
  // is keyed by what is in it.
  const pinnedKey = (grid.pinned || []).join('\n');
  const exclude = useMemo(() => new Set(pinnedKey ? pinnedKey.split('\n') : []), [pinnedKey]);
  // A community pin says whether you are in it too, which answers for a
  // joined list that could not be read.
  const joined = useMemo(() => new Set([
    ...pins.joined.map((c) => c.slug),
    ...pins.pins.filter((p) => p.member).map((p) => p.slug),
  ]), [pins.joined, pins.pins]);

  // Version H (7 Dec 2026): Home draws the directory as Open apps
  // (./open-apps.tsx), "Discover more apps" since round 1 (#7528); the
  // Communities page keeps Communities to join.
  // The directory is held back until the grid knows what is pinned and the
  // pins what is joined, so nothing flashes in or gains its mark late. A grid
  // whose apps could not be read (its notice) has nothing to leave out, and
  // does not hold the directory for good.
  const ready = pins.ready && (grid.pinned || grid.notice) ? apps : null;
  const pool = useMemo(() => (ready ? ready.filter((a) => !exclude.has(a.slug)) : null), [ready, exclude]);
  return (
    <OpenApps
      apps={pool}
      joined={joined}
      all={apps}
      failed={failed}
      query={query}
      // Round 1 (#7528): no column beside More apps. Most active this week
      // is not drawn, and the people box is the footer's (HomeMonth).
      aside={false}
      onRetry={() => { setApps(null); setAttempt((n) => n + 1); }}
    />
  );
}

/**
 * The people box in Home's footer: "312 people have been building here" over "987
 * changes voted in this month", centred above the logotype
 * (./home-footer.tsx). The figures ride the public directory's answer, which
 * HomeJoin reads the first time Home is shown; this waits on the same round
 * (readDirectory shares it), so it asks for nothing of its own. Nothing in
 * the prerender: it draws once the directory has answered.
 */
export function HomeMonth() {
  const shown = useVisibility('home-screen', true);
  const [month, setMonth] = useState<ReturnType<typeof directoryMonth>>(null);
  useEffect(() => {
    if (!shown) return undefined;
    let live = true;
    void readDirectory().then(() => { if (live) setMonth(directoryMonth()); });
    return () => { live = false; };
  }, [shown]);
  return <PeopleBox month={month} />;
}
