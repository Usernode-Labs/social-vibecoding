'use strict';

// The shared frontend server (framework v2, step 2:
// app-reviews/STEP2-FRONTEND-DESIGN.md A1; build step 3). It serves the
// frontends of apps made on the new framework, as their builds stored them
// (framework2/frontend-build.js, framework2/frontend-store.js), to one caller:
// the app gate, which asks the platform first whether the person may open
// the app and, when they may, gets a pass naming the app and its current
// frontend release. Nothing an existing app does goes through it.
//
//   GET /v1/files/<path>   one file of the pass's release ("/v1/files/" is
//                          its index.html), with its content hash as ETag
//                          and a 304 for a matching If-None-Match
//   GET /v1/list           the release's file list, which the gate caches to
//                          route an app's paths (part A2)
//   GET /healthz           "ok", for the kubelet; no pass, no data
//
// Every other request is refused before anything is read:
//   - no pass, or one that is malformed, badly signed, for another audience,
//     expired or too long-lived: 403 (framework2-platform/frontend-pass.js);
//   - a release the pass's own app does not have, which is also what a pass
//     for one app naming another app's release gets: 404, the same as a path
//     the release does not have. A list is only ever read as the pass's
//     app's (frontend-store.readList), so one app's pass reads no other
//     app's files;
//   - a path with a `.` or `..` segment, NUL, a backslash or a malformed
//     escape, raw or percent-encoded: 404 without a lookup.
//
// Who can reach it is the chart's NetworkPolicy (the gate's pods only, no
// Ingress); what it can read is its own read-only database login, limited to
// the frontend tables (framework2-platform/frontend-reader-role.js).
//
// Deliberately small: Node's own http, pg through frontend-store.js, no
// Express, no config.load(), no platform boot. Lists and files are named by
// their content hash, so both are kept in memory once read, within a bound.

const http = require('node:http');
const store = require('../src/framework2/frontend-store');
const frontendPass = require('../src/framework2-platform/frontend-pass');

const PASS_HEADER = 'x-usernode-frontend-pass';
const FILES_PREFIX = '/v1/files/';
const LIST_PATH = '/v1/list';
// Kept in memory: lists by app and hash, files by hash, the least recently
// used dropped first.
const LIST_CACHE_MAX = 500;
const FILE_CACHE_BYTES = 64 * 1024 * 1024;

class Lru {
  constructor({ maxEntries = Infinity, maxBytes = Infinity, sizeOf = () => 0 } = {}) {
    Object.assign(this, { maxEntries, maxBytes, sizeOf, bytes: 0, map: new Map() });
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  set(key, value) {
    const size = this.sizeOf(value);
    if (size > this.maxBytes) return;
    if (this.map.has(key)) { this.bytes -= this.sizeOf(this.map.get(key)); this.map.delete(key); }
    this.map.set(key, value);
    this.bytes += size;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [oldest, old] = this.map.entries().next().value;
      this.map.delete(oldest);
      this.bytes -= this.sizeOf(old);
    }
  }
}

function matches(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  return String(ifNoneMatch).split(',').map((v) => v.trim().replace(/^W\//, '')).some((v) => v === '*' || v === etag);
}

function send(res, status, headers, body, method) {
  res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', ...headers });
  if (method === 'HEAD' || body == null) return res.end();
  return res.end(body);
}

function refuse(res, status, error, method) {
  const body = JSON.stringify({ error });
  return send(res, status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(body)) }, body, method);
}

/**
 * The request handler. `db` has node-postgres's query (the read-only
 * login's pool); `publicKey` the frontend pass's public key object.
 */
function handler({ db, publicKey, now = () => Date.now(), log = console }) {
  const lists = new Lru({ maxEntries: LIST_CACHE_MAX });
  const files = new Lru({ maxBytes: FILE_CACHE_BYTES, sizeOf: (b) => b.length });

  async function listOf(app, rel) {
    const key = `${app}:${rel}`;
    const kept = lists.get(key);
    if (kept) return kept;
    const list = await store.readList(db, app, rel);
    if (list) lists.set(key, list);
    return list;
  }

  async function bytesOf(hash) {
    const kept = files.get(hash);
    if (kept) return kept;
    const bytes = await store.readFileBytes(db, hash);
    if (bytes) files.set(hash, bytes);
    return bytes;
  }

  return async function serve(req, res) {
    const method = req.method;
    // The raw path, before any URL parsing folds a `..` away.
    const raw = String(req.url || '').split('?')[0];
    if (raw === '/healthz') return send(res, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, 'ok', method);
    if (method !== 'GET' && method !== 'HEAD') return refuse(res, 405, 'method not allowed', method);

    const pass = frontendPass.verifyPass(req.headers[PASS_HEADER], publicKey, { now: now() });
    if (pass.error) return refuse(res, 403, pass.error, method);

    try {
      if (raw === LIST_PATH) {
        const list = await listOf(pass.app, pass.rel);
        if (!list) return refuse(res, 404, 'no such release', method);
        const etag = `"${pass.rel}"`;
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag };
        if (matches(req.headers['if-none-match'], etag)) return send(res, 304, headers, null, method);
        const body = JSON.stringify(list);
        return send(res, 200, { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, body, method);
      }
      if (!raw.startsWith(FILES_PREFIX)) return refuse(res, 404, 'not found', method);
      const path = store.requestPath(`/${raw.slice(FILES_PREFIX.length)}`);
      if (!path) return refuse(res, 404, 'not found', method);
      const list = await listOf(pass.app, pass.rel);
      if (!list) return refuse(res, 404, 'no such release', method);
      const entry = store.entryAt(list, path);
      if (!entry) return refuse(res, 404, 'not found', method);
      const etag = `"${entry.sha256}"`;
      const headers = { 'Content-Type': entry.type, 'Cache-Control': 'no-cache', ETag: etag };
      if (matches(req.headers['if-none-match'], etag)) return send(res, 304, headers, null, method);
      const bytes = await bytesOf(entry.sha256);
      if (!bytes) {
        log.error('[serve-frontend] a listed file is missing from the store', { app: pass.app, sha256: entry.sha256 });
        return refuse(res, 500, 'file missing', method);
      }
      return send(res, 200, { ...headers, 'Content-Length': String(bytes.length) }, bytes, method);
    } catch (err) {
      if (err.code === 'frontend_corrupt') {
        log.error('[serve-frontend] a stored file does not match its hash', { app: pass.app });
        return refuse(res, 500, 'file corrupt', method);
      }
      log.error('[serve-frontend] store read failed', { code: err.code || null });
      return refuse(res, 503, 'store unavailable', method);
    }
  };
}

function createServer(options) {
  const serve = handler(options);
  return http.createServer((req, res) => {
    serve(req, res).catch(() => { if (!res.headersSent) refuse(res, 500, 'internal error', req.method); else res.destroy(); });
  });
}

function start(env = process.env) {
  const { Pool } = require('pg');
  const url = env.FRONTEND_DATABASE_URL;
  if (!url) throw new Error('FRONTEND_DATABASE_URL is not set');
  const publicKey = frontendPass.publicKeyFromRaw(env.FRONTEND_PASS_PUBLIC_KEY);
  const db = new Pool({
    connectionString: url, max: Number(env.FRONTEND_DB_POOL_MAX || 4),
    application_name: 'homeroom-frontend-server', connectionTimeoutMillis: 5000,
    statement_timeout: 10000, query_timeout: 15000,
  });
  db.on('error', () => {});
  const server = createServer({ db, publicKey });
  const port = Number(env.PORT || 3000);
  server.listen(port, () => console.log(`frontend server listening on :${port}`));

  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      server.close(() => db.end().finally(() => process.exit(0)));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
  return server;
}

if (require.main === module) start();

module.exports = { PASS_HEADER, FILES_PREFIX, LIST_PATH, Lru, matches, handler, createServer, start };
