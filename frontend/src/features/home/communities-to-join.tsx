/**
 * COMMUNITIES TO JOIN: the foot of the Communities page
 * (../communities/index.tsx); the bottom of Home, signed in or out, from One
 * Home (#6361) until Home drew Open apps (./open-apps.tsx). It is the
 * signed-out directory's picture card (features/guest Card, GuestCover), so
 * the page a visitor browses before signing up is the page they land on
 * after. A card is the same either way (#6609): its picture,
 * one count, its name and its sentence, with no footer and no Join. The
 * whole card opens the project's page, where Join already sits next to what
 * the community is about; joining there takes the community off this list
 * (sv:membership-changed).
 *
 * Every card is the community card (../communities/card.tsx, approved 20
 * Nov 2026: "use this style everywhere"), on its grid: four across where
 * four fit (`.cm-grid`, the Communities page's Pinned columns), two across
 * on a phone. Featured's covers keep the card with no picture, its icon in
 * the band's middle (`Card` `bandIcon`); the rest are the directory's card
 * as Home draws it, one shape with a picture or without (option G, 15 Dec
 * 2026).
 *
 * Kind chips over the cards, fading at whichever edge has more chips past it
 * so the row is never just cut off (the same rail as the AI page's project
 * chips). Then FEATURED, the communities an admin featured, in their order
 * (featured_order), its first row LARGER, signed in or out ("first row of
 * featured larger everywhere"): one fewer than a row of the rest holds,
 * three on a laptop, the whole width on a phone (`useLeadCount`), and the
 * rest of Featured in the grid under it. The signed-in pages show at most
 * FEATURED_MAX of them, so the grid ends on a full row; a featured
 * community past it is not hidden, it joins the list below (#7229).
 * Featured is the first group of the section, of the chosen kind, and left
 * out while a search is typed (its matches are the list).
 * Its heading names the chosen kind ("Featured in Games") so the group reads
 * as that kind's. Then MORE COMMUNITIES (#6584, #6597): every community of
 * the kind that Featured does not already show, so no community appears
 * twice, drawn by the list Home draws as More apps (./more-list.tsx
 * MoreList, 15 Dec 2026: "with code reuse, in case things change in the
 * future"). Its head says "More communities" ("Results for …" while a search
 * is typed), how many and which ("1–8 of 132"), and the sort in the round
 * sort pill (Most active, New, Most built this week; six sorts in a menu on
 * the filter line before); its grid is Home's cards, eight to a page with
 * the page numbers under it (more loaded as the reader scrolled before); its
 * placeholders, its failed block with Try again and its empty lines are
 * Home's. The directory is GET /api/public/apps, which answers every public
 * project at once today, so the pages page through it here.
 */
import { type CSSProperties, type ReactNode, useMemo, useState } from 'react';

import { Chip, FadeRail } from '@/components/ui/chip';

import { useMessages } from '../../lib/i18n/react';
import { CommunityCardSkeleton, LEAD_MAX, useLeadCount } from '../communities/card';
import { Card, SMALL_CAPS_LABEL } from '../guest/guest-discover';
import { featuredApps, presentCategories, type GuestApp } from '../guest/guest-data';
import { MoreList } from './more-list';
import { SectionHeading } from './panels/ui';
import { matchesQuery } from './use-home-query';

/** How many times the directory is tried again after its first failure. */
export const DIRECTORY_RETRIES = 2;

/** How long the directory waits before trying again. */
export const DIRECTORY_RETRY_DELAY_MS = 2000;

/**
 * How many featured communities the signed-in pages draw (#7229): three
 * across on a desktop, two on a phone (app.css `.cm-grid`, ONE LOOK), so six
 * always ends on a full row. A seventh, and any after it, joins the list
 * under Communities to join rather than sitting alone on an empty row.
 */
export const FEATURED_MAX = 6;

/** Featured's grids (app.css `.cm-grid`): the larger first row's, and the rest's. */
const GRID = 'cm-grid px-1';

export function CommunitiesToJoin({ apps, failed = false, exclude, signedIn, query, onRetry, headingAction, emptyLine, ids }: {
  /** The public directory, or null while it loads. */
  apps: GuestApp[] | null;
  /** The directory could not be read: say so, with a way to try again. */
  failed?: boolean;
  /** Communities already on this Home (joined or pinned), left out of the list. */
  exclude: ReadonlySet<string>;
  /** Only the heading and the ids the tours and declared checks find. */
  signedIn: boolean;
  query: string;
  /** Read the directory again, from the line that says it could not be. */
  onRetry?: () => void;
  /** A control at the end of the heading's row: the visitor's search button (../guest/guest-discover.tsx). */
  headingAction?: ReactNode;
  /** Drawn in the section's place when a search matches nothing. Without it the section is not drawn: the Communities page says so itself. */
  emptyLine?: ReactNode;
  /** The section's and its Featured label's ids where it is drawn a second time in the document (the Communities page): Home's own stay Home's. */
  ids?: { section: string; featured: string };
}) {
  const t = useMessages('home');
  const ta = useMessages('auth');
  // Featured is a row of Home's own on the signed-in pages (Home, and the
  // Communities page), so its label says of what: the visitor's landing
  // draws this same list, and keeps the plain drawing of it.
  const wip = signedIn;
  const [kind, setKind] = useState<string | null>(null);

  const pool = useMemo(() => (apps || []).filter((a) => !exclude.has(a.slug)), [apps, exclude]);
  const kinds = useMemo(() => presentCategories(pool), [pool]);
  const allFeatured = useMemo(() => (query ? [] : featuredApps(pool).filter((a) => !kind || a.category === kind)), [pool, kind, query]);
  // The signed-in pages show at most FEATURED_MAX of them (#7229), so the
  // grid ends on a full row; what is past it is not dropped: it falls into
  // the list below, which leaves out only the featured ones actually drawn.
  const featured = useMemo(() => (wip ? allFeatured.slice(0, FEATURED_MAX) : allFeatured), [allFeatured, wip]);
  // Featured's first row is larger, signed in or out: as many as
  // useLeadCount reads off an empty grid of the rest's kind (`probe`).
  const [probe, setProbe] = useState<HTMLDivElement | null>(null);
  // Standard (WIP) holds Featured's place while the directory is read (below).
  const holdFeatured = wip && !apps && !failed && !query;
  const leadCount = useLeadCount(probe);
  const lead = useMemo(() => featured.slice(0, leadCount), [featured, leadCount]);
  // One look (25 Nov 2026): on the standard look's signed-in pages Featured
  // is one grid of covers of one size (app.css, ONE LOOK), so every featured
  // community is in the first grid; each card is still drawn as it is signed
  // out, the first row's marked larger, so the card is one card everywhere.
  const firstGrid = wip ? featured : lead;
  const leadStyle = { ['--cm-lead-cols' as string]: String(leadCount) } as CSSProperties;
  // One featured community where the row has room for more is the whole row,
  // a wide card, not one card beside an empty half page (phone review, 23 Nov
  // 2026, the Duo unfolded sideways). Its picture is a band (app.css).
  const lone = lead.length === 1 && leadCount > 1;
  const shownLeadStyle = lone ? ({ ['--cm-lead-cols' as string]: '1' } as CSSProperties) : leadStyle;
  // More communities: every community of the kind that Featured does not
  // already show (#6597), less what is already yours; the list sorts,
  // searches and pages it (./more-list.tsx). While a search is typed
  // Featured is left out, so its matches are all in the list.
  const rest = useMemo(() => {
    if (!apps) return null;
    const lead = new Set(featured.map((a) => a.slug));
    return pool.filter((a) => !lead.has(a.slug) && (!kind || a.category === kind));
  }, [apps, pool, kind, featured]);
  // Standard (WIP): the kinds are one line right over the list (app.css
  // `.wip-filterbar`); the sort is the list's own, on its head.
  const oneLine = wip && !query && kinds.length > 0;

  // A search with nothing to join (none match, or the directory is not in)
  // draws no section: the page says so.
  if (query && !rest?.some((a) => matchesQuery(query, a.name, a.community_name, a.slug, a.description))) return emptyLine ?? null;
  // Nothing drawn on a card depends on being signed in (#6609): a member and
  // a visitor get the same card, and Join is the project page's.
  const heading = signedIn ? t('home:join.heading') : t('home:join.headingSignedOut');
  const featuredId = ids ? ids.featured : signedIn ? 'home-join-featured-label' : 'guest-join-featured-label';
  // An empty grid of the rest's kind, which useLeadCount reads.
  const probeGrid = <div ref={setProbe} className={GRID} data-cm-grid="join" data-cm-probe="" aria-hidden="true" />;
  return (
    // The id is the signed-in Home's (the tours and the declared checks find
    // it); the landing draws the same section signed out, in the same
    // document, so it goes without one there.
    <section id={ids ? ids.section : signedIn ? 'home-join-section' : undefined} data-home-join-section="" className="px-3 pb-6" aria-busy={apps ? undefined : true}>
      <SectionHeading action={headingAction}>{heading}</SectionHeading>
      {!query && kinds.length ? (
        <div className={oneLine ? 'wip-filterbar' : undefined}>
        <FadeRail role="group" aria-label={ta('auth:guest.categories.label')} className={oneLine ? 'min-w-0 flex-1 gap-2 px-0 py-0' : '-mx-3 gap-2 px-3 pt-1 pb-3'}>
          <Chip size="bar" className="min-h-11" selected={!kind} data-home-join-kind="all" onClick={() => setKind(null)}>
            {ta('auth:guest.category.all')}
          </Chip>
          {kinds.map((k) => (
            <Chip key={k} size="bar" className="min-h-11" selected={kind === k} data-home-join-kind={k} onClick={() => setKind(kind === k ? null : k)}>
              {ta(`auth:guest.category.${k}`)}
            </Chip>
          ))}
        </FadeRail>
        </div>
      ) : holdFeatured ? (
        // The filter line's place, held while the directory is read (27 Nov
        // 2026): the line's own box with two chips' shapes in it, so it is
        // the line's height and the cards under it do not drop by it when
        // the kinds land.
        <div className="wip-filterbar animate-pulse" data-loading="" aria-hidden="true">
          <span className="flex min-w-0 flex-1 gap-2">
            <span className="h-11 w-16 shrink-0 rounded-full bg-zinc-200/70 dark:bg-zinc-800/70" />
            <span className="h-11 w-24 shrink-0 rounded-full bg-zinc-200/70 dark:bg-zinc-800/70" />
          </span>
        </div>
      ) : null}
      {holdFeatured ? (
        // Standard (WIP) draws Featured as a row of Home's own, above this
        // list: its place is held while the directory is read, by as many
        // covers as Featured shows at most (FEATURED_MAX: three rows of two
        // on a phone, two of three from 768px), so the rows under it do not
        // move when they land. It held one row, and the list under it
        // dropped by the rest (27 Nov 2026).
        <div data-home-join-featured="" data-loading="" className="pb-4 animate-pulse" aria-hidden="true">
          <h3 className={`${SMALL_CAPS_LABEL} px-1 pb-2`}>{t('home:join.featured')}</h3>
          {probeGrid}
          <div className={GRID} data-cm-grid="lead" style={leadStyle}>
            {/* One look: one grid of covers of one size (app.css). */}
            {Array.from({ length: FEATURED_MAX }, (_, i) => <CommunityCardSkeleton key={i} lead />)}
          </div>
        </div>
      ) : null}
      {featured.length ? (
        <div data-home-join-featured="" className="pb-4">
          <h3 id={featuredId} className={`${SMALL_CAPS_LABEL} px-1 pb-2`}>
            {/* One name for one thing on Home (phone review, 23 Nov 2026): the
                row is Featured in every look, not "Featured apps / communities". */}
            {kind ? t('home:join.featuredKind', { kind: ta(`auth:guest.category.${kind}`) }) : t('home:join.featured')}
          </h3>
          {probeGrid}
          {/* The first few featured communities are drawn larger, a row of
              their own, so Featured reads as a feature and not as the first
              row of the same grid (Drea, 17 Nov 2026), signed in or out
              (20 Nov 2026; until then a visitor's sideways rail). The rest
              of Featured is the grid under it. */}
          <div
            role="list"
            aria-labelledby={featuredId}
            data-home-join-lead={lead.length}
            data-cm-grid="lead"
            data-cm-lone={lone ? '' : undefined}
            className={GRID}
            style={shownLeadStyle}
          >
            {firstGrid.map((app, i) => (
              <div key={app.slug} role="listitem" className="flex min-w-0 [&>article]:flex-1">
                <Card app={app} eager={i < LEAD_MAX} featured lead={i < lead.length} bandIcon />
              </div>
            ))}
          </div>
          {featured.length > firstGrid.length ? (
            <div
              role="list"
              aria-labelledby={featuredId}
              data-home-join-featured-rest=""
              data-cm-grid="join"
              className={GRID}
            >
              {featured.slice(lead.length).map((app) => (
                <div key={app.slug} role="listitem" className="flex min-w-0 [&>article]:flex-1">
                  <Card app={app} eager={false} featured bandIcon />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {/* More communities: Home's More apps list (./more-list.tsx), so the
          two pages' lists are one list. */}
      <MoreList
        apps={rest}
        failed={failed}
        query={query}
        label={t('home:join.more')}
        kind={kind}
        onShowAll={() => setKind(null)}
        onRetry={onRetry}
      />
    </section>
  );
}

/** One try at the public directory: its list, or null if it could not be read. */
function readOnce(): Promise<GuestApp[] | null> {
  // An answer the server never sends ends as a failed read, not as loading
  // placeholders left up for good (#6609 review): to the section, a held
  // request and one that failed are the same, and it has a Retry.
  // Asked of the network directly (#7284 review): the shell's service worker
  // replays a cached copy when the network fails, which would keep Home
  // looking loaded while its directory cannot be read.
  const init: RequestInit = { credentials: 'same-origin', cache: 'no-store' };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(8000);
  }
  return fetch('/api/public/apps?include_wallets=0', init)
    .then((res) => (res.ok ? res.json() : null))
    .then((body) => {
      if (!Array.isArray(body?.apps)) return null;
      // The month's figures ride the same answer (publicMonthActivity):
      // kept for Home's people box (./open-apps.tsx), null when left out.
      const m = body.month;
      monthActivity = m && typeof m === 'object'
        ? {
          changes: Math.max(0, Number(m.changes) || 0),
          contributors: Math.max(0, Number(m.contributors) || 0),
          allTimeContributors: Math.max(0, Number(m.all_time_contributors) || 0),
        }
        : null;
      return body.apps as GuestApp[];
    })
    .catch(() => null);
}

/**
 * This month across the public directory: changes voted in and live, and the
 * people who made them; and everyone who ever has (0 from a server that does
 * not say).
 */
export interface MonthActivity { changes: number; contributors: number; allTimeContributors: number }

/** The last read's month figures, or null before a read or when it had none. */
let monthActivity: MonthActivity | null = null;
export function directoryMonth(): MonthActivity | null {
  return monthActivity;
}

/** Wait between tries. */
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The public directory, read once per page load (GET /api/public/apps). */
let directory: Promise<GuestApp[] | null> | null = null;
export function readDirectory(refresh = false): Promise<GuestApp[] | null> {
  if (refresh) directory = null;
  if (!directory) {
    // A hiccup is not a failure (request #7285): a failed try is tried again
    // up to DIRECTORY_RETRIES times, DIRECTORY_RETRY_DELAY_MS apart, and only
    // the last one is reported. Every caller shares this one round.
    let round: Promise<GuestApp[] | null>;
    round = (async () => {
      for (let i = 0; i <= DIRECTORY_RETRIES; i += 1) {
        if (i > 0) await wait(DIRECTORY_RETRY_DELAY_MS);
        const apps = await readOnce();
        if (apps) return apps;
      }
      // Dropped so the next visit or Try again starts a fresh round. Only if
      // no later round has replaced this one meanwhile.
      if (directory === round) directory = null;
      return null;
    })();
    directory = round;
  }
  return directory;
}
