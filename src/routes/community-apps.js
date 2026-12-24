'use strict';

/**
 * A community's apps over HTTP (docs/plans/community-apps.md). The slug may be
 * any app of the community: what is asked of all of it lands on its first app.
 *
 *   GET    /api/apps/:slug/apps                the shelf (community-apps.js),
 *                                              with what its template suggests
 *   POST   /api/apps/:slug/apps                ask for another app
 *   GET    /api/apps/:slug/apps/open           what is open on its other apps
 *   POST   /api/apps/:slug/community-name      ask for the community to be
 *                                              called something else: { name },
 *                                              blank for its first app's
 *                                              (community-name.js)
 *   GET    /api/apps/:slug/public-links        this app's links (app-links.js)
 *   POST   /api/apps/:slug/public-links        ask for one: { kind }
 *   DELETE /api/apps/:slug/public-links/:kind  turn it off, at once
 *   POST   /api/apps/:slug/public-links/replace   a new code
 *   POST   /api/apps/:slug/public-links/look   see it as a visitor: { url }
 *   GET    /api/apps/:slug/connections         what its apps read from each
 *                                              other (app-connections.js)
 *   POST   /api/apps/:slug/connections         ask for one: { provider, reader, offer }
 *   DELETE /api/apps/:slug/connections         turn one off: the same three
 *   GET    /s/:code                            a public link, as pasted: the
 *                                              app's name and line, then on
 *   GET    /s/:code/open                       …to the app
 *
 * Asking is taking part, so it has the membership gate, which answers
 * `join_required` (communities.requireAppMembership). /s/ runs signed out
 * (middleware/auth.js) and reads who is asking when there is a session.
 */

const { Router } = require('express');
const { getPool } = require('../db/pool');
const log = require('../services/logger');
const appAccess = require('../services/app-access');
const communities = require('../services/communities');
const communityApps = require('../services/community-apps');
const communityName = require('../services/community-name');
const appLinks = require('../services/app-links');
const appConnections = require('../services/app-connections');
const suggestedApps = require('../services/suggested-apps');
const appMailSes = require('../services/app-mail/ses');
const publicPage = require('../services/public-page');
const { drainGuard } = require('../services/lifecycle');
const { sameOriginBrowserOnly } = require('../middleware/same-site-browser');
const { issueCreateLimiter, publicLinkLimiter } = require('../middleware/rate-limits');

const COLUMNS = `${appAccess.ACCESS_COLUMNS}, community_id, home_app_id, name, locked, status`;

function requestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return /^https?$/.test(proto) && /^[A-Za-z0-9.-]+(?::\d+)?$/.test(host) ? `${proto}://${host}` : null;
}

function communityAppsRoutes(config) {
  const router = Router();
  const pool = getPool(config);
  const member = communities.requireAppMembership(pool);

  // Signed in, may see the app; `work` answers what services answer: a plain
  // body, or a refusal { ok: false, status, error, code }.
  const on = (what, work) => async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    try {
      const app = await appAccess.getAppForUser(pool, req.params.slug, req.user, 'view', COLUMNS);
      if (!app) return res.status(404).json({ error: 'App not found' });
      const { status, ...body } = await work({ app, user: req.user, req });
      return res.status(status || 200).json(body);
    } catch (err) {
      log.error('community-apps', `${what} failed`, { slug: req.params.slug, err: err.message });
      return res.status(500).json({ error: 'Internal server error' });
    }
  };
  router.get('/api/apps/:slug/apps', on('Reading the shelf', async ({ app, user }) => {
    const home = await communityApps.homeOf(pool, app);
    const shelf = await communityApps.shelf(pool, { app: home, user });
    return {
      ...shelf,
      suggested: shelf.canAdd ? await suggestedApps.forCommunity(pool, { home, user }) : [],
      // Whether a newsletter could send today.
      email: !!appMailSes.settings(process.env),
    };
  }));
  router.post('/api/apps/:slug/apps', drainGuard, issueCreateLimiter, sameOriginBrowserOnly, member, on('Asking for an app', ({ app, user, req }) => (
    communityApps.ask(pool, config, { app, user, body: req.body || {} }))));

  router.get('/api/apps/:slug/apps/open', on('Reading what is open', async ({ app }) => (
    communityApps.openWork(pool, { home: await communityApps.homeOf(pool, app) }))));

  router.post('/api/apps/:slug/community-name', drainGuard, issueCreateLimiter, sameOriginBrowserOnly, member, on('Asking for a name', async ({ app, user, req }) => (
    communityName.ask(pool, { home: await communityApps.homeOf(pool, app), user, name: req.body?.name }))));

  router.get('/api/apps/:slug/public-links', on('Reading public links', ({ app, user, req }) => (
    appLinks.linksFor(pool, { app, user, origin: requestOrigin(req) }))));
  router.post('/api/apps/:slug/public-links', drainGuard, issueCreateLimiter, sameOriginBrowserOnly, member, on('Asking for a public link', ({ app, user, req }) => (
    appLinks.ask(pool, { app, user, kind: req.body?.kind }))));
  router.delete('/api/apps/:slug/public-links/:kind', drainGuard, sameOriginBrowserOnly, on('Turning a public link off', ({ app, user, req }) => (
    appLinks.turnOff(pool, { app, user, kind: req.params.kind }))));
  router.post('/api/apps/:slug/public-links/replace', drainGuard, sameOriginBrowserOnly, on('Replacing a public link', ({ app, user }) => (
    appLinks.replace(pool, { app, user }))));
  router.post('/api/apps/:slug/public-links/look', drainGuard, sameOriginBrowserOnly, member, on('Looking as a visitor', async ({ app }) => (
    { url: await appLinks.look(pool, app) })));

  const pairOf = (req) => ({ providerSlug: String(req.body?.provider || ''), readerSlug: String(req.body?.reader || ''), offer: String(req.body?.offer || '') });
  router.get('/api/apps/:slug/connections', on('Reading connections', async ({ app, user }) => (
    appConnections.forCommunity(pool, { home: await communityApps.homeOf(pool, app), user }))));
  router.post('/api/apps/:slug/connections', drainGuard, issueCreateLimiter, sameOriginBrowserOnly, member, on('Asking for a connection', async ({ app, user, req }) => (
    appConnections.ask(pool, { home: await communityApps.homeOf(pool, app), user, ...pairOf(req) }))));
  router.delete('/api/apps/:slug/connections', drainGuard, sameOriginBrowserOnly, on('Turning a connection off', async ({ app, user, req }) => (
    appConnections.turnOff(pool, { home: await communityApps.homeOf(pool, app), user, ...pairOf(req) }))));

  const off = (res) => publicPage.send(res, 404, {
    heading: 'This link is off',
    lines: ['The people who made it turned it off or replaced it. Ask whoever sent it to you for a new one.'],
  });
  router.get('/s/:code', publicLinkLimiter, async (req, res) => {
    try {
      const app = await appLinks.byCode(pool, req.params.code);
      if (!app) return off(res);
      const to = `/s/${encodeURIComponent(req.params.code)}/open`;
      return publicPage.send(res, 200, {
        app, heading: app.name, lines: app.description ? [app.description] : [],
        action: { href: to, label: `Open ${app.name}` }, forward: to,
        card: { title: app.name, description: app.description || 'An app made on Homeroom', origin: requestOrigin(req) },
      });
    } catch (err) {
      log.error('community-apps', 'Public link page failed', { err: err.message });
      return publicPage.send(res, 500, { heading: 'Something went wrong', lines: ['Try the link again in a minute.'] });
    }
  });
  router.get('/s/:code/open', publicLinkLimiter, async (req, res) => {
    try {
      const app = await appLinks.byCode(pool, req.params.code);
      if (!app) return off(res);
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.redirect(302, await appLinks.open(pool, { app, user: req.user || null }));
    } catch (err) {
      log.error('community-apps', 'Opening a public link failed', { err: err.message });
      return publicPage.send(res, 500, { heading: 'Something went wrong', lines: ['Try the link again in a minute.'] });
    }
  });
  return router;
}

// Who is in a community, who may join and who can see it are asked of its
// first app, whichever app's page the question comes from: an app added later
// has the same people and audience and keeps no list of its own
// (db/migrations/community-apps.sql).
const PEOPLE_PATH = /^\/api\/apps\/([a-z0-9][a-z0-9-]{0,254})(\/(?:collaborators|invites|invite-links|membership|visibility-pr)(?=[/?]|$).*)$/;

function peopleOfFirstApp(config) {
  const pool = getPool(config);
  return async (req, _res, next) => {
    const asked = req.url.match(PEOPLE_PATH);
    if (!asked) return next();
    try {
      const { rows: [home] } = await pool.query(
        'SELECT home.slug FROM apps a JOIN apps home ON home.id = a.home_app_id WHERE a.slug = $1', [asked[1]]);
      if (home) req.url = `/api/apps/${home.slug}${asked[2]}`;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = communityAppsRoutes;
module.exports.peopleOfFirstApp = peopleOfFirstApp;
