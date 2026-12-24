'use strict';

// Apps that go well with a template (docs/plans/community-apps.md,
// "Suggested apps"). A template's dapp.json names up to four other templates:
//
//   "suggests": [{ "slug": "club-website-1a2b3c", "why": "A front page anyone can visit" }]
//
// They are offered on the template's page, carried through Make it when
// somebody picks them, and offered again in the community it made. Each is
// its own choice; none is picked for anybody.

const appAccess = require('./app-access');
const templateBlock = require('./app-template');

const MAX = 4;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

/** dapp.json `suggests`, held to its shape. */
function clean(raw) {
  const out = new Map();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const slug = typeof entry === 'string' ? entry : entry?.slug;
    if (typeof slug !== 'string' || !SLUG_RE.test(slug) || out.has(slug) || out.size >= MAX) continue;
    const why = typeof entry?.why === 'string' ? entry.why.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    out.set(slug, { slug, why: why || null });
  }
  return [...out.values()];
}

/** The ones that are templates now and this person may see, in the order they are named. */
async function resolve(pool, entries, user) {
  if (!entries.length) return [];
  const { rows } = await pool.query(
    `SELECT id, slug, name, created_by, self_hosted, collab_visibility, view_visibility, moderation_suspended_at,
            status, repo_url, framework, copying_allowed, template_block,
            icon_image_id, icon_emoji, icon_color, manifest_snapshot ->> 'description' AS description
       FROM apps WHERE slug = ANY($1::text[])`, [entries.map((e) => e.slug)]);
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const out = [];
  for (const { slug, why } of entries) {
    const a = bySlug.get(slug);
    if (!a || !templateBlock.blockOf(a) || !a.copying_allowed || !a.repo_url || Number(a.framework) === 2
        || !['running', 'awaiting_secrets'].includes(a.status)
        || !(await appAccess.checkAppAccess(pool, a, user, 'view'))) continue;
    out.push({
      slug, name: a.name, why: why || a.description || null,
      icon_url: a.icon_image_id ? `/app-icons/${a.icon_image_id}` : null,
      icon_emoji: a.icon_emoji || null, icon_color: a.icon_color || null,
    });
  }
  return out;
}

/** What a template suggests beside itself. `app` carries manifest_snapshot. */
function forTemplate(pool, app, user) {
  return resolve(pool, clean(app?.manifest_snapshot?.suggests).filter((e) => e.slug !== app.slug), user);
}

/**
 * What the template a community was made from suggests that the community
 * does not have yet, and is not already voting on.
 */
async function forCommunity(pool, { home, user }) {
  const { rows: [from] } = await pool.query(
    `SELECT t.slug, t.manifest_snapshot -> 'suggests' AS suggests,
            ARRAY(SELECT a.forked_from ->> 'slug' FROM apps a
                   WHERE (a.id = h.id OR a.home_app_id = h.id) AND a.forked_from IS NOT NULL)
              || ARRAY(SELECT i.payload -> 'template' ->> 'slug' FROM issues i
                        WHERE i.app_id = h.id AND i.kind = 'community_app' AND i.status = 'open') AS has
       FROM apps h JOIN apps t ON t.id = (h.forked_from ->> 'appId')::int
      WHERE h.id = $1 AND t.template_block IS NOT NULL`, [home.id]);
  if (!from) return [];
  const has = new Set((from.has || []).filter(Boolean));
  return resolve(pool, clean(from.suggests).filter((e) => !has.has(e.slug)), user);
}

module.exports = { MAX, clean, forTemplate, forCommunity };
