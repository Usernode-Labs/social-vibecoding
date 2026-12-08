const { Router } = require('express');
const express = require('express');
const { getPool } = require('../db/pool');
const liveDrafts = require('../services/live-drafts');
const log = require('../services/logger');
const { sameOriginBrowserOnly } = require('../middleware/same-site-browser');
const { conversationActionLimiter } = require('../middleware/rate-limits');
const { drainGuard } = require('../services/lifecycle');

// Live app drafts (services/live-drafts.js), as a private thread of the
// person's chat with Homeroom bot reaches them. Every route is the signed-in
// person's own: a draft is theirs alone until they Propose it.
//
//   GET  /api/live-drafts?rootId=<n>     the thread's open draft, or null, and whether drafts are on
//   POST /api/live-drafts {rootId, proposal?, title?}  open the thread's draft (or answer the one already open);
//                                        `proposal`, a PR number in the thread's project, starts it from
//                                        that proposal instead of main (24 Nov 2026, live-drafts.js open);
//                                        `title` names a new draft (4 Dec 2026; one already open keeps its own);
//                                        `start`: New chat's Live preview button opened it, with no words
//                                        sent for the person, so the thread says it is starting, or why
//                                        not (4 Dec 2026, live-drafts.js sayStarted)
//   POST /api/live-drafts/:id/preview    they opened its preview: bring it up to the draft's head
//   POST /api/live-drafts/:id/propose    put it up for a vote, as their own change
//   POST /api/live-drafts/:id/update     move its proposal to the draft's head (20 Nov 2026, C)
//   POST /api/live-drafts/:id/undo       take back its newest change, while the proposal does not hold it
//                                        (4 Dec 2026, live-drafts.js undoLast)
//   POST /api/live-drafts/:id/catch-up   bring in the new version of main, after a change went live
//                                        (request 7506, live-drafts.js catchUp)
//   POST /api/live-drafts/:id/close      put it away (a proposal it made stays up for a vote)
function liveDraftRoutes(config) {
  const router = Router();
  const pool = getPool(config);
  const json = express.json({ limit: '16kb' });
  const idOf = (value) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const failed = (res, what, err) => {
    log.error('live-drafts', `${what} failed`, { err: err.message });
    res.status(500).json({ ok: false, error: 'Internal server error' });
  };

  router.get('/api/live-drafts', async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const rootId = idOf(req.query.rootId);
    if (!rootId) return res.status(400).json({ error: 'rootId is required' });
    try {
      const first = await liveDrafts.forThread(pool, { userId: req.user.id, rootId });
      // Request 7506: a draft from main that fell behind notes main's head
      // (and, with no edits, catches up) as it is read, at most once a minute.
      await liveDrafts.freshen(pool, config, { draft: first });
      const [draft, on, { rows: [project] }] = await Promise.all([
        first ? liveDrafts.forThread(pool, { userId: req.user.id, rootId }) : null,
        liveDrafts.enabled(pool),
        pool.query(
          `SELECT a.slug, a.self_hosted FROM private_threads pt JOIN apps a ON a.id = pt.app_id
            WHERE pt.root_message_id = $1 AND pt.user_id = $2`,
          [rootId, req.user.id],
        ),
      ]);
      // #6961: the same rule open() applies: any project the person can
      // change, and Homeroom itself only for its admins.
      const draftable = !!project && liveDrafts.draftableFor(config, project, req.user).ok;
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, enabled: on && draftable, draft: liveDrafts.describe(draft) });
    } catch (err) { failed(res, 'Read', err); }
  });

  router.post('/api/live-drafts', drainGuard, conversationActionLimiter, sameOriginBrowserOnly, json, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const rootId = idOf(req.body?.rootId);
    if (!rootId) return res.status(400).json({ error: 'rootId is required' });
    try {
      // The same gate as Homeroom bot's open_app_preview: read in the thread's project.
      const proposalNumber = req.body?.proposal == null ? null : idOf(req.body.proposal);
      if (req.body?.proposal != null && !proposalNumber) return res.status(400).json({ ok: false, error: 'bad_proposal' });
      // 4 Dec 2026: what the draft is for, kept on a new draft only.
      const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title : null;
      const out = await liveDrafts.open(pool, config, {
        user: req.user, rootId, ...(proposalNumber ? { proposalNumber } : {}), ...(title ? { title } : {}),
      });
      if (req.body?.start === true) await liveDrafts.sayStarted(pool, { user: req.user, rootId, out });
      res.status(out.status).json(out.body);
    } catch (err) { failed(res, 'Open', err); }
  });

  router.post('/api/live-drafts/:id/preview', sameOriginBrowserOnly, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const id = idOf(req.params.id);
    try {
      const first = id ? await liveDrafts.byId(pool, id, { userId: req.user.id }) : null;
      if (!first) return res.status(404).json({ ok: false, error: 'no_draft' });
      await liveDrafts.freshen(pool, config, { draft: first });
      const draft = await liveDrafts.byId(pool, id, { userId: req.user.id });
      if (!draft) return res.status(404).json({ ok: false, error: 'no_draft' });
      const synced = liveDrafts.editable(draft) ? await liveDrafts.syncPreview(pool, config, { draft }) : { ok: false };
      res.json({ ok: true, synced: !!synced.synced, draft: liveDrafts.describe(await liveDrafts.byId(pool, id)) });
    } catch (err) { failed(res, 'Preview', err); }
  });

  router.post('/api/live-drafts/:id/propose', drainGuard, conversationActionLimiter, sameOriginBrowserOnly, json, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const id = idOf(req.params.id);
    if (!id) return res.status(404).json({ ok: false, error: 'no_draft' });
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title : null;
      const out = await liveDrafts.propose(pool, config, { user: req.user, draftId: id, title });
      res.status(out.status).json(out.body);
    } catch (err) { failed(res, 'Propose', err); }
  });

  // 20 Nov 2026 (live-draft review, C): the edits made since Propose go into
  // the same proposal, at its author's tap. Its votes are cleared and its
  // checks run again (live-drafts.js updateProposal).
  router.post('/api/live-drafts/:id/update', drainGuard, conversationActionLimiter, sameOriginBrowserOnly, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const id = idOf(req.params.id);
    if (!id) return res.status(404).json({ ok: false, error: 'no_draft' });
    try {
      const out = await liveDrafts.updateProposal(pool, config, { user: req.user, draftId: id });
      res.status(out.status).json(out.body);
    } catch (err) { failed(res, 'Update', err); }
  });

  // 4 Dec 2026: the draft's newest change taken back, while its proposal
  // does not hold it. Nothing public changes: the proposal is not touched,
  // so there is no join gate here, as there is none on Close.
  router.post('/api/live-drafts/:id/undo', drainGuard, conversationActionLimiter, sameOriginBrowserOnly, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const id = idOf(req.params.id);
    if (!id) return res.status(404).json({ ok: false, error: 'no_draft' });
    try {
      const out = await liveDrafts.undoLast(pool, config, { user: req.user, draftId: id });
      res.status(out.status).json(out.body);
    } catch (err) { failed(res, 'Undo', err); }
  });

  // Request 7506: the one button that brings the project's new version into
  // a draft with edits of its own (live-drafts.js catchUp).
  router.post('/api/live-drafts/:id/catch-up', drainGuard, conversationActionLimiter, sameOriginBrowserOnly, json, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const id = idOf(req.params.id);
    if (!id) return res.status(404).json({ ok: false, error: 'no_draft' });
    try {
      const requested = Array.isArray(req.body?.resolved) ? req.body.resolved : [];
      const resolved = requested
        .filter((r) => r && typeof r.path === 'string' && typeof r.content === 'string')
        .slice(0, 200).map((r) => ({ path: r.path, content: r.content }));
      const out = await liveDrafts.catchUp(pool, config, { user: req.user, draftId: id, resolved });
      res.status(out.status).json(out.body);
    } catch (err) { failed(res, 'Catch up', err); }
  });

  router.post('/api/live-drafts/:id/close', conversationActionLimiter, sameOriginBrowserOnly, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in first' });
    const id = idOf(req.params.id);
    if (!id) return res.status(404).json({ ok: false, error: 'no_draft' });
    try {
      const out = await liveDrafts.close(pool, { user: req.user, draftId: id });
      res.status(out.status).json(out.body);
    } catch (err) { failed(res, 'Close', err); }
  });

  return router;
}

module.exports = { liveDraftRoutes };
