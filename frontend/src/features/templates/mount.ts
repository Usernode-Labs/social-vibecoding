/**
 * The legacy → React seam for templates, and the one listener they need at
 * the entry (main.tsx imports this for the side effect, as it does
 * ../auth/communities-first-run.js):
 *
 *   - `window.UsernodeReact.templates`, which public/js/app-view.js calls by
 *     name when an app's frame says what was picked in its demo
 *     (handleTemplateBridgeMessage → ./picks.js keepPicksMessage), and when
 *     an open app's record lands (open → ./open-record.js noteOpenRecord);
 *   - on `sv:authed`, the make screen for somebody who pressed "Use as
 *     template" before they had signed in (./start.ts resumeTemplateUse).
 *     The first session's island publishes its door from an effect, so on a
 *     document that booted signed in the door may not be there in the same
 *     tick: it is tried again for a few seconds, then let go.
 *
 * The `typeof window` guard is load-bearing: the prerender pass evaluates
 * this module graph in Node.
 */

import { noteOpenRecord } from './open-record.js';
import { keepPicksMessage, readPicks, savePicks } from './picks.js';
import { peekTemplateUse, resumeTemplateUse } from './start';

const RETRY_MS = 250;
const RETRIES = 20;

function resumeSoon(left: number = RETRIES): void {
  if (resumeTemplateUse()) return;
  // Nothing noted, or a new account's own make screen is to take it: done.
  if (!peekTemplateUse() || left <= 0) return;
  const user = (window as unknown as { App?: { user?: { needsCommunitiesChoice?: boolean } | null } }).App?.user;
  if (!user || user.needsCommunitiesChoice === true) return;
  window.setTimeout(() => resumeSoon(left - 1), RETRY_MS);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const w = window as unknown as { UsernodeReact?: Record<string, unknown> };
  w.UsernodeReact = w.UsernodeReact || {};
  w.UsernodeReact.templates = { keepPicksMessage, savePicks, readPicks, noteOpenRecord };
  // A tick after the shell's own first-run steps have had their turn.
  document.addEventListener('sv:authed', () => { window.setTimeout(() => resumeSoon(), 0); });
}
