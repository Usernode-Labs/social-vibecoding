// The pass's new scopes and fields for apps on the new framework (app
// framework v2 step 2, app-reviews/STEP2-BUILD-CONTRACT.md section 2), as the
// previews (services/wasm-previews.js) and production
// (services/wasm-production.js) sign them, with today's `req` and `setup`
// passes held byte for byte; and a release's declarations served by hash to
// the runners and the table service (routes/wasm-internal.js,
// GET /internal/declarations/<hash>), behind the module fetch's guard.
//
// Run with: node --test tests/wasm-pass-scopes.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const previews = require('../src/services/wasm-previews');
const production = require('../src/services/wasm-production');
const declarations = require('../src/framework2/declarations');
const NORMALIZED = require('./fixtures/declarations/normalized-grocery.json');

const prodKey = crypto.generateKeyPairSync('ed25519');
const previewKey = crypto.generateKeyPairSync('ed25519');
const pem = (pair) => pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const ENV = {
  WASM_PROD_PASS_KEY: pem(prodKey), WASM_PASS_KEY: pem(previewKey), WASM_RUNNER_TOKEN: 't'.repeat(40), USERNODE_ENV: undefined,
};

async function withEnv(vars, fn) {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  production._resetForTest();
  previews._resetForTest();
  try { return await fn(); } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    production._resetForTest();
    previews._resetForTest();
  }
}

const TWIN = 'app_grocery_staging_s101_abc123_w';
const PROD = 'app_grocery';
const MOD = 'a'.repeat(64);
const DECL = declarations.declarationsHash(NORMALIZED);
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const EXP = NOW / 1000;
const bodyOf = (pass) => Buffer.from(pass.split('.')[0], 'base64url').toString();
const claimsOf = (pass) => JSON.parse(bodyOf(pass));
const verifies = (pass, pair) => {
  const [body, sig] = pass.split('.');
  return crypto.verify(null, Buffer.from(body), pair.publicKey, Buffer.from(sig, 'base64url'));
};

test("today's req and setup passes are the same bytes, in the same order, on both sides", () => withEnv(ENV, () => {
  const env = { USERNODE_APP_NAME: 'Grocery List', USERNODE_APP_SLUG: 'grocery' };
  assert.equal(bodyOf(previews.signPass({ appId: 7, sessionId: 101, moduleHash: MOD, db: TWIN, userId: 42 }, { now: NOW })),
    `{"v":1,"app":7,"ses":101,"mod":"${MOD}","db":"${TWIN}","user":42,"scope":"req","exp":${EXP + 300}}`);
  assert.equal(bodyOf(previews.signPass({ appId: 7, sessionId: 101, moduleHash: MOD, db: TWIN, scope: 'setup', env }, { now: NOW })),
    `{"v":1,"app":7,"ses":101,"mod":"${MOD}","db":"${TWIN}","user":null,"scope":"setup","exp":${EXP + 300},"env":${JSON.stringify(env)}}`);
  assert.equal(bodyOf(production.signPass({ appId: 7, moduleHash: MOD, db: PROD, userId: '42', env: {} }, { now: NOW })),
    `{"v":1,"app":7,"ses":0,"mod":"${MOD}","db":"${PROD}","user":42,"scope":"req","exp":${EXP + 300}}`);
  assert.equal(bodyOf(production.signPass({ appId: 7, moduleHash: MOD, db: PROD, scope: 'setup' }, { now: NOW })),
    `{"v":1,"app":7,"ses":0,"mod":"${MOD}","db":"${PROD}","user":null,"scope":"setup","exp":${EXP + 300}}`);
  // They carry none of the new fields, so an old twin's runner reads exactly what it read.
  for (const extra of [{ role: 'member' }, { username: 'jo' }, { declHash: DECL }]) {
    assert.throws(() => previews.signPass({ appId: 7, sessionId: 101, moduleHash: MOD, db: TWIN, ...extra }), /is today's: it carries no username, role or declarations/);
    assert.throws(() => production.signPass({ appId: 7, moduleHash: MOD, db: PROD, scope: 'setup', ...extra }), /is today's/);
  }
}));

test('the new scopes: what each carries, in the contract\'s order, and how long it lives', () => withEnv(ENV, () => {
  const tables = previews.signPass({ appId: 7, sessionId: 101, db: TWIN, userId: 42, username: 'jo', role: 'member', declHash: DECL, scope: 'tables' }, { now: NOW });
  assert.equal(bodyOf(tables),
    `{"v":1,"app":7,"ses":101,"db":"${TWIN}","user":42,"username":"jo","role":"member","decl":"${DECL}","scope":"tables","exp":${EXP + 60}}`);
  assert.ok(verifies(tables, previewKey));
  const fn = production.signPass({ appId: 7, moduleHash: MOD, db: PROD, userId: 42, username: 'jo', role: 'admin', declHash: DECL, scope: 'fn', env: { USERNODE_APP_SLUG: 'grocery' } }, { now: NOW });
  assert.equal(bodyOf(fn),
    `{"v":1,"app":7,"ses":0,"mod":"${MOD}","db":"${PROD}","user":42,"username":"jo","role":"admin","decl":"${DECL}","scope":"fn","exp":${EXP + 300},"env":{"USERNODE_APP_SLUG":"grocery"}}`);
  assert.ok(verifies(fn, prodKey));
  assert.equal(verifies(fn, previewKey), false, "production's key, never the previews'");
  // A guest: no person, no username.
  assert.deepEqual(claimsOf(previews.signPass({ appId: 7, sessionId: 101, db: TWIN, role: 'guest', scope: 'watch' }, { now: NOW })),
    { v: 1, app: 7, ses: 101, db: TWIN, user: null, role: 'guest', scope: 'watch', exp: EXP + 1800 });
  assert.deepEqual(claimsOf(production.signPass({ appId: 7, db: PROD, userId: 42, scope: 'erase' }, { now: NOW })),
    { v: 1, app: 7, ses: 0, db: PROD, user: 42, scope: 'erase', exp: EXP + 300 });
  assert.deepEqual(claimsOf(production.signPass({ appId: 7, db: PROD, declHash: DECL, scope: 'migrate' }, { now: NOW })),
    { v: 1, app: 7, ses: 0, db: PROD, user: null, decl: DECL, scope: 'migrate', exp: EXP + 600 });
  const lifetimes = {};
  for (const scope of ['req', 'setup', 'tables', 'fn', 'watch', 'erase', 'migrate']) {
    const args = {
      appId: 7, db: PROD, scope,
      ...(['req', 'setup', 'fn'].includes(scope) ? { moduleHash: MOD } : {}),
      ...(['tables', 'fn', 'migrate'].includes(scope) ? { declHash: DECL } : {}),
      ...(['tables', 'fn', 'watch'].includes(scope) ? { role: 'guest' } : {}),
    };
    lifetimes[scope] = claimsOf(production.signPass(args, { now: NOW })).exp - EXP;
    assert.equal(claimsOf(previews.signPass({ ...args, sessionId: 101, db: TWIN }, { now: NOW })).exp - EXP, lifetimes[scope], `${scope}: both sides alike`);
  }
  assert.deepEqual(lifetimes, { req: 300, setup: 300, tables: 60, fn: 300, watch: 1800, erase: 300, migrate: 600 });
}));

test('a new pass that does not say what it must, or says what it may not, is never signed', () => withEnv(ENV, () => {
  const sign = (args) => previews.signPass({ appId: 7, sessionId: 101, db: TWIN, ...args }, { now: NOW });
  const base = { scope: 'tables', role: 'member', userId: 42, declHash: DECL };
  sign(base);
  assert.throws(() => sign({ ...base, role: undefined }), /says who is asking: role is one of guest, signed_in, member, admin/);
  assert.throws(() => sign({ ...base, role: 'owner' }), /role is one of/);
  assert.throws(() => sign({ ...base, declHash: undefined }), /names its release's declarations by their SHA-256/);
  assert.throws(() => sign({ ...base, declHash: 'nope' }), /SHA-256/);
  assert.throws(() => sign({ ...base, moduleHash: MOD }), /A tables pass names no module/);
  assert.throws(() => sign({ ...base, userId: null }), /names its person exactly when they are not a guest/);
  assert.throws(() => sign({ ...base, role: 'guest' }), /names its person exactly when they are not a guest/);
  assert.throws(() => sign({ ...base, role: 'guest', userId: null, username: 'jo' }), /A guest's pass has no username/);
  assert.throws(() => sign({ ...base, userId: 'x' }), /names its person by their id/);
  assert.throws(() => sign({ ...base, username: '' }), /username is a string/);
  assert.throws(() => sign({ scope: 'fn', role: 'member', userId: 42, declHash: DECL }), /names its module by its SHA-256/);
  assert.throws(() => sign({ scope: 'migrate', role: 'admin', declHash: DECL }), /A migrate pass carries no role or username/);
  assert.throws(() => sign({ scope: 'migrate' }), /A migrate pass names its release's declarations/);
  assert.throws(() => sign({ scope: 'watch', role: 'member', userId: 42, declHash: 'x' }), /SHA-256/);
  assert.throws(() => sign({ scope: 'delete' }), /Unknown pass scope delete/);
  assert.throws(() => sign({ ...base, db: 'app_grocery' }), /twin database/);
  assert.throws(() => production.signPass({ appId: 7, db: TWIN, ...base }), /production database/);
  assert.throws(() => production.signPass({ appId: 7, db: PROD, scope: 'fn', role: 'member', userId: 42, declHash: DECL }), /module by its SHA-256/);
}));

// ── GET /internal/declarations/<hash> ────────────────────────────────────

const ON = Object.freeze({ wasmPreviews: { mode: 'on' }, appRuntime: 'kubernetes' });

function route(config, pool) {
  const routes = require('../src/routes/wasm-internal')(config, { pool });
  const handler = routes.stack.find((l) => l.route?.path === '/internal/declarations/:sha256').route.stack[0].handle;
  return async (hash, authorization = `Bearer ${'t'.repeat(40)}`) => {
    const out = { status: 200, headers: new Map(), body: null };
    const res = {
      status(c) { out.status = c; return this; }, end() { return this; },
      set(k, v) { out.headers.set(k, v); return this; }, send(b) { out.body = b; return this; },
    };
    await handler({ headers: { authorization }, params: { sha256: hash }, query: {} }, res);
    return out;
  };
}

test("a release's declarations by their hash: the canonical bytes, behind the runners' token", () => withEnv(ENV, async () => {
  const asked = [];
  // As Postgres hands JSONB back: its own key order, never the one stored.
  const reversed = (v) => (Array.isArray(v) ? v.map(reversed)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reversed(v[k])])) : v);
  const stored = reversed(NORMALIZED);
  assert.notEqual(JSON.stringify(stored), JSON.stringify(NORMALIZED));
  const pool = { query: async (sql, params) => { asked.push([sql, params]); return { rows: params[0] === DECL ? [{ declarations: stored }] : [] }; } };
  const get = route(ON, pool);
  const ok = await get(DECL);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.toString('utf8'), declarations.canonicalJson(NORMALIZED));
  assert.equal(crypto.createHash('sha256').update(ok.body).digest('hex'), DECL, 'the reader can check the bytes against the hash it asked for');
  assert.equal(ok.headers.get('x-declarations-sha256'), DECL);
  assert.equal(ok.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(asked, [['SELECT declarations FROM releases WHERE declarations_hash = $1 LIMIT 1', [DECL]]]);
  // Production's runners' token is let in too; nothing else is.
  assert.equal((await get(DECL, `Bearer ${production.runnerToken()}`)).status, 200);
  assert.equal((await get(DECL, `Bearer ${'x'.repeat(40)}`)).status, 401);
  assert.equal((await get(DECL, '')).status, 401);
  assert.equal((await get('b'.repeat(64))).status, 404);
  asked.length = 0;
  assert.equal((await get('NOT-A-HASH')).status, 404);
  assert.deepEqual(asked, [], 'not a hash: no query');
  // Where the runners do not run, the path is not there.
  assert.equal((await route({ ...ON, wasmPreviews: { mode: 'off' } }, pool)(DECL)).status, 404);
}));

test('a stored form that is not its hash is never served under it; a failed read is a 500', () => withEnv(ENV, async () => {
  const wrong = JSON.parse(JSON.stringify(NORMALIZED));
  wrong.tables.items.write = 'owner';
  assert.equal((await route(ON, { query: async () => ({ rows: [{ declarations: wrong }] }) })(DECL)).status, 500);
  assert.equal((await route(ON, { query: async () => { throw new Error('down'); } })(DECL)).status, 500);
}));
