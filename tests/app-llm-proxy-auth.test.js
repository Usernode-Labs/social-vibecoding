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
      return { rows: params[0] === state.app.llm_proxy_token ? [state.app] : [] };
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

