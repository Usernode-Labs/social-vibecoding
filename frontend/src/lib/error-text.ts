/**
 * What to show a person when something failed (#7399).
 *
 * Every member screen shows the same kind of failure in the same words. The
 * raw material — `err.message` — is often not a sentence anybody wrote for a
 * person: the browser's own "Failed to fetch", a status number ("HTTP 500"),
 * a proxy's error page, a bare snake_case code. This decides which of those is
 * shown as written and which becomes one of two plain sentences.
 *
 * It returns:
 *   - a sentence Homeroom's server wrote, unchanged (such as "Only members
 *     can vote on this"), because it says something the person can act on;
 *   - "Couldn't reach Homeroom. Check your connection and try again." for a
 *     failure to connect;
 *   - the caller's fallback, or "Something went wrong on our side. Try again
 *     in a moment." for everything technical.
 *
 * Published at module scope as `window.PlatformErrorText`, the same way
 * `lib/offline.ts` publishes `window.Offline`, so the classic scripts reach it
 * through `PlatformUI.errorText` (public/js/platform-ui.js).
 */

import { t } from './i18n/runtime';

/** The browser's own words for "the request never reached the server". */
const UNREACHABLE = /\bFailed to fetch\b|\bLoad failed\b|\bNetworkError\b|FetchEvent\.respondWith|The Internet connection appears to be offline/i;
/** A status number printed as words. */
const HTTP_STATUS = /\bHTTP \d{3}\b/;
/** A fetch wrapper's own "Request failed (502)" / "Upload failed (413)". */
const FAILED_STATUS = /^(?:Request|Upload) failed \(\d{3}\)/;
/** A bare machine code, such as `not_found` or `join_required`. */
const MACHINE_CODE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;
/** A web page's source, which a proxy or a wrong address returns. */
const HTML_BODY = /<html|<!doctype/i;

function messageOf(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return '';
}

export function plainErrorText(err: unknown, fallback?: string): string {
  const generic = fallback || t('core:error.generic');
  if (err == null) return generic;

  const message = messageOf(err).trim();

  // A connection that never reached Homeroom, whatever the browser calls it.
  if (err instanceof TypeError || UNREACHABLE.test(message)) return t('core:error.unreachable');
  // A browser abort, timeout or network error, whether it is a DOMException
  // or an Error that carries the same name.
  if (err && typeof (err as { name?: unknown }).name === 'string'
      && /^(?:AbortError|TimeoutError|NetworkError)$/.test((err as { name: string }).name)) {
    return t('core:error.unreachable');
  }

  // Technical text is never shown: a status number, a bare code, a web page,
  // a body that would not parse, or nothing at all.
  if (!message || HTTP_STATUS.test(message) || FAILED_STATUS.test(message)
      || MACHINE_CODE.test(message) || HTML_BODY.test(message)) {
    return generic;
  }
  if (err instanceof SyntaxError) return generic;

  // A sentence the server wrote for a person.
  return message;
}

// The classic scripts' seam (public/js/platform-ui.js `PlatformUI.errorText`).
// Module scope, like `window.Offline`, so it exists before any legacy module's
// init() can ask for it.
(globalThis as unknown as { PlatformErrorText?: typeof plainErrorText }).PlatformErrorText = plainErrorText;
