/**
 * HOW IT WORKS, THE DEMO (the signed-out Home in version H, 8 Dec 2026;
 * ./guest-home.tsx GuestHow): Homeroom played out in a drawn window, in four
 * parts, as the Round 2 design's version H shows it.
 *
 *   1. Build an app in chat: a visitor asks Homeroom bot for "Basement Film
 *      Club", it plans it, builds it, and the app is live.
 *   2. Anyone can suggest a change: the Homeroom mark's menu, Suggest an
 *      improvement, a tap where the change goes, the words, Post; the bot
 *      builds it and it goes to a vote.
 *   3. Vote on it: the change before and after on the slider, dragged across,
 *      the visitor's Yes, approved.
 *   4. It goes live: the shortlist has a row to add a film in, for everyone;
 *      a member uses it, and the others talk about it.
 *
 * THE APP IT BUILDS (25 Dec 2026) is a film club's own site, where anyone
 * votes on Friday's film: a club with a room and a night, so somebody who
 * runs one sees their own group in it, and a choice a stranger can have an
 * opinion on too. Before it, a game about the world's best color. The change
 * is a row under its list, where anyone adds a film of their own. Every film
 * in it has Leslie Nielsen in it, which the page never says.
 *
 * ONE THING ON SCREEN AT A TIME (17 Dec 2026). The window is the shell's
 * header and one page under it, with no sidebar and no list beside the page:
 * at this size the rows were too small to read and drew the eye from what
 * the part is about. Part 1 is the chat alone; parts 2 and 4 are the app,
 * under the bar an app has (close, its tile and name, the bell and the
 * mark); part 3 is the change as Needs you shows it (../review-flow).
 *
 * EACH PART IS THE PLATFORM'S OWN WAY OF DOING IT. A pointer moves and clicks
 * where a person would. Part 2 is the real Suggest: the mark opens its menu
 * (the app's, "Feedback & info"), Suggest an improvement opens comment mode
 * (../comment-pin), where the page becomes a screenshot under its bar, a
 * click drops a pin with its box, and Post leaves it on the app as a request
 * ("#24 · Posted to …"). Part 3 is the Needs you card: its top row, the
 * title and summary, the before/after slider (../review-flow/compare.tsx:
 * After at rest, its seam dragged across to Before and back, the side with
 * less of the window turning grey, the switch at its foot), then Yes, No and
 * Skip, and the visitor's Yes.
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
import { type CSSProperties, type FocusEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import {
  ArrowUpIcon,
  BallotIcon,
  BellIcon,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisHorizontalIcon,
  FlagIcon,
  HashIcon,
  HistoryIcon,
  InfoCircleIcon,
  ListLinesIcon,
  MicrophoneIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SparklesIcon,
  StepBackIcon,
  UserGroupIcon,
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
      { cap: 'auth:guest.h.demo.film.capLive', ms: 3200 },
    ],
  },
  {
    label: 'auth:guest.h.demo.part2',
    steps: [
      { cap: 'auth:guest.h.demo.cap2a', ms: 2400 },
      { cap: 'auth:guest.h.demo.cap2menu', ms: 2000 },
      { cap: 'auth:guest.h.demo.cap2b', ms: 2600 },
      { cap: 'auth:guest.h.demo.cap2c', ms: 3200 },
      { cap: 'auth:guest.h.demo.cap2d', ms: 2800 },
      { cap: 'auth:guest.h.demo.cap2e', ms: 2800 },
    ],
  },
  {
    label: 'auth:guest.h.demo.part3',
    steps: [
      { cap: 'auth:guest.h.demo.cap3a', ms: 2200 },
      { cap: 'auth:guest.h.demo.cap3drag', ms: 3400 },
      { cap: 'auth:guest.h.demo.cap3b', ms: 2200 },
      { cap: 'auth:guest.h.demo.cap3d', ms: 2800 },
    ],
  },
  {
    label: 'auth:guest.h.demo.part4',
    steps: [
      { cap: 'auth:guest.h.demo.cap4a', ms: 1700 },
      { cap: 'auth:guest.h.demo.cap4b', ms: 3000 },
      { cap: 'auth:guest.h.demo.cap4c', ms: 2600 },
      { cap: 'auth:guest.h.demo.film.capLast', ms: 3200 },
    ],
  },
];
const total = (p: number) => PARTS[p].steps.reduce((n, s) => n + s.ms, 0);

/** The stage's own size, scaled to the column. */
const STAGE_W = 960;
const STAGE_H = 540;

/**
 * The pointer, in the stage's own points, at each step of each part: where
 * it goes (it glides there), whether it clicks once it is there (`at`, the
 * seconds into the step), and whether it drags the slider's seam. Null: not
 * on screen. The points are those of the targets as app.css draws them.
 */
type Aim = { x: number; y: number; at?: number; drag?: boolean } | null;
const AIMS: ReadonlyArray<ReadonlyArray<Aim>> = [
  [{ x: 680, y: 326 }, { x: 680, y: 326, at: 0.15 }, null, null, null],
  [{ x: 921, y: 23, at: 1 }, { x: 800, y: 121, at: 0.95 }, { x: 492, y: 485, at: 1.3 }, { x: 838, y: 473, at: 2.6 }, { x: 855, y: 29, at: 2.2 }, null],
  [{ x: 226, y: 302 }, { x: 226, y: 302, drag: true }, { x: 372, y: 489, at: 0.9 }, null],
  [{ x: 440, y: 330 }, { x: 330, y: 476, at: 0.9 }, null, null],
];

/**
 * The people in it (app.css .gh-av), and the face each wears: a brand
 * portrait on its ground, a photograph, or the initial of its name. `you`
 * is the visitor.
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
 * The two films facing off: a jet out of the sun, and a saucer under a
 * ringed planet. The pictures are drawings of their own (public/
 * illustrations/demo), not glyphs and not either film's own poster.
 */
const FILMS = {
  a: { name: 'auth:guest.h.demo.film.a', year: 1980, art: '/illustrations/demo/film-airplane.svg' },
  b: { name: 'auth:guest.h.demo.film.b', year: 1956, art: '/illustrations/demo/film-forbidden-planet.svg' },
} as const;
function Poster({ film }: { film: keyof typeof FILMS }) {
  return <img className="gh-art" src={FILMS[film].art} alt="" loading="lazy" decoding="async" draggable={false} />;
}

/** A film to vote for: its picture, its title and year. */
function Film({ film }: { film: keyof typeof FILMS }) {
  const t = useMessages('auth');
  return (
    <span className={`gh-bc-tile gh-bc-${film}`}>
      <Poster film={film} />
      <b>{t(FILMS[film].name)}</b>
      <i>{FILMS[film].year}</i>
    </span>
  );
}

/**
 * The shortlist: each film, its colour, and its share of the votes before
 * and after a member adds one of their own (the last).
 */
const SHORTLIST: ReadonlyArray<{ name: Id; c: string; share: number; then: number }> = [
  { name: 'auth:guest.h.demo.film.a', c: '#ffd23f', share: 38, then: 35 },
  { name: 'auth:guest.h.demo.film.b', c: '#f6b8cf', share: 27, then: 24 },
  { name: 'auth:guest.h.demo.film.c', c: '#3090e1', share: 21, then: 19 },
  { name: 'auth:guest.h.demo.film.d', c: '#a9cf97', share: 14, then: 13 },
  { name: 'auth:guest.h.demo.film.e', c: '#37477b', share: 0, then: 9 },
];
function Row({ at, added = false }: { at: number; added?: boolean }) {
  const t = useMessages('auth');
  const { name, c, share, then } = SHORTLIST[at];
  const pct = added ? then : share;
  return (
    <span className={`gh-bc-row${share ? '' : ' is-new'}`}>
      <span className="gh-bc-dot" style={{ '--c': c } as CSSProperties} />
      <span className="gh-bc-n">{t(name)}</span>
      <span className="gh-bc-track"><span style={{ width: `${pct * 2.5}%`, '--c': c } as CSSProperties} /></span>
      <span className="gh-bc-p">{percent(pct)}</span>
    </span>
  );
}

/** What the change adds: a row under the list to add a film in; `typing` writes one into it. */
function AddRow({ typing = false }: { typing?: boolean }) {
  const t = useMessages('auth');
  return (
    <span className={`gh-bc-add${typing ? ' is-typing' : ''}`}>
      <span className="gh-bc-add-ph"><PlusIcon className="gh-bc-add-plus" aria-hidden="true" />{t('auth:guest.h.demo.film.add')}</span>
      {typing ? <span className="gh-bc-add-say">{t('auth:guest.h.demo.film.e')}</span> : null}
    </span>
  );
}

/**
 * "Basement Film Club", the app the demo builds, as its own page: two films
 * face off over the shortlist, and beside them (`meet`) when and where the
 * club meets. `spot` marks the empty place under the list where a comment
 * was left (part 2); `add` is the row the change puts there, and `added` the
 * list with a member's own film in it (part 4).
 */
function FilmClub({ spot = false, add, added = false, meet = true }: {
  spot?: boolean; add?: 'open' | 'typing'; added?: boolean; meet?: boolean;
}) {
  const t = useMessages('auth');
  return (
    <div className="gh-bc">
      <div className="gh-bc-head"><span className="gh-bc-logo" /><b>{t('auth:guest.h.demo.film.app')}</b></div>
      <div className="gh-bc-h">{t('auth:guest.h.demo.film.ask')}</div>
      <div className="gh-bc-sub">{t('auth:guest.h.demo.film.sub')}</div>
      <div className="gh-bc-tiles">
        <Film film="a" />
        <Film film="b" />
        <span className="gh-bc-vs">{t('auth:guest.h.demo.vs')}</span>
      </div>
      <div className="gh-bc-lb"><b>{t('auth:guest.h.demo.film.board')}</b><span>{t('auth:guest.h.demo.film.boardSide')}</span></div>
      {SHORTLIST.slice(0, added ? 5 : 4).map((f, i) => <Row key={f.name} at={i} added={added} />)}
      {spot ? <span className="gh-bc-spot" /> : null}
      {add ? <AddRow typing={add === 'typing'} /> : null}
      {meet ? (
        <div className="gh-bc-meet">
          <small>{t('auth:guest.h.demo.film.next')}</small>
          <b>{t('auth:guest.h.demo.film.when')}</b>
          <span>{t('auth:guest.h.demo.film.where')}</span>
          <span className="gh-ds-faces"><Face who="maya" /><Face who="jon" /><Face who="zoe" /><Face who="ari" /><i>{t('auth:guest.h.demo.film.coming')}</i></span>
          <span className="gh-bc-meet-note">{t('auth:guest.h.demo.film.note')}</span>
        </div>
      ) : null}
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

const on = (k: number, n: number) => (k >= n ? ' is-on' : '');

/**
 * The header bar. On the platform's own pages it carries the wordmark; in an
 * app, the bar is the app's: close, its tile and its name. Then the bell and
 * the mark, whose ⌄ opens the menu.
 */
function Header({ inApp, mark }: { inApp: boolean; mark: '' | 'hit' | 'open' }) {
  const t = useMessages('auth');
  return (
    <div className="gh-ds-hdr">
      {inApp ? (
        <>
          <XIcon className="gh-ds-hdr-glyph" aria-hidden="true" />
          <span className="gh-bc-logo gh-ds-hdr-tile" />
          <b className="gh-ds-hdr-name">{t('auth:guest.h.demo.film.app')}</b>
        </>
      ) : <span className="gh-ds-hdr-word" />}
      <BellIcon className="gh-ds-hdr-glyph gh-ds-hdr-bell" aria-hidden="true" />
      <span className={`gh-ds-hdr-markbtn${mark ? ` is-${mark}` : ''}`}>
        <span className="gh-ds-mark gh-ds-hdr-me" />
        <ChevronDownIcon className="gh-ds-hdr-caret" aria-hidden="true" />
      </span>
    </div>
  );
}

/** One part's page, at step `k`, under the header. */
function Scene({ part, k }: { part: number; k: number }) {
  const t = useMessages('auth');
  const app = t('auth:guest.h.demo.film.app');
  if (part === 0) {
    if (k >= 4) {
      // The app it made, open on its own page.
      return (
        <>
          <div className="gh-ds-page"><FilmClub /></div>
          <span className="gh-ds-toast"><CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.liveLine')}</span>
        </>
      );
    }
    const stage = k >= 3 ? 1 : 0;
    return (
      <div className="gh-ds-chat">
        <div className={`gh-ds-start gh-ds-out${k >= 2 ? ' is-off' : ''}`}>
          <span className="gh-ds-mark gh-ds-mark-lg" />
          <b>{t('auth:guest.h.demo.ask')}</b>
          <span className="gh-ds-pickers">
            <span className="gh-ds-picker">{t('auth:guest.h.demo.aboutNew')}<ChevronDownIcon className="gh-ds-caret" aria-hidden="true" /></span>
            <span className="gh-ds-picker">{t('auth:guest.h.demo.agentBot')}<ChevronDownIcon className="gh-ds-caret" aria-hidden="true" /></span>
          </span>
          <Composer text={t('auth:guest.h.demo.film.prompt')} placeholder={t('auth:guest.h.demo.placeholderMake')} typing={k <= 1} on={k <= 1} hit={k === 1} />
          <span className="gh-ds-chips">
            <span className="gh-ds-chip"><SparklesIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipMake')}</span>
            <span className="gh-ds-chip"><FlagIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipFix')}</span>
            <span className="gh-ds-chip"><ChatIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.chipAsk')}</span>
          </span>
        </div>
        <div className={`gh-ds-thread gh-ds-fx${on(k, 2)}`}>
          <div className="gh-ds-thread-head"><b>{t('auth:guest.h.demo.film.prompt')}</b><EllipsisHorizontalIcon className="h-4 w-4" aria-hidden="true" /></div>
          <div className="gh-ds-col">
            <div className="gh-ds-mine"><span>{t('auth:guest.h.demo.film.prompt')}</span></div>
            <div className={`gh-ds-reply gh-ds-fx${on(k, 2)}`}><span className="gh-ds-mark gh-ds-mark-sm" /><span><b>{t('auth:guest.h.demo.bot')}</b>{t('auth:guest.h.demo.film.reply')}</span></div>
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
      </div>
    );
  }
  if (part === 1) {
    return (
      <>
        <div className="gh-ds-page"><FilmClub spot={k >= 2 && k < 5} /></div>
        <WorkCard
          className={`gh-ds-work-float gh-ds-fx${on(k, 5)}`}
          state="vote"
          title={t('auth:guest.h.demo.film.changeTitle')}
          line={t('auth:guest.h.demo.needs')}
          fill={70}
        />
      </>
    );
  }
  if (part === 2) {
    // The change as Needs you shows it: one card, its slider, the vote.
    const voted = k >= 2;
    return (
      <div className="gh-ds-ny-wrap">
        <div className="gh-ds-ny">
          <div className="gh-ds-ny-top">
            <span className="gh-ds-round"><ChevronLeftIcon className="h-4 w-4" aria-hidden="true" /></span>
            <span className="gh-ds-ny-where">
              <span className="gh-bc-logo" />
              <b>{app}</b>
              <span>{'· '}{t('auth:guest.h.demo.nyPos', { n: 1, total: 1 })}</span>
            </span>
            <span className="gh-ds-round"><ChevronDownIcon className="h-4 w-4" aria-hidden="true" /></span>
          </div>
          <b className="gh-ds-ny-title">{t('auth:guest.h.demo.film.changeTitle')}</b>
          <p className="gh-ds-ny-sum">{t('auth:guest.h.demo.film.changeDesc')}</p>
          <Compare drag={k >= 1} />
          <div className={`gh-ds-ny-vote${voted ? ' is-voted' : ''}`}>
            <span className="gh-ds-round gh-ds-ny-prev"><StepBackIcon className="h-4 w-4" aria-hidden="true" /></span>
            <span className="gh-ds-ny-yes"><CheckIcon className="gh-ds-ny-tick" aria-hidden="true" />{t('auth:guest.h.demo.yes')}</span>
            <span className="gh-ds-ny-no">{t('auth:guest.h.demo.no')}</span>
            <span className="gh-ds-ny-morph"><span>{t('auth:guest.h.demo.skip')}</span><span>{t('auth:guest.h.demo.done')}</span></span>
          </div>
        </div>
        <div className={`gh-ds-ny-passed gh-ds-fx${on(k, 3)}`}>
          <span className="gh-ds-ny-passed-ico"><CheckIcon className="h-4 w-4" aria-hidden="true" /></span>
          <span className="gh-ds-ny-passed-words">
            <b>{t('auth:guest.h.demo.approved')}<i>·</i>{t('auth:guest.h.demo.yesOf', { yes: 6 })}</b>
            <span>{t('auth:guest.h.demo.approvedLine')}</span>
          </span>
          <span className="gh-ds-faces"><Face who="maya" /><Face who="jon" /><Face who="zoe" /><Face who="ari" /><Face who="kai" /><Face who="you" /></span>
        </div>
      </div>
    );
  }
  const talk: Array<[Person, Id, number]> = [
    ['maya', 'auth:guest.h.demo.film.msg1', 2],
    ['kai', 'auth:guest.h.demo.film.msg2', 3],
    ['jon', 'auth:guest.h.demo.film.msg3', 3],
  ];
  return (
    <>
      <div className="gh-ds-page"><FilmClub add={k === 0 ? undefined : k === 1 ? 'typing' : 'open'} added={k >= 2} meet={false} /></div>
      <div className={`gh-ds-card gh-ds-live gh-ds-fx${on(k, 1)}`}>
        <span className="gh-ds-live-ico"><CheckIcon className="h-4 w-4" aria-hidden="true" /></span>
        <small>{t('auth:guest.h.demo.liveNow')}</small>
        <b>{t('auth:guest.h.demo.film.changeTitle')}</b>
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
 * The change's picture, as the before/after slider draws it: After at rest,
 * each side named by its pill on the strip across the top, the switch on the
 * strip at its foot, the seam between. `drag` plays the seam across to
 * Before and back (app.css gh-rf-*).
 */
function Compare({ drag = false, className = '' }: { drag?: boolean; className?: string }) {
  const t = useMessages('auth');
  // The picture is framed on what changed, as the slider frames a shot: the
  // shortlist, and the row under it.
  const screen = (after: boolean) => (
    <span className="gh-rf-screen">
      <span className="gh-bc-list">
        <Row at={0} /><Row at={1} /><Row at={2} /><Row at={3} />
        {after ? <AddRow /> : null}
      </span>
    </span>
  );
  return (
    <div className={`gh-rf${drag ? ' is-drag' : ''} ${className}`}>
      <div className="gh-rf-side gh-rf-after">
        <span className="gh-rf-cap"><span className="gh-rf-pill">{t('auth:guest.h.demo.after')}</span></span>
        {screen(true)}
      </div>
      <div className="gh-rf-side gh-rf-before">
        <span className="gh-rf-cap"><span className="gh-rf-pill">{t('auth:guest.h.demo.before')}</span></span>
        {screen(false)}
      </div>
      <span className="gh-rf-foot" />
      <span className="gh-rf-seam" />
      <span className="gh-rf-switch">
        <HistoryIcon className="gh-rf-mark gh-rf-mark-before" aria-hidden="true" />
        <SparklesIcon className="gh-rf-mark gh-rf-mark-after" aria-hidden="true" />
        <span className="gh-rf-knob"><HistoryIcon className="gh-rf-knob-before" aria-hidden="true" /><SparklesIcon className="gh-rf-knob-after" aria-hidden="true" /></span>
      </span>
    </div>
  );
}

/**
 * What lies over the window in part 2 (../comment-pin): the mark's menu,
 * then comment mode's bar, the pin and its box, and what Post leaves.
 */
function SuggestLayer({ k }: { k: number }) {
  const t = useMessages('auth');
  const app = t('auth:guest.h.demo.film.app');
  const mode = k >= 2 && k < 5;
  const posted = k >= 4;
  return (
    <>
      <div className={`gh-ds-menu${k <= 1 ? ' is-on' : ''}${k === 0 ? ' is-later' : ''}`}>
        <div className="gh-ds-menu-head">
          <span><b>{t('auth:landing.appMenu.title')}</b><small>{app}</small></span>
          <XIcon className="gh-ds-menu-x" aria-hidden="true" />
        </div>
        <span className="gh-ds-menu-suggest">{t('auth:landing.appMenu.suggest')}</span>
        <span className="gh-ds-menu-rows">
          <span><UserGroupIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:landing.appMenu.community')}<ChevronRightIcon className="gh-ds-menu-go" aria-hidden="true" /></span>
          <span><InfoCircleIcon className="gh-ds-glyph" aria-hidden="true" />{t('auth:landing.appMenu.about', { app })}<ChevronRightIcon className="gh-ds-menu-go" aria-hidden="true" /></span>
        </span>
      </div>
      <div className={`gh-cm-bar${mode ? ' is-on' : ''}`}>
        <span className="gh-cm-shot">{t('auth:guest.h.demo.cmShot')}</span>
        <span className="gh-cm-hint">
          <ChatIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {posted ? (
            <>
              <span className="gh-cm-count">{t('auth:guest.h.demo.cmPosted', { count: 1 })}</span>
              {t('auth:guest.h.demo.cmAnother')}
            </>
          ) : t(k >= 3 ? 'auth:guest.h.demo.commentPost' : 'auth:guest.h.demo.commentBar')}
        </span>
        <span className="gh-cm-modes">
          <span><ListLinesIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.cmForm')}</span>
          <span className="is-on"><ChatIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.cmComment')}</span>
        </span>
        <span className="gh-cm-done">{t('auth:guest.h.demo.cmDone')}<kbd>{t('auth:guest.h.demo.cmEsc')}</kbd></span>
      </div>
      <span className={`gh-cm-handles${mode ? ' is-on' : ''}`}><i /><i /><i /><i /></span>
      {k >= 2 && k < 5 ? (
        <span className={`gh-cm-pin${posted ? ' is-posted' : ''}`}>{posted ? <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" /> : null}</span>
      ) : null}
      {k === 2 || k === 3 ? (
        <div className="gh-cm-box">
          <div className="gh-cm-box-title">
            <b>{t('auth:guest.h.demo.title')}</b>
            <span>{t(k >= 3 ? 'auth:guest.h.demo.cmTitleNamed' : 'auth:guest.h.demo.cmTitleHint')}</span>
            <XIcon className="gh-cm-box-x" aria-hidden="true" />
          </div>
          <div className="gh-cm-box-say">
            <span className={`gh-ds-type${k >= 3 ? ' is-on' : ''}`}>{t('auth:guest.h.demo.film.change')}</span>
            {k < 3 ? <span className="gh-cm-box-ph">{t('auth:guest.h.demo.cmAsk')}</span> : null}
          </div>
          <div className="gh-cm-box-foot">
            <span className="gh-cm-clip"><PaperclipIcon className="h-3.5 w-3.5" aria-hidden="true" /></span>
            <span className="gh-cm-to">{t('auth:guest.h.demo.cmTo', { app })}</span>
            <span className={`gh-cm-post${k >= 3 ? ' is-on' : ''}`}>{t('auth:guest.h.demo.post')}</span>
          </div>
        </div>
      ) : null}
      {posted && k < 5 ? (
        <>
          <div className="gh-cm-sent">
            <div className="gh-cm-sent-head">
              <span className="gh-cm-sent-pin"><CheckIcon className="h-3 w-3" aria-hidden="true" /></span>
              <b>{t('auth:guest.h.demo.cmPlace', { number: 24, app })}</b>
              <XIcon className="gh-cm-box-x" aria-hidden="true" />
            </div>
            <p>{t('auth:guest.h.demo.film.changeTitle')}</p>
            <div className="gh-cm-sent-foot"><span>{t('auth:guest.h.demo.cmAnother')}</span><span className="gh-cm-open">{t('auth:guest.h.demo.cmOpen')}</span></div>
          </div>
          <span className="gh-cm-toast">{t('auth:guest.h.demo.cmToast', { app })}</span>
        </>
      ) : null}
    </>
  );
}

/** The pointer: where it is, and the ring of a click `at` seconds into the step. */
function Pointer({ aim }: { aim: Aim }) {
  if (!aim) return <span className="gh-ds-ptr is-off" />;
  return (
    <span
      className={`gh-ds-ptr${aim.drag ? ' is-drag' : ''}`}
      style={{ left: aim.x, top: aim.y } as CSSProperties}
    >
      <i />
      {aim.at != null ? <b key={`${aim.x},${aim.y},${aim.at}`} style={{ animationDelay: `${aim.at}s` }} /> : null}
    </span>
  );
}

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
  const inApp = (part === 0 && step >= 4) || part === 1 || part === 3;
  const mark = part === 1 && step <= 1 ? (step === 0 ? 'hit' : 'open') : '';
  // Comment mode (part 2): the window becomes the screenshot under its bar.
  const shot = part === 1 && step >= 2 && step < 5;
  return (
    <div className="gh-demo" data-guest-h-demo="" onFocus={onFocus} onBlur={onBlur}>
      <figure className="gh-demo-sky" aria-label={t('auth:guest.h.demo.label')}>
        <div ref={wrap} className="gh-demo-fit" style={{ height: fit ? Math.round(STAGE_H * fit) : undefined }}>
          <div className={`gh-ds${fit ? ' is-fit' : ''}`} data-part={part} style={{ transform: `scale(${fit || 1})` }} aria-hidden="true">
            <span className={`gh-cm-ground${shot ? ' is-on' : ''}`} />
            <div className={`gh-ds-win${shot ? ' is-shot' : ''}`}>
              <Header inApp={inApp} mark={mark} />
              <div className="gh-ds-main">
                <div key={page} className="gh-ds-scene"><Scene part={part} k={step} /></div>
              </div>
            </div>
            {part === 1 ? <SuggestLayer k={step} /> : null}
            {still ? null : <Pointer key={part} aim={AIMS[part][step]} />}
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
  const app = t('auth:guest.h.demo.film.app');
  return (
    <div className="gh-demo-phone" data-guest-h-demo-cards="" onFocus={onFocus} onBlur={onBlur}>
      <div ref={track} className="gh-dc-track" onScroll={onScroll} onPointerDown={() => setPicked(true)}>
        {PARTS.map((p, i) => (
          <figure key={p.label} className={`gh-dc gh-dc-${i + 1}`}>
            <div className="gh-dc-pane" aria-hidden="true">
              <div className="gh-dc-screen">
                <span className="gh-dc-bar">
                  {i === 1 || i === 3 ? <><span className="gh-bc-logo gh-dc-bar-tile" /><b className="gh-dc-bar-name">{app}</b></> : <span className="gh-ds-hdr-word" />}
                  <BellIcon className="gh-dc-bar-bell" aria-hidden="true" /><span className="gh-ds-mark gh-dc-bar-me" />
                </span>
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
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.film.ask')}</b>
                    <span className="gh-dc-tiles"><span className="gh-bc-a"><Poster film="a" /></span><span className="gh-bc-b"><Poster film="b" /></span></span>
                    <span className="gh-bc-list"><Row at={3} /><span className="gh-bc-spot"><span className="gh-cm-pin" /></span></span>
                    <span className="gh-dc-box">
                      <span>{t('auth:guest.h.demo.film.change')}</span>
                      <span className="gh-cm-box-foot"><span className="gh-cm-to">{t('auth:guest.h.demo.cmTo', { app })}</span><span className="gh-cm-post is-on">{t('auth:guest.h.demo.post')}</span></span>
                    </span>
                  </>
                ) : i === 2 ? (
                  <>
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.film.changeTitle')}</b>
                    <Compare className="gh-rf-half" />
                    <span className="gh-ds-ny-vote gh-dc-vote">
                      <span className="gh-ds-ny-yes">{t('auth:guest.h.demo.yes')}</span>
                      <span className="gh-ds-ny-no">{t('auth:guest.h.demo.no')}</span>
                      <span className="gh-ds-ny-morph"><span>{t('auth:guest.h.demo.skip')}</span></span>
                    </span>
                  </>
                ) : (
                  <>
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.film.ask')}</b>
                    <span className="gh-dc-tiles"><span className="gh-bc-a"><Poster film="a" /></span><span className="gh-bc-b"><Poster film="b" /></span></span>
                    <span className="gh-bc-list"><Row at={3} added /><Row at={4} added /><AddRow /></span>
                    <span className="gh-dc-toast"><CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />{t('auth:guest.h.demo.film.isLiveAll')}</span>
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
