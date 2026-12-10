// Tests for src/services/platform-jwt.js — the centralized signer/
// verifier that replaced one shared JWT_SECRET signing five unrelated
// things.
//
// The point of the split is negative: a token minted by ANY authority
// must be rejected by EVERY other authority, even when the underlying
// key is the same (the two edge purposes share EDGE_JWT_SECRET). So the
// bulk of this file is a cross-authority rejection matrix, plus the
// classic JWT confusion attacks — wrong algorithm, `alg: none`, an
// HS256 token forged with the RSA public PEM as the HMAC key, wrong
// issuer, wrong audience, wrong app.
//
// Run with: node --test tests/platform-jwt.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

const { keyPair } = require('./platform-keys');

const WORKER_SECRET = 'platform-jwt-test-worker-secret-0123456789';
const EDGE_SECRET = 'platform-jwt-test-edge-secret-0123456789ab';
const LEGACY_SECRET = 'platform-jwt-test-legacy-shared-secret';

const { publicKey, privateKey } = keyPair();
process.env.IFRAME_JWT_PRIVATE_KEY = privateKey;
process.env.IFRAME_JWT_PUBLIC_KEY = publicKey;
process.env.WORKER_JWT_SECRET = WORKER_SECRET;
process.env.EDGE_JWT_SECRET = EDGE_SECRET;

const pj = require('../src/services/platform-jwt');

const APP_ID = 42;
const OTHER_APP_ID = 43;
const USER = { id: 7, username: 'alice', usernode_pubkey: 'ut1abc', locale: 'en' };

// ── positive controls ──────────────────────────────────────────────────

test('app identity token round-trips and preserves the documented claims', () => {
  const token = pj.signAppIdentityToken({ appId: APP_ID, user: USER });
  const claims = pj.verifyAppIdentityToken(token, { appId: APP_ID });
  assert.equal(claims.id, 7);
  assert.equal(claims.username, 'alice');
  assert.equal(claims.usernode_pubkey, 'ut1abc');
  assert.equal(claims.locale, 'en');
  assert.equal(claims.pur, 'iframe');
  assert.equal(claims.iss, 'usernode');
  assert.equal(claims.aud, `usernode:app:${APP_ID}`);
  // RS256, so the header must not be an HMAC alg.
  const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
  assert.equal(header.alg, 'RS256');
});

test('missing optional user fields become explicit nulls, not undefined', () => {
  const token = pj.signAppIdentityToken({ appId: APP_ID, user: { id: 9, username: 'bob' } });
  const claims = pj.verifyAppIdentityToken(token, { appId: APP_ID });
  assert.equal(claims.usernode_pubkey, null);
  assert.equal(claims.locale, null);
});

test('worker token round-trips with its scope and session id', () => {
  const claims = pj.verifyWorkerToken(pj.signWorkerToken({ sessionId: 5 }));
  assert.equal(claims.session_id, 5);
  assert.equal(claims.scope, 'worker:session');
  assert.equal(claims.pur, 'worker:session');
  assert.equal(claims.aud, 'usernode:worker');
  assert.ok(!('prod_debug' in claims));
  assert.equal(claims.exp - claims.iat, pj.WORKER_TTL_S);
});

test('prodDebug adds the prod_debug claim and nothing else', () => {
  const claims = pj.verifyWorkerToken(pj.signWorkerToken({ sessionId: 5, prodDebug: true }));
  assert.equal(claims.prod_debug, true);
});

test('narrow worker capabilities round-trip only under their own purposes', () => {
  const proxy = pj.signAnthropicProxyToken({ sessionId: 5 });
  const debug = pj.signProdDebugToken({ sessionId: 5 });
  assert.equal(pj.verifyAnthropicProxyToken(proxy).scope, 'worker:anthropic-proxy');
  const debugClaims = pj.verifyProdDebugToken(debug);
  assert.equal(debugClaims.scope, 'worker:prod-debug');
  assert.equal(debugClaims.prod_debug, true);
  assert.throws(() => pj.verifyWorkerToken(proxy), /purpose|scope/);
  assert.throws(() => pj.verifyWorkerToken(debug), /purpose|scope/);
});

test('edge grant and edge cookie both round-trip', () => {
  const args = { uid: 7, appId: APP_ID, host: 'app.example.com' };
  const grant = pj.verifyEdgeGrant(pj.signEdgeGrant(args));
  assert.equal(grant.pur, 'edge:grant');
  assert.equal(grant.exp - grant.iat, pj.EDGE_GRANT_TTL_S);

  const cookie = pj.verifyEdgeCookie(pj.signEdgeCookie(args));
  assert.equal(cookie.pur, 'edge:cookie');
  assert.equal(cookie.exp - cookie.iat, pj.EDGE_COOKIE_TTL_S);
});

// #3657: the sign-in code is single-use (a fresh jti every mint), one
// minute, and names the platform session it came from.
test('the edge grant is a one-minute code with a fresh jti and its session', () => {
  const sid = 'c'.repeat(64);
  const a = pj.verifyEdgeGrant(pj.signEdgeGrant({ uid: 7, appId: APP_ID, host: 'app.example.com', sid }));
  const b = pj.verifyEdgeGrant(pj.signEdgeGrant({ uid: 7, appId: APP_ID, host: 'app.example.com', sid }));
  assert.equal(pj.EDGE_GRANT_TTL_S, 60);
  assert.equal(a.exp - a.iat, 60);
  assert.equal(a.sid, sid);
  assert.match(a.jti, /^[0-9a-f]{32}$/);
  assert.notEqual(a.jti, b.jti);
  // The browser it is bound to: the SHA-256 of the hop's state cookie, only
  // when given (services/edge-gate.js refuses a code without one).
  assert.equal(a.state, undefined);
  const state = 'S'.repeat(43);
  assert.equal(pj.verifyEdgeGrant(pj.signEdgeGrant({ uid: 7, appId: APP_ID, host: 'app.example.com', sid, state })).state, state);
  const anon = pj.verifyEdgeAnon(pj.signEdgeAnon({ host: 'app.example.com' }));
  assert.equal(anon.pur, 'edge:anon');
  assert.equal(anon.host, 'app.example.com');
  assert.equal(anon.exp - anon.iat, pj.EDGE_ANON_TTL_S);
});

// ── cross-authority rejection matrix ───────────────────────────────────
//
// Every verifier against every token that is not its own.

function tokens() {
  return {
    app: pj.signAppIdentityToken({ appId: APP_ID, user: USER }),
    worker: pj.signWorkerToken({ sessionId: 5 }),
    grant: pj.signEdgeGrant({ uid: 7, appId: APP_ID, host: 'app.example.com' }),
    cookie: pj.signEdgeCookie({ uid: 7, appId: APP_ID, host: 'app.example.com' }),
    anon: pj.signEdgeAnon({ host: 'app.example.com' }),
  };
}

const VERIFIERS = {
  app: (t) => pj.verifyAppIdentityToken(t, { appId: APP_ID }),
  worker: (t) => pj.verifyWorkerToken(t),
  grant: (t) => pj.verifyEdgeGrant(t),
  cookie: (t) => pj.verifyEdgeCookie(t),
  anon: (t) => pj.verifyEdgeAnon(t),
};

test('every authority rejects every other authority\'s token', () => {
  const toks = tokens();
  let checked = 0;
  for (const [vName, verify] of Object.entries(VERIFIERS)) {
    for (const [tName, token] of Object.entries(toks)) {
      if (vName === tName) continue;
      assert.throws(
        () => verify(token),
        (err) => err instanceof Error,
        `${vName} verifier accepted a ${tName} token`
      );
      checked += 1;
    }
  }
  // 5 verifiers × 4 foreign tokens.
  assert.equal(checked, 20);
});

test('the two edge purposes share a key but are not interchangeable', () => {
  const args = { uid: 7, appId: APP_ID, host: 'app.example.com' };
  const grant = pj.signEdgeGrant(args);
  const cookie = pj.signEdgeCookie(args);
  // Signature-valid under the same key — it is `pur` alone that rejects.
  jwt.verify(grant, EDGE_SECRET, { algorithms: ['HS256'], issuer: 'usernode', audience: 'usernode:edge' });
  jwt.verify(cookie, EDGE_SECRET, { algorithms: ['HS256'], issuer: 'usernode', audience: 'usernode:edge' });
  assert.throws(() => pj.verifyEdgeCookie(grant), /invalid purpose \(expected edge:cookie\)/);
  assert.throws(() => pj.verifyEdgeGrant(cookie), /invalid purpose \(expected edge:grant\)/);
});

// ── the retired shared secret buys nothing ─────────────────────────────

test('nothing signed with the legacy shared secret verifies anywhere', () => {
  for (const [name, verify] of Object.entries(VERIFIERS)) {
    const forged = jwt.sign(
      { id: 7, uid: 7, session_id: 5, appId: APP_ID, host: 'app.example.com', scope: 'worker:session' },
      LEGACY_SECRET,
      { algorithm: 'HS256', issuer: 'usernode', expiresIn: '1h' }
    );
    assert.throws(() => verify(forged), (err) => err instanceof Error, `${name} accepted a legacy-secret token`);
  }
});

// ── algorithm confusion ────────────────────────────────────────────────

test('an HS256 token forged with the RSA PUBLIC key is rejected', () => {
  // The classic algorithm-confusion attack: a child container holds the
  // public PEM, so if the verifier let the token pick its own algorithm
  // the container could sign identities with that PEM as an HMAC key.
  const forged = jwt.sign(
    { id: 7, username: 'attacker', pur: 'iframe' },
    publicKey,
    { algorithm: 'HS256', issuer: 'usernode', audience: `usernode:app:${APP_ID}`, expiresIn: '1h' }
  );
  assert.throws(() => pj.verifyAppIdentityToken(forged, { appId: APP_ID }), /invalid algorithm/);
});

test('an unsigned (alg: none) token is rejected by every authority', () => {
  const payload = Buffer.from(JSON.stringify({
    id: 7, uid: 7, session_id: 5, appId: APP_ID, host: 'app.example.com',
    pur: 'iframe', iss: 'usernode', aud: `usernode:app:${APP_ID}`,
    exp: Math.floor(Number(process.env.PJ_TEST_NOW || 4000000000)),
  })).toString('base64url');
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const unsigned = `${header}.${payload}.`;
  for (const [name, verify] of Object.entries(VERIFIERS)) {
    assert.throws(() => verify(unsigned), (err) => err instanceof Error, `${name} accepted alg:none`);
  }
});

test('a worker token re-signed with RS256 by a real RSA key is rejected', () => {
  const rogue = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const forged = jwt.sign(
    { session_id: 5, scope: 'worker:session', pur: 'worker:session' },
    rogue.privateKey,
    { algorithm: 'RS256', issuer: 'usernode', audience: 'usernode:worker', expiresIn: '1h' }
  );
  assert.throws(() => pj.verifyWorkerToken(forged), /invalid algorithm/);
});

// ── registered-claim pinning ───────────────────────────────────────────

test('wrong issuer is rejected', () => {
  const forged = jwt.sign(
    { session_id: 5, scope: 'worker:session', pur: 'worker:session' },
    WORKER_SECRET,
    { algorithm: 'HS256', issuer: 'not-usernode', audience: 'usernode:worker', expiresIn: '1h' }
  );
  assert.throws(() => pj.verifyWorkerToken(forged), /jwt issuer invalid/);
});

test('missing issuer is rejected', () => {
  const forged = jwt.sign(
    { session_id: 5, scope: 'worker:session', pur: 'worker:session' },
    WORKER_SECRET,
    { algorithm: 'HS256', audience: 'usernode:worker', expiresIn: '1h' }
  );
  assert.throws(() => pj.verifyWorkerToken(forged), /jwt issuer invalid/);
});

test('an app identity token for one app does not verify for another', () => {
  const token = pj.signAppIdentityToken({ appId: APP_ID, user: USER });
  assert.throws(
    () => pj.verifyAppIdentityToken(token, { appId: OTHER_APP_ID }),
    /jwt audience invalid/
  );
});

test('missing audience is rejected', () => {
  const forged = jwt.sign(
    { id: 7, username: 'alice', pur: 'iframe' },
    privateKey,
    { algorithm: 'RS256', issuer: 'usernode', expiresIn: '1h' }
  );
  assert.throws(() => pj.verifyAppIdentityToken(forged, { appId: APP_ID }), /jwt audience invalid/);
});

test('a correctly-keyed token with no purpose claim is rejected', () => {
  const forged = jwt.sign(
    { session_id: 5, scope: 'worker:session' },
    WORKER_SECRET,
    { algorithm: 'HS256', issuer: 'usernode', audience: 'usernode:worker', expiresIn: '1h' }
  );
  assert.throws(() => pj.verifyWorkerToken(forged), /invalid purpose \(expected worker:session\)/);
});

test('an expired token is rejected even when everything else is right', () => {
  const expired = jwt.sign(
    { session_id: 5, scope: 'worker:session', pur: 'worker:session' },
    WORKER_SECRET,
    { algorithm: 'HS256', issuer: 'usernode', audience: 'usernode:worker', expiresIn: '-10s' }
  );
  assert.throws(() => pj.verifyWorkerToken(expired), /jwt expired/);
});

test('every signer sets an expiry', () => {
  const toks = tokens();
  for (const [name, token] of Object.entries(toks)) {
    const claims = jwt.decode(token);
    assert.ok(typeof claims.exp === 'number', `${name} token has no exp`);
    assert.ok(claims.exp > claims.iat, `${name} token expiry is not in the future`);
  }
});

// ── audience derivation ────────────────────────────────────────────────

test('appAudience keys on the immutable integer id', () => {
  assert.equal(pj.appAudience(42), 'usernode:app:42');
  assert.equal(pj.appAudience('42'), 'usernode:app:42');
});

test('appAudience refuses a slug or a non-positive id', () => {
  for (const bad of ['my-app', 0, -1, 1.5, null, undefined, {}]) {
    assert.throws(() => pj.appAudience(bad), /positive integer/);
  }
});

// ── argument validation ────────────────────────────────────────────────

test('signAppIdentityToken requires a numeric user id', () => {
  assert.throws(() => pj.signAppIdentityToken({ appId: APP_ID, user: { username: 'x' } }), /user\.id/);
  assert.throws(() => pj.signAppIdentityToken({ appId: APP_ID, user: null }), /user\.id/);
  // A string id would silently break every child app's `req.user.id`
  // integer comparison.
  assert.throws(
    () => pj.signAppIdentityToken({ appId: APP_ID, user: { id: '7', username: 'x' } }),
    /user\.id/
  );
});

test('signWorkerToken requires a session id', () => {
  assert.throws(() => pj.signWorkerToken({}), /sessionId required/);
  assert.throws(() => pj.signWorkerToken({ sessionId: null }), /sessionId required/);
  // 0 is a legitimate id shape; only null/undefined are refused.
  assert.doesNotThrow(() => pj.signWorkerToken({ sessionId: 0 }));
});

test('verify rejects a non-string token instead of throwing something opaque', () => {
  for (const bad of [null, undefined, '', 42, {}]) {
    assert.throws(() => pj.verifyWorkerToken(bad), /jwt must be provided/);
  }
});

// ── missing key material ───────────────────────────────────────────────

test('a missing key is an operator-readable error, not a silent pass', () => {
  const saved = process.env.WORKER_JWT_SECRET;
  delete process.env.WORKER_JWT_SECRET;
  try {
    assert.throws(() => pj.signWorkerToken({ sessionId: 1 }), /WORKER_JWT_SECRET not set/);
    assert.throws(() => pj.verifyWorkerToken('x.y.z'), /WORKER_JWT_SECRET not set/);
  } finally {
    process.env.WORKER_JWT_SECRET = saved;
  }
});

test('keys are read at call time, so a rotation takes effect immediately', () => {
  const before = pj.signWorkerToken({ sessionId: 1 });
  const saved = process.env.WORKER_JWT_SECRET;
  process.env.WORKER_JWT_SECRET = 'a-completely-different-worker-secret-value';
  try {
    assert.throws(() => pj.verifyWorkerToken(before), /invalid signature/);
    // …and a token minted under the new key verifies.
    assert.equal(pj.verifyWorkerToken(pj.signWorkerToken({ sessionId: 1 })).session_id, 1);
  } finally {
    process.env.WORKER_JWT_SECRET = saved;
  }
});

// ── orNull ─────────────────────────────────────────────────────────────

test('orNull turns a rejection into null and passes claims through', () => {
  assert.equal(pj.orNull(() => pj.verifyWorkerToken('nonsense')), null);
  const ok = pj.orNull(() => pj.verifyWorkerToken(pj.signWorkerToken({ sessionId: 3 })));
  assert.equal(ok.session_id, 3);
});

// ── boot validation ────────────────────────────────────────────────────

test('assertIframeKeyPair accepts a matched RSA-2048 pair', () => {
  const { bits } = pj.assertIframeKeyPair();
  assert.equal(bits, 2048);
});

test('assertIframeKeyPair rejects a mismatched pair', () => {
  const other = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const saved = process.env.IFRAME_JWT_PUBLIC_KEY;
  process.env.IFRAME_JWT_PUBLIC_KEY = other.publicKey;
  try {
    // The probe token signs fine and then fails to verify — exactly the
    // failure that would otherwise show up as "every app login broke".
    assert.throws(() => pj.assertIframeKeyPair(), /invalid signature/);
  } finally {
    process.env.IFRAME_JWT_PUBLIC_KEY = saved;
  }
});

test('assertIframeKeyPair rejects a non-RSA private key', () => {
  const ec = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const savedPriv = process.env.IFRAME_JWT_PRIVATE_KEY;
  process.env.IFRAME_JWT_PRIVATE_KEY = ec.privateKey;
  try {
    assert.throws(() => pj.assertIframeKeyPair(), /must be an RSA key/);
  } finally {
    process.env.IFRAME_JWT_PRIVATE_KEY = savedPriv;
  }
});

test('assertIframeKeyPair rejects an undersized modulus', () => {
  const small = crypto.generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const savedPriv = process.env.IFRAME_JWT_PRIVATE_KEY;
  process.env.IFRAME_JWT_PRIVATE_KEY = small.privateKey;
  try {
    assert.throws(() => pj.assertIframeKeyPair(), /1024 bits — 2048 minimum/);
  } finally {
    process.env.IFRAME_JWT_PRIVATE_KEY = savedPriv;
  }
});

// ── PEM carriage ───────────────────────────────────────────────────────

test('single-line PEMs with literal \\n escapes work (the .env convention)', () => {
  const savedPriv = process.env.IFRAME_JWT_PRIVATE_KEY;
  const savedPub = process.env.IFRAME_JWT_PUBLIC_KEY;
  process.env.IFRAME_JWT_PRIVATE_KEY = privateKey.replace(/\n/g, '\\n');
  process.env.IFRAME_JWT_PUBLIC_KEY = publicKey.replace(/\n/g, '\\n');
  try {
    const token = pj.signAppIdentityToken({ appId: APP_ID, user: USER });
    assert.equal(pj.verifyAppIdentityToken(token, { appId: APP_ID }).id, 7);
  } finally {
    process.env.IFRAME_JWT_PRIVATE_KEY = savedPriv;
    process.env.IFRAME_JWT_PUBLIC_KEY = savedPub;
  }
});


test('preview identities cannot be replayed at production consumers', () => {
  const token = pj.signAppIdentityToken({ appId: APP_ID, user: USER, environment: 'preview' });
  // Refused by its key: the preview key is not one production trusts.
  assert.throws(() => pj.verifyAppIdentityToken(token, { appId: APP_ID, allowPreview: false }), /invalid signature/);
  const claims = pj.verifyAppIdentityToken(token, { appId: APP_ID, allowPreview: true });
  assert.equal(claims.env, 'preview');
  assert.equal(claims.id, USER.id);
  assert.throws(() => pj.verifyAppIdentityToken(token, { appId: OTHER_APP_ID, allowPreview: true }), /audience/);
});

test('a preview process also restricts identities it mints for nested apps', () => {
  const previous = process.env.USERNODE_ENV;
  try {
    process.env.USERNODE_ENV = 'staging';
    const token = pj.signAppIdentityToken({ appId: APP_ID, user: USER });
    assert.equal(pj.verifyAppIdentityToken(token, { appId: APP_ID }).env, 'preview');
    // This process holds a production signing key, so the preview key signed
    // it, and production's key refuses it (a clone with no key would refuse
    // it by its claim: tests/staging-self-signed-identity.test.js).
    assert.throws(() => pj.verifyAppIdentityToken(token, { appId: APP_ID, allowPreview: false }), /invalid signature/);
  } finally {
    if (previous === undefined) delete process.env.USERNODE_ENV;
    else process.env.USERNODE_ENV = previous;
  }
});

// ── Preview identities: a key of their own ────────────────────────────
//
// No app's server checks `env` (the legacy middleware checks only the
// signature, today's scaffold the algorithm, issuer, audience and `pur`), so
// a preview's token must fail on the production app by its KEY.

const SCAFFOLD_OPTS = { algorithms: ['RS256'], issuer: 'usernode', audience: `usernode:app:${APP_ID}` };

test('a preview identity is signed with a key of its own, derived from the identity key', () => {
  const previewPem = pj.previewPublicKeyPem();
  const previewKey = crypto.createPublicKey(previewPem);
  assert.equal(previewKey.asymmetricKeyType, 'rsa');
  assert.equal(previewKey.asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(previewKey.asymmetricKeyDetails.publicExponent, 65537n);
  assert.notEqual(previewPem.trim(), publicKey.trim(), 'never the production key');
  // One key per identity key, however the identity key is written down: every
  // replica signs with the same one, and the preview env's fingerprint is stable.
  assert.equal(pj._derivePreviewPair(privateKey).publicPem, previewPem);
  const pkcs1 = crypto.createPrivateKey(privateKey).export({ type: 'pkcs1', format: 'pem' });
  assert.equal(pj._derivePreviewPair(pkcs1).publicPem, previewPem);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.notEqual(pj._derivePreviewPair(other).publicPem, previewPem, 'a new identity key is a new preview key');
});

test('a preview identity fails on the production app’s container, the legacy and today’s verifiers alike, and passes in a preview’s', () => {
  const preview = pj.signAppIdentityToken({ appId: APP_ID, user: USER, environment: 'preview' });
  const production = pj.signAppIdentityToken({ appId: APP_ID, user: USER });
  const previewPem = pj.previewPublicKeyPem();
  // The production container: JWT_SECRET / USERNODE_JWT_PUBLIC_KEY hold production's half.
  assert.throws(() => jwt.verify(preview, publicKey), /invalid signature/, 'the pre-cutover two-line middleware');
  assert.throws(() => jwt.verify(preview, publicKey, SCAFFOLD_OPTS), /invalid signature/, 'today’s scaffold');
  // A preview container: the same three names hold the preview half (staging-env.js).
  const claims = jwt.verify(preview, previewPem, SCAFFOLD_OPTS);
  assert.deepEqual([claims.id, claims.pur, claims.env], [USER.id, 'iframe', 'preview']);
  assert.equal(jwt.verify(preview, previewPem).id, USER.id, 'the legacy middleware signs the viewer in there');
  assert.throws(() => jwt.verify(production, previewPem), /invalid signature/, 'and a preview never takes a production identity');
});

test('each verifier takes its own kinds: production’s by default, previews’ on a preview, both where a preview calls', () => {
  const preview = pj.signAppIdentityToken({ appId: APP_ID, user: USER, environment: 'preview' });
  const production = pj.signAppIdentityToken({ appId: APP_ID, user: USER });
  assert.equal(pj.verifyAppIdentityToken(production, { appId: APP_ID }).env, 'production');
  assert.throws(() => pj.verifyAppIdentityToken(preview, { appId: APP_ID }), /invalid signature/);
  assert.equal(pj.verifyAppIdentityToken(preview, { appId: APP_ID, previewOnly: true }).env, 'preview');
  assert.throws(() => pj.verifyAppIdentityToken(production, { appId: APP_ID, previewOnly: true }), /invalid signature/);
  assert.equal(pj.verifyAppIdentityToken(preview, { appId: APP_ID, allowPreview: true }).env, 'preview');
  assert.equal(pj.verifyAppIdentityToken(production, { appId: APP_ID, allowPreview: true }).env, 'production');
  // The preview key signs preview identities only: one claiming production is refused wherever it is taken.
  const { privatePem } = pj._derivePreviewPair(privateKey);
  const forged = jwt.sign({ ...USER, pur: 'iframe', env: 'production' }, privatePem, {
    algorithm: 'RS256', issuer: 'usernode', audience: `usernode:app:${APP_ID}`, expiresIn: '1h',
  });
  for (const mode of [{ allowPreview: true }, { previewOnly: true }]) {
    assert.throws(() => pj.verifyAppIdentityToken(forged, { appId: APP_ID, ...mode }), /invalid app identity environment/);
  }
  // The audience still binds a preview identity to its app.
  assert.throws(() => pj.verifyAppIdentityToken(preview, { appId: OTHER_APP_ID, previewOnly: true }), /audience/);
});

test('the boot check derives the preview pair and proves production refuses it', () => {
  assert.deepEqual(pj.assertIframeKeyPair(), { bits: 2048 });
});

// Every signer has marked its identities since #5873 (an iframe token lives an
// hour at most), so a production consumer refuses one without the claim. A
// preview still takes it: the in-loop and bench workers sign their own viewer
// tokens without one (worker/usernode-run-inloop, usernode-bench-capture.js).
test('an unmarked identity is refused by production and still entered in a preview', () => {
  const unmarked = ttl => jwt.sign({ ...USER, pur: 'iframe' }, privateKey, {
    algorithm: 'RS256', issuer: 'usernode', audience: `usernode:app:${APP_ID}`, expiresIn: ttl,
  });
  assert.throws(() => pj.verifyAppIdentityToken(unmarked('1h'), { appId: APP_ID, allowPreview: false }), /no environment/);
  assert.equal(pj.verifyAppIdentityToken(unmarked('1h'), { appId: APP_ID, allowPreview: true }).id, USER.id);
  assert.throws(() => pj.verifyAppIdentityToken(unmarked(-1), { appId: APP_ID, allowPreview: true }), /expired/);
  assert.equal(pj.verifyAppIdentityToken(pj.signAppIdentityToken({ appId: APP_ID, user: USER, environment: 'production' }),
    { appId: APP_ID, allowPreview: false }).id, USER.id, 'a marked production identity still passes');
});

test('unknown identity environments are refused even with a trusted signature', () => {
  for (const env of ['other', null, false]) {
    const token = jwt.sign({ ...USER, pur: 'iframe', env }, privateKey, {
      algorithm: 'RS256', issuer: 'usernode', audience: `usernode:app:${APP_ID}`, expiresIn: '1h',
    });
    assert.throws(() => pj.verifyAppIdentityToken(token, { appId: APP_ID, allowPreview: true }), /environment/);
  }
  assert.throws(() => pj.signAppIdentityToken({ appId: APP_ID, user: USER, environment: 'other' }), /environment/);
});
