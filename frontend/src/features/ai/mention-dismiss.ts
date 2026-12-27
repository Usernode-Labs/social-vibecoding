/**
 * DISMISS ON A THREAD SOMEBODY NAMED YOU IN (mobile 04, 24 Nov 2026), as the
 * server keeps it (POST threads/mentions/dismiss), so a reload agrees with
 * the row taken out at once. One request for the two pages that draw the
 * row: the Homeroom bot tab (./index.tsx) and a project's All items with
 * Only your work ticked (../dev-board/list/board-list.tsx); and for its card
 * on the Needs you pages (../review-flow/review-flow.tsx). Taken, it is off
 * every number that counted it.
 *
 * Resolves true when the server took it; false when it refused or could not
 * be reached, for the caller to put the row back.
 */
import { loadCommunities, noLongerWaits } from '../workshop/community-scope';

export function postMentionDismiss(slug: string, threadId: number, demoQs = ''): Promise<boolean> {
  return fetch(`/api/apps/${encodeURIComponent(slug)}/threads/mentions/dismiss${demoQs}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ thread_id: threadId }),
  }).then((res) => {
    if (res.ok) noLongerWaits(slug, `mention:${threadId}`);
    return res.ok;
  }, () => false);
}

/**
 * The same for what Homeroom bot asked in a private chat (28 Dec 2026, POST
 * /api/conversations/homeroom-bot/asks/<message>/dismiss): out of Needs you on
 * every device, the chat as it was. `undo` brings it back. `slug` is the
 * chat's project, or empty for a chat about none.
 */
export function postAskDismiss(slug: string, messageId: number, undo = false): Promise<boolean> {
  return fetch(`/api/conversations/homeroom-bot/asks/${messageId}/dismiss`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(undo ? { undo: true } : {}),
  }).then((res) => {
    if (res.ok && undo) void loadCommunities(true);
    else if (res.ok) noLongerWaits(slug, `ask:${messageId}`);
    return res.ok;
  }, () => false);
}
