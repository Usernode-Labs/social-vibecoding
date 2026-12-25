/**
 * THE APP THE HOW IT WORKS DEMO BUILDS (./guest-demo.tsx): what each example
 * says, how its two choices look, and what the change people vote in adds.
 *
 * EXPLORATION (Dec 2026): three examples, so the group can compare them. Each
 * plays the same four parts on the same screen, two choices over a list, so
 * the pointer's targets and the part's times hold for all of them.
 *
 *   * film: a film club's own site. Anyone votes on Friday's film, and
 *     voting gets a ticket. A club with a room and a night, whose page a
 *     stranger can still have an opinion on.
 *   * run: a run club's own site. Anyone votes on Sunday's route, and the
 *     map marks the coffee stop. Nearer an organizer's own page.
 *   * color: the game the demo has built since version H.
 *
 * One of them stays; the others, their words and their styles go with the
 * choice.
 */
import { type CSSProperties, type ReactNode, createContext, useContext } from 'react';

import { CupIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';

/** A message id of the auth namespace (each one a whole literal, for the language inventory). */
type Id = string;

/** One of the two choices: its name, the small line under it, and its picture. */
interface Choice { name: Id; meta: Id | null; code?: string; art: ReactNode }

export interface DemoExample {
  key: 'film' | 'run' | 'color';
  app: Id;
  prompt: Id;
  reply: Id;
  ask: Id;
  sub: Id;
  /** The first choice, and the second: the one the demo comments on and picks. */
  a: Choice;
  b: Choice;
  board: Id;
  boardSide: Id;
  rows: ReadonlyArray<[color: string, name: Id, percent: number]>;
  /** When and where the club meets, beside the choices. A game has none. */
  meet: { label: Id; when: Id; where: Id; count: Id; note: Id } | null;
  /** The change: the words of the comment, its title and what it does. */
  change: Id;
  changeTitle: Id;
  changeDesc: Id;
  /** What the change adds to the choice picked. */
  after: ReactNode;
  isLive: Id;
  isLiveAll: Id;
  talk: readonly [Id, Id, Id];
  /** The captions that name the app or what people do in it. */
  capLive: Id;
  capLast: Id;
}

/**
 * A choice's picture: Metropolis's tower and its light, the count's shadow
 * over the moon, a route on its map. Each is a drawing of its own
 * (public/illustrations/demo), not a glyph.
 */
function Art({ of }: { of: 'film-metropolis' | 'film-nosferatu' | 'run-hill-park' | 'run-river-loop' }) {
  return <img className="gh-art" src={`/illustrations/demo/${of}.svg`} alt="" aria-hidden="true" />;
}

/** What voting for a film gets you: the night, the time and the place. */
function Ticket() {
  const t = useMessages('auth');
  return (
    <span className="gh-tk">
      <img src="/illustrations/demo/film-ticket.svg" alt="" aria-hidden="true" />
      <span className="gh-tk-words">
        <b>{t('auth:guest.h.demo.film.ticket')}</b>
        <span>{t('auth:guest.h.demo.film.b')}</span>
        <span>{t('auth:guest.h.demo.film.when')}</span>
      </span>
      <span className="gh-tk-no">{t('auth:guest.h.demo.film.ticketNo', { number: 213 })}</span>
    </span>
  );
}

/** Where a run ends up: the café on the map. */
function CoffeeStop() {
  const t = useMessages('auth');
  return (
    <span className="gh-cs">
      <span className="gh-cs-pin"><CupIcon aria-hidden="true" /></span>
      <b>{t('auth:guest.h.demo.run.stop')}</b>
    </span>
  );
}

/**
 * Confetti, in the color game's four colours, burst from the middle of the
 * tile picked (app.css .gh-cf). Each piece is where it lands, in percent of
 * that tile (most land outside it), and its turn. --k, set where it is drawn,
 * keeps the burst nearer the middle.
 */
const PIECES: ReadonlyArray<[number, number, number]> = [
  [-22, -18, 30], [-6, -44, -40], [10, -62, 75], [26, -34, -15], [40, -70, 120], [54, -46, -70],
  [68, -64, 20], [82, -36, 95], [96, -58, -55], [110, -22, 40], [-26, 24, -80], [-18, 62, 15],
  [112, 18, -30], [108, 58, 70], [22, 24, 50], [72, 30, -100], [40, 70, 10], [88, 84, -45],
  [-4, 96, 85], [60, -14, -20], [30, -8, 140], [100, -84, 25],
];
function Confetti() {
  return (
    <span className="gh-cf">
      {PIECES.map(([x, y, r]) => <i key={`${x},${y}`} style={{ '--x': x, '--y': y, '--r': `${r}deg` } as CSSProperties} />)}
    </span>
  );
}

export const EXAMPLES: Record<DemoExample['key'], DemoExample> = {
  film: {
    key: 'film',
    app: 'auth:guest.h.demo.film.app',
    prompt: 'auth:guest.h.demo.film.prompt',
    reply: 'auth:guest.h.demo.film.reply',
    ask: 'auth:guest.h.demo.film.ask',
    sub: 'auth:guest.h.demo.film.sub',
    a: { name: 'auth:guest.h.demo.film.a', meta: null, code: '1927', art: <Art of="film-metropolis" /> },
    b: { name: 'auth:guest.h.demo.film.b', meta: null, code: '1922', art: <Art of="film-nosferatu" /> },
    board: 'auth:guest.h.demo.film.board',
    boardSide: 'auth:guest.h.demo.film.boardSide',
    rows: [
      ['#37477b', 'auth:guest.h.demo.film.b', 31],
      ['#ffd23f', 'auth:guest.h.demo.film.a', 24],
      ['#3090e1', 'auth:guest.h.demo.film.c', 18],
      ['#a9cf97', 'auth:guest.h.demo.film.d', 15],
    ],
    meet: {
      label: 'auth:guest.h.demo.film.next',
      when: 'auth:guest.h.demo.film.when',
      where: 'auth:guest.h.demo.film.where',
      count: 'auth:guest.h.demo.film.coming',
      note: 'auth:guest.h.demo.film.note',
    },
    change: 'auth:guest.h.demo.film.change',
    changeTitle: 'auth:guest.h.demo.film.changeTitle',
    changeDesc: 'auth:guest.h.demo.film.changeDesc',
    after: <Ticket />,
    isLive: 'auth:guest.h.demo.film.isLive',
    isLiveAll: 'auth:guest.h.demo.film.isLiveAll',
    talk: ['auth:guest.h.demo.film.msg1', 'auth:guest.h.demo.film.msg2', 'auth:guest.h.demo.film.msg3'],
    capLive: 'auth:guest.h.demo.film.capLive',
    capLast: 'auth:guest.h.demo.film.capLast',
  },
  run: {
    key: 'run',
    app: 'auth:guest.h.demo.run.app',
    prompt: 'auth:guest.h.demo.run.prompt',
    reply: 'auth:guest.h.demo.run.reply',
    ask: 'auth:guest.h.demo.run.ask',
    sub: 'auth:guest.h.demo.run.sub',
    a: {
      name: 'auth:guest.h.demo.run.a',
      meta: 'auth:guest.h.demo.run.aKm',
      art: <Art of="run-hill-park" />,
    },
    b: {
      name: 'auth:guest.h.demo.run.b',
      meta: 'auth:guest.h.demo.run.bKm',
      art: <Art of="run-river-loop" />,
    },
    board: 'auth:guest.h.demo.run.board',
    boardSide: 'auth:guest.h.demo.run.boardSide',
    rows: [
      ['#3090e1', 'auth:guest.h.demo.run.b', 31],
      ['#a9cf97', 'auth:guest.h.demo.run.a', 24],
      ['#ffd23f', 'auth:guest.h.demo.run.c', 18],
      ['#37477b', 'auth:guest.h.demo.run.d', 15],
    ],
    meet: {
      label: 'auth:guest.h.demo.run.next',
      when: 'auth:guest.h.demo.run.when',
      where: 'auth:guest.h.demo.run.where',
      count: 'auth:guest.h.demo.run.coming',
      note: 'auth:guest.h.demo.run.note',
    },
    change: 'auth:guest.h.demo.run.change',
    changeTitle: 'auth:guest.h.demo.run.changeTitle',
    changeDesc: 'auth:guest.h.demo.run.changeDesc',
    after: <CoffeeStop />,
    isLive: 'auth:guest.h.demo.run.isLive',
    isLiveAll: 'auth:guest.h.demo.run.isLiveAll',
    talk: ['auth:guest.h.demo.run.msg1', 'auth:guest.h.demo.run.msg2', 'auth:guest.h.demo.run.msg3'],
    capLive: 'auth:guest.h.demo.run.capLive',
    capLast: 'auth:guest.h.demo.run.capLast',
  },
  color: {
    key: 'color',
    app: 'auth:guest.h.demo.app',
    prompt: 'auth:guest.h.demo.prompt',
    reply: 'auth:guest.h.demo.reply',
    ask: 'auth:guest.h.demo.appAsk',
    sub: 'auth:guest.h.demo.appSub',
    a: { name: 'auth:guest.h.demo.lime', meta: null, code: '#B8EF2A', art: null },
    b: { name: 'auth:guest.h.demo.uv', meta: null, code: '#6C4BFF', art: null },
    board: 'auth:guest.h.demo.board',
    boardSide: 'auth:guest.h.demo.today',
    rows: [
      ['#6c4bff', 'auth:guest.h.demo.uv', 31],
      ['#b8ef2a', 'auth:guest.h.demo.lime', 24],
      ['#ff6b57', 'auth:guest.h.demo.coral', 18],
      ['#1fa2ff', 'auth:guest.h.demo.ocean', 15],
    ],
    meet: null,
    change: 'auth:guest.h.demo.change',
    changeTitle: 'auth:guest.h.demo.changeTitle',
    changeDesc: 'auth:guest.h.demo.changeDesc',
    after: <Confetti />,
    isLive: 'auth:guest.h.demo.isLive',
    isLiveAll: 'auth:guest.h.demo.isLiveAll',
    talk: ['auth:guest.h.demo.msg1', 'auth:guest.h.demo.msg2', 'auth:guest.h.demo.msg3'],
    capLive: 'auth:guest.h.demo.cap1e',
    capLast: 'auth:guest.h.demo.cap4d',
  },
};

const ExampleContext = createContext<DemoExample>(EXAMPLES.film);
export const ExampleProvider = ExampleContext.Provider;
/** The example this demo plays. */
export const useExample = () => useContext(ExampleContext);
