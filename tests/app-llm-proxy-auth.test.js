// Tests for the app-LLM proxy auth middleware (issue #34) —
// src/middleware/app-llm-auth.js. The door itself (private-IP gate,
// bad/missing app token, expired/garbage/wrong-scope/cross-app/preview
// user token) is one contract shared with the other app-facing doors:
// tests/app-token-door-contract.test.js. This file covers what is the AI
// proxy's own: missing or revoked grant → grant_required, the grant cache,
// and the success path populating req.appLlm.
//
// Run with: node --test tests/app-llm-proxy-auth.test.js

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
require('./platform-keys').setPlatformKeys();
const platformJwt = require('../src/services/platform-jwt');

const { appLlmAuth, invalidateGrant } = require('../src/middleware/app-llm-auth');

const APP_TOKEN = 'a'.repeat(64);
const APP_ID = 11;

const state = {
  app: { id: APP_ID, slug: 'demo-app', llm_proxy_token: APP_TOKEN },
  grant: null,
};

const pool = {
  async query(sql, params) {
    if (/FROM apps WHERE llm_proxy_token/.test(sql)) {
      // The pass path reads the app's framework; the token path never asks for it.
      const row = /framework/.test(sql) ? { ...state.app, framework: state.framework } : state.app;
      return { rows: params[0] === state.app.llm_proxy_token ? [row] : [] };
    }
    if (/FROM app_llm_grants WHERE app_id/.test(sql)) {
      return { rows: state.grant ? [state.grant] : [] };
    }
    return { rows: [] };
  },
};

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
}

function makeReq({ ip = '10.0.0.5', appToken = APP_TOKEN, userToken } = {}) {
  const headers = {};
  if (appToken != null) headers['x-usernode-app-token'] = appToken;
  if (userToken != null) headers['x-usernode-user-token'] = userToken;
  // #2506: the gate reads the SOCKET PEER now, not req.clientIp — the whole
  // point is that `clientIp` can be the ingress's address on a trusted-proxy
  // DNS failure. A real request always has a socket peer; a fixture that set
  // only `clientIp` was describing a request that cannot exist.
  return { clientIp: ip, headers, socket: { remoteAddress: ip }, path: '/api/app-llm/v1/messages' };
}

// A real platform-minted user identity for THIS app.
function userJwt(user = { id: 7, username: 'tester' }, { appId = APP_ID, ttl } = {}) {
  return platformJwt.signAppIdentityToken({ appId, user, ttl });
}


async function run(req) {
  const res = makeRes();
  let nexted = false;
  const mw = appLlmAuth(pool, {});
  await mw(req, res, () => { nexted = true; });
  return { res, nexted, req };
}

beforeEach(() => {
  invalidateGrant();
  state.grant = null;
});

test('valid tokens but no grant → grant_required', async () => {
  const { res, nexted } = await run(makeReq({ userToken: userJwt() }));
  assert.equal(nexted, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'grant_required');
});

test('revoked grant → grant_required', async () => {
  state.grant = {
    app_id: 11, user_id: 7, status: 'revoked', daily_cap_cents: 100, allow_byok: false,
  };
  const { res } = await run(makeReq({ userToken: userJwt() }));
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'grant_required');
});

test('active grant → next() with req.appLlm populated', async () => {
  state.grant = {
    app_id: 11, user_id: 7, status: 'active', daily_cap_cents: 250, allow_byok: true,
  };
  const { res, nexted, req } = await run(makeReq({ userToken: userJwt() }));
  assert.equal(nexted, true, `expected next(), got ${res.statusCode} ${JSON.stringify(res.body)}`);
  assert.deepEqual(req.appLlm, {
    appId: APP_ID,
    appSlug: 'demo-app',
    userId: 7,
    // Request #7503: pictures are a separate agreement, false on a grant
    // made before they existed.
    grant: { dailyCapCents: 250, allowByok: true, picturesAllowed: false },
  });
});

test('a grant that agreed to pictures carries picturesAllowed', async () => {
  state.grant = {
    app_id: 11, user_id: 7, status: 'active', daily_cap_cents: 250, allow_byok: false,
    pictures_allowed_at: new Date().toISOString(),
  };
  const { req } = await run(makeReq({ userToken: userJwt() }));
  assert.equal(req.appLlm.grant.picturesAllowed, true);
});

test('grant-cache invalidation makes revocation immediate', async () => {
  state.grant = {
    app_id: 11, user_id: 7, status: 'active', daily_cap_cents: 100, allow_byok: false,
  };
  let r = await run(makeReq({ userToken: userJwt() }));
  assert.equal(r.nexted, true);

  // Flip to revoked. Without invalidation the 10s cache would still
  // admit the call; with it the very next call is refused.
  state.grant.status = 'revoked';
  invalidateGrant(11, 7);
  r = await run(makeReq({ userToken: userJwt() }));
  assert.equal(r.nexted, false);
  assert.equal(r.res.body.code, 'grant_required');
});


// ── A function's `fn` pass (app framework v2: ctx.ai) ──────────────────
// The runner adds the call's own production `fn` pass, in place of a user
// token (runtime/wasm/runner/src/calls.rs carry_pass). Exactly that pass is
// accepted: production's key, scope `fn`, not expired, this app's, a person.

const crypto = require('node:crypto');
const pem = (k) => k.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const prodKey = crypto.generateKeyPairSync('ed25519');
const previewKey = crypto.generateKeyPairSync('ed25519');
process.env.WASM_PROD_PASS_KEY = pem(prodKey);
process.env.WASM_PASS_KEY = pem(previewKey);
const production = require('../src/services/wasm-production');
const previews = require('../src/services/wasm-previews');
const { fnPassUser } = require('../src/middleware/app-llm-auth');

const MOD = 'a'.repeat(64);
const DECL = 'd'.repeat(64);
function fnPass({ appId = APP_ID, userId = 7, role = 'member', scope = 'fn', now } = {}) {
  const who = scope === 'req' ? { userId } : { userId, role, username: userId == null ? null : 'tester', declHash: DECL };
  return production.signPass({ appId, moduleHash: MOD, db: 'app_demo_app', scope, ...who }, now ? { now } : {});
}
function passReq(pass, extra = {}) {
  const req = makeReq({ ...extra });
  if (pass != null) req.headers['x-usernode-pass'] = pass;
  return req;
}
const activeGrant = () => ({ app_id: APP_ID, user_id: 7, status: 'active', daily_cap_cents: 250, allow_byok: true });
// The app the tokens name is a new-framework app unless a test says otherwise.
state.framework = 2;

test('a function\'s fn pass stands where the user token does: the same grant, consent and budget', async () => {
  state.grant = activeGrant();
  const { res, nexted, req } = await run(passReq(fnPass()));
  assert.equal(nexted, true, `expected next(), got ${res.statusCode} ${JSON.stringify(res.body)}`);
  assert.deepEqual(req.appLlm, {
    appId: APP_ID, appSlug: 'demo-app', userId: 7,
    grant: { dailyCapCents: 250, allowByok: true, picturesAllowed: false },
  });
  state.grant = null;
  invalidateGrant();
  const none = await run(passReq(fnPass()));
  assert.equal(none.res.statusCode, 403);
  assert.equal(none.res.body.code, 'grant_required', 'no grant: refused as a token\'s person would be');
});

test('only that pass: a preview\'s, another scope\'s, another app\'s, a guest\'s, an expired or altered one are refused', async () => {
  state.grant = activeGrant();
  const refusedAs = async (pass, code, why) => {
    const { res, nexted } = await run(passReq(pass));
    assert.equal(nexted, false, why);
    assert.equal(res.statusCode, 401, why);
    assert.equal(res.body.code, code, `${why}: ${JSON.stringify(res.body)}`);
  };
  const preview = previews.signPass({
    appId: APP_ID, sessionId: 304, moduleHash: MOD, db: 'app_demo_app_staging_s304_f00d01_w',
    userId: 7, scope: 'fn', role: 'member', username: 'tester', declHash: DECL,
  });
  await refusedAs(preview, 'bad_pass', 'a preview\'s pass');
  // Production's claims under the previews' key: the signature is what decides.
  const [body] = fnPass().split('.');
  await refusedAs(`${body}.${crypto.sign(null, Buffer.from(body), previewKey.privateKey).toString('base64url')}`, 'bad_pass', 'signed with the previews\' key');
  await refusedAs(fnPass({ scope: 'req' }), 'bad_pass', 'a request\'s pass');
  await refusedAs(fnPass({ appId: APP_ID + 1 }), 'bad_pass', 'another app\'s pass');
  await refusedAs(fnPass({ userId: null, role: 'guest' }), 'account_required', 'a guest\'s pass');
  await refusedAs(fnPass({ now: Date.now() - 301_000 }), 'bad_pass', 'an expired pass');
  const [b, sig] = fnPass().split('.');
  const claims = JSON.parse(Buffer.from(b, 'base64url').toString());
  const altered = Buffer.from(JSON.stringify({ ...claims, user: 8 })).toString('base64url');
  await refusedAs(`${altered}.${sig}`, 'bad_pass', 'claims changed after signing');
  await refusedAs('not-a-pass', 'bad_pass', 'not a pass');
  await refusedAs(`${b}.${sig}.x`, 'bad_pass', 'three parts');
  await refusedAs('x'.repeat(9000), 'bad_pass', 'too long');
});

test('the pass is checked against the app its token names, and the app token is still required', async () => {
  const noApp = await run(passReq(fnPass(), { appToken: null }));
  assert.equal(noApp.res.statusCode, 401);
  assert.equal(noApp.res.body.code, 'missing_app_token');
  // Another token names no new-framework app: answered as a call with no user token always was.
  const wrongApp = await run(passReq(fnPass(), { appToken: 'b'.repeat(64) }));
  assert.equal(wrongApp.res.statusCode, 401);
  assert.equal(wrongApp.res.body.code, 'missing_user_token');
  const outside = await run(passReq(fnPass(), { ip: '203.0.113.9' }));
  assert.equal(outside.res.statusCode, 403);
  assert.equal(outside.res.body.code, 'forbidden_ip');
});

test('with a user token the pass is never read: the old apps\' path is unchanged', async () => {
  state.grant = activeGrant();
  // A pass for somebody else, or no pass at all: the token's person, as before.
  const other = await run(passReq(fnPass({ userId: 8 }), { userToken: userJwt() }));
  assert.equal(other.nexted, true);
  assert.equal(other.req.appLlm.userId, 7);
  const garbage = await run(passReq('garbage', { userToken: userJwt() }));
  assert.equal(garbage.nexted, true);
  assert.equal(garbage.req.appLlm.userId, 7);
  // A bad token stays a bad token, whatever pass comes with it.
  const bad = await run(passReq(fnPass(), { userToken: 'not.a.jwt' }));
  assert.equal(bad.res.statusCode, 401);
  assert.equal(bad.res.body.code, 'bad_user_token');
  // Neither: as before.
  const neither = await run(passReq(null));
  assert.equal(neither.res.statusCode, 401);
  assert.equal(neither.res.body.code, 'missing_user_token');
});

test('an older app that sends a pass and no user token is answered as before', async () => {
  state.grant = activeGrant();
  state.framework = 1;
  try {
    const r = await run(passReq(fnPass()));
    assert.equal(r.nexted, false);
    assert.equal(r.res.statusCode, 401);
    assert.deepEqual(r.res.body, { ok: false, code: 'missing_user_token' });
  } finally { state.framework = 2; }
});

test('fnPassUser bounds a pass\'s life to a function call\'s', () => {
  const now = Date.now();
  assert.deepEqual(fnPassUser(fnPass({ now }), APP_ID, { now }), { user: 7 });
  // Signed for a call 10 minutes from now: lives past what a call's pass may.
  const later = fnPass({ now: now + 600_000 });
  assert.equal(fnPassUser(later, APP_ID, { now }).refused.body.code, 'bad_pass');
});

test('without production\'s pass key the platform says so (500), never admits', async () => {
  const saved = process.env.WASM_PROD_PASS_KEY;
  const pass = fnPass();
  delete process.env.WASM_PROD_PASS_KEY;
  production._resetForTest();
  try {
    const { res, nexted } = await run(passReq(pass));
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.code, 'server_misconfigured');
  } finally {
    process.env.WASM_PROD_PASS_KEY = saved;
    production._resetForTest();
  }
});
