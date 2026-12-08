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
 *   * the heading, "Open apps", with the sort (Most active, New, Most built
 *     this week) and the arrows that move the Featured row;
 *   * the kind chips (All, then every kind the directory has);
 *   * FEATURED, a sideways row of picture cards, what an admin featured in
 *     their order, of the chosen kind, left out while a search is typed. A
 *     card's foot says how lively it is in words, "3 changes live this week"
 *     or else "12 active this week", behind H's still green dot (asked for
 *     on 7 Dec 2026, AGENTS.md);
 *   * MORE APPS, every other community of the kind in the chosen sort, as a
 *     sheet of rows two across from 768px and one on a phone, eight to a
 *     page with "1–8 of 40" over it and one row of page numbers under it:
 *     the first and last page and the page you are on with a neighbour each
 *     side (just the current page on a narrow phone), "…" where pages are
 *     left out (pageWindow). While a
 *     search is typed it is the search's results, featured ones included.
 *     Its last row is "Build a new app", which opens "What do you want to
 *     make?" for anyone who may make one;
 *   * beside it from 1024px, under it before: Most active this week (the
 *     five communities with the most people active, from the whole
 *     directory) and the month's figures, "55 people built here this month"
 *     over "1,099 changes voted in", which ride the directory's own answer
 *     (publicMonthActivity). Its faces are drawn placeholders, not people.
 */
import { type CSSProperties, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';

import { Chip, FadeRail } from '@/components/ui/chip';
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, PlusWideIcon } from '@/components/ui/icons';
import { Select } from '@/components/ui/select';

import { useMessages } from '../../lib/i18n/react';
import { useMinWidth } from '../../lib/use-min-width';
import { AppsLoadError } from '../apps/load-error';
import { GuestCover, GuestIcon, ProjectLink } from '../guest/guest-discover';
import { featuredApps, presentCategories, sortApps, type GuestApp } from '../guest/guest-data';
import { directoryMonth } from './communities-to-join';
import { SectionHeading } from './panels/ui';
import { rankCommunities } from './use-home-query';
import { WipCard } from './wip-kit';

/** Rows to a page of More apps. */
export const OPEN_PAGE = 8;

/** How many Most active this week names. */
export const MOST_ACTIVE = 5;

/** The sorts the heading offers, in the order it shows them. */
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

/** The words at a card's foot: changes live this week, else people active, else nothing. */
/** A count as the reader writes numbers (1,099). */
// The page's language, read only where there is a page (a server render has none).
const fmt = (n: number) => new Intl.NumberFormat((typeof document !== 'undefined' && document.documentElement.lang) || undefined).format(n);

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

/** Four drawn faces for the people box (app.css draws each from its tone): placeholders, never a person's picture. */
/** Version H's pastel panels for a featured project with no picture, in turn. */
const TINTS = ['#e5f0fc', '#e8f3e2', '#fff6ac', '#fde7dc', '#ece8fb'];

/** Four drawn people for the month's box: ground, skin, hair and shirt. Pictures, not anybody's face. */
const FACES = [
  { bg: '#3c7bd8', skin: '#f1c7a1', hair: '#3a2418', shirt: '#ffee6f' },
  { bg: '#a9cf97', skin: '#8d5a3b', hair: '#15140f', shirt: '#fffeea' },
  { bg: '#f6b8cf', skin: '#f6d5b8', hair: '#c4672f', shirt: '#3c7bd8' },
  { bg: '#ffee6f', skin: '#c48a62', hair: '#4a3020', shirt: '#e86a4a' },
];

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
        {FACES.map((f) => <span key={f.bg} className="home-h-face" style={{ '--face-bg': f.bg, '--face-skin': f.skin, '--face-hair': f.hair, '--face-shirt': f.shirt } as CSSProperties} />)}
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

export function OpenApps({ apps, all, failed = false, query, canCreate, onCreate, onRetry, kind: kindProp, onKind, aside = true, sectionId = 'home-join-section', visitor = false, month: monthProp }: {
  /** The directory less what is on this Home, or null while it loads. */
  apps: GuestApp[] | null;
  /** The whole directory, for Most active this week. */
  all: GuestApp[] | null;
  failed?: boolean;
  query: string;
  /** Whether "Build a new app" is drawn: the viewer may make one. */
  canCreate: boolean;
  onCreate: () => void;
  onRetry?: () => void;
  /**
   * The kind chosen, when the page holds it (the signed-out Home's Browse
   * menu picks it too, ../guest/guest-home.tsx). Without it the chips keep
   * their own.
   */
  kind?: string | null;
  onKind?: (kind: string | null) => void;
  /** Most active this week and the month's figures beside More apps. The signed-out Home has them in its menu. */
  aside?: boolean;
  /** The section's id: Home's own; the signed-out Home names its own, so the two are never in the document twice. */
  sectionId?: string;
  /**
   * The signed-out Home's phone (under 768px), as version H draws it there:
   * "1–8 of 238" at the heading's end in place of the sort, and More apps
   * grows by a page under "Show more apps →" rather than paging.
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
  const rail = useRef<HTMLUListElement | null>(null);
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

  const pages = Math.max(1, Math.ceil(list.length / OPEN_PAGE));
  const at = Math.min(page, pages - 1);
  const slice = grow ? list.slice(0, shown) : list.slice(at * OPEN_PAGE, at * OPEN_PAGE + OPEN_PAGE);
  const from = grow ? 1 : at * OPEN_PAGE + 1;
  const active = useMemo(() => mostActive(all || []), [all]);
  const month = monthProp !== undefined ? monthProp : apps ? directoryMonth() : null;

  const move = (dir: 1 | -1) => {
    const el = rail.current;
    if (!el) return;
    const rtl = getComputedStyle(el).direction === 'rtl' ? -1 : 1;
    el.scrollBy({ left: dir * rtl * (el.clientWidth * 0.8), behavior: 'smooth' });
  };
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
  const arrows = featured.length > 1 ? (
    <span className="home-h-arrows">
      <button type="button" className="home-h-arrow" aria-label={t('home:open.prev')} data-home-h-prev="" onClick={() => move(-1)}>
        <ChevronLeftIcon className="h-4 w-4 rtl:-scale-x-100" aria-hidden="true" />
      </button>
      <button type="button" className="home-h-arrow" aria-label={t('home:open.next')} data-home-h-next="" onClick={() => move(1)}>
        <ChevronRightIcon className="h-4 w-4 rtl:-scale-x-100" aria-hidden="true" />
      </button>
    </span>
  ) : null;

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
      <div className="home-h-sheet animate-pulse" aria-label={ta('auth:guest.loading')}>
        <ul className="home-h-list">
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="home-h-row" data-loading="">
              <span className="home-h-ic bg-zinc-200/70 dark:bg-zinc-800/70" />
              <span className="h-4 w-32 rounded bg-zinc-200/70 dark:bg-zinc-800/70" />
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
      <div className="home-h-sheet">
        {list.length ? (
          <ul className="home-h-list" data-home-h-list="">
            {slice.map((app) => {
              const sub = app.description || liveLine(app, t) || '';
              return (
                <li key={app.slug} className="home-h-row" data-home-h-row={app.slug}>
                  <GuestIcon app={app} size="md" className="home-h-ic" />
                  <span className="home-h-row-words">
                    <ProjectLink slug={app.slug} className="home-h-row-name" data-guest-card-link="">{app.name}</ProjectLink>
                    {sub ? <span className="home-h-row-sub">{sub}</span> : null}
                  </span>
                  {app.member_count ? (
                    <span className="home-h-row-members">{t('home:join.members', { count: app.member_count })}</span>
                  ) : null}
                  <span className="home-h-open" aria-hidden="true">{t('home:open.open')}</span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="home-h-none">{t('home:join.allJoined')}</p>
        )}
        {canCreate ? (
          <button type="button" className="home-h-make" data-home-h-make="" onClick={onCreate}>
            <span className="home-h-make-plus"><PlusWideIcon className="h-5 w-5" strokeWidth="2" aria-hidden="true" /></span>
            <span className="home-h-row-words">
              <b className="home-h-row-name">{t('home:open.make')}</b>
              <span className="home-h-row-sub">{t('home:open.makeSub')}</span>
            </span>
            <ChevronRightIcon className="home-h-make-arrow rtl:-scale-x-100" aria-hidden="true" />
          </button>
        ) : null}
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
      <SectionHeading action={(
        <span className="home-h-tools">
          {list.length > 1 ? sortMenu : null}{arrows}
          {visitor && list.length ? <span className="home-h-range-head" aria-hidden="true">{range}</span> : null}
        </span>
      )}>
        {t('home:open.heading')}
      </SectionHeading>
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
        <ul ref={rail} className="home-h-rail" data-home-join-lead={featured.length} aria-label={t('home:join.featured')}>
          {featured.map((app, i) => {
            const live = liveLine(app, t);
            return (
              <li key={app.slug} className="home-h-fcard" data-guest-featured={app.slug} data-guest-lead="">
                {app.illustration_url ? (
                  <GuestCover app={app} className="home-h-fcover" />
                ) : (
                  // H draws a project with no picture as a plain pastel panel, its icon only in the line below.
                  <span className="home-h-fcover home-h-ftint" style={{ '--home-h-tint': TINTS[i % TINTS.length] } as CSSProperties} aria-hidden="true" />
                )}
                <div className="home-h-fwords">
                  <span className="home-h-who">
                    <GuestIcon app={app} size="md" eager={i < 4} className="home-h-ic" />
                    <span className="min-w-0">
                      <ProjectLink slug={app.slug} className="home-h-fname" data-guest-card-link="">{app.name}</ProjectLink>
                      {app.member_count ? <small className="home-h-row-sub">{t('home:join.members', { count: app.member_count })}</small> : null}
                    </span>
                  </span>
                  {app.description ? <p className="home-h-fdesc">{app.description}</p> : null}
                  {live ? <span className="home-h-live" data-home-h-live="">{live}</span> : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className={aside ? "home-h-split" : "home-h-split home-h-split-solo"}>
        <div className="min-w-0" ref={listTop}>
          <div className="home-h-listhead">
            <h3 className="home-h-cap" data-home-join-rest="">{title}</h3>
            {list.length ? <span className="home-h-range" data-home-h-range="">{range}</span> : null}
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
