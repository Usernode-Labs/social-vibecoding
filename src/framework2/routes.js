'use strict';

// The paths of an app made on the new framework (framework v2, step 2:
// app-reviews/STEP2-BUILD-CONTRACT.md section 7, STEP2-BACKEND-DESIGN.md B2
// and B5), as the platform's decision (framework2-platform/decision.js) and
// the app gate (scripts/app-gate.js) both read them. One module, so the two
// never disagree about which kind a path is: the decision signs the pass for
// the kind it computed, and the gate checks the decision is for the kind it
// computed before it uses that pass.
//
//   /_homeroom/v1/t/…      'tables'  the table service (a table's rows)
//   /_homeroom/v1/me       'tables'  the table service (who is asking)
//   /_homeroom/v1/people   'people'  the platform itself, in its answer to the
//                                    gate (who the project's members are)
//   /_homeroom/v1/live     'live'    the table service, as one long stream
//   /_homeroom/v1/f/<name> 'fn'      a Wasm runner (a named function)
//   /_homeroom/v1/r/<room>/<row>  'room'  a Wasm runner of the rooms' group, as
//                                    a WebSocket (a live room of one row)
//   anything else under /_homeroom/, raw or percent-encoded,
//                          'none'    404: the frontend build refuses files
//                                    there, so nothing is served from it
//   anything else          'file'    the shared frontend server
//
// An old app's paths are read the same way, only to key the gate's caches:
// for an old app every kind gets the same answer from the platform.
//
// Dependency-free (node:crypto only): the gate runs it with none of the
// platform's configuration.

const crypto = require('node:crypto');

const PREFIX = '/_homeroom/';
const LIVE_PATH = '/_homeroom/v1/live';
const ME_PATH = '/_homeroom/v1/me';
const PEOPLE_PATH = '/_homeroom/v1/people';
const TABLES_PREFIX = '/_homeroom/v1/t/';
const FUNCTIONS_PREFIX = '/_homeroom/v1/f/';
const ROOMS_PREFIX = '/_homeroom/v1/r/';
const KINDS = Object.freeze(['file', 'tables', 'people', 'live', 'fn', 'room', 'none']);
// B2's limits on what a write may carry: the gate holds it whole to hash it
// and to send it once more (B5).
const BODY_LIMITS = Object.freeze({ tables: 256 * 1024, fn: 1024 * 1024, live: 0, room: 0 });
// What the SDK names each write with (a UUID). Anything else is not a name:
// the gate makes one, as it does for a write that carries none.
const CLIENT_OP_RE = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// A room is one declared name and one row's id.
const ROOM_RE = /^\/_homeroom\/v1\/r\/[a-z][a-zA-Z0-9]{0,39}\/[1-9][0-9]{0,15}$/;

/** The path of a request target, without its query. */
function pathOf(url) {
  const raw = String(url || '/');
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

// A path the API refuses outright: a dot segment, a doubled slash, a
// backslash, NUL or another control character, raw or percent-encoded. The
// table service reads the path itself, so the gate never hands it one that
// could name something else once decoded.
function unsafeApiPath(path) {
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return true; }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(decoded)) return true;
  if (decoded.includes('//')) return true;
  return decoded.split('/').some((s) => s === '.' || s === '..');
}

/** Which kind a request target is (KINDS). */
function kindOf(url) {
  const path = pathOf(url);
  if (path.startsWith(PREFIX)) {
    if (unsafeApiPath(path)) return 'none';
    if (path === LIVE_PATH) return 'live';
    if (path === ME_PATH) return 'tables';
    if (path === PEOPLE_PATH) return 'people';
    if (path.startsWith(TABLES_PREFIX) && path.length > TABLES_PREFIX.length) return 'tables';
    if (path.startsWith(FUNCTIONS_PREFIX) && path.length > FUNCTIONS_PREFIX.length) return 'fn';
    if (ROOM_RE.test(path)) return 'room';
    return 'none';
  }
  // The same prefix percent-encoded is not a file either.
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { /* not a file path: the file lookup refuses it */ }
  return decoded.startsWith(PREFIX) || decoded === '/_homeroom' ? 'none' : 'file';
}

/** Whether a request writes (anything but GET, HEAD and OPTIONS). */
function isWrite(method) {
  return !SAFE_METHODS.has(String(method || '').toUpperCase());
}

/**
 * Whether a request's `X-Usernode-Api-Version` is older than the oldest the
 * release serves (part A4). A request that names no version (an agent, a
 * script) is not refused: only the bridge stamps it.
 */
function tooOld(header, oldest) {
  if (header == null || header === '') return false;
  const value = Array.isArray(header) ? header[0] : header;
  if (!/^\d{1,10}$/.test(String(value).trim()) || Number(value) > 2147483647) return false;
  const min = Number(oldest);
  return Number.isSafeInteger(min) && min > 0 && Number(String(value).trim()) < min;
}

/**
 * What a room is routed by, so everybody in one meets on one runner while an
 * app's rooms spread over all of them: the app database and the room.
 */
function roomKey(databaseKey, url) {
  return `${databaseKey}\n${pathOf(url)}`;
}

/** The API version a request names: the bridge's header, or a socket's query (`v`), which can send no header. */
function versionOf(req) {
  const header = req.headers['x-usernode-api-version'];
  if (header != null || kindOf(req.url) !== 'room') return header;
  return new URLSearchParams(String(req.url).split('?')[1] || '').get('v');
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * The operation a write is (B5): `x-usernode-op = sha256(app, op, method,
 * path, sha256(body))`, so the SDK's name for one write can never stand for
 * another (another app, another path, another body). `op` is what the SDK
 * sent in `X-Homeroom-Op`; a write without a usable one gets a random name,
 * as today. `path` is the request target, query included.
 */
function operationId({ app, op, method, path, body }) {
  const name = typeof op === 'string' && CLIENT_OP_RE.test(op) ? op : crypto.randomUUID();
  const bodyHash = sha256(Buffer.isBuffer(body) ? body : Buffer.from(String(body || '')));
  return sha256([String(app), name, String(method || '').toUpperCase(), String(path || '/'), bodyHash].join('\n'));
}

/**
 * The claims of a pass, read but NOT checked: the gate reads only what keys
 * its caches (the app, a frontend release, a database). Whoever the pass
 * goes to checks its signature. null for anything unreadable.
 */
function passClaims(pass) {
  const text = String(pass || '');
  const dot = text.indexOf('.');
  if (dot <= 0 || text.length > 8192) return null;
  try {
    const claims = JSON.parse(Buffer.from(text.slice(0, dot), 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : null;
  } catch { return null; }
}

module.exports = {
  PREFIX, LIVE_PATH, ME_PATH, PEOPLE_PATH, TABLES_PREFIX, FUNCTIONS_PREFIX, ROOMS_PREFIX, KINDS, BODY_LIMITS,
  pathOf, kindOf, roomKey, versionOf, isWrite, tooOld, operationId, passClaims,
};
