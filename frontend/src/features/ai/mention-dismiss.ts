/**
 * DISMISS ON A THREAD SOMEBODY NAMED YOU IN (mobile 04, 24 Nov 2026), as the
 * server keeps it (POST threads/mentions/dismiss), so a reload agrees with
 * the row taken out at once. One request for the two pages that draw the
 * row: the Homeroom bot tab (./index.tsx) and a project's All items with
 * Only your work ticked (../dev-board/list/board-list.tsx).
 *
 * Resolves true when the server took it; false when it refused or could not
 * be reached, for the caller to put the row back.
 */
export function postMentionDismiss(slug: string, threadId: number, demoQs = ''): Promise<boolean> {
  return fetch(`/api/apps/${encodeURIComponent(slug)}/threads/mentions/dismiss${demoQs}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ thread_id: threadId }),
  }).then((res) => res.ok, () => false);
}
