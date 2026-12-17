'use strict';

/**
 * GET /api/apps/:slug/usage?days=7|30: how much a project's app was used,
 * day by day, for its members' Usage sheet (services/app-usage.js, #5624).
 *
 *   → { days, daily: [{ day: 'YYYY-MM-DD', plays }], plays, people,
 *       returning, hearts, newHearts, previousPlays, visitSeconds }
 *
 * Who may see the project is the app-access check's, and a project the
 * viewer cannot see answers 404, so a private one is not disclosed. The
 * day-by-day figures are the project's own business, so they are its
 * members' (and an admin's): anybody else who can see it is told so with
 * 403. The platform's own project has no app to use and answers the empty
 * shape, as an app nobody has used does.
 *
 * With them, `direct`: the people who opened the app by its own address
 * instead of inside Homeroom (services/direct-visits.js), as
 * { visits, pages: [{ path, visits }], from: [{ site, visits }] }.
 */

const { Router } = require('express');
const { getPool } = require('../db/pool');
const log = require('../services/logger');
const appAccess = require('../services/app-access');
const communities = require('../services/communities');
const appUsage = require('../services/app-usage');
const directVisits = require('../services/direct-visits');

function appUsageRoutes(config) {
  const router = Router();
  const pool = getPool(config);

  router.get('/api/apps/:slug/usage', async (req, res) => {
    res.set('Cache-Control', 'private, max-age=60');
    try {
      if (!req.user?.id) return res.status(401).json({ error: 'Not authenticated' });
      const app = await appAccess.getAppForUser(
        pool, req.params.slug, req.user, 'view', appAccess.ACCESS_COLUMNS
      );
      if (!app) return res.status(404).json({ error: 'App not found' });
      if (!req.user.isAdmin && !(await communities.isMember(pool, app.id, req.user.id))) {
        return res.status(403).json({ error: 'members_only' });
      }
      const days = appUsage.windowDays(req.query.days);
      if (app.self_hosted) return res.json(appUsage.empty(days));
      const [usage, direct] = await Promise.all([
        appUsage.forApp(pool, app.id, days),
        directVisits.forApp(pool, app.id, days),
      ]);
      return res.json({ ...usage, direct });
    } catch (err) {
      log.error('app-usage', 'Failed to read usage', { slug: req.params.slug, message: err.message });
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}

module.exports = { appUsageRoutes };
