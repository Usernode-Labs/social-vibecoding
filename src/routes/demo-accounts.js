'use strict';

// Admin › Demo accounts (services/demo-accounts/README.md): the doors
// presenters sign in through, and the copies behind them.
//
//   GET   /api/admin/demo-accounts                the doors, the copies, the scenarios
//   POST  /api/admin/demo-accounts/doors          { name, password, scenario, poolSize?, leaseMinutes? }
//   PATCH /api/admin/demo-accounts/doors/:id      { password?, poolSize?, leaseMinutes?, enabled?, scenario? }
//   POST  /api/admin/demo-accounts/copies/:id/retire
//         takes a copy down now, for this admin (its lease ends, its
//         presenter is signed out). Answered at once; the take-down runs on.
//
// Full admins only. Nothing here returns a door's password or its hash.

const { Router } = require('express');
const { getPool } = require('../db/pool');
const { requireAdminWrite } = require('../middleware/admin');
const { sameOriginBrowserOnly } = require('../middleware/same-site-browser');
const log = require('../services/logger');
const doors = require('../services/demo-accounts/doors');
const copies = require('../services/demo-accounts/copies');
const scenarios = require('../services/demo-accounts/scenarios');

function idParam(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function handler(label, fn) {
  return async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out);
    } catch (err) {
      if (err instanceof doors.DoorError) {
        if (!res.headersSent) res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      log.error('demo-accounts', `${label} failed`, { message: err.message });
      if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    }
  };
}

function demoAccountRoutes(config) {
  const router = Router();
  const pool = getPool(config);
  const base = '/api/admin/demo-accounts';

  router.get(base, requireAdminWrite, handler('List demo accounts', async () => ({
    doors: await doors.list(pool),
    copies: await copies.listCopies(pool),
    scenarios: scenarios.SCENARIOS.map((s) => ({ id: s.id, title: s.title, version: s.version })),
  })));

  router.post(`${base}/doors`, requireAdminWrite, sameOriginBrowserOnly, handler('Create demo door', async (req) => {
    const door = await doors.create(pool, req.body || {}, { actorId: req.user.id });
    log.info('demo-accounts', 'Door made', { door: door.id, name: door.name, by: req.user.id });
    return { door };
  }));

  router.patch(`${base}/doors/:id`, requireAdminWrite, sameOriginBrowserOnly, handler('Update demo door', async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) return res.status(404).json({ error: 'There is no such door.' });
    const door = await doors.update(pool, id, req.body || {});
    log.info('demo-accounts', 'Door changed', { door: id, by: req.user.id, fields: Object.keys(req.body || {}).filter((k) => k !== 'password') });
    return { door };
  }));

  router.post(`${base}/copies/:id/retire`, requireAdminWrite, sameOriginBrowserOnly, handler('Retire demo copy', async (req, res) => {
    const id = idParam(req.params.id);
    const { rows: [copy] } = id ? await pool.query('SELECT id, state FROM demo_copies WHERE id = $1', [id]) : { rows: [] };
    if (!copy) return res.status(404).json({ error: 'There is no such copy.' });
    if (copy.state === 'retired') return { copyId: id, state: 'retired' };
    // Off the request: removing an app can take minutes.
    copies.retire(pool, config, id, { actorId: req.user.id })
      .catch((err) => log.error('demo-accounts', 'Retire failed', { copyId: id, err: err.message }));
    return res.status(202).json({ copyId: id, state: 'retiring' });
  }));

  return router;
}

module.exports = { demoAccountRoutes };
