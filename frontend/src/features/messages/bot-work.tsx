import { useEffect, useRef, useSyncExternalStore } from 'react';

import * as api from './api';
import { WORK_CHANGED_EVENT, jobName, jobTitle } from './bot-shared';
import type { ConversationMessage, HomeroomBotWork } from './types';

export { WORK_CHANGED_EVENT, jobName, jobTitle };

/*
 * Where each of the viewer's requests stands: one track per request (GET
 * /api/ai/tracks, each its stored work state with what its card draws:
 * services/work-state.js, services/homeroom-bot-track.js). A request's
 * thread marks its tries from it, a private thread's bar draws it, and the
 * Messages list's line for the bot's chat counts it.
 *
 * WHEN IT READS AGAIN (5 Nov 2026: no timer). When a request's stage moves,
 * the server pushes `work_state` to everyone who may view its project, and
 * public/js/app.js turns that, `homeroom_bot_work_changed` and a socket that
 * reconnected into the window event below; the bot's news landing in its
 * chat reads it too. Every read asks the server (`fresh`), never the service
 * worker's offline copy, but the first, which is a fine first paint that the
 * worker's own late correction reads again.
 *
 * OWNERSHIP. Nothing here draws. Nothing is read until the sync's effect
 * runs, so a first render matches whatever was drawn before.
 */

// ── The store: what was read ───────────────────────────

export interface BotWorkState {
  /** Null until the first read lands. */
  work: HomeroomBotWork | null;
  /** The last read failed (what was read before is kept). */
  failed: boolean;
}

const INITIAL: BotWorkState = { work: null, failed: false };
let state: BotWorkState = INITIAL;
const listeners = new Set<() => void>();

function publish(next: Partial<BotWorkState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useBotWork(): BotWorkState {
  return useSyncExternalStore(subscribe, () => state, () => INITIAL);
}

// Only the newest read may land: an older one finishing late is dropped.
let seq = 0;
// A read on its way, by its seq (0 for none), so a row list asks once.
let inFlight = 0;

// 18 Nov 2026: the requests a live card on screen follows (./bot-live-card.tsx),
// as `slug:number`: every read asks for them too, so a request that is not
// the viewer's own still moves on its card.
const watched = new Map<string, number>();

/**
 * Follow one request's track while its live card is on screen. A request
 * the store has not read yet is read soon. Returns the stop.
 */
export function watchTrack(appSlug: string, issueNumber: number): () => void {
  const key = `${appSlug}:${issueNumber}`;
  const first = !watched.has(key);
  watched.set(key, (watched.get(key) || 0) + 1);
  const known = (list: readonly { appSlug: string | null; issueNumber: number | null }[] | undefined) => (list || [])
    .some((track) => track.appSlug === appSlug && track.issueNumber === issueNumber);
  // A read already made (or still on its way) may not have asked for it.
  if (first && !(state.work && (known(state.work.tracks) || known(state.work.watched)))) loadSoon();
  return () => {
    const left = (watched.get(key) || 1) - 1;
    if (left > 0) watched.set(key, left); else watched.delete(key);
  };
}

/** Read the tracks again. `fresh` (every read but the first): past the worker's offline copy. */
export function loadBotWork({ fresh = true }: { fresh?: boolean } = {}): void {
  const mine = ++seq;
  inFlight = mine;
  api.getHomeroomBotWork({ fresh, also: [...watched.keys()] }).then((work) => {
    if (mine === seq) publish({ work, failed: false });
  }).catch(() => {
    if (mine === seq) publish({ failed: true });
  }).finally(() => {
    if (inFlight === mine) inFlight = 0;
  });
}

function resetBotWork(): void {
  seq += 1;
  inFlight = 0;
  publish(INITIAL);
}

// A burst of pushes (a vote is a few within a second) is one read.
const GATHER_MS = 400;
let gather: number | null = null;
function loadSoon(): void {
  if (typeof window === 'undefined') return;
  if (gather !== null) return;
  gather = window.setTimeout(() => { gather = null; loadBotWork(); }, GATHER_MS);
}

/** The id of the newest message the bot sent here: its news moves its work on. */
export function newestBotMessageId(messages: ConversationMessage[]): number | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.sender.bot && message.id > 0) return message.id;
  }
  return null;
}

/**
 * Keeps the tracks current in a conversation with the bot (see the note at
 * the top). `newsKey` is the newest message the bot sent in this chat.
 * Renders nothing.
 */
export function BotWorkSync({ conversationId, newsKey }: { conversationId: number; newsKey: number | null }) {
  // The newest bot message already accounted for. Null until this
  // conversation's transcript has drawn one: the first value it shows is
  // what was there when the read below was made, not news.
  const seenNews = useRef<number | null>(null);

  // Another conversation reads afresh. The one ordinary read: what the
  // worker kept is a fine first paint, and its late correction reads it
  // again (store.ts resync).
  useEffect(() => {
    resetBotWork();
    seenNews.current = null;
    loadBotWork({ fresh: false });
  }, [conversationId]);

  // The bot's news here moves its work on.
  useEffect(() => {
    if (newsKey === null || seenNews.current === newsKey) return;
    const first = seenNews.current === null;
    seenNews.current = newsKey;
    if (!first) loadSoon();
  }, [newsKey]);

  useWorkChanged();
  return null;
}

/** Reads the tracks again when a request's stage moves (the window event), for as long as it is mounted. */
export function useWorkChanged(active = true): void {
  useEffect(() => {
    if (!active) return undefined;
    const changed = () => loadSoon();
    window.addEventListener(WORK_CHANGED_EVENT, changed);
    return () => window.removeEventListener(WORK_CHANGED_EVENT, changed);
  }, [active]);
}

/**
 * Pure (11 Dec 2026, request #7677): whether a row list should ask for the
 * tracks: only while it is shown, nothing has been read yet, and no read is
 * already on its way. One read serves every row.
 */
export function botWorkReadNeeded(active: boolean, work: HomeroomBotWork | null, reading: boolean): boolean {
  return !!active && !work && !reading;
}

/**
 * Keeps the tracks in the store current for a list of rows (the Homeroom bot
 * tab and a project's Workshop): the first time it is shown with nothing
 * read, it reads once, never the worker's offline copy; then a request's
 * stage moving reads again. Renders nothing.
 */
export function useBotWorkRead(active: boolean): void {
  useEffect(() => {
    if (!botWorkReadNeeded(active, state.work, inFlight > 0)) return;
    loadBotWork({ fresh: false });
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps
  useWorkChanged(active);
}
