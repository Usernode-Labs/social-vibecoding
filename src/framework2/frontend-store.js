'use strict';

// Where the frontends of apps made on the new framework are kept (framework
// v2, step 2: app-reviews/STEP2-FRONTEND-DESIGN.md, parts A3 and A6). The one
// module that reads or writes frontend_files and frontend_lists
// (src/db/migrations/frontend-releases.sql): the frontend build stores
// through it (framework2/frontend-build.js) and the frontend server reads
// through it (scripts/serve-frontend.js). Object storage later replaces this
// module and nothing else, so nothing outside it names those tables.
//
//   A FILE is stored once, by the SHA-256 of its bytes, whichever app or
//   release carries it. The hash is always computed here, never taken from a
//   caller.
//   A LIST is one built frontend: { v: 1, files: [{ path, sha256, size, type,
//   immutable }] }, sorted by path, named by the SHA-256 of its canonical
//   JSON, and stored as ONE APP'S list. A path is served only from a list
//   read for the app that asks, so one app's pass can never read another
//   app's list, even one with the same files.
//
// Paths are relative ("index.html", "js/app.js"): the address the gate
// serves is "/" + path. checkPath is the one rule for them, used by the
// build when it makes a list and here when one is stored or read.
//
// Dependency-free apart from what a caller hands it: every function takes a
// `db` with node-postgres's `query` (a Pool or a Client), so the frontend
// server can use it with its own read-only login and no platform boot.

const crypto = require('node:crypto');

const LIST_VERSION = 1;
const HASH_RE = /^[0-9a-f]{64}$/;
// The Ingress's shared asset paths (scripts/serve-platform-assets.js
// PREFIXES), and `_homeroom`, the new framework's API prefix
// (app-reviews/STEP2-BACKEND-DESIGN.md B2): a frontend file there would be
// shadowed by them, or shadow them.
const RESERVED_FIRST_SEGMENTS = Object.freeze(['usernode-bridge', 'usernode-native', 'usernode-tailwind', '_homeroom']);
const PATH_MAX = 512;

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * Why `path` cannot be a frontend file's path, or null when it can. A path is
 * relative, made of non-empty segments, with no `.`/`..` segment, no
 * backslash, NUL or other control character, at most PATH_MAX bytes, and not
 * under a reserved prefix.
 */
function pathProblem(path) {
  if (typeof path !== 'string' || !path) return 'empty path';
  if (Buffer.byteLength(path) > PATH_MAX) return 'path too long';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'control character in path';
  if (path.includes('\\')) return 'backslash in path';
  if (path.startsWith('/')) return 'absolute path';
  const segments = path.split('/');
  if (segments.some((s) => s === '')) return 'empty segment in path';
  if (segments.some((s) => s === '.' || s === '..')) return 'dot segment in path';
  if (RESERVED_FIRST_SEGMENTS.includes(segments[0])) return `reserved path /${segments[0]}/`;
  return null;
}

function checkPath(path) {
  const problem = pathProblem(path);
  if (problem) throw Object.assign(new Error(`Not a frontend path (${problem}): ${JSON.stringify(String(path).slice(0, 80))}`), { code: 'frontend_path' });
  return path;
}

/**
 * A request path ("/js/app.js", query already removed) as a stored path
 * ("js/app.js"), or null: percent-decoded once, "/" read as "index.html"
 * (and no other directory as its index), and refused when the decoded path
 * breaks checkPath's rule (so "%2e%2e", "%00" and a doubled slash never reach
 * a lookup).
 */
function requestPath(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  const path = decoded === '/' ? 'index.html' : decoded.slice(1);
  return pathProblem(path) ? null : path;
}

/** The canonical list for `entries` ({ path, sha256, size, type, immutable }), and its hash. */
function canonicalList(entries) {
  const seen = new Set();
  const files = entries.map((e) => {
    checkPath(e.path);
    if (seen.has(e.path)) throw Object.assign(new Error(`Two files at one path: ${e.path}`), { code: 'frontend_path' });
    seen.add(e.path);
    if (!HASH_RE.test(String(e.sha256 || ''))) throw new Error(`A list names each file by its SHA-256: ${e.path}`);
    if (!Number.isSafeInteger(e.size) || e.size < 0) throw new Error(`A list gives each file's size: ${e.path}`);
    if (typeof e.type !== 'string' || !e.type || e.type.length > 200) throw new Error(`A list gives each file's type: ${e.path}`);
    return { path: e.path, sha256: e.sha256, size: e.size, type: e.type, immutable: Boolean(e.immutable) };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const list = { v: LIST_VERSION, files };
  const json = JSON.stringify(list);
  return { list, json, sha256: sha256(json) };
}

/**
 * Stores a built frontend for one app: each file once by its hash, then its
 * list, in one transaction (`pool` must offer connect()). `files` are
 * { path, bytes, type, immutable }. Answers { sha256, list }: the hash is
 * what a release and a pass name. Storing the same frontend twice changes
 * nothing.
 */
async function storeFrontend(pool, appId, files) {
  if (!Number.isSafeInteger(Number(appId)) || Number(appId) <= 0) throw new Error('storeFrontend needs an app id');
  const entries = files.map((f) => {
    if (!Buffer.isBuffer(f.bytes)) throw new Error(`A frontend file's bytes are a Buffer: ${f.path}`);
    return { path: f.path, sha256: sha256(f.bytes), size: f.bytes.length, type: f.type, immutable: f.immutable, bytes: f.bytes };
  });
  const { list, json, sha256: hash } = canonicalList(entries);
  const unique = new Map(entries.map((e) => [e.sha256, e.bytes]));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [hex, bytes] of unique) {
      await client.query(`INSERT INTO frontend_files (sha256, size, bytes) VALUES ($1, $2, $3)
        ON CONFLICT (sha256) DO NOTHING`, [hex, bytes.length, bytes]);
    }
    await client.query(`INSERT INTO frontend_lists (app_id, sha256, files) VALUES ($1, $2, $3::jsonb)
      ON CONFLICT (app_id, sha256) DO NOTHING`, [Number(appId), hash, json]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { sha256: hash, list };
}

/** One app's list by its hash ({ v, files }), or null when that app has none by that hash. */
async function readList(db, appId, listHash) {
  if (!HASH_RE.test(String(listHash || '')) || !Number.isSafeInteger(Number(appId))) return null;
  const { rows: [row] } = await db.query('SELECT files FROM frontend_lists WHERE app_id = $1 AND sha256 = $2',
    [Number(appId), listHash]);
  return row ? row.files : null;
}

/** A stored file's bytes by their hash, checked against it, or null. */
async function readFileBytes(db, fileHash) {
  if (!HASH_RE.test(String(fileHash || ''))) return null;
  const { rows: [row] } = await db.query('SELECT bytes FROM frontend_files WHERE sha256 = $1', [fileHash]);
  if (!row) return null;
  if (sha256(row.bytes) !== fileHash) {
    throw Object.assign(new Error(`Stored frontend file does not match its hash: ${fileHash}`), { code: 'frontend_corrupt' });
  }
  return row.bytes;
}

/** The entry for `path` in a list, or null. */
function entryAt(list, path) {
  if (!list || !Array.isArray(list.files) || pathProblem(path)) return null;
  return list.files.find((f) => f.path === path) || null;
}

/** One file of one app's list: { entry, bytes }, or null. */
async function readFile(db, appId, listHash, path) {
  const entry = entryAt(await readList(db, appId, listHash), path);
  if (!entry) return null;
  const bytes = await readFileBytes(db, entry.sha256);
  return bytes ? { entry, bytes } : null;
}

module.exports = {
  LIST_VERSION, RESERVED_FIRST_SEGMENTS, PATH_MAX,
  sha256, pathProblem, checkPath, requestPath, canonicalList,
  storeFrontend, readList, readFileBytes, entryAt, readFile,
};
