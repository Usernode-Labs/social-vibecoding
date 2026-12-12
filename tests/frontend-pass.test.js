'use strict';

// The frontend server's pass (framework2-platform/frontend-pass.js): the Wasm pass's
// scheme (base64url claims, a dot, an Ed25519 signature) with its own key and
// audience, naming one app and one frontend release, living 60 seconds.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const pass = require('../src/framework2-platform/frontend-pass');

const REL = 'ab'.repeat(32);
const keys = () => crypto.generateKeyPairSync('ed25519');
const pem = (k) => k.export({ format: 'pem', type: 'pkcs8' });

test('the platform signs with FRONTEND_PASS_KEY and the server checks with the raw public half', (t) => {
  const { privateKey } = keys();
  const saved = process.env.FRONTEND_PASS_KEY;
  t.after(() => { if (saved == null) delete process.env.FRONTEND_PASS_KEY; else process.env.FRONTEND_PASS_KEY = saved; pass._resetForTest(); });
  process.env.FRONTEND_PASS_KEY = Buffer.from(pem(privateKey)).toString('base64');
  pass._resetForTest();
  const now = Date.UTC(2026, 11, 9, 12, 0, 0);
  const token = pass.signPass({ appId: 7, release: REL }, { now });
  const raw = pass.passPublicKey();
  assert.equal(Buffer.from(raw, 'base64').length, 32);
  const claims = pass.verifyPass(token, pass.publicKeyFromRaw(raw), { now });
  assert.deepEqual(claims, { app: 7, rel: REL, exp: now / 1000 + pass.TTL_S });
  const [body] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')), { v: 1, aud: 'frontend', app: 7, rel: REL, exp: now / 1000 + 60 });
});

test('a pass is refused when missing, malformed, badly signed, for another audience, expired or too long-lived', () => {
  const { privateKey, publicKey } = keys();
  const other = keys();
  const now = Date.UTC(2026, 11, 9, 12, 0, 0);
  const sign = (claims, key = privateKey) => {
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${body}.${crypto.sign(null, Buffer.from(body), key).toString('base64url')}`;
  };
  const good = { v: 1, aud: 'frontend', app: 7, rel: REL, exp: now / 1000 + 60 };
  const verify = (token, at = now) => pass.verifyPass(token, publicKey, { now: at }).error || 'ok';
  assert.equal(verify(sign(good)), 'ok');
  assert.equal(verify(undefined), 'no pass');
  assert.equal(verify(''), 'no pass');
  assert.equal(verify('abc'), 'malformed pass');
  assert.equal(verify('a.b.c'), 'malformed pass');
  assert.equal(verify(`${sign(good)}x`), 'malformed pass');
  assert.equal(verify(sign(good, other.privateKey)), 'bad signature');
  const [body, sig] = sign(good).split('.');
  const forged = Buffer.from(JSON.stringify({ ...good, app: 8 })).toString('base64url');
  assert.equal(verify(`${forged}.${sig}`), 'bad signature', 'another app under the same signature');
  assert.equal(verify(`${body}.${sig}`), 'ok');
  assert.equal(verify(sign({ ...good, aud: 'wasm' })), 'not a frontend pass');
  assert.equal(verify(sign({ ...good, v: 2 })), 'unknown pass version');
  assert.equal(verify(sign({ ...good, app: '7' })), 'malformed pass');
  assert.equal(verify(sign({ ...good, rel: 'nope' })), 'malformed pass');
  assert.equal(verify(sign(good), now + 66_000), 'expired pass');
  assert.equal(verify(sign(good), now + 64_000), 'ok', 'within the clock skew');
  assert.equal(verify(sign({ ...good, exp: now / 1000 + 3600 })), 'pass lives too long');
  // A Wasm pass, same scheme, is never a frontend pass.
  assert.equal(verify(sign({ v: 1, app: 7, ses: 1, mod: 'x', db: 'd', user: null, scope: 'app', exp: now / 1000 + 30 })), 'not a frontend pass');
});

test('signing refuses a pass that names no app or no release', () => {
  const { privateKey } = keys();
  assert.throws(() => pass.signPass({ appId: 0, release: REL }, { key: privateKey }), /names its app/);
  assert.throws(() => pass.signPass({ appId: 3, release: 'x' }, { key: privateKey }), /frontend hash/);
  assert.throws(() => pass.publicKeyFromRaw('AAAA'), /32 bytes/);
});
