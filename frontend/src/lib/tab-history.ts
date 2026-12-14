/**
 * ── A TAB IS A STEP YOU CAN UNDO ───────────────────────────────────────
 *
 * A project's four tabs (Hub · Discussion · Needs you · Workshop, plus All
 * items under the Workshop) and the Communities screen's one page under its
 * list change the screen without changing the address. That is deliberate:
 * the address is what a link, a share and a reload restore, and a project's
 * tabs are all one page (`?ws=` still names a tab, but the page keeps it in
 * storage rather than in the URL).
 *
 * The cost was that the browser's or the device's Back button could not
 * undo a tab change: pressed on the Workshop, Back left the project instead
 * of returning to the Hub. This helper carries the tab in the HISTORY ENTRY
 * instead — a same-address record made by the page change, holding the
 * surface, the project, the tab and the tab it came from. Back and Forward
 * traverse those records, and each screen restores the tab the browser
 * lands on.
 *
 * The shell's router still runs on every traversal. At an unchanged address
 * it finds the same app, tab and sub-tab and does nothing, so the page is
 * not rebuilt and nothing flickers.
 *
 * ── The record ────────────────────────────────────────────────────────
 *
 * One key, `__unTab`, spread over the existing `history.state`, so the back
 * stack's dialog markers and anything else already there survive every
 * write. A record carries:
 *
 *   surface  'project' or 'communities'; each screen ignores the other's.
 *   slug     the project's slug (null on Communities): a project page only
 *            restores records for its own project.
 *   tab      validated against the surface's own list.
 *   from     the tab this entry was pushed from, or null.
 *   pushed   false on the entry the page opened on, true on one a page
 *            change created.
 *
 * ── The page's own back control is `up` ───────────────────────────────
 *
 * All items' back control and the Needs feed's finish button move the
 * current step UP rather than adding one: when this entry was a page
 * change away from exactly that parent, `history.back()` spends it, so the
 * step below is the parent and no duplicate entry is left. The rule is the
 * mobile Settings screen's `handleBack`, applied to a page. Where there is
 * no such step below (a cold deep link), the current entry is rewritten
 * with the parent instead, so Back continues outward from there.
 *
 * ── Where it stands down ──────────────────────────────────────────────
 *
 * Without a window (a server render, a test that does not set one) and in
 * the desktop side panel's document (`?panel=1`, beside a running app),
 * every write and listener is a no-op: that document's history belongs to
 * the window around it, and tabs keep changing in place as they do today.
 */

import { DISMISS_ID_KEY } from './back-stack';
import { isEmbeddedPanel } from './side-panel-mode';

/** The one key this helper writes into `history.state`. */
export const TAB_STATE_KEY = '__unTab';

export type TabSurface = 'project' | 'communities';

/** The tabs each surface knows. Anything else in a record is ignored. */
export const SURFACE_TABS: Record<TabSurface, readonly string[]> = {
  project: ['status', 'discussion', 'needs', 'workshop', 'all'],
  communities: ['status', 'needs'],
};

export interface TabRecord {
  surface: TabSurface;
  slug: string | null;
  tab: string;
  from: string | null;
  pushed: boolean;
}

/** What a screen asks to write: the surface, its project, and the tab. */
export interface TabWrite {
  surface: TabSurface;
  slug?: string | null;
  tab: string;
}

export interface TabHistory {
  /** The record the page is standing on, or null when it is not one of ours. */
  read(): TabRecord | null;
  /** Names the entry the page opened on with the tab now shown. Never adds one. */
  mark(w: TabWrite): void;
  /** Adds an entry at the same address, for a page change. */
  push(w: TabWrite & { from: string | null }): void;
  /** Rewrites the current entry without adding a step. */
  replace(w: TabWrite): void;
  /** The page's own back control: one step up where `from` is the target. */
  up(w: TabWrite): void;
  /** Each tab record of `surface` the browser lands on. Returns its teardown. */
  listen(surface: TabSurface, handler: (record: TabRecord) => void): () => void;
}

type HistoryLike = {
  state?: unknown;
  pushState(state: unknown, title?: string): void;
  replaceState(state: unknown, title?: string): void;
  back(): void;
};

type WindowLike = {
  history?: HistoryLike;
  addEventListener?(type: 'popstate', listener: () => void): void;
  removeEventListener?(type: 'popstate', listener: () => void): void;
};

const isSurface = (value: unknown): value is TabSurface => value === 'project' || value === 'communities';

const validTab = (surface: TabSurface, value: unknown): string | null => (
  typeof value === 'string' && SURFACE_TABS[surface].indexOf(value) !== -1 ? value : null
);

export function createTabHistory(win: WindowLike | null | undefined): TabHistory {
  const writeable = (): HistoryLike | null => {
    if (!win || !win.history) return null;
    if (isEmbeddedPanel()) return null;
    return win.history;
  };
  // The state already on the entry, so every write spreads it rather than
  // replacing it: the back stack's dismiss markers and any other owner's
  // keys have to survive a tab change.
  const stateNow = (history: HistoryLike): Record<string, unknown> => {
    try {
      const state = history.state;
      return state && typeof state === 'object' ? { ...(state as Record<string, unknown>) } : {};
    } catch {
      return {};
    }
  };
  const write = (next: TabRecord, mode: 'push' | 'replace'): boolean => {
    const history = writeable();
    if (!history) return false;
    const state = { ...stateNow(history), [TAB_STATE_KEY]: next };
    try {
      if (mode === 'push') history.pushState(state, '');
      else history.replaceState(state, '');
      return true;
    } catch {
      return false;
    }
  };
  const recordOf = (w: TabWrite, from: string | null, pushed: boolean): TabRecord => ({
    surface: w.surface,
    slug: w.slug ?? null,
    tab: w.tab,
    from,
    pushed,
  });

  const api: TabHistory = {
    read(): TabRecord | null {
      const history = writeable();
      if (!history) return null;
      let state: unknown;
      try { state = history.state; } catch { return null; }
      if (!state || typeof state !== 'object') return null;
      const raw = (state as Record<string, unknown>)[TAB_STATE_KEY];
      if (!raw || typeof raw !== 'object') return null;
      // A dialog or sheet over the page copied our marker into its own
      // record, which carries the back stack's dismiss id: that record is
      // the dialog's to consume, and the tab must not move under it.
      if ((state as Record<string, unknown>)[DISMISS_ID_KEY] != null) return null;
      const r = raw as Record<string, unknown>;
      if (!isSurface(r.surface)) return null;
      const tab = validTab(r.surface, r.tab);
      if (!tab) return null;
      return {
        surface: r.surface,
        slug: typeof r.slug === 'string' ? r.slug : null,
        tab,
        from: validTab(r.surface, r.from),
        pushed: r.pushed === true,
      };
    },

    mark(w: TabWrite) {
      const slug = w.slug ?? null;
      if (!validTab(w.surface, w.tab)) return;
      const cur = api.read();
      // The same page's own entry keeps the step it is: a tab shown again
      // (a republish, a restore) does not turn it into a push.
      const own = !!cur && cur.surface === w.surface && cur.slug === slug;
      write(recordOf(w, own ? cur.from : null, own ? cur.pushed : false), 'replace');
    },

    push(w: TabWrite & { from: string | null }) {
      if (!validTab(w.surface, w.tab)) return;
      write(recordOf(w, validTab(w.surface, w.from), true), 'push');
    },

    replace(w: TabWrite) {
      if (!validTab(w.surface, w.tab)) return;
      write(recordOf(w, null, false), 'replace');
    },

    up(w: TabWrite) {
      const slug = w.slug ?? null;
      if (!validTab(w.surface, w.tab)) return;
      const cur = api.read();
      // One step up: the entry below this one IS the page's parent, so Back
      // continues outward rather than returning to the page just left.
      if (cur && cur.pushed && cur.surface === w.surface && cur.slug === slug && cur.from === w.tab) {
        const history = writeable();
        if (history) {
          try { history.back(); return; } catch { /* fall through to a replace */ }
        }
      }
      write(recordOf(w, null, false), 'replace');
    },

    listen(surface: TabSurface, handler: (record: TabRecord) => void): () => void {
      if (!win || typeof win.addEventListener !== 'function' || isEmbeddedPanel()) return () => {};
      const onPop = () => {
        const rec = api.read();
        if (rec && rec.surface === surface) handler(rec);
      };
      win.addEventListener('popstate', onPop);
      return () => {
        try { win.removeEventListener?.('popstate', onPop); } catch { /* gone */ }
      };
    },
  };
  return api;
}

// One instance for the screens, rebuilt whenever the global window changes
// (which is how the suites that hand in a fake history get their own).
let shared: { win: unknown; api: TabHistory } | null = null;

/** The page's tab history, bound to the current global window. */
export function tabHistory(): TabHistory {
  const win = typeof window !== 'undefined' ? window : null;
  if (!shared || shared.win !== win) shared = { win, api: createTabHistory(win as unknown as WindowLike) };
  return shared.api;
}
