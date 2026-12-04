/**
 * Copy text for the ⋯ menu's Copy text / Copy link (#2387), and say so.
 *
 * The async Clipboard API where the page may use it, else a hidden textarea
 * and `execCommand('copy')` — the one path that still works inside the
 * native shell's WebView on older Android, where `navigator.clipboard` is
 * present but refuses. The toast is the kit's (`PlatformUI.toast`), so the
 * confirmation looks like every other one in the shell.
 */
import { t } from '../../lib/i18n/runtime';

export async function copyToClipboard(text: string, done?: string): Promise<boolean> {
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch { ok = false; }
  if (!ok) ok = legacyCopy(text);
  toast(ok ? (done ?? t('messages:clipboard.copied')) : t('messages:clipboard.failed'));
  return ok;
}

/** The hidden textarea alone; also the invite sheet's last resort (first-session/copy-invite.ts). */
export function legacyCopy(text: string): boolean {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

export function toast(text: string): void {
  const kit = (window as unknown as { PlatformUI?: { toast?: (message: string) => void } }).PlatformUI;
  kit?.toast?.(text);
}

/**
 * An absolute link to a place in this app: the shell's own origin and path,
 * with the hash route. The query string is dropped — it carries the staging
 * token and the demo flag, neither of which belongs in a link someone pastes.
 *
 * A change's page is copied as its clean path (`/app/<slug>/dev/changes/<N>`)
 * instead (request 7407): a browser never sends what follows `#` to the
 * server, so a link previewer (Slack, iMessage, X) fetching a `#app/…` link
 * gets the front page and its card. The path is served with the change's own
 * title, status and picture, and opens the same page in the app.
 */
const CHANGE_ROUTE_RE = /^app\/[a-z0-9][a-z0-9-]{0,254}\/dev\/(?:changes|proposals)\/\d+(?:\/\d+)?$/;

export function absoluteLink(hash: string): string {
  const { origin, pathname } = window.location;
  const route = hash.startsWith('#') ? hash.slice(1) : hash;
  if (pathname === '/' && CHANGE_ROUTE_RE.test(route)) return `${origin}/${route}`;
  return `${origin}${pathname}#${route}`;
}
