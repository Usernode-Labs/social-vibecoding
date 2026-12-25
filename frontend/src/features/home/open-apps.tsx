/**
 * OPEN APPS: the bottom of the signed-in Home in version H (the Round 2
 * home designs, 7 Dec 2026). It takes the place Communities to join had on
 * Home, over the same public directory less what is in Pinned apps above it
 * (./home-join.tsx; an app you joined but did not pin is here, its card
 * marked "Joined"), and keeps that section's id, its kind chips' and its
 * sort's `data-*`, so the tours and the declared checks still find it. The
 * signed-out Home draws this section too (../guest/guest-discover.tsx); the
 * Communities page keeps Communities to join (./communities-to-join.tsx),
 * whose list is this section's More apps (./more-list.tsx).
 *
 * In order:
 *
 *   * the heading, "Discover more apps" ("Open apps" until round 1 of the
 *     home page, request #7528);
 *   * the kind chips (All, then Templates where the directory has one: the
 *     apps a group starts its own from, a filter on the row's `template`
 *     flag and not a category; then every kind the directory has);
 *   * FEATURED, what an admin featured in their order, of the chosen kind,
 *     left out while a search is typed. From 640px it is ROWS ON THE PAGE,
 *     every one of them in view at once (9 Dec 2026): its first row LARGER
 *     (../communities/card.tsx useLeadCount: three on a laptop) and the
 *     rest in the card grid under it. On a phone it is one sideways row of
 *     cards all at that first row's larger size, scrolled by finger, its
 *     edge fading where more are hidden (#7646).
 *     A featured app is drawn with the card More apps uses, so its picture
 *     runs to the card's edge with its icon standing on it, its foot says
 *     how much it is used and, on a line under that, how many people built
 *     it (../communities/card.tsx CommunityWeek, 14 Dec 2026: in place of
 *     what went live), and its preview loop plays over the picture. One
 *     featured app where the row has room for more is the whole row, its
 *     picture a band (`lone`);
 *   * MORE APPS, every other community of the kind: the list every page
 *     with one draws (./more-list.tsx MoreList, the Communities page's More
 *     communities too, 15 Dec 2026), so its head ("1–8 of 40" and the sort
 *     pill), its grid of the landing's community cards eight to a page, its
 *     page numbers and its states are made once. This page names it (More
 *     apps, or the chosen kind) and hands it the directory of the chosen
 *     kind less Featured. While a search is typed it is the search's
 *     results, featured ones included. The "Build a new app" row under it
 *     is gone (#7528): New project at the top of Home, and the signed-out
 *     hero's Build an app, are the way to make one;
 *   * THE SIGNED-OUT HOME (`visitor`) draws it its own way (H12 of the
 *     Round 2 home designs, approved 17 Dec 2026): one heading, "Featured
 *     apps", with a pill beside it, "Sign in to collaborate: anyone can
 *     suggest changes", that opens sign in; no kind chips over Featured, and
 *     Featured whole whatever kind is picked or words typed, its rows FILLED
 *     (../communities/card.tsx featuredBigRows: one, two or three rows of
 *     larger cards, all larger or none, whichever leaves no gap). Under it,
 *     in More apps' place, Discover more shared apps
 *     (../guest/shared-apps.tsx), with the search, the kinds and the sort;
 *   * where the page asks for it (`aside`, the signed-out Home), beside it
 *     from 1024px, under it before: Most active this week (the five
 *     communities with the most people active, from the whole directory)
 *     and the people box, "312 people have been building here" over "1,099 changes
 *     voted in this month", which ride the directory's own answer
 *     (publicMonthActivity). Its faces are illustrated portraits, not people.
 *     The signed-in Home has neither beside it since #7528: the people box
 *     is in its footer (./home-footer.tsx), and Most active this week is
 *     not drawn.
 */
import { type CSSProperties, useId, useMemo, useState } from 'react';

import { Chip, FadeRail } from '@/components/ui/chip';

import { useMessages } from '../../lib/i18n/react';
import { useMinWidth } from '../../lib/use-min-width';
import { featuredBigRows, leadCountFor, useGridColumns } from '../communities/card';
import { Card, GuestIcon, ProjectLink } from '../guest/guest-discover';
import { featuredApps, ofKind, presentKinds, type GuestApp } from '../guest/guest-data';
import { SharedApps } from '../guest/shared-apps';
import { directoryMonth } from './communities-to-join';
import { MoreList, fmt } from './more-list';
import { SectionHeading } from './panels/ui';

/** How many Most active this week names. */
export const MOST_ACTIVE = 5;

/**
 * An app's week in words: changes live this week, else people active, else
 * nothing. The signed-out hero's wheel of cards says it (../guest/guest-home.tsx);
 * a card of this section says its own, the community card's.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function liveLine(app: GuestApp, t: (id: any, p?: any) => string): string | null {
  const week = Math.max(0, Number(app.merged_week) || 0);
  if (week > 0) return t('home:open.liveWeek', { count: week, n: fmt(week) });
  const active = Math.max(0, Number(app.active_users) || 0);
  if (active > 0) return t('home:open.activeWeek', { count: active, n: fmt(active) });
  return null;
}

/** Most active this week: the most people active first, then the most members. */
export function mostActive(apps: readonly GuestApp[], n = MOST_ACTIVE): GuestApp[] {
  return apps
    .filter((a) => (a.active_users || 0) > 0)
    .map((app, i) => ({ app, i }))
    .sort((a, b) => (b.app.active_users || 0) - (a.app.active_users || 0)
      || (b.app.member_count || 0) - (a.app.member_count || 0) || a.i - b.i)
    .slice(0, n)
    .map((x) => x.app);
}

/**
 * Four drawn people for the month's box: the illustrated portraits Homeroom
 * already ships (public/brand/groups, flat colour on a blue ground). Pictures,
 * not anybody's face, so no alt text: the figure beside them says it.
 */
const FACES = ['f1', 'm3', 'f4', 'm4'];

/**
 * The people box: four drawn people over "312 people have been building here" and
 * "1,099 changes voted in this month". Everyone who ever made a change that
 * went live in a public community, then the month's changes: a month's
 * people (15 in December 2026) undersold the place beside a month's changes
 * in the hundreds. Above the logotype in the signed-in Home's footer
 * (./home-footer.tsx); in the Browse menu on the signed-out one
 * (../guest/guest-home.tsx). Not drawn until more than one person has built
 * here, or from a server that does not count them; the month's line only
 * once a change went live in it.
 */
export function PeopleBox({ month }: { month: { changes: number; allTimeContributors: number } | null }) {
  const t = useMessages('home');
  const people = month ? month.allTimeContributors : 0;
  if (!month || !(people > 1)) return null;
  return (
    <div className="home-h-people" data-home-h-people="">
      <span className="home-h-faces">
        {FACES.map((f) => <img key={f} className="home-h-face" src={`/brand/groups/avatar-${f}.webp`} alt="" width={42} height={42} decoding="async" />)}
      </span>
      <b className="home-h-people-big">{t('home:open.people', { count: people, n: fmt(people) })}</b>
      {month.changes > 0 ? (
        <span className="home-h-row-sub">{t('home:open.changes', { count: month.changes, n: fmt(month.changes) })}</span>
      ) : null}
    </div>
  );
}

/** Most active this week: the five communities with the most people active, each a link to its page. */
export function MostActive({ apps, className, plainHeading = false }: {
  apps: readonly GuestApp[];
  className?: string;
  /** Its label as plain words, not a heading: where it comes before the page's h1 (the signed-out Home's menu). */
  plainHeading?: boolean;
}) {
  const t = useMessages('home');
  // Its own id: the signed-out Home draws it twice (the menu, and under More apps on a narrower page).
  const capId = useId();
  if (!apps.length) return null;
  const Cap = plainHeading ? 'div' : 'h3';
  return (
    <nav aria-labelledby={capId} className={className}>
      <Cap id={capId} className="home-h-cap">{t('home:open.mostActive')}</Cap>
      <ul className="home-h-active" data-home-h-active="">
        {apps.map((app) => (
          <li key={app.slug} className="home-h-active-row">
            <GuestIcon app={app} size="sm" className="home-h-ic-sm" />
            <ProjectLink slug={app.slug} className="home-h-active-name">{app.name}</ProjectLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function OpenApps({ apps, joined, all, failed = false, query, onRetry, kind: kindProp, onKind, aside = true, sectionId = 'home-join-section', visitor = false, month: monthProp, search, onSearch, onSignIn, onBuild }: {
  /** The directory less what is in Pinned apps, or null while it loads. */
  apps: GuestApp[] | null;
  /** The slugs of the communities the viewer is in: their cards say "Joined". None signed out. */
  joined?: ReadonlySet<string>;
  /** The whole directory, for Most active this week. */
  all: GuestApp[] | null;
  failed?: boolean;
  query: string;
  onRetry?: () => void;
  /**
   * The kind chosen, when the page holds it (the signed-out Home's Browse
   * menu picks it too, ../guest/guest-home.tsx). Without it the chips keep
   * their own.
   */
  kind?: string | null;
  onKind?: (kind: string | null) => void;
  /**
   * Most active this week and the month's figures beside More apps: the
   * signed-out Home's (its menu has them from 860px, and this is where they
   * are under that). The signed-in Home passes false (#7528).
   */
  aside?: boolean;
  /** The section's id: Home's own; the signed-out Home names its own, so the two are never in the document twice. */
  sectionId?: string;
  /**
   * The signed-out Home's phone (under 768px), as version H draws it there:
   * no sort (app.css), and More apps grows by a page under
   * "Show more apps →" rather than paging.
   */
  visitor?: boolean;
  /** The month's figures, when the caller reads them itself (the signed-out Home). */
  month?: { changes: number; allTimeContributors: number } | null;
  /**
   * The signed-out Home's search, in Discover more shared apps: what the
   * field holds (`query` is it trimmed) and the way to change it.
   */
  search?: string;
  onSearch?: (value: string) => void;
  /** The pill beside Featured apps opens sign in (the signed-out Home; none for an account on the waitlist). */
  onSignIn?: () => void;
  /** Discover more shared apps' last tile, Build a new app (the signed-out Home). */
  onBuild?: () => void;
}) {
  const t = useMessages('home');
  const ta = useMessages('auth');
  const tablet = useMinWidth(768);
  const grow = visitor && !tablet;
  const [ownKind, setOwnKind] = useState<string | null>(null);
  const kind = kindProp === undefined ? ownKind : kindProp;
  const setKind = (k: string | null) => { if (onKind) onKind(k); else setOwnKind(k); };
  // The signed-out Home draws its Featured apps heading before the apps load,
  // so the prerender carries its id: a stable one there, never useId's.
  const ownFeaturedId = useId();
  const featuredId = visitor ? `${sectionId}-featured` : ownFeaturedId;
  // Featured's first row is larger: as many as useLeadCount reads off an
  // empty grid of the rest's kind (`probe`).
  const [probe, setProbe] = useState<HTMLUListElement | null>(null);
  // Under 640px every featured app is one of a sideways row, each at the
  // first row's larger size and a little under two thirds of the row's width
  // so the next one shows; from 640px the first row is larger (`leadCount`).
  // Unknown width (a prerender) is the phone.
  const roomy = useMinWidth(640);
  const cols = useGridColumns(probe);
  const leadCount = leadCountFor(cols, roomy);

  const pool = useMemo(() => apps || [], [apps]);
  // Templates leads the kinds where the directory has one (guest-data presentKinds).
  const kinds = useMemo(() => presentKinds(pool), [pool]);
  // The signed-out Home's Featured is whole whatever is chosen: a kind and a
  // search narrow Discover more shared apps under it.
  const featured = useMemo(
    () => (visitor ? featuredApps(pool) : query ? [] : featuredApps(pool).filter((a) => ofKind(a, kind))),
    [pool, kind, query, visitor],
  );
  // More apps lists the rest of the kind: what Featured does not show. On
  // the signed-out Home a kind or a search lists every match, Featured's too.
  const narrowed = !!kind || !!query;
  const rest = useMemo(() => {
    if (!apps) return null;
    const shown = new Set(visitor && narrowed ? [] : featured.map((a) => a.slug));
    return pool.filter((a) => !shown.has(a.slug) && ofKind(a, kind));
  }, [apps, pool, kind, featured, visitor, narrowed]);
  // Featured's larger rows: the first alone, or on the signed-out Home as
  // many as fill the rows with no gap (featuredBigRows), none at all among them.
  const bigRows = visitor ? featuredBigRows(featured.length, leadCount, cols) : 1;
  const lead = featured.slice(0, bigRows * leadCount);
  // One featured app where the row has room for more is the whole row.
  const lone = lead.length === 1 && leadCount > 1;
  const leadStyle = { '--cm-lead-cols': String(lone ? 1 : leadCount) } as CSSProperties;

  const active = useMemo(() => mostActive(all || []), [all]);
  const month = monthProp !== undefined ? monthProp : apps ? directoryMonth() : null;

  return (
    <section id={sectionId} data-home-join-section="" data-home-h="" className="px-3 pb-6" aria-busy={apps || failed ? undefined : true}>
      {visitor ? (
        // Featured apps, and the pill that opens sign in: the heading names
        // the list, so the pill stands beside it rather than inside it.
        !apps || featured.length ? (
          <div className="gh-feat-head" data-guest-featured-head="">
            <h2 id={featuredId} className="home-area-label"><span>{t('home:open.featured')}</span></h2>
            {onSignIn ? (
              <button type="button" className="gh-feat-pill" data-guest-featured-sign-in="" onClick={onSignIn}>
                {t('home:open.collaborate')}
              </button>
            ) : null}
          </div>
        ) : null
      ) : (
        <SectionHeading>{t('home:open.heading')}</SectionHeading>
      )}
      {!visitor && !query && kinds.length ? (
        <FadeRail role="group" aria-label={ta('auth:guest.categories.label')} className="-mx-3 gap-2 px-3 pt-1 pb-3">
          <Chip size="bar" className="min-h-11" selected={!kind} data-home-join-kind="all" onClick={() => setKind(null)}>
            {ta('auth:guest.category.all')}
          </Chip>
          {kinds.map((k) => (
            <Chip key={k} size="bar" className="min-h-11" selected={kind === k} data-home-join-kind={k} onClick={() => setKind(kind === k ? null : k)}>
              {ta(`auth:guest.category.${k}`)}
            </Chip>
          ))}
        </FadeRail>
      ) : null}
      {featured.length ? (
        <div className="home-h-featured" data-home-h-featured="">
          {visitor ? null : (
            <h3 id={featuredId} className="home-h-cap">
              {kind ? t('home:join.featuredKind', { kind: ta(`auth:guest.category.${kind}`) }) : t('home:join.featured')}
            </h3>
          )}
          {/* An empty grid of the rest's kind, which useLeadCount reads. */}
          <ul ref={setProbe} className="cm-grid home-h-grid" data-cm-grid="join" data-cm-probe="" aria-hidden="true" />
          {!roomy ? (
            <ul
              className="cm-grid home-h-grid home-h-strip"
              aria-labelledby={featuredId}
              data-cm-grid="lead"
              data-home-h-strip=""
            >
              {featured.map((app, i) => (
                <li key={app.slug} className="home-h-gitem">
                  <Card app={app} eager={i < 2} featured lead joined={joined?.has(app.slug)} />
                </li>
              ))}
            </ul>
          ) : (
            <>
              {lead.length ? (
                <ul
                  className="cm-grid home-h-grid"
                  aria-labelledby={featuredId}
                  data-cm-grid="lead"
                  data-cm-lone={lone ? '' : undefined}
                  data-home-join-lead={lead.length}
                  style={leadStyle}
                >
                  {lead.map((app, i) => (
                    <li key={app.slug} className="home-h-gitem">
                      <Card app={app} eager={i < leadCount} featured lead joined={joined?.has(app.slug)} />
                    </li>
                  ))}
                </ul>
              ) : null}
              {featured.length > lead.length ? (
                <ul className="cm-grid home-h-grid" aria-labelledby={featuredId} data-cm-grid="join" data-home-join-featured-rest="">
                  {featured.slice(lead.length).map((app) => (
                    <li key={app.slug} className="home-h-gitem">
                      <Card app={app} eager={false} featured joined={joined?.has(app.slug)} />
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      <div className={aside ? "home-h-split" : "home-h-split home-h-split-solo"}>
        {visitor ? (
          <SharedApps
            apps={rest}
            failed={failed}
            query={query}
            search={search ?? query}
            onSearch={onSearch ?? (() => {})}
            narrowed={narrowed}
            kinds={kinds}
            kind={kind}
            onKind={setKind}
            cols={cols}
            phone={grow}
            onBuild={onBuild}
            onRetry={onRetry}
          />
        ) : (
          <MoreList
            apps={rest}
            joined={joined}
            failed={failed}
            query={query}
            label={kind ? ta(`auth:guest.category.${kind}`) : t('home:open.more')}
            kind={kind}
            onShowAll={() => setKind(null)}
            grow={grow}
            onRetry={onRetry}
          />
        )}
        {aside ? (
        <aside className="home-h-aside" aria-label={t('home:open.asideLabel')}>
          <MostActive apps={active} />
          <PeopleBox month={month} />
        </aside>
        ) : null}
      </div>
    </section>
  );
}
