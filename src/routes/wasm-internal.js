'use strict';

// What the Wasm runners ask the platform for (runtime/wasm/README.md): a
// compiled-from-source module, by its SHA-256, when a pass names one the
// runner has not loaded yet. Only with a pool's runner token, which the
// platform put in its Secret (services/kubernetes.js ensureWasmBackends):
// the previews' WASM_RUNNER_TOKEN, or production's own
// (wasm-production.runnerToken) where Wasm in production is on. A runner
// still checks that the bytes hash to the name it asked for.
//
// A runner says its runtime id (`?runtime=<id>`, or the `x-wasm-runtime`
// header) and is sent the module made from the one it asked for for that
// runtime when the platform keeps one (services/wasm-rolls.js), else the
// module itself, which it makes again. `x-module-sha256` names the bytes
// sent; the runner checks them against it, and a made module's own meta
// against what it asked for.

const crypto = require('crypto');
const express = require('express');
const { getPool } = require('../db/pool');
const log = require('../services/logger');
const wasmRuntime = require('../services/wasm-runtime');
const wasmPreviews = require('../services/wasm-previews');

function same(given, expected) {
  if (String(expected || '').length < 32) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function productionToken() {
  if (!process.env.WASM_PROD_PASS_KEY) return '';
  try { return require('../services/wasm-production').runnerToken(); } catch { return ''; }
}

function tokenMatches(header) {
  const match = /^Bearer (.+)$/.exec(String(header || ''));
  if (!match) return false;
  return same(match[1], process.env.WASM_RUNNER_TOKEN || '') || same(match[1], productionToken());
}

module.exports = function wasmInternalRoutes(config) {
  const router = express.Router();
  router.get('/internal/wasm/modules/:sha256', async (req, res) => {
    if (!wasmPreviews.deployOn(config)) return res.status(404).end();
    if (!tokenMatches(req.headers.authorization)) return res.status(401).end();
    try {
      const runtime = req.query?.runtime ?? req.headers['x-wasm-runtime'] ?? null;
      const found = await wasmRuntime.moduleFor(getPool(config), req.params.sha256, typeof runtime === 'string' ? runtime : null);
      if (!found) return res.status(404).end();
      res.set('content-type', 'application/wasm');
      res.set('cache-control', 'no-store');
      res.set('x-module-sha256', found.sha);
      return res.send(found.bytes);
    } catch (err) {
      log.error('wasm-internal', 'Module read failed', { err: err.message });
      return res.status(500).end();
    }
  });
  return router;
};
