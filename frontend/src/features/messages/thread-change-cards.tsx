/**
 * A CHANGE'S CARD IN ITS PART OF THE THREAD (8 Dec 2026, request #7529).
 *
 * A private thread with Homeroom bot can hold several changes, and each has
 * its own part of the thread: from the bot's plan for it down to where the
 * next change begins. The lines under the opening message say where every
 * change stands (./thread-changes.tsx), and scroll away with it. Three more
 * things keep the reader in their place further down:
 *
 *   1. A CARD WHERE EACH PART BEGINS: above the message the change starts
 *      at (`startId`, services/private-thread-changes.js), the change's
 *      title, its project, whose turn it is and its five steps.
 *
 *      ┌ Night theme  Plant Pal                 [Waiting on @sam] ┐
 *      └ ▬▬ ▬▬ ▬▬ ▬▬ ▭▭  Vote · step 4 of 5                       ┘
 *
 *   2. HELD UNDER THE HEAD AS YOU SCROLL PAST IT. Once the card reaches the
 *      thread's head it is grabbed: it stays there as a row, as wide as the
 *      discussion card, flattening from a card (inset, round corners, its
 *      outline) into the row over its first 28px. The next card stacks under
 *      it, in the thread's order. A row lets go when its part ends: the next
 *      card pushes it up and out from under the head. A change still active
 *      (the bot plans or builds it, it waits its turn, or it waits for the
 *      reader) holds on to the end of the thread. Scrolled back above a card,
 *      its row drops back into its place. Tapping a row goes to where it
 *      began.
 *   3. THE BUILDING CARD, the discussion card's last block while the bot
 *      builds something here or something waits its turn: "Homeroom bot is
 *      building it", the time left, and a bar; one row and bar for each
 *      change when there is more than one.
 *
 * The rows are drawn in one layer over the top of the scroller, under the
 * head (ThreadChangePins, mounted after the scroller as its sibling, as
 * Jump to latest is): nothing inside the scroller moves when a row is
 * grabbed, and the card in the thread is only hidden while its row stands
 * over it. Where the rows stand is measured on scroll (grabStack, pure) and
 * kept in a small store (createPinStore), so a scroll redraws the rows and
 * the cards whose state changed, never the thread.
 *
 * With the keyboard up on a phone, no row is held (app.css), so the reply
 * box keeps its room.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode, RefObject } from 'react';

import { useMessages } from '../../lib/i18n/react';
import { dotText } from './bot-shared';
import { TurnTag, stepStates, type ChangeTurn, type ThreadChange } from './thread-changes';
import { scrollBehavior } from './unread-anchor';

// ── Where the cards go ───────────────────────────────────────────────────

/**
 * Pure: whether a change's row holds on to the end of the thread rather than
 * letting go when its part ends: the bot is planning or building it, it
 * waits its turn, or it waits for the reader.
 */
export function holdsOn(turn: ChangeTurn): boolean {
  return turn === 'building' || turn === 'planning' || turn === 'line' || turn === 'you';
}

/**
 * Pure: which changes have a card, and above which message each is drawn:
 * the first message of the thread at or after the one it begins at (its own,
 * or the next one drawn when that one is not). `ids` are the thread's
 * messages as drawn, oldest first (an id below 1 is a message still being
 * sent, and never takes a card). A change that begins before every message
 * loaded so far (its start is on an earlier page) has its card above the
 * first; one with no start, or one that begins after all of them, has none.
 * The map's lists keep the changes' own order (the server's: oldest first).
 */
export function cardPlaces(ids: readonly number[], changes: readonly ThreadChange[]): Map<number, ThreadChange[]> {
  const out = new Map<number, ThreadChange[]>();
  const drawn = ids.filter((id) => Number.isSafeInteger(id) && id > 0);
  for (const change of changes) {
    const start = Number(change.startId);
    if (!Number.isSafeInteger(start) || start <= 0) continue;
    const at = drawn.find((id) => id >= start);
    if (at === undefined) continue;
    const list = out.get(at);
    if (list) list.push(change); else out.set(at, [change]);
  }
  return out;
}

// ── What is held under the head ──────────────────────────────────────────

/** One card in the thread, measured from the line rows are held at (px, down from it). */
export interface GrabAnchor {
  key: string;
  /** Its top: 0 at the line, below 0 once scrolled past it. */
  top: number;
  /** Its height. */
  h: number;
  /** Where its part of the thread ends (the next card's top, or the thread's end). */
  end: number;
  /** It holds on to the end of the thread (holdsOn). */
  held: boolean;
}

/** One row held under the head: its top in the layer, its height, and how far it has flattened (0 card, 1 row). */
export interface GrabPin {
  key: string;
  y: number;
  h: number;
  t: number;
}

/** The scroll over which a card flattens into its row. */
export const FLATTEN_PX = 28;
/** The most rows held at once: more would take the thread's room. */
export const MAX_PINS = 3;

/**
 * Pure: the rows held under the head, top first. Cards are taken in the
 * thread's order; one is grabbed once its top reaches the foot of the rows
 * already held. One that lets go is pushed up with its part's end (the next
 * card), and the rows under it slide up with it; once it is wholly under the
 * rows above, it is gone.
 */
export function grabStack(anchors: readonly GrabAnchor[], { flatten = FLATTEN_PX, max = MAX_PINS } = {}): GrabPin[] {
  let slot = 0;
  const pins: GrabPin[] = [];
  for (const a of anchors) {
    if (pins.length >= max || a.top > slot) break;
    const y = a.held ? slot : Math.min(slot, a.end - a.h);
    if (y + a.h <= slot) continue;
    const t = Math.max(0, Math.min(1, (slot - a.top) / flatten));
    pins.push({ key: a.key, y: Math.round(y), h: Math.round(a.h), t: Math.round(t * 100) / 100 });
    slot = y + a.h;
  }
  return pins;
}

/** Pure: whether two stacks draw the same. */
export function samePins(a: readonly GrabPin[], b: readonly GrabPin[]): boolean {
  return a.length === b.length && a.every((p, i) => p.key === b[i].key && p.y === b[i].y && p.h === b[i].h && p.t === b[i].t);
}

/** Where the layer stands over the scroller, and its rows. */
export interface PinFrame {
  pins: GrabPin[];
  /** The layer's top, left and width, in the sheet. */
  top: number;
  left: number;
  width: number;
  /** Each held card's inset from the discussion card's side, by key. */
  inset: Record<string, number>;
}

const EMPTY_FRAME: PinFrame = { pins: [], top: 0, left: 0, width: 0, inset: {} };

/** The thread's held rows, for the layer and the cards: a scroll redraws only what reads them. */
export interface PinStore {
  get(): PinFrame;
  set(next: PinFrame): void;
  subscribe(fn: () => void): () => void;
}

export function createPinStore(): PinStore {
  let frame = EMPTY_FRAME;
  const listeners = new Set<() => void>();
  return {
    get: () => frame,
    set(next) {
      if (samePins(frame.pins, next.pins) && frame.top === next.top && frame.left === next.left && frame.width === next.width) return;
      frame = next;
      for (const fn of listeners) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/** Whether the card `key` is standing under its row now (its row has begun to flatten). */
function useGrabbed(store: PinStore | null | undefined, key: string): boolean {
  return useSyncExternalStore(
    store ? store.subscribe : noSubscribe,
    () => !!store && store.get().pins.some((p) => p.key === key && p.t > 0),
    () => false,
  );
}
const noSubscribe = () => () => {};

// ── The card, and its row ────────────────────────────────────────────────

/** The step line's words for each step a change can be at ("Build · step 3 of 5"). */
const STEP_AT: Readonly<Record<ThreadChange['step'], string>> = {
  plan: 'messages:threadChanges.card.at.plan',
  build: 'messages:threadChanges.card.at.build',
  vote: 'messages:threadChanges.card.at.vote',
  live: 'messages:threadChanges.card.at.live',
};

/** What a card and its row both draw: the change's names and turn, then its steps. */
function ChangeFace({ change }: { change: ThreadChange }): ReactNode {
  const t = useMessages('messages');
  return (
    <>
      <span className="thread-change-card-top">
        <span className="thread-change-card-names">
          <span className="thread-change-card-title" title={change.title}>{change.title}</span>
          {change.app.name ? <span className="thread-change-card-app">{change.app.name}</span> : null}
        </span>
        <TurnTag change={change} />
      </span>
      <span className="thread-change-card-steps">
        <span className="thread-change-card-segs" aria-hidden="true">
          {stepStates(change).map(({ key, state }) => (
            <span key={key} className="thread-change-card-seg" data-state={state}></span>
          ))}
        </span>
        <span className="thread-change-card-step">{t(STEP_AT[change.step])}</span>
      </span>
    </>
  );
}

/**
 * A change's card, where its part of the thread begins. Hidden while its row
 * stands over it under the head.
 */
export function ThreadChangeCard({ change, store }: { change: ThreadChange; store?: PinStore | null }): ReactNode {
  const grabbed = useGrabbed(store, change.key);
  const live = change.turn === 'live' && !change.busy;
  return (
    <div className="thread-change-card" data-thread-change-card="" data-change-key={change.key} data-turn={change.turn}
      data-held={holdsOn(change.turn) ? '' : undefined} data-live={live ? '' : undefined} data-grabbed={grabbed ? '' : undefined}>
      <ChangeFace change={change} />
    </div>
  );
}

/**
 * The line the rows are held at: the foot of the thread's head, which floats
 * over the scroller's top (`.dev-request-bar`), so nothing shows between the
 * two. Without a head, the scroller's own padding at its top.
 */
function grabLine(scroller: HTMLElement): number {
  const top = scroller.getBoundingClientRect().top;
  const head = scroller.parentElement?.querySelector<HTMLElement>(':scope > .dev-request-bar');
  const r = head ? head.getBoundingClientRect() : null;
  if (r && r.height > 0 && r.bottom > top) return r.bottom;
  const style = getComputedStyle(scroller);
  const pad = parseFloat(style.scrollPaddingTop) || parseFloat(style.paddingTop) || 0;
  return top + pad;
}

/**
 * Pure enough: the thread's cards measured from the grab line, in its order.
 * `held` says, by key, which hold on to the end of the thread.
 */
function measureAnchors(scroller: HTMLElement, line: number, held: ReadonlySet<string>): { anchors: GrabAnchor[]; inset: Record<string, number>; card: DOMRect | null } {
  const replies = scroller.querySelector<HTMLElement>('[data-thread-page-replies]');
  const card = replies ? replies.getBoundingClientRect() : null;
  const end = card ? card.bottom - line : Number.POSITIVE_INFINITY;
  const nodes = Array.from(scroller.querySelectorAll<HTMLElement>('[data-thread-change-card]'));
  const anchors: GrabAnchor[] = [];
  const inset: Record<string, number> = {};
  nodes.forEach((node, i) => {
    const key = node.getAttribute('data-change-key') || '';
    if (!key) return;
    const r = node.getBoundingClientRect();
    const next = nodes[i + 1];
    anchors.push({
      key,
      top: r.top - line,
      h: r.height,
      end: held.has(key) ? Number.POSITIVE_INFINITY : next ? next.getBoundingClientRect().top - line : end,
      held: held.has(key),
    });
    inset[key] = card ? Math.max(0, Math.round(r.left - card.left)) : 0;
  });
  return { anchors, inset, card };
}

/**
 * The rows held under the thread's head: a layer over the top of the
 * scroller, as wide as the discussion card. It measures the thread's cards
 * as it scrolls and writes where they stand into `store`, which the cards
 * read to hide themselves under their rows.
 */
export function ThreadChangePins({ scroller, changes, store }: {
  scroller: RefObject<HTMLElement | null>;
  changes: readonly ThreadChange[];
  store: PinStore;
}): ReactNode {
  const t = useMessages('messages');
  const layer = useRef<HTMLDivElement | null>(null);
  const frame = useSyncExternalStore(store.subscribe, store.get, () => EMPTY_FRAME);
  const byKey = useMemo(() => new Map(changes.map((c) => [c.key, c])), [changes]);
  const heldKeys = useMemo(() => [...changes].filter((c) => holdsOn(c.turn)).map((c) => c.key).join('\n'), [changes]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof window === 'undefined') return undefined;
    const held = new Set(heldKeys ? heldKeys.split('\n') : []);
    let raf = 0;
    const measure = () => {
      raf = 0;
      // The layer is the scroller's sibling, placed in the sheet they share.
      const box = el.parentElement;
      if (!box || !el.isConnected || !layer.current) { store.set(EMPTY_FRAME); return; }
      const line = grabLine(el);
      const { anchors, inset, card } = measureAnchors(el, line, held);
      const sheet = box.getBoundingClientRect();
      const pins = grabStack(anchors);
      store.set({
        pins,
        top: Math.round(line - sheet.top),
        left: card ? Math.round(card.left - sheet.left) : 0,
        width: card ? Math.round(card.width) : 0,
        inset,
      });
    };
    const soon = () => { if (!raf) raf = window.requestAnimationFrame(measure); };
    measure();
    el.addEventListener('scroll', soon, { passive: true });
    window.addEventListener('resize', soon);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(soon) : null;
    if (ro) {
      ro.observe(el);
      const replies = el.querySelector('[data-thread-page-replies]');
      if (replies) ro.observe(replies);
    }
    return () => {
      el.removeEventListener('scroll', soon);
      window.removeEventListener('resize', soon);
      ro?.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
      store.set(EMPTY_FRAME);
    };
  }, [scroller, store, heldKeys, changes]);

  /** Back to where the change's part began: its card, just under the rows that hold on above it. */
  const jump = (key: string) => {
    const el = scroller.current;
    const node = el ? Array.from(el.querySelectorAll<HTMLElement>('[data-thread-change-card]')).find((n) => n.getAttribute('data-change-key') === key) : null;
    if (!el || !node) return;
    const index = frame.pins.findIndex((p) => p.key === key);
    const above = frame.pins.slice(0, Math.max(0, index))
      .filter((p) => holdsOn(byKey.get(p.key)?.turn || 'posted'))
      .reduce((sum, p) => sum + p.h, 0);
    const by = node.getBoundingClientRect().top - grabLine(el) - above - 8;
    el.scrollTo({ top: Math.max(0, el.scrollTop + by), behavior: scrollBehavior() });
  };

  return (
    <div ref={layer} className="thread-change-pins" data-thread-change-pins="" hidden={!frame.pins.length}
      style={{ top: `${frame.top}px`, left: `${frame.left}px`, width: `${frame.width}px` }}>
      {frame.pins.map((pin, i) => {
        const change = byKey.get(pin.key);
        if (!change) return null;
        const x = Math.round((frame.inset[pin.key] ?? 16) * (1 - pin.t));
        const r = Math.round(16 * (1 - pin.t));
        const live = change.turn === 'live' && !change.busy;
        return (
          <button key={pin.key} type="button" className="thread-change-pin" data-thread-change-pin="" data-change-key={pin.key}
            data-turn={change.turn} data-live={live ? '' : undefined} data-flat={pin.t >= 0.5 ? '' : undefined}
            style={{
              top: `${pin.y}px`, height: `${pin.h}px`, insetInline: `${x}px`, borderRadius: `${r}px`,
              paddingInline: `${14 + ((frame.inset[pin.key] ?? 16) - x)}px`, zIndex: MAX_PINS + 1 - i,
            }}
            onClick={() => jump(pin.key)}>
            <ChangeFace change={change} />
            <span className="sr-only">{t('messages:threadChanges.card.jump')}</span>
          </button>
        );
      })}
    </div>
  );
}

// ── The building card ────────────────────────────────────────────────────

/** One row of the building card. */
export interface BuildRow {
  change: ThreadChange;
  state: 'building' | 'checking' | 'line';
  /** Minutes left, about: null when there is no clock to go by, 0 when it is taking longer than usual. */
  left: number | null;
  /** How far its bar is, 0 to 1; null with no clock to go by, when it has no bar. */
  done: number | null;
}

/**
 * Pure: what the building card holds: each change the bot is building, then
 * each that waits its turn, in the thread's order. Its time left is the
 * bot's usual build time less how long this try has run, never below 1
 * while within it; past it, 0 ("taking longer than usual"). The bar stops
 * short of its end until the change is ready.
 */
export function buildRows(changes: readonly ThreadChange[], now = Date.now()): BuildRow[] {
  const rows: BuildRow[] = [];
  for (const change of changes) {
    if (change.turn !== 'building') continue;
    const started = change.startedAt ? Date.parse(change.startedAt) : NaN;
    const typical = Number(change.typicalMinutes) || 0;
    let left: number | null = null;
    let done: number | null = null;
    if (Number.isFinite(started) && typical > 0) {
      const ran = Math.max(0, (now - started) / 60000);
      left = ran >= typical ? 0 : Math.max(1, Math.round(typical - ran));
      done = Math.max(0.04, Math.min(0.92, ran / typical));
    }
    rows.push({ change, state: change.checking ? 'checking' : 'building', left, done });
  }
  for (const change of changes) {
    if (change.turn === 'line') rows.push({ change, state: 'line', left: null, done: 0 });
  }
  return rows;
}

/** Pure: the card's words, as message ids and values. */
export function buildingWords(rows: readonly BuildRow[]): { title: { id: string; values?: Record<string, unknown> }; sub: { id: string; values?: Record<string, unknown> } } | null {
  if (!rows.length) return null;
  if (rows.length === 1) {
    const [row] = rows;
    if (row.state === 'line') {
      return { title: { id: 'messages:threadChanges.building.lineTitle' }, sub: { id: 'messages:threadChanges.building.lineSub' } };
    }
    const title = { id: row.state === 'checking' ? 'messages:threadChanges.building.checkingTitle' : 'messages:threadChanges.building.title' };
    if (row.state === 'checking') return { title, sub: { id: 'messages:threadChanges.building.checkingSub' } };
    if (row.left === null) return { title, sub: { id: 'messages:threadChanges.building.sub' } };
    if (row.left === 0) return { title, sub: { id: 'messages:threadChanges.building.longerSub' } };
    return { title, sub: { id: 'messages:threadChanges.building.leftSub', values: { count: row.left } } };
  }
  const building = rows.filter((r) => r.state !== 'line').length;
  return {
    title: building
      ? { id: 'messages:threadChanges.building.many', values: { count: building } }
      : { id: 'messages:threadChanges.building.manyLine', values: { count: rows.length } },
    sub: { id: 'messages:threadChanges.building.manySub' },
  };
}

/** Pure: a row's own status, beside its name on a card with more than one. */
export function rowStatus(row: BuildRow): { id: string; values?: Record<string, unknown> } {
  if (row.state === 'line') return { id: 'messages:threadChanges.turn.line' };
  if (row.state === 'checking') return { id: 'messages:threadChanges.building.rowChecking' };
  if (row.left === null) return { id: 'messages:threadChanges.turn.building' };
  if (row.left === 0) return { id: 'messages:threadChanges.building.rowLonger' };
  return { id: 'messages:threadChanges.building.rowLeft', values: { count: row.left } };
}

function Bar({ row }: { row: BuildRow }): ReactNode {
  if (row.done === null) return null;
  return (
    <span className="thread-building-bar" aria-hidden="true" data-state={row.state}>
      <i style={{ width: `${Math.round(row.done * 100)}%` }}></i>
    </span>
  );
}

/**
 * The building card: the discussion card's last block while the bot builds
 * a change of this thread, or one waits its turn. Nothing is drawn with
 * neither.
 */
export function ThreadBuildingCard({ changes }: { changes: readonly ThreadChange[] | null | undefined }): ReactNode {
  const t = useMessages('messages');
  const list = changes || [];
  const ticking = list.some((c) => c.turn === 'building' && c.startedAt && c.typicalMinutes);
  // The time left moves with the clock: read again every half minute while it says one.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, [ticking]);
  const rows = buildRows(list, now);
  const words = buildingWords(rows);
  if (!words) return null;
  const many = rows.length > 1;
  const one = rows[0].change;
  return (
    <div className="thread-building" data-thread-building="" data-thread-building-count={rows.length} role="status">
      {many ? null : (
        <div className="thread-building-eyebrow" data-thread-building-eyebrow="">{dotText([one.title, one.app.name])}</div>
      )}
      <div className="thread-building-title" data-thread-building-title="">{t(words.title.id, words.title.values)}</div>
      <div className="thread-building-sub">{t(words.sub.id, words.sub.values)}</div>
      {rows.map((row) => {
        const status = rowStatus(row);
        return (
          <div key={row.change.key} className="thread-building-row" data-thread-building-row={row.state}>
            {many ? (
              <div className="thread-building-row-head">
                <span className="thread-building-row-name" title={row.change.title}>{row.change.title}</span>
                <span className="thread-building-row-status">{t(status.id, status.values)}</span>
              </div>
            ) : null}
            <Bar row={row} />
          </div>
        );
      })}
    </div>
  );
}
