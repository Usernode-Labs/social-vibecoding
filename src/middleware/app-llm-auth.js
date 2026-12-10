'use strict';

const crypto = require('crypto');
const log = require('../services/logger');
const platformJwt = require('../services/platform-jwt');
const { clientIp, isDirectInternalCall } = require('../services/client-ip');

// Authenticates dapp → platform LLM-proxy requests (issue #34):
// POST /api/app-llm/v1/messages etc.
//
// Sibling of anthropic-proxy-auth.js — same private-IP gate (app
// containers are on the shared docker network; this endpoint is never
// needed from the public internet) — but a different credential pair:
//
//   x-usernode-app-token   — the app's opaque per-app credential
//       (apps.llm_proxy_token, random 64-hex injected as
//       USERNODE_LLM_PROXY_TOKEN at production deploy). NOT a JWT:
//       every dapp container holds the shared JWT_SECRET, so a
//       JWT-based app identity would be forgeable by any other app.
//       Staging containers never receive the token (the column is
//       staging:private and the staging deploy path doesn't inject
//       the env var), so unreviewed PR code is rejected here.
//
//   x-usernode-user-token  — the platform-minted iframe JWT the app's
//       frontend already forwards on every request (app-conventions.md
//       "Auth — iframe token injection"); the app's server passes it
//       through. Verified with the shared JWT_SECRET; claims give the
//       user. The 1h expiry is the same bound app auth lives with.
//
// A new-framework app's function (`ctx.ai`, app framework v2) sends no user
// token: its process holds none, and no pass either. The Wasm runner adds the
// call's own `fn` pass to that one request, as
//
//   x-usernode-pass  — production's pass for this function call
//       (wasm-production.signPass, scope 'fn'), signed with
//       WASM_PROD_PASS_KEY, which only the platform holds; verified here
//       with its public half. It stands where the user token does, and only
//       when no user token came: scope 'fn', not expired, no preview's
//       (`ses` 0; a preview's pass is signed with another key and fails the
//       signature anyway), its `app` the app the app token names, and a
//       person (`user`), never a guest. The rest is unchanged: the grant,
//       its consent and its budget are that person's.
//
// A request with a user token never reads the pass: the old apps' path is
// exactly as before.
//
// On success the middleware loads the (app, user) grant row and
// requires status='active' — 403 { code: 'grant_required' } otherwise,
// which is the documented signal for an app to call
// usernode.requestLlmAccess() and retry.

// Grants are read with a short TTL cache (same 10s pattern as
// limits.js) so the steady-state per-call cost is a hash-map lookup.
// Grant mutations (routes/llm-grants.js) call invalidateGrant so
// revocation is effectively immediate.
const GRANT_CACHE_TTL_MS = 10_000;
const grantCache = new Map(); // `${appId}:${userId}` -> { grant, at }

function invalidateGrant(appId, userId) {
  if (appId != null && userId != null) {
    grantCache.delete(`${appId}:${userId}`);
  } else {
    grantCache.clear();
  }
}

async function loadGrant(pool, appId, userId) {
  const key = `${appId}:${userId}`;
  const cached = grantCache.get(key);
  if (cached && Date.now() - cached.at < GRANT_CACHE_TTL_MS) return cached.grant;
  const { rows } = await pool.query(
    `SELECT app_id, user_id, status, daily_cap_cents, allow_byok, pictures_allowed_at
       FROM app_llm_grants WHERE app_id = $1 AND user_id = $2`,
    [appId, userId]
  );
  const grant = rows[0] || null;
  grantCache.set(key, { grant, at: Date.now() });
  return grant;
}

// Look up the calling app by its opaque token. The SQL equality match
// finds the candidate row; the timingSafeEqual re-check makes the
// in-process comparison constant-time (belt and braces — the token is
// 256 bits of randomness, so the index lookup itself isn't a usable
// oracle, but the re-check costs nothing).
async function resolveApp(pool, token) {
  const { rows } = await pool.query(
    'SELECT id, slug, llm_proxy_token FROM apps WHERE llm_proxy_token = $1',
    [token]
  );
  const app = rows[0];
  if (!app || !app.llm_proxy_token) return null;
  const a = Buffer.from(token);
  const b = Buffer.from(app.llm_proxy_token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { id: app.id, slug: app.slug };
}

// App-token-only variant for the read-only app-platform API (issue
// #744): same private-IP gate and opaque-token resolution as
// appLlmAuth, but no user token and no grant check — the governance
// feed returns data every viewer of the app can already see in the
// vote panel, and the token → app-id resolution is itself the scoping
// (an app can only ever read its own feed; there is no slug parameter
// to tamper with). Staging containers never hold the token
// (staging:private column), so unreviewed PR code is rejected here
// exactly like at the LLM proxy.
//
// `{ requireUser: true }` (issue #1195) additionally demands the caller's
// iframe identity JWT in x-usernode-user-token and verifies it against
// the RESOLVED app's audience — the same cross-app-replay closure
// appLlmAuth performs below, and the same shape appStorageAuth uses:
// app token + user token, no grant. Endpoints that read platform-wide
// state rather than the app's own row take this variant, so every read
// is attributable to a real signed-in user of THIS app and rate-limits
// can be keyed per (app, user) instead of per app.
//
// `{ allowUserTokenOnly: true }` (issue #1213, requires requireUser) lets
// a caller with NO app token authenticate with the user token alone —
// the staging-preview path for the user-directory endpoints: preview
// containers hold the USERNODE_PLATFORM_API_* base URLs but deliberately no app
// token, and the person reviewing a proposal already has an iframe
// token minted for that exact app. The app identity comes from the
// token's own `aud` claim (`usernode:app:<id>`), which is only TRUSTED
// after the signature verifies against that same audience — the
// unverified read merely picks which audience to pin, so a forged aud
// fails verification and a real token can only ever name the app it
// was minted for. When the app token IS present, the path is
// byte-identical to `{ requireUser: true }` alone. Used ONLY by the
// directory routes: the governance feed stays app-token-gated, because
// unreviewed preview code has no business reading it.

// The candidate app id in a token's audience claim, read WITHOUT
// verifying the signature. Never trust the result on its own — pass it
// to verifyAppIdentityToken, which re-pins the audience.
function unverifiedAudienceAppId(token) {
  try {
    const payload = JSON.parse(
      Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')
    );
    const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    const m = /^usernode:app:(\d+)$/.exec(String(aud || ''));
    if (!m) return null;
    const id = parseInt(m[1], 10);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

// A guest (P15): a visitor with no Homeroom account at a public app that
// welcomes them. Their token names no person, so nothing here can bill,
// store or look anything up as them; the answer says why, in the code the
// app and the bridge already turn into "Make an account to continue".
const ACCOUNT_REQUIRED = Object.freeze({
  ok: false, code: 'account_required', message: 'Make an account to continue.',
});
function isGuestToken(token, appId) {
  return !!platformJwt.orNull(() => platformJwt.verifyGuestToken(token, { appId }));
}
// The unverified audience of a token, for the user-token-only path below:
// a guest audience is refused outright (refusing needs no proof).
function unverifiedGuestAudience(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    return /^usernode:app:\d+:guest$/.test(String(aud || ''));
  } catch {
    return false;
  }
}

function appPlatformAuth(pool, opts = {}) {
  const requireUser = !!opts.requireUser;
  const allowUserTokenOnly = !!opts.allowUserTokenOnly && requireUser;
  return async function appPlatformAuthMiddleware(req, res, next) {
    // #2506: "is the resolved address private" is not the same question as
    // "did this come from inside" — on a trusted-proxy DNS failure clientIp
    // falls back to the ingress's own private address.
    if (!isDirectInternalCall(req)) {
      log.warn('app-platform-auth', 'Rejected non-direct internal call',
        { ip: clientIp(req), path: req.path });
      return res.status(403).json({ ok: false, code: 'forbidden_ip' });
    }

    const appToken = req.headers['x-usernode-app-token'];
    const userToken = req.headers['x-usernode-user-token'];
    const userTokenOnly = allowUserTokenOnly && !appToken
      && !!userToken && typeof userToken === 'string';

    if (!userTokenOnly
      && (!appToken || typeof appToken !== 'string' || !/^[0-9a-f]{64}$/.test(appToken))) {
      // Covers "neither credential" too — the error contract for a caller
      // that presents nothing is unchanged from before #1213.
      return res.status(401).json({ ok: false, code: 'missing_app_token' });
    }

    if (requireUser) {
      if (!userToken || typeof userToken !== 'string') {
        return res.status(401).json({ ok: false, code: 'missing_user_token' });
      }
      if (!process.env.IFRAME_JWT_PUBLIC_KEY) {
        log.error('app-platform-auth', 'IFRAME_JWT_PUBLIC_KEY not configured');
        return res.status(500).json({ ok: false, code: 'server_misconfigured' });
      }
    }

    let app;
    if (userTokenOnly) {
      // The signature is what authenticates the app identity; the
      // unverified aud only selects which audience the verifier pins.
      if (unverifiedGuestAudience(userToken)) return res.status(401).json(ACCOUNT_REQUIRED);
      const candidateAppId = unverifiedAudienceAppId(userToken);
      if (!candidateAppId) {
        return res.status(401).json({ ok: false, code: 'bad_user_token' });
      }
      try {
        const { rows } = await pool.query(
          'SELECT id, slug FROM apps WHERE id = $1', [candidateAppId]
        );
        app = rows[0] ? { id: rows[0].id, slug: rows[0].slug } : null;
      } catch (err) {
        log.error('app-platform-auth', 'App row lookup failed', { err: err.message });
        return res.status(500).json({ ok: false, code: 'lookup_failed' });
      }
      if (!app) {
        return res.status(401).json({ ok: false, code: 'bad_app_token' });
      }
    } else {
      try {
        app = await resolveApp(pool, appToken);
      } catch (err) {
        log.error('app-platform-auth', 'App token lookup failed', { err: err.message });
        return res.status(500).json({ ok: false, code: 'lookup_failed' });
      }
      if (!app) {
        return res.status(401).json({ ok: false, code: 'bad_app_token' });
      }
    }

    let userId = null;
    if (requireUser) {
      // Verified against the RESOLVED app's audience — a token minted for
      // app A carries `usernode:app:<A>` and is rejected when presented
      // alongside app B's app token. On the user-token-only path the
      // "resolved" app came from the token's own aud, and this same
      // verification is what makes that identity authentic.
      //
      // The user-token-only path is a preview's (it holds no app token), and
      // a preview's viewer carries a preview identity, signed with the
      // preview key (platform-jwt.js, "Preview identities"): this path takes
      // it, as it took the production identity previews were framed with
      // before. With an app token, production identities only, as always.
      let claims;
      try {
        claims = platformJwt.verifyAppIdentityToken(userToken, { appId: app.id, ...(userTokenOnly ? { allowPreview: true } : {}) });
      } catch (err) {
        if (isGuestToken(userToken, app.id)) return res.status(401).json(ACCOUNT_REQUIRED);
        return res.status(401).json({ ok: false, code: 'bad_user_token', message: err.message });
      }
      if (!claims || typeof claims.id !== 'number' || claims.scope) {
        return res.status(403).json({ ok: false, code: 'bad_user_token' });
      }
      // The canonical platform's app-scoped identities are for previews.
      // They must not turn a sanitized clone into a production directory
      // client. Production Homeroom uses its normal cookie-authenticated API.
      if (userTokenOnly && app.slug === require('../services/platform-preview-data-policy').PLATFORM_SLUG) {
        return res.status(403).json({ ok: false, code: 'preview_directory_unavailable' });
      }
      userId = claims.id;
      try {
        const live = await pool.query('SELECT id FROM users WHERE id = $1', [userId]);
        if (!live.rows.length) return res.status(401).json({ ok: false, code: 'bad_user_token' });
      } catch { return res.status(503).json({ ok: false, code: 'lookup_failed' }); }
    }

    req.appPlatform = { appId: app.id, appSlug: app.slug, userId };
    if (userTokenOnly) req.appPlatform.viaUserToken = true;
    next();
  };
}

// ── A function's `fn` pass ───────────────────────────────────────────────

// The production pass's public half, as a key object, kept while the
// platform's key stays the same.
let passVerifier = null;
function productionPassKey() {
  const raw = require('../services/wasm-production').passPublicKey();
  if (!passVerifier || passVerifier.raw !== raw) {
    // SPKI prefix for an Ed25519 key (RFC 8410).
    const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(raw, 'base64')]);
    passVerifier = { raw, key: crypto.createPublicKey({ key: der, format: 'der', type: 'spki' }) };
  }
  return passVerifier.key;
}

const PASS_MAX_CHARS = 8192;
const PASS_PART = /^[A-Za-z0-9_-]+$/;
// A function's pass lives 300 s (wasm-production PASS_TTL_S); one that
// claims to live longer was not made for a function call.
const FN_PASS_MAX_S = 300;
// Room for a pass signed by another of the platform's processes.
const PASS_SKEW_S = 5;

/**
 * The person a function call's `fn` pass names, for `appId`: { user } or
 * { refused: { status, body } }. Throws only when the platform holds no
 * production pass key (WASM_PROD_PASS_KEY).
 */
function fnPassUser(pass, appId, { now = Date.now() } = {}) {
  const bad = (message) => ({ refused: { status: 401, body: { ok: false, code: 'bad_pass', message } } });
  if (pass.length > PASS_MAX_CHARS) return bad('The pass is too long');
  const parts = pass.split('.');
  if (parts.length !== 2 || !PASS_PART.test(parts[0]) || !PASS_PART.test(parts[1])) return bad('The pass is not one');
  const sig = Buffer.from(parts[1], 'base64url');
  if (sig.length !== 64 || !crypto.verify(null, Buffer.from(parts[0]), productionPassKey(), sig)) {
    return bad('The pass is not production\'s');
  }
  let claims;
  try { claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch { return bad('The pass is not one'); }
  if (!claims || typeof claims !== 'object' || claims.v !== 1) return bad('The pass is not one');
  if (claims.scope !== 'fn') return bad('The pass is not a function call\'s');
  if (claims.ses !== 0) return bad('The pass is a preview\'s');
  const s = Math.floor(now / 1000);
  // The platform signs it and reads it here, on one clock: expired is expired.
  if (!Number.isSafeInteger(claims.exp) || claims.exp <= s) return bad('The pass has expired');
  if (claims.exp > s + FN_PASS_MAX_S + PASS_SKEW_S) return bad('The pass lives longer than a function call');
  if (claims.app !== Number(appId)) return bad('The pass is another app\'s');
  if (claims.user == null || claims.role === 'guest') return { refused: { status: 401, body: ACCOUNT_REQUIRED } };
  if (!Number.isSafeInteger(claims.user) || claims.user <= 0) return bad('The pass names nobody');
  return { user: claims.user };
}

function appLlmAuth(pool, config) {
  return async function appLlmAuthMiddleware(req, res, next) {
    // #2506: "is the resolved address private" is not the same question as
    // "did this come from inside" — on a trusted-proxy DNS failure clientIp
    // falls back to the ingress's own private address.
    if (!isDirectInternalCall(req)) {
      log.warn('app-llm-auth', 'Rejected non-direct internal call',
        { ip: clientIp(req), path: req.path });
      return res.status(403).json({ ok: false, code: 'forbidden_ip' });
    }

    const appToken = req.headers['x-usernode-app-token'];
    if (!appToken || typeof appToken !== 'string' || !/^[0-9a-f]{64}$/.test(appToken)) {
      return res.status(401).json({ ok: false, code: 'missing_app_token' });
    }

    const userToken = req.headers['x-usernode-user-token'];
    // A function's call: no user token, its runner's `fn` pass instead.
    const fnPass = (!userToken || typeof userToken !== 'string') ? req.headers['x-usernode-pass'] : null;
    if (typeof fnPass === 'string' && fnPass) return fnPassCall(pool, req, res, next, appToken, fnPass);
    if (!userToken || typeof userToken !== 'string') {
      return res.status(401).json({ ok: false, code: 'missing_user_token' });
    }

    if (!process.env.IFRAME_JWT_PUBLIC_KEY) {
      log.error('app-llm-auth', 'IFRAME_JWT_PUBLIC_KEY not configured');
      return res.status(500).json({ ok: false, code: 'server_misconfigured' });
    }

    // Resolve the app FIRST — the user token is verified against THIS
    // app's audience below, so the app identity has to be known before
    // the token is trusted.
    let app;
    try {
      app = await resolveApp(pool, appToken);
    } catch (err) {
      log.error('app-llm-auth', 'App token lookup failed', { err: err.message });
      return res.status(500).json({ ok: false, code: 'lookup_failed' });
    }
    if (!app) {
      return res.status(401).json({ ok: false, code: 'bad_app_token' });
    }

    // Verify against the RESOLVED app's audience. This is what closes the
    // cross-app replay hole: under the old shared secret, app B's server
    // could take a user token minted for app A (any app the user visited)
    // and spend that user's AI budget through B's own app token. Now a
    // token minted for A carries audience `usernode:app:<A>` and is
    // rejected here when presented alongside B's app token.
    let claims;
    try {
      claims = platformJwt.verifyAppIdentityToken(userToken, { appId: app.id });
    } catch (err) {
      if (isGuestToken(userToken, app.id)) return res.status(401).json(ACCOUNT_REQUIRED);
      return res.status(401).json({ ok: false, code: 'bad_user_token', message: err.message });
    }
    // Belt-and-braces on the identity shape. `pur`/audience/algorithm are
    // already pinned by the verifier; this still rejects an infrastructure
    // token that somehow carried a scope claim.
    if (!claims || typeof claims.id !== 'number' || claims.scope) {
      return res.status(403).json({ ok: false, code: 'bad_user_token' });
    }
    return admit(pool, req, res, next, app, claims.id);
  };
}

// The person's grant for the app, whichever credential named them.
async function admit(pool, req, res, next, app, userId) {
  let grant;
  try {
    grant = await loadGrant(pool, app.id, userId);
  } catch (err) {
    log.error('app-llm-auth', 'Grant lookup failed', {
      appId: app.id, userId, err: err.message,
    });
    return res.status(500).json({ ok: false, code: 'lookup_failed' });
  }
  if (!grant || grant.status !== 'active') {
    return res.status(403).json({
      ok: false,
      code: 'grant_required',
      message: 'The user has not granted this app access to their AI budget. ' +
        'Have the frontend call usernode.requestLlmAccess() and retry.',
    });
  }

  req.appLlm = {
    appId: app.id,
    appSlug: app.slug,
    userId,
    grant: {
      dailyCapCents: Number(grant.daily_cap_cents),
      allowByok: !!grant.allow_byok,
      // Pictures are a separate acknowledgement: a grant made before
      // they existed has no timestamp and must be asked again.
      picturesAllowed: !!grant.pictures_allowed_at,
    },
  };
  return next();
}

// A function's `ctx.ai` (the header comment): the app by its token, then
// the person by the call's `fn` pass, verified for that app.
// The new-framework app an app token names, or null for any other token.
async function resolveFramework2App(pool, token) {
  const { rows } = await pool.query(
    'SELECT id, slug, llm_proxy_token, framework FROM apps WHERE llm_proxy_token = $1',
    [token]
  );
  const app = rows[0];
  if (!app || !app.llm_proxy_token || Number(app.framework) !== 2) return null;
  const a = Buffer.from(token);
  const b = Buffer.from(app.llm_proxy_token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { id: app.id, slug: app.slug };
}

async function fnPassCall(pool, req, res, next, appToken, pass) {
  let app;
  try {
    app = await resolveFramework2App(pool, appToken);
  } catch (err) {
    log.error('app-llm-auth', 'App token lookup failed', { err: err.message });
    return res.status(500).json({ ok: false, code: 'lookup_failed' });
  }
  // Only a new-framework app's function sends a pass. Any other caller with
  // no user token is answered as it always was.
  if (!app) {
    return res.status(401).json({ ok: false, code: 'missing_user_token' });
  }
  let who;
  try {
    who = fnPassUser(pass, app.id);
  } catch (err) {
    log.error('app-llm-auth', 'No production pass key to verify a function\'s pass', { err: err.message });
    return res.status(500).json({ ok: false, code: 'server_misconfigured' });
  }
  if (who.refused) return res.status(who.refused.status).json(who.refused.body);
  return admit(pool, req, res, next, app, who.user);
}

module.exports = { appLlmAuth, appPlatformAuth, invalidateGrant, fnPassUser };
