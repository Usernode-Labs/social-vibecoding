/**
 * Open apps on the signed-in Home (version H, 7 Dec 2026; Communities to
 * join before, One Home, #6361) over the public directory, less the
 * communities already on this Home, joined or pinned. A card opens the
 * project's page, where Join lives; joining there fires
 * sv:membership-changed, the store reads the pins back, and the card leaves
 * the list.
 *
 * The section draws from the first paint, with the placeholders it already
 * has (the filter line, the Featured covers and four cards), so the bottom of
 * Home is never blank while it loads. The pins only gate the real list: until
 * they are known it is held back, so a joined or pinned community never
 * flashes into it.
 */
import { useEffect, useMemo, useState } from 'react';

import { useStoreState } from '../../lib/use-store-state';
import { useVisibility } from '../../lib/visibility-store';
import type { GuestApp } from '../guest/guest-data';
import { directoryMonth, readDirectory } from './communities-to-join';
import { OpenApps, PeopleBox } from './open-apps';
import { homePinsStore } from './home-pins-store';
import { useSettledHomeQuery } from './use-home-query';

export function HomeJoin() {
  const pins = useStoreState(homePinsStore);
  const query = useSettledHomeQuery();
  const [apps, setApps] = useState<GuestApp[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Read the directory as soon as Home mounts, not after the pins arrive
  // (#6604 review). The two reads are independent, and waiting for the pins
  // meant that when the directory had already failed, the section still drew
  // its four loading placeholders until the pins settled, so a failed read
  // looked like one still in flight. The pins decide which communities are
  // left out, so they gate the real list, not the section: it draws its
  // placeholders from the first paint (7 Dec 2026).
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

  const exclude = useMemo(() => new Set([
    ...pins.joined.map((c) => c.slug),
    ...pins.pins.map((p) => p.slug),
  ]), [pins.joined, pins.pins]);

  // Version H (7 Dec 2026): Home draws the directory as Open apps
  // (./open-apps.tsx), "Discover more apps" since round 1 (#7528); the
  // Communities page keeps Communities to join.
  // The directory is held back until the pins know what to leave out, so a
  // joined or pinned community never flashes in.
  const ready = pins.ready ? apps : null;
  const pool = useMemo(() => (ready ? ready.filter((a) => !exclude.has(a.slug)) : null), [ready, exclude]);
  return (
    <OpenApps
      apps={pool}
      all={apps}
      failed={failed}
      query={query}
      // Round 1 (#7528): no column beside More apps. Most active this week
      // is not drawn, and the month's figures are the footer's (HomeMonth).
      aside={false}
      onRetry={() => { setApps(null); setAttempt((n) => n + 1); }}
    />
  );
}

/**
 * The month's figures in Home's footer (round 1, #7528): "50 people built
 * here this month" over "987 changes voted in", centred under the motto
 * (./home-footer.tsx). They ride the public directory's answer, which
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
