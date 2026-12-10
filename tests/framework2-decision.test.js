// The decision for an app made on the new framework (framework v2, step 2;
// app-reviews/STEP2-BUILD-CONTRACT.md sections 2 and 7):
// src/services/edge-gate.js's framework-2 branch and
// src/framework2/decision.js, driven as the Kubernetes gate drives
// them (GET /__caddy/access with the original request's headers and
// X-Usernode-Gate: kubernetes).
//
// What it pins:
//   * the role each person gets, in the pass and nowhere else: guest,
//     signed_in, member, admin (an app admin or the creator, once joined),
//     and the people the app's identity token withholds (a blocked person, a
//     synthetic account, a provisional username on a public app) as guests;
//     the capture accounts on a preview;
//   * the release: production's apps.current_release, a preview's
//     chat_sessions.release_seq, each with its oldest API version;
//   * one pass, for the kind of path asked, signed by the side's key: the
//     frontend pass for a file, `tables` for a table call and /me, `watch`
//     for /live, `fn` for a function (with its module); nothing for a path
//     under /_homeroom/ that is none of them;
//   * no identity token on any answer, no WebSocket, nothing via Caddy;
//   * an old app's answer is what it was: none of these headers, and the
//     same whether its framework reads 1 or nothing.
//
// The pool is stubbed via require.cache (the tests/edge-gate.test.js
// pattern); the passes are really signed and checked with test keys.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const cookieParser = require('cookie-parser');

process.env.EDGE_JWT_SECRET = 'framework2-decision-test-edge-secret';
delete process.env.APP_HOST_SIGNIN;
delete process.env.APP_OFFLINE_CACHE;
require('./platform-keys').setPlatformKeys();
const platformJwt = require('../src/services/platform-jwt');

const prodKey = crypto.generateKeyPairSync('ed25519');
const previewKey = crypto.generateKeyPairSync('ed25519');
const frontendKey = crypto.generateKeyPairSync('ed25519');
const pem = (pair) => pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
process.env.WASM_PROD_PASS_KEY = pem(prodKey);
process.env.WASM_PASS_KEY = pem(previewKey);
process.env.FRONTEND_PASS_KEY = Buffer.from(pem(frontendKey)).toString('base64');

const DOMAIN = 'social-vibecoding.usernodelabs.org';
const H = (n) => 'f'.repeat(63) + n;
const F3 = H('3'); const D3 = 'd'.repeat(64); const M3 = 'e'.repeat(64);
const F2 = H('2'); const D2 = 'c'.repeat(64);
const F9 = H('9'); const D9 = 'b'.repeat(64);
const TWIN_DB = 'app_newpub_staging_s42_abcdef_w';

// The apps: two on the new framework (a public one and a private one) and
// an old one.
const APPS = {
  newpub: { id: 21, view: 'public', framework: 2, community: 210, created_by: 30, current_release: 3 },
  newpriv: { id: 22, view: 'private', framework: 2, community: 220, created_by: 30, current_release: 9 },
  oldpub: { id: 23, view: 'public', framework: 1, community: 230, created_by: 30, current_release: null, runtime_name: 'sv-app-23-oldpub' },
};
const byId = (id) => Object.values(APPS).find((a) => a.id === Number(id));
const RELEASES = new Map([
  ['21:3', { app_id: 21, seq: 3, frontend_hash: F3, declarations_hash: D3, api_version: 4, oldest_api_version: 2, module: M3 }],
  ['21:2', { app_id: 21, seq: 2, frontend_hash: F2, declarations_hash: D2, api_version: 3, oldest_api_version: 1 }],
  ['22:9', { app_id: 22, seq: 9, frontend_hash: F9, declarations_hash: D9, api_version: 1, oldest_api_version: 1, spa: true }],
]);
const SESSIONS = new Map([
  [42, { app_id: 21, release_seq: 2, db: TWIN_DB }],
  [44, { app_id: 21, release_seq: null, db: null }],
]);
// The people: who they are, and what they are to each app.
const USERS = new Map([
  [30, { username: 'maker' }],
  [31, { username: 'jo' }],
  [32, { username: 'ada' }],
  [33, { username: 'visitor' }],
  [34, { username: 'robot', is_synthetic: true }],
  [35, { username: 'new-person-1', provisional: true }],
  [36, { username: 'blocked' }],
  [37, { username: 'insider' }],
  [40, { username: 'usernode-capture' }],
  [41, { username: 'usernode-capture-admin' }],
]);
const MEMBERS = new Map([[210, new Set([30, 31, 32, 36])], [220, new Set([37])], [230, new Set([31])]]);
const APP_ADMINS = new Map([[21, new Set([32])]]);
const BLOCKED = new Map([[21, new Set([36])]]);
const COLLABORATORS = new Map([[22, new Set([37])]]);

let queries = [];
// Whether the app's row carries its framework (false: as before the column).
let withFramework = true;
const fakePool = {
  async query(sql, params = []) {
    queries.push(sql);
    if (/SELECT id, view_visibility, moderation_suspended_at,[\s\S]*?FROM apps WHERE slug/.test(sql)) {
      const app = APPS[params[0]];
      return { rows: app ? [{ id: app.id, view_visibility: app.view, moderation_suspended_at: null, cookie_free_frame: false, agent_paths: null, ...(withFramework ? { framework: app.framework } : {}) }] : [] };
    }
    if (/SELECT view_visibility, moderation_suspended_at FROM apps WHERE id/.test(sql)) {
      return { rows: [{ view_visibility: byId(params[0]).view, moderation_suspended_at: null }] };
    }
    if (/FROM app_collaborators WHERE app_id = \$1 AND status = 'member'/.test(sql)) {
      return { rows: [...(COLLABORATORS.get(params[0]) || [])].map((user_id) => ({ user_id })) };
    }
    if (/SELECT user_id FROM user_app_blocks WHERE app_id = \$1/.test(sql)) {
      return { rows: [...(BLOCKED.get(params[0]) || [])].map((user_id) => ({ user_id })) };
    }
    if (/SELECT is_admin FROM users WHERE id/.test(sql)) return { rows: [{ is_admin: false }] };
    if (/SELECT id FROM users WHERE username = \$1/.test(sql)) {
      const found = [...USERS].find(([, u]) => u.username === params[0]);
      return { rows: found ? [{ id: found[0] }] : [] };
    }
    if (/FROM users u JOIN apps a ON a\.id = \$1/.test(sql)) {
      const app = byId(params[0]);
      const user = USERS.get(params[1]);
      if (!user) return { rows: [] };
      return { rows: [{
        username: user.username, is_synthetic: !!user.is_synthetic, provisional: !!user.provisional,
        member: MEMBERS.get(app.community)?.has(params[1]) || false,
        app_admin: app.created_by === params[1] || APP_ADMINS.get(app.id)?.has(params[1]) || false,
      }] };
    }
    if (/SELECT current_release FROM apps WHERE id = \$1/.test(sql)) {
      return { rows: [{ current_release: byId(params[0]).current_release }] };
    }
    if (/SELECT release_seq, wasm_twin ->> 'db' AS db FROM chat_sessions WHERE id = \$1 AND app_id = \$2/.test(sql)) {
      const s = SESSIONS.get(params[0]);
      return { rows: s && s.app_id === params[1] ? [{ release_seq: s.release_seq, db: s.db }] : [] };
    }
    if (/to_jsonb\(r\) - 'declarations' AS release FROM releases r WHERE app_id = \$1 AND seq = \$2/.test(sql)) {
      const r = RELEASES.get(`${params[0]}:${params[1]}`);
      return { rows: r ? [{ release: r }] : [] };
    }
    if (/SELECT name, slug, llm_proxy_token, storage_api_token, groups_api_token FROM apps WHERE id = \$1/.test(sql)) {
      const app = byId(params[0]);
      return { rows: [{ name: `App ${app.id}`, slug: Object.keys(APPS).find((k) => APPS[k] === app), llm_proxy_token: null, storage_api_token: null, groups_api_token: null }] };
    }
    if (/UPDATE chat_sessions cs SET last_activity_at = now\(\)/.test(sql)) return { rows: [] };
    if (/FROM apps WHERE slug = \$1/.test(sql)) {
      const app = APPS[params[0]];
      return { rows: app ? [{ id: app.id, slug: params[0], view_visibility: app.view, runtime_name: app.runtime_name || null, created_by: 30, self_hosted: false, moderation_suspended_at: null }] : [] };
    }
    if (/SELECT runtime_name FROM apps WHERE id/.test(sql)) return { rows: [{ runtime_name: byId(params[0]).runtime_name || null }] };
    if (/production_sleep|app_runtime_state|FROM app_sleep/.test(sql)) return { rows: [] };
    throw new Error(`framework2/decision stub: unexpected query: ${sql}`);
  },
};

const poolPath = require.resolve('../src/db/pool');
require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { getPool: () => fakePool } };
for (const m of ['services/app-access', 'services/app-domains', 'services/edge-gate', 'framework2/decision']) delete require.cache[require.resolve(`../src/${m}`)];
const appAccess = require('../src/services/app-access');
const edgeGate = require('../src/services/edge-gate');
const framework2 = require('../src/framework2/decision');
const frontendPass = require('../src/framework2/frontend-pass');

let server;
let baseUrl;
test.before(async () => {
  const app = express();
  app.use(cookieParser());
  app.get('/__caddy/access', (req, res) => edgeGate.handleAccess(fakePool, req, res));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise((resolve) => server.close(resolve)));
test.beforeEach(() => {
  queries = [];
  withFramework = true;
  appAccess.invalidateAllVisibility();
  edgeGate._resetCachesForTest();
  require('../src/framework2/decision').resetForTest();
  delete process.env.APP_OFFLINE_CACHE;
});

function decide({ host, uri = '/', method = 'GET', token, cookie, gate = 'kubernetes', ws = false, extra = {} }) {
  const headers = {
    Host: host, 'X-Forwarded-Host': host, 'X-Forwarded-Method': method, 'X-Forwarded-Uri': uri,
    ...(gate ? { 'X-Usernode-Gate': gate } : {}),
    ...(token ? { 'x-usernode-token': token } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
    ...(ws ? { 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Upgrade: 'websocket', Connection: 'Upgrade' } : {}),
    ...extra,
  };
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}/__caddy/access`, { headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const PUB = `newpub.${DOMAIN}`;
const PRIV = `newpriv.${DOMAIN}`;
const OLD = `oldpub.${DOMAIN}`;
const PREVIEW = `newpub--s42.${DOMAIN}`;
const identity = (id, appId = 21, environment = 'production') => platformJwt.signAppIdentityToken({ appId, environment, user: { id, username: USERS.get(id)?.username || `u${id}` } });
// A preview is entered with a preview identity, signed with the preview key
// (platform-jwt.js, "Preview identities"); a production one gets nothing there.
const previewIdentity = (id, appId = 21) => identity(id, appId, 'preview');

// A pass's claims, after its signature is checked with the side's key.
function passOf(r, pair) {
  const pass = r.headers['x-usernode-pass'];
  assert.ok(pass, 'the answer carries a pass');
  const [body, sig] = pass.split('.');
  assert.ok(crypto.verify(null, Buffer.from(body), pair.publicKey, Buffer.from(sig, 'base64url')), 'signed by the side\'s key');
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
}

const NEW_HEADERS = ['x-usernode-framework', 'x-usernode-kind', 'x-usernode-release', 'x-usernode-api-oldest', 'x-usernode-spa', 'x-usernode-pass'];

test('a file: the frontend server, the frontend pass for the live release, its oldest API version', async () => {
  const r = await decide({ host: PUB, uri: '/assets/app.js' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-usernode-framework'], '2');
  assert.equal(r.headers['x-usernode-kind'], 'file');
  assert.equal(r.headers['x-usernode-upstream'], framework2.FRONTEND_UPSTREAM);
  assert.equal(r.headers['x-usernode-release'], '3');
  assert.equal(r.headers['x-usernode-api-oldest'], '2');
  assert.equal(r.headers['x-usernode-spa'], undefined);
  assert.equal(r.headers['x-usernode-identity'], undefined, 'no identity token, ever');
  const checked = frontendPass.verifyPass(r.headers['x-usernode-pass'], frontendKey.publicKey);
  assert.deepEqual([checked.app, checked.rel], [21, F3]);
  // `/` is a file path too, and the single-page flag rides when declared.
  const root = await decide({ host: PRIV, uri: '/', token: identity(37, 22) });
  assert.equal(root.status, 200);
  assert.equal(root.headers['x-usernode-kind'], 'file');
  assert.equal(root.headers['x-usernode-spa'], '1');
});

test('each API kind gets only its own pass: tables and /me, watch for /live, fn with its module', async () => {
  const token = identity(31);
  const tables = await decide({ host: PUB, uri: '/_homeroom/v1/t/items?where=done.eq.false', token });
  assert.equal(tables.headers['x-usernode-kind'], 'tables');
  assert.equal(tables.headers['x-usernode-upstream'], framework2.TABLES_UPSTREAM.production);
  const t = passOf(tables, prodKey);
  assert.deepEqual({ app: t.app, ses: t.ses, db: t.db, user: t.user, username: t.username, role: t.role, decl: t.decl, scope: t.scope, mod: t.mod },
    { app: 21, ses: 0, db: 'app_newpub', user: 31, username: 'jo', role: 'member', decl: D3, scope: 'tables', mod: undefined });

  const me = await decide({ host: PUB, uri: '/_homeroom/v1/me', token });
  assert.equal(me.headers['x-usernode-kind'], 'tables');
  assert.equal(passOf(me, prodKey).scope, 'tables');

  const live = await decide({ host: PUB, uri: '/_homeroom/v1/live', token });
  assert.equal(live.headers['x-usernode-kind'], 'live');
  assert.equal(live.headers['x-usernode-upstream'], framework2.TABLES_UPSTREAM.production);
  const w = passOf(live, prodKey);
  assert.equal(w.scope, 'watch');
  assert.equal(w.decl, undefined, 'a watch pass names no declarations');
  assert.equal(w.role, 'member');

  const fn = await decide({ host: PUB, uri: '/_homeroom/v1/f/claimSpot', method: 'POST', token, extra: { 'Sec-Fetch-Site': 'same-origin', Origin: `https://${PUB}` } });
  assert.equal(fn.status, 200);
  assert.equal(fn.headers['x-usernode-kind'], 'fn');
  assert.equal(fn.headers['x-usernode-upstream'], require('../src/services/wasm-production').RUNNER_NAME);
  const f = passOf(fn, prodKey);
  assert.deepEqual([f.scope, f.mod, f.decl, f.role], ['fn', M3, D3, 'member']);
  assert.equal(f.env.USERNODE_APP_SLUG, 'newpub');

  for (const r of [tables, me, live, fn]) {
    assert.equal(r.headers['x-usernode-identity'], undefined);
    assert.equal(r.headers['x-usernode-release'], '3');
  }
});

test('a path under /_homeroom/ that is no API is 404, and so is a function of a release with none', async () => {
  for (const uri of ['/_homeroom/v1/x', '/_homeroom/v2/t/items', '/_homeroom/v1/t/', '/_homeroom/v1/t/../me', '/_homeroom', '/%5Fhomeroom/v1/me']) {
    const r = await decide({ host: PUB, uri });
    assert.equal(r.status, 404, uri);
    assert.equal(r.headers['x-usernode-pass'], undefined, uri);
  }
  // The preview's release (seq 2) has no functions module.
  const r = await decide({ host: PREVIEW, uri: '/_homeroom/v1/f/claimSpot', token: previewIdentity(40) });
  assert.equal(r.status, 404);
  assert.equal(JSON.parse(r.body).error.code, 'not_found');
});

test('roles: guest, signed in, member, admin; and the people an identity token withholds are guests', async () => {
  const roleOf = async (token) => {
    const r = await decide({ host: PUB, uri: '/_homeroom/v1/t/items', token });
    assert.equal(r.status, 200);
    const claims = passOf(r, prodKey);
    return { role: claims.role, user: claims.user, username: claims.username };
  };
  assert.deepEqual(await roleOf(null), { role: 'guest', user: null, username: undefined });
  assert.deepEqual(await roleOf(identity(33)), { role: 'signed_in', user: 33, username: 'visitor' });
  assert.deepEqual(await roleOf(identity(31)), { role: 'member', user: 31, username: 'jo' });
  assert.deepEqual(await roleOf(identity(32)), { role: 'admin', user: 32, username: 'ada' }, 'an app admin who joined');
  assert.deepEqual(await roleOf(identity(30)), { role: 'admin', user: 30, username: 'maker' }, 'the creator, a member');
  assert.deepEqual(await roleOf(identity(34)), { role: 'guest', user: null, username: undefined }, 'a synthetic account');
  assert.deepEqual(await roleOf(identity(35)), { role: 'guest', user: null, username: undefined }, 'a provisional username on a public app');
  assert.deepEqual(await roleOf(identity(36)), { role: 'guest', user: null, username: undefined }, 'blocked from the app');
  // A token for another app names nobody here.
  assert.deepEqual(await roleOf(identity(31, 23)), { role: 'guest', user: null, username: undefined });
  // A capture account is only a capture account on a preview.
  assert.deepEqual(await roleOf(identity(40)), { role: 'signed_in', user: 40, username: 'usernode-capture' });
});

test('a private app: its member is a member; a stranger is refused; a guest gets no data', async () => {
  const member = await decide({ host: PRIV, uri: '/_homeroom/v1/t/items', token: identity(37, 22) });
  assert.equal(member.status, 200);
  assert.deepEqual([passOf(member, prodKey).role, passOf(member, prodKey).user], ['member', 37]);
  // Somebody who is not a member never reaches the decision's answer.
  const stranger = await decide({ host: PRIV, uri: '/_homeroom/v1/t/items', token: identity(33, 22) });
  assert.notEqual(stranger.status, 200);
  assert.equal(stranger.headers['x-usernode-pass'], undefined);
  // A request with nothing: today's door, never a pass.
  const nobody = await decide({ host: PRIV, uri: '/_homeroom/v1/t/items' });
  assert.notEqual(nobody.status, 200);
  assert.equal(nobody.headers['x-usernode-pass'], undefined);
});

test('a preview: its own release and database, the previews\' key, the capture accounts\' roles', async () => {
  const r = await decide({ host: PREVIEW, uri: '/_homeroom/v1/t/items', token: previewIdentity(41) });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-usernode-release'], '2');
  assert.equal(r.headers['x-usernode-api-oldest'], '1');
  assert.equal(r.headers['x-usernode-upstream'], framework2.TABLES_UPSTREAM.preview);
  const claims = passOf(r, previewKey);
  assert.deepEqual([claims.ses, claims.db, claims.decl, claims.role, claims.user], [42, TWIN_DB, D2, 'admin', 41]);
  assert.throws(() => passOf(r, prodKey), 'never production\'s key');
  const capture = await decide({ host: PREVIEW, uri: '/_homeroom/v1/live', token: previewIdentity(40) });
  assert.equal(passOf(capture, previewKey).role, 'member');
  // The same person's production identity is nobody on a preview.
  const prodOnPreview = await decide({ host: PREVIEW, uri: '/_homeroom/v1/t/items', token: identity(41) });
  assert.equal(prodOnPreview.status, 200);
  const p = passOf(prodOnPreview, previewKey);
  assert.deepEqual([p.role, p.user], ['guest', null], 'a production identity names nobody on a preview');
  const file = await decide({ host: PREVIEW, uri: '/index.html' });
  assert.equal(frontendPass.verifyPass(file.headers['x-usernode-pass'], frontendKey.publicKey).rel, F2);
  // A preview with no release yet, and another app's session, serve nothing.
  assert.equal((await decide({ host: `newpub--s44.${DOMAIN}`, uri: '/' })).status, 404);
  assert.equal((await decide({ host: `newpub--s43.${DOMAIN}`, uri: '/' })).status, 404);
});

test('production reads the live release fresh: a release moved is the next request\'s', async () => {
  assert.equal((await decide({ host: PUB, uri: '/' })).headers['x-usernode-release'], '3');
  APPS.newpub.current_release = 2;
  try {
    const r = await decide({ host: PUB, uri: '/' });
    assert.equal(r.headers['x-usernode-release'], '2');
    assert.equal(r.headers['x-usernode-api-oldest'], '1');
  } finally { APPS.newpub.current_release = 3; }
});

test('an API call may use the pointer read within a second for the same app; a page never does', async () => {
  const { POINTER_TTL_MS } = require('../src/framework2/decision');
  assert.equal(POINTER_TTL_MS, 1000);
  const pointerReads = () => queries.filter((q) => /SELECT current_release FROM apps WHERE id = \$1/.test(q)).length;
  await decide({ host: PUB, uri: '/_homeroom/v1/t/items' });
  const before = pointerReads();
  APPS.newpub.current_release = 2;
  try {
    const kept = await decide({ host: PUB, uri: '/_homeroom/v1/t/items' });
    assert.equal(kept.headers['x-usernode-release'], '3', 'the pointer read a moment ago');
    assert.equal(pointerReads(), before, 'not read again');
    const page = await decide({ host: PUB, uri: '/' });
    assert.equal(page.headers['x-usernode-release'], '2', 'a page reads it fresh');
    assert.equal(pointerReads(), before + 1);
    // The page's fresh read is what the next call uses.
    assert.equal((await decide({ host: PUB, uri: '/_homeroom/v1/t/items' })).headers['x-usernode-release'], '2');
  } finally { APPS.newpub.current_release = 3; }
});

test('no WebSocket, nothing through Caddy, and an app with no release is 404', async () => {
  assert.equal((await decide({ host: PUB, uri: '/socket', ws: true })).status, 404);
  const caddy = await decide({ host: PUB, uri: '/', gate: 'caddy' });
  assert.equal(caddy.status, 404);
  const none = await decide({ host: PUB, uri: '/', gate: null });
  assert.equal(none.status, 404);
  APPS.newpub.current_release = null;
  try {
    assert.equal((await decide({ host: PUB, uri: '/' })).status, 404);
  } finally { APPS.newpub.current_release = 3; }
});

test('an old app\'s answer is unchanged: none of the new headers, no query of its own, the same with or without the column', async () => {
  // An identity token is signed afresh each time (ECDSA): its claims, less
  // when it was made, are what must not change.
  const claimsOfToken = (t) => {
    const { iat, exp, ...rest } = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'));
    return { ...rest, life: exp - iat };
  };
  const shape = (r) => ({
    status: r.status, body: r.body,
    headers: Object.fromEntries(Object.entries(r.headers)
      .filter(([k]) => k.startsWith('x-usernode') || k === 'cache-control')
      .map(([k, v]) => [k, k === 'x-usernode-identity' ? claimsOfToken(v) : v])),
  });
  const cases = [
    { host: OLD, uri: '/' },
    { host: OLD, uri: '/_homeroom/v1/t/items' },
    { host: OLD, uri: '/api/x', token: identity(31, 23) },
  ];
  const withRow = [];
  for (const c of cases) withRow.push(shape(await decide(c)));
  for (const r of withRow) for (const h of NEW_HEADERS) assert.equal(r.headers[h], undefined, h);
  assert.equal(withRow[0].headers['x-usernode-upstream'], 'sv-app-23-oldpub');
  // A row without the column (as before it existed): the same answers.
  withFramework = false;
  appAccess.invalidateAllVisibility();
  edgeGate._resetCachesForTest();
  const withoutRow = [];
  for (const c of cases) withoutRow.push(shape(await decide(c)));
  assert.deepEqual(withoutRow, withRow);
  // And nothing of the new framework's is read for it: which framework it
  // is on comes with the row the decision already reads.
  assert.ok(!queries.some((q) => /FROM releases|FROM users u JOIN apps|current_release|SELECT framework/.test(q)));
});
