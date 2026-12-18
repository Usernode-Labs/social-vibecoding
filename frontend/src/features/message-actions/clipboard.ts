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

/**
 * The hidden textarea alone; also the invite sheet's last resort
 * (first-session/copy-invite.ts).
 *
 * `execCommand('copy')` copies whatever the page has selected, and a
 * textarea's `select()` does not always take (iOS ignores it on a readonly
 * field, and some WebViews without focus). A press that left a button's own
 * words selected then copied those words: request #7324 pasted "Copy link"
 * instead of the invite's address. So the copy event is answered with the
 * text itself, whatever is selected, and the textarea is focused and fully
 * selected only for browsers that do not fire that event. Focus goes back
 * where it was.
 */
export function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const before = document.activeElement as HTMLElement | null;
  let area: HTMLTextAreaElement | null = null;
  let given = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    given = true;
  };
  try {
    area = document.createElement('textarea');
    area.value = text;
    // Not readonly: iOS will not select a readonly field. No keyboard and
    // no zoom on its brief focus instead.
    area.setAttribute('aria-hidden', 'true');
    area.setAttribute('inputmode', 'none');
    area.style.fontSize = '16px';
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);
    try { area.focus({ preventScroll: true }); } catch { /* not focusable here */ }
    area.select();
    area.setSelectionRange(0, text.length);
    document.addEventListener('copy', onCopy, true);
    const copied = document.execCommand('copy');
    // Without the event, only a selection that is the text itself counts.
    return copied && (given || (area.selectionStart === 0 && area.selectionEnd === text.length));
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
    if (area) area.remove();
    try { before?.focus?.({ preventScroll: true }); } catch { /* gone */ }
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
 * title and picture, and opens the same page in the app. A request's page
 * (`/app/<slug>/dev/issues/<N>`) is copied the same way, for its own card.
 */
const CHANGE_ROUTE_RE = /^app\/[a-z0-9][a-z0-9-]{0,254}\/dev\/(?:changes|proposals|issues)\/\d+(?:\/\d+)?$/;

export function absoluteLink(hash: string): string {
  const { origin, pathname } = window.location;
  const route = hash.startsWith('#') ? hash.slice(1) : hash;
  if (pathname === '/' && CHANGE_ROUTE_RE.test(route)) return `${origin}/${route}`;
  return `${origin}${pathname}#${route}`;
}
