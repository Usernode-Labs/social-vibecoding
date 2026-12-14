/**
 * Same-URL history for screens whose tabs are not in the address.
 *
 * A project page's tabs and Communities' Needs you page keep one address, so
 * a tab press had nowhere to put a browser-history step and Back left the
 * page entirely. Each tab change pushes an entry at the same URL carrying the
 * tab in `history.state`; Back and Forward then restore it on `popstate`.
 *
 * The record sits under one namespaced key, beside the markers
 * `lib/back-stack.ts` writes, and every write spreads the existing state
 * object first so those markers survive.
 */

export const PAGE_HISTORY_KEY = '__unPage';

export type PageHistoryScreen = 'project' | 'communities';

export interface PageHistoryRecord {
  screen: PageHistoryScreen;
  slug?: string | null;
  tab: string;
  /** The tab this entry was reached from, when the screen pushed it. */
  from?: string | null;
}

export function readPageHistory(): PageHistoryRecord | null {
  if (typeof window === 'undefined') return null;
  try {
    const state = window.history?.state;
    const record = state && typeof state === 'object'
      ? (state as Record<string, unknown>)[PAGE_HISTORY_KEY]
      : null;
    return record && typeof record === 'object' ? (record as PageHistoryRecord) : null;
  } catch {
    return null;
  }
}

function writePageHistory(method: 'pushState' | 'replaceState', record: PageHistoryRecord): void {
  if (typeof window === 'undefined') return;
  try {
    const current = window.history.state;
    const base = current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {};
    window.history[method]({ ...base, [PAGE_HISTORY_KEY]: record }, '');
  } catch {
    /* An opaque or read-only history is not worth throwing over. */
  }
}

export function pushPageHistory(record: PageHistoryRecord): void {
  writePageHistory('pushState', record);
}

export function replacePageHistory(record: PageHistoryRecord): void {
  writePageHistory('replaceState', record);
}

export function subscribePageHistory(listener: (record: PageHistoryRecord | null) => void): () => void {
  if (typeof window === 'undefined' || !window.addEventListener) return () => {};
  const onPop = () => listener(readPageHistory());
  window.addEventListener('popstate', onPop);
  return () => window.removeEventListener('popstate', onPop);
}
