'use strict';

/**
 * Home's week, for the signed-in Home's hero (frontend/src/features/home/hero.tsx):
 * how many changes went live this week in the viewer's apps, and the newest
 * of them.
 *
 *   { changes: N, latest: { number, title, slug, name, icon, picture, liveAt } | null }
 *
 * THE VIEWER'S APPS are the ones they pinned to Home (app_favorites, not
 * hidden) and the ones whose community they are in by choice: every source
 * but 'auto', the platform's own community that every account is put in
 * (services/communities.js UNCHOSEN_COMMUNITIES_SQL says why that one does
 * not count as theirs until they take part). A pinned app they may no longer
 * see (private, and they are not in it) is left out.
 *
 * WENT LIVE is the directory's rule (services/public-app-directory.js): a
 * merged change with `live_at` set, here by when it went live, in the last
 * seven days.
 *
 * Rides on GET /api/home-panels as `week` (routes/home-panels.js), read with
 * Home's other blocks, so it costs Home no request of its own. Two indexed
 * reads over the viewer's own apps.
 */

// Required when a title is shaped, not at load: public-app-directory reaches
// app-manifest, which reaches topic-figures, which reaches journey and from
// there routes/home-panels.js, which requires this module. Loaded eagerly,
// that cycle hands topic-figures a half-built module.
function publicChangeTitle(raw) {
  return require('./public-app-directory').publicChangeTitle(raw);
}

const MINE_SQL = `
  WITH mine AS (
    SELECT a.id
      FROM apps a
      JOIN community_members m ON m.community_id = a.community_id
     WHERE m.user_id = $1 AND m.source <> 'auto'
    UNION
    SELECT a.id
      FROM app_favorites f
      JOIN apps a ON a.id = f.app_id
     WHERE f.user_id = $1 AND NOT f.hidden
       AND (a.view_visibility = 'public'
            OR EXISTS (SELECT 1 FROM community_members cm
                        WHERE cm.community_id = a.community_id AND cm.user_id = $1))
  )`;

const COUNT_SQL = `${MINE_SQL}
  SELECT COUNT(*)::int AS changes
    FROM chat_sessions cs
    JOIN apps a ON a.id = cs.app_id
   WHERE cs.app_id IN (SELECT id FROM mine)
     AND cs.status = 'merged' AND cs.live_at IS NOT NULL
     AND cs.live_at >= NOW() - INTERVAL '7 days'
     AND a.moderation_suspended_at IS NULL`;

// The newest few, so a change whose title is still a placeholder
// (publicChangeTitle) gives way to the next one.
const LATEST_SQL = `${MINE_SQL}
  SELECT cs.pr_number, COALESCE(cs.pr_title, cs.session_title) AS title, cs.live_at,
         a.slug, a.name, a.icon_emoji, a.icon_image_id, a.icon_color,
         CASE WHEN a.featured_illustration IS NOT NULL THEN ill.id END AS illustration_id
    FROM chat_sessions cs
    JOIN apps a ON a.id = cs.app_id
    LEFT JOIN app_illustrations ill ON ill.app_id = a.id
   WHERE cs.app_id IN (SELECT id FROM mine)
     AND cs.status = 'merged' AND cs.live_at IS NOT NULL
     AND cs.live_at >= NOW() - INTERVAL '7 days'
     AND cs.pr_number IS NOT NULL
     AND a.moderation_suspended_at IS NULL
   ORDER BY cs.live_at DESC, cs.id DESC
   LIMIT 5`;

function shapeLatest(row) {
  if (!row) return null;
  const title = publicChangeTitle(row.title);
  const number = Number(row.pr_number);
  if (!title || !Number.isInteger(number) || number <= 0 || typeof row.slug !== 'string') return null;
  const liveAt = row.live_at instanceof Date ? row.live_at.toISOString() : (row.live_at || null);
  return {
    number,
    title,
    slug: row.slug,
    name: row.name || row.slug,
    icon: {
      url: row.icon_image_id ? `/app-icons/${row.icon_image_id}` : null,
      emoji: row.icon_emoji || null,
      color: row.icon_color || null,
    },
    picture: row.illustration_id ? `/app-illustrations/${row.illustration_id}` : null,
    liveAt,
  };
}

/** The week for `user`: `{ changes, latest }`, both empty when nothing went live. */
async function buildWeek(pool, user) {
  const userId = user && user.id;
  if (!userId) return { changes: 0, latest: null };
  const [count, latest] = await Promise.all([
    pool.query(COUNT_SQL, [userId]),
    pool.query(LATEST_SQL, [userId]),
  ]);
  const changes = Number(count.rows[0] && count.rows[0].changes) || 0;
  let newest = null;
  for (const row of latest.rows) {
    newest = shapeLatest(row);
    if (newest) break;
  }
  return { changes, latest: changes > 0 ? newest : null };
}

// The staging demo (?demo=1): a week with three changes, the newest on the
// demo app, for the declared checks. `week=none` is a quiet week. Read-only.
function demoWeek(opts) {
  if (opts && opts.week === 'none') return { changes: 0, latest: null, demo: true };
  return {
    changes: 3,
    latest: {
      number: 1,
      title: 'Trails can be sorted by length',
      slug: 'demo-trail-log',
      name: 'Trail log (demo)',
      icon: { url: null, emoji: '🥾', color: '#cfe6ff' },
      picture: null,
      liveAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    },
    demo: true,
  };
}

module.exports = { buildWeek, demoWeek, shapeLatest, COUNT_SQL, LATEST_SQL };
