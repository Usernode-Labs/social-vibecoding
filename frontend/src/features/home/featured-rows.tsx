/**
 * FEATURED'S CARDS, wherever a page draws them: both Homes
 * (./open-apps.tsx) and the Communities page (./communities-to-join.tsx,
 * which drew at most six, as small covers of its own, until 25 Dec 2026).
 * One component, so what is featured is laid out the same way for everyone;
 * the page gives it the featured apps it has left, in the admin's order, and
 * names it.
 *
 * From 640px it is ROWS ON THE PAGE, every app in view at once (9 Dec 2026):
 * rows of larger cards (three on a laptop) over the card grid, as many of
 * them as leave no row part empty, whatever the count (../communities/card.tsx
 * featuredGrids). On a phone it is one sideways row of cards, all at that
 * larger size and a little under two thirds of the row's width, so the next
 * one shows, scrolled by finger (#7646). An unknown width (a prerender) is
 * the phone.
 *
 * A card is the one More apps uses, its picture to the card's edge with its
 * icon standing on it. One app across a row that has room for more has a
 * band for its picture (`data-cm-lone`).
 *
 * Its look is `.home-h-grid` in app.css, off the --home-h-* tokens: a page
 * other than the two Homes names its own block where they are declared.
 */
import { type CSSProperties, useMemo } from 'react';

import { useMinWidth } from '../../lib/use-min-width';
import { CommunityCardSkeleton, featuredGrids, leadCountFor } from '../communities/card';
import { Card } from '../guest/guest-discover';
import type { GuestApp } from '../guest/guest-data';

/**
 * How many cards hold Featured's place while the directory is read: the most
 * an admin can feature (admin-featured-apps.tsx FEATURED_MAX). What lands is
 * that less what the viewer has already, so the rows are the height that
 * lands for most and at most a row or so out for the rest. A phone's one
 * sideways row is the same height whatever lands.
 */
export const FEATURED_HELD = 14;

export function FeaturedRows({ apps, labelledBy, joined, cols, probeRef }: {
  /** The featured apps to draw, in order, or null while they are read: placeholders. */
  apps: readonly GuestApp[] | null;
  /** The id of the heading that names them. */
  labelledBy?: string;
  /** The slugs of the communities the viewer is in, where the list has any: their cards say "Joined". */
  joined?: ReadonlySet<string>;
  /** How many cards a row of the grid under the larger ones holds: useGridColumns, off the empty grid `probeRef` is handed. */
  cols: number;
  probeRef: (el: HTMLUListElement | null) => void;
}) {
  const roomy = useMinWidth(640);
  const leadCount = leadCountFor(cols, roomy);
  const cards = useMemo<readonly (GuestApp | null)[]>(() => apps || Array.from({ length: FEATURED_HELD }, () => null), [apps]);
  // Each grid with its own run of the cards.
  const grids = useMemo(() => {
    let from = 0;
    return featuredGrids(cards.length, leadCount, cols).map((grid) => {
      const start = from;
      from += grid.cards;
      return { ...grid, start, cards: cards.slice(start, from) };
    });
  }, [cards, leadCount, cols]);
  const item = (app: GuestApp | null, i: number, lead: boolean, eager: boolean) => (
    <li key={app ? app.slug : i} className="home-h-gitem">
      {app
        ? <Card app={app} eager={eager} featured lead={lead} joined={joined?.has(app.slug)} />
        : <CommunityCardSkeleton lead={lead} />}
    </li>
  );
  return (
    <>
      {/* An empty grid of the rest's kind, which useGridColumns reads. */}
      <ul ref={probeRef} className="cm-grid home-h-grid" data-cm-grid="join" data-cm-probe="" aria-hidden="true" />
      {!roomy ? (
        <ul className="cm-grid home-h-grid home-h-strip" aria-labelledby={labelledBy} data-cm-grid="lead" data-home-h-strip="">
          {cards.map((app, i) => item(app, i, true, i < 2))}
        </ul>
      ) : (
        grids.map((grid) => (
          <ul
            key={grid.start}
            className="cm-grid home-h-grid"
            aria-labelledby={labelledBy}
            data-cm-grid={grid.large ? 'lead' : 'join'}
            data-cm-lone={grid.large && grid.per === 1 ? '' : undefined}
            data-home-join-lead={grid.large ? grid.cards.length : undefined}
            data-home-join-featured-rest={grid.large ? undefined : ''}
            style={grid.large ? { '--cm-lead-cols': String(grid.per) } as CSSProperties : undefined}
          >
            {grid.cards.map((app, i) => item(app, i, grid.large, !grid.start && i < grid.per))}
          </ul>
        ))
      )}
    </>
  );
}
