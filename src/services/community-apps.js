'use strict';

// A community with more than one app (docs/plans/community-apps.md).
//
// The first app is the community's face: its page is the community's page,
// and what is asked of the whole community is asked on it. An app added
// later points at it (apps.home_app_id) and has the same people and
// audience, held by triggers (db/migrations/community-apps.sql).
//
//   homeOf    the first app of an app's community (itself, for a community
//             with one app)
//   shelf     the community's apps, as its page lists them
//   ask       a member asks for another app; the first app's rule decides
//             (community-decisions.js), at once for somebody alone in it
//   make      the yes: one vote makes one app, run as work by the governance
//             machine (workflow/governance-proposal/services.ts)

const crypto = require('crypto');
const log = require('./logger');
const appAccess = require('./app-access');
const communities = require('./communities');
const { changeHref } = require('./change-destination');
const createOptions = require('./create-options');
const decisions = require('./community-decisions');
const communityName = require('./community-name');
const templateBlock = require('./app-template');
const links = require('./app-links');
const { governanceKindsSql } = require('./governance-kinds');
const { draftSessionSql } = require('./live-drafts');
const { planRecordSql } = require('./request-specs');

const rules = () => require('../workflow/rules/community-apps.ts');

const NAME_MAX = 60;
const PURPOSE_MAX = 3000;
const ICON_MAX = 16;

// The two ready starts beside the templates. What each is for is written on
// the form in the person's own language; what the bot has to know to build
// one is here.
const STARTERS = Object.freeze({
  website: 'This is the community\'s website: the page somebody outside the community reads first. '
    + 'People with no account open it as guests, so every page works for a guest, and it never shows '
    + 'a member\'s name, contact details or notes to one. Members edit its words and pictures in the app.',
  newsletter: 'This is the community\'s newsletter. Issues are written and kept in the app, and sent with '
    + 'Homeroom\'s own email service ("Email to subscribers" in the app conventions): the app never sees '
    + 'an email address, and Homeroom adds the unsubscribe link. Show how many subscribe, a link to the '
    + 'subscribe page, each issue\'s preview, and a Send button that says how many people it goes to and '
    + 'asks once before sending.',
});

/** The first app of an app's community. `app` carries id and home_app_id. */
async function homeOf(pool, app) {
  if (app.home_app_id === undefined) throw new Error('homeOf needs home_app_id');
  if (app.home_app_id === null) return app;
  const { rows } = await pool.query(
    `SELECT id, slug, created_by, self_hosted, collab_visibility, view_visibility, moderation_suspended_at,
            community_id, home_app_id, name, locked, status
       FROM apps WHERE id = $1`, [app.home_app_id]);
  return rows[0];
}

/** The community's apps, first one first, for somebody who may see them. */
async function appsOf(db, homeId) {
  const { rows } = await db.query(
    `SELECT a.id, a.slug, a.name, a.status, a.home_app_id, a.icon_image_id, a.icon_emoji, a.icon_color,
            a.view_visibility, a.manifest_snapshot ->> 'description' AS description, a.created_at,
            art.id AS art_id, art.dark_id AS art_dark_id,
            asker.username AS added_by,
            ARRAY(SELECT l.kind FROM app_public_links l
                   WHERE l.app_id = a.id AND l.turned_off_at IS NULL ORDER BY l.kind) AS links
       FROM apps a
       LEFT JOIN issues i ON i.id = a.added_by_issue_id
       LEFT JOIN users asker ON asker.id = i.created_by
       LEFT JOIN app_illustrations art ON art.app_id = a.id AND a.featured_illustration IS NOT NULL
      WHERE a.id = $1 OR a.home_app_id = $1
      ORDER BY (a.home_app_id IS NOT NULL), a.id`, [homeId]);
  return rows;
}

function shelfRow(a) {
  return {
    id: a.id,
    slug: a.slug,
    name: a.name,
    status: a.status,
    home: a.home_app_id == null,
    description: a.description || null,
    icon_url: a.icon_image_id ? `/app-icons/${a.icon_image_id}` : null,
    icon_emoji: a.icon_emoji || null,
    icon_color: a.icon_color || null,
    // The picture its group voted in, for its card on the shelf.
    cover: a.art_id ? {
      illustration_url: `/app-illustrations/${a.art_id}`,
      illustration_dark_url: a.art_dark_id ? `/app-illustrations/${a.art_dark_id}` : null,
    } : null,
    // Who can open it: anybody, members and whoever has a link, or members.
    opens: a.view_visibility !== 'private' ? 'anyone' : a.links.length ? 'link' : 'members',
    added_by: a.added_by || null,
  };
}

/**
 * The shelf: `apps`, `slots` ({ used, max }), what is being voted on
 * (`asked`) and whether this person may ask for another (`canAdd`).
 */
async function shelf(pool, { app, user }) {
  const home = await homeOf(pool, app);
  const [apps, open, member, ownName, naming] = await Promise.all([
    appsOf(pool, home.id),
    decisions.openOf(pool, home.id, 'community_app'),
    user ? communities.isMember(pool, home.id, user.id) : false,
    communityName.ownName(pool, home.community_id),
    communityName.openAsk(pool, home),
  ]);
  const max = rules().appsMax();
  const used = apps.filter((a) => a.status !== 'error').length;
  const takesPart = !!user && (member || !!user.isAdmin) && !home.self_hosted;
  const sees = member || !!user?.isAdmin;
  return {
    home: home.slug,
    // What the community is called, and the name it set for itself, if any.
    name: ownName || apps[0]?.name || home.name,
    ownName,
    naming: sees ? naming : null,
    canName: member && !home.self_hosted && (apps.length > 1 || !!ownName),
    apps: apps.map(shelfRow),
    slots: { used, max },
    asked: sees ? open.map((i) => ({
      issueId: i.id, name: i.payload?.name || i.title, icon: i.payload?.icon || null,
      href: decisions.pagePath(home.slug, i.id), askedBy: i.asked_by || null,
    })) : [],
    canAdd: takesPart && used + open.length < max,
    full: used + open.length >= max,
  };
}

// $1 the first app, $2 the most rows of each app. What is open on the apps
// added beside it: changes up for a vote or shared while they are made, open
// decisions, and the requests nobody has such a change for. A posted plan is
// no change, and a live draft is none until it is proposed, as every other
// list reads them (ai-work.js THREADS_SQL).
const OPEN_ROWS = 8;
const OPEN_WORK_SQL = `
  WITH beside AS (
    SELECT id, slug FROM apps WHERE home_app_id = $1 AND moderation_suspended_at IS NULL
  ), changes AS (
    SELECT b.slug, cs.app_id, cs.thread_id, cs.id, cs.pr_number AS number,
           COALESCE(NULLIF(cs.pr_title, ''), NULLIF(cs.session_title, ''), '') AS title,
           u.username AS by, cs.last_activity_at AS at,
           CASE WHEN cs.status = 'promoted' THEN 'vote' WHEN cs.status = 'merging' THEN 'going' ELSE 'making' END AS stage
      FROM beside b
      JOIN chat_sessions cs ON cs.app_id = b.id
      LEFT JOIN users u ON u.id = cs.user_id
     WHERE cs.is_headless = FALSE AND NOT ${planRecordSql('cs')} AND NOT ${draftSessionSql('cs')}
       AND (cs.status IN ('promoted', 'merging') OR (cs.status IN ('active', 'paused') AND cs.shared_at IS NOT NULL))
  ), work AS (
    SELECT 'change' AS kind, slug, id, number, title, by, at, stage FROM changes
    UNION ALL
    SELECT 'decision', b.slug, i.id, NULL, i.title, u.username, i.created_at, 'vote'
      FROM beside b JOIN issues i ON i.app_id = b.id LEFT JOIN users u ON u.id = i.created_by
     WHERE i.status = 'open' AND ${governanceKindsSql('i')}
    UNION ALL
    SELECT 'request', b.slug, r.id, r.number, r.title, COALESCE(u.username, NULLIF(r.author_login, '')), r.updated_at, 'open'
      FROM beside b JOIN requests r ON r.app_id = b.id LEFT JOIN users u ON u.id = r.created_by
     WHERE r.state = 'open'
       AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.app_id = r.app_id AND c.thread_id = r.thread_id)
  )
  SELECT * FROM (
    SELECT work.*, COUNT(*) OVER (PARTITION BY slug)::int AS total,
           ROW_NUMBER() OVER (PARTITION BY slug ORDER BY (stage = 'vote') DESC, at DESC NULLS LAST) AS place
      FROM work) ranked
   WHERE place <= $2
   ORDER BY slug, place`;

/**
 * What is open on a community's other apps, for All in its Workshop, whose
 * list is its first app's: { apps: { slug: { total, rows } } }. Whoever may
 * see the first app may see these: the audience is the community's.
 */
async function openWork(pool, { home }) {
  const { rows } = await pool.query(OPEN_WORK_SQL, [home.id, OPEN_ROWS]);
  const apps = {};
  for (const { slug, total, place, ...row } of rows) {
    const app = (apps[slug] ||= { total, rows: [] });
    app.rows.push({
      kind: row.kind, id: Number(row.id), number: row.number == null ? null : Number(row.number),
      title: row.title, by: row.by || null, at: row.at, stage: row.stage,
      href: row.kind === 'request' ? `#app/${encodeURIComponent(slug)}/dev/issues/${Number(row.number)}`
        : row.kind === 'decision' ? decisions.pagePath(slug, row.id)
          : changeHref(slug, row.id, row.number),
    });
  }
  return { apps };
}

/**
 * What a list of app rows says about their communities, set on the rows: an
 * added app's names its community (`home_slug`, its first app's, and
 * `home_name`), and a first app's lists the ones added beside it
 * (`added_apps`) and carries the name the community set for itself
 * (`community_name`, null for none). Rows need `id` and `home_app_id`.
 */
async function attachShelves(db, rows) {
  if (!rows.length) return rows;
  const homes = [...new Set(rows.map((r) => Number(r.home_app_id || r.id)))];
  const { rows: added } = await db.query(
    `SELECT a.id, a.slug, a.name, a.status, a.icon_image_id, a.icon_emoji, a.icon_color,
            a.home_app_id, home.slug AS home_slug, community_name(a.id) AS home_name
       FROM apps a JOIN apps home ON home.id = a.home_app_id
      WHERE a.home_app_id = ANY($1::int[]) AND a.moderation_suspended_at IS NULL
      ORDER BY a.id`, [homes]);
  const { rows: named } = await db.query(
    `SELECT a.id, c.name FROM apps a JOIN communities c ON c.id = a.community_id
      WHERE a.id = ANY($1::int[]) AND c.name IS NOT NULL`, [homes]);
  for (const row of rows) {
    const own = row.home_app_id ? added.find((a) => Number(a.id) === Number(row.id)) : null;
    if (own) Object.assign(row, { home_slug: own.home_slug, home_name: own.home_name });
    else row.community_name = named.find((n) => Number(n.id) === Number(row.id))?.name || null;
    const beside = row.home_app_id ? [] : added.filter((a) => Number(a.home_app_id) === Number(row.id));
    if (beside.length) {
      row.added_apps = beside.map((a) => ({
        slug: a.slug, name: a.name, status: a.status,
        icon_url: a.icon_image_id ? `/app-icons/${a.icon_image_id}` : null,
        icon_emoji: a.icon_emoji || null, icon_color: a.icon_color || null,
      }));
    }
  }
  return rows;
}

/** Whether other apps stand on this one: it stays while they do. */
async function hasAdded(db, appId) {
  const { rows } = await db.query('SELECT 1 FROM apps WHERE home_app_id = $1 LIMIT 1', [appId]);
  return rows.length > 0;
}

function text(value, max) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim().slice(0, max) : '';
}

const refuse = (status, error, code) => ({ ok: false, status, error, code });

/** The template an ask names, held to what it offers, or a refusal. */
async function templateFor(pool, user, asked) {
  const { rows: [source] } = await pool.query(
    `SELECT id, slug, created_by, self_hosted, collab_visibility, view_visibility, moderation_suspended_at,
            name, status, repo_url, framework, copying_allowed, template_block, icon_emoji,
            manifest_snapshot ->> 'description' AS description
       FROM apps WHERE slug = $1`, [String(asked.slug || '')]);
  const block = source && templateBlock.blockOf(source);
  if (!block || !(await appAccess.checkAppAccess(pool, source, user, 'view'))) {
    return refuse(404, 'That template is not offered any more.', 'template_gone');
  }
  if (source.self_hosted || Number(source.framework) === 2 || !source.repo_url
      || !['running', 'awaiting_secrets'].includes(source.status) || !source.copying_allowed) {
    return refuse(409, 'That template cannot be used right now.', 'template_not_ready');
  }
  // Who gets in and who approves are the community's, so they are not asked:
  // only what the template's own options are.
  const parsed = templateBlock.parseSetup(block, { picks: asked.picks || {} });
  if (parsed.error) return refuse(400, parsed.error, parsed.code);
  return { ok: true, source, setup: parsed.setup };
}

/**
 * Ask for another app. `body`: { name, purpose, icon, starter, template:
 * { slug, picks }, link: 'code' | 'address' }. Resolves as decisions.ask.
 */
async function ask(pool, config, { app, user, body = {}, deps = {} }) {
  const home = await homeOf(pool, app);
  if (home.self_hosted) return refuse(409, 'Homeroom itself holds no other apps.', 'not_here');
  if (!(await communities.isMember(pool, home.id, user.id))) {
    return refuse(403, 'Join the community to add an app to it.', 'join_required');
  }
  const starter = Object.hasOwn(STARTERS, body.starter) ? body.starter : null;
  let template = null;
  if (body.template) {
    const found = await templateFor(pool, user, body.template);
    if (!found.ok) return found;
    template = found;
  }
  const name = text(body.name, NAME_MAX) || template?.source.name || '';
  const purpose = text(body.purpose, PURPOSE_MAX) || template?.source.description || '';
  if (!require('./app-manifest').buildAppSlug(name, '000000')) return refuse(400, 'Give the app a name.', 'missing_name');
  const link = body.link == null || body.link === '' ? null : body.link;
  if (link !== null && !links.KINDS.includes(link)) return refuse(400, 'Pick a link with a code, or the app\'s own address.', 'bad_link');
  if (!template) {
    const homeroomBotDm = require('./homeroom-bot-dm');
    if (!homeroomBotDm.normalizeBrief(purpose)) return refuse(400, 'Say in a sentence or two what it is for.', 'missing_purpose');
    const locked = await require('./homeroom-bot-verified').refusalFor(pool, user);
    if (locked) return { ok: false, status: locked.status, error: locked.error, code: locked.code, signals: locked.signals };
  }
  const maxApps = user.canAdminWrite ? 0 : await require('./app-limit').effective(pool, config);
  if (maxApps > 0) {
    const { rows: [n] } = await pool.query("SELECT COUNT(*)::int AS n FROM apps WHERE status <> 'error'");
    if (n.n >= maxApps) {
      const limits = require('./platform-limit-alerts');
      limits.nudge(pool, config, 'apps');
      limits.noteRefusal(pool, config, 'apps', user.id);
      return refuse(429, `This server is at its app limit (${maxApps}). Ask an admin to remove an app or raise the limit.`, 'server_full');
    }
  }

  const max = rules().appsMax();
  return decisions.ask(pool, {
    app: home, user, deps, kind: 'community_app',
    title: `Add ${name} to ${await communityName.ownName(pool, home.community_id) || home.name}`,
    description: purpose,
    payload: {
      name, purpose, link, starter,
      icon: text(body.icon, ICON_MAX) || template?.source.icon_emoji || null,
      template: template ? { slug: template.source.slug, name: template.source.name, setup: template.setup } : null,
    },
    refuse: async (db, open) => (
      await rules().appsUsed(db, home.id) + open.length >= max
        ? { status: 409, code: 'community_full', error: `A community has room for ${max} apps, counting the ones being voted on.` }
        : null),
  });
}

/** What the bot is told beside the person's words: where this app belongs. */
function briefFor({ payload, home, others }) {
  return [
    payload.purpose,
    payload.starter ? STARTERS[payload.starter] : null,
    `It is for the people of ${home.name}, whose other apps on Homeroom are: `
      + `${others.map((a) => (a.description ? `${a.name} (${a.description})` : a.name)).join('; ')}. `
      + 'They already have an account and a page there, so it needs no sign-up, member list or discussion of its own.',
  ].filter(Boolean).join('\n\n');
}

// The one line a new project's dapp.json starts with, when the words given
// are short enough to be one.
function taglineOf(purpose) {
  const first = String(purpose || '').split('\n')[0].trim();
  return first.length <= createOptions.DESCRIPTION_MAX ? first : null;
}

/**
 * Make the app a vote said yes to. Runs again after a failure, and makes
 * nothing twice: its row names the vote (idx_apps_added_by_issue).
 */
async function make(pool, config, issueId) {
  const { rows: [issue] } = await pool.query(
    `SELECT i.id, i.app_id, i.payload, u.id AS user_id, u.username
       FROM issues i JOIN apps home ON home.id = i.app_id
       LEFT JOIN users u ON u.id = COALESCE(i.created_by, home.created_by)
      WHERE i.id = $1 AND i.kind = 'community_app'`, [issueId]);
  if (!issue) return null;
  const already = async () => (await pool.query('SELECT * FROM apps WHERE added_by_issue_id = $1', [issueId])).rows[0];
  const before = await already();
  if (before) return before;

  const payload = issue.payload || {};
  const user = { id: issue.user_id, username: issue.username };
  const homeroomBotDm = require('./homeroom-bot-dm');
  let source = null;
  if (payload.template) {
    source = (await pool.query('SELECT id, slug FROM apps WHERE slug = $1 AND template_block IS NOT NULL', [payload.template.slug])).rows[0];
    if (!source) throw new Error('The template it would start from is no longer offered.');
  }

  const db = await pool.connect();
  let app;
  let brief = null;
  try {
    await db.query('BEGIN');
    const { rows: [home] } = await db.query(
      `SELECT id, community_name(id) AS name, governance_rules, approver_policy, approvals_required,
              COALESCE(approvers_from_app_id, id) AS approvers_from
         FROM apps WHERE id = $1 FOR UPDATE`, [issue.app_id]);
    const slug = require('./app-manifest').buildAppSlug(payload.name, crypto.randomBytes(3).toString('hex'));
    const at = new Date().toISOString();
    const lineage = source ? { appId: source.id, slug: source.slug } : null;
    const tagline = source ? null : taglineOf(payload.purpose);
    // Its audience, creator and people are the first app's, written by the
    // triggers. Its rule starts as a copy, and is its own from then on.
    const { rows } = await db.query(
      `INSERT INTO apps (name, slug, status, home_app_id, added_by_issue_id, icon_emoji, manifest_snapshot,
                         governance_rules, approver_policy, approvals_required, approvers_from_app_id,
                         forked_from, upstream, template_setup)
       VALUES ($1, $2, 'creating', $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb)
       ON CONFLICT (added_by_issue_id) WHERE added_by_issue_id IS NOT NULL DO NOTHING
       RETURNING *`,
      [payload.name, slug, home.id, issue.id, payload.icon || null,
        tagline ? JSON.stringify({ description: tagline, secrets: [] }) : null,
        home.governance_rules ? JSON.stringify(home.governance_rules) : null, home.approver_policy, home.approvals_required,
        home.approver_policy === 'invited' ? home.approvers_from : null,
        lineage ? JSON.stringify({ ...lineage, forkedAt: at }) : null,
        lineage ? JSON.stringify({ ...lineage, following: true, since: at }) : null,
        source ? JSON.stringify({ ...payload.template.setup, getIn: 'link', approval: 'group' }) : null]);
    app = rows[0];
    if (!app) {
      await db.query('ROLLBACK');
      return already();
    }
    if (payload.link) {
      await require('../workflow/rules/app-links.ts').turnLinkOn(db, {
        appId: app.id, kind: payload.link, issueId: issue.id, createdBy: user.id });
    }
    if (!source) {
      const others = (await appsOf(db, home.id)).filter((a) => a.id !== app.id);
      brief = homeroomBotDm.normalizeBrief(briefFor({ payload, home, others }));
      if (!payload.icon) {
        // Its card and its icon, as a project made from the make screen gets.
        // Never a reason it is not made.
        await db.query('SAVEPOINT sketch');
        await require('./app-sketch').startSketch(db, { app, user, brief: payload.purpose })
          .then(() => db.query('RELEASE SAVEPOINT sketch'), async (err) => {
            await db.query('ROLLBACK TO SAVEPOINT sketch');
            log.warn('community-apps', 'Sketch not owed', { slug, err: err.message });
          });
      }
      await homeroomBotDm.recordFirstVersion(db, pool, config, { app, user, brief });
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }

  log.info('community-apps', 'App added to a community', { appId: app.id, slug: app.slug, home: issue.app_id, issueId });
  const events = require('./events');
  events.record(pool, {
    type: events.EVENT_TYPES.APP_CREATED, userId: user.id, appId: app.id,
    metadata: { addedToAppId: issue.app_id, ...(source ? { fromTemplate: true, forkedFromAppId: source.id } : {}),
      ...(payload.starter ? { starter: payload.starter } : {}) },
  });
  appAccess.invalidateVisibility(app.id, app.slug);
  // Told after it exists: a failure here leaves an app that is being made.
  await (brief
    ? homeroomBotDm.startFirstVersion(pool, config, { app, user, brief, earlyPlan: true })
    : homeroomBotDm.noteProjectMade(pool, { app, user, origin: 'fork' })
  ).catch((err) => log.warn('community-apps', 'Homeroom bot not told', { slug: app.slug, err: err.message }));
  require('./ws').pushAppUpdate({ action: 'community_apps_changed', appId: issue.app_id });
  require('./platform-limit-alerts').nudge(pool, config, 'apps');
  return app;
}

module.exports = {
  attachShelves, openWork, hasAdded, STARTERS, homeOf, appsOf, shelf, ask, make, briefFor };
