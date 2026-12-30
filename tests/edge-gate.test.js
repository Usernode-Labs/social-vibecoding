// The app-host gate (src/services/edge-gate.js), driven the way both edges
// drive it: GET /__caddy/access with the original request's headers plus
// X-Forwarded-Host/-Method/-Uri (Caddy's forward_auth, and the Kubernetes
// gate proxy in scripts/app-gate.js), and the apex GET /__access/authorize.
//
// What it pins:
//   * private apps open only to a member with view access (or an admin);
//   * signing in at an app's own address (#3657): a single-use, one-minute
//     code bound to the host, the app, the user and the platform session,
//     traded for an HttpOnly, host-only, SameSite=Lax cookie; replayed,
//     expired, wrong-host, wrong-app, non-viewer and signed-out codes are
//     refused; `next` can never leave the host;
//   * the code works only in the browser that started its hop (the state
//     cookie whose SHA-256 it carries), so nobody can plant a code of their
//     own in another person's browser (login CSRF), and a tab whose state
//     another tab overwrote lands on its page instead of looping;
//   * identity reaches the app only on requests the app's own page made or
//     a person made by navigating, never on a sibling app's requests, and
//     never on a preview;
//   * the key separation the edge tokens rely on.
//
// The pool is stubbed via require.cache, the tests/kudos.test.js pattern.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

const LEGACY_SECRET = 'edge-gate-test-legacy-shared-secret';
const EDGE_SECRET = 'edge-gate-test-edge-secret';
process.env.EDGE_JWT_SECRET = EDGE_SECRET;
delete process.env.APP_HOST_SIGNIN;
const keys = require('./platform-keys').setPlatformKeys();
const platformJwt = require('../src/services/platform-jwt');
// USERNODE_DOMAIN env is unset in tests → services/caddy.js default.
const DOMAIN = 'social-vibecoding.usernodelabs.org';
const PUB_HOST = `pubapp.${DOMAIN}`;
const PRIV_HOST = `privapp.${DOMAIN}`;
const PUB_APP_ID = 1;
const PRIV_APP_ID = 7;
const MEMBER_ID = 10;
const OUTSIDER_ID = 99;
const ADMIN_ID = 50;
const CAPTURE_ID = 77;
const SESSION_TOKEN = 'a'.repeat(64);
const SID = crypto.createHash('sha256').update(SESSION_TOKEN).digest('hex');
const OTHER_SID = crypto.createHash('sha256').update('b'.repeat(64)).digest('hex');

// ── pool stub ──────────────────────────────────────────────────────────
const state = {
  liveSessions: new Set(),     // `${sid}:${uid}`
  redeemed: new Set(),
  blocked: new Set(),          // `${uid}:${appId}`
  customHostQueries: [],
  touched: [],                 // [sessionId, slug]: a preview's use, noted
  links: null,                 // the private app's public links: { code: id, address: id }
};
function resetState() {
  state.liveSessions = new Set([`${SID}:${MEMBER_ID}`, `${SID}:${OUTSIDER_ID}`]);
  state.redeemed = new Set();
  state.blocked = new Set();
  state.customHostQueries = [];
  state.links = null;
}
resetState();
// Custom domains (#4405): the public app at app.example.com, the private one
// at members.example.org, and a claim still waiting for DNS.
const CUSTOM_PUB_HOST = 'app.example.com';
const CUSTOM_PRIV_HOST = 'members.example.org';
const CUSTOM_PENDING_HOST = 'soon.example.net';

const APPS = {
  pubapp: { id: PUB_APP_ID, slug: 'pubapp', view_visibility: 'public', collab_visibility: 'public', runtime_name: 'sv-app-1-pubapp' },
  privapp: { id: PRIV_APP_ID, slug: 'privapp', view_visibility: 'private', collab_visibility: 'private', runtime_name: null },
};
const byId = (id) => Object.values(APPS).find((a) => a.id === Number(id));
const CUSTOM_HOSTS = {
  [CUSTOM_PUB_HOST]: { status: 'live', app: APPS.pubapp },
  [CUSTOM_PRIV_HOST]: { status: 'live', app: APPS.privapp },
  [CUSTOM_PENDING_HOST]: { status: 'pending', app: APPS.pubapp },
};

const fakePool = {
  async query(sql, params = []) {
    if (/FROM user_app_blocks WHERE user_id = \$1 AND app_id = \$2/.test(sql)) {
      return { rows: state.blocked.has(`${params[0]}:${params[1]}`) ? [{ app_id: params[1] }] : [] };
    }
    if (/FROM user_app_blocks/.test(sql)) {
      return { rows: [...state.blocked].filter((k) => k.endsWith(`:${params[0]}`)).map((k) => ({ user_id: Number(k.split(':')[0]) })) };
    }
    if (/SELECT id, view_visibility, moderation_suspended_at,[\s\S]*?FROM apps WHERE slug/.test(sql)) {
      const app = APPS[params[0]];
      return { rows: app ? [{ id: app.id, framework: app.framework, view_visibility: app.view_visibility, public_links: app.id === PRIV_APP_ID ? state.links : null }] : [] };
    }
    if (/SELECT view_visibility, moderation_suspended_at FROM apps WHERE id/.test(sql)) {
      const app = byId(params[0]);
      return { rows: app ? [{ view_visibility: app.view_visibility }] : [] };
    }
    if (/FROM apps WHERE slug = \$1/.test(sql)) {
      const app = APPS[params[0]];
      return { rows: app ? [{ ...app, created_by: 1, self_hosted: false, moderation_suspended_at: null }] : [] };
    }
    if (/SELECT runtime_name FROM apps WHERE id/.test(sql)) {
      const app = byId(params[0]);
      return { rows: app ? [{ runtime_name: app.runtime_name }] : [] };
    }
    if (/SELECT staging_runtime_name FROM chat_sessions WHERE id = \$1 AND app_id = \$2/.test(sql)) {
      if (params[0] === 42) return { rows: [{ staging_runtime_name: 'sv-preview-7-s42' }] };
      if (params[0] === 43) return { rows: [{ staging_runtime_name: null }] };
      return { rows: [] };
    }
    if (/FROM app_collaborators WHERE app_id = \$1 AND status = 'member'/.test(sql)) {
      return { rows: params[0] === PRIV_APP_ID ? [{ user_id: MEMBER_ID }] : [] };
    }
    if (/FROM app_collaborators WHERE app_id = \$1 AND user_id = \$2/.test(sql)) {
      return { rows: params[0] === PRIV_APP_ID && params[1] === MEMBER_ID ? [{ '?column?': 1 }] : [] };
    }
    if (/SELECT is_admin FROM users WHERE id/.test(sql)) {
      return { rows: [{ is_admin: params[0] === ADMIN_ID }] };
    }
    if (/FROM sessions\s+WHERE encode\(sha256\(token::bytea\), 'hex'\) = \$1/.test(sql)) {
      return { rows: state.liveSessions.has(`${params[0]}:${params[1]}`) ? [{ '?column?': 1 }] : [] };
    }
    if (/INSERT INTO edge_grant_redemptions/.test(sql)) {
      if (state.redeemed.has(params[0])) return { rows: [] };
      state.redeemed.add(params[0]);
      return { rows: [{ jti: params[0] }] };
    }
    // (The provisional-handle column: services/edge-gate.js mintIdentity.)
    if (/SELECT id, username, usernode_pubkey, locale, is_synthetic,\s+username_provisional_since IS NOT NULL AS provisional\s+FROM users WHERE id/.test(sql)) {
      return { rows: [{ id: params[0], username: `u${params[0]}`, usernode_pubkey: null, locale: 'en', is_synthetic: false }] };
    }
    if (/SELECT id FROM users WHERE username = \$1/.test(sql)) {
      return { rows: params[0] === 'usernode-capture' ? [{ id: CAPTURE_ID }] : [] };
    }
    // A custom domain (#4405, services/app-domains.js): only a LIVE one.
    if (/FROM app_domains d JOIN apps a/.test(sql)) {
      state.customHostQueries.push(params[0]);
      const found = CUSTOM_HOSTS[params[0]];
      return { rows: found && found.status === 'live' ? [{ app_id: found.app.id, slug: found.app.slug, name: found.app.slug }] : [] };
    }
    // #6157: a request that reaches a preview moves its session's
    // last_activity_at (services/preview-sleep.js touchActivity).
    if (/UPDATE chat_sessions cs SET last_activity_at = now\(\)/.test(sql)) {
      state.touched.push([params[0], params[2]]);
      return { rows: [] };
    }
    throw new Error(`edge-gate stub: unexpected query: ${sql}`);
  },
};

const poolPath = require.resolve('../src/db/pool');
require.cache[poolPath] = {
  id: poolPath, filename: poolPath, loaded: true, exports: { getPool: () => fakePool },
};
delete require.cache[require.resolve('../src/services/app-access')];
delete require.cache[require.resolve('../src/services/app-domains')];
delete require.cache[require.resolve('../src/services/edge-gate')];
delete require.cache[require.resolve('../src/routes/internal')];

const appAccess = require('../src/services/app-access');
const edgeGate = require('../src/services/edge-gate');
const { internalRoutes } = require('../src/routes/internal');

// ── tiny http harness ──────────────────────────────────────────────────
let server;
let baseUrl;
let apexUser = null;

test.before(async () => {
  const app = express();
  app.use(cookieParser());
  app.use(internalRoutes({}));
  // The apex hop as routes/apps.js mounts it, with req.user as the auth
  // middleware would leave it.
  app.get('/__access/authorize', (req, res, next) => { req.user = apexUser || undefined; next(); },
    (req, res) => edgeGate.handleAuthorize(fakePool, req, res));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test.beforeEach(() => {
  resetState();
  appAccess.invalidateAllVisibility();
  edgeGate._resetCachesForTest();
  delete process.env.APP_HOST_SIGNIN;
  apexUser = null;
});

function request(pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${pathname}`, { method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

// What an edge sends: GET /__caddy/access with the original request's
// headers plus the X-Forwarded-* trio.
function gate({ host, uri = '/', method = 'GET', cookie, usernodeToken, dest, site, origin, ws, extra } = {}) {
  return request('/__caddy/access', {
    Host: host,
    'X-Forwarded-Host': host,
    'X-Forwarded-Method': method,
    'X-Forwarded-Uri': uri,
    ...(cookie ? { Cookie: cookie } : {}),
    ...(usernodeToken ? { 'x-usernode-token': usernodeToken } : {}),
    ...(dest ? { 'Sec-Fetch-Dest': dest } : {}),
    ...(site ? { 'Sec-Fetch-Site': site } : {}),
    ...(origin ? { Origin: origin } : {}),
    ...(ws ? { 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } : {}),
    ...(extra || {}),
  });
}

function authorize(query, { sessionCookie = SESSION_TOKEN } = {}) {
  return request(`/__access/authorize?${new URLSearchParams(query)}`,
    sessionCookie ? { Cookie: `session=${sessionCookie}` } : {});
}

const iframeToken = (id, appId = PRIV_APP_ID, username = `u${id}`, environment = 'production') => platformJwt.signAppIdentityToken({
  appId, user: { id, username }, environment,
});
// What the shell frames a preview with (/api/iframe-token `preview=1`).
const previewToken = (id, appId = PRIV_APP_ID, username = `u${id}`) => iframeToken(id, appId, username, 'preview');

function edgeToken(pur, claims, opts = {}) {
  return jwt.sign({ ...claims, pur }, opts.secret || EDGE_SECRET, {
    algorithm: 'HS256',
    issuer: opts.issuer || 'usernode',
    audience: opts.audience || 'usernode:edge',
    expiresIn: opts.expiresIn || '1h',
    ...(opts.jwtid !== null ? { jwtid: opts.jwtid || crypto.randomBytes(16).toString('hex') } : {}),
  });
}
const accessCookie = (uid, host, appId, { sid = SID, ...opts } = {}) =>
  `__usernode_access=${edgeToken('edge:cookie', { uid, appId, host, ...(sid ? { sid } : {}) }, opts)}`;
const doorCookie = (uid, host, appId) => accessCookie(uid, host, appId, { sid: null });
// The sign-in hop's state: the value the gate put in this browser's cookie,
// and the SHA-256 the code carries.
const STATE_VALUE = crypto.randomBytes(32).toString('base64url');
const digest = (v) => crypto.createHash('sha256').update(v).digest('base64url');
const STATE = digest(STATE_VALUE);
const stateCookie = (value = STATE_VALUE) => `__usernode_state=${value}`;
const code = (uid, host, appId, { sid = SID, state = STATE, expiresIn = '1m', ...opts } = {}) =>
  edgeToken('edge:grant', { uid, appId, host, ...(sid ? { sid } : {}), ...(state ? { state } : {}) }, { expiresIn, ...opts });
// The callback as the browser that started the hop makes it: with its state.
const callback = (host, c, next = '/deep/link', { cookie = stateCookie() } = {}) =>
  gate({ host, uri: `/__usernode_access?code=${encodeURIComponent(c)}&next=${encodeURIComponent(next)}`, cookie });

const setCookies = (r) => (r.headers['set-cookie'] || []);
// The access cookie a response set, if any: a sign-in.
const accessSet = (r) => setCookies(r).find((v) => v.startsWith('__usernode_access='));
// The state cookie a response set (`value`) or cleared (''), if any.
const stateSet = (r) => {
  const v = setCookies(r).find((c) => c.startsWith('__usernode_state='));
  return v === undefined ? undefined : /^__usernode_state=([^;]*)/.exec(v)[1];
};
const identityOf = (r) => r.headers['x-usernode-identity'];
// A guest token for the public app (P15): who a visitor with no person is.
const guestOf = (r) => identityOf(r)
  && platformJwt.orNull(() => platformJwt.verifyGuestToken(identityOf(r), { appId: PUB_APP_ID }));
const isAuthorize = (loc) => typeof loc === 'string' && loc.startsWith(`https://${DOMAIN}/__access/authorize?`);
const chromeless = (slug) => `https://${DOMAIN}/#app/${slug}/full`;

// ── Basics ─────────────────────────────────────────────────────────────

test('a view-public app passes with no credentials, as a guest (P15)', async () => {
  const r = await gate({ host: PUB_HOST });
  assert.equal(r.status, 200);
  assert.ok(guestOf(r), 'a guest, never a person (tests/app-host-guests.test.js)');
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('a preview inherits the production app’s visibility', async () => {
  assert.equal((await gate({ host: `pubapp--s42.${DOMAIN}` })).status, 200);
  const priv = await gate({ host: `privapp--s42.${DOMAIN}` });
  assert.equal(priv.status, 302);
  assert.ok(isAuthorize(priv.headers.location));
});

test('#6157 a request that reaches a preview is a use of it, noted at most once a minute; a production app\'s is not', async () => {
  require('../src/services/preview-sleep')._resetForTest();
  state.touched = [];
  assert.equal((await gate({ host: `pubapp--s42.${DOMAIN}` })).status, 200);
  assert.equal((await gate({ host: `pubapp--s42.${DOMAIN}`, uri: '/app.js' })).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(state.touched, [[42, 'pubapp']], 'once, for its own app\'s session: a preview in use does not sleep');
  assert.equal((await gate({ host: PUB_HOST })).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.touched.length, 1);
  const refused = await gate({ host: `privapp--s43.${DOMAIN}` });
  assert.equal(refused.status, 302);
  assert.equal(state.touched.length, 1, 'a request the gate refuses is not a use');
});

test('an unknown slug or a foreign host is 404', async () => {
  assert.equal((await gate({ host: `nosuchapp.${DOMAIN}` })).status, 404);
  assert.equal((await gate({ host: 'evil.example.com' })).status, 404);
});

// ── Signing in at a public app's own address ──────────────────────────

test('a top-level visit with no app-host cookie asks the apex once', async () => {
  const r = await gate({ host: PUB_HOST, uri: '/scores?week=2', dest: 'document', site: 'cross-site' });
  assert.equal(r.status, 302);
  assert.ok(isAuthorize(r.headers.location), r.headers.location);
  const loc = new URL(r.headers.location);
  assert.equal(loc.searchParams.get('host'), PUB_HOST);
  assert.equal(loc.searchParams.get('next'), '/scores?week=2');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
});

test('no hop for a fetch, a frame, an asset, a preview, a marked or a token-carrying request', async () => {
  for (const dest of ['empty', 'iframe', 'script', 'image']) {
    assert.equal((await gate({ host: PUB_HOST, dest })).status, 200, dest);
  }
  assert.equal((await gate({ host: `pubapp--s42.${DOMAIN}`, dest: 'document' })).status, 200, 'preview');
  assert.equal((await gate({ host: PUB_HOST, dest: 'document', cookie: '__usernode_anon=1' })).status, 200, 'anon marker');
  assert.equal((await gate({ host: PUB_HOST, uri: '/?__ua=1', dest: 'document' })).status, 200, 'loop marker');
  assert.equal((await gate({ host: PUB_HOST, uri: '/?token=x', dest: 'document' })).status, 200, 'iframe token');
  assert.equal((await gate({ host: PUB_HOST, dest: 'document', usernodeToken: 'x' })).status, 200, 'header token');
});

test('a live app-host cookie hands the app an identity token for THIS app', async () => {
  const r = await gate({
    host: PUB_HOST, cookie: accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID), dest: 'empty', site: 'same-origin',
  });
  assert.equal(r.status, 200);
  const claims = platformJwt.verifyAppIdentityToken(identityOf(r), { appId: PUB_APP_ID });
  assert.equal(claims.id, MEMBER_ID);
  assert.equal(claims.username, `u${MEMBER_ID}`);
  assert.equal(claims.pur, 'iframe');
  assert.throws(() => platformJwt.verifyAppIdentityToken(identityOf(r), { appId: PRIV_APP_ID }),
    'audience-bound to the app being gated');
});

test('identity rides top-level visits, same-origin and user-initiated requests only', async () => {
  const cookie = accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID);
  const self = `https://${PUB_HOST}`;
  const sibling = `https://evil.${DOMAIN}`;
  const cases = [
    [{ dest: 'document', site: 'cross-site' }, true, 'a link from anywhere opens it signed in'],
    [{ dest: 'document', site: 'none' }, true, 'a typed address'],
    [{ dest: 'empty', site: 'same-origin' }, true, 'the app’s own fetch'],
    [{ dest: 'empty', site: 'same-site', origin: sibling }, false, 'a sibling app’s fetch'],
    [{ dest: 'image', site: 'same-site' }, false, 'a sibling app’s <img>'],
    [{ dest: 'iframe', site: 'cross-site' }, false, 'framed by another site'],
    [{ dest: 'empty', site: 'cross-site', origin: 'https://evil.example' }, false, 'a cross-site fetch'],
    [{ method: 'POST', site: 'same-origin', origin: self }, true, 'a write from the app’s page'],
    [{ method: 'POST', site: 'same-site', origin: sibling }, false, 'a write from a sibling app'],
    [{ method: 'POST', origin: 'https://evil.example' }, false, 'a cross-site write'],
    [{ method: 'POST' }, false, 'a write with no Origin'],
    [{ ws: true, origin: self }, true, 'a WebSocket from the app’s page'],
    [{ ws: true, origin: sibling }, false, 'a WebSocket from a sibling app'],
    [{ ws: true }, false, 'a WebSocket with no Origin'],
  ];
  for (const [opts, expected, label] of cases) {
    const r = await gate({ host: PUB_HOST, cookie, ...opts });
    assert.equal(r.status, 200, label);
    assert.equal(!!identityOf(r), expected, label);
  }
});

test('signing out of Homeroom signs out of the app host', async () => {
  state.liveSessions.clear();
  const fetchR = await gate({ host: PUB_HOST, cookie: accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID), site: 'same-origin' });
  assert.equal(fetchR.status, 200);
  assert.ok(guestOf(fetchR), 'no person once the session is gone: a guest (P15)');
  const nav = await gate({ host: PUB_HOST, cookie: accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID), dest: 'document' });
  assert.ok(isAuthorize(nav.headers.location), 'and a visit asks again');
});

test('a cookie for another host, another app, or blocked by the person opens nothing', async () => {
  for (const cookie of [
    accessCookie(MEMBER_ID, `other.${DOMAIN}`, PUB_APP_ID),
    accessCookie(MEMBER_ID, PUB_HOST, PRIV_APP_ID),
  ]) {
    const r = await gate({ host: PUB_HOST, cookie, site: 'same-origin' });
    assert.ok(guestOf(r), 'no person: a guest (P15)');
  }
  state.blocked.add(`${MEMBER_ID}:${PUB_APP_ID}`);
  const blocked = await gate({ host: PUB_HOST, cookie: accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID), site: 'same-origin' });
  assert.ok(guestOf(blocked), 'no person: a guest (P15)');
});

test('a request carrying its own token keeps it: no identity is added over it', async () => {
  const r = await gate({
    host: PUB_HOST, cookie: accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID), site: 'same-origin',
    usernodeToken: iframeToken(OUTSIDER_ID, PUB_APP_ID),
  });
  assert.equal(r.status, 200);
  assert.equal(identityOf(r), undefined);
});

test('a preview never gets identity from the cookie', async () => {
  const host = `pubapp--s42.${DOMAIN}`;
  const r = await gate({ host, cookie: accessCookie(MEMBER_ID, host, PUB_APP_ID), site: 'same-origin' });
  assert.equal(r.status, 200);
  assert.equal(identityOf(r), undefined);
});

test('APP_HOST_SIGNIN=off: no hop, no identity, the chromeless view as before', async () => {
  process.env.APP_HOST_SIGNIN = 'off';
  assert.equal((await gate({ host: PUB_HOST, dest: 'document' })).status, 200);
  const withCookie = await gate({ host: PUB_HOST, cookie: accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID), site: 'same-origin' });
  assert.equal(identityOf(withCookie), undefined);
  const priv = await gate({ host: PRIV_HOST, dest: 'document' });
  assert.equal(priv.headers.location, chromeless('privapp'));
});

// ── The callback: single-use, short-lived, host-bound codes ───────────

test('a valid code works once: cookie set, code gone from the address', async () => {
  const c = code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID);
  const r = await callback(PRIV_HOST, c, '/deep/link?x=1');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, `/__usernode_access?check=access&next=${encodeURIComponent('/deep/link?x=1')}`,
    'then a same-host check that the cookie stuck');
  const set = setCookies(r).find((v) => v.startsWith('__usernode_access='));
  assert.ok(set, 'sets the app-host cookie');
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(set, /Path=\//);
  assert.doesNotMatch(set, /Domain=/i, 'host-only');
  const minted = /__usernode_access=([^;]+)/.exec(set)[1];
  const claims = jwt.verify(minted, EDGE_SECRET, { algorithms: ['HS256'], issuer: 'usernode', audience: 'usernode:edge' });
  assert.equal(claims.pur, 'edge:cookie');
  assert.deepEqual([claims.uid, claims.appId, claims.host, claims.sid], [MEMBER_ID, PRIV_APP_ID, PRIV_HOST, SID]);
  assert.equal(claims.exp - claims.iat, 12 * 60 * 60);
  assert.equal(r.headers['referrer-policy'], 'no-referrer');

  // The same code again, even with its state: refused, no sign-in, never
  // another hop.
  const replay = await callback(PRIV_HOST, c, '/deep/link?x=1');
  assert.equal(replay.status, 302);
  assert.equal(replay.headers.location, `${chromeless('privapp')}?path=/deep/link?x=1`);
  assert.equal(accessSet(replay), undefined);
});

test('the check step: on to the page if the cookie stuck, on with the loop marker if not', async () => {
  const next = encodeURIComponent('/deep/link?x=1');
  const stuck = await gate({ host: PRIV_HOST, uri: `/__usernode_access?check=access&next=${next}`,
    cookie: accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID) });
  assert.equal(stuck.headers.location, '/deep/link?x=1');
  const refused = await gate({ host: PRIV_HOST, uri: `/__usernode_access?check=access&next=${next}` });
  assert.equal(refused.headers.location, '/deep/link?x=1&__ua=1');
  // And a marked visit never goes round the hop again.
  const marked = await gate({ host: PRIV_HOST, uri: '/deep/link?x=1&__ua=1', dest: 'document' });
  assert.equal(marked.headers.location, chromeless('privapp'));
  const anonStuck = await gate({ host: PUB_HOST, uri: '/__usernode_access?check=anon&next=%2F', cookie: '__usernode_anon=1' });
  assert.equal(anonStuck.headers.location, '/');
  const anonRefused = await gate({ host: PUB_HOST, uri: '/__usernode_access?check=anon&next=%2F' });
  assert.equal(anonRefused.headers.location, '/?__ua=1');
});

test('expired, wrong-host, wrong-app, session-less or jti-less codes are refused', async () => {
  const refused = [
    ['expired', code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, { expiresIn: -10 })],
    ['another host', code(MEMBER_ID, `other.${DOMAIN}`, PRIV_APP_ID)],
    ['another app', code(MEMBER_ID, PRIV_HOST, PUB_APP_ID)],
    ['no session', code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, { sid: null })],
    ['no jti', code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, { jwtid: null })],
    ['retired secret', code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, { secret: LEGACY_SECRET })],
    ['a cookie posing as a code', edgeToken('edge:cookie', { uid: MEMBER_ID, appId: PRIV_APP_ID, host: PRIV_HOST, sid: SID })],
  ];
  for (const [label, c] of refused) {
    const r = await callback(PRIV_HOST, c);
    assert.equal(r.status, 302, label);
    assert.ok(!isAuthorize(r.headers.location), `${label}: never loops back into the hop`);
    assert.equal(accessSet(r), undefined, `${label}: no sign-in`);
  }
});

test('a non-viewer’s code is refused, and does not spend anything', async () => {
  const c = code(OUTSIDER_ID, PRIV_HOST, PRIV_APP_ID);
  const r = await callback(PRIV_HOST, c);
  assert.equal(accessSet(r), undefined);
  assert.equal(state.redeemed.size, 0, 'the jti is only recorded for a code that passed everything else');
});

test('a code whose platform session ended is refused', async () => {
  const c = code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, { sid: OTHER_SID });
  assert.equal(accessSet(await callback(PRIV_HOST, c)), undefined);
});

// ── The callback: a code works only in the browser that started its hop ──

test('starting the hop sets a fresh state cookie and sends only its SHA-256 to the apex', async () => {
  const starts = [
    ['a public app’s visit', { host: PUB_HOST, uri: '/scores?week=2', dest: 'document' }],
    ['a private app’s visit', { host: PRIV_HOST, uri: '/scores?week=2', dest: 'document' }],
    ['a door-only cookie’s visit', { host: PRIV_HOST, uri: '/scores?week=2', dest: 'document', cookie: doorCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID) }],
    ['a private preview’s visit', { host: `privapp--s42.${DOMAIN}`, uri: '/scores?week=2', dest: 'document' }],
    ['a private app in Homeroom’s frame', { host: PRIV_HOST, uri: '/scores?week=2', dest: 'iframe' }],
    ['an old browser’s visit (no Fetch Metadata)', { host: PRIV_HOST, uri: '/scores?week=2' }],
  ];
  const seen = new Set();
  for (const [label, req] of starts) {
    const r = await gate(req);
    assert.ok(isAuthorize(r.headers.location), label);
    const set = setCookies(r).find((v) => v.startsWith('__usernode_state='));
    assert.ok(set, `${label}: sets the state cookie`);
    assert.match(set, /; Max-Age=300;/, `${label}: five minutes`);
    assert.match(set, /; HttpOnly/, label);
    assert.match(set, /; SameSite=Lax/, label);
    assert.match(set, /; Path=\//, label);
    assert.doesNotMatch(set, /Domain=/i, `${label}: host-only`);
    const value = stateSet(r);
    assert.match(value, /^[A-Za-z0-9_-]{43}$/, `${label}: 256 random bits`);
    const loc = new URL(r.headers.location);
    assert.equal(loc.searchParams.get('state'), digest(value), `${label}: the address carries the SHA-256`);
    assert.ok(!r.headers.location.includes(value), `${label}: never the cookie’s value`);
    assert.equal(loc.searchParams.get('next'), '/scores?week=2', label);
    assert.equal(r.headers['referrer-policy'], 'no-referrer', label);
    seen.add(value);
  }
  assert.equal(seen.size, starts.length, 'a fresh value every time');
  // Even when the browser already holds one (which the app’s own code could
  // have planted): never reused.
  const again = await gate({ host: PUB_HOST, dest: 'document', cookie: stateCookie() });
  assert.notEqual(stateSet(again), STATE_VALUE);
  assert.notEqual(new URL(again.headers.location).searchParams.get('state'), STATE);
});

test('a fetch, an asset or a WebSocket never sets the state; its trip to the apex names none', async () => {
  for (const dest of ['empty', 'script', 'image']) {
    const r = await gate({ host: PRIV_HOST, dest });
    assert.ok(isAuthorize(r.headers.location), dest);
    assert.equal(stateSet(r), undefined, dest);
    assert.equal(new URL(r.headers.location).searchParams.get('state'), null, dest);
  }
  const ws = await gate({ host: `privapp--s42.${DOMAIN}`, ws: true });
  assert.equal(stateSet(ws), undefined, 'a WebSocket');
});

test('in production the state cookie is __Host- and Secure', async () => {
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const r = await gate({ host: PUB_HOST, dest: 'document' });
    const set = setCookies(r).find((v) => v.startsWith('__Host-usernode_state='));
    assert.ok(set, setCookies(r).join(' | '));
    assert.match(set, /; Secure/);
    assert.match(set, /; HttpOnly/);
    assert.match(set, /; Path=\//);
    assert.doesNotMatch(set, /Domain=/i);
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved;
  }
});

test('a matching state signs in and clears the state cookie', async () => {
  const r = await callback(PRIV_HOST, code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID), '/a');
  assert.equal(r.headers.location, `/__usernode_access?check=access&next=${encodeURIComponent('/a')}`);
  assert.ok(accessSet(r));
  assert.equal(stateSet(r), '', 'the state is used up');
  assert.match(setCookies(r).find((v) => v.startsWith('__usernode_state=')), /Expires=Thu, 01 Jan 1970/);
  assert.equal(state.redeemed.size, 1);
});

test('a code without a state claim is refused the way any bad code is, and not spent', async () => {
  const r = await callback(PRIV_HOST, code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, { state: null }), '/a');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, `${chromeless('privapp')}?path=/a`);
  assert.deepEqual(setCookies(r), []);
  assert.equal(state.redeemed.size, 0);
  // Nor one whose claim is not a SHA-256.
  const odd = await callback(PRIV_HOST, code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, { state: 'x' }), '/a');
  assert.equal(odd.headers.location, `${chromeless('privapp')}?path=/a`);
  assert.equal(state.redeemed.size, 0);
});

test('login CSRF: a code from somebody else’s hop opens nothing in this browser', async () => {
  // The attacker runs the hop with their own session (they are a member
  // too) and keeps the code instead of following it.
  apexUser = { id: MEMBER_ID, username: `u${MEMBER_ID}` };
  const start = await gate({ host: PUB_HOST, uri: '/', dest: 'document' });
  const theirs = await authorize(Object.fromEntries(new URL(start.headers.location).searchParams));
  const planted = new URL(theirs.headers.location).searchParams.get('code');
  assert.ok(platformJwt.verifyEdgeGrant(planted).state);

  // The victim's browser holds no state at all, or the state of a hop of
  // its own.
  for (const [label, cookie] of [['no state', ''], ['its own hop’s state', stateCookie()]]) {
    const r = await callback(PUB_HOST, planted, '/feed', { cookie });
    assert.equal(r.status, 302, label);
    assert.equal(r.headers.location, '/feed?__ua=1', `${label}: on to the page, never round the hop`);
    assert.equal(accessSet(r), undefined, `${label}: not signed in as anybody`);
    assert.equal(stateSet(r), undefined, `${label}: another hop’s state is left alone`);
    assert.equal(state.redeemed.size, 0, `${label}: and the code is not spent`);
  }
  // A malformed cookie is no better.
  const junk = await callback(PUB_HOST, planted, '/feed', { cookie: stateCookie('short') });
  assert.equal(accessSet(junk), undefined);
  // Only the browser that started that hop can use the code.
  const own = await callback(PUB_HOST, planted, '/feed', { cookie: stateCookie(stateSet(start)) });
  assert.ok(accessSet(own));
});

test('two tabs racing: the overwritten tab is refused, lands on its page, and never loops', async () => {
  // Tab A starts a hop, then tab B starts one and overwrites A's state.
  apexUser = { id: MEMBER_ID, username: `u${MEMBER_ID}` };
  const hop = async (host) => {
    const start = await gate({ host, uri: '/page', dest: 'document' });
    const back = await authorize(Object.fromEntries(new URL(start.headers.location).searchParams));
    return { value: stateSet(start), code: new URL(back.headers.location).searchParams.get('code') };
  };
  for (const [host, appId, withoutCookie] of [
    [PUB_HOST, PUB_APP_ID, 200],
    [PRIV_HOST, PRIV_APP_ID, 302],
  ]) {
    resetState();
    const a = await hop(host);
    const b = await hop(host);
    const held = stateCookie(b.value);
    // B finishes first: signed in, and the state is cleared.
    const bDone = await callback(host, b.code, '/page', { cookie: held });
    assert.ok(accessSet(bDone));
    // A arrives with no state left: refused, on to its page with the marker,
    // where B's cookie signs it in.
    const aLate = await callback(host, a.code, '/page', { cookie: '' });
    assert.equal(aLate.headers.location, '/page?__ua=1');
    const access = `__usernode_access=${/__usernode_access=([^;]+)/.exec(accessSet(bDone))[1]}`;
    const landed = await gate({ host, uri: '/page?__ua=1', dest: 'document', cookie: access });
    assert.equal(landed.status, 200, `${host}: signed in through the other tab`);
    assert.equal(platformJwt.verifyAppIdentityToken(identityOf(landed), { appId }).id, MEMBER_ID);

    // A arrives while B's hop is still in flight: refused, B's state left
    // alone, and with no cookie yet the marked page is where an unsigned
    // visitor goes, never the hop again.
    resetState();
    const c1 = await hop(host);
    const c2 = await hop(host);
    const early = await callback(host, c1.code, '/page', { cookie: stateCookie(c2.value) });
    assert.equal(early.headers.location, '/page?__ua=1');
    assert.equal(stateSet(early), undefined, 'the other tab’s state is kept');
    const marked = await gate({ host, uri: '/page?__ua=1', dest: 'document' });
    assert.equal(marked.status, withoutCookie);
    if (marked.status === 302) assert.equal(marked.headers.location, chromeless('privapp'));
    assert.ok(accessSet(await callback(host, c2.code, '/page', { cookie: stateCookie(c2.value) })),
      'and the other tab still signs in');
  }
});

test('next never leaves the host', async () => {
  for (const next of ['//evil.com/x', 'https://evil.com', '/\\evil.com', 'evil', '/a\r\nSet-Cookie: x=1',
    '/__usernode_access?code=x']) {
    const r = await callback(PRIV_HOST, code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID), next);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/__usernode_access?check=access&next=%2F', JSON.stringify(next));
  }
  assert.equal(edgeGate.safeNext('/ok#frag'), '/ok');
  assert.equal(edgeGate.safeNext(`/${'a'.repeat(3000)}`), '/');
});

test('a preview’s refused code goes to the platform, never back into the hop', async () => {
  const host = `privapp--s42.${DOMAIN}`;
  const r = await callback(host, code(MEMBER_ID, host, PRIV_APP_ID, { expiresIn: -10 }));
  assert.equal(r.headers.location, `https://${DOMAIN}/`);
});

test('the anonymous answer sets a short marker; a forged one only stops the loop', async () => {
  const anon = platformJwt.signEdgeAnon({ host: PUB_HOST });
  const ok = await gate({ host: PUB_HOST, uri: `/__usernode_access?anon=${encodeURIComponent(anon)}&next=%2Fplay` });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.location, '/__usernode_access?check=anon&next=%2Fplay');
  const marker = setCookies(ok).find((v) => v.startsWith('__usernode_anon=1'));
  assert.ok(marker);
  assert.match(marker, /Max-Age=600/);
  assert.match(marker, /HttpOnly/);

  for (const bad of [
    platformJwt.signEdgeAnon({ host: `other.${DOMAIN}` }),
    edgeToken('edge:grant', { host: PUB_HOST }),
    'garbage',
  ]) {
    const r = await gate({ host: PUB_HOST, uri: `/__usernode_access?anon=${encodeURIComponent(bad)}&next=%2Fplay` });
    assert.equal(r.headers.location, '/play?__ua=1');
    assert.equal(setCookies(r).length, 0);
  }
  // Never on a private app.
  const priv = await gate({
    host: PRIV_HOST,
    uri: `/__usernode_access?anon=${encodeURIComponent(platformJwt.signEdgeAnon({ host: PRIV_HOST }))}&next=%2F`,
  });
  assert.equal(setCookies(priv).length, 0);
});

// ── Private apps: members with view access only ───────────────────────

test('private, nothing presented: a visit asks the apex; a fetch too; a write is 404', async () => {
  const nav = await gate({ host: PRIV_HOST, uri: '/some/page', dest: 'document' });
  assert.ok(isAuthorize(nav.headers.location));
  assert.equal(new URL(nav.headers.location).searchParams.get('next'), '/some/page');
  for (const dest of ['iframe', 'script', 'empty']) {
    assert.ok(isAuthorize((await gate({ host: PRIV_HOST, dest })).headers.location), dest);
  }
  assert.equal((await gate({ host: PRIV_HOST, method: 'POST', dest: 'document' })).status, 404);
});

test('private: the shell’s iframe token still sets the door cookie and bounces once', async () => {
  const tok = iframeToken(MEMBER_ID);
  const r = await gate({ host: PRIV_HOST, uri: `/?token=${tok}` });
  assert.equal(r.status, 302);
  assert.ok(r.headers.location.includes('__ua=1'));
  assert.ok(setCookies(r).some((v) => v.startsWith('__usernode_access=')));
  assert.equal((await gate({ host: PRIV_HOST, uri: `/?token=${tok}&__ua=1` })).status, 200);
  assert.equal((await gate({ host: PRIV_HOST, method: 'POST', usernodeToken: tok })).status, 200);
  assert.equal((await gate({ host: PRIV_HOST, uri: `/?token=${tok}`, ws: true })).status, 200, 'a WebSocket cannot follow a redirect');
});

// Apps on the platform's own site (this file's layout) are framed same-site:
// the frame keeps the Lax door and signs in again by the hop, exactly as
// before the frame door existed (tests/edge-gate-frame-door.test.js pins the
// cross-site layout). Under HTTPS too, where the frame door would be
// partitioned.
test('private, the platform’s own site: a frame keeps the Lax door and the in-frame hop', async () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.equal(edgeGate.framesCrossSite(PRIV_HOST), false);
    const r = await gate({ host: PRIV_HOST, uri: `/?token=${iframeToken(MEMBER_ID)}`, dest: 'iframe', site: 'same-site' });
    assert.equal(r.status, 302);
    const door = setCookies(r).find((v) => v.startsWith('__Host-usernode_access='));
    assert.ok(door.split('; ').includes('SameSite=Lax'), door);
    assert.doesNotMatch(door, /Partitioned|SameSite=None/);
    const again = await gate({ host: PRIV_HOST, uri: '/scores', dest: 'iframe', site: 'same-origin' });
    assert.equal(again.status, 302);
    assert.ok(isAuthorize(again.headers.location), 'the hop, not the frame door page');
    const traded = await gate({ host: PRIV_HOST, uri: `/__usernode_access?frame=${iframeToken(MEMBER_ID)}&next=%2Fx`, dest: 'iframe' });
    assert.equal(traded.headers.location, '/x', 'the frame door’s trade is not offered here');
    assert.equal(setCookies(traded).length, 0);
  } finally {
    process.env.NODE_ENV = before;
  }
});

test('private: outsiders, other apps’ tokens, forged and worker tokens are refused', async () => {
  const refused = [
    iframeToken(OUTSIDER_ID),
    iframeToken(MEMBER_ID, PRIV_APP_ID + 1),
    jwt.sign({ id: MEMBER_ID, pur: 'iframe' }, 'wrong-secret', { expiresIn: '1h' }),
    jwt.sign({ id: MEMBER_ID, pur: 'iframe' }, keys.IFRAME_JWT_PUBLIC_KEY,
      { algorithm: 'HS256', issuer: 'usernode', audience: `usernode:app:${PRIV_APP_ID}`, expiresIn: '1h' }),
    platformJwt.signWorkerToken({ sessionId: 3 }),
  ];
  for (const tok of refused) {
    const r = await gate({ host: PRIV_HOST, uri: `/?token=${encodeURIComponent(tok)}` });
    assert.equal(r.status, 302);
    assert.ok(isAuthorize(r.headers.location));
  }
  const admin = await gate({ host: PRIV_HOST, uri: `/?token=${iframeToken(ADMIN_ID)}&__ua=1` });
  assert.equal(admin.status, 200, 'an admin passes');
});

test('private: the screenshot fixture passes on a preview only', async () => {
  const preview = `privapp--s42.${DOMAIN}`;
  // A capture token is a preview identity (visuals.mintCaptureToken).
  const tok = previewToken(CAPTURE_ID, PRIV_APP_ID, 'usernode-capture');
  assert.equal((await gate({ host: preview, usernodeToken: tok })).status, 200);
  assert.equal((await gate({ host: PRIV_HOST, usernodeToken: tok })).status, 302, 'never on production');
});

test('the draft clock uses a scoped preview identity and leaves activity alone', async t => {
  const { probe } = require('../src/framework2-creation/draft-clock');
  const host = 'privapp--s42.' + DOMAIN;
  const app = APPS.privapp;
  app.framework = 2;
  t.after(() => { delete app.framework; });
  require('../src/services/preview-sleep')._resetForTest();
  state.touched = [];
  t.mock.method(require('../src/framework2-platform/decision'), 'answer', (_, res) => res.status(200).send('ok'));
  const pool = { query: async () => ({ rows: [{ id: CAPTURE_ID, username: 'usernode-capture' }] }) };
  const extra = { 'X-Usernode-Gate': 'kubernetes' };
  const get = async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(url, 'https://' + host + '/?un-observe=1&draft-clock=1');
    const usernodeToken = options.headers['x-usernode-token'];
    const claims = platformJwt.verifyAppIdentityToken(usernodeToken, { appId: app.id, previewOnly: true });
    assert.equal(claims.scope, 'access_token');
    const uri = url.slice(('https://' + host).length);
    assert.equal((await gate({ host, uri, usernodeToken, extra })).status, 200);
    assert.deepEqual(state.touched, []);
    assert.equal((await gate({ host, uri, usernodeToken: previewToken(MEMBER_ID), extra })).status, 200);
    assert.deepEqual(state.touched, [[42, 'privapp']]);
    return new Response('index', { headers: { 'server-timing': 'hr-release;desc="9"' } });
  };
  assert.ok(await probe(pool, app, host, 9, undefined, get));
  for (const [status, receipt] of [[200, ''], [200, 'hr-release;desc="8"'], [403, 'hr-release;desc="9"'], [302, '']]) {
    assert.equal(await probe(pool, app, host, 9, undefined, async () =>
      new Response('', { status, headers: { 'server-timing': receipt } })), false);
  }
});

// A preview runs unvoted code that reads its token: it is framed with a
// preview identity, signed with a key the production app never trusts
// (platform-jwt.js, "Preview identities"), and each host takes its own kind.
test('each host takes its own kind of identity: a preview’s on a preview, a production one on production', async () => {
  const preview = `privapp--s42.${DOMAIN}`;
  assert.equal((await gate({ host: preview, usernodeToken: previewToken(MEMBER_ID) })).status, 200,
    'a member’s preview identity opens the private preview');
  assert.notEqual((await gate({ host: PRIV_HOST, usernodeToken: previewToken(MEMBER_ID) })).status, 200,
    'and never the production app');
  assert.equal((await gate({ host: PRIV_HOST, usernodeToken: iframeToken(MEMBER_ID) })).status, 200,
    'a production identity opens the production app');
  assert.notEqual((await gate({ host: preview, usernodeToken: iframeToken(MEMBER_ID) })).status, 200,
    'and never the preview');
  // The first document load trades the address's preview identity for the door.
  const load = await gate({ host: preview, uri: `/?token=${previewToken(MEMBER_ID)}`, dest: 'document' });
  assert.equal(load.status, 302);
  assert.ok(accessSet(load), 'the door opens');
});

test('a production identity in a preview’s address is refused before the preview sees it, public or private', async () => {
  for (const [slug, appId] of [['pubapp', PUB_APP_ID], ['privapp', PRIV_APP_ID]]) {
    const host = `${slug}--s42.${DOMAIN}`;
    const leaked = await gate({ host, uri: `/deep?token=${iframeToken(MEMBER_ID, appId)}`, dest: 'document' });
    assert.equal(leaked.status, 403, `${slug}: never passed on to unvoted code`);
    assert.equal(accessSet(leaked), undefined, `${slug}: and no door`);
  }
  // A public preview framed the way the shell frames it passes untouched.
  const ok = await gate({ host: `pubapp--s42.${DOMAIN}`, uri: `/deep?token=${previewToken(MEMBER_ID, PUB_APP_ID)}`, dest: 'document' });
  assert.equal(ok.status, 200);
  // The production address keeps taking its own, as before.
  assert.equal((await gate({ host: PUB_HOST, uri: `/deep?token=${iframeToken(MEMBER_ID, PUB_APP_ID)}`, dest: 'document' })).status, 200);
});

test('private: a member’s live cookie signs them in; the door-only cookie upgrades on a visit', async () => {
  const live = await gate({ host: PRIV_HOST, cookie: accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID), site: 'same-origin' });
  assert.equal(live.status, 200);
  assert.equal(platformJwt.verifyAppIdentityToken(identityOf(live), { appId: PRIV_APP_ID }).id, MEMBER_ID);

  const door = doorCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID);
  const asset = await gate({ host: PRIV_HOST, cookie: door, dest: 'script' });
  assert.equal(asset.status, 200, 'the door still opens');
  assert.equal(identityOf(asset), undefined, 'but carries no identity');
  const visit = await gate({ host: PRIV_HOST, cookie: door, dest: 'document' });
  assert.ok(isAuthorize(visit.headers.location), 'a visit asks the apex for a signed-in cookie');
  assert.equal((await gate({ host: PRIV_HOST, uri: '/?__ua=1', cookie: door, dest: 'document' })).status, 200);
});

test('private: a cookie whose session ended, or an outsider’s, opens nothing', async () => {
  state.liveSessions.clear();
  const ended = await gate({ host: PRIV_HOST, cookie: accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID) });
  assert.ok(isAuthorize(ended.headers.location));
  const endedWrite = await gate({ host: PRIV_HOST, method: 'POST', cookie: accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID) });
  assert.equal(endedWrite.status, 404);
  resetState();
  const outsider = await gate({ host: PRIV_HOST, cookie: accessCookie(OUTSIDER_ID, PRIV_HOST, PRIV_APP_ID) });
  assert.ok(isAuthorize(outsider.headers.location));
});

test('private: a write that carries only the cookie must come from the app’s own page', async () => {
  const cookie = accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID);
  const foreign = await gate({ host: PRIV_HOST, method: 'POST', cookie, origin: `https://evil.${DOMAIN}`, site: 'same-site' });
  assert.equal(foreign.status, 403);
  const none = await gate({ host: PRIV_HOST, method: 'DELETE', cookie });
  assert.equal(none.status, 403, 'no Origin at all');
  const own = await gate({ host: PRIV_HOST, method: 'POST', cookie, origin: `https://${PRIV_HOST}`, site: 'same-origin' });
  assert.equal(own.status, 200);
  assert.ok(identityOf(own));
});

test('edge tokens with the wrong secret, audience or issuer open nothing', async () => {
  for (const opts of [{ secret: LEGACY_SECRET }, { audience: 'usernode:worker' }, { issuer: 'somebody-else' }]) {
    const r = await gate({ host: PRIV_HOST, cookie: accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID, opts) });
    assert.ok(isAuthorize(r.headers.location), JSON.stringify(opts));
  }
  // A code presented as the cookie.
  const r = await gate({ host: PRIV_HOST, cookie: `__usernode_access=${code(MEMBER_ID, PRIV_HOST, PRIV_APP_ID)}` });
  assert.ok(isAuthorize(r.headers.location));
});

// ── The Kubernetes gate proxy's extra answers ─────────────────────────

test('asked by the Kubernetes gate, a 2xx names the app’s Service', async () => {
  const k = { 'X-Usernode-Gate': 'kubernetes' };
  const prod = await gate({ host: PUB_HOST, extra: k });
  assert.equal(prod.headers['x-usernode-upstream'], 'sv-app-1-pubapp', 'the stored runtime name');
  assert.equal(prod.headers['x-usernode-applink'], chromeless('pubapp'));
  const derived = await gate({ host: PRIV_HOST, uri: `/?token=${iframeToken(MEMBER_ID)}&__ua=1`, extra: k });
  assert.equal(derived.headers['x-usernode-upstream'], 'sv-app-7-privapp', 'or the name it would have been given');
  const preview = await gate({ host: `pubapp--s42.${DOMAIN}`, extra: k });
  assert.equal(preview.headers['x-usernode-upstream'], 'sv-preview-7-s42');
  assert.equal(preview.headers['x-usernode-applink'], undefined, 'no rescue link for a preview');
  const unknownPreview = await gate({ host: `pubapp--s99.${DOMAIN}`, extra: k });
  assert.equal(unknownPreview.status, 404);
  // Caddy never asks, and never gets one.
  assert.equal((await gate({ host: PUB_HOST })).headers['x-usernode-upstream'], undefined);
});

test("a production app switched to Wasm goes to production's own runners with a production pass, and wakes nothing", async (t) => {
  const wasmProduction = require('../src/services/wasm-production');
  const { RUNNER_NAME } = wasmProduction;
  assert.notEqual(RUNNER_NAME, require('../src/services/wasm-previews').RUNNER_NAME, "never the previews' runners");
  const prodKey = crypto.generateKeyPairSync('ed25519');
  const saved = process.env.WASM_PROD_PASS_KEY;
  process.env.WASM_PROD_PASS_KEY = prodKey.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  wasmProduction._resetForTest();
  t.after(() => {
    if (saved === undefined) delete process.env.WASM_PROD_PASS_KEY; else process.env.WASM_PROD_PASS_KEY = saved;
    wasmProduction._resetForTest();
  });
  const offline = process.env.APP_OFFLINE_CACHE;
  process.env.APP_OFFLINE_CACHE = 'on';
  t.after(() => { if (offline === undefined) delete process.env.APP_OFFLINE_CACHE; else process.env.APP_OFFLINE_CACHE = offline; });
  const mod = 'c'.repeat(64);
  // What the list says now: the public app on Wasm, the private one on Node until switched below.
  const switched = new Map([[PUB_APP_ID, { mod, db: 'app_pubapp', env: { USERNODE_APP_SLUG: 'pubapp' } }]]);
  const asked = [];
  t.mock.method(wasmProduction, 'servingFor', async (_pool, appId) => { asked.push(appId); return switched.get(appId) || null; });
  const woken = [];
  t.mock.method(require('../src/services/production-sleep'), 'access', async (_pool, id) => {
    woken.push(id); return { eligible: true, ready: true };
  });
  const claimsOf = (r) => {
    const [body, sig] = r.headers['x-usernode-pass'].split('.');
    assert.ok(crypto.verify(null, Buffer.from(body), prodKey.publicKey, Buffer.from(sig, 'base64url')), 'signed with the production key');
    const { app, ses, mod: m, db, user, scope, env } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return { app, ses, mod: m, db, user, scope, env };
  };
  const k = { 'X-Usernode-Gate': 'kubernetes' };

  const guest = await gate({ host: PUB_HOST, uri: '/api/scores', extra: k });
  assert.equal(guest.status, 200);
  assert.equal(guest.headers['x-usernode-upstream'], RUNNER_NAME);
  assert.equal(guest.headers['x-usernode-runtime'], 'wasm');
  assert.equal(guest.headers['x-usernode-applink'], chromeless('pubapp'), 'the gate can still send a signed-out visit to the app page');
  assert.deepEqual(claimsOf(guest), {
    app: PUB_APP_ID, ses: 0, mod, db: 'app_pubapp', user: null, scope: 'req', env: { USERNODE_APP_SLUG: 'pubapp' },
  });
  assert.deepEqual(woken, [], 'its sleeping container is not a use, and is not woken');
  // Its page's file addresses carry the module being served, in the form the gate writes.
  assert.equal(guest.headers['x-usernode-asset-version'], mod.slice(0, 12));

  // Not switched: its container, as before, and the sleep check runs.
  const member = await gate({ host: PRIV_HOST, uri: `/?token=${iframeToken(MEMBER_ID)}&__ua=1`, extra: k });
  assert.equal(member.headers['x-usernode-upstream'], 'sv-app-7-privapp');
  assert.equal(member.headers['x-usernode-runtime'], undefined);
  assert.equal(member.headers['x-usernode-pass'], undefined);
  assert.deepEqual(woken, [PRIV_APP_ID]);
  // Switched: the pass names who is signed in.
  switched.set(PRIV_APP_ID, { mod, db: 'app_privapp', env: {} });
  const signedIn = await gate({
    host: PRIV_HOST, cookie: accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID), site: 'same-origin', extra: k,
  });
  assert.equal(signedIn.headers['x-usernode-upstream'], RUNNER_NAME);
  assert.equal(claimsOf(signedIn).user, MEMBER_ID);
  assert.equal(claimsOf(signedIn).db, 'app_privapp');
  // Access is decided first: an outsider's write to the private app reaches nothing.
  const before = asked.length;
  assert.notEqual((await gate({ host: PRIV_HOST, uri: '/api/write', method: 'POST', extra: k })).status, 200);
  assert.equal(asked.length, before);

  // A preview and Caddy never ask: only a production address through the Kubernetes gate.
  asked.length = 0;
  const preview = await gate({ host: `pubapp--s42.${DOMAIN}`, extra: k });
  assert.equal(preview.headers['x-usernode-upstream'], 'sv-preview-7-s42');
  assert.equal((await gate({ host: PUB_HOST })).headers['x-usernode-runtime'], undefined);
  assert.deepEqual(asked, []);
});

// ── Custom domains (#4405) ─────────────────────────────────────────────

test('authorization precedes production waking, and previews never ask the production wake path', async (t) => {
  const calls = [];
  t.mock.method(require('../src/services/production-sleep'), 'access', async (_pool, id, uri, options) => {
    calls.push({ id, uri, request: options.request }); return { eligible: true, ready: false, waking: true };
  });
  const extra = { 'X-Usernode-Gate': 'kubernetes' };
  const denied = await gate({ host: PRIV_HOST, uri: '/api/write', method: 'POST', extra });
  assert.notEqual(denied.status, 200); assert.deepEqual(calls, []);
  const userAgent = 'usernode-dapp-homepage-healthcheck/1';
  const publicApp = await gate({ host: PUB_HOST, uri: '/api/read', method: 'HEAD', extra: { ...extra, 'User-Agent': userAgent } });
  assert.equal(publicApp.status, 503);
  assert.equal(publicApp.headers['retry-after'], '5');
  assert.equal(publicApp.headers['x-usernode-runtime-sleep'], 'waking');
  assert.deepEqual(calls, [{ id: PUB_APP_ID, uri: '/api/read', request: { method: 'HEAD', userAgent, upgrade: false } }]);
  await gate({ host: `pubapp--s42.${DOMAIN}`, extra });
  assert.equal(calls.length, 1);
  await gate({ host: PUB_HOST, ws: true, extra: { ...extra, 'User-Agent': userAgent } });
  assert.deepEqual(calls[1].request, { method: 'GET', userAgent, upgrade: true });
});

test('a live custom domain is the app’s production address: the same gate, the same sign-in', async () => {
  require('../src/services/app-domains').resetCachesForTest();
  // A public app: a guest, like at its Homeroom address.
  const guest = await gate({ host: CUSTOM_PUB_HOST });
  assert.equal(guest.status, 200);
  assert.ok(guestOf(guest), 'a guest token for the app the host serves');
  // A top-level visit hops to the apex with THIS host.
  const visit = await gate({ host: CUSTOM_PUB_HOST, uri: '/scores', dest: 'document', site: 'cross-site' });
  assert.equal(visit.status, 302);
  assert.equal(new URL(visit.headers.location).searchParams.get('host'), CUSTOM_PUB_HOST);
  // A cookie bound to the custom host signs the person in there.
  const r = await gate({ host: CUSTOM_PUB_HOST, cookie: accessCookie(MEMBER_ID, CUSTOM_PUB_HOST, PUB_APP_ID), dest: 'document' });
  assert.equal(r.status, 200);
  assert.equal(jwt.decode(identityOf(r)).aud, `usernode:app:${PUB_APP_ID}`);
  // The Homeroom host's cookie opens nothing here, and the other way round.
  const other = await gate({ host: CUSTOM_PUB_HOST, cookie: accessCookie(MEMBER_ID, PUB_HOST, PUB_APP_ID) });
  assert.ok(guestOf(other), 'a guest, not the person the Homeroom host’s cookie names');
  // Never a preview: the production rules apply.
  const k = await gate({ host: CUSTOM_PUB_HOST, extra: { 'X-Usernode-Gate': 'kubernetes' } });
  assert.equal(k.headers['x-usernode-upstream'], 'sv-app-1-pubapp');
  assert.equal(k.headers['x-usernode-applink'], chromeless('pubapp'));
  // Caddy's custom-domain site asks for the container the same way.
  const c = await gate({ host: CUSTOM_PUB_HOST, extra: { 'X-Usernode-Gate': 'caddy' } });
  assert.equal(c.headers['x-usernode-upstream'], 'usernode-app-pubapp');
  assert.equal(c.headers['x-usernode-applink'], chromeless('pubapp'));
  // A private app at its custom domain: members only, as at its Homeroom address.
  const priv = await gate({ host: CUSTOM_PRIV_HOST, dest: 'document' });
  assert.equal(priv.status, 302);
  assert.ok(isAuthorize(priv.headers.location));
  const member = await gate({ host: CUSTOM_PRIV_HOST, cookie: accessCookie(MEMBER_ID, CUSTOM_PRIV_HOST, PRIV_APP_ID), dest: 'document' });
  assert.equal(member.status, 200);
  assert.equal(jwt.decode(identityOf(member)).aud, `usernode:app:${PRIV_APP_ID}`);
  const outsider = await gate({ host: CUSTOM_PRIV_HOST, cookie: accessCookie(OUTSIDER_ID, CUSTOM_PRIV_HOST, PRIV_APP_ID), method: 'POST', origin: `https://${CUSTOM_PRIV_HOST}` });
  assert.equal(outsider.status, 404);
});

test('a pending claim or an unknown host is 404 at the gate and at the apex hop: never an open redirect', async () => {
  require('../src/services/app-domains').resetCachesForTest();
  assert.equal((await gate({ host: CUSTOM_PENDING_HOST, dest: 'document' })).status, 404);
  assert.equal((await gate({ host: 'nobody.example.com', dest: 'document' })).status, 404);
  apexUser = { id: MEMBER_ID, username: `u${MEMBER_ID}` };
  assert.equal((await authorize({ host: CUSTOM_PENDING_HOST, next: '/' })).status, 404);
  assert.equal((await authorize({ host: 'nobody.example.com', next: '/' })).status, 404);
  const ok = await authorize({ host: CUSTOM_PUB_HOST, next: '/scores', state: STATE });
  assert.equal(ok.status, 302);
  const loc = new URL(ok.headers.location);
  assert.equal(loc.host, CUSTOM_PUB_HOST, 'back to the custom host, with a code bound to it');
  const code = platformJwt.verifyEdgeGrant(loc.searchParams.get('code'));
  assert.equal(code.host, CUSTOM_PUB_HOST);
  assert.equal(code.appId, PUB_APP_ID);
  // Homeroom hosts never reach the table.
  state.customHostQueries = [];
  await gate({ host: PUB_HOST });
  await gate({ host: `pubapp--s42.${DOMAIN}` });
  assert.deepEqual(state.customHostQueries, []);
});

// ── The apex hop ───────────────────────────────────────────────────────

test('authorize: a signed-in viewer goes back with a code bound to host, app, user, session and browser', async () => {
  apexUser = { id: MEMBER_ID, username: `u${MEMBER_ID}` };
  const r = await authorize({ host: PRIV_HOST, next: '/a?b=1', state: STATE });
  assert.equal(r.status, 302);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  const loc = new URL(r.headers.location);
  assert.equal(loc.origin, `https://${PRIV_HOST}`);
  assert.equal(loc.pathname, '/__usernode_access');
  assert.equal(loc.searchParams.get('next'), '/a?b=1');
  assert.equal(loc.searchParams.get('state'), null, 'the state rides inside the code, nowhere else');
  const claims = platformJwt.verifyEdgeGrant(loc.searchParams.get('code'));
  assert.deepEqual([claims.uid, claims.appId, claims.host, claims.sid, claims.state],
    [MEMBER_ID, PRIV_APP_ID, PRIV_HOST, SID, STATE]);
  assert.match(claims.jti, /^[0-9a-f]{32}$/);
  assert.equal(claims.exp - claims.iat, 60, 'one minute');

  // And that code is good, once, at the gate, in the browser holding the state.
  const first = await callback(PRIV_HOST, loc.searchParams.get('code'), '/a?b=1');
  assert.equal(first.headers.location, `/__usernode_access?check=access&next=${encodeURIComponent('/a?b=1')}`);
  assert.ok(accessSet(first));
});

test('authorize: a hop that names no well-formed state gets no code', async () => {
  apexUser = { id: MEMBER_ID, username: `u${MEMBER_ID}` };
  for (const [label, query] of [
    ['no state', { host: PRIV_HOST, next: '/x' }],
    ['not a SHA-256', { host: PRIV_HOST, next: '/x', state: 'abc' }],
    ['too long', { host: PRIV_HOST, next: '/x', state: `${STATE}A` }],
    ['not base64url', { host: PRIV_HOST, next: '/x', state: `${STATE.slice(0, 42)}=` }],
  ]) {
    const r = await authorize(query);
    assert.equal(r.status, 302, label);
    assert.equal(r.headers.location, `${chromeless('privapp')}?path=/x`, `${label}: the no-code fallback`);
  }
  const preview = await authorize({ host: `privapp--s42.${DOMAIN}`, next: '/x' });
  assert.equal(preview.headers.location, `https://${DOMAIN}/`, 'a preview’s fallback too');
  // A repeated parameter is not a state either.
  const twice = await request(`/__access/authorize?host=${PRIV_HOST}&next=%2Fx&state=${STATE}&state=${STATE}`,
    { Cookie: `session=${SESSION_TOKEN}` });
  assert.equal(twice.headers.location, `${chromeless('privapp')}?path=/x`);
});

test('authorize: a signed-in person who may not view a private app gets no code', async () => {
  apexUser = { id: OUTSIDER_ID, username: 'out' };
  const r = await authorize({ host: PRIV_HOST, next: '/' });
  assert.equal(r.headers.location, chromeless('privapp'));
});

test('authorize: no session cookie (a bearer-authenticated caller) gets no code', async () => {
  apexUser = { id: MEMBER_ID, username: `u${MEMBER_ID}` };
  const r = await authorize({ host: PRIV_HOST, next: '/' }, { sessionCookie: null });
  assert.equal(r.headers.location, chromeless('privapp'));
});

test('authorize: signed out keeps today’s behaviour, except a public app answers itself', async () => {
  const priv = await authorize({ host: PRIV_HOST, next: '/x' }, { sessionCookie: null });
  assert.equal(priv.headers.location, `${chromeless('privapp')}?path=/x`);
  const preview = await authorize({ host: `privapp--s42.${DOMAIN}`, next: '/x' }, { sessionCookie: null });
  assert.equal(preview.headers.location, `https://${DOMAIN}/`);
  const pub = await authorize({ host: PUB_HOST, next: '/x' }, { sessionCookie: null });
  const loc = new URL(pub.headers.location);
  assert.equal(loc.origin, `https://${PUB_HOST}`);
  assert.equal(platformJwt.verifyEdgeAnon(loc.searchParams.get('anon')).host, PUB_HOST);
  assert.equal(loc.searchParams.get('code'), null);
});

test('authorize: next is sanitised and unknown hosts are 404', async () => {
  apexUser = { id: MEMBER_ID, username: `u${MEMBER_ID}` };
  const r = await authorize({ host: PRIV_HOST, next: '//evil.com', state: STATE });
  assert.equal(new URL(r.headers.location).searchParams.get('next'), '/');
  assert.equal((await authorize({ host: 'evil.example.com', next: '/' })).status, 404);
  assert.equal((await authorize({ host: DOMAIN, next: '/' })).status, 404, 'never the platform itself');
});

// ── Pure pieces ────────────────────────────────────────────────────────

test('cookie names carry the __Host- prefix in production', () => {
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.deepEqual(edgeGate.cookieNames(), {
      access: '__Host-usernode_access', anon: '__Host-usernode_anon', guest: '__Host-usernode_guest',
      state: '__Host-usernode_state', link: '__Host-usernode_link',
    });
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved;
  }
  assert.deepEqual(edgeGate.cookieNames(),
    { access: '__usernode_access', anon: '__usernode_anon', guest: '__usernode_guest', state: '__usernode_state', link: '__usernode_link' });
});

test('stripGateCookies removes only the gate’s cookies, in either spelling', () => {
  assert.equal(edgeGate.stripGateCookies('a=1; __Host-usernode_access=x; b=2'), 'a=1; b=2');
  assert.equal(edgeGate.stripGateCookies('__usernode_access=x; __Host-usernode_anon=1'), '');
  assert.equal(edgeGate.stripGateCookies('a=1; __Host-usernode_state=s; __usernode_state=t; b=2'), 'a=1; b=2', 'the hop’s state too');
  assert.equal(edgeGate.stripGateCookies('usernode_access=keep; x__usernode_access=keep'), 'usernode_access=keep; x__usernode_access=keep');
  assert.equal(edgeGate.stripGateCookies('__Host-usernode_guest=1'), '__Host-usernode_guest=1', 'the bridge reads the hint');
  assert.equal(edgeGate.stripGateCookies(undefined), '');
  // The proxy carries its own copy (it reads no platform module); keep them one.
  const proxy = require('../scripts/app-gate');
  for (const cookie of ['a=1; __Host-usernode_access=x', 'a=1; __Host-usernode_state=s', 'a=1; __usernode_state=s; __usernode_anon=1']) {
    assert.equal(proxy.stripGateCookies(cookie), edgeGate.stripGateCookies(cookie), cookie);
    assert.equal(proxy.stripGateCookies(cookie), 'a=1', cookie);
  }
});

test('the capture fixture name is the one services/visuals.js signs as', () => {
  const visuals = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'visuals.js'), 'utf8');
  assert.match(visuals, new RegExp(`const CAPTURE_USERNAME = '${edgeGate.CAPTURE_USERNAME}';`));
});

test('the sign-in code is one minute and the anon answer too', () => {
  assert.equal(platformJwt.EDGE_GRANT_TTL_S, 60);
  assert.equal(platformJwt.EDGE_ANON_TTL_S, 60);
  assert.equal(edgeGate.ANON_TTL_S, 600);
  assert.equal(edgeGate.STATE_TTL_S, 300, 'a hop’s state: five minutes');
  assert.equal(edgeGate.ACCOUNT_STATE_TTL_S, 1800, 'one that signs up or in first: half an hour');
  assert.equal(edgeGate.hopStateDigest(STATE_VALUE), STATE);
});

test('the platform’s auth middleware lets the apex hop answer a signed-out visitor itself', async () => {
  delete require.cache[require.resolve('../src/middleware/auth')];
  const { authMiddleware } = require('../src/middleware/auth');
  const mw = authMiddleware({});
  const run = (p) => new Promise((resolve) => {
    const req = { path: p, method: 'GET', query: {}, headers: {}, cookies: {} };
    const res = {
      redirect: (status, loc) => resolve({ redirected: loc || status }),
      status: () => ({ json: () => resolve({ rejected: true }) }),
      setHeader() {},
    };
    mw(req, res, () => resolve({ next: true, user: req.user }));
  });
  assert.deepEqual(await run('/__access/authorize'), { next: true, user: undefined });
  assert.deepEqual(await run('/__access/authorize-something-else'), { redirected: '/' }, 'that path only');
});

// ── A private app's public link (docs/plans/community-apps.md) ─────────

const linkPass = (claims, opts) => edgeToken('edge:link', { host: PRIV_HOST, appId: PRIV_APP_ID, linkId: null, ...claims }, { expiresIn: '1m', ...opts });
const visitorCookie = (claims) => `__usernode_link=${edgeToken('edge:visitor', { host: PRIV_HOST, appId: PRIV_APP_ID, linkId: null, ...claims })}`;
const followLink = (pass) => gate({ host: PRIV_HOST, uri: `/__usernode_access?link=${encodeURIComponent(pass)}&next=%2F` });
const linkCookieOf = (r) => setCookies(r).find((v) => v.startsWith('__usernode_link=') && !v.startsWith('__usernode_link=;'))?.split(';')[0];
const guestOnPrivate = (r) => identityOf(r)
  && platformJwt.orNull(() => platformJwt.verifyGuestToken(identityOf(r), { appId: PRIV_APP_ID }));

test('public link: a followed code link opens the app to a visitor, as a guest who can change nothing', async () => {
  state.links = { code: 31 };
  const followed = await followLink(linkPass({ linkId: 31 }));
  assert.equal(followed.status, 302);
  const cookie = linkCookieOf(followed);
  assert.ok(cookie, 'the pass became this browser\'s own cookie');
  assert.equal(accessSet(followed), undefined, 'and signs nobody in');
  const seen = await gate({ host: PRIV_HOST, cookie: `${cookie}; __usernode_anon=1`, dest: 'document' });
  assert.equal(seen.status, 200);
  assert.ok(guestOnPrivate(seen), 'the app is told a guest is looking');
  assert.equal((await gate({ host: PRIV_HOST, cookie, dest: 'script' })).status, 200, 'the page\'s own files too');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const write = await gate({ host: PRIV_HOST, method, cookie, site: 'same-origin', origin: `https://${PRIV_HOST}` });
    assert.equal(write.status, 401, `${method} asks for an account`);
  }
});

test('public link: nothing but that link opens it, and turning it off closes it for whoever followed it', async () => {
  state.links = { code: 31 };
  const closed = async (cookie, why) => {
    const r = await gate({ host: PRIV_HOST, cookie, dest: 'document' });
    assert.ok(isAuthorize(r.headers.location) && !/visitor=1/.test(r.headers.location), why);
    assert.equal(identityOf(r), undefined, why);
  };
  await closed(undefined, 'no cookie');
  await closed('__usernode_anon=1', 'having asked who is there opens nothing by itself');
  await closed(visitorCookie({ linkId: 30 }), 'the code it replaced');
  await closed(visitorCookie({ linkId: null }), 'no link named');
  await closed(visitorCookie({ linkId: 31, appId: 8 }), 'another app\'s');
  await closed(visitorCookie({ linkId: 31, host: PUB_HOST }), 'another address\'s');
  await closed(`__usernode_link=${linkPass({ linkId: 31 })}`, 'the pass itself is no cookie');
  await closed(`__usernode_link=${edgeToken('edge:visitor', { host: PRIV_HOST, appId: PRIV_APP_ID, linkId: 31 }, { secret: 'forged' })}`, 'forged');
  state.links = null;
  appAccess.invalidateAllVisibility();
  await closed(visitorCookie({ linkId: 31 }), 'the link was turned off');
  await closed(visitorCookie({ linkId: null }), 'and off is not a match for none');
});

test('public link: a pass that is not a live link\'s sets no cookie', async () => {
  state.links = { code: 31 };
  for (const [why, pass] of [
    ['a replaced code', linkPass({ linkId: 30 })],
    ['no link', linkPass({})],
    ['another app', linkPass({ linkId: 31, appId: PUB_APP_ID })],
    ['another address', linkPass({ linkId: 31, host: PUB_HOST })],
    ['expired', linkPass({ linkId: 31 }, { expiresIn: '-1s' })],
    ['forged', linkPass({ linkId: 31 }, { secret: 'forged' })],
    ['a visitor cookie as a pass', edgeToken('edge:visitor', { host: PRIV_HOST, appId: PRIV_APP_ID, linkId: 31 })],
  ]) {
    const r = await followLink(pass);
    assert.equal(r.status, 302, why);
    assert.equal(linkCookieOf(r), undefined, why);
    assert.equal(r.headers.location, chromeless('privapp'), why);
  }
});

test('public link: turned on a moment ago, a followed link does not wait for this process\'s copy', async () => {
  await gate({ host: PRIV_HOST, dest: 'document' });
  state.links = { code: 31 };
  assert.ok(linkCookieOf(await followLink(linkPass({ linkId: 31 }))), 'read again before it is refused');
});

test('the app\'s own address open: a visit asks the apex who it is first, then looks around; a member is themselves', async () => {
  state.links = { address: 40 };
  const first = await gate({ host: PRIV_HOST, dest: 'document' });
  assert.ok(isAuthorize(first.headers.location));
  assert.match(first.headers.location, /&visitor=1$/);
  const anon = await authorize({ host: PRIV_HOST, next: '/', state: STATE, visitor: '1' }, { sessionCookie: null });
  assert.match(anon.headers.location, new RegExp(`^https://${PRIV_HOST.replace(/\./g, '\\.')}/__usernode_access\\?anon=`), 'nobody is sent back, not away');
  const back = await gate({ host: PRIV_HOST, uri: anon.headers.location.slice(`https://${PRIV_HOST}`.length) });
  assert.ok(setCookies(back).some((v) => v.startsWith('__usernode_anon=1')));
  const seen = await gate({ host: PRIV_HOST, cookie: '__usernode_anon=1', dest: 'document' });
  assert.equal(seen.status, 200);
  assert.ok(guestOnPrivate(seen));
  const member = await gate({ host: PRIV_HOST, cookie: accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID), site: 'same-origin' });
  assert.equal(platformJwt.verifyAppIdentityToken(identityOf(member), { appId: PRIV_APP_ID }).id, MEMBER_ID, 'a member is never made a visitor');
});

test('at the apex: somebody signed in who is not a member looks around like anybody; without a link nobody does', async () => {
  apexUser = { id: OUTSIDER_ID };
  const query = { host: PRIV_HOST, next: '/', state: STATE, visitor: '1' };
  assert.doesNotMatch((await authorize(query)).headers.location || '', /anon=/, 'no link, whatever the address says');
  state.links = { code: 31 };
  appAccess.invalidateAllVisibility();
  assert.match((await authorize(query)).headers.location, /anon=/);
  assert.doesNotMatch((await authorize({ ...query, visitor: '0' })).headers.location || '', /anon=/, 'a code link is no reason to say so to a browser that has not followed it');
  apexUser = { id: MEMBER_ID };
  assert.match((await authorize(query)).headers.location, /\?code=/, 'a member is signed in');
});

test('a public link opens no preview, no custom address but the app\'s, and nothing with app sign-in off', async () => {
  state.links = { address: 40, code: 31 };
  const preview = await gate({ host: `privapp--s42.${DOMAIN}`, cookie: '__usernode_anon=1', dest: 'document' });
  assert.notEqual(preview.status, 200);
  const custom = await gate({ host: CUSTOM_PRIV_HOST, cookie: '__usernode_anon=1', dest: 'document' });
  assert.equal(custom.status, 200, 'its own domain is its own address');
  process.env.APP_HOST_SIGNIN = 'off';
  assert.notEqual((await gate({ host: PRIV_HOST, cookie: '__usernode_anon=1', dest: 'document' })).status, 200);
});

test('See it as a visitor: a member\'s ten minutes as a guest, link or no link, until they are done', async () => {
  const followed = await followLink(linkPass({ look: true }));
  const cookie = linkCookieOf(followed);
  assert.ok(cookie);
  assert.match(setCookies(followed).find((v) => v.startsWith('__usernode_link=')), /Max-Age=600/);
  const member = accessCookie(MEMBER_ID, PRIV_HOST, PRIV_APP_ID);
  const seen = await gate({ host: PRIV_HOST, cookie: `${member}; ${cookie}`, dest: 'document' });
  assert.equal(seen.status, 200);
  assert.ok(guestOnPrivate(seen), 'a guest, though they are a member');
  const done = await gate({ host: PRIV_HOST, uri: '/__usernode_access?look=off&next=%2F', cookie: `${member}; ${cookie}` });
  assert.equal(done.headers.location, '/');
  assert.ok(setCookies(done).some((v) => v.startsWith('__usernode_link=;')));
});

test('the visitor\'s cookie never reaches the app', () => {
  assert.equal(edgeGate.stripGateCookies(`a=1; ${visitorCookie({ linkId: 31 })}; __Host-usernode_link=x; b=2`), 'a=1; b=2');
});
