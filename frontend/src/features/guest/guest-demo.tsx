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
 * It starts when it comes into view. Under reduced motion nothing plays on
 * its own: each part shows its last step, and the tabs, arrows, dots and a
 * swipe still move between them. The window is a picture (aria-hidden); the
 * caption and the part's name are the words a screen reader meets. The
 * people in it are drawn, not anybody's picture.
 */
import { type CSSProperties, type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import { ChevronLeftIcon, ChevronRightIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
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
function Face({ who, className = '' }: { who: Person; className?: string }) {
  const f = PEOPLE[who];
  return <span className={`gh-face ${className}`} style={{ '--face-bg': f.bg, '--face-skin': f.skin, '--face-hair': f.hair, '--face-shirt': f.shirt } as CSSProperties} />;
}

/** "The Best Color", the app the demo builds: two colours face off over a leaderboard. */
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
        <span className="gh-bc-vs">VS</span>
      </div>
      <div className="gh-bc-lb"><b>{t('auth:guest.h.demo.board')}</b><span>{t('auth:guest.h.demo.today')}</span></div>
      {rows.map(([c, name, pct]) => (
        <div key={c} className="gh-bc-row">
          <span className="gh-bc-dot" style={{ '--c': c } as CSSProperties} />
          <span className="gh-bc-n">{t(name)}</span>
          <span className="gh-bc-track"><span style={{ width: `${pct * 2.5}%`, '--c': c } as CSSProperties} /></span>
          <span className="gh-bc-p">{pct}%</span>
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
              <Face who={who} /><b>{name ? t(name) : who}</b>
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
          <span key={who} className={`gh-ds-msg gh-ds-fx${on(k, at)}`}><Face who={who} /><span><b>{who}</b>{t(line)}</span></span>
        ))}
      </div>
    </>
  );
}

/** Starts once the element comes into view, then stays started. */
function useSeen(ref: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return undefined;
    if (typeof IntersectionObserver !== 'function') { setSeen(true); return undefined; }
    const io = new IntersectionObserver(([en]) => { if (en.isIntersecting) { setSeen(true); io.disconnect(); } }, { threshold: 0.15 });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

/** From 768px: the window, its caption, and the four parts as tabs. */
function GuestDemoStage() {
  const t = useMessages('auth');
  const wrap = useRef<HTMLDivElement>(null);
  const seen = useSeen(wrap);
  const [fit, setFit] = useState(0);
  const [part, setPart] = useState(0);
  const [k, setK] = useState(0);
  // Which time this part was started, so its tab's bar starts again.
  const [run, setRun] = useState(0);
  const [still, setStill] = useState(false);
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
  useEffect(() => { if (still) setK(PARTS[part].steps.length - 1); }, [still, part]);
  // The steps, each after the last's time; after a part's last step, the next part.
  useEffect(() => {
    if (!seen || still) return undefined;
    const steps = PARTS[part].steps;
    const id = window.setTimeout(() => {
      if (k + 1 < steps.length) setK(k + 1);
      else go(part + 1);
    }, steps[Math.min(k, steps.length - 1)].ms);
    return () => window.clearTimeout(id);
  }, [seen, still, part, k, go]);
  const steps = PARTS[part].steps;
  const step = Math.min(k, steps.length - 1);
  return (
    <div className="gh-demo" data-guest-h-demo="">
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
      </figure>
      <div className="gh-demo-tabs">
        <button type="button" className="gh-demo-arrow" aria-label={t('auth:guest.h.demo.prev')} onClick={() => go(part - 1)}>
          <ChevronLeftIcon className="h-3.5 w-3.5 rtl:-scale-x-100" aria-hidden="true" />
        </button>
        <div className="gh-demo-parts">
          {PARTS.map((p, i) => (
            <button key={p.label} type="button" className="gh-demo-part" aria-pressed={i === part} onClick={() => go(i)}>
              <span className="gh-demo-bar">
                {i === part ? <span key={run} className={`gh-demo-fill${seen && !still ? ' is-playing' : ''}`} style={{ animationDuration: `${total(i)}ms` }} /> : null}
              </span>
              <span>{t(p.label)}</span>
            </button>
          ))}
        </div>
        <button type="button" className="gh-demo-arrow" aria-label={t('auth:guest.h.demo.next')} onClick={() => go(part + 1)}>
          <ChevronRightIcon className="h-3.5 w-3.5 rtl:-scale-x-100" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** A phone: the four parts as cards in a row, a small screen on each, turning every 3.5s. */
function GuestDemoCards() {
  const t = useMessages('auth');
  const track = useRef<HTMLDivElement>(null);
  const seen = useSeen(track);
  const [at, setAt] = useState(0);
  const [round, setRound] = useState(0);
  const show = useCallback((i: number) => {
    const el = track.current;
    const card = el?.children[i] as HTMLElement | undefined;
    if (!el || !card) return;
    el.scrollTo({ left: card.offsetLeft - el.offsetLeft, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }, []);
  useEffect(() => {
    if (!seen || reducedMotion()) return undefined;
    const id = window.setInterval(() => show((at + 1) % PARTS.length), 3500);
    return () => window.clearInterval(id);
  }, [seen, at, round, show]);
  const onScroll = () => {
    const el = track.current;
    if (!el) return;
    const w = (el.children[0] as HTMLElement | undefined)?.offsetWidth || 1;
    const i = Math.round(Math.abs(el.scrollLeft) / (w + 12));
    if (i !== at) setAt(Math.max(0, Math.min(PARTS.length - 1, i)));
  };
  return (
    <div className="gh-demo-phone" data-guest-h-demo-cards="">
      <div ref={track} className="gh-dc-track" onScroll={onScroll}>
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
            onClick={() => { show(i); setRound((r) => r + 1); }}
          />
        ))}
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
