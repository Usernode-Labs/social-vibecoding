/**
 * THE COLUMN'S STAND-IN GOES WHEN THE PAGE'S OWN COLUMN COMES (11 Dec 2026).
 *
 * Where All workshop threads has room for the chat beside its List, the
 * chat's column is portalled into <body> (../dev-board/list/beside-chat.tsx),
 * which the client alone renders, and only once this page is mounted and
 * knows who is signed in. So on a cold load app.js's boot step draws a
 * stand-in in its place (App._drawBootColumn, public/js/app.js): an empty
 * `.dev-ws-side` at the end of <body>, which app.css's one set of column
 * rules places and paints as the column itself. React never renders it; it
 * stands after everything the shell renders, where hydration leaves nodes
 * alone.
 *
 * The page takes it away (handOverBootStandin, from a layout effect once it
 * is mounted): at once when the page is not on screen or has no room for the
 * column, and otherwise the moment a column of its own is in <body> (the
 * chat's, or an item's panel in its place), before that frame is painted.
 *
 * 12 Dec 2026: the side panel counts as one. A request, a change, a decision
 * or a conversation open beside the List is shown in #platform-side-panel,
 * which is always in <body> and is shown by its class, and while it holds
 * the column's place the chat's own column never comes. So on a cold load of
 * such an address (a reload, a link, a returning browser's first paint) the
 * stand-in, drawn over the column's place, outlived the page: the column
 * stayed blank over the item, its loading state and the message that it
 * could not be opened.
 */

const STANDIN = 'body > [data-boot-standin]';
const COLUMN = 'body > .dev-ws-side:not([data-boot-standin]), body > #platform-side-panel:not(.hidden)';

/** Take the boot step's stand-in away, if it is there. */
export function dropBootStandin(): void {
  if (typeof document === 'undefined') return;
  for (const node of Array.from(document.querySelectorAll(STANDIN))) node.remove();
}

/**
 * Keep the stand-in while `keep` (the page on screen with room for its
 * column) until a column of the page's own is in <body>; drop it otherwise.
 * Returns the cleanup.
 */
export function handOverBootStandin(keep: boolean): () => void {
  if (typeof document === 'undefined' || !document.querySelector(STANDIN)) return () => {};
  if (!keep || document.querySelector(COLUMN) || typeof MutationObserver === 'undefined') {
    dropBootStandin();
    return () => {};
  }
  // A mutation's callback runs at the end of the task that made it, before
  // the frame is painted: the column and its stand-in never show together.
  const watch = new MutationObserver(() => {
    if (!document.querySelector(COLUMN)) return;
    watch.disconnect();
    dropBootStandin();
  });
  watch.observe(document.body, { childList: true });
  // The side panel is shown by its class, not by being added.
  const panel = document.getElementById('platform-side-panel');
  if (panel) watch.observe(panel, { attributes: true, attributeFilter: ['class'] });
  return () => watch.disconnect();
}
