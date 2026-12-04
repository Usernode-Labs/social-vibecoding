'use strict';

// The containment of a demo presenter (services/demo-accounts/README.md):
// an account a shared demo door signs people in to, used on calls with
// people who are not members, and made up. It may do everything the story
// shows in its own copy's project, and read what any member can read; it
// may not change who it is, make or join anything else, write into any
// other project or reach a real person.
//
// Writes only: every read stays open, as it is for anybody. Mounted right
// after the auth middleware (server.js), beside the moderation guard.

const { getPool } = require('../db/pool');

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

// What a presenter never does, anywhere: its account, its keys and links,
// making a project, inviting, admin, and starting a conversation with
// somebody (its chat with Homeroom bot is already there).
const NEVER = [
  /^\/api\/me\/(password|wallet-change-password|email|username|profile|avatar|social-identities|github|wallet-link|connectors|credentials|llm-grants|cli-tokens|phones|browser-sessions|app-allowance)(\/|$)/,
  /^\/api\/auth\/(account|wallet-|password-reset)/,
  /^\/api\/(connect|cli|preview-projects|admin|v4\/admin|invite-links|invites|approver-invites|community-invites)(\/|$)/,
  /^\/api\/apps\/?$/,
  /^\/api\/conversations\/?$/,
  /^\/api\/conversations\/[^/]+\/members(\/|$)/,
];

// What a presenter never does to its own copy's project either: copy it,
// bring anybody in, make it public or change who decides, give it a domain.
const NOT_ON_OWN_APP = /^\/api\/apps\/[^/]+\/(fork|invite-links|invites|visibility-pr|who-decides-pr|domains|collaborators|approvers|delete)(\/|$)/;

function refuse(res, code, error) {
  return res.status(403).json({ error, code });
}

async function ownSlug(pool, req) {
  if (req._demoOwnSlug !== undefined) return req._demoOwnSlug;
  const { rows: [row] } = await pool.query(
    `SELECT a.slug FROM demo_copies c JOIN apps a ON a.id = c.app_id
      WHERE c.id = $1 AND c.state IN ('leased', 'ready', 'provisioning')`, [req.user.demoCopyId]);
  req._demoOwnSlug = row ? row.slug : null;
  return req._demoOwnSlug;
}

function demoGuard(config, { pool = getPool(config) } = {}) {
  return async (req, res, next) => {
    try {
      if (!req.user || req.user.demoCopyId == null || READS.has(req.method)) return next();
      const path = req.path.toLowerCase();
      if (NEVER.some((re) => re.test(path)) || (req.method === 'DELETE' && /^\/api\/apps\/[^/]+\/?$/.test(path))) {
        return refuse(res, 'demo_account', 'The demo account cannot do this.');
      }
      const appPath = path.match(/^\/api\/apps\/([^/]+)(?:\/|$)/);
      if (appPath) {
        const slug = await ownSlug(pool, req);
        if (!slug || decodeURIComponent(appPath[1]) !== slug.toLowerCase()) {
          return refuse(res, 'demo_confined', 'The demo account can only take part in its own demo community.');
        }
        if (NOT_ON_OWN_APP.test(path)) return refuse(res, 'demo_account', 'The demo account cannot do this.');
      }
      // Feedback and suggestions go to the copy's own project, never to
      // Homeroom or anybody else's.
      if (/^\/api\/feedback(\/|$)/.test(path)) {
        const slug = await ownSlug(pool, req);
        const asked = req.body && typeof req.body.appSlug === 'string' ? req.body.appSlug.toLowerCase() : null;
        if (!slug || asked !== slug.toLowerCase()) {
          return refuse(res, 'demo_confined', 'The demo account can only make suggestions in its own demo community.');
        }
      }
      return next();
    } catch (err) { return next(err); }
  };
}

module.exports = { demoGuard, NEVER, NOT_ON_OWN_APP };
