// What a community with more than one app is to the rules
// (docs/plans/community-apps.md): whose creator decides, whose groups are
// read, and how many apps it may have. services/community-apps.js uses the
// same reads.

import type { Queryable } from './db.ts';

/** The app that is the community's face: itself, or the first app it was added beside. */
export const homeIdSql = (a: string): string => `COALESCE(${a}.home_app_id, ${a}.id)`;

/**
 * Who `creator` is in an app's rule: the community's own creator. On an
 * added app that is not whoever asked for it, so an ask cannot be answered
 * by the one who made it.
 */
export const founderSql = (a: string): string =>
  `CASE WHEN ${a}.home_app_id IS NULL THEN ${a}.created_by
        ELSE (SELECT home.created_by FROM apps home WHERE home.id = ${a}.home_app_id) END`;

// The groups an app keeps (#6669), read live: the app's own list, else the
// first app's, whose organizers are the community's. Never another added
// app's, which would let a change there decide who approves here.
const KEPT_GROUPS_SQL = `
  SELECT DISTINCT ON (g.key) g.key, g.reported_at,
         ARRAY(SELECT m.user_id FROM app_group_members m WHERE m.group_id = g.id) AS ids
    FROM apps a
    JOIN app_groups g ON g.app_id IN (a.id, a.home_app_id)
   WHERE a.id = $1 AND g.key = ANY($2::text[])
   ORDER BY g.key, (g.app_id = a.id) DESC`;

export interface KeptGroup { ids: number[]; reportedAt: Date | string | null }

export async function readKeptGroups(db: Queryable, appId: number, keys: string[]): Promise<Map<string, KeptGroup>> {
  const kept = new Map<string, KeptGroup>();
  if (!keys.length) return kept;
  const { rows } = await db.query(KEPT_GROUPS_SQL, [appId, keys]);
  for (const r of rows) {
    kept.set(r.key, {
      ids: ((r.ids || []) as unknown[]).map(Number).filter(Number.isFinite),
      reportedAt: r.reported_at || null,
    });
  }
  return kept;
}

/** How many apps one community may have (COMMUNITY_APPS_MAX, eight unless set). */
export const DEFAULT_APPS_MAX = 8;
export function appsMax(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.COMMUNITY_APPS_MAX);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_APPS_MAX;
}

/** A community's apps, first one first. One that failed to be made holds no place. */
export async function appsUsed(db: Queryable, homeAppId: number): Promise<number> {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM apps
      WHERE (id = $1 OR home_app_id = $1) AND status <> 'error'`, [homeAppId]);
  return Number(rows[0]?.n) || 0;
}

export type LinkKind = 'code' | 'address';
export const isLinkKind = (v: unknown): v is LinkKind => v === 'code' || v === 'address';

export interface AddPayload {
  name?: string; purpose?: string; icon?: string | null;
  template?: { slug?: string } | null; link?: LinkKind | null;
}

/** Why a passed vote to add an app could not add it now, or null. */
export async function addRefusal(db: Queryable, homeAppId: number, p: AddPayload): Promise<string | null> {
  if (!String(p.name || '').trim()) return 'missing_name';
  if (await appsUsed(db, homeAppId) >= appsMax()) return 'community_full';
  if (p.template) {
    const { rows } = await db.query(
      'SELECT 1 FROM apps WHERE slug = $1 AND template_block IS NOT NULL AND repo_url IS NOT NULL', [String(p.template.slug || '')]);
    if (!rows.length) return 'template_gone';
  }
  return null;
}
