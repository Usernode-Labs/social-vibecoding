// A community's own name (docs/plans/community-apps.md, "Its name"): writing
// it, in the transaction that decides its vote. With none, a community is
// called by its first app's name. services/community-name.js reads and asks.

import type { Queryable } from './db.ts';

// As an app's name (services/app-manifest.js).
export const NAME_MIN = 3;
export const NAME_MAX = 64;

/** A name as it is kept: one line, single spaces. */
export const cleanName = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** Why a passed vote could not set its name, or null. `name: null` drops the community's own. */
export function nameRefusal(payload: { name?: unknown } | null): string | null {
  if (payload?.name === null) return null;
  const name = cleanName(payload?.name);
  return name.length >= NAME_MIN && name.length <= NAME_MAX ? null : 'missing_community_name';
}

export async function setCommunityName(db: Queryable, homeAppId: number, name: unknown): Promise<void> {
  await db.query(
    'UPDATE communities SET name = $2 WHERE id = (SELECT community_id FROM apps WHERE id = $1)',
    [homeAppId, cleanName(name) || null]);
}
