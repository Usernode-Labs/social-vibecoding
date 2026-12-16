/**
 * A THREAD THAT COULD NOT BE OPENED (14 Dec 2026, after stage 7 of one
 * thread host).
 *
 * AppView opens the host's item (`openTopicInPanel`). Its own read can come
 * back with nothing, for two different reasons:
 *
 *   - `gone`: Homeroom answered that there is no such request, change or
 *     decision, or none this viewer may see;
 *   - `offline`: there was no answer at all. The read threw, ran out of time
 *     (lib/read-timeout.ts), or the server failed. Nothing is known about the
 *     thread: it is asked for again.
 *
 * Until now the open stopped there in silence, so the panel kept a cleared
 * head and nothing else: no message, no way to try again. The full page had
 * waited and asked again until stage 6 retired it. AppView now publishes
 * which item failed and why here (the devBoard bridge's `publishThreadRead`),
 * keyed by the row the host was opened on, and the host draws "Couldn't open
 * this thread" in the page's place (./thread-failed.tsx). Each view draws
 * the same block for the reads it makes itself before the host mounts
 * (../side-panel/column-thread.tsx).
 *
 * ASKING AGAIN (`useAskAgain`). A block for no answer asks again by itself:
 * after `FIRST_RETRY_MS`, then every `RETRY_EVERY_MS`, until the thread
 * opens. Not while the shell is offline (it cannot answer then) or the tab is
 * hidden; coming back online asks at once. Try again asks at once too. The
 * block goes the moment a read answers, so the thread is drawn with no
 * further press, and the asking stops with it: when the thread opens, is
 * closed, or another is opened in its place (the block unmounts).
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { createStore } from '../../lib/plain-store.js';

/** Why a thread could not be opened: not there (or not to be seen), or not read at all. */
export type ThreadFailure = 'gone' | 'offline';

/**
 * How soon a block for no answer asks again the first time: the read it
 * stands for already waited up to its time-out. The full page's
 * `SLOW_RETRY_MS` was the same.
 */
export const FIRST_RETRY_MS = 3_000;
/** How often it asks after that. */
export const RETRY_EVERY_MS = 20_000;

interface ReadState {
  /** `kind:id` of the row the host was opened on. */
  key: string | null;
  failure: ThreadFailure | null;
  /** Counts every publish, so a host reads only what was said after it opened. */
  seq: number;
}

export const threadReadStore = createStore<ReadState>({ key: null, failure: null, seq: 0 });

function keyOf(kind: string, id: number | string): string {
  return `${kind}:${Number(id)}`;
}

/**
 * AppView: the open of the host's row `kind`/`id` failed (`failure`), or
 * opened (null). One host is open at a time, so one entry is kept.
 */
export function publishThreadRead(kind: string, id: number | string, failure: ThreadFailure | null): void {
  threadReadStore.set((s: ReadState) => ({
    key: keyOf(kind, id),
    failure: failure === 'gone' || failure === 'offline' ? failure : null,
    seq: s.seq + 1,
  }));
}

/**
 * Why the open of `kind`/`id` failed, or null; only what was published after
 * `since` (a `seq`), so a row opened again does not start from its old block.
 */
export function threadReadFailure(kind: string, id: number | string, since = 0): ThreadFailure | null {
  const s = threadReadStore.get();
  return s.key === keyOf(kind, id) && s.seq > since ? s.failure : null;
}

/**
 * The same, for the host of `kind`/`id`: it redraws when the answer changes,
 * and reads only what was said since it opened that row. Asking again does
 * not open it afresh, so its block stays up until the answer.
 */
export function useThreadReadFailure(kind: string, id: number | string): ThreadFailure | null {
  const key = keyOf(kind, id);
  const opened = useRef<{ key: string; seq: number } | null>(null);
  if (!opened.current || opened.current.key !== key) opened.current = { key, seq: threadReadStore.get().seq };
  const since = opened.current.seq;
  return useSyncExternalStore(
    threadReadStore.subscribe,
    () => threadReadFailure(kind, id, since),
    () => null,
  );
}

/** Whether the shell is showing its offline state (window.Offline, lib/offline.ts). */
function shellOffline(): boolean {
  try {
    const off = typeof window !== 'undefined' ? (window as any).Offline : null;
    return !!(off && typeof off.isOffline === 'function' && off.isOffline());
  } catch {
    return false;
  }
}

function tabHidden(): boolean {
  try {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  } catch {
    return false;
  }
}

/** What `askAgainLoop` runs on: the browser's, or a test's. */
export interface AskEnv {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** The shell is offline: asking cannot be answered. */
  offline(): boolean;
  /** The tab is hidden: nobody is looking. */
  hidden(): boolean;
  /** Hear the shell going offline or coming back (`usernode:offline-change`); returns the stop. */
  onOfflineChange(fn: (offline: boolean) => void): () => void;
}

const browserEnv: AskEnv = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  offline: shellOffline,
  hidden: tabHidden,
  onOfflineChange(fn) {
    const listener = (event: Event) => fn(!!(event as CustomEvent).detail?.offline);
    window.addEventListener('usernode:offline-change', listener);
    return () => window.removeEventListener('usernode:offline-change', listener);
  },
};

/**
 * Ask again by itself: after FIRST_RETRY_MS, then every RETRY_EVERY_MS, and
 * at once when the shell comes back online; not while it is offline or the
 * tab is hidden. `heard` is told each offline change. Returns the stop.
 */
export function askAgainLoop(ask: () => void, env: AskEnv = browserEnv, heard?: (offline: boolean) => void): () => void {
  let timer: unknown = null;
  let stopped = false;
  const now = () => {
    if (stopped || env.offline() || env.hidden()) return;
    ask();
  };
  const next = (ms: number) => {
    timer = env.setTimeout(() => {
      timer = null;
      now();
      if (!stopped) next(RETRY_EVERY_MS);
    }, ms);
  };
  next(FIRST_RETRY_MS);
  const unlisten = env.onOfflineChange((off) => {
    heard?.(off);
    if (!off) now();
  });
  return () => {
    stopped = true;
    if (timer != null) env.clearTimeout(timer);
    timer = null;
    unlisten();
  };
}

/**
 * While `ask` is given, ask again by itself (`askAgainLoop`). Returns whether
 * the shell is offline now, for the block's words.
 */
export function useAskAgain(ask: (() => void) | null): boolean {
  const [offline, setOffline] = useState(shellOffline);
  const askRef = useRef(ask);
  askRef.current = ask;
  const on = !!ask;
  useEffect(() => {
    if (!on) return undefined;
    setOffline(shellOffline());
    return askAgainLoop(() => askRef.current?.(), browserEnv, setOffline);
  }, [on]);
  return offline;
}
