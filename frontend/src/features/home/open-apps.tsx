/**
 * OPEN APPS: the bottom of the signed-in Home in version H (the Round 2
 * home designs, 7 Dec 2026). It takes the place Communities to join had on
 * Home, over the same public directory less what is already on this Home
 * (./home-join.tsx), and keeps that section's id, its kind chips' and its
 * sort's `data-*`, so the tours and the declared checks still find it. The
 * Communities page and the signed-out landing keep Communities to join
 * (./communities-to-join.tsx) until their own turn.
 *
 * In order:
 *
 *   * the heading, "Discover more apps" ("Open apps" until round 1 of the
 *     home page, request #7528);
 *   * the kind chips (All, then every kind the directory has);
 *   * FEATURED, what an admin featured in their order, of the chosen kind,
 *     left out while a search is typed. From 640px it is ROWS ON THE PAGE,
 *     every one of them in view at once (9 Dec 2026): its first row LARGER
 *     (../communities/card.tsx useLeadCount: three on a laptop) and the
 *     rest in the card grid under it. On a phone it is one sideways row of
 *     cards all at that first row's larger size, scrolled by finger, its
 *     edge fading where more are hidden (#7646).
 *     A featured app is drawn with the card More apps uses, so its picture
 *     runs to the card's edge with its icon standing on it, its foot says
 *     its week in words, and its preview loop plays over the picture. One
 *     featured app where the row has room for more is the whole row, its
 *     picture a band (`lone`);
 *   * MORE APPS, every other community of the kind, as a
 *     grid of the landing's community cards (../guest/guest-discover.tsx
 *     Card: picture band, icon, name, members, sentence and this week;
 *     "New" where it is), four across where four fit and two on a phone,
 *     eight to a page. Its head carries "1–8 of 40" and the sort (Most
 *     active, New, Most built this week) in the platform's own sort pill:
 *     the sort orders this list alone, so it sits on it, not on the
 *     section's heading a screen of Featured above. One row of page numbers
 *     on the page under it (round 1, #7528: no white sheet round them):
 *     the first and last page and the page you are on with a neighbour each
 *     side (just the current page on a narrow phone), "…" where pages are
 *     left out (pageWindow). While a
 *     search is typed it is the search's results, featured ones included.
 *     The "Build a new app" row under it is gone (#7528): New project at
 *     the top of Home, and the signed-out hero's Build an app, are the way
 *     to make one;
 *   * where the page asks for it (`aside`, the signed-out Home), beside it
 *     from 1024px, under it before: Most active this week (the five
 *     communities with the most people active, from the whole directory)
 *     and the month's figures, "55 people built here this month" over
 *     "1,099 changes voted in", which ride the directory's own answer
 *     (publicMonthActivity). Its faces are illustrated portraits, not people.
 *     The signed-in Home has neither beside it since #7528: the month's
 *     figures are in its footer (./home-footer.tsx), and Most active this
 *     week is not drawn.
 */
import { type CSSProperties, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';

import { Chip, FadeRail, useRailFade } from '@/components/ui/chip';
import { ChevronDownIcon } from '@/components/ui/icons';
import { Select } from '@/components/ui/select';

import { useMessages } from '../../lib/i18n/react';
import { useMinWidth } from '../../lib/use-min-width';
import { AppsLoadError } from '../apps/load-error';
import { CommunityCardSkeleton, useLeadCount } from '../communities/card';
import { Card, GuestIcon, ProjectLink } from '../guest/guest-discover';
import { featuredApps, presentCategories, sortApps, type GuestApp } from '../guest/guest-data';
import { directoryMonth } from './communities-to-join';
import { SectionHeading } from './panels/ui';
import { rankCommunities } from './use-home-query';
import { WipCard } from './wip-kit';

/** Cards to a page of More apps: two full rows of four. */
export const OPEN_PAGE = 8;

/** How many Most active this week names. */
export const MOST_ACTIVE = 5;

/** The sorts More apps' head offers, in the order it shows them. */
export const OPEN_SORTS = ['trending', 'new', 'week'] as const;
export type OpenSort = (typeof OPEN_SORTS)[number];

/** The directory in a sort's order. `week` is the most changes live in the last seven days. */
export function sortOpen(apps: readonly GuestApp[], sort: OpenSort): GuestApp[] {
  if (sort !== 'week') return sortApps(apps, sort);
  const indexed = apps.map((app, i) => ({ app, i }));
  indexed.sort((a, b) => (b.app.merged_week || 0) - (a.app.merged_week || 0)
    || (b.app.active_users || 0) - (a.app.active_users || 0) || a.i - b.i);
  return indexed.map((x) => x.app);
}

/**
 * The page numbers a pager draws, 0-based, in order: the first and last page,
 * and the page you are on with `near` neighbours each side, clamped to the
 * range. `'gap'` stands where pages are skipped, one always, so the row keeps
 * a predictable width. The wide window is at most five numbers; the narrow
 * one (near 0) at most three.
 */
export function pageWindow(pages: number, at: number, near: number): Array<number | 'gap'> {
  const last = pages - 1;
  const indexes = new Set<number>([0, last]);
  for (let n = Math.max(0, at - near); n <= Math.min(last, at + near); n++) indexes.add(n);
  const sorted = [...indexes].sort((a, b) => a - b);
  const out: Array<number | 'gap'> = [];
  sorted.forEach((n, i) => {
    if (i > 0 && n - sorted[i - 1] > 1) out.push('gap');
    out.push(n);
  });
  return out;
}

/** A count as the reader writes numbers (1,099). */
// The page's language, read only where there is a page (a server render has none).
const fmt = (n: number) => new Intl.NumberFormat((typeof document !== 'undefined' && document.documentElement.lang) || undefined).format(n);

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
 * The month's figures: four drawn people over "55 people built here this
 * month" and "1,099 changes voted in". Beside More apps on the signed-in
 * Home; in the Browse menu on the signed-out one (../guest/guest-home.tsx).
 */
export function PeopleBox({ month }: { month: { contributors: number; changes: number } | null }) {
  const t = useMessages('home');
  if (!month || month.contributors <= 1) return null;
  return (
    <div className="home-h-people" data-home-h-people="">
      <span className="home-h-faces">
        {FACES.map((f) => <img key={f} className="home-h-face" src={`/brand/groups/avatar-${f}.webp`} alt="" width={42} height={42} decoding="async" />)}
      </span>
      <b className="home-h-people-big">{t('home:open.people', { count: month.contributors, n: fmt(month.contributors) })}</b>
      <span className="home-h-row-sub">{t('home:open.changes', { count: month.changes, n: fmt(month.changes) })}</span>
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

export function OpenApps({ apps, all, failed = false, query, onRetry, kind: kindProp, onKind, aside = true, sectionId = 'home-join-section', visitor = false, month: monthProp }: {
  /** The directory less what is on this Home, or null while it loads. */
  apps: GuestApp[] | null;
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
  month?: { contributors: number; changes: number } | null;
}) {
  const t = useMessages('home');
  const ta = useMessages('auth');
  const wide = useMinWidth(480);
  const tablet = useMinWidth(768);
  const grow = visitor && !tablet;
  const [shown, setShown] = useState(OPEN_PAGE);
  const [ownKind, setOwnKind] = useState<string | null>(null);
  const kind = kindProp === undefined ? ownKind : kindProp;
  const setKind = (k: string | null) => { if (onKind) onKind(k); else setOwnKind(k); };
  const [sort, setSort] = useState<OpenSort>('trending');
  const [page, setPage] = useState(0);
  const featuredId = useId();
  // Featured's first row is larger: as many as useLeadCount reads off an
  // empty grid of the rest's kind (`probe`).
  const [probe, setProbe] = useState<HTMLUListElement | null>(null);
  // Under 640px every featured app is one of a sideways row, each at the
  // first row's larger size; from 640px the first row is larger (`leadCount`).
  // Unknown width (a prerender) is the phone.
  const roomy = useMinWidth(640);
  const leadCount = useLeadCount(probe);
  // The row mounts once the directory has loaded (Featured is empty until
  // then), so the fade's ref changes with the node: the hook measures it when
  // it is really there, not once before it exists.
  const [stripEl, setStripEl] = useState<HTMLUListElement | null>(null);
  const stripRef = useMemo(() => ({ current: stripEl }), [stripEl]);
  const stripFade = useRailFade(stripRef);
  const listTop = useRef<HTMLDivElement | null>(null);

  const pool = useMemo(() => apps || [], [apps]);
  const kinds = useMemo(() => presentCategories(pool), [pool]);
  const featured = useMemo(
    () => (query ? [] : featuredApps(pool).filter((a) => !kind || a.category === kind)),
    [pool, kind, query],
  );
  const list = useMemo(() => {
    const shown = new Set(featured.map((a) => a.slug));
    return rankCommunities(
      sortOpen(pool, sort).filter((a) => !shown.has(a.slug)).filter((a) => !kind || a.category === kind),
      query,
      { description: true },
    );
  }, [pool, sort, kind, query, featured]);
  useEffect(() => { setPage(0); setShown(OPEN_PAGE); }, [kind, query, sort]);
  const lead = featured.slice(0, leadCount);
  // One featured app where the row has room for more is the whole row.
  const lone = lead.length === 1 && leadCount > 1;
  const leadStyle = { '--cm-lead-cols': String(lone ? 1 : leadCount) } as CSSProperties;

  const pages = Math.max(1, Math.ceil(list.length / OPEN_PAGE));
  const at = Math.min(page, pages - 1);
  const slice = grow ? list.slice(0, shown) : list.slice(at * OPEN_PAGE, at * OPEN_PAGE + OPEN_PAGE);
  const from = grow ? 1 : at * OPEN_PAGE + 1;
  const active = useMemo(() => mostActive(all || []), [all]);
  const month = monthProp !== undefined ? monthProp : apps ? directoryMonth() : null;

  const goPage = (n: number) => {
    setPage(n);
    listTop.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  const sortMenu = (
    <span className="wip-sort" data-home-join-sort-box="">
      <Select
        variant="plain"
        className="w-auto"
        aria-label={t('home:join.sort.label')}
        data-home-join-sort=""
        value={sort}
        onChange={(e) => setSort(e.target.value as OpenSort)}
      >
        {OPEN_SORTS.map((s) => (
          <option key={s} value={s}>
            {s === 'trending' ? t('home:join.sort.active') : s === 'new' ? t('home:join.sort.new') : t('home:open.sort.week')}
          </option>
        ))}
      </Select>
      <ChevronDownIcon className="wip-sort-mark" aria-hidden="true" />
    </span>
  );
  let body: ReactNode;
  if (failed) {
    body = (
      <WipCard data-home-join-failed="">
        <AppsLoadError
          title={t('home:join.failed')}
          detail={t('home:join.failedDetail')}
          retryLabel={t('home:join.retry')}
          retryAttrs={{ 'data-home-join-retry': '' }}
          onRetry={onRetry}
        />
      </WipCard>
    );
  } else if (!apps) {
    body = (
      <div className="animate-pulse" aria-label={ta('auth:guest.loading')}>
        <ul className="cm-grid home-h-grid" data-cm-grid="join">
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="home-h-gitem" data-loading="">
              <CommunityCardSkeleton />
            </li>
          ))}
        </ul>
      </div>
    );
  } else if (!list.length && (query || kind)) {
    body = (
      <p className="home-h-none" data-home-h-none="">
        {t('home:open.none')}
        <button type="button" className="home-h-none-link" onClick={() => setKind(null)} hidden={!kind}>
          {t('home:open.showAll')}
        </button>
      </p>
    );
  } else {
    body = (
      <div className="home-h-body">
        {list.length ? (
          <ul className="cm-grid home-h-grid" data-cm-grid="join" data-home-h-list="">
            {slice.map((app, i) => (
              // The landing's community card (../guest/guest-discover.tsx):
              // its name is its one link, stretched over the whole card.
              <li key={app.slug} className="home-h-gitem" data-home-h-row={app.slug}>
                <Card app={app} eager={i < 4} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="home-h-none">{t('home:join.allJoined')}</p>
        )}
        {grow && slice.length < list.length ? (
          <button type="button" className="home-h-more" data-home-h-more="" onClick={() => setShown((n) => n + OPEN_PAGE)}>
            {t('home:open.showMore')} <span aria-hidden="true">→</span>
          </button>
        ) : null}
        {pages > 1 && !grow ? (
          <nav className="home-h-pages" aria-label={t('home:open.pages')} data-home-h-pages="">
            <button type="button" className="home-h-page-step" disabled={at === 0} onClick={() => goPage(at - 1)}>
              {t('home:open.prevPage')}
            </button>
            {pageWindow(pages, at, wide ? 1 : 0).map((n, i) => (
              n === 'gap' ? (
                <span key={`gap-${i}`} className="home-h-page-gap" aria-hidden="true">…</span>
              ) : (
                <button
                  key={n}
                  type="button"
                  className="home-h-page"
                  aria-current={n === at ? 'page' : undefined}
                  onClick={() => goPage(n)}
                >
                  {n + 1}
                </button>
              )
            ))}
            <button type="button" className="home-h-page-step" disabled={at >= pages - 1} onClick={() => goPage(at + 1)}>
              {t('home:open.nextPage')}
            </button>
          </nav>
        ) : null}
      </div>
    );
  }

  const range = t('home:open.range', { from, to: from + slice.length - 1, total: fmt(list.length) });
  const title = query
    ? t('home:open.results', { query })
    : kind ? ta(`auth:guest.category.${kind}`) : t('home:open.more');

  return (
    <section id={sectionId} data-home-join-section="" data-home-h="" className="px-3 pb-6" aria-busy={apps || failed ? undefined : true}>
      <SectionHeading>{t('home:open.heading')}</SectionHeading>
      {!query && kinds.length ? (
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
          <h3 id={featuredId} className="home-h-cap">
            {kind ? t('home:join.featuredKind', { kind: ta(`auth:guest.category.${kind}`) }) : t('home:join.featured')}
          </h3>
          {/* An empty grid of the rest's kind, which useLeadCount reads. */}
          <ul ref={setProbe} className="cm-grid home-h-grid" data-cm-grid="join" data-cm-probe="" aria-hidden="true" />
          {!roomy ? (
            <ul
              ref={setStripEl}
              className="cm-grid home-h-grid home-h-strip"
              aria-labelledby={featuredId}
              data-cm-grid="lead"
              data-home-h-strip=""
              data-fade-start={stripFade.edges.start ? '' : undefined}
              data-fade-end={stripFade.edges.end ? '' : undefined}
              style={stripFade.style}
            >
              {featured.map((app, i) => (
                <li key={app.slug} className="home-h-gitem">
                  <Card app={app} eager={i < 2} featured lead />
                </li>
              ))}
            </ul>
          ) : (
            <>
              <ul
                className="cm-grid home-h-grid"
                aria-labelledby={featuredId}
                data-cm-grid="lead"
                data-cm-lone={lone ? '' : undefined}
                data-home-join-lead={lead.length}
                style={leadStyle}
              >
                {lead.map((app) => (
                  <li key={app.slug} className="home-h-gitem">
                    <Card app={app} eager featured lead />
                  </li>
                ))}
              </ul>
              {featured.length > lead.length ? (
                <ul className="cm-grid home-h-grid" aria-labelledby={featuredId} data-cm-grid="join" data-home-join-featured-rest="">
                  {featured.slice(lead.length).map((app) => (
                    <li key={app.slug} className="home-h-gitem">
                      <Card app={app} eager={false} featured />
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      <div className={aside ? "home-h-split" : "home-h-split home-h-split-solo"}>
        <div className="min-w-0" ref={listTop}>
          <div className="home-h-listhead">
            <h3 className="home-h-cap" data-home-join-rest="">{title}</h3>
            {list.length ? (
              <span className="home-h-listtools">
                <span className="home-h-range" data-home-h-range="">{range}</span>
                {list.length > 1 ? sortMenu : null}
              </span>
            ) : null}
          </div>
          {body}
        </div>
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
