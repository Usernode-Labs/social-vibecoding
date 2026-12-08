/**
 * THE SIGNED-OUT HOME, VERSION H (8 Dec 2026): the Round 2 home designs'
 * version H, as a visitor with no account sees it. The parts the landing
 * (../auth/landing.tsx) and the guest Discover (./guest-discover.tsx) put
 * together:
 *
 *   * GuestBarSearch, the search in the blue top bar (#landing-header on
 *     this page), which narrows the apps listed under it. On a phone it is a
 *     magnifying glass that opens the field over the bar;
 *   * GuestMenu, the Browse menu down the left from 860px: All and every
 *     kind of app the directory has (the same choice as Open apps' chips,
 *     which a phone shows instead), Most active this week, the month's
 *     figures, then How it works and Private communities;
 *   * GuestHero, "Apps you build together" on the sky, with Build an app
 *     (an account), Make it private, Explore apps and, from 860px, a fan of
 *     the featured apps' pictures;
 *   * between Open apps (../home/open-apps.tsx, the signed-in Home's own)
 *     and the footer (../home/home-footer.tsx, the same): "Like Wikipedia,
 *     but for apps." and How it works, its four steps.
 *
 * Every colour is app.css's ("THE SIGNED-OUT HOME, VERSION H"), from the
 * signed-in Home's --home-h-* tokens and this page's own --gh-* ones.
 */
import { type CSSProperties, type ReactNode, useEffect, useRef } from 'react';

import {
  BookOpenIcon,
  CoinIcon,
  CupIcon,
  EllipsisHorizontalIcon,
  GamepadIcon,
  HeartIcon,
  LockIcon,
  NewspaperIcon,
  PencilLineIcon,
  QuestionCircleIcon,
  SearchIcon,
  SlidersIcon,
  SquaresFourIcon,
  UserGroupIcon,
  XIcon,
} from '@/components/ui/icons';

import { RichMessage, useMessages } from '../../lib/i18n/react';
import { reducedMotion } from '../../lib/reduced-motion';
import { CHANGELOG_PATH, COMMUNITIES_PATH } from '../auth/story';
import type { MonthActivity } from '../auth/landing';
import { MostActive, PeopleBox, mostActive } from '../home/open-apps';
import { useSearchHint } from '../home/search-hint';
import { featuredApps, presentCategories, type GuestApp } from './guest-data';
import { GuestIcon } from './guest-discover';

/** The id Explore apps scrolls to: Open apps on this page. */
export const GUEST_APPS_ID = 'guest-open-apps';
/** The id How it works scrolls to. */
export const GUEST_HOW_ID = 'guest-how';

/** Bring a part of the page to the top of the landing's scroller. */
export function scrollToPart(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.scrollMarginTop = '16px';
  el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
}

/** Each kind's glyph in the Browse menu. */
const KIND_ICON: Record<string, (p: { className?: string; strokeWidth?: string }) => ReactNode> = {
  games: GamepadIcon,
  social: UserGroupIcon,
  tools: SlidersIcon,
  learning: BookOpenIcon,
  creative: PencilLineIcon,
  money: CoinIcon,
  health: HeartIcon,
  food: CupIcon,
  other: EllipsisHorizontalIcon,
};

/**
 * The bar's search. `open` is the phone's: there the bar shows a magnifying
 * glass, and the field takes the bar's row while it is open or holds words.
 * From 768px the field is always drawn, and ⌘K (Ctrl K) puts the cursor in it.
 */
export function GuestBarSearch({ query, onQuery, open, onOpen }: {
  query: string;
  onQuery: (q: string) => void;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const t = useMessages('auth');
  const field = useRef<HTMLInputElement>(null);
  const focusNext = useRef(false);
  useEffect(() => {
    if (open && focusNext.current) { focusNext.current = false; field.current?.focus(); }
  }, [open]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && field.current && field.current.offsetParent) {
        e.preventDefault();
        field.current.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const close = () => { onQuery(''); onOpen(false); };
  // The key to press, on a device that has one (the first render names none).
  const hint = useSearchHint();
  return (
    <>
      <label className="gh-search" data-guest-h-search="" data-open={open || query ? '' : undefined}>
        <SearchIcon className="gh-search-glyph" strokeWidth="1.7" aria-hidden="true" />
        <input
          ref={field}
          type="search"
          data-guest-search=""
          value={query}
          placeholder={t('auth:guest.h.search.label')}
          aria-label={t('auth:guest.h.search.label')}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') close(); }}
        />
        {hint === 'none' ? null : <kbd className="gh-search-key" aria-hidden="true">{hint === 'cmd' ? '⌘K' : 'Ctrl K'}</kbd>}
        <button type="button" className="gh-search-close" aria-label={t('auth:guest.h.search.close')} onClick={close}>
          <XIcon className="h-4 w-4" aria-hidden="true" />
        </button>
      </label>
      <button
        type="button"
        className="gh-search-find"
        data-guest-search-open=""
        aria-label={t('auth:guest.h.search.open')}
        onClick={() => { focusNext.current = true; onOpen(true); }}
      >
        <SearchIcon className="h-[22px] w-[22px]" strokeWidth="1.8" aria-hidden="true" />
      </button>
    </>
  );
}

/** The Browse menu down the left of the page, from 860px. */
export function GuestMenu({ apps, kind, onKind, month }: {
  apps: readonly GuestApp[];
  kind: string | null;
  onKind: (kind: string | null) => void;
  month: MonthActivity | null;
}) {
  const t = useMessages('auth');
  const kinds = presentCategories(apps);
  const active = mostActive(apps);
  const pick = (k: string | null) => {
    onKind(k);
    scrollToPart(GUEST_APPS_ID);
  };
  return (
    <aside className="gh-menu" data-guest-h-menu="">
      <div className="gh-menu-in">
        {kinds.length ? (
          <nav aria-label={t('auth:guest.h.menu')}>
            <div className="gh-menu-cap">{t('auth:guest.h.menu')}</div>
            <button type="button" className="gh-row" aria-pressed={!kind} data-guest-h-kind="all" onClick={() => pick(null)}>
              <SquaresFourIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
              <span className="gh-row-words">{t('auth:guest.category.all')}</span>
            </button>
            {kinds.map((k) => {
              const Icon = KIND_ICON[k] || EllipsisHorizontalIcon;
              return (
                <button key={k} type="button" className="gh-row" aria-pressed={kind === k} data-guest-h-kind={k} onClick={() => pick(kind === k ? null : k)}>
                  <Icon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
                  <span className="gh-row-words">{t(`auth:guest.category.${k}` as 'auth:guest.category.all')}</span>
                </button>
              );
            })}
          </nav>
        ) : null}
        <MostActive apps={active} className="gh-menu-active" />
        <PeopleBox month={month} />
        <nav className="gh-menu-foot" aria-label={t('auth:guest.h.how')}>
          <button type="button" className="gh-row" data-guest-h-how="" onClick={() => scrollToPart(GUEST_HOW_ID)}>
            <QuestionCircleIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
            <span className="gh-row-words">{t('auth:guest.h.how')}</span>
          </button>
          <a href={COMMUNITIES_PATH} className="gh-row">
            <LockIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
            <span className="gh-row-words">{t('auth:guest.h.private')}</span>
          </a>
          <a href={CHANGELOG_PATH} className="gh-row" data-landing-story-changelog="">
            <NewspaperIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
            <span className="gh-row-words">{t('auth:guest.h.changelog')}</span>
          </a>
        </nav>
      </div>
    </aside>
  );
}

/** Version H's pastels for a card with no picture, in turn. */
const TINTS = ['#e5f0fc', '#e8f3e2', '#fff6ac', '#fde7dc', '#ece8fb'];

/** A count as the reader writes numbers (1,099). */
const fmt = (n: number) => new Intl.NumberFormat(typeof document === 'undefined' ? undefined : document.documentElement.lang || undefined).format(n);

/**
 * The hero: the month's pill, the headline and its sentence, then the two
 * ways on, each with its small line under it. From 860px the featured apps'
 * pictures stand beside it on an arc, for the eye only.
 */
export function GuestHero({ apps, month, onStart, welcomeEmail = null }: {
  apps: readonly GuestApp[] | null;
  month: MonthActivity | null;
  onStart: () => void;
  /** From a "You're in" mail's link: the address it was sent to, greeted above the headline. */
  welcomeEmail?: string | null;
}) {
  const t = useMessages('auth');
  // An odd number of cards, so one stands in the middle of the arc.
  // A featured app with no picture is a pastel card with its icon on it, as H draws one.
  const pictured = featuredApps(apps || []).slice(0, 7);
  const deck = pictured.length % 2 ? pictured : pictured.slice(0, -1);
  const mid = (deck.length - 1) / 2;
  return (
    <section data-landing-story="" data-landing-story-compact="" data-guest-h-hero="" className="gh-hero" aria-labelledby="gh-hero-title">
      <div className="gh-hero-words">
        {welcomeEmail ? (
          <div className="gh-hero-welcome">
            <div>{t('auth:story.welcome')}</div>
            <div data-landing-story-email="" className="gh-hero-email">{welcomeEmail}</div>
          </div>
        ) : null}
        {month && month.changes > 0 ? (
          <span className="gh-stat" data-landing-story-month="">
            <i aria-hidden="true" />
            <span>
              <RichMessage
                id="auth:guest.h.stat"
                values={{ count: month.changes, changes: fmt(month.changes), contributors: fmt(month.contributors) }}
                components={[<strong />, <strong />]}
              />
            </span>
          </span>
        ) : null}
        <h1 id="gh-hero-title" className="gh-hero-title">{t('auth:guest.h.headline')}</h1>
        <p className="gh-hero-sub">{t('auth:guest.h.sub')}</p>
        <div className="gh-hero-actions" data-landing-story-actions="">
          <span className="gh-hero-pair">
            <button type="button" className="gh-pill gh-pill-sun" data-landing-story-start="" onClick={onStart}>
              {t('auth:guest.h.build')}
            </button>
            <a href={COMMUNITIES_PATH} className="gh-hero-small" data-landing-story-private="">
              {t('auth:guest.h.privateAsk')}<br /><u>{t('auth:guest.h.privateLink')} →</u>
            </a>
          </span>
          <span className="gh-hero-pair">
            <button type="button" className="gh-pill gh-pill-white" data-landing-story-explore="" onClick={() => scrollToPart(GUEST_APPS_ID)}>
              {t('auth:guest.hero.explore')}
            </button>
            <span className="gh-hero-small">{t('auth:guest.h.noAccount')}</span>
          </span>
        </div>
        <a href={CHANGELOG_PATH} className="gh-hero-changelog">{t('auth:guest.changelog.link')}</a>
      </div>
      {deck.length >= 3 ? (
        <div className="gh-deck" aria-hidden="true">
          {deck.map((app, i) => {
            const d = i - mid;
            return (
              <span key={app.slug} className="gh-deck-card" style={{ '--d': d, '--ad': Math.abs(d), '--gh-tint': TINTS[i % TINTS.length] } as CSSProperties}>
                {app.illustration_url ? (
                  <img src={app.illustration_url} alt="" loading="lazy" draggable={false} />
                ) : (
                  <span className="gh-deck-plain"><GuestIcon app={app} size="lg" /></span>
                )}
                <span className="gh-deck-label"><GuestIcon app={app} size="sm" className="gh-deck-icon" /><span className="truncate">{app.name}</span></span>
              </span>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

const STEPS = [
  ['auth:guest.h.how.step1.title', 'auth:guest.h.how.step1.body'],
  ['auth:guest.h.how.step2.title', 'auth:guest.h.how.step2.body'],
  ['auth:guest.h.how.step3.title', 'auth:guest.h.how.step3.body'],
  ['auth:guest.h.how.step4.title', 'auth:guest.h.how.step4.body'],
] as const;

/** "Like Wikipedia, but for apps.", then How it works and its four steps on the sky. */
export function GuestHow() {
  const t = useMessages('auth');
  return (
    <>
      <div className="gh-wiki" role="note">
        <span className="gh-wiki-line" aria-hidden="true" />
        <p className="gh-wiki-words"><RichMessage id="auth:guest.h.wiki" components={[<span className="gh-wiki-app" />]} /></p>
        <span className="gh-wiki-line" aria-hidden="true" />
      </div>
      <section id={GUEST_HOW_ID} className="gh-how" aria-labelledby="gh-how-title" data-guest-h-how-section="">
        <div className="gh-how-head">
          <div className="gh-how-words">
            <span className="gh-how-label">{t('auth:guest.h.how.label')}</span>
            <h2 id="gh-how-title" className="gh-how-title">{t('auth:guest.h.how.title')}</h2>
            <p className="gh-how-sub">{t('auth:guest.h.how.sub')}</p>
          </div>
          <a href={COMMUNITIES_PATH} className="gh-how-link">{t('auth:guest.h.how.private')} →</a>
        </div>
        <ol className="gh-steps" aria-label={t('auth:guest.h.how.steps')}>
          {STEPS.map(([title, body], i) => (
            <li key={title} className="gh-step">
              <span className="gh-step-n" aria-hidden="true">{i + 1}</span>
              <b className="gh-step-title">{t(title)}</b>
              <span className="gh-step-body">{t(body)}</span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}

/** The footer's two buttons for a visitor: an account, and back up to the apps. */
export function GuestFooterActions({ onStart }: { onStart: () => void }) {
  const t = useMessages('auth');
  return (
    <>
      <button type="button" className="gh-pill gh-pill-sun" data-guest-h-foot-join="" onClick={onStart}>{t('auth:guest.h.foot.join')}</button>
      <button type="button" className="gh-pill gh-pill-white" onClick={() => scrollToPart(GUEST_APPS_ID)}>{t('auth:guest.hero.explore')}</button>
    </>
  );
}
