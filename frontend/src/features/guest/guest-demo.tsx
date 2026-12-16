/**
 * HOW IT WORKS, THE DEMO (the signed-out Home in version H, 8 Dec 2026;
 * ./guest-home.tsx GuestHow): Homeroom played out in a drawn window, in four
 * parts, as the Round 2 design's version H shows it.
 *
 *   1. Build an app in chat: a visitor asks Homeroom bot for "The Best
 *      Color", it plans it, builds it, and the app is live.
 *   2. Anyone can suggest a change: Suggest on the app, a tap where the
 *      change goes, the words, Post; the bot builds it and it goes to a vote.
 *   3. Vote on it: the change before and after with its checks, the votes
 *      coming in, approved.
 *   4. It goes live: picking a color bursts confetti, for everyone, and the
 *      members talk about it.
 *
 * THE WINDOW IS TODAY'S SHELL (16 Dec 2026). It was drawn from the shell
 * before the sidebar of rows: a blue column of words with a yellow lit row,
 * and each part on cards floating over the page. It is drawn from the shell
 * as it is now: the blue header bar (its sidebar button, the wordmark, the
 * bell and your H), the sidebar of rows (Home, Communities and Messages,
 * then RECENTS, where the community you are in nests its places under its
 * row: App, Hub, Needs you, Workshop and #general; you at its foot), and the
 * page on one white sheet beside it. Part 1 is a new chat in All projects'
 * Workshop, its list on the left; the app it makes opens in its App place;
 * part 3 is the change open beside its community's Workshop list, its votes
 * on the cream band with the yellow Vote, as a change page's are. Vote opens
 * the three answers Needs you gives (Yes, filled; No, bordered; Skip, quiet
 * words), and the visitor's Yes goes in.
 *
 * THE CHANGE IS ONE THE APP CAN SHOW IN THE LIGHT (16 Dec 2026). It was dark
 * mode, which turned the app dark inside a light window: dark mode that
 * follows the phone would not, and the dark ran behind the cards beside it.
 * Now it is confetti when you pick a colour, burst from the Ultraviolet tile.
 *
 * FROM 768PX (GuestDemoStage) a 960 by 540 window scaled to the column, a
 * caption strip under it (the step's number and its sentence), then ‹, the
 * four parts as tabs with a bar that fills while each plays, and ›. A part
 * plays its steps on a timer and the next part follows; a tab or an arrow
 * starts that part again. ON A PHONE (GuestDemoCards) the design's own
 * phone version: the four parts as cards in a row, one a screen, that turn
 * every 3.5s and swipe, with dots under them.
 *
 * It plays only while it is on screen and the tab is shown. Each has a
 * Pause / Play button (WCAG 2.2.2), keyboard focus inside it holds it, and
 * once somebody picks a part (a tab, an arrow, a dot or a swipe) it stops
 * moving on by itself: the part picked still plays its steps. Under reduced
 * motion nothing plays on its own: each part shows its last step, and the
 * tabs, arrows, dots and a swipe still move between them. The window is a picture (aria-hidden); the
 * caption and the part's name are the words a screen reader meets.
 *
 * THE PEOPLE IN IT are made up, and wear faces the way people on Homeroom
 * do: most a brand portrait on one of its grounds (the ones Make your avatar
 * offers, ../profile/avatar-builder.ts), two a photograph (the faces of
 * made-up members on the page about private communities, public/brand/
 * README.md), and one an initial on the colour a person's is drawn in.
 */
import { type CSSProperties, type FocusEvent, type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import {
  AppWindowIcon,
  ArrowUpIcon,
  BallotIcon,
  BellIcon,
  BoardIcon,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisHorizontalIcon,
  FlagIcon,
  HashIcon,
  HomeIcon,
  MicrophoneIcon,
  PauseIcon,
  PencilSparklesIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SidebarIcon,
  SlidersIcon,
  SparklesIcon,
  Squares2X2Icon,
  UserGroupIcon,
  UserIcon,
  XIcon,
} from '@/components/ui/icons';

import { swatchFor } from '../../lib/community-color';
import { useMessages } from '../../lib/i18n/react';
import { getDateLocale } from '../../lib/i18n/runtime';
import { reducedMotion } from '../../lib/reduced-motion';
import { type BackgroundId, backgroundFill, portraitSrc } from '../profile/avatar-builder';

/** A message id of the auth namespace (each one a whole literal below, for the language inventory). */
type Id = string;

/** The four parts: their names, and each step's sentence and how long it stays. */
const PARTS: ReadonlyArray<{ label: Id; steps: ReadonlyArray<{ cap: Id; ms: number }> }> = [
  {
    label: 'auth:guest.h.demo.part1',
    steps: [
      { cap: 'auth:guest.h.demo.cap1a', ms: 2800 },
      { cap: 'auth:guest.h.demo.cap1b', ms: 1400 },
      { cap: 'auth:guest.h.demo.cap1c', ms: 2500 },
      { cap: 'auth:guest.h.demo.cap1d', ms: 2400 },
      { cap: 'auth:guest.h.demo.cap1e', ms: 3200 },
    ],
  },
  {
    label: 'auth:guest.h.demo.part2',
    steps: [
      { cap: 'auth:guest.h.demo.cap2a', ms: 2200 },
      { cap: 'auth:guest.h.demo.cap2b', ms: 1800 },
      { cap: 'auth:guest.h.demo.cap2c', ms: 3000 },
      { cap: 'auth:guest.h.demo.cap2d', ms: 2400 },
      { cap: 'auth:guest.h.demo.cap2e', ms: 2800 },
    ],
  },
  {
    label: 'auth:guest.h.demo.part3',
    steps: [
      { cap: 'auth:guest.h.demo.cap3a', ms: 2600 },
      { cap: 'auth:guest.h.demo.cap3b', ms: 2800 },
      { cap: 'auth:guest.h.demo.cap3c', ms: 1900 },
      { cap: 'auth:guest.h.demo.cap3d', ms: 2800 },
    ],
  },
  {
    label: 'auth:guest.h.demo.part4',
    steps: [
      { cap: 'auth:guest.h.demo.cap4a', ms: 1700 },
      { cap: 'auth:guest.h.demo.cap4b', ms: 2300 },
      { cap: 'auth:guest.h.demo.cap4c', ms: 2200 },
      { cap: 'auth:guest.h.demo.cap4d', ms: 3200 },
    ],
  },
];
const total = (p: number) => PARTS[p].steps.reduce((n, s) => n + s.ms, 0);

/** The stage's own size, scaled to the column. */
const STAGE_W = 960;
const STAGE_H = 540;

/**
 * The people in it (app.css .gh-av), and the face each wears: a brand
 * portrait on its ground, a photograph, or the initial of its name. `you`
 * is the visitor, whose Yes joins the voters in part 3.
 */
type Look = { portrait: number; ground: BackgroundId } | { photo: string } | { initial: string };
const PEOPLE = {
  maya: { portrait: 5, ground: 'yellow' },
  jon: { initial: 'J' },
  ari: { portrait: 46, ground: 'terracotta' },
  zoe: { photo: '/brand/groups/avatar-zoe.webp' },
  kai: { photo: '/brand/groups/avatar-kai.webp' },
  you: { portrait: 55, ground: 'blue' },
} satisfies Record<string, Look>;
type Person = keyof typeof PEOPLE;
/** The names of those who talk in #general, the catalog's. */
const NAMES: Partial<Record<Person, Id>> = {
  maya: 'auth:guest.h.demo.maya',
  jon: 'auth:guest.h.demo.jon',
  kai: 'auth:guest.h.demo.kai',
};
/** A share, as the language writes a percentage. */
const percent = (n: number) => new Intl.NumberFormat(getDateLocale() || undefined, { style: 'percent', maximumFractionDigits: 0 }).format(n / 100);
function Face({ who, className = '' }: { who: Person; className?: string }) {
  const look: Look = PEOPLE[who];
  if ('initial' in look) return <span className={`gh-av ${className}`} style={{ background: swatchFor(who) }}>{look.initial}</span>;
  const src = 'photo' in look ? look.photo : portraitSrc(look.portrait, 'thumb');
  return (
    <span className={`gh-av ${className}`} style={'ground' in look ? { background: backgroundFill(look.ground) } : undefined}>
      <img src={src} alt="" loading="lazy" decoding="async" draggable={false} />
    </span>
  );
}

/**
 * Confetti, in the app's four colours, burst from the middle of the tile
 * picked (app.css .gh-cf). Each piece is where it lands, in percent of that
 * tile (most land outside it), and its turn. `k` draws the burst smaller
 * around the middle, as the change's After and the phone's card do.
 */
const PIECES: ReadonlyArray<[number, number, number]> = [
  [-22, -18, 30], [-6, -44, -40], [10, -62, 75], [26, -34, -15], [40, -70, 120], [54, -46, -70],
  [68, -64, 20], [82, -36, 95], [96, -58, -55], [110, -22, 40], [-26, 24, -80], [-18, 62, 15],
  [112, 18, -30], [108, 58, 70], [22, 24, 50], [72, 30, -100], [40, 70, 10], [88, 84, -45],
  [-4, 96, 85], [60, -14, -20], [30, -8, 140], [100, -84, 25],
];
function Confetti({ k = 1 }: { k?: number }) {
  return (
    <span className="gh-cf" style={{ '--k': k } as CSSProperties}>
      {PIECES.map(([x, y, r]) => <i key={`${x},${y}`} style={{ '--x': x, '--y': y, '--r': `${r}deg` } as CSSProperties} />)}
    </span>
  );
}

/**
 * "The Internet's Favorite Color", the app the demo builds, as its own page
 * in the community's App place: two colours face off over a leaderboard.
 */
function BestColor({ picked = false, burst = false, uv = 31 }: { picked?: boolean; burst?: boolean; uv?: number }) {
  const t = useMessages('auth');
  const rows: Array<[string, Id, number]> = [
    ['#6c4bff', 'auth:guest.h.demo.uv', uv],
    ['#b8ef2a', 'auth:guest.h.demo.lime', 24],
    ['#ff6b57', 'auth:guest.h.demo.coral', 18],
    ['#1fa2ff', 'auth:guest.h.demo.ocean', 15],
  ];
  return (
    <div className="gh-bc">
      <div className="gh-bc-head"><span className="gh-bc-logo" /><b>{t('auth:guest.h.demo.app')}</b></div>
      <div className="gh-bc-h">{t('auth:guest.h.demo.appAsk')}</div>
      <div className="gh-bc-sub">{t('auth:guest.h.demo.appSub')}</div>
      <div className="gh-bc-tiles">
        <span className="gh-bc-tile gh-bc-lime"><b>{t('auth:guest.h.demo.lime')}</b><i>#B8EF2A</i></span>
        <span className={`gh-bc-tile gh-bc-uv${picked ? ' is-on' : ''}`}><b>{t('auth:guest.h.demo.uv')}</b><i>#6C4BFF</i>{burst ? <Confetti /> : null}</span>
        <span className="gh-bc-vs">{t('auth:guest.h.demo.vs')}</span>
      </div>
      <div className="gh-bc-lb"><b>{t('auth:guest.h.demo.board')}</b><span>{t('auth:guest.h.demo.today')}</span></div>
      {rows.map(([c, name, pct]) => (
        <div key={c} className="gh-bc-row">
          <span className="gh-bc-dot" style={{ '--c': c } as CSSProperties} />
          <span className="gh-bc-n">{t(name)}</span>
          <span className="gh-bc-track"><span style={{ width: `${pct * 2.5}%`, '--c': c } as CSSProperties} /></span>
          <span className="gh-bc-p">{percent(pct)}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * A piece of work on its way, as the Workshop draws one: the project's tile,
 * its name and what is happening, the state's pill and a bar.
 */
function WorkCard({ state, title, line, fill, className = '' }: {
  state: 'planning' | 'building' | 'vote' | 'live'; title: string; line: string; fill: number; className?: string;
}) {
  const t = useMessages('auth');
  const pill: Record<typeof state, Id> = {
    planning: 'auth:guest.h.demo.planning',
    building: 'auth:guest.h.demo.building',
    vote: 'auth:guest.h.demo.upVote',
    live: 'auth:guest.h.demo.live',
  };
  return (
    <div className={`gh-ds-work is-${state} ${className}`}>
      <span className="gh-bc-logo" />
      <span className="gh-ds-work-words"><b>{title}</b><span>{line}</span></span>
      <span className="gh-ds-work-pill">
        {state === 'live' ? <CheckIcon className="h-3 w-3" aria-hidden="true" /> : state === 'vote' ? <BallotIcon className="h-3 w-3" aria-hidden="true" /> : <span className="gh-ds-spin" />}
        {t(pill[state])}
      </span>
      <span className="gh-ds-work-bar"><span style={{ width: `${fill}%` }} /></span>
    </div>
  );
}

/** The message box under a chat: +, the words or the placeholder, the mic and send. */
function Composer({ text, placeholder, typing = false, on = false, hit = false, className = '' }: {
  text?: string; placeholder: string; typing?: boolean; on?: boolean; hit?: boolean; className?: string;
}) {
  return (
    <div className={`gh-ds-input${typing ? ' is-focus' : ''} ${className}`}>
      <PlusIcon className="gh-ds-input-plus" aria-hidden="true" />
      {text ? <span className={`gh-ds-type${typing ? ' is-on' : ''}`}>{text}</span> : null}
      <span className="gh-ds-ph" hidden={typing}>{placeholder}</span>
      <MicrophoneIcon className="gh-ds-input-mic" aria-hidden="true" />
      <span className={`gh-ds-send${on ? ' is-on' : ''}${hit ? ' is-hit' : ''}`}><ArrowUpIcon className="h-3.5 w-3.5" aria-hidden="true" /></span>
    </div>
  );
}

/** The Workshop's list column: whose it is, New chat, the search, then its rows; its tray at the foot. */
function WorkshopList({ head, line, tile, children, inProgress }: { head: string; line: string; tile: ReactNode; children: ReactNode; inProgress: number }) {
  const t = useMessages('auth');
  return (
    <div className="gh-ds-list">
      <div className="gh-ds-list-head">
        {tile}
        <span><b>{head}<ChevronDownIcon className="gh-ds-caret" aria-hidden="true" /></b><small>{line}</small></span>
      </div>
      <span className="gh-ds-new"><PlusIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.newChatBtn')}</span>
      <span className="gh-ds-search"><SearchIcon className="h-3 w-3" aria-hidden="true" />{t('auth:guest.h.demo.search')}</span>
      {children}
      <div className="gh-ds-tray">
        <span><b>{t('auth:guest.h.demo.inProgress')}</b> {inProgress}</span>
        <span><b>{t('auth:guest.h.demo.done')}</b> 0</span>
      </div>
    </div>
  );
}

const on = (k: number, n: number) => (k >= n ? ' is-on' : '');

/** One part's page, at step `k`, on the window's white sheet. */
function Scene({ part, k }: { part: number; k: number }) {
  const t = useMessages('auth');
  const app = t('auth:guest.h.demo.app');
  if (part === 0) {
    if (k >= 4) {
      // The app it made, open in its community's App place.
      return (
        <>
          <div className="gh-ds-page"><BestColor /></div>
          <span className="gh-ds-toast"><CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.liveLine')}</span>
        </>
      );
    }
    const stage = k >= 3 ? 1 : 0;
    return (
      <>
        <WorkshopList
          head={t('auth:guest.h.demo.allProjects')}
          line={t('auth:guest.h.demo.allThreads')}
          tile={<span className="gh-ds-mark" />}
          inProgress={k >= 3 ? 1 : 0}
        >
          <span className="gh-ds-sec">{t('auth:guest.h.demo.needsYou')}<em>0</em><i>{t('auth:guest.h.demo.nothingWaits')}</i></span>
          <span className={`gh-ds-row-t is-lit gh-ds-fx${on(k, 2)}`}>
            <ChatIcon className="gh-ds-row-ico" aria-hidden="true" />
            <span><b>{t('auth:guest.h.demo.prompt')}</b><small>{t('auth:guest.h.demo.youNow')}</small></span>
          </span>
        </WorkshopList>
        <div className="gh-ds-pane">
          <div className={`gh-ds-start gh-ds-out${k >= 2 ? ' is-off' : ''}`}>
            <span className="gh-ds-mark gh-ds-mark-lg" />
            <b>{t('auth:guest.h.demo.ask')}</b>
            <span className="gh-ds-pickers">
              <span className="gh-ds-picker">{t('auth:guest.h.demo.aboutNew')}<ChevronDownIcon className="gh-ds-caret" aria-hidden="true" /></span>
              <span className="gh-ds-picker">{t('auth:guest.h.demo.agentBot')}<ChevronDownIcon className="gh-ds-caret" aria-hidden="true" /></span>
            </span>
            <Composer text={t('auth:guest.h.demo.prompt')} placeholder={t('auth:guest.h.demo.placeholderMake')} typing={k <= 1} on={k <= 1} hit={k === 1} />
            <span className="gh-ds-chips">
              <span className="gh-ds-chip"><SparklesIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipMake')}</span>
              <span className="gh-ds-chip"><FlagIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipFix')}</span>
              <span className="gh-ds-chip"><ChatIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipAsk')}</span>
            </span>
          </div>
          <div className={`gh-ds-thread gh-ds-fx${on(k, 2)}`}>
            <div className="gh-ds-thread-head"><b>{t('auth:guest.h.demo.prompt')}</b><EllipsisHorizontalIcon className="h-4 w-4" aria-hidden="true" /></div>
            <div className="gh-ds-mine"><span>{t('auth:guest.h.demo.prompt')}</span></div>
            <div className={`gh-ds-reply gh-ds-fx${on(k, 2)}`}><span className="gh-ds-mark gh-ds-mark-sm" /><span><b>{t('auth:guest.h.demo.bot')}</b>{t('auth:guest.h.demo.reply')}</span></div>
            <WorkCard
              className={`gh-ds-work-chat gh-ds-fx${on(k, 2)}`}
              state={stage === 1 ? 'building' : 'planning'}
              title={app}
              line={t(stage === 1 ? 'auth:guest.h.demo.buildingLine' : 'auth:guest.h.demo.planningLine')}
              fill={stage === 1 ? 62 : 18}
            />
            <Composer className="gh-ds-input-foot" placeholder={t('auth:guest.h.demo.replyPh')} />
          </div>
        </div>
      </>
    );
  }
  if (part === 1) {
    const comment = k >= 1 && k < 4;
    return (
      <>
        <div className={`gh-ds-page${comment ? ' is-comment' : ''}`}><BestColor /></div>
        <span className={`gh-ds-suggest${k === 0 ? ' is-hit' : ''}${comment ? ' is-off' : ''}`}><PencilSparklesIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.suggest')}</span>
        <div className={`gh-ds-tool gh-ds-fx${comment ? ' is-on' : ''}`}>
          <ChatIcon className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t(k >= 2 ? 'auth:guest.h.demo.commentPost' : 'auth:guest.h.demo.commentBar')}</span>
          <XIcon className="gh-ds-tool-x" aria-hidden="true" />
        </div>
        <span className={`gh-ds-pin gh-ds-pop${on(k, 1)}`}><Face who="kai" /></span>
        <div className={`gh-ds-note gh-ds-fx${on(k, 2)}`}>
          <div className="gh-ds-note-to">{t('auth:guest.h.demo.to')} <span><span className="gh-bc-logo" />{app}</span></div>
          <div className="gh-ds-note-say"><span className={`gh-ds-type${on(k, 2)}`}>{t('auth:guest.h.demo.change')}</span></div>
          <div className="gh-ds-note-title"><b>{t('auth:guest.h.demo.title')}</b><span className={`gh-ds-fx${on(k, 3)}`}>{t('auth:guest.h.demo.changeTitle')}</span></div>
          <span className={`gh-ds-post${on(k, 3)}`}>{t('auth:guest.h.demo.post')}</span>
        </div>
        <WorkCard
          className={`gh-ds-work-float gh-ds-fx${on(k, 3)}`}
          state={k >= 4 ? 'vote' : 'building'}
          title={t('auth:guest.h.demo.changeTitle')}
          line={t(k >= 4 ? 'auth:guest.h.demo.needs' : 'auth:guest.h.demo.botBuilding')}
          fill={k >= 4 ? 70 : 38}
        />
      </>
    );
  }
  if (part === 2) {
    const yes = k >= 3 ? 10 : k >= 2 ? 8 : 7;
    const approved = k >= 3;
    return (
      <>
        <WorkshopList
          head={app}
          line={t('auth:guest.h.demo.communityLine', { count: 128 })}
          tile={<span className="gh-bc-logo gh-ds-list-tile" />}
          inProgress={0}
        >
          <span className="gh-ds-sec">{t('auth:guest.h.demo.needsYou')}<em>{approved ? 0 : 1}</em></span>
          <span className={`gh-ds-row-t is-lit${approved ? ' is-settled' : ''}`}>
            <BallotIcon className="gh-ds-row-ico" aria-hidden="true" />
            <span><b>{t('auth:guest.h.demo.changeTitle')}</b><small>{t('auth:guest.h.demo.changeNo')}</small></span>
            <em>{t(approved ? 'auth:guest.h.demo.approved' : 'auth:guest.h.demo.voteWord')}</em>
          </span>
        </WorkshopList>
        <div className="gh-ds-pane gh-ds-change">
          <div className="gh-ds-chg-head">
            <span className="gh-bc-logo" />
            <span className="gh-ds-chg-words">
              <small>{app}<i>·</i>{t('auth:guest.h.demo.changeNo')}<em className={approved ? 'is-approved' : ''}>{approved ? t('auth:guest.h.demo.approved') : t('auth:guest.h.demo.votePill', { yes })}</em></small>
              <b>{t('auth:guest.h.demo.changeTitle')}</b>
            </span>
            <span className="gh-ds-chg-btn"><EllipsisHorizontalIcon className="h-3.5 w-3.5" aria-hidden="true" /></span>
            <XIcon className="gh-ds-chg-x" aria-hidden="true" />
          </div>
          <div className="gh-ds-chg-body">
            <p>{t('auth:guest.h.demo.changeDesc')}</p>
            <div className="gh-ds-ba">
              <span><small>{t('auth:guest.h.demo.before')}</small><span className="gh-ds-thumb"><i /><i /></span></span>
              <span><small className="is-after">{t('auth:guest.h.demo.after')}</small><span className="gh-ds-thumb"><i /><i><Confetti k={0.45} /></i></span></span>
            </div>
            <div className="gh-ds-checks">
              <small>{t('auth:guest.h.demo.checks')}</small>
              <span><CheckIcon className="h-3 w-3" aria-hidden="true" />{t('auth:guest.h.demo.checkBuilds')}</span>
              <span><CheckIcon className="h-3 w-3" aria-hidden="true" />{t('auth:guest.h.demo.checkTests')}</span>
              <span><CheckIcon className="h-3 w-3" aria-hidden="true" />{t('auth:guest.h.demo.checkPreview')}</span>
            </div>
            <div className={`gh-ds-band${approved ? ' is-approved' : ''}`}>
              <span className="gh-ds-band-words">
                <b>{approved ? <CheckIcon className="h-4 w-4" aria-hidden="true" /> : null}{t('auth:guest.h.demo.yesOf', { yes })}</b>
                <span>{t(approved ? 'auth:guest.h.demo.approvedLine' : 'auth:guest.h.demo.passes')}</span>
              </span>
              <span className="gh-ds-band-act">
                <span className={`gh-ds-vote-btn${k === 1 ? ' is-hit is-off' : ''}${k >= 2 ? ' is-off' : ''}`}>{t('auth:guest.h.demo.voteWord')}<ChevronDownIcon className="h-3 w-3" aria-hidden="true" /></span>
                <span className={`gh-ds-choices${k === 1 ? ' is-on' : ''}`}>
                  <span className="gh-ds-choice is-yes">{t('auth:guest.h.demo.yes')}</span>
                  <span className="gh-ds-choice is-no">{t('auth:guest.h.demo.no')}</span>
                  <span className="gh-ds-skip">{t('auth:guest.h.demo.skip')}</span>
                </span>
                <span className={`gh-ds-voted${on(k, 2)}`}><CheckIcon className="h-3 w-3" aria-hidden="true" />{t('auth:guest.h.demo.youVoted')}</span>
              </span>
              <span className="gh-ds-bar"><span style={{ width: `${yes * 10}%` }} /></span>
              <span className="gh-ds-voters">
                <Face who="maya" /><Face who="jon" /><Face who="zoe" /><Face who="ari" /><Face who="kai" /><Face who="you" className={`gh-ds-pop${on(k, 2)}`} />
                <span>{t('auth:guest.h.demo.votedYes', { count: yes })}</span>
              </span>
            </div>
          </div>
        </div>
      </>
    );
  }
  const talk: Array<[Person, Id, number]> = [
    ['maya', 'auth:guest.h.demo.msg1', 2],
    ['jon', 'auth:guest.h.demo.msg2', 2],
    ['kai', 'auth:guest.h.demo.msg3', 3],
  ];
  return (
    <>
      <div className="gh-ds-page"><BestColor picked={k >= 2} burst={k >= 2} uv={k >= 3 ? 32 : 31} /></div>
      <div className={`gh-ds-card gh-ds-live gh-ds-fx${on(k, 1)}`}>
        <span className="gh-ds-live-ico"><CheckIcon className="h-4 w-4" aria-hidden="true" /></span>
        <small>{t('auth:guest.h.demo.liveNow')}</small>
        <b>{t('auth:guest.h.demo.isLive')}</b>
        <span>{t('auth:guest.h.demo.votedIn')}</span>
        <span className="gh-ds-faces"><Face who="maya" /><Face who="jon" /><Face who="zoe" /><Face who="ari" /><Face who="kai" /></span>
      </div>
      <div className={`gh-ds-card gh-ds-talk gh-ds-fx${on(k, 2)}`}>
        <div className="gh-ds-talk-head"><HashIcon className="h-3.5 w-3.5" aria-hidden="true" /><b>{t('auth:guest.h.demo.navGeneral')}</b><small>{app}</small></div>
        {talk.map(([who, line, at]) => (
          <span key={who} className={`gh-ds-msg gh-ds-fx${on(k, at)}`}><Face who={who} /><span><b>{t(NAMES[who] as Id)}</b>{t(line)}</span></span>
        ))}
        <span className="gh-ds-talk-box">{t('auth:guest.h.demo.messageGeneral')}</span>
      </div>
    </>
  );
}

/**
 * The sidebar of rows, as the shell draws it from 768px: the three tabs,
 * RECENTS with the community you are in, its places nested under its row,
 * and you at the foot. `place` is the lit place, or null when a tab is lit.
 */
function Sidebar({ part, k }: { part: number; k: number }) {
  const t = useMessages('auth');
  const made = part > 0 || k >= 4;
  const place = !made ? null : part === 2 ? 'workshop' : 'app';
  const needs = part === 1 ? k >= 4 : part === 2 ? k < 3 : false;
  const row = (lit: boolean) => `gh-ds-row${lit ? ' is-lit' : ''}`;
  return (
    <div className="gh-ds-side">
      <span className={row(false)}><HomeIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navHome')}</span>
      <span className={row(!made)}><UserGroupIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navCommunities')}</span>
      <span className={row(false)}><ChatIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navMessages')}<em className="gh-ds-badge">2</em></span>
      <span className="gh-ds-side-cap">{t('auth:guest.h.demo.navRecents')}</span>
      <div className={`gh-ds-side-made${made ? ' is-on' : ''}`}>
        <span className={`${row(false)} gh-ds-comm`}><span className="gh-bc-logo" /><span className="gh-ds-comm-name">{t('auth:guest.h.demo.app')}</span></span>
        <div className="gh-ds-nest">
          <span className={row(place === 'app')}><AppWindowIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navApp')}</span>
          <span className={row(false)}><Squares2X2Icon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navHub')}</span>
          <span className={row(false)}>
            <BallotIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navNeeds')}
            <em className={`gh-ds-badge gh-ds-pop${needs ? ' is-on' : ''}`}>1</em>
          </span>
          <span className={row(place === 'workshop')}><BoardIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navWorkshop')}</span>
          <span className={row(false)}><HashIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navGeneral')}</span>
        </div>
      </div>
      <span className={`${row(false)} gh-ds-comm`}><span className="gh-ds-mark gh-ds-mark-row" />{t('auth:guest.h.demo.navHomeroom')}</span>
      <span className="gh-ds-you"><UserIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:guest.h.demo.navYou')}<SlidersIcon className="gh-ds-glyph gh-ds-you-cog" aria-hidden="true" /></span>
    </div>
  );
}

/** Whether the element is on screen and the tab is shown: a timer runs only then. */
function useInView(ref: RefObject<HTMLElement | null>): boolean {
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    let near = typeof IntersectionObserver !== 'function';
    const update = () => setInView(near && document.visibilityState !== 'hidden');
    const io = near ? null : new IntersectionObserver(([en]) => { near = en.isIntersecting; update(); }, { threshold: 0.15 });
    io?.observe(el);
    document.addEventListener('visibilitychange', update);
    update();
    return () => { io?.disconnect(); document.removeEventListener('visibilitychange', update); };
  }, [ref]);
  return inView;
}

/**
 * Keyboard focus inside a moving piece holds it (a click does not: a tab
 * pressed with the pointer plays its part). Handlers for its root.
 */
function useKeyFocus() {
  const [focus, setFocus] = useState(false);
  const onFocus = useCallback((e: FocusEvent<HTMLElement>) => {
    let visible = false;
    try { visible = (e.target as HTMLElement).matches(':focus-visible'); } catch { /* an older browser */ }
    if (visible) setFocus(true);
  }, []);
  const onBlur = useCallback((e: FocusEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false);
  }, []);
  return { focus, onFocus, onBlur };
}

/** The Pause / Play button of a moving piece (the wheel, the demo, the cards). */
export function MotionToggle({ paused, onToggle, pauseLabel, playLabel, className = '' }: {
  paused: boolean; onToggle: () => void; pauseLabel: string; playLabel: string; className?: string;
}) {
  const Icon = paused ? PlayIcon : PauseIcon;
  return (
    <button type="button" className={`gh-motion ${className}`} aria-label={paused ? playLabel : pauseLabel} onClick={onToggle} data-guest-h-motion={paused ? 'paused' : 'playing'}>
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );
}

/** From 768px: the window, its caption, and the four parts as tabs. */
function GuestDemoStage() {
  const t = useMessages('auth');
  const wrap = useRef<HTMLDivElement>(null);
  const inView = useInView(wrap);
  const { focus, onFocus, onBlur } = useKeyFocus();
  const [fit, setFit] = useState(0);
  const [part, setPart] = useState(0);
  const [k, setK] = useState(0);
  // Which time this part was started, so its tab's bar starts again.
  const [run, setRun] = useState(0);
  const [still, setStill] = useState(false);
  // Paused with its button; picked, once somebody chose a part (it then stays on it).
  const [paused, setPaused] = useState(false);
  const [picked, setPicked] = useState(false);
  // Whether it has played at all, so its bar is still until then.
  const [started, setStarted] = useState(false);
  useEffect(() => { setStill(reducedMotion()); }, []);
  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(([en]) => { const w = en.contentRect.width; if (w) setFit(w / STAGE_W); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const go = useCallback((p: number) => {
    const n = ((p % PARTS.length) + PARTS.length) % PARTS.length;
    setPart(n);
    setK(still ? PARTS[n].steps.length - 1 : 0);
    setRun((r) => r + 1);
  }, [still]);
  const choose = useCallback((p: number) => { setPicked(true); go(p); }, [go]);
  useEffect(() => { if (still) setK(PARTS[part].steps.length - 1); }, [still, part]);
  const playing = inView && !still && !paused && !focus;
  useEffect(() => { if (playing) setStarted(true); }, [playing]);
  // The steps, each after the last's time; after a part's last step, the
  // next part, unless somebody picked this one.
  const steps = PARTS[part].steps;
  const step = Math.min(k, steps.length - 1);
  const done = picked && step === steps.length - 1;
  useEffect(() => {
    if (!playing || done) return undefined;
    const id = window.setTimeout(() => {
      if (k + 1 < steps.length) setK(k + 1);
      else go(part + 1);
    }, steps[step].ms);
    return () => window.clearTimeout(id);
  }, [playing, done, part, k, step, steps, go]);
  // Part 1's app opens in a new page; every other part keeps its page while its steps play.
  const page = part === 0 && step >= 4 ? 'app' : String(part);
  return (
    <div className="gh-demo" data-guest-h-demo="" onFocus={onFocus} onBlur={onBlur}>
      <figure className="gh-demo-sky" aria-label={t('auth:guest.h.demo.label')}>
        <div ref={wrap} className="gh-demo-fit" style={{ height: fit ? Math.round(STAGE_H * fit) : undefined }}>
          <div className={`gh-ds${fit ? ' is-fit' : ''}`} data-part={part} style={{ transform: `scale(${fit || 1})` }} aria-hidden="true">
            <div className="gh-ds-hdr">
              <SidebarIcon className="gh-ds-hdr-glyph" aria-hidden="true" />
              <span className="gh-ds-hdr-word" />
              <BellIcon className="gh-ds-hdr-glyph gh-ds-hdr-bell" aria-hidden="true" />
              <span className="gh-ds-mark gh-ds-hdr-me" />
              <ChevronDownIcon className="gh-ds-hdr-caret" aria-hidden="true" />
            </div>
            <Sidebar part={part} k={step} />
            <div className="gh-ds-main">
              <div key={page} className="gh-ds-scene"><Scene part={part} k={step} /></div>
            </div>
          </div>
        </div>
        <figcaption className="gh-demo-cap">
          <span className="gh-demo-n">{step + 1}</span>
          <span key={`${part}-${step}`} className="gh-demo-words">{t(steps[step].cap)}</span>
        </figcaption>
        <div className="gh-demo-tabs">
          <button type="button" className="gh-demo-arrow" aria-label={t('auth:guest.h.demo.prev')} onClick={() => choose(part - 1)}>
            <ChevronLeftIcon className="h-3.5 w-3.5 rtl:-scale-x-100" aria-hidden="true" />
          </button>
          <div className="gh-demo-parts">
            {PARTS.map((p, i) => (
              <button key={p.label} type="button" className="gh-demo-part" aria-pressed={i === part} onClick={() => choose(i)}>
                <span className="gh-demo-bar">
                  {i === part ? (
                    <span
                      key={run}
                      className={`gh-demo-fill${started && !still ? ' is-playing' : ''}${playing ? '' : ' is-held'}`}
                      style={{ animationDuration: `${total(i)}ms` }}
                    />
                  ) : null}
                </span>
                <span>{t(p.label)}</span>
              </button>
            ))}
          </div>
          <button type="button" className="gh-demo-arrow" aria-label={t('auth:guest.h.demo.next')} onClick={() => choose(part + 1)}>
            <ChevronRightIcon className="h-3.5 w-3.5 rtl:-scale-x-100" aria-hidden="true" />
          </button>
          {still ? null : (
            <MotionToggle
              paused={paused || done}
              onToggle={() => { if (paused || done) { setPaused(false); setPicked(false); if (done) go(part + 1); } else setPaused(true); }}
              pauseLabel={t('auth:guest.h.demo.pause')}
              playLabel={t('auth:guest.h.demo.play')}
            />
          )}
        </div>
      </figure>
    </div>
  );
}

/** A phone: the four parts as cards in a row, a small screen on each, turning every 3.5s. */
function GuestDemoCards() {
  const t = useMessages('auth');
  const track = useRef<HTMLDivElement>(null);
  const inView = useInView(track);
  const { focus, onFocus, onBlur } = useKeyFocus();
  const [at, setAt] = useState(0);
  const [still, setStill] = useState(false);
  const [paused, setPaused] = useState(false);
  // Once somebody moves the cards themselves (a dot or a swipe), they stay put.
  const [picked, setPicked] = useState(false);
  useEffect(() => { setStill(reducedMotion()); }, []);
  const show = useCallback((i: number) => {
    const el = track.current;
    const card = el?.children[i] as HTMLElement | undefined;
    if (!el || !card) return;
    el.scrollTo({ left: card.offsetLeft - el.offsetLeft, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }, []);
  const playing = inView && !still && !paused && !picked && !focus;
  useEffect(() => {
    if (!playing) return undefined;
    const id = window.setTimeout(() => show((at + 1) % PARTS.length), 3500);
    return () => window.clearTimeout(id);
  }, [playing, at, show]);
  const onScroll = () => {
    const el = track.current;
    if (!el) return;
    const w = (el.children[0] as HTMLElement | undefined)?.offsetWidth || 1;
    const i = Math.round(Math.abs(el.scrollLeft) / (w + 12));
    if (i !== at) setAt(Math.max(0, Math.min(PARTS.length - 1, i)));
  };
  const held = paused || picked;
  return (
    <div className="gh-demo-phone" data-guest-h-demo-cards="" onFocus={onFocus} onBlur={onBlur}>
      <div ref={track} className="gh-dc-track" onScroll={onScroll} onPointerDown={() => setPicked(true)}>
        {PARTS.map((p, i) => (
          <figure key={p.label} className={`gh-dc gh-dc-${i + 1}`}>
            <div className="gh-dc-pane" aria-hidden="true">
              <div className="gh-dc-screen">
                <span className="gh-dc-bar"><span className="gh-ds-hdr-word" /><BellIcon className="gh-dc-bar-bell" aria-hidden="true" /><span className="gh-ds-mark gh-dc-bar-me" /></span>
                {i === 0 ? (
                  <>
                    <span className="gh-ds-mark gh-dc-mark" />
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.ask')}</b>
                    <span className="gh-ds-chip"><SparklesIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipMake')}</span>
                    <span className="gh-ds-chip"><FlagIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipFix')}</span>
                    <span className="gh-ds-chip"><ChatIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipAsk')}</span>
                    <span className="gh-dc-input"><PlusIcon className="h-3.5 w-3.5" aria-hidden="true" /><span>{t('auth:guest.h.demo.placeholderMake')}</span></span>
                  </>
                ) : i === 1 ? (
                  <>
                    <span className="gh-dc-mine">{t('auth:guest.h.demo.change')}</span>
                    <span className="gh-dc-reply"><span className="gh-ds-mark gh-ds-mark-sm" /><span><b>{t('auth:guest.h.demo.bot')}</b>{t('auth:guest.h.demo.gotIt')}</span></span>
                  </>
                ) : i === 2 ? (
                  <>
                    <small className="gh-dc-kind">{t('auth:guest.h.demo.changeNo')}<em>{t('auth:guest.h.demo.votePill', { yes: 7 })}</em></small>
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.changeTitle')}</b>
                    <span className="gh-ds-thumb"><i /><i><Confetti k={0.45} /></i></span>
                    <span className="gh-dc-band">
                      <span><b>{t('auth:guest.h.demo.yesOf', { yes: 7 })}</b><span className="gh-ds-bar"><span style={{ width: '70%' }} /></span></span>
                      <span className="gh-ds-choices is-on">
                        <span className="gh-ds-choice is-yes">{t('auth:guest.h.demo.yes')}</span>
                        <span className="gh-ds-choice is-no">{t('auth:guest.h.demo.no')}</span>
                        <span className="gh-ds-skip">{t('auth:guest.h.demo.skip')}</span>
                      </span>
                    </span>
                  </>
                ) : (
                  <>
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.appAsk')}</b>
                    <span className="gh-dc-tiles"><span className="gh-bc-lime" /><span className="gh-bc-uv is-on"><Confetti k={0.55} /></span></span>
                    <span className="gh-dc-toast"><CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.isLiveAll')}</span>
                  </>
                )}
              </div>
            </div>
            <figcaption className="gh-dc-cap"><span className="gh-demo-n">{i + 1}</span>{t(p.label)}</figcaption>
          </figure>
        ))}
      </div>
      <div className="gh-dc-dots">
        {PARTS.map((p, i) => (
          <button
            key={p.label}
            type="button"
            className="gh-dc-dot"
            aria-label={t(p.label)}
            aria-pressed={i === at}
            onClick={() => { setPicked(true); show(i); }}
          />
        ))}
        {still ? null : (
          <MotionToggle
            className="gh-dc-motion"
            paused={held}
            onToggle={() => { if (held) { setPaused(false); setPicked(false); } else setPaused(true); }}
            pauseLabel={t('auth:guest.h.demo.pause')}
            playLabel={t('auth:guest.h.demo.play')}
          />
        )}
      </div>
    </div>
  );
}

/** Both: CSS shows the one for the width (app.css, "HOW IT WORKS, THE DEMO"). */
export function GuestDemo() {
  return (
    <>
      <GuestDemoStage />
      <GuestDemoCards />
    </>
  );
}
