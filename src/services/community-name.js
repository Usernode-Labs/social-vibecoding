'use strict';

// What a community is called (docs/plans/community-apps.md, "Its name"): the
// name it set for itself, else its first app's. A query that names one calls
// community_name(app id) (db/migrations/community-names.sql); here is the
// name it set, and how a member asks for another, or for none of its own: the
// first app's rule decides (community-decisions.js).

const communities = require('./communities');
const decisions = require('./community-decisions');

const rules = () => require('../workflow/rules/community-name.ts');
const KIND = 'community_name';

/** The name the community set for itself, or null. */
async function ownName(db, communityId) {
  if (communityId == null) return null;
  const { rows } = await db.query('SELECT name FROM communities WHERE id = $1', [communityId]);
  return rows[0]?.name || null;
}

/** The question about its name still open, or null. */
async function openAsk(db, home) {
  const [open] = await decisions.openOf(db, home.id, KIND);
  return open ? {
    issueId: open.id, name: open.payload?.name || null,
    href: decisions.pagePath(home.slug, open.id), askedBy: open.asked_by || null,
  } : null;
}

const refuse = (status, code, error) => ({ ok: false, status, code, error });

/**
 * Ask for the community to be called `name`, or by its first app's name again
 * (null or blank). `home` is its first app. Resolves as decisions.ask.
 */
async function ask(pool, { home, user, name, deps }) {
  const { NAME_MIN, NAME_MAX, cleanName } = rules();
  if (home.self_hosted) return refuse(409, 'not_here', 'Homeroom keeps its name.');
  if (!(await communities.isMember(pool, home.id, user.id))) {
    return refuse(403, 'join_required', 'Join the community to change its name.');
  }
  const next = cleanName(name) || null;
  if (next && next.length < NAME_MIN) return refuse(400, 'bad_name', `Name must be at least ${NAME_MIN} characters.`);
  if (next && next.length > NAME_MAX) return refuse(400, 'bad_name', `Name must be ${NAME_MAX} characters or fewer.`);
  const now = await ownName(pool, home.community_id);
  if (!now) {
    const { rows } = await pool.query('SELECT 1 FROM apps WHERE home_app_id = $1 LIMIT 1', [home.id]);
    if (!rows.length) return refuse(409, 'one_app', 'A community with one app is called by that app\'s name.');
  }
  if (next === (now || (next ? home.name : null))) {
    return refuse(409, 'same_name', next ? 'The community is already called that.' : 'The community is already called by its first app\'s name.');
  }
  return decisions.ask(pool, {
    app: home, user, deps, kind: KIND,
    title: next ? `Call the community ${next}` : `Call the community ${home.name}, after its first app`,
    description: null,
    payload: { name: next, oldName: now || home.name },
    refuse: async (db, open) => (open.length
      ? { status: 409, code: 'already_asked', error: 'Another name is already being voted on.', href: decisions.pagePath(home.slug, open[0].id) }
      : null),
  });
}

module.exports = { KIND, ownName, openAsk, ask };
