'use strict';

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
// (B10); `room` for one person's connection to a room, which the gate renews
// every 30 s for as long as it is open; `migrate` for a release's data migrations, whose statements may run
// five minutes each (B8).
const PASS_TTL_S = new Map([
  ['req', 300], ['setup', 300],
  ['tables', 60], ['fn', 300], ['watch', 1800], ['erase', 300], ['migrate', 600], ['room', 120],
]);
// Today's two, signed exactly as before for old apps' twins.
const OLD_SCOPES = new Set(['req', 'setup']);
const MODULE_SCOPES = new Set(['req', 'setup', 'fn', 'room']);
const DECL_REQUIRED = new Set(['tables', 'fn', 'migrate', 'room']);
const DECL_ALLOWED = new Set(['tables', 'fn', 'migrate', 'watch', 'erase', 'room']);
const ROLE_SCOPES = new Set(['tables', 'fn', 'watch', 'room']);
const VISITOR_SCOPES = new Set(['tables', 'room']);
const PASS_ROLES = new Set(['guest', 'signed_in', 'member', 'admin']);
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * A pass's claims, in the order they are written (shared with
 * wasm-production.js, which checks its own database names and passes its
 * own lifetimes). `req` and
 * `setup` are today's, byte for byte: v, app, ses, mod, db, user, scope, exp
 * and env when there is one; they carry none of the new fields. The new
 * scopes (STEP2-BUILD-CONTRACT.md section 2) write v, app, ses, mod (`fn`
 * and `room`), db, user, username, role, decl, scope, exp, env: `role` for
 * `tables`, `fn`, `watch` and `room`, with `user` null exactly for a guest and no
 * username for one; `decl`, the SHA-256 of the release's declarations,
 * required for `tables`, `fn`, `migrate` and `room`; `rel` (`room` only), the
 * release's number, so a room knows which of two is newer. `visitor`
 * (`tables` and `room`) says
 * the app is shared with this person, who is not in the project: they may
 * read what every member reads (framework2/sharing.js, openToVisitors).
 */
function passClaims({
  appId, ses, moduleHash = null, db, userId = null, scope = 'req', env = null,
  username = null, role = null, declHash = null, visitor = false, release = null,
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
  if (visitor && (!VISITOR_SCOPES.has(scope) || !['guest', 'signed_in'].includes(role))) throw new Error("Only a table or room pass of somebody outside the project is a visitor's");
  if (username != null && (typeof username !== 'string' || !username)) throw new Error('A pass\'s username is a string');
  if (declHash != null || DECL_REQUIRED.has(scope)) {
    if (!DECL_ALLOWED.has(scope)) throw new Error(`A ${scope} pass names no declarations`);
    if (!SHA256_RE.test(String(declHash || ''))) throw new Error(`A ${scope} pass names its release's declarations by their SHA-256`);
  }
  if ((scope === 'room') !== Number.isSafeInteger(release) || (release != null && release < 1)) throw new Error('A room pass, and no other, says its release');
  return {
    v: PASS_VERSION, app: Number(appId), ses,
    ...(MODULE_SCOPES.has(scope) ? { mod: moduleHash } : {}),
    db, user,
    ...(username != null ? { username } : {}),
    ...(role != null ? { role } : {}),
    ...(visitor ? { visitor: true } : {}),
    ...(declHash != null ? { decl: declHash } : {}),
    ...(release != null ? { rel: release } : {}),
    scope, exp, ...tail,
  };
}

module.exports = { PASS_VERSION, PASS_TTL_S, passClaims };
