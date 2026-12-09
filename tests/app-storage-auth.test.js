// Tests for the app-storage auth middleware (#752) —
// src/middleware/app-storage-auth.js. The door itself (private-IP gate,
// bad/missing app token, expired/garbage/wrong-scope/cross-app/preview
// user token, a deleted account) is one contract shared with the other
// app-facing doors: tests/app-token-door-contract.test.js. This file
// covers the success path populating req.appStorage and the userOptional
// routes where the app acts for itself.
//
// Run with: node --test tests/app-storage-auth.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./platform-keys').setPlatformKeys();
const platformJwt = require('../src/services/platform-jwt');

const { appStorageAuth } = require('../src/middleware/app-storage-auth');

const APP_TOKEN = 'b'.repeat(64);
const APP_ID = 11;

const state = {
  userExists: true,
  app: { id: APP_ID, slug: 'demo-app', storage_api_token: APP_TOKEN },
};

const pool = {
  async query(sql, params) {
    if (/SELECT id FROM users WHERE id = \$1/.test(sql)) return { rows: state.userExists ? [{ id: params[0] }] : [] };
    if (/FROM apps WHERE storage_api_token/.test(sql)) {
      return { rows: params[0] === state.app.storage_api_token ? [state.app] : [] };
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
  return { clientIp: ip, headers, socket: { remoteAddress: ip }, path: '/api/app-storage/files' };
}

// A real platform-minted user identity for THIS app.
function userJwt(user = { id: 7, username: 'tester' }, { appId = APP_ID, ttl } = {}) {
  return platformJwt.signAppIdentityToken({ appId, user, ttl });
}


async function run(req) {
  const res = makeRes();
  let nexted = false;
  const mw = appStorageAuth(pool, {});
  await mw(req, res, () => { nexted = true; });
  return { res, nexted, req };
}

test('success path attaches req.appStorage', async () => {
  const { res, nexted, req } = await run(makeReq({ userToken: userJwt({ id: 7 }) }));
  assert.equal(res.statusCode, 200);
  assert.equal(nexted, true);
  assert.deepEqual(req.appStorage, { appId: APP_ID, appSlug: 'demo-app', userId: 7 });
});


// ── The app acting for itself (userOptional routes) ─────────────────

async function runOptional(req) {
  const res = makeRes();
  let nexted = false;
  await appStorageAuth(pool, {}, { userOptional: true })(req, res, () => { nexted = true; });
  return { res, nexted, req };
}

test('userOptional: the app token alone passes as the app, with no user', async () => {
  const { res, nexted, req } = await runOptional(makeReq({}));
  assert.equal(res.statusCode, 200);
  assert.equal(nexted, true);
  assert.deepEqual(req.appStorage, { appId: APP_ID, appSlug: 'demo-app', userId: null });
});

test('userOptional: a user token that is sent must still be good', async () => {
  const { res, nexted } = await runOptional(makeReq({ userToken: 'garbage' }));
  assert.equal(nexted, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'bad_user_token');
  const ok = await runOptional(makeReq({ userToken: userJwt({ id: 7 }) }));
  assert.equal(ok.req.appStorage.userId, 7);
});

test('userOptional: the app token is still required and checked', async () => {
  const missing = await runOptional(makeReq({ appToken: null }));
  assert.equal(missing.res.body.code, 'missing_app_token');
  const unknown = await runOptional(makeReq({ appToken: 'c'.repeat(64) }));
  assert.equal(unknown.res.body.code, 'bad_app_token');
  const outside = await runOptional(makeReq({ ip: '8.8.8.8' }));
  assert.equal(outside.res.body.code, 'forbidden_ip');
});
