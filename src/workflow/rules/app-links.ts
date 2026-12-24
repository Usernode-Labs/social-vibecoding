// A private app's public link: why one cannot be turned on, and turning it
// on, in the transaction that decides its vote (docs/plans/community-apps.md,
// "Public links"). services/app-links.js is everything else about a link.

import { randomBytes } from 'node:crypto';
import type { Queryable } from './db.ts';
import { isLinkKind } from './community-apps.ts';
import type { LinkKind } from './community-apps.ts';

// 128 bits, as an invite link's.
export const newLinkCode = (): string => randomBytes(16).toString('base64url');

export async function linkRefusal(db: Queryable, appId: number, payload: { linkKind?: unknown } | null): Promise<string | null> {
  const kind = payload?.linkKind;
  if (!isLinkKind(kind)) return 'missing_link';
  const { rows: [app] } = await db.query(
    `SELECT a.view_visibility,
            EXISTS (SELECT 1 FROM app_public_links l
                     WHERE l.app_id = a.id AND l.kind = $2 AND l.turned_off_at IS NULL) AS live
       FROM apps a WHERE a.id = $1`, [appId, kind]);
  if (app?.view_visibility === 'public') return 'app_is_public';
  return app?.live ? 'link_is_on' : null;
}

/** Turn one on. One already on stays as it is, so a repeat changes nothing. */
export async function turnLinkOn(
  db: Queryable, link: { appId: number; kind: LinkKind; issueId: number | null; createdBy: number | null },
): Promise<void> {
  await db.query(
    `INSERT INTO app_public_links (app_id, kind, code, issue_id, created_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (app_id, kind) WHERE turned_off_at IS NULL DO NOTHING`,
    [link.appId, link.kind, link.kind === 'code' ? newLinkCode() : null, link.issueId, link.createdBy]);
}
