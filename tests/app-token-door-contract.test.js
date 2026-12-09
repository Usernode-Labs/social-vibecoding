// The app token at the door — one contract, four doors.
//
// Every app-facing platform API checks the same two credentials before it
// does anything: the app's own token (`x-usernode-app-token`, a 64-hex
// secret the production container is given) and, where a person is acting,
// the platform-minted identity for THAT app (`x-usernode-user-token`, an
// RS256 JWT whose audience is `usernode:app:<id>`). The four doors below
// used to carry their own copies of the same rejection tests; this file
// runs one set of assertions over all of them, so a door cannot quietly
// drift from the others.
//
// Targets, and the source each one reads:
//
//   llm-proxy   the AI proxy's middleware, called directly
//               (src/middleware/app-llm-auth.js, appLlmAuth)
//   storage     the file store's middleware, called directly
//               (src/middleware/app-storage-auth.js, appStorageAuth)
//   directory   GET /api/app-platform/users/lookup and /users/search over
//               HTTP (src/routes/app-platform-api.js; appPlatformAuth with
//               requireUser in src/middleware/app-llm-auth.js)
//   feed        GET /api/app-platform/governance/feed over HTTP
//               (src/routes/app-platform-api.js; plain appPlatformAuth)
//
// The feed takes no user token, so only the app-token half of the contract
// runs on it. The directory alone accepts a user token without an app token
// (#1213, staging previews), so "missing app token" is not one of its cases:
// tests/app-platform-directory.test.js pins that path instead.
//
// What each door does once it is let in (grants, quotas, rows, scoping)
// stays in its own file: tests/app-llm-proxy-auth.test.js,
// tests/app-storage-auth.test.js, tests/app-platform-directory.test.js and
// tests/app-platform-feed.test.js.
//
// Run with: node --test tests/app-token-door-contract.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
}

stub(require.resolve('../src/services/logger'), {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
});

const keys = require('./platform-keys').setPlatformKeys();
const jwt = require('jsonwebtoken');
const platformJwt = require('../src/services/platform-jwt');

const APP_A_ID = 11;
const APP_B_ID = 12;
const APP_A_TOKEN = 'a'.repeat(64);
const APP_B_TOKEN = 'b'.repeat(64);
const UNKNOWN_APP_TOKEN = 'f'.repeat(64);
// Every malformed shape any door's copy used to try: not hex, hex of the
// wrong length, the right length in the wrong alphabet, one short.
const MALFORMED_APP_TOKENS = ['not-hex', 'not-64-hex', 'deadbeef', 'Z'.repeat(64), 'a'.repeat(63)];

const state = { userExists: true };

const APPS = [
  { id: APP_A_ID, slug: 'demo-app', llm_proxy_token: APP_A_TOKEN, storage_api_token: APP_A_TOKEN },
  { id: APP_B_ID, slug: 'game-corner', llm_proxy_token: APP_B_TOKEN, storage_api_token: APP_B_TOKEN },
];

// One fixture database for every door. Only the rows the doors read before
// they let a caller in are modelled: the app by its token or id, the caller's
// account, and (for the AI proxy) an active grant, so a refusal is the
// door's own and never a missing grant's.
const pool = {
  async query(sql, params) {
    const s = String(sql);
    if (/SELECT id FROM users WHERE id = \$1/.test(s)) {
      return { rows: state.userExists ? [{ id: params[0] }] : [] };
    }
    if (/FROM apps WHERE llm_proxy_token/.test(s)) {
      return { rows: APPS.filter((a) => a.llm_proxy_token === params[0]) };
    }
    if (/FROM apps WHERE storage_api_token/.test(s)) {
      return { rows: APPS.filter((a) => a.storage_api_token === params[0]) };
    }
    if (/FROM apps WHERE id = \$1/.test(s)) {
      return { rows: APPS.filter((a) => a.id === params[0]).map(({ id, slug }) => ({ id, slug })) };
    }
    if (/FROM app_llm_grants WHERE app_id/.test(s)) {
      return {
        rows: [{ app_id: params[0], user_id: params[1], status: 'active', daily_cap_cents: 250, allow_byok: true }],
      };
    }
    return { rows: [], rowCount: 0 };
  },
};

const poolMod = require('../src/db/pool');
poolMod.getPool = () => pool;

const { appLlmAuth, invalidateGrant } = require('../src/middleware/app-llm-auth');
const { appStorageAuth } = require('../src/middleware/app-storage-auth');
const appPlatformApiRoutes = require('../src/routes/app-platform-api');
const { trustedProxyClientIp } = require('../src/services/client-ip');
const express = require('express');

let server;
test.before(async () => {
  const app = express();
  // Model Caddy as this server's loopback peer: forwarded client data is
  // trusted only from it, so x-forwarded-for reaches the private-IP gate.
  app.set('trust proxy', false);
  app.use(trustedProxyClientIp({
    hostname: 'caddy.test',
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  }));
  app.use(appPlatformApiRoutes({}));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
});
test.after(() => server?.close());

test.beforeEach(() => {
  state.userExists = true;
  invalidateGrant();
});

// ── Credentials ──────────────────────────────────────────────────────

// A real platform-minted identity for the given app.
function userJwt({ appId = APP_A_ID, id = 7, username = 'tester', ttl, environment } = {}) {
  return platformJwt.signAppIdentityToken({ appId, user: { id, username }, ttl, environment });
}

// Hand-forged with the real private key so algorithm, issuer, audience and
// `pur` all pass: only the claim shape is wrong. The one way to reach the
// doors' belt-and-braces claim check now that infrastructure tokens are a
// separate authority.
function forgedIdentity(extra) {
  return jwt.sign(
    { id: 7, username: 'tester', pur: 'iframe', env: 'production', ...extra },
    keys.IFRAME_JWT_PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'usernode', audience: `usernode:app:${APP_A_ID}`, expiresIn: '1h' }
  );
}

// ── The doors ────────────────────────────────────────────────────────
//
// Each door answers call({ ip, appToken, userToken, path }) with
// { status, code, nexted }. `nexted` is null over HTTP, where the status
// alone says whether the route ran.

function middlewareDoor(make, reqPath) {
  return async ({ ip = '10.0.0.5', appToken = APP_A_TOKEN, userToken } = {}) => {
    const headers = {};
    if (appToken != null) headers['x-usernode-app-token'] = appToken;
    if (userToken != null) headers['x-usernode-user-token'] = userToken;
    // #2506: the gate reads the socket peer, not req.clientIp.
    const req = { clientIp: ip, headers, socket: { remoteAddress: ip }, path: reqPath };
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(obj) { this.body = obj; return this; },
    };
    let nexted = false;
    await make()(req, res, () => { nexted = true; });
    return { status: res.statusCode, code: res.body?.code, nexted };
  };
}

function httpDoor(defaultPath) {
  return async ({ ip, appToken = APP_A_TOKEN, userToken, path = defaultPath } = {}) => {
    const headers = {};
    if (ip) headers['x-forwarded-for'] = ip;
    if (appToken != null) headers['x-usernode-app-token'] = appToken;
    if (userToken != null) headers['x-usernode-user-token'] = userToken;
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    const body = await res.json();
    return { status: res.status, code: body.code, nexted: null };
  };
}

const DIRECTORY_LOOKUP = '/api/app-platform/users/lookup?username=alice';
const DIRECTORY_SEARCH = '/api/app-platform/users/search?q=a';

const DOORS = [
  {
    name: 'llm-proxy',
    call: middlewareDoor(() => appLlmAuth(pool, {}), '/api/app-llm/v1/messages'),
    user: true,
    missingAppToken: true,
    paths: [undefined],
  },
  {
    name: 'storage',
    call: middlewareDoor(() => appStorageAuth(pool, {}), '/api/app-storage/files'),
    user: true,
    missingAppToken: true,
    paths: [undefined],
  },
  {
    name: 'directory',
    call: httpDoor(DIRECTORY_LOOKUP),
    user: true,
    // A user token alone is the #1213 preview path; see the header.
    missingAppToken: false,
    paths: [DIRECTORY_LOOKUP, DIRECTORY_SEARCH],
  },
  {
    name: 'feed',
    call: httpDoor('/api/app-platform/governance/feed'),
    user: false,
    missingAppToken: true,
    paths: [undefined],
  },
];

function assertRefused(result, status, code, label) {
  assert.equal(result.status, status, `${label}: status ${result.status} (${result.code})`);
  assert.equal(result.code, code, label);
  if (result.nexted != null) assert.equal(result.nexted, false, `${label}: the door let it through`);
}

// ── The contract ─────────────────────────────────────────────────────

// What a caller with the right identity sends: a user door gets a good user
// token, so the app token is the only thing wrong; the feed gets none, as its
// callers send none.
function goodUserToken(door) {
  return door.user ? userJwt() : undefined;
}
//
// `who` picks the doors a case applies to; `run` gets the door and, for a
// door with several routes, runs once per route.

const CASES = [
  {
    title: 'non-private source IP is rejected',
    who: () => true,
    run: async (door, path) => {
      // On a user door a good user token rides along, so the IP gate is the
      // only thing wrong; the feed takes none, so none is sent.
      const r = await door.call({ ip: '8.8.8.8', userToken: goodUserToken(door), path });
      assertRefused(r, 403, 'forbidden_ip', door.name);
    },
  },
  {
    title: 'missing app token (the staging-container shape) is rejected',
    who: (door) => door.missingAppToken,
    run: async (door, path) => {
      const r = await door.call({ appToken: null, userToken: goodUserToken(door), path });
      assertRefused(r, 401, 'missing_app_token', door.name);
    },
  },
  {
    title: 'malformed app token is rejected before any lookup',
    who: () => true,
    run: async (door, path) => {
      for (const bad of MALFORMED_APP_TOKENS) {
        const r = await door.call({ appToken: bad, userToken: goodUserToken(door), path });
        assertRefused(r, 401, 'missing_app_token', `${door.name} ${bad}`);
      }
    },
  },
  {
    title: 'well-formed but unknown app token is rejected',
    who: () => true,
    run: async (door, path) => {
      const r = await door.call({ appToken: UNKNOWN_APP_TOKEN, userToken: goodUserToken(door), path });
      assertRefused(r, 401, 'bad_app_token', door.name);
    },
  },
  {
    // The app token alone must not act for a person on a user door.
    title: 'missing user token is rejected',
    who: (door) => door.user,
    run: async (door, path) => {
      const r = await door.call({ path });
      assertRefused(r, 401, 'missing_user_token', door.name);
    },
  },
  {
    title: 'garbage user token is rejected',
    who: (door) => door.user,
    run: async (door, path) => {
      for (const bad of ['garbage', 'not.a.jwt']) {
        const r = await door.call({ userToken: bad, path });
        assertRefused(r, 401, 'bad_user_token', `${door.name} ${bad}`);
      }
    },
  },
  {
    title: 'expired user token is rejected',
    who: (door) => door.user,
    run: async (door, path) => {
      for (const ttl of [-10, -60, '-1s']) {
        const r = await door.call({ userToken: userJwt({ ttl }), path });
        assertRefused(r, 401, 'bad_user_token', `${door.name} ttl ${ttl}`);
      }
    },
  },
  {
    // HS256 under its own key and audience: a separate authority since key
    // separation, so it dies at the verifier, not on the shape check.
    title: 'a worker token is not a user token',
    who: (door) => door.user,
    run: async (door, path) => {
      const r = await door.call({ userToken: platformJwt.signWorkerToken({ sessionId: 5 }), path });
      assertRefused(r, 401, 'bad_user_token', door.name);
    },
  },
  {
    title: 'a correctly-signed identity carrying a scope claim is still refused',
    who: (door) => door.user,
    run: async (door, path) => {
      for (const scope of ['worker:session', 'infra']) {
        const r = await door.call({ userToken: forgedIdentity({ scope }), path });
        assertRefused(r, 403, 'bad_user_token', `${door.name} scope ${scope}`);
      }
    },
  },
  {
    title: 'a correctly-signed identity with a non-numeric id is refused',
    who: (door) => door.user,
    run: async (door, path) => {
      for (const id of ['7', 'seven']) {
        const r = await door.call({ userToken: forgedIdentity({ id }), path });
        assertRefused(r, 403, 'bad_user_token', `${door.name} id ${id}`);
      }
    },
  },
  {
    // The cross-app replay hole the RSA cutover closed: app B presenting an
    // identity the person only ever handed to app A, to spend their AI
    // budget, write files as them or read the directory as them.
    title: 'a user token minted for a DIFFERENT app is rejected',
    who: (door) => door.user,
    run: async (door, path) => {
      const asB = await door.call({ appToken: APP_B_TOKEN, userToken: userJwt({ appId: APP_A_ID }), path });
      assertRefused(asB, 401, 'bad_user_token', `${door.name} app B with app A's identity`);
      const asA = await door.call({ appToken: APP_A_TOKEN, userToken: userJwt({ appId: APP_B_ID }), path });
      assertRefused(asA, 401, 'bad_user_token', `${door.name} app A with app B's identity`);
    },
  },
  {
    title: 'a preview identity is rejected even with the production app credential',
    who: (door) => door.user,
    run: async (door, path) => {
      const r = await door.call({ userToken: userJwt({ environment: 'preview' }), path });
      assertRefused(r, 401, 'bad_user_token', door.name);
    },
  },
  {
    // The AI proxy does not look the account up: its grant row is what a
    // deleted account loses, so it is not a door for this case.
    title: 'a still-valid identity is refused once its account is deleted',
    who: (door) => door.user && door.name !== 'llm-proxy',
    run: async (door, path) => {
      const token = userJwt();
      state.userExists = false;
      const r = await door.call({ userToken: token, path });
      assert.equal(r.status, 401, `${door.name}: status ${r.status} (${r.code})`);
      if (r.nexted != null) assert.equal(r.nexted, false, door.name);
    },
  },
];

for (const c of CASES) {
  for (const door of DOORS.filter(c.who)) {
    test(`${c.title} [${door.name}]`, async () => {
      for (const path of door.paths) await c.run(door, path);
    });
  }
}

// The contract is only as strong as its list: a door dropped from DOORS
// would pass every case above by running none of them.
test('every door runs the app-token half, and every user door the user half', () => {
  assert.deepEqual(DOORS.map((d) => d.name), ['llm-proxy', 'storage', 'directory', 'feed']);
  for (const c of CASES) assert.ok(DOORS.some(c.who), `${c.title} runs on no door`);
});
