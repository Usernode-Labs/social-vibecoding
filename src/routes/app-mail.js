'use strict';

// Email an app sends (services/app-mail/). Three doors:
//
// For a reader, with no session (mounted before authMiddleware). What each
// link holds is the whole of the access check, and every one that changes
// something is a press on a page, so a scanner that opens links does nothing:
//   GET|POST /mail/list/:code            the subscribe page
//   GET|POST /mail/list/confirm/:token   "yes, send it to me"
//   GET|POST /mail/list/leave/:token     unsubscribe. The POST is also the
//                                        RFC 8058 one-click a mail client sends.
//   POST /api/mail/webhooks/ses          Amazon's bounces and complaints,
//                                        counted only with Amazon's signature.
//
// For an app's own server (docs in src/prompts/app-conventions.md, "Email to
// subscribers"), with its app token, as every /api/app-platform route:
//   GET  /api/app-platform/v1/mail                what it may know
//   POST /api/app-platform/v1/mail/subscription   { subscribed } for the person asking
//   POST /api/app-platform/v1/mail/issues         { key, subject, text, test }
//
// For an admin (under the /api/admin guards):
//   GET  /api/admin/app-mail
//   POST /api/admin/app-mail/:slug/hold   { held }

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { getPool } = require('../db/pool');
const { appPlatformAuth } = require('../middleware/app-llm-auth');
const { requireAdminWrite } = require('../middleware/admin');
const { publicLinkLimiter, appMailFormLimiter } = require('../middleware/rate-limits');
const appMail = require('../services/app-mail');
const ses = require('../services/app-mail/ses');
const publicPage = require('../services/public-page');
const log = require('../services/logger');

const GONE = {
  heading: 'This link does not work',
  lines: ['It may have been copied only in part, or it was already used. Open it again from the email.'],
};

function appMailPublicRoutes(config) {
  const router = express.Router();
  const pool = getPool(config);
  const form = express.urlencoded({ extended: false, limit: '4kb' });
  const guarded = (work) => async (req, res) => {
    try {
      await work(req, res);
    } catch (err) {
      log.error('app-mail', 'Mail page failed', { message: err.message });
      publicPage.send(res, 500, { heading: 'Something went wrong', lines: ['Try again in a minute.'] });
    }
  };

  router.get('/mail/list/confirm/:token', publicLinkLimiter, guarded(async (req, res) => {
    const found = await appMail.byToken(pool, req.params.token);
    if (!found) return publicPage.send(res, 404, GONE);
    if (found.confirmed) return publicPage.send(res, 200, { heading: 'You are on the list', lines: [`${found.appName} will come to this address.`] });
    return publicPage.send(res, 200, {
      heading: `Get ${found.appName} by email?`,
      lines: ['You can stop it from any email it sends.'],
      action: { post: `/mail/list/confirm/${req.params.token}`, label: 'Yes, send it to me' },
    });
  }));
  router.post('/mail/list/confirm/:token', publicLinkLimiter, guarded(async (req, res) => {
    const found = await appMail.confirm(pool, req.params.token);
    return found
      ? publicPage.send(res, 200, { heading: 'You are on the list', lines: [`${found.appName} will come to this address.`] })
      : publicPage.send(res, 404, GONE);
  }));

  router.get('/mail/list/leave/:token', publicLinkLimiter, guarded(async (req, res) => {
    const found = await appMail.byToken(pool, req.params.token);
    if (!found) return publicPage.send(res, 200, { heading: 'You are not on the list', lines: ['Nothing more is sent to this address.'] });
    return publicPage.send(res, 200, {
      heading: `Stop getting ${found.appName}?`,
      lines: ['Your address is taken off the list and not kept.'],
      action: { post: `/mail/list/leave/${req.params.token}`, label: 'Unsubscribe' },
    });
  }));
  router.post('/mail/list/leave/:token', publicLinkLimiter, guarded(async (req, res) => {
    const found = await appMail.leave(pool, req.params.token);
    return publicPage.send(res, 200, {
      heading: 'You are unsubscribed',
      lines: [found ? `${found.appName} will not write to you again.` : 'Nothing more is sent to this address.'],
    });
  }));

  const listPage = (app, extra) => ({ app, heading: app.name, lines: app.description ? [app.description] : [], ...extra });
  const formAction = (code) => ({ post: `/mail/list/${code}`, label: 'Subscribe', email: 'Your email address' });
  router.get('/mail/list/:code', publicLinkLimiter, guarded(async (req, res) => {
    const app = await appMail.byCode(pool, req.params.code);
    if (!app) return publicPage.send(res, 404, { heading: 'This list is not here any more' });
    if (!ses.settings()) return publicPage.send(res, 200, listPage(app, { small: 'Email is not on yet. Try again another day.' }));
    return publicPage.send(res, 200, listPage(app, {
      action: formAction(req.params.code),
      small: 'We send one email to check it is you. You can unsubscribe from any email.',
      card: { title: app.name, description: app.description || `Get ${app.name} by email`, origin: null },
    }));
  }));
  router.post('/mail/list/:code', appMailFormLimiter, form, guarded(async (req, res) => {
    const app = await appMail.byCode(pool, req.params.code);
    if (!app) return publicPage.send(res, 404, { heading: 'This list is not here any more' });
    const asked = await appMail.askToSubscribe(pool, { app, email: req.body?.email });
    if (!asked.ok) return publicPage.send(res, 400, listPage(app, { lines: [asked.message], action: formAction(req.params.code) }));
    if (!asked.sent) {
      return publicPage.send(res, 503, listPage(app, {
        lines: ['We could not send the email just now. Try again later.'], action: formAction(req.params.code),
      }));
    }
    return publicPage.send(res, 200, listPage(app, {
      heading: 'Check your email',
      lines: [`If this address is not on the list yet, a link is on its way. Open it to get ${app.name}.`],
    }));
  }));

  // SNS posts JSON as text/plain.
  router.post('/api/mail/webhooks/ses', publicLinkLimiter, express.text({ type: '*/*', limit: '256kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const message = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!(await ses.isFromAmazon(message))) return res.status(401).json({ error: 'Invalid signature' });
      if (message.Type === 'SubscriptionConfirmation') return res.json({ ok: await ses.confirmTopic(message) });
      return res.json({ ok: true, counted: await appMail.recordReport(pool, JSON.parse(message.Message)) });
    } catch (err) {
      if (err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid payload' });
      log.error('app-mail', 'Provider report not kept', { message: err.message });
      return res.status(503).json({ error: 'Temporarily unavailable' });
    }
  });
  return router;
}

function appMailApiRoutes(config) {
  const router = express.Router();
  const pool = getPool(config);
  const withUser = appPlatformAuth(pool, { requireUser: true, allowUserTokenOnly: true });
  const appOnly = appPlatformAuth(pool);
  // The list may be read by the app on its own; everything else is a person's.
  const reader = (req, res, next) => (req.headers['x-usernode-user-token'] ? withUser : appOnly)(req, res, next);
  const limiter = rateLimit({
    windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false,
    keyGenerator: (req) => `app:${req.appPlatform?.appId || 'anon'}`,
    handler: (_req, res) => res.status(429).json({ ok: false, code: 'rate_limited' }),
  });
  const answer = (res, out) => {
    const { status, ...body } = out;
    return res.status(status || 200).json(body);
  };
  // A preview holds no app token, only its reviewer's: it may look and may
  // rehearse, and nothing it does reaches a reader.
  const run = (work) => async (req, res) => {
    const { appId, userId, viaUserToken } = req.appPlatform;
    try {
      return answer(res, await work({ appId, userId: userId || null, staging: !!viaUserToken, body: req.body || {} }));
    } catch (err) {
      log.error('app-mail', 'App mail request failed', { appId, message: err.message });
      return res.status(500).json({ ok: false, error: 'Internal server error' });
    }
  };

  router.get('/api/app-platform/v1/mail', reader, limiter, run(async ({ appId, userId, staging }) => (
    { ...(await appMail.view(pool, { appId, userId })), ...(staging ? { staging: true } : {}) })));
  router.post('/api/app-platform/v1/mail/subscription', withUser, limiter, run(({ appId, userId, staging, body }) => {
    if (typeof body.subscribed !== 'boolean') return { ok: false, status: 400, code: 'bad_request', message: 'subscribed must be true or false.' };
    if (staging) return { ok: true, staging: true, subscribed: body.subscribed };
    return appMail.setSubscribed(pool, { appId, userId, on: body.subscribed });
  }));
  router.post('/api/app-platform/v1/mail/issues', withUser, limiter, run(({ appId, userId, staging, body }) => (
    staging ? { ok: true, staging: true, to: 0 } : appMail.sendIssue(pool, { appId, userId, input: body }))));
  return router;
}

function appMailAdminRoutes(config) {
  const router = express.Router();
  const pool = getPool(config);
  router.get('/api/admin/app-mail', async (_req, res) => {
    try {
      return res.json(await appMail.overview(pool));
    } catch (err) {
      log.error('app-mail', 'Overview failed', { message: err.message });
      return res.status(500).json({ error: 'Internal server error' });
    }
  });
  router.post('/api/admin/app-mail/:slug/hold', requireAdminWrite, async (req, res) => {
    if (typeof req.body?.held !== 'boolean') return res.status(400).json({ error: 'held must be true or false' });
    try {
      const { rows: [home] } = await pool.query('SELECT id FROM apps WHERE slug = $1 AND home_app_id IS NULL', [req.params.slug]);
      if (!home) return res.status(404).json({ error: 'App not found' });
      await appMail.setPaused(pool, { homeId: home.id, reason: req.body.held ? 'admin' : null, by: req.user.id });
      log.info('app-mail', req.body.held ? 'Community email held' : 'Community email let go', { slug: req.params.slug, by: req.user.username });
      return res.json(await appMail.overview(pool));
    } catch (err) {
      log.error('app-mail', 'Hold failed', { slug: req.params.slug, message: err.message });
      return res.status(500).json({ error: 'Internal server error' });
    }
  });
  return router;
}

module.exports = { appMailPublicRoutes, appMailApiRoutes, appMailAdminRoutes };
