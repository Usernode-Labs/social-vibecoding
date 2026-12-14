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
 *   4. It goes live: the app turns dark for everyone and the members talk
 *      about it.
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
 * caption and the part's name are the words a screen reader meets. The
 * people in it are drawn, not anybody's picture.
 */
import { type CSSProperties, type FocusEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import { ChevronLeftIcon, ChevronRightIcon, PauseIcon, PlayIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { getDateLocale } from '../../lib/i18n/runtime';
import { reducedMotion } from '../../lib/reduced-motion';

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
      { cap: 'auth:guest.h.demo.cap3b', ms: 1600 },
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

/** Four drawn people (app.css .gh-face): ground, skin, hair, shirt. */
const PEOPLE = {
  maya: { bg: '#3c7bd8', skin: '#f1c7a1', hair: '#3a2418', shirt: '#ffee6f' },
  jon: { bg: '#a9cf97', skin: '#8d5a3b', hair: '#15140f', shirt: '#fffeea' },
  ari: { bg: '#f6b8cf', skin: '#f6d5b8', hair: '#c4672f', shirt: '#3c7bd8' },
  kai: { bg: '#ffee6f', skin: '#c48a62', hair: '#4a3020', shirt: '#e86a4a' },
} as const;
type Person = keyof typeof PEOPLE;
/** Their names, the catalog's. */
const NAMES: Record<Person, Id> = {
  maya: 'auth:guest.h.demo.maya',
  jon: 'auth:guest.h.demo.jon',
  ari: 'auth:guest.h.demo.ari',
  kai: 'auth:guest.h.demo.kai',
};
/** A share, as the language writes a percentage. */
const percent = (n: number) => new Intl.NumberFormat(getDateLocale() || undefined, { style: 'percent', maximumFractionDigits: 0 }).format(n / 100);
function Face({ who, className = '' }: { who: Person; className?: string }) {
  const f = PEOPLE[who];
  return <span className={`gh-face ${className}`} style={{ '--face-bg': f.bg, '--face-skin': f.skin, '--face-hair': f.hair, '--face-shirt': f.shirt } as CSSProperties} />;
}

/** "The Internet's Favorite Color", the app the demo builds: two colours face off over a leaderboard. */
function BestColor({ dark = false, picked = false, ring = false, uv = 31 }: { dark?: boolean; picked?: boolean; ring?: boolean; uv?: number }) {
  const t = useMessages('auth');
  const rows: Array<[string, Id, number]> = [
    ['#6c4bff', 'auth:guest.h.demo.uv', uv],
    ['#b8ef2a', 'auth:guest.h.demo.lime', 24],
    ['#ff6b57', 'auth:guest.h.demo.coral', 18],
    ['#1fa2ff', 'auth:guest.h.demo.ocean', 15],
  ];
  return (
    <div className={`gh-bc${dark ? ' is-dark' : ''}${ring ? ' is-ring' : ''}`}>
      <div className="gh-bc-head"><span className="gh-bc-logo" /><b>{t('auth:guest.h.demo.app')}</b></div>
      <div className="gh-bc-h">{t('auth:guest.h.demo.appAsk')}</div>
      <div className="gh-bc-sub">{t('auth:guest.h.demo.appSub')}</div>
      <div className="gh-bc-tiles">
        <span className="gh-bc-tile gh-bc-lime"><b>{t('auth:guest.h.demo.lime')}</b><i>#B8EF2A</i></span>
        <span className={`gh-bc-tile gh-bc-uv${picked ? ' is-on' : ''}`}><b>{t('auth:guest.h.demo.uv')}</b><i>#6C4BFF</i></span>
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

/** A status card: its kind in small caps, the title, a line, and five segments. */
function Status({ label, title, line, filled, live = false, className = '' }: { label: string; title: string; line: string; filled: number; live?: boolean; className?: string }) {
  return (
    <div className={`gh-ds-status ${className}`}>
      <span className={`gh-ds-status-ico${live ? ' is-live' : ''}`}>{live ? '✓' : <span className="gh-ds-spin" />}</span>
      <span className="gh-ds-status-k">{label}</span>
      <b className="gh-ds-status-t">{title}</b>
      <span className="gh-ds-status-l">{line}</span>
      <span className="gh-ds-segs">
        {[0, 1, 2, 3, 4].map((i) => <span key={i} className={i < filled ? (live ? 'is-live' : 'is-on') : ''} />)}
      </span>
    </div>
  );
}

const on = (k: number, n: number) => (k >= n ? ' is-on' : '');

/** One part's picture at step `k`. */
function Scene({ part, k }: { part: number; k: number }) {
  const t = useMessages('auth');
  if (part === 0) {
    const stage = k >= 4 ? 2 : k >= 3 ? 1 : 0;
    const status = [
      ['auth:guest.h.demo.planning', 'auth:guest.h.demo.planningLine', 1],
      ['auth:guest.h.demo.building', 'auth:guest.h.demo.buildingLine', 3],
      ['auth:guest.h.demo.live', 'auth:guest.h.demo.liveLine', 5],
    ][stage] as [Id, Id, number];
    return (
      <>
        <div className="gh-ds-card gh-ds-chat">
          <div className="gh-ds-chat-head"><span className="gh-ds-bot" /><span><b>{t('auth:guest.h.demo.bot')}</b><small>{t('auth:guest.h.demo.newChat')}</small></span></div>
          <div className={`gh-ds-ask gh-ds-out${k >= 2 ? ' is-off' : ''}`}>
            <b>{t('auth:guest.h.demo.ask')}</b>
            <span>{t('auth:guest.h.demo.askSub')}</span>
            <span className="gh-ds-chip">{t('auth:guest.h.demo.chip1')}</span>
            <span className="gh-ds-chip">{t('auth:guest.h.demo.chip2')}</span>
            <span className="gh-ds-chip">{t('auth:guest.h.demo.chip3')}</span>
          </div>
          <div className={`gh-ds-mine gh-ds-fx${on(k, 2)}`}><span>{t('auth:guest.h.demo.prompt')}</span><Face who="maya" /></div>
          <div className={`gh-ds-reply gh-ds-fx${on(k, 2)}`}><span className="gh-ds-bot gh-ds-bot-sm" /><span><b>{t('auth:guest.h.demo.bot')}</b>{t('auth:guest.h.demo.reply')}</span></div>
          <Status className={`gh-ds-fx${on(k, 2)}`} label={t(status[0])} title={t('auth:guest.h.demo.app')} line={t(status[1])} filled={status[2]} live={stage === 2} />
          <span className={`gh-ds-open gh-ds-fx${on(k, 4)}`}>{t('auth:guest.h.demo.open')} →</span>
          <div className={`gh-ds-input${k <= 1 ? ' is-focus' : ''}`}>
            <span className="gh-ds-plus">+</span>
            <span className={`gh-ds-type${k <= 1 ? ' is-on' : ''}`}>{t('auth:guest.h.demo.prompt')}</span>
            <span className="gh-ds-ph" hidden={k <= 1}>{t('auth:guest.h.demo.placeholder')}</span>
            <span className={`gh-ds-send${k === 1 ? ' is-hit' : ''}${k <= 1 ? ' is-on' : ''}`}>↑</span>
          </div>
        </div>
        <div className={`gh-ds-ghost gh-ds-fx${k === 3 ? ' is-on' : ''}`}>
          <span /><span /><span className="gh-ds-ghost-two"><span /><span /></span><span /><span />
          <b>{t('auth:guest.h.demo.makingApp')}</b>
        </div>
        <div className={`gh-ds-right gh-ds-fx${on(k, 4)}`}><BestColor /></div>
      </>
    );
  }
  if (part === 1) {
    const comment = k >= 1 && k < 4;
    return (
      <>
        <div className={`gh-ds-tool gh-ds-fx${comment ? ' is-on' : ''}`}>
          <span>💬 {t(k >= 2 ? 'auth:guest.h.demo.commentPost' : 'auth:guest.h.demo.commentBar')}</span>
        </div>
        <span className={`gh-ds-suggest${k === 0 ? ' is-hit' : ''}`}>✎ {t('auth:guest.h.demo.suggest')}</span>
        <div className="gh-ds-left"><BestColor ring={comment} /></div>
        <span className={`gh-ds-pin gh-ds-pop${on(k, 1)}`} />
        <div className={`gh-ds-card gh-ds-note gh-ds-fx${on(k, 2)}`}>
          <div className="gh-ds-note-to">{t('auth:guest.h.demo.to')} <span>{t('auth:guest.h.demo.app')}</span></div>
          <div className="gh-ds-note-say"><span className={`gh-ds-type${on(k, 2)}`}>{t('auth:guest.h.demo.change')}</span></div>
          <div className="gh-ds-note-title"><b>{t('auth:guest.h.demo.title')}</b><span className={`gh-ds-fx${on(k, 3)}`}>{t('auth:guest.h.demo.changeTitle')}</span></div>
          <span className={`gh-ds-post${on(k, 3)}`}>{t('auth:guest.h.demo.post')}</span>
        </div>
        <Status
          className={`gh-ds-status-b gh-ds-fx${on(k, 3)}`}
          label={t(k >= 4 ? 'auth:guest.h.demo.upVote' : 'auth:guest.h.demo.building')}
          title={t('auth:guest.h.demo.changeTitle')}
          line={t(k >= 4 ? 'auth:guest.h.demo.needs' : 'auth:guest.h.demo.botBuilding')}
          filled={k >= 4 ? 4 : 2}
        />
      </>
    );
  }
  if (part === 2) {
    const yes = k >= 3 ? 10 : k >= 2 ? 8 : 7;
    const voters: Array<[Person, Id | null, number]> = [
      ['maya', null, 0], ['jon', null, 0], ['ari', null, 0], ['kai', 'auth:guest.h.demo.you', 2],
    ];
    return (
      <>
        <div className="gh-ds-card gh-ds-change">
          <div className="gh-ds-change-head"><span className="gh-bc-logo" /><span><small>{t('auth:guest.h.demo.changeNo')} <em>{t(k >= 3 ? 'auth:guest.h.demo.approved' : 'auth:guest.h.demo.upVote')}</em></small><b>{t('auth:guest.h.demo.changeTitle')}</b></span></div>
          <p>{t('auth:guest.h.demo.changeDesc')}</p>
          <div className="gh-ds-ba">
            <span><small>{t('auth:guest.h.demo.before')}</small><span className="gh-ds-thumb"><i /><i /></span></span>
            <span><small className="is-after">{t('auth:guest.h.demo.after')}</small><span className="gh-ds-thumb is-dark"><i /><i /></span></span>
          </div>
          <small className="gh-ds-cap">{t('auth:guest.h.demo.checks')}</small>
          <div className="gh-ds-checks"><span>✓ {t('auth:guest.h.demo.checkBuilds')}</span><span>✓ {t('auth:guest.h.demo.checkTests')}</span><span>✓ {t('auth:guest.h.demo.checkPreview')}</span></div>
        </div>
        <div className="gh-ds-card gh-ds-vote">
          <small className="gh-ds-cap">{t('auth:guest.h.demo.upVote')}</small>
          <b className="gh-ds-vote-n">{t('auth:guest.h.demo.yesOf', { yes })}</b>
          <span className="gh-ds-vote-l">{t('auth:guest.h.demo.passes')}</span>
          <span className="gh-ds-bar"><span style={{ width: `${yes * 10}%` }} /></span>
          <span className="gh-ds-pair">
            <span className={`gh-ds-yes${k === 1 ? ' is-hit' : ''}${on(k, 2)}`}>{k >= 2 ? '✓ ' : ''}{t('auth:guest.h.demo.yes', { n: yes })}</span>
            <span className="gh-ds-no">{t('auth:guest.h.demo.no')}</span>
          </span>
          <span className={`gh-ds-approved gh-ds-fx${on(k, 3)}`}>✓ {t('auth:guest.h.demo.approved')}</span>
          <small className="gh-ds-cap">{t('auth:guest.h.demo.members')}</small>
          {voters.map(([who, name, at]) => (
            <span key={who} className="gh-ds-voter">
              <Face who={who} /><b>{t(name || NAMES[who])}</b>
              <span className={`gh-ds-vs${on(k, at)}`}><i>{t('auth:guest.h.demo.notYet')}</i><em>✓ {t('auth:guest.h.demo.voted')}</em></span>
            </span>
          ))}
        </div>
      </>
    );
  }
  const talk: Array<[Person, Id, number]> = [
    ['maya', 'auth:guest.h.demo.msg1', 2],
    ['jon', 'auth:guest.h.demo.msg2', 2],
    ['ari', 'auth:guest.h.demo.msg3', 3],
  ];
  return (
    <>
      <div className="gh-ds-left"><BestColor dark={k >= 1} picked={k >= 2} uv={k >= 3 ? 32 : 31} /></div>
      <div className={`gh-ds-card gh-ds-live gh-ds-fx${on(k, 1)}`}>
        <span className="gh-ds-live-ico">✓</span>
        <small>{t('auth:guest.h.demo.liveNow')}</small>
        <b>{t('auth:guest.h.demo.isLive')}</b>
        <span>{t('auth:guest.h.demo.votedIn')}</span>
        <span className="gh-ds-faces"><Face who="maya" /><Face who="jon" /><Face who="ari" /><Face who="kai" /></span>
      </div>
      <div className={`gh-ds-card gh-ds-talk gh-ds-fx${on(k, 2)}`}>
        <b># {t('auth:guest.h.demo.discussion')}</b>
        <small>{t('auth:guest.h.demo.app')}</small>
        {talk.map(([who, line, at]) => (
          <span key={who} className={`gh-ds-msg gh-ds-fx${on(k, at)}`}><Face who={who} /><span><b>{t(NAMES[who])}</b>{t(line)}</span></span>
        ))}
      </div>
    </>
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
  return (
    <div className="gh-demo" data-guest-h-demo="" onFocus={onFocus} onBlur={onBlur}>
      <figure className="gh-demo-sky" aria-label={t('auth:guest.h.demo.label')}>
        <div ref={wrap} className="gh-demo-fit" style={{ height: fit ? Math.round(STAGE_H * fit) : undefined }}>
          <div className={`gh-ds${fit ? ' is-fit' : ''}`} data-part={part} style={{ transform: `scale(${fit || 1})` }} aria-hidden="true">
            <div className="gh-ds-side">
              <span className="gh-ds-side-logo" />
              <span className="gh-ds-side-row">{t('auth:guest.h.demo.navHome')}</span>
              <span className="gh-ds-side-row">{t('auth:guest.h.demo.navCommunities')}</span>
              <span className={`gh-ds-side-row${part === 0 ? ' is-lit' : ''}`}>{t('auth:guest.h.demo.bot')}</span>
              <span className="gh-ds-side-row">{t('auth:guest.h.demo.navMessages')}</span>
              <span className="gh-ds-side-cap">{t('auth:guest.h.demo.navRecents')}</span>
              <span className={`gh-ds-side-row${part > 0 ? ' is-open' : ''}`}><span className="gh-bc-logo" />{t('auth:guest.h.demo.app')}</span>
              <span className={`gh-ds-side-sub${part === 1 || part === 3 ? ' is-lit' : ''}`} hidden={part === 0}>{t('auth:guest.h.demo.navApp')}</span>
              <span className={`gh-ds-side-sub${part === 2 ? ' is-lit' : ''}`} hidden={part === 0}>{t('auth:guest.h.demo.navWorkshop')}</span>
            </div>
            <div className="gh-ds-main">
              <div className="gh-ds-top">
                {part === 0 ? <b>{t('auth:guest.h.demo.bot')}</b> : <><span className="gh-bc-logo" /><b>{t('auth:guest.h.demo.app')}</b></>}
              </div>
              <div key={part} className="gh-ds-scene"><Scene part={part} k={step} /></div>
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
                {i === 0 ? (
                  <>
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.askDo')}</b>
                    <span className="gh-ds-chip">{t('auth:guest.h.demo.chip2')}</span>
                    <span className="gh-ds-chip">{t('auth:guest.h.demo.chip3')}</span>
                    <span className="gh-ds-chip">{t('auth:guest.h.demo.chip4')}</span>
                    <span className="gh-dc-input">{t('auth:guest.h.demo.placeholder')}</span>
                  </>
                ) : i === 1 ? (
                  <>
                    <span className="gh-dc-mine">{t('auth:guest.h.demo.change')}</span>
                    <span className="gh-dc-reply"><span className="gh-ds-bot gh-ds-bot-sm" /><span>{t('auth:guest.h.demo.gotIt')}</span></span>
                  </>
                ) : i === 2 ? (
                  <>
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.changeTitle')}</b>
                    <small className="gh-ds-cap">{t('auth:guest.h.demo.afterShot')}</small>
                    <span className="gh-ds-thumb is-dark"><i /><i /></span>
                    <span className="gh-dc-votes"><span className="is-yes">{t('auth:guest.h.demo.yesShort')}</span><span>{t('auth:guest.h.demo.noShort')}</span><span>{t('auth:guest.h.demo.skip')}</span></span>
                  </>
                ) : (
                  <>
                    <b className="gh-dc-ask">{t('auth:guest.h.demo.appAsk')}</b>
                    <span className="gh-dc-tiles"><span className="gh-bc-lime" /><span className="gh-bc-uv" /></span>
                    <span className="gh-dc-toast">✓ {t('auth:guest.h.demo.isLiveAll')}</span>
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
