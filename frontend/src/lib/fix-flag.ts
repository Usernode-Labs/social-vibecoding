/**
 * The Homeroom bot tab's Fix it opens its change's page with `?fix=<change
 * id>` after the route. Whoever opens the route holds the flag for the page
 * and opens it without: the router for a page's own address (public/js/app.js
 * `fragQuery`), the column for one it draws beside All workshop threads
 * (features/side-panel/controller.ts open, holdFixFlag). The page reads it
 * once (features/dev-board/topic/failed-checks.ts).
 */

/** Pure: the change a route asks Fix it for, and the route without the flag. */
export function readFixFlag(hash: string): { changeId: number; rest: string } | null {
  const raw = String(hash || '');
  const at = raw.indexOf('?');
  if (at === -1) return null;
  const params = new URLSearchParams(raw.slice(at + 1));
  const changeId = Number(params.get('fix'));
  if (!Number.isSafeInteger(changeId) || changeId <= 0) return null;
  params.delete('fix');
  const query = params.toString();
  return { changeId, rest: `${raw.slice(0, at)}${query ? `?${query}` : ''}` };
}

/** Pure: a page's route with Fix it asked for `changeId`. */
export function withFixFlag(href: string, changeId: number | null | undefined): string {
  const id = Number(changeId);
  if (!href || !Number.isSafeInteger(id) || id <= 0) return href;
  return `${href}${href.includes('?') ? '&' : '?'}fix=${id}`;
}

/**
 * Hold Fix it for `changeId`'s thread, as the router holds a page address's
 * own flag (public/js/app.js restoreFromHash): the thread's Fix it takes it
 * once (../features/dev-board/topic/failed-checks.ts takeFlag). For a route
 * that is not the page's own address: the column's (../features/side-panel/
 * controller.ts open).
 */
export function holdFixFlag(changeId: number): void {
  if (typeof window === 'undefined' || !Number.isSafeInteger(changeId) || changeId <= 0) return;
  (window as unknown as { __usernodeFixFlag?: { changeId: number; at: number } | null }).__usernodeFixFlag = { changeId, at: Date.now() };
  try { window.dispatchEvent(new Event('usernode:fix-flag')); } catch { /* read when its Fix it is drawn */ }
}
