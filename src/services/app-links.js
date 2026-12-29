'use strict';

// A private app's public link: people with no account may look at that one
// app (docs/plans/community-apps.md, "Public links").
//
//   linksFor    what the Share sheet shows: the links that are on, the ones
//               being voted on, and what the app calls itself
//   ask         a member asks for one; the app's own rule decides
//               (community-decisions.js, workflow/rules/app-links.ts)
//   turnOff     any member, at once, no vote: closing is never harder than
//               opening was
//   replace     a new code for a code link; the one shared before stops
//   open        what /s/<code> does: the pass the app's address takes
//   look        a member seeing what a visitor sees
//
// The gate at the app's address (edge-gate.js) reads which links are on
// with every request, so each change here drops that cached read everywhere
// (app-access.js invalidateVisibility).

const log = require('./logger');
const appAccess = require('./app-access');
const caddy = require('./caddy');
const communities = require('./communities');
const decisions = require('./community-decisions');
const platformJwt = require('./platform-jwt');

const KINDS = Object.freeze(['code', 'address']);
const CODE_RE = /^[A-Za-z0-9_-]{16,32}$/;

const rules = () => require('../workflow/rules/app-links.ts');

/** The app's own address: its custom domain once that is live. */
async function addressOf(pool, app) {
  const { rows: [domain] } = await pool.query(
    "SELECT hostname FROM app_domains WHERE app_id = $1 AND status = 'live'", [app.id]);
  return domain ? domain.hostname : caddy.productionHostname(app.slug);
}

const codePath = (code) => `/s/${code}`;

/**
 * What a visitor gets of an app on the new framework, as { open, closed }:
 * its lists by the names people read. Null for any other app, whose own
 * server decides. Turning a link on is what shows them (framework2/sharing.js).
 */
async function listsFor(pool, app) {
  const { rows: [serving] } = await pool.query(
    `SELECT r.declarations FROM apps a JOIN releases r ON r.app_id = a.id AND r.seq = a.current_release
      WHERE a.id = $1`, [app.id]);
  if (!serving) return null;
  const { isPeople, openToVisitors } = require('../framework2/sharing');
  const { words } = require('../framework2/access-lines');
  const lists = { open: [], closed: [] };
  for (const [name, table] of Object.entries(serving.declarations.tables)) {
    if (!isPeople(table)) lists[openToVisitors(table) ? 'open' : 'closed'].push(words(name));
  }
  return lists;
}

async function linksFor(pool, { app, user, origin }) {
  const [{ rows: live }, open, address, member, lists] = await Promise.all([
    pool.query(
      `SELECT l.kind, l.code, l.created_at, l.issue_id, u.username AS asked_by,
              (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = l.issue_id AND v.vote = 'up') AS yes
         FROM app_public_links l LEFT JOIN users u ON u.id = l.created_by
        WHERE l.app_id = $1 AND l.turned_off_at IS NULL ORDER BY l.kind DESC`, [app.id]),
    decisions.openOf(pool, app.id, 'app_link'),
    addressOf(pool, app),
    communities.isMember(pool, app.id, user.id),
    listsFor(pool, app),
  ]);
  const canAsk = member || !!user.isAdmin;
  return {
    // A public app is already open to anybody at its own address.
    needed: app.view_visibility === 'private',
    canAsk,
    address: `https://${address}`,
    lists: canAsk ? lists : null,
    links: live.map((l) => ({
      kind: l.kind,
      url: l.kind === 'code' ? `${origin || `https://${caddy.USERNODE_DOMAIN}`}${codePath(l.code)}` : `https://${address}`,
      since: l.created_at,
      askedBy: l.asked_by || null,
      yes: l.yes || 0,
    })),
    asked: open.map((i) => ({
      kind: i.payload?.linkKind, issueId: i.id, href: decisions.pagePath(app.slug, i.id), askedBy: i.asked_by || null,
    })),
  };
}

const TITLES = {
  code: (name) => `Turn on a public link for ${name}`,
  address: (name) => `Open ${name}'s own address to anybody`,
};

function visitorsSee(lists) {
  if (!lists || !(lists.open.length || lists.closed.length)) return '';
  const closed = lists.closed.length ? ` These stay with its members: ${lists.closed.join(', ')}.` : '';
  return lists.open.length
    ? ` They would see everything in these lists, but not who added it: ${lists.open.join(', ')}.${closed}`
    : ' The app keeps all its lists to members, so they would see it empty.';
}

function describe(app, kind, lists) {
  return (kind === 'code'
    ? `Anyone with the link could look at ${app.name} with no account. They can't post or change anything, `
      + 'and everything else in the community stays closed. The link has a code, so it can be replaced.'
    : `Anyone could look at ${app.name} at its own address with no account. They can't post or change anything, `
      + 'and everything else in the community stays closed. It can be turned off, but the address stays the same.')
    + visitorsSee(lists);
}

async function ask(pool, { app, user, kind, deps }) {
  if (!KINDS.includes(kind)) return { ok: false, status: 400, error: 'Pick a link with a code, or the app\'s own address.' };
  if (app.view_visibility !== 'private') return { ok: false, status: 409, error: 'Anybody can already open this app.', code: 'app_is_public' };
  return decisions.ask(pool, {
    app, user, deps, kind: 'app_link',
    title: TITLES[kind](app.name),
    description: describe(app, kind, await listsFor(pool, app)),
    payload: { linkKind: kind },
    refuse: async (db, open) => {
      const waiting = open.find((i) => i.payload?.linkKind === kind);
      if (waiting) return { status: 409, code: 'already_asked', error: 'That is already being voted on.', href: decisions.pagePath(app.slug, waiting.id) };
      const why = await rules().linkRefusal(db, app.id, { linkKind: kind });
      return why === 'link_is_on' ? { status: 409, code: why, error: 'That link is already on.' } : null;
    },
  });
}

async function mayTurnOff(pool, app, user) {
  return !!user.isAdmin || communities.isMember(pool, app.id, user.id);
}

function changed(app) {
  appAccess.invalidateVisibility(app.id, app.slug);
  require('./ws').pushAppUpdate({ action: 'community_apps_changed', appId: app.id, slug: app.slug });
}

async function turnOff(pool, { app, user, kind }) {
  if (!(await mayTurnOff(pool, app, user))) return { ok: false, status: 403, error: 'Only a member can turn a link off.' };
  const { rows } = await pool.query(
    `UPDATE app_public_links SET turned_off_at = NOW(), turned_off_by = $3
      WHERE app_id = $1 AND kind = $2 AND turned_off_at IS NULL RETURNING id`, [app.id, kind, user.id]);
  changed(app);
  if (rows.length) log.info('app-links', 'Public link turned off', { slug: app.slug, kind, by: user.username });
  return { ok: true, turnedOff: rows.length };
}

/** A new code: the link already said yes to, at a new address. Nobody votes again. */
async function replace(pool, { app, user }) {
  if (!(await mayTurnOff(pool, app, user))) return { ok: false, status: 403, error: 'Only a member can replace a link.' };
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [old] } = await db.query(
      `UPDATE app_public_links SET turned_off_at = NOW(), replaced_at = NOW(), turned_off_by = $2
        WHERE app_id = $1 AND kind = 'code' AND turned_off_at IS NULL RETURNING issue_id, created_by`, [app.id, user.id]);
    if (old) await rules().turnLinkOn(db, { appId: app.id, kind: 'code', issueId: old.issue_id, createdBy: old.created_by });
    await db.query('COMMIT');
    if (!old) return { ok: false, status: 409, error: 'That link is off.' };
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
  changed(app);
  log.info('app-links', 'Public link replaced', { slug: app.slug, by: user.username });
  return { ok: true };
}

/** The app a code opens, or null: an off, replaced or unknown code says the same. */
async function byCode(pool, code) {
  if (typeof code !== 'string' || !CODE_RE.test(code)) return null;
  const { rows: [app] } = await pool.query(
    `SELECT l.id AS link_id, a.id, a.slug, a.name, a.status, a.view_visibility, a.created_by, a.collab_visibility,
            a.icon_image_id, a.icon_emoji, a.icon_color, a.manifest_snapshot ->> 'description' AS description
       FROM app_public_links l JOIN apps a ON a.id = l.app_id
      WHERE l.code = $1 AND l.turned_off_at IS NULL AND a.moderation_suspended_at IS NULL`, [code]);
  return app || null;
}

/**
 * Where a followed link goes. A member who is signed in goes to the app as
 * themselves; anybody else takes the one-minute pass the gate trades for its
 * visitor cookie.
 */
async function open(pool, { app, user }) {
  const host = await addressOf(pool, app);
  const isMember = !!user && await appAccess.isViewMember(pool, app.id, user.id);
  if (isMember || app.view_visibility !== 'private') return `https://${host}/`;
  return passTo(host, { appId: app.id, linkId: app.link_id });
}

async function look(pool, app) {
  return passTo(await addressOf(pool, app), { appId: app.id, look: true });
}

function passTo(host, claims) {
  const pass = platformJwt.signEdgeLink({ host, ...claims });
  return `https://${host}/__usernode_access?link=${encodeURIComponent(pass)}&next=%2F`;
}

module.exports = { KINDS, linksFor, ask, turnOff, replace, byCode, open, look, addressOf };
