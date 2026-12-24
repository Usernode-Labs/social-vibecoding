'use strict';

// Centralized platform token signing / verification.
//
// This module is the ONLY place `jsonwebtoken` is called for a token that
// carries platform authority. It exists because one shared `JWT_SECRET`
// used to sign five unrelated things at once — iframe identities, worker
// tokens, edge grants, access cookies — while also being handed verbatim
// to every app and staging container. Anything running inside a child
// container could therefore mint a credential the platform trusted.
//
// Four independent authorities, four independent keys:
//
//   authority      alg     key                       aud                    pur
//   ─────────────  ─────   ────────────────────────  ─────────────────────  ──────────────
//   app identity   RS256   IFRAME_JWT_PRIVATE_KEY    usernode:app:<appId>   iframe
//                          (verify: …_PUBLIC_KEY)
//   preview        RS256   derived from IFRAME_JWT_PRIVATE_KEY  usernode:app:<appId>  iframe
//    identity              (verify: previewPublicKeyPem(), injected into
//                          preview containers only; env: 'preview')
//   app guest      ES256   derived from EDGE_JWT_SECRET  usernode:app:<appId>:guest  guest
//                          (verify: guestPublicKeyPem(), injected into apps as
//                          USERNODE_GUEST_JWT_PUBLIC_KEY)
//   worker         HS256   WORKER_JWT_SECRET         usernode:worker        worker:session
//   edge grant     HS256   EDGE_JWT_SECRET           usernode:edge          edge:grant
//   edge cookie    HS256   EDGE_JWT_SECRET           usernode:edge          edge:cookie
//   edge anon      HS256   EDGE_JWT_SECRET           usernode:edge          edge:anon
//
// App identity is asymmetric on purpose: containers receive only the
// public key, so they can verify a user token but cannot produce one.
//
// Every sign pins algorithm, issuer, audience, a `pur` (purpose) claim
// and an expiry. Every verify pins the same three registered claims via
// jsonwebtoken options AND re-checks `pur` explicitly, so two tokens
// that share a key (the two edge purposes) are still not
// interchangeable. There is NO legacy branch and no fallback to the
// former shared secret anywhere in this file — a token signed with it
// verifies nowhere.
//
// Keys are read from process.env at call time rather than at import.
// Module load order can precede config.load(), and the middlewares that
// verify worker tokens never receive a config object.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ISSUER = 'usernode';

const AUD_WORKER = 'usernode:worker';
const AUD_PROJECT_SOURCE = 'usernode:project-source';
const AUD_EDGE = 'usernode:edge';

const PUR_IFRAME = 'iframe';
// A visitor with no Homeroom account at a public app's own address (P15,
// services/edge-gate.js). Its own audience and purpose, so no verifier
// written for a person's token accepts it: today's apps pin
// `usernode:app:<id>` (and the scaffold `pur: 'iframe'`), and an app that
// welcomes guests verifies this audience on purpose.
const PUR_GUEST = 'guest';
const PUR_WORKER = 'worker:session';
const PUR_PROJECT_SOURCE = 'project:source-read';
// Declares before/after-shot intent only; it cannot publish Git or create PRs.
const PUR_VISIBLE_CHANGES = 'worker:visible-changes';
// The platform asking an app, server to server, to erase or export one
// person's rows (#5118, "Your people's data" in src/prompts/app-conventions.md).
// Signed with the app-identity key, so an app verifies it with the public key
// it already holds, but under purposes of their own: a verifier that admits
// only `pur: 'iframe'` never takes one for a signed-in person.
const PUR_USER_DELETION = 'user-deletion';
const PUR_USER_EXPORT = 'user-export';
// One app of a community reading another through Homeroom
// (services/app-connections.js): sent to the app being read.
const PUR_APP_READ = 'app-read';
const USER_DATA_TTL = '10m';
// Narrow, purpose-bound worker capabilities (review #2 / #6): the
// general worker:session token is reserved for build/sync mutations. Agent
// subprocesses receive only the capabilities their mode needs: proxy auth,
// issue reads or production diagnostics. Keeping these purposes
// distinct matters for Claude scouts because unrestricted read-only Bash can
// inspect its own environment; merely renaming a general token would still
// let it call every endpoint that accepts worker:session.
const PUR_ISSUES_READ = 'worker:issues-read';
const PUR_ANTHROPIC_PROXY = 'worker:anthropic-proxy';
const PUR_PROD_DEBUG = 'worker:prod-debug';
const PUR_SHOTS = 'worker:shots';
const PUR_EDGE_GRANT = 'edge:grant';
const PUR_EDGE_COOKIE = 'edge:cookie';
// "This browser has no Homeroom session": the apex authorize hop's answer
// for a visitor it could not sign in, so the app host stops asking for a
// while (services/edge-gate.js). Host-bound, one minute, grants nothing.
const PUR_EDGE_ANON = 'edge:anon';
// A private app's public link (docs/plans/community-apps.md): the one-minute
// pass the link's page sends a browser to the app's address with, and the
// cookie the gate trades it for. Neither names a person.
const PUR_EDGE_LINK = 'edge:link';
const PUR_EDGE_VISITOR = 'edge:visitor';

// Shell iframe tokens live an hour and are refreshed by the shell at 45
// min (public/js/app-view.js). Capture tokens only need to outlive one
// screenshot run. Worker tokens cover a whole chat session. The edge
// grant is one redirect hop; the access cookie is a browsing session.
const IFRAME_TTL = '1h';
const CAPTURE_TTL = '15m';
const WORKER_TTL = '24h';
// Numeric twin of WORKER_TTL for deadline arithmetic. jsonwebtoken accepts
// the human-readable value above, but multiplying "24h" produces NaN and
// caused the Kubernetes journal watcher to detach immediately while the
// coding agent kept running in the worker Pod.
const WORKER_TTL_S = 24 * 60 * 60;
// The sign-in code is one redirect hop, single-use (its `jti` is redeemed
// once, services/edge-gate.js) and bound to one host, one app, one user and
// one platform session. A minute is plenty for the hop.
const EDGE_GRANT_TTL_S = 60;
const EDGE_ANON_TTL_S = 60;
const EDGE_COOKIE_TTL_S = 12 * 60 * 60;
const EDGE_LINK_TTL_S = 60;
const EDGE_VISITOR_TTL_S = 30 * 24 * 60 * 60;
// A member looking at the app as a visitor sees it.
const EDGE_LOOK_TTL_S = 10 * 60;

// Audience for an app-scoped identity token. Keyed on `apps.id` — the
// immutable integer PK — never the slug: slugs are mutable through the
// rename-PR flow, so a rename would silently invalidate live tokens or,
// worse, alias two apps onto one audience.
function appAudience(appId) {
  const n = Number(appId);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error('platform-jwt: appId must be a positive integer');
  }
  return `usernode:app:${n}`;
}

// PEMs ride the .env file as a single line with literal \n escapes (the
// same convention GITHUB_PRIVATE_KEY already uses) so the deploy
// workflow's heredoc stays line-oriented.
function pem(raw) {
  return String(raw || '').replace(/\\n/g, '\n').trim();
}

// The staging clone's self-generated signing pair, or null. Held in module
// state and NOT in process.env deliberately — see
// generateStagingIframeKeyPair() for why writing it to
// IFRAME_JWT_PRIVATE_KEY would stop the preview booting at all.
let _stagingSigningPair = null;

function iframePrivateKey() {
  const key = pem(process.env.IFRAME_JWT_PRIVATE_KEY);
  if (key) return key;
  // A staging clone has no injected private key; it signs with the pair it
  // generated for itself at boot.
  if (_stagingSigningPair) return _stagingSigningPair.privateKey;
  throw new Error('IFRAME_JWT_PRIVATE_KEY not set — cannot sign app identity tokens');
}

function iframePublicKey() {
  const key = pem(process.env.IFRAME_JWT_PUBLIC_KEY);
  if (!key) throw new Error('IFRAME_JWT_PUBLIC_KEY not set — cannot verify app identity tokens');
  return key;
}

// The public halves this deployment trusts for app-identity tokens, in
// order. Normally exactly one: the injected IFRAME_JWT_PUBLIC_KEY.
//
// A staging clone legitimately has TWO issuers, and conflating them is what
// broke the first attempt at this fix:
//
//   1. the PRODUCTION parent shell, whose token arrives as `?token=` on the
//      preview's iframe src and is what mints the preview's own session
//      (middleware/auth.js). It is signed with production's private key, so
//      it verifies only against the injected public key — which is why that
//      value must never be overwritten in a clone.
//   2. the CLONE ITSELF, which also acts as a parent shell for the app views
//      it renders and signs those with its own ephemeral pair.
//
// Both are checked with identical pins (RS256, issuer, per-app audience,
// `pur`) — this is a two-key keyring, not a relaxed check. The second entry
// exists only when a staging clone generated a pair, so production always
// has exactly one trusted key.
function iframeVerifyKeys() {
  const keys = [];
  const injected = pem(process.env.IFRAME_JWT_PUBLIC_KEY);
  if (injected) keys.push(injected);
  if (_stagingSigningPair) keys.push(_stagingSigningPair.publicKey);
  if (!keys.length) {
    throw new Error('IFRAME_JWT_PUBLIC_KEY not set — cannot verify app identity tokens');
  }
  return keys;
}

// ── Preview identities: a key of their own ────────────────────────────
//
// A preview runs code nobody has voted on, and the identity the shell
// frames it with is in that code's hands: the bridge moves `?token=` into
// the page's query, where the app reads it. Signed with the production key,
// that token was good on the production app for an hour (the RS256, issuer
// and audience checks every app makes pass alike), and an app's server
// checks no `env` claim: the ~40 pre-cutover scaffolds check nothing but
// the signature, today's scaffold the algorithm, issuer, audience and
// `pur`. So `env: 'preview'` alone could never keep a preview's identity
// out of production; only the KEY can, because the key is the one thing
// every one of those verifiers checks.
//
// So every preview identity (the shell's preview frame, the capture and
// shots fixtures, the platform's own sanitized preview) is signed with a
// SECOND RSA key, and only preview containers (staging-env.js), the
// previews' Wasm runners and the gate on a preview host are given its
// public half. A production container keeps production's public half, so
// a preview's token fails its signature check there, in the legacy two-line
// middleware and in today's scaffold alike. Nothing in an app's repository
// changes: the container's environment does (USERNODE_JWT_PUBLIC_KEY,
// JWT_SECRET and IFRAME_JWT_PUBLIC_KEY name the preview half in a preview).
//
// RSA, not the guest key's EC: today's scaffold pins `algorithms:
// ['RS256']`, so a preview container must verify the same algorithm.
//
// DERIVED from IFRAME_JWT_PRIVATE_KEY, as the guest key is from the edge
// secret, so every platform replica signs with the same key and no new
// secret has to be deployed; rotating the identity key rotates this one too
// (the env fingerprint then rebuilds every preview with the new half). The
// derivation is the standard one with a deterministic source of candidates:
// HKDF-SHA256 over the identity key's PKCS#8 bytes, its own label, gives
// 1024-bit candidates (top two bits and the low bit set, so p·q has exactly
// 2048 bits); OpenSSL's primality test (crypto.checkPrimeSync) picks the
// first prime of each sequence; d is e⁻¹ mod lcm(p−1, q−1). It costs about
// 60 ms once per process (assertIframeKeyPair does it at boot). Whoever
// could derive it already holds the production signing key, so it widens
// nothing. checkPrimeSync's Miller-Rabin bases are random, so two replicas
// could disagree only if a composite passed it: below 2^-128 per candidate.
const PREVIEW_KEY_INFO = 'usernode preview app identity signing key v1';
const RSA_E = 65537n;
let _previewPair = null;

function bigintB64u(n) {
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return Buffer.from(hex, 'hex').toString('base64url');
}

function modInverse(a, m) {
  let [r0, r1] = [((a % m) + m) % m, m];
  let [s0, s1] = [1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== 1n) throw new Error('platform-jwt: no modular inverse');
  return ((s0 % m) + m) % m;
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

function derivedPrime(ikm, label) {
  for (let i = 0; i < 100000; i += 1) {
    const bytes = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.from(ISSUER),
      Buffer.from(`${PREVIEW_KEY_INFO} ${label} ${i}`), 128));
    bytes[0] |= 0xc0;
    bytes[127] |= 0x01;
    const candidate = BigInt(`0x${bytes.toString('hex')}`);
    // gcd(e, p−1) = 1, so e has an inverse (e is prime).
    if ((candidate - 1n) % RSA_E === 0n) continue;
    if (crypto.checkPrimeSync(candidate)) return candidate;
  }
  throw new Error('platform-jwt: no prime found for the preview key');
}

function derivePreviewPair(sourcePem) {
  const ikm = crypto.createPrivateKey(sourcePem).export({ type: 'pkcs8', format: 'der' });
  const a = derivedPrime(ikm, 'p');
  const b = derivedPrime(ikm, 'q');
  // Two independent 1024-bit draws: equal or close only with negligible
  // probability, refused all the same (FIPS 186-4's |p−q| > 2^(nlen/2−100)).
  const diff = a > b ? a - b : b - a;
  if (diff < (1n << 924n)) throw new Error('platform-jwt: preview key primes too close');
  const [p, q] = a > b ? [a, b] : [b, a];
  const lambda = ((p - 1n) * (q - 1n)) / gcd(p - 1n, q - 1n);
  const d = modInverse(RSA_E, lambda);
  const privateKey = crypto.createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'RSA',
      n: bigintB64u(p * q),
      e: bigintB64u(RSA_E),
      d: bigintB64u(d),
      p: bigintB64u(p),
      q: bigintB64u(q),
      dp: bigintB64u(d % (p - 1n)),
      dq: bigintB64u(d % (q - 1n)),
      qi: bigintB64u(modInverse(q, p)),
    },
  });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString(),
  };
}

// The production deployment's preview pair, or null where this process
// holds no production signing key (a staging clone, which signs everything
// with its own pair and treats every identity as a preview's).
function previewKeyPair() {
  const source = pem(process.env.IFRAME_JWT_PRIVATE_KEY);
  if (!source) return null;
  const fingerprint = crypto.createHash('sha256').update(source).digest('hex');
  if (_previewPair && _previewPair.fingerprint === fingerprint) return _previewPair;
  _previewPair = { fingerprint, ...derivePreviewPair(source) };
  return _previewPair;
}

function previewPrivateKey() {
  const pair = previewKeyPair();
  // A staging clone: its own pair signs every identity it mints.
  return pair ? pair.privatePem : iframePrivateKey();
}

// The public halves a preview identity verifies against: the derived half
// in production; in a staging clone, everything it trusts (it is a preview
// itself, and so is every identity in it).
function previewVerifyKeys() {
  const pair = previewKeyPair();
  return pair ? [pair.publicPem] : iframeVerifyKeys();
}

// The public half a preview container is given to verify its viewers'
// tokens (staging-env.js platformStagingEnv, the previews' Wasm runners), or
// null where this process signs no preview identities at all.
function previewPublicKeyPem() {
  const pair = previewKeyPair();
  return pair ? pair.publicPem : signingPublicKeyPem();
}

// The public half of the key THIS process signs app-identity tokens with,
// or null when it signs none. Production's is the injected pair's. A
// staging clone's is its own ephemeral pair's, which is NOT the
// IFRAME_JWT_PUBLIC_KEY it was given (that one is the production parent's,
// above). An app the clone runs (services/preview-projects-client.js) must
// be given this one, or every token the clone mints for it fails to verify.
function signingPublicKeyPem() {
  const injected = pem(process.env.IFRAME_JWT_PRIVATE_KEY);
  if (injected) {
    return crypto.createPublicKey(injected).export({ type: 'spki', format: 'pem' }).toString();
  }
  return _stagingSigningPair ? _stagingSigningPair.publicKey : null;
}

function workerSecret() {
  const s = process.env.WORKER_JWT_SECRET;
  if (!s) throw new Error('WORKER_JWT_SECRET not set — cannot mint or verify worker tokens');
  return s;
}

function edgeSecret() {
  const s = process.env.EDGE_JWT_SECRET;
  if (!s) throw new Error('EDGE_JWT_SECRET not set — cannot mint or verify edge tokens');
  return s;
}

// Shared verify core. `algorithms`, `issuer` and `audience` are pinned
// by jsonwebtoken; `pur` is checked here. Nothing about the expected
// shape comes from the token itself.
function verifyWith(token, key, { algorithm, audience, purpose }) {
  if (!token || typeof token !== 'string') throw new Error('jwt must be provided');
  const claims = jwt.verify(token, key, {
    algorithms: [algorithm],
    issuer: ISSUER,
    audience,
  });
  if (!claims || typeof claims !== 'object') throw new Error('invalid token payload');
  if (claims.pur !== purpose) {
    throw new Error(`invalid purpose (expected ${purpose})`);
  }
  return claims;
}

// ── App identity (iframe + capture) ───────────────────────────────────
//
// The user claims are passed through verbatim: `{ id, username,
// usernode_pubkey, locale }` is the documented contract every child app
// reads (src/prompts/app-conventions.md). Authority and environment claims
// are added around them.
function signAppIdentityToken({ appId, user, ttl, agent = false, environment = process.env.USERNODE_ENV === 'staging' ? 'preview' : 'production' }) {
  if (environment !== 'preview' && environment !== 'production') {
    throw new Error('platform-jwt: invalid app identity environment');
  }
  if (!user || typeof user.id !== 'number') {
    throw new Error('platform-jwt: user.id (number) required');
  }
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      usernode_pubkey: user.usernode_pubkey ?? null,
      locale: user.locale ?? null,
      pur: PUR_IFRAME,
      env: environment,
      // An identity the app-host gate made for a personal access token
      // (services/app-access-tokens.js). It names the member to the app and
      // nothing more: every platform service an app can call with a
      // person's identity (the AI proxy, file storage, the directory)
      // refuses one that carries a scope, so a token never spends a
      // member's allowance or reads on their behalf while they are away.
      ...(agent ? { scope: 'access_token' } : {}),
    },
    // A preview identity is signed with the preview key, so no production
    // app takes it ("Preview identities", above).
    environment === 'preview' ? previewPrivateKey() : iframePrivateKey(),
    {
      algorithm: 'RS256',
      issuer: ISSUER,
      audience: appAudience(appId),
      expiresIn: ttl || IFRAME_TTL,
    }
  );
}

// ── Platform requests about one person's data (#5118) ─────────────────
//
// Carries the person's id and wallet address (the two keys an app's rows
// are found by), never a username: by the time an erasure is sent the
// account is already anonymised. `jti` makes every request distinct.
function signAppUserDataToken({ appId, userId, usernodePubkey = null, purpose }) {
  if (purpose !== PUR_USER_DELETION && purpose !== PUR_USER_EXPORT) {
    throw new Error('platform-jwt: unknown user-data purpose');
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('platform-jwt: userId (positive integer) required');
  }
  return jwt.sign(
    { id: userId, usernode_pubkey: usernodePubkey || null, pur: purpose },
    iframePrivateKey(),
    {
      algorithm: 'RS256',
      issuer: ISSUER,
      audience: appAudience(appId),
      expiresIn: USER_DATA_TTL,
      jwtid: crypto.randomBytes(16).toString('hex'),
    }
  );
}

// Names the app that asks and what it may have, and no person.
function signAppReadToken({ appId, offer, reader }) {
  return jwt.sign({ offer, reader, pur: PUR_APP_READ }, iframePrivateKey(), {
    algorithm: 'RS256', issuer: ISSUER, audience: appAudience(appId), expiresIn: '1m',
    jwtid: crypto.randomBytes(16).toString('hex'),
  });
}

// ── App guest ─────────────────────────────────────────────────────────
//
// `{ guest: true }` and nothing else: no id, no username, nothing that could
// be mistaken for, or used as, a person.
//
// A KEY AND AN ALGORITHM OF ITS OWN, and that is the safety property. The
// ~40 pre-cutover scaffolds still in production verify with
// `jwt.verify(token, pem)` and no options (tests/scaffold-token-compat
// .test.js): no audience, no purpose, and jsonwebtoken's default for an RSA
// key admits every RS* and PS* algorithm. Anything the identity key signs
// would therefore be accepted there as `req.user`, with no id. So a guest
// token is ES256, signed by an elliptic-curve key that key-separation
// derives from EDGE_JWT_SECRET (HKDF, its own label): an RSA verifier refuses
// ES256 outright ("invalid algorithm"), the platform's verifiers pin RS256,
// and only an app that verifies guests on purpose, with the public half it
// is given as USERNODE_GUEST_JWT_PUBLIC_KEY (app-identity-env.js), accepts
// it. Derived rather than stored so every platform replica signs with the
// same key and no new secret has to be deployed; rotating EDGE_JWT_SECRET
// rotates it (apps pick the new public half up on their next deploy, and
// until then treat guests as anonymous: fails closed).
const GUEST_KEY_INFO = 'usernode app guest signing key v1';
let _guestKeys = null;

function guestKeyPair() {
  const secret = edgeSecret();
  const fingerprint = crypto.createHash('sha256').update(secret).digest('hex');
  if (_guestKeys && _guestKeys.fingerprint === fingerprint) return _guestKeys;
  const d = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.from(ISSUER), Buffer.from(GUEST_KEY_INFO), 32));
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  const privateKey = crypto.createPrivateKey({
    key: {
      kty: 'EC', crv: 'P-256',
      d: d.toString('base64url'),
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
  _guestKeys = {
    fingerprint,
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicPem: crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }),
  };
  return _guestKeys;
}

// The public half apps verify guest tokens with, or null where the edge
// secret is not set (a staging clone): no guests there.
function guestPublicKeyPem() {
  try { return guestKeyPair().publicPem; } catch { return null; }
}

function appGuestAudience(appId) {
  return `${appAudience(appId)}:guest`;
}

function signGuestToken({ appId, ttl }) {
  return jwt.sign(
    { guest: true, pur: PUR_GUEST },
    guestKeyPair().privatePem,
    {
      algorithm: 'ES256',
      issuer: ISSUER,
      audience: appGuestAudience(appId),
      expiresIn: ttl || IFRAME_TTL,
    }
  );
}

function verifyGuestToken(token, { appId }) {
  const claims = verifyWith(token, guestKeyPair().publicPem, {
    algorithm: 'ES256',
    audience: appGuestAudience(appId),
    purpose: PUR_GUEST,
  });
  if (claims.guest !== true || claims.id !== undefined || claims.username !== undefined) {
    throw new Error('invalid guest token');
  }
  return claims;
}

// Which identities a caller takes:
//   default        production's: the production key, `env: 'production'`.
//                  A preview's token fails its signature here.
//   allowPreview   production's and previews' (a platform route a preview's
//                  own code calls: the directory, a preview's stored files).
//                  The default in a staging clone, where all are previews'.
//   previewOnly    previews' alone (the gate on a preview's host): the
//                  preview key, never a production identity.
function verifyAppIdentityToken(token, {
  appId,
  allowPreview = process.env.USERNODE_ENV === 'staging',
  previewOnly = false,
}) {
  const opts = {
    algorithm: 'RS256',
    audience: appAudience(appId),
    purpose: PUR_IFRAME,
  };
  // Try each trusted public half. In production that is one key and this is
  // a plain call (two where previews are taken: production's, then the
  // preview key); in a staging clone it is the production parent's preview
  // key then the clone's own.
  //
  // The error rethrown is the one from the key whose signature matched, if
  // any did (else the first): that key's complaint is the diagnostic one. A
  // token that is really a wrong-`pur` parent token, or a preview identity
  // for another app, would otherwise be reported as "invalid signature" (the
  // other key's complaint) and send whoever reads the log looking for a key
  // mismatch instead of a claim bug.
  const derived = previewKeyPair()?.publicPem || null;
  const keys = [...new Set([
    ...(previewOnly ? [] : iframeVerifyKeys()),
    ...(previewOnly || allowPreview ? previewVerifyKeys() : []),
  ])];
  const takesPreview = allowPreview || previewOnly;
  let firstErr = null;
  let claimErr = null;
  for (const key of keys) {
    try {
      const claims = verifyWith(token, key, opts);
      // The preview key signs preview identities and nothing else.
      if (key === derived && claims.env !== 'preview') {
        throw new Error('invalid app identity environment');
      }
      if (previewOnly && claims.env === 'production') {
        throw new Error('production identity cannot enter a preview');
      }
      // Preview/capture identities may enter a preview, never production
      // resources. Only the trusted signer can add/remove this claim, and
      // every signer has set it since #5873, so a production consumer refuses
      // an identity without it. A preview still takes one: the in-loop and
      // bench workers sign their own viewer tokens without it
      // (worker/usernode-run-inloop, worker/usernode-bench-capture.js).
      if (claims.env !== undefined && claims.env !== 'preview' && claims.env !== 'production') {
        throw new Error('invalid app identity environment');
      }
      if (claims.env === undefined && !takesPreview) {
        throw new Error('app identity has no environment');
      }
      if (claims.env === 'preview' && !takesPreview) {
        throw new Error('preview identity cannot access production resources');
      }
      return claims;
    } catch (err) {
      if (!firstErr) firstErr = err;
      if (!claimErr && !(err && err.message === 'invalid signature')) claimErr = err;
    }
  }
  throw claimErr || firstErr;
}

// ── Worker → platform internal API ────────────────────────────────────
//
// `scope` is kept alongside `pur` because app-llm-auth /
// app-storage-auth still use "has a scope claim" as a belt-and-braces
// rejection of infrastructure tokens presented as user tokens.
function signWorkerPurpose({ sessionId, purpose }) {
  if (typeof sessionId === 'undefined' || sessionId === null) {
    throw new Error('platform-jwt: sessionId required');
  }
  const payload = { session_id: sessionId, scope: purpose, pur: purpose };
  return jwt.sign(payload, workerSecret(), {
    algorithm: 'HS256',
    issuer: ISSUER,
    audience: AUD_WORKER,
    expiresIn: WORKER_TTL,
  });
}

function signShotsToken({ sessionId, runId }) {
  if (!/^[0-9a-f]{32}$/.test(String(runId || ''))) {
    throw new Error('platform-jwt: shots runId required');
  }
  if (typeof sessionId === 'undefined' || sessionId === null) {
    throw new Error('platform-jwt: sessionId required');
  }
  return jwt.sign({
    session_id: sessionId,
    shots_run_id: runId,
    scope: PUR_SHOTS,
    pur: PUR_SHOTS,
  }, workerSecret(), {
    algorithm: 'HS256', issuer: ISSUER, audience: AUD_WORKER, expiresIn: '20m',
  });
}

function verifyShotsToken(token) {
  const claims = verifyWorkerPurpose(token, PUR_SHOTS);
  if (!/^[0-9a-f]{32}$/.test(String(claims.shots_run_id || ''))) {
    throw new Error('invalid shots run scope');
  }
  return claims;
}

function signWorkerToken({ sessionId, prodDebug = false }) {
  const token = signWorkerPurpose({ sessionId, purpose: PUR_WORKER });
  if (prodDebug) {
    // Re-sign with the prodDebug flag (worker:session + prod_debug).
    if (typeof sessionId === 'undefined' || sessionId === null) {
      throw new Error('platform-jwt: sessionId required');
    }
    return jwt.sign({ session_id: sessionId, scope: PUR_WORKER, pur: PUR_WORKER, prod_debug: true }, workerSecret(), {
      algorithm: 'HS256', issuer: ISSUER, audience: AUD_WORKER, expiresIn: WORKER_TTL,
    });
  }
  return token;
}

function verifyWorkerPurpose(token, purpose) {
  const claims = verifyWith(token, workerSecret(), {
    algorithm: 'HS256',
    audience: AUD_WORKER,
    purpose,
  });
  if (!claims || claims.scope !== purpose || typeof claims.session_id === 'undefined') {
    throw new Error('invalid worker scope');
  }
  return claims;
}

function verifyWorkerToken(token) {
  return verifyWorkerPurpose(token, PUR_WORKER);
}

function signVisibleChangesToken({ sessionId }) {
  return signWorkerPurpose({ sessionId, purpose: PUR_VISIBLE_CHANGES });
}
function verifyVisibleChangesToken(token) {
  return verifyWorkerPurpose(token, PUR_VISIBLE_CHANGES);
}

function signIssuesReadToken({ sessionId }) {
  return signWorkerPurpose({ sessionId, purpose: PUR_ISSUES_READ });
}
function verifyIssuesReadToken(token) {
  return verifyWorkerPurpose(token, PUR_ISSUES_READ);
}
function signAnthropicProxyToken({ sessionId }) {
  return signWorkerPurpose({ sessionId, purpose: PUR_ANTHROPIC_PROXY });
}
function verifyAnthropicProxyToken(token) {
  return verifyWorkerPurpose(token, PUR_ANTHROPIC_PROXY);
}
function signProdDebugToken({ sessionId }) {
  if (typeof sessionId === 'undefined' || sessionId === null) {
    throw new Error('platform-jwt: sessionId required');
  }
  return jwt.sign({
    session_id: sessionId,
    scope: PUR_PROD_DEBUG,
    pur: PUR_PROD_DEBUG,
    prod_debug: true,
  }, workerSecret(), {
    algorithm: 'HS256', issuer: ISSUER, audience: AUD_WORKER, expiresIn: WORKER_TTL,
  });
}
function verifyProdDebugToken(token) {
  return verifyWorkerPurpose(token, PUR_PROD_DEBUG);
}

function signProjectSourceToken(claims, expiresIn) {
  return jwt.sign({ ...claims, pur: PUR_PROJECT_SOURCE }, workerSecret(), {
    algorithm: 'HS256', issuer: ISSUER, audience: AUD_PROJECT_SOURCE, expiresIn,
  });
}

function verifyProjectSourceToken(token) {
  return verifyWith(token, workerSecret(), {
    algorithm: 'HS256', audience: AUD_PROJECT_SOURCE, purpose: PUR_PROJECT_SOURCE,
  });
}

// ── Private-app edge gate ─────────────────────────────────────────────
//
// The edge purposes share EDGE_JWT_SECRET; the `pur` check is what keeps a
// one-minute code from being replayed as a 12h access cookie.
//
// `sid` names the platform session the code was minted from (a SHA-256 of
// its token, never the token): the cookie it becomes is only good while
// that session is, so signing out of Homeroom signs out of every app host.
// `jti` is what makes the code single-use: the gate records it the first
// time it is redeemed and refuses it after that. `state` binds it to the
// browser that started the hop (the SHA-256 of the state cookie the gate
// set there): the gate trades it only in that browser.
function signEdgeGrant({ uid, appId, host, sid = null, state = null, jti = null }) {
  const payload = { uid, appId, host, pur: PUR_EDGE_GRANT };
  if (sid) payload.sid = sid;
  if (state) payload.state = state;
  return jwt.sign(payload, edgeSecret(), {
    algorithm: 'HS256',
    issuer: ISSUER,
    audience: AUD_EDGE,
    expiresIn: EDGE_GRANT_TTL_S,
    jwtid: jti || crypto.randomBytes(16).toString('hex'),
  });
}

function verifyEdgeGrant(token) {
  return verifyWith(token, edgeSecret(), {
    algorithm: 'HS256',
    audience: AUD_EDGE,
    purpose: PUR_EDGE_GRANT,
  });
}

function signEdgeCookie({ uid, appId, host, sid = null, storageAccess = false }) {
  const payload = { uid, appId, host, pur: PUR_EDGE_COOKIE };
  if (sid) payload.sid = sid;
  if (storageAccess) payload.storageAccess = true;
  return jwt.sign(payload, edgeSecret(), {
    algorithm: 'HS256',
    issuer: ISSUER,
    audience: AUD_EDGE,
    expiresIn: EDGE_COOKIE_TTL_S,
  });
}

function verifyEdgeCookie(token) {
  return verifyWith(token, edgeSecret(), {
    algorithm: 'HS256',
    audience: AUD_EDGE,
    purpose: PUR_EDGE_COOKIE,
  });
}

function signEdgeAnon({ host }) {
  return jwt.sign({ host, pur: PUR_EDGE_ANON }, edgeSecret(), {
    algorithm: 'HS256',
    issuer: ISSUER,
    audience: AUD_EDGE,
    expiresIn: EDGE_ANON_TTL_S,
  });
}

function verifyEdgeAnon(token) {
  return verifyWith(token, edgeSecret(), {
    algorithm: 'HS256',
    audience: AUD_EDGE,
    purpose: PUR_EDGE_ANON,
  });
}

// `linkId` is the app_public_links row it came through, read again on every
// request, so turning a link off closes it for whoever already followed it.
// `look`: a member seeing what a visitor sees, with no link at all.
function signEdgeLink({ host, appId, linkId = null, look = false }) {
  return jwt.sign({ host, appId, linkId, ...(look ? { look: true } : {}), pur: PUR_EDGE_LINK }, edgeSecret(), {
    algorithm: 'HS256', issuer: ISSUER, audience: AUD_EDGE, expiresIn: EDGE_LINK_TTL_S,
  });
}

function verifyEdgeLink(token) {
  return verifyWith(token, edgeSecret(), { algorithm: 'HS256', audience: AUD_EDGE, purpose: PUR_EDGE_LINK });
}

function signEdgeVisitor({ host, appId, linkId = null, look = false }) {
  return jwt.sign({ host, appId, linkId, ...(look ? { look: true } : {}), pur: PUR_EDGE_VISITOR }, edgeSecret(), {
    algorithm: 'HS256', issuer: ISSUER, audience: AUD_EDGE, expiresIn: look ? EDGE_LOOK_TTL_S : EDGE_VISITOR_TTL_S,
  });
}

function verifyEdgeVisitor(token) {
  return verifyWith(token, edgeSecret(), { algorithm: 'HS256', audience: AUD_EDGE, purpose: PUR_EDGE_VISITOR });
}

// Non-throwing wrapper for call sites that branch on validity rather
// than reporting an error (the edge gate falls through to the next
// credential instead of 401-ing).
function orNull(fn) {
  try { return fn(); } catch { return null; }
}

// ── Staging self-signing ──────────────────────────────────────────────
//
// The platform runs inside its own staging clone, and that clone is
// injected NO platform keys — deliberately: a preview built from
// unreviewed branch code must never hold production's signing key. But
// the clone is also a PARENT SHELL: it renders app views, and each one
// fetches /api/iframe-token for the embedded child. With no
// IFRAME_JWT_PRIVATE_KEY, signAppIdentityToken() throws, the endpoint
// answers its structured 503, and every app view logs a console error —
// which fails the console-error baseline check on every route that frames
// an app, even though the preview itself works.
//
// So a staging clone MINTS ITS OWN KEYPAIR at boot. The pair is:
//
//   ephemeral   — generated per process, never persisted, never in .env.
//                 A restart invalidates outstanding tokens; they are
//                 15m-1h TTL and the shell refreshes on demand, so the
//                 cost is one refresh, not a broken session.
//   self-consistent — the clone is both signer and verifier (its own
//                 middleware/auth.js verifies against
//                 IFRAME_JWT_PUBLIC_KEY for SELF_APP_ID), so both halves
//                 must come from the same generation. They do: both env
//                 vars are set together, here, or neither is.
//   confined    — it can only ever authenticate against THIS clone.
//                 Production verifies with production's public key, so a
//                 token minted here is refused everywhere that matters.
//
// WHY THIS IS NOT A SHIM, and not a USERNODE_ENV feature gate. The code
// path is byte-identical to production: the same signAppIdentityToken /
// verifyAppIdentityToken, the same RS256 pin, the same issuer, the same
// per-app audience, the same `pur` claim. Only the ORIGIN of the key
// material differs — which is the sanctioned "swap the data behind the
// path" use of USERNODE_ENV, not a swap of the path itself. There is no
// second verify branch to keep in sync and no weaker token shape: a
// forged HS256 token, a wrong audience or a wrong issuer is refused here
// exactly as it is in production.
//
// GATED ON THE PRIVATE KEY ALONE, and that is the whole bug in the first
// attempt at this fix. A staging clone DOES receive IFRAME_JWT_PUBLIC_KEY:
// services/app-identity-env.js injects it into every container, including
// the clone, precisely so the clone can verify the production parent's
// token. Bailing out when "either half is set" therefore never generated
// anything, the signer kept throwing, and the 503 survived the fix.
//
// The pair lives in MODULE STATE, not process.env, for two reasons:
//   - config.load() runs assertIframeKeyPair() whenever BOTH env halves are
//     present. Writing an ephemeral private key next to production's
//     injected public key would make that probe fail on a mismatched pair
//     and hard-exit — the preview would not boot at all.
//   - IFRAME_JWT_PUBLIC_KEY must keep its injected value so parent-issued
//     tokens still verify (see iframeVerifyKeys()). Overwriting it would
//     break the session handoff that gets the checks runner into the
//     preview in the first place, failing every check harder.
//
// Two independent locks keep this out of production:
//   1. it throws unless USERNODE_ENV === 'staging';
//   2. config.load() only calls it on the staging branch, and production
//      cannot boot without a real private key anyway (REQUIRED_PROD).
// An injected private key is never clobbered — an operator who DOES give a
// preview a real signing key keeps it.
function generateStagingIframeKeyPair() {
  if (process.env.USERNODE_ENV !== 'staging') {
    throw new Error('platform-jwt: refusing to self-sign outside staging');
  }
  if (process.env.IFRAME_JWT_PRIVATE_KEY) {
    return { generated: false, bits: 0 };
  }
  if (_stagingSigningPair) {
    // Idempotent: a second call must not rotate the key out from under
    // tokens already minted in this process.
    return { generated: false, bits: 0, alreadyGenerated: true };
  }
  const modulusLength = 2048;
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  _stagingSigningPair = { privateKey, publicKey };

  // Prove the generated pair actually round-trips before declaring success,
  // the same property assertIframeKeyPair() guarantees for an injected pair.
  // A clone that reports "self-signed ok" and then mints unverifiable
  // tokens would be worse than one that plainly 503s.
  try {
    const probe = signAppIdentityToken({
      appId: 1,
      user: { id: 1, username: '__staging_probe__', usernode_pubkey: null, locale: null },
      ttl: '1m',
    });
    verifyWith(probe, publicKey, {
      algorithm: 'RS256',
      audience: appAudience(1),
      purpose: PUR_IFRAME,
    });
  } catch (err) {
    _stagingSigningPair = null;
    throw new Error(`self-signed pair failed its probe: ${err.message}`);
  }
  return { generated: true, bits: modulusLength };
}

// Test seam: drop the self-generated pair so a suite can assert the
// pre-generation state.
function _resetStagingSigningPair() {
  _stagingSigningPair = null;
}

// ── Boot validation ───────────────────────────────────────────────────
//
// A mismatched RSA pair breaks every app login silently — the platform
// happily mints tokens no container can verify. Catch it at boot by
// round-tripping a probe token through both halves, and refuse an
// undersized modulus while we're here. Throws with an operator-readable
// message; config.load() turns that into a hard exit.
function assertIframeKeyPair() {
  const priv = crypto.createPrivateKey(iframePrivateKey());
  if (priv.asymmetricKeyType !== 'rsa') {
    throw new Error(`IFRAME_JWT_PRIVATE_KEY must be an RSA key (got ${priv.asymmetricKeyType})`);
  }
  const bits = priv.asymmetricKeyDetails?.modulusLength || 0;
  if (bits < 2048) {
    throw new Error(`IFRAME_JWT_PRIVATE_KEY modulus is ${bits} bits — 2048 minimum`);
  }
  const pub = crypto.createPublicKey(iframePublicKey());
  if (pub.asymmetricKeyType !== 'rsa') {
    throw new Error(`IFRAME_JWT_PUBLIC_KEY must be an RSA key (got ${pub.asymmetricKeyType})`);
  }
  const probe = signAppIdentityToken({
    appId: 1,
    user: { id: 1, username: '__boot_probe__', usernode_pubkey: null, locale: null },
    ttl: '1m',
  });
  verifyAppIdentityToken(probe, { appId: 1 });
  // The preview pair, derived here once so no request waits on it: it must
  // round-trip, be a key of its own, and be refused where production's
  // identities are taken.
  const previewPair = previewKeyPair();
  if (previewPair.publicPem.trim() === pub.export({ type: 'spki', format: 'pem' }).toString().trim()) {
    throw new Error('the preview identity key is the production key');
  }
  const previewProbe = signAppIdentityToken({
    appId: 1,
    user: { id: 1, username: '__boot_probe__', usernode_pubkey: null, locale: null },
    ttl: '1m',
    environment: 'preview',
  });
  verifyAppIdentityToken(previewProbe, { appId: 1, previewOnly: true });
  if (orNull(() => verifyAppIdentityToken(previewProbe, { appId: 1, allowPreview: false }))) {
    throw new Error('a preview identity verifies as a production one');
  }
  return { bits };
}

module.exports = {
  ISSUER,
  AUD_WORKER,
  AUD_EDGE,
  PUR_IFRAME,
  PUR_GUEST,
  PUR_WORKER,
  PUR_VISIBLE_CHANGES,
  PUR_USER_DELETION,
  PUR_USER_EXPORT,
  PUR_ISSUES_READ,
  PUR_ANTHROPIC_PROXY,
  PUR_PROD_DEBUG,
  PUR_SHOTS,
  PUR_EDGE_GRANT,
  PUR_EDGE_COOKIE,
  PUR_EDGE_ANON,
  IFRAME_TTL,
  CAPTURE_TTL,
  WORKER_TTL,
  WORKER_TTL_S,
  EDGE_GRANT_TTL_S,
  EDGE_COOKIE_TTL_S,
  EDGE_ANON_TTL_S,
  EDGE_VISITOR_TTL_S,
  EDGE_LOOK_TTL_S,
  signEdgeLink,
  verifyEdgeLink,
  signEdgeVisitor,
  verifyEdgeVisitor,
  appAudience,
  appGuestAudience,
  signAppIdentityToken,
  signAppUserDataToken,
  signAppReadToken,
  PUR_APP_READ,
  verifyAppIdentityToken,
  signGuestToken,
  verifyGuestToken,
  guestPublicKeyPem,
  signingPublicKeyPem,
  previewPublicKeyPem,
  signWorkerToken,
  verifyWorkerToken,
  signProjectSourceToken,
  verifyProjectSourceToken,
  signVisibleChangesToken,
  verifyVisibleChangesToken,
  signWorkerPurpose,
  verifyWorkerPurpose,
  signIssuesReadToken,
  verifyIssuesReadToken,
  signAnthropicProxyToken,
  verifyAnthropicProxyToken,
  signProdDebugToken,
  verifyProdDebugToken,
  signShotsToken,
  verifyShotsToken,
  signEdgeGrant,
  verifyEdgeGrant,
  signEdgeCookie,
  verifyEdgeCookie,
  signEdgeAnon,
  verifyEdgeAnon,
  orNull,
  assertIframeKeyPair,
  generateStagingIframeKeyPair,
  iframeVerifyKeys,
  _resetStagingSigningPair,
  // Test seam: the pure derivation, to show it gives one key per identity key.
  _derivePreviewPair: derivePreviewPair,
};
