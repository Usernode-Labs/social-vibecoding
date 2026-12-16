/**
 * WHAT THE BROWSER TAB SAYS (request #7164, point 7). Pure: no store, no
 * catalog, so the root suite can run it (tests/document-title.test.js).
 *
 * The tab's title used to be the header's text and nothing else
 * (`App.setHeaderTitle`). A project's page and a request's page set no header
 * text of their own, since the header there draws the project from the
 * Improve store, so the tab kept the name of the screen the person came from:
 * "Communities" on every place of a project, "Homeroom" on a request.
 * (A request's own page named it here too, "Add a watering reminder ·
 * Plant Pal", until stage 7 of one thread host: the request opens beside its
 * project's list, whose place names the tab.)
 *
 * `pageTitle` answers with the title for those pages, or null where the
 * header's text is already the page's name (Home, Messages, Settings, an app
 * running in its frame, ...), which ./document-title.ts then leaves alone.
 */

export interface TitleFacts {
  /** The screen root on show (navStore.screen). */
  screen: string | null;
  /** The project the app view is on, its name, and which half and sub-view. */
  slug: string | null;
  name: string;
  tab: string | null;
  subTab: string | null;
  /** The board's layout: the project page (places) or the Kanban board. */
  boardView: string | null;
  /** The project page that is mounted, and the place it shows, as words. */
  placeSlug: string | null;
  place: string;
}

export interface TitleWords {
  /** "Plant Pal · Workshop". */
  place: (project: string, place: string) => string;
}

export function pageTitle(facts: TitleFacts, words: TitleWords): string | null {
  if (facts.screen !== 'app-view' || facts.tab !== 'dev') return null;
  const project = String(facts.name || '').trim();
  if (!facts.slug || !project) return null;
  if (facts.subTab === 'forum' && facts.boardView !== 'kanban'
    && facts.placeSlug === facts.slug && facts.place) {
    return words.place(project, facts.place);
  }
  return project;
}
