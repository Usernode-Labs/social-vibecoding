/**
 * THE THREAD'S OWN PROJECT, for the page's React side (11 Dec 2026; stage 1
 * of one thread host).
 *
 * A request's, a change's or a decision's page belongs to one project. Its
 * heads, cards and status read AppView's one loaded project wherever they
 * needed it (`AppView.appData`, `App.currentApp`, `AppView.readOnly`), which
 * is why All workshop threads frames a whole second platform document for an
 * item instead of drawing it beside its own list. They ask this instead,
 * which asks AppView's own seam (public/js/app-view.js `_topicApp`), so a
 * later stage can open a thread for a project AppView has not loaded by
 * answering there.
 *
 * Today it answers exactly what those reads did, live:
 *   slug        the project the page is about: the loaded record's, or the
 *               route's while that record is not here yet
 *   loadedSlug  the loaded record's slug, or null when it is not here
 *   loaded      whether the project's record is loaded
 *   name        its name, or null
 *   readOnly    whether the viewer may only read it
 *   data        the loaded record itself (its icon, `self_hosted`, …)
 *
 * tests/thread-project.test.js keeps the page's files off the globals.
 */

export interface ThreadAppRecord {
  id?: number;
  slug?: string;
  name?: string;
  icon_emoji?: string | null;
  icon_url?: string | null;
  self_hosted?: boolean;
  [key: string]: unknown;
}

export interface ThreadApp {
  slug: string | null;
  loadedSlug: string | null;
  loaded: boolean;
  name: string | null;
  readOnly: boolean;
  data: ThreadAppRecord | null;
}

const NONE: ThreadApp = { slug: null, loadedSlug: null, loaded: false, name: null, readOnly: false, data: null };

export function threadApp(): ThreadApp {
  if (typeof window === 'undefined') return NONE;
  const w = window as any;
  const av = w.AppView;
  if (av && typeof av._topicApp === 'function') {
    try {
      return av._topicApp() as ThreadApp;
    } catch {
      /* answered below, as the reads did */
    }
  }
  // An AppView without the seam (a test's stub): what the reads did.
  const data: ThreadAppRecord | null = (av && av.appData) || null;
  const loadedSlug = (data && data.slug) || null;
  return {
    slug: loadedSlug || (w.App && w.App.currentApp) || null,
    loadedSlug,
    loaded: !!data,
    name: data ? data.name || null : null,
    readOnly: !!(av && av.readOnly),
    data,
  };
}
