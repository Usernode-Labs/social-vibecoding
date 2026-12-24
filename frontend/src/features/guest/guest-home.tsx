/**
 * THE SIGNED-OUT HOME, VERSION H (8 Dec 2026): the Round 2 home designs'
 * version H, as a visitor with no account sees it. The parts the landing
 * (../auth/landing.tsx) and the guest Discover (./guest-discover.tsx) put
 * together:
 *
 *   * GuestBarSearch, the search in the blue top bar (#landing-header) of a
 *     project's page and the page about private communities: the first
 *     letter typed takes the words to Home's Discover more shared apps
 *     (./shared-apps.tsx), whose own field holds Home's search since H12
 *     (17 Dec 2026), so Home's bar has none. Under 960px it is a magnifying
 *     glass that opens the field over the bar;
 *   * GuestMenu, the Browse menu down the left from 860px, held in place
 *     under the bar as the signed-in sidebar is: All and the first four kinds
 *     of app the directory has, the rest behind More, open from the start
 *     where the window is tall enough for them all (the same choice as Open
 *     apps' chips, which a narrower page shows instead), Most active this
 *     week (three apps), How it works and Private communities, and at its
 *     foot the sign-in corner: the month's figures over Sign in and Sign up;
 *   * GuestHero, "Apps the internet builds together" on the sky with its sparkle, with
 *     + Build an app (an account), Make it private, Explore apps and, from
 *     860px, GuestWheel: the apps' pictures turning slowly on a wheel, the one
 *     at the top saying how lively it is (still under reduced motion);
 *   * between Open apps (../home/open-apps.tsx, the signed-in Home's own)
 *     and the footer (../home/home-footer.tsx, the same): "The app library
 *     anyone can edit." and How it works, its demo (./guest-demo.tsx).
 *
 * Every colour is app.css's ("THE SIGNED-OUT HOME, VERSION H"), from the
 * signed-in Home's --home-h-* tokens and this page's own --gh-* ones.
 */
import { type CSSProperties, type MutableRefObject, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import {
  AppWindowIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CoinIcon,
  CupIcon,
  EllipsisHorizontalIcon,
  GamepadIcon,
  HeartIcon,
  LockIcon,
  PencilLineIcon,
  PlusIcon,
  QuestionCircleIcon,
  SearchIcon,
  SlidersIcon,
  SparkleIcon,
  SquaresFourIcon,
  UserGroupIcon,
  XIcon,
} from '@/components/ui/icons';

import { RichMessage, useMessages } from '../../lib/i18n/react';
import { reducedMotion } from '../../lib/reduced-motion';
import { COMMUNITIES_PATH } from '../auth/story';
import type { MonthActivity } from '../auth/landing';
import { MostActive, PeopleBox, liveLine, mostActive } from '../home/open-apps';
import { useSearchHint } from '../home/search-hint';
import { featuredApps, presentKinds, type GuestApp } from './guest-data';
import { GuestDemo, MotionToggle } from './guest-demo';
import { GuestIcon } from './guest-discover';

/** The id Explore apps scrolls to: Open apps on this page. */
export const GUEST_APPS_ID = 'guest-open-apps';
/** The id a kind picked in the Browse menu, and words carried from a project's page, scroll to: Discover more shared apps (./shared-apps.tsx). */
export const GUEST_SHARED_ID = 'guest-shared-apps';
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
  templates: AppWindowIcon,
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
        {hint === 'none' ? null : <kbd className="gh-search-key" aria-hidden="true">{hint === 'cmd' ? '⌘K' : t('auth:guest.h.search.ctrlK')}</kbd>}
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

/** A count as the reader writes numbers (1,099). */
const fmt = (n: number) => new Intl.NumberFormat(typeof document === 'undefined' ? undefined : document.documentElement.lang || undefined).format(n);

/** The kinds the Browse menu shows before More. More folds at least two away, or there is no More. */
export const MENU_KINDS = 4;
/** The apps Most active this week names in the menu (five beside More apps, on a narrower page). */
export const MENU_ACTIVE = 3;

/** The kinds the menu shows while the rest are behind More: the first few, and the one chosen. */
export function menuKinds(kinds: readonly string[], kind: string | null, more: boolean): string[] {
  if (more || kinds.length <= MENU_KINDS + 1) return [...kinds];
  return kinds.filter((k, i) => i < MENU_KINDS || k === kind);
}

/** Whether More opens by itself: the room left under the menu's last part
 * (pixels) holds every folded kind, at one row's height each. */
export function roomForMore(room: number, folded: number, row: number): boolean {
  return folded > 0 && row > 0 && room >= folded * row;
}

/** The room left under the menu's last part, before its own padding, in pixels. */
function menuRoom(box: HTMLElement): number {
  const last = box.lastElementChild;
  if (!last) return 0;
  const pad = parseFloat(getComputedStyle(box).paddingBottom) || 0;
  return box.getBoundingClientRect().bottom - pad - (last.getBoundingClientRect().bottom + box.scrollTop);
}

/** The sign-in corner's two buttons. */
export type MenuAccount = {
  /** New accounts start on the waitlist, so Sign up says Join the waitlist (as the bar's does). */
  waitlist: boolean;
  onSignIn: () => void;
  onSignUp: () => void;
  /** The pill beside Featured apps on Home, "Sign in to collaborate: …" (../home/open-apps.tsx); Sign in's own where left out. */
  onFeaturedSignIn?: () => void;
};

/**
 * The Browse menu down the left of the page, from 860px. It is held in place
 * under the bar while the page scrolls, as tall as the page's scroller, so
 * it is made to fit: the first four kinds and More (open from the start where
 * the menu has room for every kind), three of Most active this
 * week, the two ways on, and the sign-in corner at its foot, where a member's
 * own row is once signed in. app.css drops the month's figures, then Most
 * active this week, on a shorter window; shorter still, what is above the
 * corner scrolls by itself, so the foot is never out of reach.
 */
export function GuestMenu({ apps, kind, onKind, month, account = null, onHow, here = null }: {
  apps: readonly GuestApp[];
  /** The kind picked; null is All; undefined, none (a project's page is not a list of apps). */
  kind: string | null | undefined;
  onKind: (kind: string | null) => void;
  month: MonthActivity | null;
  /** Sign in and Sign up at the menu's foot. None for an account on the waitlist, which is signed in. */
  account?: MenuAccount | null;
  /** How it works, where the page has no How it works of its own (a project's page goes to Home's). */
  onHow?: () => void;
  /** The page the menu stands beside, when it is one of its rows: Private communities, at /communities. */
  here?: 'communities' | null;
}) {
  const t = useMessages('auth');
  const root = useRef<HTMLElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  // Folded at first (the prerender's markup); the room it finds opens it.
  const [more, setMore] = useState(false);
  // Once the visitor presses More or Less, the fold is theirs and room no longer moves it.
  const chosen = useRef(false);
  const choose = (open: boolean) => { chosen.current = true; setMore(open); };
  const kinds = presentKinds(apps);
  const shown = menuKinds(kinds, kind ?? null, more);
  const folded = kinds.length - shown.length;
  const active = mostActive(apps, MENU_ACTIVE);
  // A kind narrows Discover more shared apps, so that is what comes up.
  const pick = (k: string | null) => {
    onKind(k);
    scrollToPart(GUEST_SHARED_ID);
  };
  // As tall as the page's scroller shows, whatever stands over it (the bar,
  // a notch): app.css reads --gh-menu-h, and has the bar's 48px until this ran.
  useEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    let scroller: HTMLElement | null = el.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return undefined;
    const box = scroller;
    const size = () => { if (box.clientHeight) el.style.setProperty('--gh-menu-h', `${box.clientHeight}px`); };
    size();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(size) : null;
    ro?.observe(box);
    return () => ro?.disconnect();
  }, []);
  // ROOM FOR MORE: where the menu's height holds every kind with nothing in
  // it scrolling (a tall window), More starts open; where the window then
  // shrinks under it, it folds again. Measured before paint, so a tall window
  // never shows it folded first. Once the visitor presses More or Less, it
  // stays as they left it.
  useLayoutEffect(() => {
    const box = inner.current;
    if (!box || chosen.current || (!more && !folded)) return undefined;
    const fit = () => {
      if (chosen.current || !box.clientHeight) return;
      if (more) {
        if (box.scrollHeight > box.clientHeight) setMore(false);
        return;
      }
      const row = box.querySelector<HTMLElement>('[data-guest-h-more]');
      const gap = row?.parentElement ? parseFloat(getComputedStyle(row.parentElement).rowGap) || 0 : 0;
      if (row && roomForMore(menuRoom(box), folded, row.offsetHeight + gap)) setMore(true);
    };
    fit();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [more, folded]);
  const figures = !!month && month.contributors > 1;
  return (
    <aside ref={root} className="gh-menu" data-guest-h-menu="">
      <div ref={inner} className="gh-menu-in">
        {kinds.length ? (
          <nav aria-label={t('auth:guest.h.menu')}>
            <div className="gh-menu-cap">{t('auth:guest.h.menu')}</div>
            <button type="button" className="gh-row" aria-pressed={kind === null} data-guest-h-kind="all" onClick={() => pick(null)}>
              <SquaresFourIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
              <span className="gh-row-words">{t('auth:guest.category.all')}</span>
            </button>
            {shown.map((k) => {
              const Icon = KIND_ICON[k] || EllipsisHorizontalIcon;
              return (
                <button key={k} type="button" className="gh-row" aria-pressed={kind === k} data-guest-h-kind={k} onClick={() => pick(kind === k ? null : k)}>
                  <Icon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
                  <span className="gh-row-words">{t(`auth:guest.category.${k}` as 'auth:guest.category.all')}</span>
                </button>
              );
            })}
            {more ? (
              <button type="button" className="gh-row" aria-expanded="true" data-guest-h-more="" onClick={() => choose(false)}>
                <ChevronUpIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
                <span className="gh-row-words">{t('auth:guest.h.less')}</span>
              </button>
            ) : folded > 0 ? (
              <button
                type="button"
                className="gh-row"
                aria-expanded="false"
                aria-label={t('auth:guest.h.moreKinds', { count: folded, n: fmt(folded) })}
                data-guest-h-more=""
                onClick={() => choose(true)}
              >
                <ChevronDownIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
                <span className="gh-row-words">{t('auth:guest.h.more')}</span>
                <span className="gh-row-count" aria-hidden="true">{fmt(folded)}</span>
              </button>
            ) : null}
          </nav>
        ) : null}
        {/* Not a heading here: the menu comes before the hero's h1. */}
        <MostActive apps={active} className="gh-menu-active" plainHeading />
        <nav className="gh-menu-foot" aria-label={t('auth:guest.h.how')}>
          <button type="button" className="gh-row" data-guest-h-how="" onClick={onHow ?? (() => scrollToPart(GUEST_HOW_ID))}>
            <QuestionCircleIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
            <span className="gh-row-words">{t('auth:guest.h.how')}</span>
          </button>
          <a href={COMMUNITIES_PATH} className="gh-row" aria-current={here === 'communities' ? 'page' : undefined}>
            <LockIcon className="gh-row-icon" strokeWidth="1.7" aria-hidden="true" />
            <span className="gh-row-words">{t('auth:guest.h.private')}</span>
          </a>
        </nav>
      </div>
      {/* THE SIGN-IN CORNER, where a member's own row is: the month's figures
          over the two ways in. An account on the waitlist has the figures alone. */}
      {figures || account ? (
        <div className="gh-menu-corner" data-guest-h-corner="">
          <PeopleBox month={month} />
          {account ? (
            <>
              {/* In the figures' place where there are none, or no room for them (app.css). */}
              <p className="gh-menu-corner-line">{t('auth:guest.h.corner.line')}</p>
              <div className="gh-menu-corner-go">
                <button type="button" className="gh-pill gh-pill-white" data-guest-h-corner-sign-in="" onClick={account.onSignIn}>
                  {t('auth:guest.header.signIn')}
                </button>
                <button type="button" className="gh-pill gh-pill-sun" data-guest-h-corner-sign-up="" onClick={account.onSignUp}>
                  {account.waitlist ? t('auth:guest.hero.joinWaitlist') : t('auth:guest.header.signUp')}
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}

/** Version H's pastels for a card with no picture, in turn. */
const TINTS = ['#e5f0fc', '#e8f3e2', '#fff6ac', '#fde7dc', '#ece8fb'];

/** The most cards the wheel carries, and the fewest it turns with. */
const WHEEL_MAX = 14;
const WHEEL_MIN = 5;

/** The wheel's apps: the featured ones first (they have pictures), then the liveliest with an icon. */
export function wheelApps(apps: readonly GuestApp[]): GuestApp[] {
  const featured = featuredApps(apps);
  const seen = new Set(featured.map((a) => a.slug));
  const rest = mostActive(apps.filter((a) => !seen.has(a.slug) && (a.illustration_url || a.icon_url)), WHEEL_MAX);
  return [...featured, ...rest].slice(0, WHEEL_MAX);
}

/**
 * THE WHEEL, from 860px: the apps' cards on the rim of a large wheel that
 * turns slowly (one card every 3.4s), each tilted to the rim, smaller and
 * fainter towards the ends. The card at the top says how lively it is ("3
 * changes live this week", or how many were active) in a bubble over it.
 * The pointer over it, keyboard focus in it and its Pause button stop it
 * (WCAG 2.2.2); reduced motion draws it still, with no button. For the eye
 * only: every app is in Open apps under it.
 */
/** A wheel's measure: its cards' class and their notes', the width a card
 * keeps between `min` and `max`, its height over its width (`ratio`), how
 * much of the wheel's height it may take (`fill`), and where the top card
 * stands (`rise`, of the height, plus `drop` pixels). */
export interface WheelShape { item: string; note: string; min: number; max: number; ratio: number; fill: number; rise: number; drop: number }

/** Home's wheel of apps: 118 to 176px wide, a little taller than wide. */
const APP_WHEEL: WheelShape = { item: '.gh-wheel-c', note: '.gh-wheel-note', min: 118, max: 176, ratio: 1.18, fill: 0.5, rise: 0.5, drop: 14 };

/**
 * THE WHEEL TURNING, shared by Home's wheel of apps and the page about
 * private communities (./guest-communities.tsx): its cards on an arc that
 * turns slowly, each note fading in at the top. `on` says there are enough
 * cards to turn; `dep` is what they are made from, so new cards are measured
 * again. `hold` stops it (paused, or focus inside), and `wake` is set to
 * start it again.
 */
export function useWheelTurn(root: RefObject<HTMLDivElement | null>, on: boolean, dep: unknown, hold: MutableRefObject<boolean>, wake: MutableRefObject<() => void>, shape: WheelShape = APP_WHEEL) {
  useEffect(() => {
    const el = root.current;
    if (!el || !on) return undefined;
    const items = Array.from(el.querySelectorAll<HTMLElement>(shape.item));
    const notes = items.map((i) => i.querySelector<HTMLElement>(shape.note));
    const N = items.length;
    let W = 0; let H = 0; let CW = shape.max; let CH = Math.round(shape.max * shape.ratio);
    const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
    const smooth = (x: number) => { const v = clamp(x, 0, 1); return v * v * v * (v * (v * 6 - 15) + 10); };
    const wrap = (d: number) => { const v = ((d % N) + N) % N; return v > N / 2 ? v - N : v; };
    const rtl = getComputedStyle(el).direction === 'rtl' ? -1 : 1;
    const frame = (t: number) => {
      const u = t / 3400;
      const tt = t / 1000;
      const R = Math.max(W * 1.45, 760);
      for (let k = 0; k < N; k++) {
        const d = wrap(k - u);
        const ad = Math.abs(d);
        const a = (d * (CW * 1.08)) / R;
        const x = rtl * R * Math.sin(a);
        const y = H * shape.rise - CH / 2 + R * (1 - Math.cos(a)) + shape.drop;
        const scale = 1 - Math.min(ad, 3) * 0.05;
        const deg = rtl * a * 57.2958;
        const e = items[k];
        e.style.transform = `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) rotate(${deg.toFixed(3)}deg) scale(${scale.toFixed(4)})`;
        e.style.opacity = (1 - smooth((Math.abs(x) - W * 0.48) / (W * 0.14))).toFixed(3);
        e.style.zIndex = String(100 - Math.round(ad * 10));
        e.style.setProperty('--dim', clamp((ad - 0.3) * 0.09, 0, 0.24).toFixed(3));
        const note = notes[k];
        if (note) {
          const v = smooth(1 - (ad - 0.15) / 0.75);
          note.style.opacity = v.toFixed(3);
          note.style.transform = `translate3d(-50%,${(6 * (1 - v) + Math.sin(tt * 1.6 + k) * 2.5).toFixed(2)}px,0) rotate(${(-deg).toFixed(3)}deg) scale(${(0.94 + 0.06 * v).toFixed(4)})`;
        }
      }
    };
    const still = reducedMotion();
    let clock = 0;
    const size = () => {
      W = el.clientWidth; H = el.clientHeight;
      CW = Math.round(Math.max(shape.min, Math.min(shape.max, W * 0.235, H * shape.fill)));
      CH = Math.round(CW * shape.ratio);
      el.style.setProperty('--cw', `${CW}px`);
      el.style.setProperty('--ch', `${CH}px`);
      frame(clock);
    };
    size();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(size) : null;
    ro?.observe(el);
    if (still) return () => ro?.disconnect();
    // It turns only while it is on screen, and eases to a stop under the
    // pointer, with focus in it, or paused; stopped, it asks for no frames.
    let hover = false; let seen = true; let raf = 0; let last = 0; let speed = 1;
    const start = () => { if (!raf && seen) { last = 0; raf = requestAnimationFrame(loop); } };
    const onEnter = () => { hover = true; };
    const onLeave = () => { hover = false; start(); };
    el.addEventListener('pointerenter', onEnter);
    el.addEventListener('pointerleave', onLeave);
    function loop(now: number) {
      const dt = last ? Math.min(64, now - last) : 16;
      last = now;
      const goal = hover || hold.current ? 0 : 1;
      speed += (goal - speed) * (1 - Math.exp(-dt / 220));
      clock += dt * speed;
      frame(clock);
      raf = seen && !(goal === 0 && speed < 0.002) ? requestAnimationFrame(loop) : 0;
    }
    wake.current = start;
    const io = typeof IntersectionObserver === 'function' ? new IntersectionObserver(([en]) => {
      seen = en.isIntersecting;
      start();
    }) : null;
    io?.observe(el);
    raf = requestAnimationFrame(loop);
    return () => {
      wake.current = () => {};
      cancelAnimationFrame(raf);
      ro?.disconnect();
      io?.disconnect();
      el.removeEventListener('pointerenter', onEnter);
      el.removeEventListener('pointerleave', onLeave);
    };
  }, [on, dep]);
}

export function GuestWheel({ apps }: { apps: readonly GuestApp[] }) {
  const th = useMessages('home');
  const t = useMessages('auth');
  const root = useRef<HTMLDivElement>(null);
  const cards = useMemo(() => wheelApps(apps), [apps]);
  const [still, setStill] = useState(false);
  const [paused, setPaused] = useState(false);
  const [focus, setFocus] = useState(false);
  // What the turning loop reads, and how it is woken when that changes.
  const hold = useRef(false);
  const wake = useRef<() => void>(() => {});
  useEffect(() => { setStill(reducedMotion()); }, []);
  useEffect(() => { hold.current = paused || focus; wake.current(); }, [paused, focus]);
  useWheelTurn(root, cards.length >= WHEEL_MIN, cards, hold, wake);
  if (cards.length < WHEEL_MIN) return null;
  return (
    <div
      className="gh-deck"
      onFocus={(e) => { let v = false; try { v = (e.target as HTMLElement).matches(':focus-visible'); } catch { /* older */ } if (v) setFocus(true); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false); }}
    >
    <div ref={root} className="gh-wheel" aria-hidden="true">
      {cards.map((app, i) => {
        const note = liveLine(app, th);
        const live = (app.merged_week || 0) > 0;
        return (
          <div key={app.slug} className="gh-wheel-c">
            <div className="gh-wheel-card" style={{ '--gh-tint': TINTS[i % TINTS.length] } as CSSProperties}>
              {app.illustration_url ? (
                <img src={app.illustration_url} alt="" loading="lazy" draggable={false} />
              ) : (
                <span className="gh-wheel-plain"><GuestIcon app={app} size="lg" /></span>
              )}
              <span className="gh-wheel-label"><GuestIcon app={app} size="sm" className="gh-wheel-icon" /><b>{app.name}</b></span>
            </div>
            {note ? (
              <div className="gh-wheel-note">
                <span className="gh-wheel-bubble">
                  {live ? <span className="gh-wheel-check">✓</span> : <span className="gh-wheel-dot" />}
                  <span>{note}</span>
                </span>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
    {still ? null : (
      <MotionToggle
        className="gh-wheel-motion"
        paused={paused}
        onToggle={() => setPaused((p) => !p)}
        pauseLabel={t('auth:guest.h.wheel.pause')}
        playLabel={t('auth:guest.h.wheel.play')}
      />
    )}
    </div>
  );
}

/**
 * The hero: the month's pill, the headline and its sentence, then the two
 * ways on, each with its small line under it, and the sparkle in the sky.
 * From 860px the wheel of apps stands beside it (or under it, where the
 * column is too narrow for both: H's hero wraps), for the eye only.
 *
 * The pill is the month's changes alone. The people are counted once on
 * the page, by the menu's people box (../home/open-apps.tsx PeopleBox),
 * "98 people have been building here".
 */
export function GuestHero({ apps, month, onStart, welcomeEmail = null }: {
  apps: readonly GuestApp[] | null;
  month: MonthActivity | null;
  onStart: () => void;
  /** From a "You're in" mail's link: the address it was sent to, greeted above the headline. */
  welcomeEmail?: string | null;
}) {
  const t = useMessages('auth');
  return (
    <section data-landing-story="" data-landing-story-compact="" data-guest-h-hero="" className="gh-hero" aria-labelledby="gh-hero-title">
      <SparkleIcon className="gh-sparkle" aria-hidden="true" />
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
                values={{ count: month.changes, changes: fmt(month.changes) }}
                components={[<strong />]}
              />
            </span>
          </span>
        ) : null}
        <h1 id="gh-hero-title" className="gh-hero-title">{t('auth:guest.h.headline')}</h1>
        <p className="gh-hero-sub">{t('auth:guest.h.sub')}</p>
        {/* Two pairs, a button over its small line. On a phone the two buttons
            share one row and the two small lines the row under it. */}
        <div className="gh-hero-actions" data-landing-story-actions="">
          <span className="gh-hero-pair">
            <button type="button" className="gh-pill gh-pill-sun" data-landing-story-start="" onClick={onStart}>
              <PlusIcon className="gh-pill-plus" strokeWidth="2.4" aria-hidden="true" />
              {t('auth:guest.h.build')}
            </button>
            <a href={COMMUNITIES_PATH} className="gh-hero-small" data-landing-story-private="">
              <span className="gh-hero-ask">{t('auth:guest.h.privateAsk')}<br /></span><u>{t('auth:guest.h.privateLink')} →</u>
            </a>
          </span>
          <span className="gh-hero-pair">
            <button type="button" className="gh-pill gh-pill-white" data-landing-story-explore="" onClick={() => scrollToPart(GUEST_APPS_ID)}>
              {t('auth:guest.hero.explore')}
            </button>
            <span className="gh-hero-small">{t('auth:guest.h.noAccount')}</span>
          </span>
        </div>
      </div>
      {apps && apps.length >= WHEEL_MIN ? <GuestWheel apps={apps} /> : null}
    </section>
  );
}

/** "The app library anyone can edit.", then How it works: its label, heading and sentence, and the demo. */
export function GuestHow() {
  const t = useMessages('auth');
  return (
    <>
      <div className="gh-wiki" role="note">
        <span className="gh-wiki-line" aria-hidden="true" />
        <p className="gh-wiki-words">{t('auth:guest.h.wiki')}</p>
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
        <GuestDemo />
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
