'use strict';

// The pass the platform signs for the shared frontend server (framework v2,
// step 2: app-reviews/STEP2-FRONTEND-DESIGN.md A1), and how that server
// checks it. The same scheme as the Wasm runners' X-Usernode-Pass
// (services/wasm-previews.js signPass): base64url of the JSON claims, a dot,
// and an Ed25519 signature of that text. Its own key, never a Wasm pass key:
// a frontend pass opens files and nothing else, and a Wasm pass must never
// open files. The platform holds the private half (FRONTEND_PASS_KEY); the
// frontend server only the public one (FRONTEND_PASS_PUBLIC_KEY, the raw 32
// bytes in base64, as runners are given theirs).
//
// Claims: { v: 1, aud: 'frontend', app, rel, exp }. `rel` is the app's
// frontend list's hash (framework2/frontend-store.js): the pass names the
// release, not a file, since the gate caches a decision per host and the
// platform never sees each path. It lives TTL_S seconds, longer than the
// gate's 5 s decision cache.
//
// Dependency-free, for the frontend server.

const crypto = require('node:crypto');

const PASS_VERSION = 1;
const AUD = 'frontend';
const TTL_S = 60;
// Clocks of the platform and the frontend server may differ by this much.
const SKEW_S = 5;
const HASH_RE = /^[0-9a-f]{64}$/;

function keyFromPem(value, name) {
  const pem = String(value || '');
  if (!pem) throw new Error(`${name} is not set`);
  const key = crypto.createPrivateKey(pem.includes('BEGIN') ? pem : Buffer.from(pem, 'base64').toString('utf8'));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${name} must be an Ed25519 key`);
  return key;
}

let signingKey = null;
function passKey(env = process.env) {
  if (!signingKey) signingKey = keyFromPem(env.FRONTEND_PASS_KEY, 'FRONTEND_PASS_KEY');
  return signingKey;
}

/** The raw 32-byte public half of a private key, base64. */
function rawPublic(privateKey) {
  const der = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32).toString('base64');
}

/** The public half of FRONTEND_PASS_KEY: what the frontend server is given. */
function passPublicKey(env = process.env) {
  return rawPublic(passKey(env));
}

/** A public key object from the raw 32 bytes in base64. */
function publicKeyFromRaw(raw) {
  const bytes = Buffer.from(String(raw || ''), 'base64');
  if (bytes.length !== 32) throw new Error('A frontend pass public key is 32 bytes, in base64');
  // SPKI prefix for an Ed25519 key (RFC 8410).
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return crypto.createPublicKey({ key: Buffer.concat([prefix, bytes]), format: 'der', type: 'spki' });
}

/** A pass for one app's frontend release, signed with `key` (FRONTEND_PASS_KEY by default). */
function signPass({ appId, release }, { now = Date.now(), key = null } = {}) {
  const app = Number(appId);
  if (!Number.isSafeInteger(app) || app <= 0) throw new Error('A frontend pass names its app');
  if (!HASH_RE.test(String(release || ''))) throw new Error('A frontend pass names its release by its frontend hash');
  const claims = { v: PASS_VERSION, aud: AUD, app, rel: release, exp: Math.floor(now / 1000) + TTL_S };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.sign(null, Buffer.from(body), key || passKey()).toString('base64url');
  return `${body}.${sig}`;
}

/**
 * The claims of a valid pass ({ app, rel, exp }), or { error } saying why it
 * is refused: missing, malformed, badly signed, for another audience or
 * version, expired, or living longer than a pass ever does.
 */
function verifyPass(token, publicKey, { now = Date.now() } = {}) {
  if (typeof token !== 'string' || !token) return { error: 'no pass' };
  if (token.length > 1024) return { error: 'malformed pass' };
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return { error: 'malformed pass' };
  const body = token.slice(0, dot);
  let sig;
  try { sig = Buffer.from(token.slice(dot + 1), 'base64url'); } catch { return { error: 'malformed pass' }; }
  if (sig.length !== 64) return { error: 'malformed pass' };
  let good = false;
  try { good = crypto.verify(null, Buffer.from(body), publicKey, sig); } catch { good = false; }
  if (!good) return { error: 'bad signature' };
  let claims;
  try { claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return { error: 'malformed pass' }; }
  if (!claims || typeof claims !== 'object') return { error: 'malformed pass' };
  if (claims.v !== PASS_VERSION) return { error: 'unknown pass version' };
  if (claims.aud !== AUD) return { error: 'not a frontend pass' };
  if (!Number.isSafeInteger(claims.app) || claims.app <= 0) return { error: 'malformed pass' };
  if (!HASH_RE.test(String(claims.rel || ''))) return { error: 'malformed pass' };
  if (!Number.isSafeInteger(claims.exp)) return { error: 'malformed pass' };
  const nowS = Math.floor(now / 1000);
  if (claims.exp <= nowS - SKEW_S) return { error: 'expired pass' };
  if (claims.exp > nowS + TTL_S + SKEW_S) return { error: 'pass lives too long' };
  return { app: claims.app, rel: claims.rel, exp: claims.exp };
}

function _resetForTest() { signingKey = null; }

module.exports = {
  PASS_VERSION, AUD, TTL_S, SKEW_S,
  signPass, verifyPass, passPublicKey, publicKeyFromRaw, rawPublic, _resetForTest,
};
