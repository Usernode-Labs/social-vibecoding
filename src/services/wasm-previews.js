'use strict';

// Wasm previews (pilot): the rules every part of the platform shares about
// the second, WebAssembly preview a switched project's proposals get beside
// their Node one. runtime/wasm/README.md describes the whole arrangement;
// this module is what the platform decides with:
//
//   - WHICH projects: an admin's list, stored in platform_settings and read
//     through a short cache, like services/preview-projects-setting.js. Only
//     on a deploy with WASM_PREVIEWS=on, which brings the runners up
//     (services/wasm-runtime.js); off, nothing here ever answers yes.
//   - NAMES: the twin's database beside its attempt's (`…_w`, on the preview
//     server like every attempt database), and its address beside the
//     preview's (`<slug>--s<id>--wasm`, which app-access.parseAppHost and
//     the waking page already read as that preview's).
//   - THE PASS the platform signs for each request to a twin, which the
//     runner and the data service check (Ed25519, WASM_PASS_KEY).
//   - THE PASSWORD of a twin database's owner login, derived from its name
//     with WASM_DB_SECRET, so the data service can log in without the
//     platform handing a password to anything.

const crypto = require('crypto');
const log = require('./logger');

const KEY = 'wasm_previews';
const CACHE_TTL_MS = 10 * 1000;
// The label suffix of a twin's address and the database suffix of its copy.
const HOST_SUFFIX = '--wasm';
const DB_SUFFIX = '_w';
// What the runner Service and the data service are called in the app
// namespace (services/wasm-runtime.js creates both).
const RUNNER_NAME = 'usernode-wasm-runner';
const DATA_NAME = 'usernode-wasm-data';
const PASS_VERSION = 1;
// A request's pass outlives the request: the runner gives one 280 s
// (WASM_REQUEST_TIMEOUT_MS), and the data service checks the pass at every
// query, so one saving a long AI answer must still hold. A pass is bound to
// one app database whatever its age.
//
// The new framework's scopes (app-reviews/STEP2-BUILD-CONTRACT.md section 2)
// beside them: `tables` for one table request, short so a stolen one works
// for a minute (B3); `fn` as long as a request, a function may wait on an AI
// call; `watch` for a page's live stream (B7); `erase` for a person's data
// (B10); `migrate` for a release's data migrations, whose statements may run
// five minutes each (B8).
const PASS_TTL_S = new Map([
  ['req', 300], ['setup', 300],
  ['tables', 60], ['fn', 300], ['watch', 1800], ['erase', 300], ['migrate', 600],
]);
// Today's two, signed exactly as before for old apps' twins.
const OLD_SCOPES = new Set(['req', 'setup']);
const MODULE_SCOPES = new Set(['req', 'setup', 'fn']);
const DECL_REQUIRED = new Set(['tables', 'fn', 'migrate']);
const DECL_ALLOWED = new Set(['tables', 'fn', 'migrate', 'watch', 'erase']);
const ROLE_SCOPES = new Set(['tables', 'fn', 'watch']);
const PASS_ROLES = new Set(['guest', 'signed_in', 'member', 'admin']);
const SHA256_RE = /^[0-9a-f]{64}$/;

// Postgres keeps 63 bytes of a name; a twin's owner login is `<db>_owner`.
const MAX_DB_BYTES = 63 - '_owner'.length;
const ATTEMPT_DB_RE = /^(app_[a-z0-9_]+?)(_staging_s\d+_[0-9a-f]{6})$/;
const TWIN_DB_RE = /^app_[a-z0-9_]+_staging_s\d+_[0-9a-f]{6}_w$/;

/** Whether this deploy runs Wasm previews at all (the runners exist). */
function deployOn(config) {
  const value = config?.wasmPreviews?.mode ?? process.env.WASM_PREVIEWS ?? 'off';
  if (String(value).trim().toLowerCase() !== 'on') return false;
  const runtime = config?.appRuntime || process.env.APP_RUNTIME || 'docker';
  // Never inside a preview of the platform itself: the runners are the
  // cluster's, and a preview has none of the keys.
  return runtime === 'kubernetes' && process.env.USERNODE_ENV !== 'staging';
}

// Per pool, so tests that each mount their own fake pool never share an answer.
const caches = new WeakMap();

function parseStored(raw) {
  try {
    const list = JSON.parse(String(raw || '[]'));
    if (!Array.isArray(list)) return new Set();
    return new Set(list.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0));
  } catch {
    return new Set();
  }
}

/** The switched projects' ids. Never throws: a failed read is "none". */
async function projects(pool) {
  const cached = caches.get(pool);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.ids;
  let ids = new Set();
  try {
    const { rows } = await pool.query('SELECT value FROM platform_settings WHERE key = $1', [KEY]);
    ids = parseStored(rows[0] && rows[0].value);
  } catch (err) {
    log.warn('wasm-previews', 'Wasm previews setting read failed; treating it as none', { err: err.message });
    return new Set();
  }
  caches.set(pool, { ids, at: Date.now() });
  return ids;
}

/** Whether a proposal of this project gets a Wasm twin, here and now. */
async function enabledFor(config, pool, appId) {
  if (!deployOn(config)) return false;
  return (await projects(pool)).has(Number(appId));
}

/** null when acceptable, else the reason: a list of project ids. */
function validate(value) {
  if (!Array.isArray(value)) return 'projects must be a list of project ids.';
  if (value.length > 20) return 'At most 20 projects can be switched to Wasm previews.';
  if (!value.every((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0)) return 'projects must be project ids.';
  return null;
}

async function set(pool, { projects: ids, actorId = null }) {
  const list = [...new Set(ids.map(Number))].sort((a, b) => a - b);
  if (!list.length) {
    await pool.query('DELETE FROM platform_settings WHERE key = $1', [KEY]);
  } else {
    await pool.query(
      `INSERT INTO platform_settings (key, value, updated_at, updated_by)
       VALUES ($1, $2, NOW(), $3)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
      [KEY, JSON.stringify(list), actorId]
    );
  }
  caches.delete(pool);
}

/** What the admin API answers: whether the deploy runs them, and for whom. */
async function adminPayload(pool, config) {
  const ids = [...await projects(pool)];
  let named = [];
  if (ids.length) {
    const { rows } = await pool.query('SELECT id, slug FROM apps WHERE id = ANY($1::int[]) ORDER BY id', [ids]);
    named = rows.map((r) => ({ id: r.id, slug: r.slug }));
  }
  return { deploy: deployOn(config) ? 'on' : 'off', projects: named };
}

// ── Names ────────────────────────────────────────────────────────────────

/**
 * The twin's database for an attempt's: the attempt's name with `_w`, its
 * slug part shortened when that is needed to keep the owner login within 63
 * bytes. null for a name that is not an attempt database (a preview built
 * before the machine, or a platform preview), which then gets no twin.
 */
function twinDb(attemptDb) {
  const m = ATTEMPT_DB_RE.exec(String(attemptDb || ''));
  if (!m) return null;
  const [, prefix, tail] = m;
  const room = MAX_DB_BYTES - tail.length - DB_SUFFIX.length;
  if (room < 'app_x'.length) return null;
  return `${prefix.slice(0, room)}${tail}${DB_SUFFIX}`;
}

function isTwinDb(name) {
  return TWIN_DB_RE.test(String(name || ''));
}

/** The twin's DNS label for a preview's (`<slug>--s<id>` → `<slug>--s<id>--wasm`). */
function twinLabel(slug, sessionId) {
  return `${slug}--s${Number(sessionId)}${HOST_SUFFIX}`;
}

/** Whether a parsed app host (app-access.parseAppHost) is a Wasm twin, and of which preview. */
function twinOfLabel(label) {
  const m = /^([a-z0-9-]+?)--s(\d+)--wasm$/.exec(String(label || ''));
  return m ? { slug: m[1], sessionId: Number(m[2]) } : null;
}

// ── Passes ───────────────────────────────────────────────────────────────

let signingKey = null;
function passKey() {
  if (signingKey) return signingKey;
  const pem = process.env.WASM_PASS_KEY || '';
  if (!pem) throw new Error('WASM_PASS_KEY is not set; Wasm twins cannot be reached');
  signingKey = crypto.createPrivateKey(pem.includes('BEGIN') ? pem : Buffer.from(pem, 'base64').toString('utf8'));
  if (signingKey.asymmetricKeyType !== 'ed25519') throw new Error('WASM_PASS_KEY must be an Ed25519 key');
  return signingKey;
}

/**
 * A pass for one request to a twin (`scope` 'req') or for its release's
 * setup run ('setup'): which project, preview, module and database, and who
 * is signed in (null for nobody). runtime/wasm/README.md "The pass".
 */
function signPass({
  appId, sessionId, moduleHash = null, db, userId = null, scope = 'req', env = null,
  username = null, role = null, declHash = null,
}, { now = Date.now() } = {}) {
  if (!isTwinDb(db)) throw new Error('A pass names a twin database');
  const claims = passClaims({
    appId, ses: Number(sessionId), moduleHash, db, userId, scope, env, username, role, declHash,
  }, { now });
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.sign(null, Buffer.from(body), passKey()).toString('base64url');
  return `${body}.${sig}`;
}

/**
 * A pass's claims, in the order they are written (shared with
 * wasm-production.js, which checks its own database names and passes its
 * own lifetimes). `req` and
 * `setup` are today's, byte for byte: v, app, ses, mod, db, user, scope, exp
 * and env when there is one; they carry none of the new fields. The new
 * scopes (STEP2-BUILD-CONTRACT.md section 2) write v, app, ses, mod (`fn`
 * only), db, user, username, role, decl, scope, exp, env: `role` for
 * `tables`, `fn` and `watch`, with `user` null exactly for a guest and no
 * username for one; `decl`, the SHA-256 of the release's declarations,
 * required for `tables`, `fn` and `migrate`.
 */
function passClaims({
  appId, ses, moduleHash = null, db, userId = null, scope = 'req', env = null,
  username = null, role = null, declHash = null,
}, { now = Date.now(), ttl = PASS_TTL_S } = {}) {
  if (!ttl.has(scope)) throw new Error(`Unknown pass scope ${scope}`);
  if (MODULE_SCOPES.has(scope)) {
    if (!SHA256_RE.test(String(moduleHash || ''))) throw new Error('A pass names its module by its SHA-256');
  } else if (moduleHash != null) {
    throw new Error(`A ${scope} pass names no module`);
  }
  const exp = Math.floor(now / 1000) + ttl.get(scope);
  const tail = env && Object.keys(env).length ? { env } : {};
  if (OLD_SCOPES.has(scope)) {
    if (username != null || role != null || declHash != null) {
      throw new Error(`A ${scope} pass is today's: it carries no username, role or declarations`);
    }
    return {
      v: PASS_VERSION, app: Number(appId), ses, mod: moduleHash, db,
      user: userId == null ? null : Number(userId), scope, exp, ...tail,
    };
  }
  const user = userId == null ? null : Number(userId);
  if (user != null && !(Number.isSafeInteger(user) && user > 0)) throw new Error('A pass names its person by their id');
  if (ROLE_SCOPES.has(scope)) {
    if (!PASS_ROLES.has(role)) throw new Error(`A ${scope} pass says who is asking: role is one of guest, signed_in, member, admin`);
    if ((role === 'guest') !== (user == null)) throw new Error('A pass names its person exactly when they are not a guest');
    if (role === 'guest' && username != null) throw new Error("A guest's pass has no username");
  } else if (role != null || username != null) {
    throw new Error(`A ${scope} pass carries no role or username`);
  }
  if (username != null && (typeof username !== 'string' || !username)) throw new Error('A pass\'s username is a string');
  if (declHash != null || DECL_REQUIRED.has(scope)) {
    if (!DECL_ALLOWED.has(scope)) throw new Error(`A ${scope} pass names no declarations`);
    if (!SHA256_RE.test(String(declHash || ''))) throw new Error(`A ${scope} pass names its release's declarations by their SHA-256`);
  }
  return {
    v: PASS_VERSION, app: Number(appId), ses,
    ...(MODULE_SCOPES.has(scope) ? { mod: moduleHash } : {}),
    db, user,
    ...(username != null ? { username } : {}),
    ...(role != null ? { role } : {}),
    ...(declHash != null ? { decl: declHash } : {}),
    scope, exp, ...tail,
  };
}

/**
 * What a twin's code finds in process.env beside what the runner sets, as
 * its container would (app-identity-env.js): the project's name and address
 * and the platform's origin. It rides in each pass, so it stays this small.
 */
function twinEnv(app) {
  const origin = require('./app-identity-env').platformOrigin();
  return {
    USERNODE_APP_NAME: String(app?.name || ''),
    USERNODE_APP_SLUG: String(app?.slug || ''),
    ...(origin ? { USERNODE_PLATFORM_ORIGIN: origin } : {}),
  };
}

/** The raw 32-byte public half, base64: what runners and the data service check with. */
function passPublicKey() {
  const der = crypto.createPublicKey(passKey()).export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32).toString('base64');
}

// ── The twin database's password ─────────────────────────────────────────

/** hex(HMAC-SHA256(WASM_DB_SECRET, db)): set by the platform, derived by the data service. */
function dbPassword(db) {
  const secret = process.env.WASM_DB_SECRET || '';
  if (secret.length < 32) throw new Error('WASM_DB_SECRET is not set (32 characters at least)');
  if (!isTwinDb(db)) throw new Error('Only a twin database gets a derived password');
  return crypto.createHmac('sha256', secret).update(db).digest('hex');
}

function _resetForTest() { signingKey = null; }

module.exports = {
  KEY, CACHE_TTL_MS, HOST_SUFFIX, DB_SUFFIX, RUNNER_NAME, DATA_NAME, PASS_VERSION,
  deployOn, projects, enabledFor, validate, set, adminPayload,
  twinDb, isTwinDb, twinLabel, twinOfLabel,
  signPass, passClaims, passPublicKey, dbPassword, twinEnv, PASS_TTL_S,
  _resetForTest,
};
