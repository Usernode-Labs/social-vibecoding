// A runner runtime reaching production's Wasm runners
// (app-reviews/wasm-bench/RUNTIME-UPDATES-PLAN.md; src/services/wasm-rolls.js):
// what a runner is sent for its runtime (routes/wasm-internal.js), made
// modules stored and swept (services/wasm-runtime.js), the image
// production's runners are written with (kubernetes.js ensureWasmBackends),
// the check runner, and the roll with stand-ins for the cluster and the
// runner. The switch's side (a switch that meets a roll, the serving-time
// check) is pinned in tests/wasm-production.test.js. The last test runs the
// new SQL against a real PostgreSQL when one is reachable (TEST_DATABASE_URL,
// or a local postgres); without one it is skipped.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');

const rolls = require('../src/services/wasm-rolls');
const production = require('../src/services/wasm-production');
const previews = require('../src/services/wasm-previews');
const runtime = require('../src/services/wasm-runtime');
const kubernetes = require('../src/services/kubernetes');
const incidents = require('../src/services/platform-incidents');
const { BUSY } = require('../src/db/session-locks');

const SHA1 = '1'.repeat(40);
const R_OLD = 'a'.repeat(16);
const R_NEW = 'b'.repeat(16);
const IMG_OLD = `ghcr.io/example/wasm-runner@sha256:${'0'.repeat(64)}`;
const IMG_NEW = `ghcr.io/example/wasm-runner@sha256:${'9'.repeat(64)}`;
const mod = (n) => crypto.createHash('sha256').update(`module ${n}`).digest('hex');
// A module as a runner writes it: a Wasm module whose `usernode.meta`
// custom section says what made it (runtime/wasm/runner/src/modules.rs).
const leb = (n) => {
  const out = [];
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n);
  return Buffer.from(out);
};
const section = (id, payload) => Buffer.concat([Buffer.from([id]), leb(payload.length), payload]);
const custom = (name, payload) => section(0, Buffer.concat([leb(Buffer.byteLength(name)), Buffer.from(name), Buffer.from(payload)]));
const WASM_HEAD = Buffer.from('0061736d01000000', 'hex');
const TYPES = section(1, Buffer.from([1, 0x60, 0, 0]));
const wasmModule = (meta, ...rest) => Buffer.concat([WASM_HEAD, TYPES, custom('usernode.meta', JSON.stringify(meta)), ...rest]);
const madeBytes = (from, rt) => wasmModule({ v: 2, runtime: rt, entry: 'server.js', from, abi: 1, engine: 'e1' });
const builtBytes = (rt, tag = 'built') => wasmModule({ v: 2, runtime: rt, entry: 'server.js', abi: 1, engine: 'e1', tag });
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const prodKey = crypto.generateKeyPairSync('ed25519');
const previewKey = crypto.generateKeyPairSync('ed25519');
const pem = (pair) => pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const ON_ENV = {
  WASM_PROD_PASS_KEY: pem(prodKey), WASM_PROD_DB_SECRET: 'p'.repeat(40), WASM_PROD_PG_HOST: '127.0.0.1',
  WASM_PASS_KEY: pem(previewKey), WASM_DB_SECRET: 's'.repeat(40), WASM_RUNNER_TOKEN: 't'.repeat(40),
  PLATFORM_INTERNAL_URL: 'http://platform.social.svc:3000', IFRAME_JWT_PUBLIC_KEY: 'identity-pem', USERNODE_JWT_PUBLIC_KEY: undefined,
  EDGE_JWT_SECRET: undefined, STAGING_DB_ADMIN_URL: 'postgres://admin@127.0.0.1:5432/postgres',
  WASM_PRODUCTION: undefined, USERNODE_ENV: undefined, STAGING_SESSION_ID: undefined, APP_SLEEP_EXCLUDED_APPS: undefined,
};
const K8S = Object.freeze({
  appGate: 'on', appNamespace: 'social-apps', generatedAppServiceAccount: 'social-generated-app', wasmRuntimeClass: 'kata',
  wasmRunnerImage: IMG_NEW, wasmDataImage: `ghcr.io/example/wasm-data@sha256:${'d'.repeat(64)}`, wasmRunnerReplicas: 2, wasmProdRunnerReplicas: 2,
});
const ON = Object.freeze({
  wasmProduction: { mode: 'on' }, wasmPreviews: { mode: 'on' }, appRuntime: 'kubernetes', kubernetes: K8S, appSleepExcludedApps: {},
});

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

// ── The platform database, as the roll reads and writes it ──────────────

function rollDb() {
  const apps = new Map();
  const wasm = new Map();
  const modules = new Map(); // sha → { runtime }
  const made = new Map(); // `${from}:${runtime}` → made sha
  const checks = new Map(); // `${from}:${runtime}` → { check, reason }
  const db = { apps, wasm, modules, made, checks, state: null, statements: [] };
  db.addApp = (id, row = {}) => {
    apps.set(id, { slug: `app${id}`, name: `App ${id}`, llm_proxy_token: null, storage_api_token: null, groups_api_token: null });
    wasm.set(id, { app_id: id, runtime: 'wasm', module: mod(id), previous_module: null, sha: SHA1, generation: 1, ...row });
    modules.set(wasm.get(id).module, { runtime: R_OLD });
  };
  const ready = (m, rt) => Boolean(m) && (modules.get(m)?.runtime === rt || made.has(`${m}:${rt}`));
  db.pool = {
    async query(sql, params = []) {
      const text = sql.replace(/\s+/g, ' ').trim();
      db.statements.push(text.slice(0, 60));
      const s = db.state;
      if (text.startsWith('SELECT ready_image, ready_runtime, ready_at')) return { rows: s ? [{ ...s }] : [] };
      if (text.startsWith('INSERT INTO wasm_production_runtime (id, rolling_image, rolling_runtime, rolling_since')) {
        db.state = { ...(s || {}), rolling_image: params[0], rolling_runtime: params[1], rolling_since: new Date(), held_reason: null, held_at: null,
          held_key: null };
        return { rows: [] };
      }
      if (text.startsWith('INSERT INTO wasm_production_runtime (id, ready_image, ready_runtime')) {
        const previous = s && s.ready_runtime !== params[1] ? (s.ready_runtime ?? null) : (s?.previous_runtime ?? null);
        db.state = { ...(s || {}), previous_runtime: previous, ready_image: params[0], ready_runtime: params[1], ready_at: new Date(), held_reason: null, held_at: null,
          held_key: null, stopped_reason: null, stopped_at: null, stopped_image: null, stopped_count: 0 };
        return { rows: [] };
      }
      if (text.startsWith('INSERT INTO wasm_production_runtime (id, ready_image, ready_at')) {
        if (!s?.ready_image) db.state = { ...(s || {}), ready_image: params[0], ready_at: new Date() };
        return { rows: [] };
      }
      if (text.startsWith('INSERT INTO wasm_production_runtime (id, rolling_image, rolling_runtime, held_reason')) {
        db.state = { ...(s || {}), rolling_image: params[0], rolling_runtime: params[1], rolling_since: null, held_reason: params[2], held_key: params[3],
          held_at: new Date(), stopped_reason: null, stopped_at: null, stopped_image: null, stopped_count: 0 };
        return { rows: [] };
      }
      if (text.startsWith('UPDATE wasm_production_runtime SET stopped_count = CASE WHEN stopped_image = $1')) {
        if (!s) return { rows: [] };
        const count = s.stopped_image === params[0] ? (s.stopped_count || 0) + 1 : 1;
        db.state = { ...s, stopped_count: count, stopped_image: params[0], stopped_reason: params[1], stopped_at: new Date() };
        return { rows: [{ stopped_count: count }] };
      }
      if (text.startsWith('UPDATE wasm_production_runtime SET rolling_since = NULL')) {
        if (s?.rolling_since) {
          db.state = { ...s, rolling_since: null, ...(s.held_at ? {} : { rolling_image: null, rolling_runtime: null }) };
        }
        return { rows: [] };
      }
      if (text.startsWith('SELECT w.app_id, w.module, w.previous_module')) {
        const [rt] = params;
        const rows = [...wasm.values()].filter((w) => w.runtime === 'wasm' && w.module).sort((a, b) => a.app_id - b.app_id)
          .map((w) => ({ ...apps.get(w.app_id), ...w, module_ready: ready(w.module, rt), previous_ready: !w.previous_module || ready(w.previous_module, rt) }));
        return { rows };
      }
      if (text.startsWith('SELECT w.app_id, a.slug, x.which, d.runtime, d.check_reason')) {
        const rows = [];
        for (const w of [...wasm.values()].filter((r) => r.runtime === 'wasm').sort((a, b) => a.app_id - b.app_id)) {
          for (const which of ['module', 'previous_module']) {
            for (const rt of [s?.ready_runtime, s?.rolling_runtime].filter(Boolean).sort()) {
              const c = w[which] && checks.get(`${w[which]}:${rt}`);
              if (c?.check === 'inconclusive') rows.push({ app_id: w.app_id, slug: apps.get(w.app_id).slug, which, runtime: rt, check_reason: c.reason });
            }
          }
        }
        return { rows };
      }
      if (text.startsWith('UPDATE wasm_production SET previous_module = NULL')) {
        const w = wasm.get(params[0]);
        if (!w || w.previous_module !== params[1]) return { rows: [], rowCount: 0 };
        w.previous_module = null;
        return { rows: [], rowCount: 1 };
      }
      if (text.startsWith("UPDATE wasm_production w SET runtime = 'node'")) {
        const [id, generation, sha, reason] = params;
        const w = wasm.get(id);
        if (!w || w.generation !== generation) return { rows: [] };
        const was = w.runtime;
        Object.assign(w, { runtime: 'node', tried_sha: sha, tried_generation: generation, error: reason });
        return { rows: [{ was }] };
      }
      throw new Error(`rollDb: unexpected SQL: ${text}`);
    },
  };
  return db;
}

// The roll's outside world: the cluster, the check runner's answers, the
// lock and the incidents, each call recorded.
function world(db, { health = { runtime: R_NEW }, answers = new Map(), running = IMG_OLD } = {}) {
  const calls = [];
  const recorded = [];
  const wakes = [];
  const w = {
    calls, recorded, wakes, answers, running,
    deps: {
      kubernetes: {
        wasmProductionRunnerImage: async () => w.running,
        applyWasmProductionRunner: async (_config, image) => { calls.push(['apply', image]); w.running = image; },
        startWasmCheckRunner: async (_config, { image }) => {
          calls.push(['start', image]);
          if (w.startError) throw new Error(w.startError);
          return { name: 'usernode-wasm-prod-check-abc123', ip: '10.0.0.7', origin: 'http://10.0.0.7:3000', health };
        },
        deleteWasmCheckRunners: async () => { calls.push(['delete']); return 1; },
      },
      locks: { ifSessionLockFree: async (_pool, key, fn) => { calls.push(['lock', key[0]]); return fn(); }, BUSY },
      check: async ({ origin, mod: m, env, app, runtime: rt }) => {
        calls.push(['check', m, rt, app]);
        assert.equal(app, [...db.wasm.values()].find((r) => r.module === m || r.previous_module === m)?.app_id, "asked with the app's id");
        assert.equal(origin, 'http://10.0.0.7:3000', 'made on the check runner');
        assert.equal(env.USERNODE_ENV, 'production', "started with production's environment");
        assert.ok(db.state?.rolling_since, 'only while the roll is marked under way');
        const answer = answers.get(m);
        const got = typeof answer === 'function' ? answer() : answer;
        if (got) return got;
        return { ok: true, sha: sha256(madeBytes(m, rt)), bytes: madeBytes(m, rt), runtime: rt, made: true };
      },
      storeMade: async (_pool, { from, runtime: rt, bytes, appId, check = 'started', checkReason = null }) => {
        calls.push(['store', from, rt, appId, check, checkReason]);
        db.made.set(`${from}:${rt}`, sha256(bytes));
        db.checks.set(`${from}:${rt}`, { check, reason: checkReason });
        return sha256(bytes);
      },
      incidents: { KINDS: incidents.KINDS, record: async (_pool, incident) => { recorded.push(incident); } },
      fallBackDeps: { productionSleep: { askWake: async (_pool, appId) => { wakes.push(appId); return true; } } },
      sleep: async (ms) => { calls.push(['sleep', ms]); },
      now: () => Date.now(),
    },
  };
  return w;
}

const steps = (calls, name) => calls.filter((c) => c[0] === name);

// ── What a runner is sent ─────────────────────────────────────────────

test('a runner of a runtime is sent the module made for it when there is one, else the module itself', async () => {
  const from = mod(1);
  const made = mod(2);
  const used = [];
  const pool = { query: async (sql, params) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.startsWith('SELECT made_sha FROM wasm_made')) {
      assert.deepEqual(params, [from, R_NEW]);
      return { rows: params[1] === R_NEW ? [{ made_sha: made }] : [] };
    }
    if (text === 'UPDATE wasm_modules SET used_at = NOW() WHERE sha256 = $1 RETURNING bytes') {
      used.push(params[0]);
      return { rows: [{ bytes: Buffer.from(`bytes of ${params[0]}`) }] };
    }
    if (text === 'UPDATE wasm_modules SET used_at = NOW() WHERE sha256 = $1') { used.push(params[0]); return { rows: [] }; }
    throw new Error(`unexpected SQL: ${text}`);
  } };
  assert.deepEqual(await runtime.moduleFor(pool, from, R_NEW), { sha: made, bytes: Buffer.from(`bytes of ${made}`) });
  assert.deepEqual(used, [made, from], 'both kept as used: the module it was made from too');
  used.length = 0;
  assert.deepEqual(await runtime.moduleFor(pool, from), { sha: from, bytes: Buffer.from(`bytes of ${from}`) }, 'no runtime: the module itself');
  assert.deepEqual(await runtime.moduleFor(pool, from, 'not-an-id'), { sha: from, bytes: Buffer.from(`bytes of ${from}`) });
  assert.deepEqual(used, [from, from]);
  assert.equal(await runtime.moduleFor(pool, 'nope', R_NEW), null);
});

test('the module route answers which module it sent, for ?runtime= and for the x-wasm-runtime header', () => withEnv(ON_ENV, async () => {
  const real = runtime.moduleFor;
  const asked = [];
  runtime.moduleFor = async (_pool, sha, rt) => { asked.push([sha, rt]); return sha === mod(1) ? { sha: mod(2), bytes: Buffer.from('made') } : null; };
  try {
    const routes = require('../src/routes/wasm-internal')(ON);
    const handler = routes.stack.find((l) => l.route?.path === '/internal/wasm/modules/:sha256').route.stack[0].handle;
    const call = async (req) => {
      const out = { status: 200, headers: new Map(), body: null };
      const res = {
        status(c) { out.status = c; return this; }, end() { return this; },
        set(k, v) { out.headers.set(k, v); return this; }, send(b) { out.body = b; return this; },
      };
      await handler({ query: {}, ...req, headers: { authorization: `Bearer ${'t'.repeat(40)}`, ...(req.headers || {}) } }, res);
      return out;
    };
    const viaQuery = await call({ params: { sha256: mod(1) }, query: { runtime: R_NEW } });
    assert.equal(viaQuery.status, 200);
    assert.equal(viaQuery.headers.get('x-module-sha256'), mod(2));
    assert.deepEqual(viaQuery.body, Buffer.from('made'));
    await call({ params: { sha256: mod(1) }, headers: { 'x-wasm-runtime': R_NEW } });
    assert.equal((await call({ params: { sha256: mod(3) } })).status, 404);
    assert.deepEqual(asked, [[mod(1), R_NEW], [mod(1), R_NEW], [mod(3), null]]);
    assert.equal((await call({ params: { sha256: mod(1) }, headers: { authorization: 'Bearer nope' } })).status, 401);
  } finally {
    runtime.moduleFor = real;
  }
}));

test('a made module is stored with what it was made from and for and how its start went, in one statement; one that already was that runtime names itself; its own meta decides', async () => {
  const seen = [];
  const pool = { query: async (sql, params) => { seen.push([sql.replace(/\s+/g, ' ').trim(), params]); return { rows: [] }; } };
  const from = mod(1);
  const bytes = madeBytes(from, R_NEW);
  assert.equal(await runtime.storeMade(pool, { from, runtime: R_NEW, bytes, appId: 7 }), sha256(bytes));
  assert.equal(seen.length, 1);
  assert.match(seen[0][0], /^WITH m AS \( INSERT INTO wasm_modules \(sha256, bytes, size, app_id, runtime, made_from\)/);
  assert.match(seen[0][0], /INSERT INTO wasm_made \(from_sha, runtime, made_sha, check_result, check_reason\) SELECT \$6, \$5, sha256, \$7, \$8 FROM m ON CONFLICT \(from_sha, runtime\) DO UPDATE SET made_sha = EXCLUDED\.made_sha, check_result = EXCLUDED\.check_result, check_reason = EXCLUDED\.check_reason/);
  assert.deepEqual(seen[0][1], [sha256(bytes), bytes, bytes.length, 7, R_NEW, from, 'started', null]);
  // A start that threw only for want of a database: kept, with why.
  seen.length = 0;
  await runtime.storeMade(pool, { from, runtime: R_NEW, bytes, appId: 7, check: 'inconclusive', checkReason: 'Error: no settings row' });
  assert.deepEqual(seen[0][1].slice(6), ['inconclusive', 'Error: no settings row']);
  seen.length = 0;
  await runtime.storeMade(pool, { from, runtime: R_NEW, bytes, check: 'started', checkReason: 'ignored' });
  assert.deepEqual(seen[0][1].slice(6), ['started', null], 'a reason is kept only for an inconclusive start');
  seen.length = 0;
  const same = builtBytes(R_NEW);
  assert.equal(await runtime.storeMade(pool, { from: sha256(same), runtime: R_NEW, bytes: same, check: 'inconclusive', checkReason: 'no rows' }), sha256(same));
  assert.equal(seen.length, 1);
  assert.match(seen[0][0], /^WITH m AS \(UPDATE wasm_modules SET runtime = \$2 WHERE sha256 = \$1 RETURNING sha256\) INSERT INTO wasm_made \(from_sha, runtime, made_sha, check_result, check_reason\) SELECT sha256, \$2, sha256, \$3, \$4 FROM m/);
  assert.deepEqual(seen[0][1], [sha256(same), R_NEW, 'inconclusive', 'no rows']);
  seen.length = 0;
  await assert.rejects(runtime.storeMade(pool, { from: 'nope', runtime: R_NEW, bytes }), /SHA-256/);
  await assert.rejects(runtime.storeMade(pool, { from, runtime: 'v2', bytes }), /runtime/);
  await assert.rejects(runtime.storeMade(pool, { from, runtime: R_NEW, bytes, check: 'maybe' }), /started or inconclusive/);
  // What the bytes say, never what the caller says: another runtime, another
  // module made from, a version 1 meta, or no module at all is refused.
  await assert.rejects(runtime.storeMade(pool, { from, runtime: R_NEW, bytes: madeBytes(from, R_OLD) }), /meta says runtime a{16}, not b{16}/);
  await assert.rejects(runtime.storeMade(pool, { from, runtime: R_NEW, bytes: madeBytes(mod(9), R_NEW) }), /made from [0-9a-f]{64}, not/);
  await assert.rejects(runtime.storeMade(pool, { from, runtime: R_NEW, bytes: wasmModule({ abi: 1, engine: 'e1', entry: 'server.js' }) }), /says runtime none/);
  await assert.rejects(runtime.storeMade(pool, { from, runtime: R_NEW, bytes: Buffer.from('not a module') }), /says runtime none/);
  assert.deepEqual(seen, [], 'nothing stored');
});

test("a build records the runtime its module's own meta says, never the runner's header", () => withEnv(ON_ENV, async () => {
  const inserted = [];
  const pool = { query: async (sql, params) => { inserted.push([sql.replace(/\s+/g, ' ').trim(), params]); return { rows: [] }; } };
  const realFetch = global.fetch;
  let body = builtBytes(R_NEW);
  // The header says another runtime: it is not read.
  global.fetch = async () => new Response(body, { status: 200, headers: { 'x-wasm-runtime': R_OLD } });
  try {
    const off = { ...ON, wasmPreviews: { mode: 'off' } };
    assert.equal((await runtime.buildModule(off, pool, { app: { id: 7 }, archive: Buffer.from('tar') })).runtime, R_NEW);
    body = wasmModule({ abi: 1, engine: 'e1', entry: 'server.js' });
    assert.equal((await runtime.buildModule(off, pool, { app: { id: 7 }, archive: Buffer.from('tar') })).runtime, null, 'a version 1 module has none');
  } finally { global.fetch = realFetch; }
  assert.deepEqual(inserted.map(([, p]) => p[4]), [R_NEW, null]);
  assert.match(inserted[0][0], /ON CONFLICT \(sha256\) DO UPDATE SET used_at = NOW\(\), runtime = EXCLUDED\.runtime$/,
    'the same bytes always say the same: a later build cannot fill in another');
}));

test("a module's meta is read from its own usernode.meta section", () => {
  const meta = { v: 2, runtime: R_NEW, entry: 'server.js', abi: 1, engine: 'e1' };
  assert.deepEqual(runtime.moduleMeta(wasmModule(meta)), meta);
  assert.equal(runtime.moduleRuntime(wasmModule(meta)), R_NEW);
  // Past other sections, with a long section's two-byte size, the last of the name winning.
  const long = custom('usernode.files', Buffer.alloc(300, 7));
  const twice = Buffer.concat([wasmModule({ v: 2, runtime: R_OLD, entry: 'a.js' }), long, custom('usernode.meta', JSON.stringify(meta))]);
  assert.equal(runtime.moduleRuntime(twice), R_NEW);
  assert.equal(runtime.moduleRuntime(wasmModule({ abi: 1, engine: 'e1', entry: 'server.js' })), null, 'version 1');
  assert.equal(runtime.moduleRuntime(wasmModule({ v: 2, runtime: 'v2', entry: 'x' })), null, 'not a runtime id');
  assert.equal(runtime.moduleRuntime(wasmModule({ v: 3, runtime: R_NEW, entry: 'x' })), null, 'a version this platform does not know');
  assert.equal(runtime.moduleMeta(Buffer.concat([WASM_HEAD, custom('usernode.meta', '{not json')])), null);
  assert.equal(runtime.moduleMeta(Buffer.from('not a module at all')), null);
  assert.equal(runtime.moduleMeta(wasmModule(meta).subarray(0, 30)), null, 'truncated');
  assert.equal(runtime.moduleMeta(Buffer.concat([WASM_HEAD, TYPES])), null, 'no meta');
});

test("a check asks production's runner token for a module made and started once, with the app's id, and trusts only what the module's own meta says", () => withEnv(ON_ENV, async () => {
  const from = mod(1);
  const bytes = madeBytes(from, R_NEW);
  const sent = [];
  const answer = (status, body, headers = {}) => async (url, init) => {
    sent.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return new Response(body, { status, headers });
  };
  const good = { 'x-module-sha256': sha256(bytes), 'x-wasm-runtime': R_NEW, 'x-made-from': from };
  const env = { USERNODE_APP_SLUG: 'grocery', USERNODE_ENV: 'production' };
  const ok = await runtime.checkModule({ origin: 'http://10.0.0.7:3000', mod: from, env, app: 7, runtime: R_NEW, fetchImpl: answer(200, bytes, good) });
  assert.deepEqual({ ...ok, bytes: ok.bytes.toString() },
    { ok: true, sha: sha256(bytes), bytes: bytes.toString(), runtime: R_NEW, made: true, check: 'started', checkReason: null },
    'a runner that sends no x-wasm-check (from before it) started the module');
  assert.deepEqual(sent[0], { url: 'http://10.0.0.7:3000/_wasm/check', auth: `Bearer ${production.runnerToken()}`, body: { mod: from, env, app: 7 } });
  const check = (fetchImpl, rt = R_NEW) => runtime.checkModule({ origin: 'http://x', mod: from, env, runtime: rt, fetchImpl });
  assert.deepEqual(await check(answer(422, JSON.stringify({ reason: 'TypeError: x is not a function\n at server.js:3' }))),
    { ok: false, refused: true, reason: 'TypeError: x is not a function at server.js:3' });
  assert.equal((await check(answer(503, 'busy'))).refused, false);
  assert.equal((await check(async () => { throw new Error('connect ECONNREFUSED'); })).refused, false);
  assert.match((await check(answer(200, bytes, { ...good, 'x-module-sha256': mod(9) }))).reason, /does not match its hash/);
  // The module's meta decides, whatever the headers say.
  const other = madeBytes(mod(9), R_NEW);
  assert.match((await check(answer(200, other, { ...good, 'x-module-sha256': sha256(other) }))).reason, /made from another/);
  const older = madeBytes(from, R_OLD);
  assert.match((await check(answer(200, older, { ...good, 'x-module-sha256': sha256(older) }))).reason, /runtime aaaa/);
  const v1 = wasmModule({ abi: 1, engine: 'e1', entry: 'server.js', from });
  assert.match((await check(answer(200, v1, { ...good, 'x-module-sha256': sha256(v1) }))).reason, /runtime unknown/);
  const noHeaders = await check(answer(200, bytes, { 'x-module-sha256': sha256(bytes) }));
  assert.deepEqual([noHeaders.ok, noHeaders.runtime], [true, R_NEW], 'no x-wasm-runtime or x-made-from needed');
  // The module already was that runtime's: answered as itself.
  const itself = builtBytes(R_NEW);
  const same = await runtime.checkModule({ origin: 'http://x', mod: sha256(itself), env, runtime: R_NEW,
    fetchImpl: answer(200, itself, { 'x-module-sha256': sha256(itself) }) });
  assert.deepEqual([same.ok, same.made], [true, false]);
  assert.equal('app' in sent.at(-1).body, false, 'no app named, none sent');
}));

test('a check says whether the start was conclusive: x-wasm-check started, or inconclusive with x-wasm-check-reason, which still passes', () => withEnv(ON_ENV, async () => {
  const from = mod(1);
  const bytes = madeBytes(from, R_NEW);
  const good = { 'x-module-sha256': sha256(bytes), 'x-wasm-runtime': R_NEW, 'x-made-from': from };
  const check = (headers) => runtime.checkModule({ origin: 'http://x', mod: from, runtime: R_NEW,
    fetchImpl: async () => new Response(bytes, { status: 200, headers: { ...good, ...headers } }) });
  const started = await check({ 'x-wasm-check': 'started' });
  assert.deepEqual([started.ok, started.check, started.checkReason], [true, 'started', null]);
  assert.equal((await check({ 'x-wasm-check': 'started', 'x-wasm-check-reason': 'ignored' })).checkReason, null);
  const unsure = await check({ 'x-wasm-check': 'inconclusive', 'x-wasm-check-reason': '  Error: no rows in settings    at start (server.js:4) ' });
  assert.deepEqual([unsure.ok, unsure.sha, unsure.check, unsure.checkReason],
    [true, sha256(bytes), 'inconclusive', 'Error: no rows in settings at start (server.js:4)']);
  assert.equal((await check({ 'x-wasm-check': 'Inconclusive' })).checkReason, 'no reason given');
  // A word this platform does not know is not taken for a pass.
  const unknown = await check({ 'x-wasm-check': 'skipped' });
  assert.deepEqual([unknown.ok, unknown.refused], [false, false]);
  assert.match(unknown.reason, /does not know \(x-wasm-check: skipped\)/);
}));

test('the sweep keeps a made module while what it was made from is kept and its runtime is ready, the one before, or rolling', async () => {
  const seen = [];
  await runtime.sweepModules({ query: async (sql) => { seen.push(sql.replace(/\s+/g, ' ')); return { rowCount: 0 }; } });
  assert.match(seen[0], /NOT EXISTS \(SELECT 1 FROM wasm_production p WHERE m\.sha256 IN \(p\.module, p\.previous_module\)\)/);
  assert.match(seen[0], /d\.made_sha = m\.sha256 AND d\.runtime IN \(SELECT unnest\(ARRAY\[r\.ready_runtime, r\.previous_runtime, r\.rolling_runtime\]\) FROM wasm_production_runtime r\)/);
  assert.match(seen[0], /EXISTS \(SELECT 1 FROM wasm_production p WHERE d\.from_sha IN \(p\.module, p\.previous_module\)\)/);
});

// ── The image production's runners are written with ──────────────────

function fakeCluster({ deployments = new Map() } = {}) {
  const notFound = () => Object.assign(new Error('not found'), { code: 404 });
  const conflict = () => Object.assign(new Error('the object has been modified'), { code: 409 });
  const kinds = { Secret: new Map(), Service: new Map(), Deployment: deployments, Pod: new Map() };
  // Each write gives the object a new resourceVersion; a replace naming
  // another one is refused, as the API server refuses it.
  const versions = new Map([...deployments.keys()].map((name) => [`Deployment/${name}`, '1']));
  let next = 1;
  const writes = [];
  const store = (kind, verb, body) => {
    kinds[kind].set(body.metadata.name, body);
    versions.set(`${kind}/${body.metadata.name}`, String(++next));
    writes.push([verb, kind, body.metadata.name, body.spec?.template?.spec?.containers?.[0]?.image || null]);
    return body;
  };
  const ready = (kind, body) => {
    const n = body.spec?.replicas ?? 1;
    return { ...body, metadata: { ...body.metadata, generation: 1, resourceVersion: versions.get(`${kind}/${body.metadata.name}`), uid: `u-${body.metadata.name}` },
      status: { observedGeneration: 1, replicas: n, updatedReplicas: n, readyReplicas: n, availableReplicas: n } };
  };
  const api = (kind) => ({
    [`readNamespaced${kind}`]: async ({ name }) => { if (!kinds[kind].has(name)) throw notFound(); return ready(kind, kinds[kind].get(name)); },
    [`createNamespaced${kind}`]: async ({ body }) => {
      if (kinds[kind].has(body.metadata.name)) throw conflict();
      return store(kind, 'create', body);
    },
    [`replaceNamespaced${kind}`]: async ({ body }) => {
      const had = versions.get(`${kind}/${body.metadata.name}`);
      if (body.metadata.resourceVersion && body.metadata.resourceVersion !== had) {
        writes.push(['conflict', kind, body.metadata.name, body.spec?.template?.spec?.containers?.[0]?.image || null]);
        throw conflict();
      }
      return store(kind, 'replace', body);
    },
  });
  return { kinds, writes, clients: { core: { ...api('Secret'), ...api('Service') }, apps: api('Deployment') } };
}

const imageOf = (deployment) => deployment?.spec?.template?.spec?.containers?.[0]?.image;
const runnerDeployment = (image) => {
  const d = kubernetes._wasmManifestsForTest.wasmRunnerManifest({ namespace: 'social-apps', cfg: { ...K8S, wasmRunnerImage: image },
    name: production.RUNNER_NAME, platformUrl: 'http://platform', production: true });
  return d;
};

test("production's runners are written with the image marked ready, never the build's own; the previews' take the build's", (t) => withEnv(ON_ENV, async () => {
  t.after(() => { kubernetes._setClientsForTest(null); kubernetes._resetWasmBackendsForTest(); });
  const ensure = async (db, cluster) => {
    kubernetes._resetWasmBackendsForTest();
    kubernetes._setClientsForTest(cluster.clients);
    return kubernetes.ensureWasmBackends(ON, { pool: db.pool });
  };
  // No image marked yet, and production's runners run one: they keep it.
  let db = rollDb();
  let cluster = fakeCluster({ deployments: new Map([[production.RUNNER_NAME, runnerDeployment(IMG_OLD)]]) });
  assert.equal((await ensure(db, cluster)).productionRunner, production.RUNNER_NAME);
  assert.equal(imageOf(cluster.kinds.Deployment.get(production.RUNNER_NAME)), IMG_OLD);
  assert.equal(imageOf(cluster.kinds.Deployment.get(previews.RUNNER_NAME)), IMG_NEW, "the previews' runners take the build's image");
  assert.equal(db.state, null, 'nothing marked: the roll checks the build\'s image against it');
  // No Deployment either: no app can be on runners that do not exist, so the build's image, marked ready.
  db = rollDb();
  cluster = fakeCluster();
  await ensure(db, cluster);
  assert.equal(imageOf(cluster.kinds.Deployment.get(production.RUNNER_NAME)), IMG_NEW);
  assert.equal(db.state.ready_image, IMG_NEW);
  // An image marked ready: that one, whatever runs now and whatever the build's is.
  db = rollDb();
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  cluster = fakeCluster({ deployments: new Map([[production.RUNNER_NAME, runnerDeployment(`r@sha256:${'7'.repeat(64)}`)]]) });
  await ensure(db, cluster);
  assert.equal(imageOf(cluster.kinds.Deployment.get(production.RUNNER_NAME)), IMG_OLD);
  assert.equal(cluster.kinds.Deployment.has(production.ROOMS_NAME), false, 'no rooms where no new-framework app is served');
  // Its rooms runners are on the same image, never the build's.
  const TABLES_ON = { ...ON, kubernetes: { ...ON.kubernetes, wasmTablesImage: `t@sha256:${'5'.repeat(64)}` } };
  await kubernetes.applyWasmProductionRunner(TABLES_ON, IMG_OLD);
  assert.equal(imageOf(cluster.kinds.Deployment.get(production.ROOMS_NAME)), IMG_OLD);
  // The ready image cannot be read: production's runners are left alone, and the previews' still go on.
  db = rollDb();
  db.pool.query = async () => { throw new Error('database down'); };
  cluster = fakeCluster();
  const applied = await ensure(db, cluster);
  assert.equal(applied.runner, previews.RUNNER_NAME);
  assert.equal(cluster.kinds.Deployment.has(production.RUNNER_NAME), false);
  assert.equal(imageOf(cluster.kinds.Deployment.get(previews.RUNNER_NAME)), IMG_NEW);
}));

// The previews' runners run code nobody has voted on, so their Secret holds
// the preview key's public half, as a preview's container does, and
// production's keeps production's. A runner reads its Secret at start, so
// the previews' pod template names the key it was given: a new key rolls
// the previews' runners and no others.
test("the previews' runners get the preview key and roll when it changes; production's keep production's key and no such mark", (t) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return withEnv({ ...ON_ENV, IFRAME_JWT_PRIVATE_KEY: privateKey, IFRAME_JWT_PUBLIC_KEY: publicKey }, async () => {
    t.after(() => { kubernetes._setClientsForTest(null); kubernetes._resetWasmBackendsForTest(); });
    const platformJwt = require('../src/services/platform-jwt');
    const previewPem = platformJwt.previewPublicKeyPem();
    assert.notEqual(previewPem.trim(), publicKey.trim());
    kubernetes._resetWasmBackendsForTest();
    const cluster = fakeCluster();
    kubernetes._setClientsForTest(cluster.clients);
    await kubernetes.ensureWasmBackends(ON, { pool: rollDb().pool });

    assert.equal(cluster.kinds.Secret.get('usernode-wasm-keys').stringData['identity-pubkey'], previewPem);
    assert.equal(cluster.kinds.Secret.get('usernode-wasm-prod-keys').stringData['identity-pubkey'], publicKey);
    const mark = (name) => cluster.kinds.Deployment.get(name).spec.template.metadata.annotations?.['social.usernode.io/identity-key'];
    assert.equal(mark(previews.RUNNER_NAME), crypto.createHash('sha256').update(previewPem).digest('hex').slice(0, 16));
    assert.equal(mark(production.RUNNER_NAME), undefined, "production's runners never roll for the previews' key");
  });
});

test("a process writing production's runners as a roll writes them never puts the old image back: it reads again and decides again", (t) => withEnv(ON_ENV, async () => {
  t.after(() => { kubernetes._setClientsForTest(null); kubernetes._resetWasmBackendsForTest(); });
  const db = rollDb();
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const cluster = fakeCluster({ deployments: new Map([[production.RUNNER_NAME, runnerDeployment(IMG_OLD)]]) });
  kubernetes._resetWasmBackendsForTest();
  kubernetes._setClientsForTest(cluster.clients);
  // This process reads the ready image (the old one); just then a roll
  // marks the new one ready and writes production's runners with it.
  const read = db.pool.query;
  let rolled = false;
  db.pool.query = async (sql, params) => {
    const out = await read(sql, params);
    if (!rolled && /^\s*SELECT ready_image/.test(sql)) {
      rolled = true;
      db.state = { ...db.state, ready_image: IMG_NEW, ready_runtime: R_NEW, previous_runtime: R_OLD };
      await kubernetes.applyWasmProductionRunner(ON, IMG_NEW);
    }
    return out;
  };
  await kubernetes.ensureWasmBackends(ON, { pool: db.pool });
  const prod = cluster.writes.filter((w) => w[1] === 'Deployment' && w[2] === production.RUNNER_NAME).map((w) => [w[0], w[3]]);
  assert.deepEqual(prod, [['replace', IMG_NEW], ['conflict', IMG_OLD], ['replace', IMG_NEW]],
    "the roll's write, this process's stale one refused, then the ready image decided again");
  assert.equal(imageOf(cluster.kinds.Deployment.get(production.RUNNER_NAME)), IMG_NEW);
}));

// ── The check runner ──────────────────────────────────────────────────

// Whether a selector's matchLabels select a Pod with `labels`.
const selects = (matchLabels, labels) => Object.entries(matchLabels).every(([k, v]) => labels[k] === v);

test("the check runner is a Deployment of one production runner of the image under test, which no Service, gate or other Deployment selects, admitted by their policies", () => withEnv(ON_ENV, () => {
  const { wasmCheckRunnerManifest, wasmServiceManifests } = kubernetes._wasmManifestsForTest;
  const checker = wasmCheckRunnerManifest({ namespace: 'social-apps', cfg: K8S, name: 'usernode-wasm-prod-check-abc123', run: 'abc123', image: IMG_NEW, platformUrl: 'http://platform' });
  const runner = runnerDeployment(IMG_OLD);
  // A Deployment: the platform's role in the apps namespace may make those, and only read Pods.
  assert.deepEqual([checker.apiVersion, checker.kind, checker.metadata.name, checker.spec.replicas, checker.spec.strategy],
    ['apps/v1', 'Deployment', 'usernode-wasm-prod-check-abc123', 1, { type: 'Recreate' }]);
  assert.deepEqual(checker.spec.selector.matchLabels,
    { 'social.usernode.io/runtime-name': 'usernode-wasm-prod-check', 'social.usernode.io/wasm-check-run': 'abc123' });
  const labels = checker.spec.template.metadata.labels;
  assert.deepEqual(labels, {
    'app.kubernetes.io/part-of': runner.spec.template.metadata.labels['app.kubernetes.io/part-of'],
    'app.kubernetes.io/name': production.RUNNER_NAME,
    'app.kubernetes.io/managed-by': 'social-vibecoding-wasm',
    'social.usernode.io/runtime-name': kubernetes.WASM_CHECK_NAME,
    'social.usernode.io/wasm-check-run': 'abc123',
  }, "production's runners' name label (their policies admit it), its own runtime name, and its run");
  assert.deepEqual(checker.metadata.labels, labels, 'the Deployment carries them too: the roll lists check runners by its runtime name');
  assert.ok(selects(checker.spec.selector.matchLabels, labels), 'its selector selects its own Pod');
  assert.equal(kubernetes.WASM_CHECK_NAME, 'usernode-wasm-prod-check');
  assert.throws(() => wasmCheckRunnerManifest({ namespace: 'social-apps', cfg: K8S, name: 'x', run: 'nope', image: IMG_NEW, platformUrl: 'http://platform' }), /six hex/);
  // Production's runners' Deployment selects on their runtime name alone: it
  // neither counts nor adopts the check runner's Pod, and the check runner's
  // Deployment does not select theirs.
  assert.deepEqual(runner.spec.selector.matchLabels, { 'social.usernode.io/runtime-name': production.RUNNER_NAME });
  assert.equal(selects(runner.spec.selector.matchLabels, labels), false);
  assert.equal(selects(checker.spec.selector.matchLabels, runner.spec.template.metadata.labels), false);
  // No Service selects it either: no gate or switch sends it a request.
  for (const service of wasmServiceManifests('social-apps', { production: true })) assert.equal(selects(service.spec.selector, labels), false, service.metadata.name);
  // Production's runners keep one per node by runtime name: the check runner is not counted, and has no such rule.
  const spec = checker.spec.template.spec;
  assert.equal(spec.affinity, undefined);
  assert.equal(selects(runner.spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0].labelSelector.matchLabels, labels), false);
  assert.equal(spec.runtimeClassName, 'kata');
  assert.equal(spec.serviceAccountName, runner.spec.template.spec.serviceAccountName, 'the account the infra policies select on');
  assert.deepEqual([spec.restartPolicy, spec.terminationGracePeriodSeconds], ['Always', 5], 'a Deployment restarts; a restart is a failed start');
  const [c] = spec.containers;
  assert.equal(c.image, IMG_NEW);
  assert.deepEqual(c.resources, runner.spec.template.spec.containers[0].resources);
  assert.deepEqual([c.lifecycle, c.startupProbe, c.livenessProbe], [undefined, undefined, undefined]);
  const env = new Map(c.env.map((e) => [e.name, e]));
  assert.equal(env.get('WASM_PROD_DATA_ADDR').value, '127.0.0.1:9', 'no data service: nothing listens there');
  assert.deepEqual(env.get('WASM_PROD_PASS_PUBKEY').valueFrom.secretKeyRef, { name: 'usernode-wasm-prod-keys', key: 'pass-pubkey' });
  assert.deepEqual(env.get('WASM_RUNNER_TOKEN').valueFrom.secretKeyRef, { name: 'usernode-wasm-prod-keys', key: 'runner-token' });
  assert.equal(env.get('WASM_TEST_HOOKS').value, '0');
  assert.equal(env.get('WASM_MODULE_URL').value, 'http://platform/internal/wasm/modules');
  // The platform chart's policy lets the platform reach it, by the labels it shares with production's runners.
  const policy = fs.readFileSync('deploy/helm/social-vibecoding-platform/templates/networkpolicy.yaml', 'utf8');
  assert.match(policy, /app\.kubernetes\.io\/managed-by: social-vibecoding-wasm\n\s+app\.kubernetes\.io\/name: usernode-wasm-prod-runner/);
  // Nothing of the check runner makes or deletes a Pod.
  const source = fs.readFileSync('src/services/kubernetes.js', 'utf8');
  const part = source.slice(source.indexOf("The roll's check runner (services/wasm-rolls.js)"), source.indexOf("A pool's runners' in-cluster origin"));
  assert.ok(part.includes('createNamespacedDeployment') && part.includes('deleteNamespacedDeployment'));
  assert.doesNotMatch(part, /createNamespacedPod|deleteNamespacedPod|deleteCollectionNamespacedPod/);
}));

test('a check runner is waited for until its health answers; a start that cannot happen says why and leaves nothing', () => withEnv(ON_ENV, async () => {
  const created = [];
  const deleted = [];
  let reads = 0;
  let script = [];
  let deployment = () => ({ status: {} });
  // Only what the platform's role allows: Deployments made, read, listed and
  // deleted; Pods only listed (no createNamespacedPod here: a call would throw).
  kubernetes._setClientsForTest({
    apps: {
      listNamespacedDeployment: async ({ labelSelector }) => {
        assert.equal(labelSelector, 'social.usernode.io/runtime-name=usernode-wasm-prod-check');
        return { items: [{ metadata: { name: 'usernode-wasm-prod-check-old' } }] };
      },
      deleteNamespacedDeployment: async ({ name, propagationPolicy }) => { deleted.push([name, propagationPolicy]); },
      createNamespacedDeployment: async ({ body }) => { created.push(body); return body; },
      readNamespacedDeployment: async () => deployment(),
    },
    core: {
      listNamespacedPod: async ({ labelSelector }) => {
        const run = created.at(-1).spec.selector.matchLabels['social.usernode.io/wasm-check-run'];
        assert.equal(labelSelector, `social.usernode.io/runtime-name=usernode-wasm-prod-check,social.usernode.io/wasm-check-run=${run}`, 'exactly its Pod');
        const pod = script[Math.min(reads++, script.length - 1)];
        return { items: pod ? [pod] : [] };
      },
    },
  });
  const start = (options = {}) => kubernetes.startWasmCheckRunner(ON, { image: IMG_NEW, pollMs: 1, fetchImpl: async () => { throw new Error('not asked'); }, ...options });
  try {
    const pending = { status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: '0/8 nodes are available: 3 Insufficient memory.' }] } };
    const running = { status: { phase: 'Running', podIP: '10.0.0.7', containerStatuses: [{ restartCount: 0, state: { running: {} } }] } };
    // No Pod yet, then one waiting for room, then one starting, then up.
    script = [null, pending, running, running];
    const healths = [new Response('starting', { status: 503 }), new Response(JSON.stringify({ ok: true, runtime: R_NEW }), { status: 200 })];
    const got = await start({ fetchImpl: async (url) => {
      assert.equal(url, 'http://10.0.0.7:3000/health');
      return healths.shift();
    } });
    assert.deepEqual([got.ip, got.origin, got.health.runtime], ['10.0.0.7', 'http://10.0.0.7:3000', R_NEW]);
    assert.match(got.name, /^usernode-wasm-prod-check-[0-9a-f]{6}$/);
    assert.deepEqual([created[0].kind, created[0].metadata.name, created[0].spec.template.spec.containers[0].image], ['Deployment', got.name, IMG_NEW]);
    assert.equal(created[0].spec.selector.matchLabels['social.usernode.io/wasm-check-run'], got.name.slice(-6));
    assert.deepEqual(deleted, [['usernode-wasm-prod-check-old', 'Background']], "an earlier roll's check runner goes first, its Pod with it");
    const failsWith = async (pods, pattern, options) => {
      reads = 0;
      script = pods;
      deleted.length = 0;
      await assert.rejects(start(options), pattern);
      assert.deepEqual(deleted, [['usernode-wasm-prod-check-old', 'Background'], [created.at(-1).metadata.name, 'Background']], 'a start that fails is deleted');
    };
    // No room on the Kata nodes: why, once the wait is over.
    await failsWith([pending], /not ready within 0 s: not placed: 0\/8 nodes are available: 3 Insufficient memory\./, { readyTimeoutMs: 20 });
    // A container that will never start: at once.
    await failsWith([{ status: { phase: 'Pending', containerStatuses: [{ restartCount: 0, state: { waiting: { reason: 'CreateContainerConfigError', message: 'secret "usernode-wasm-prod-keys" not found' } } }] } }],
      /cannot start: CreateContainerConfigError: secret/);
    // A runner that stopped and was restarted by its Deployment: a failed start.
    await failsWith([{ status: { phase: 'Running', podIP: '10.0.0.7', containerStatuses: [{ restartCount: 1, state: { running: {} },
      lastState: { terminated: { reason: 'Error', exitCode: 101, message: 'engine snapshot missing' } } }] } }],
    /stopped and was restarted: Error, exit 101, engine snapshot missing/);
    // A Pod the namespace refused to make: the Deployment says so.
    deployment = () => ({ status: { conditions: [{ type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message: 'pods "usernode-wasm-prod-check-x" is forbidden: exceeded quota' }] } });
    await failsWith([null], /cannot start: pods "usernode-wasm-prod-check-x" is forbidden: exceeded quota/);
    // Deleted while it started (another conductor's roll).
    deployment = () => { throw Object.assign(new Error('not found'), { code: 404 }); };
    await failsWith([null], /deleted while it started/);
    await assert.rejects(kubernetes.startWasmCheckRunner(ON, { image: 'r:latest' }), /immutable digest/);
  } finally {
    kubernetes._setClientsForTest(null);
  }
}));

// ── The roll ──────────────────────────────────────────────────────────

test('a new image of the same runtime is ready at once: nothing is made, and production\'s runners take it', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD, previous_runtime: null };
  const w = world(db, { health: { runtime: R_OLD } });
  assert.deepEqual(await rolls.roll(ON, db.pool, { deps: w.deps }), { ready: '999999999999', runtime: R_OLD, same: true });
  assert.deepEqual(w.calls.map((c) => c[0]), ['lock', 'delete', 'start', 'apply', 'delete']);
  assert.deepEqual([db.state.ready_image, db.state.ready_runtime, db.state.previous_runtime, db.state.rolling_since ?? null], [IMG_NEW, R_OLD, null, null]);
  // Ready already: nothing more (a check runner left behind is deleted), unless its runners run another image.
  w.calls.length = 0;
  assert.deepEqual(await rolls.roll(ON, db.pool, { deps: w.deps }), { ready: '999999999999' });
  assert.deepEqual(w.calls.map((c) => c[0]), ['lock', 'delete']);
  w.running = IMG_OLD;
  assert.deepEqual(await rolls.roll(ON, db.pool, { deps: w.deps }), { ready: '999999999999', rewritten: true });
  assert.deepEqual(steps(w.calls, 'apply'), [['apply', IMG_NEW]]);
}));

test('a new runtime: every switched module and rollback is made again on the check runner, then the image is ready and the runners take it', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7, { previous_module: mod(70) });
  db.addApp(9);
  db.modules.set(mod(70), { runtime: null });
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD, previous_runtime: null };
  const w = world(db);
  // A switch that wrote its row just as the roll began: the next read finds it.
  let once = true;
  w.answers.set(mod(7), () => {
    if (once) { once = false; db.addApp(11); }
    return null;
  });
  const result = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.deepEqual(result, { ready: '999999999999', runtime: R_NEW, switched: 3, made: 4 });
  assert.deepEqual(steps(w.calls, 'check').map((c) => c[1]).sort(), [mod(7), mod(70), mod(9), mod(11)].sort());
  assert.ok(steps(w.calls, 'check').every((c) => c[2] === R_NEW));
  assert.deepEqual(steps(w.calls, 'store').map((c) => c[3]).sort(), [11, 7, 7, 9].sort());
  assert.deepEqual([db.state.ready_image, db.state.ready_runtime, db.state.previous_runtime], [IMG_NEW, R_NEW, R_OLD]);
  assert.deepEqual([db.state.rolling_since, db.state.rolling_image, db.state.held_at], [null, null, null], 'the roll is over');
  const order = w.calls.map((c) => c[0]).filter((s) => s !== 'check' && s !== 'store');
  assert.deepEqual(order, ['lock', 'delete', 'start', 'apply', 'delete']);
  assert.deepEqual([w.recorded, [...db.wasm.values()].map((r) => r.runtime)], [[], ['wasm', 'wasm', 'wasm']]);
  // A module whose own runtime is the new one is not made again.
  w.calls.length = 0;
  db.state.ready_image = IMG_OLD;
  db.state.ready_runtime = R_OLD;
  db.made.clear();
  for (const id of [7, 9, 11]) db.modules.set(mod(id), { runtime: R_NEW });
  db.modules.set(mod(70), { runtime: R_NEW });
  assert.equal((await rolls.roll(ON, db.pool, { deps: w.deps })).made, 0);
  assert.deepEqual(steps(w.calls, 'check'), []);
}));

test('a rollback module that cannot run on the new runtime stops being one; the app stays, and the admins hear of it', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7, { previous_module: mod(70) });
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  w.answers.set(mod(70), { ok: false, refused: true, reason: 'esbuild: Could not resolve "./gone.js"' });
  const result = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.deepEqual(result.rollbacksDropped, [7]);
  assert.equal(result.ready, '999999999999');
  assert.deepEqual([db.wasm.get(7).runtime, db.wasm.get(7).previous_module, db.wasm.get(7).module], ['wasm', null, mod(7)]);
  assert.equal(w.recorded.length, 1);
  assert.equal(w.recorded[0].kind, production.INCIDENT_KIND);
  assert.equal(w.recorded[0].appId, 7);
  assert.equal(w.recorded[0].detail.outcome, 'no_rollback');
  assert.match(w.recorded[0].detail.why, /rollback module cannot be made again or started on the new runner runtime \(b{16}\): esbuild/);
  assert.deepEqual(w.wakes, [], 'no container wakes: the app still serves from Wasm');
}));

test('the one switched app failing holds the roll: its runners keep their image, the admins are told once, and taking the app off the list lets it go on', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  w.answers.set(mod(7), { ok: false, refused: true, reason: 'TypeError: Intl.Segmenter is not a constructor' });
  const result = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.match(result.held, /^1 of 1 switched apps' modules cannot be made again or started on runtime b{16} \(app7: TypeError: Intl\.Segmenter/);
  assert.deepEqual(steps(w.calls, 'apply'), [], "production's runners keep the image they run");
  assert.deepEqual(steps(w.calls, 'delete'), [['delete'], ['delete']], 'before the run, and after the check runner it started');
  assert.deepEqual([db.state.ready_image, db.state.rolling_since, db.state.rolling_image, db.state.rolling_runtime], [IMG_OLD, null, IMG_NEW, R_NEW]);
  assert.ok(db.state.held_at);
  assert.deepEqual([db.wasm.get(7).runtime, w.wakes], ['wasm', []], 'nobody goes back to Node');
  assert.deepEqual(w.recorded.map((i) => [i.kind, i.detail.outcome]), [[incidents.KINDS.WASM_ROLL_HELD, 'held']]);
  assert.equal(require('../src/services/platform-incident-alerts').KIND_THRESHOLDS.get('wasm_roll_held'), 1, 'told at the first one');
  // Held: not tried again before its time...
  w.calls.length = 0;
  assert.equal((await rolls.roll(ON, db.pool, { deps: w.deps })).held, db.state.held_reason);
  assert.deepEqual(steps(w.calls, 'start'), []);
  // ...then tried again, and the same failure is not told twice.
  w.deps.now = () => Date.now() + rolls.HOLD_RETRY_MS + 1000;
  assert.match((await rolls.roll(ON, db.pool, { deps: w.deps })).held, /1 of 1/);
  assert.equal(w.recorded.length, 1);
  w.deps.now = () => Date.now();
  // An admin takes the app off the list: the roll goes on at its next run.
  db.wasm.delete(7);
  w.calls.length = 0;
  const next = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.deepEqual([next.ready, next.runtime, next.switched], ['999999999999', R_NEW, 0]);
  assert.deepEqual([db.state.ready_image, db.state.held_at, db.state.held_reason], [IMG_NEW, null, null]);
}));

test('a start that is inconclusive without a database passes: kept, never fallen back or held for, and listed for the admins', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7);
  db.addApp(9, { previous_module: mod(90) });
  db.modules.set(mod(90), { runtime: R_OLD });
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  // The runner's own answers, read by the real check: app 7's start read
  // its settings and threw on no rows; app 9's module started, and its
  // rollback was checked by a runner from before x-wasm-check.
  const said = new Map([
    [mod(7), { 'x-wasm-check': 'inconclusive', 'x-wasm-check-reason': 'Error: settings row missing (read at start)' }],
    [mod(9), { 'x-wasm-check': 'started' }],
    [mod(90), {}],
  ]);
  w.deps.check = (options) => runtime.checkModule({ ...options, fetchImpl: async (_url, init) => {
    const { mod: m } = JSON.parse(init.body);
    const bytes = madeBytes(m, R_NEW);
    return new Response(bytes, { status: 200, headers: {
      'x-module-sha256': sha256(bytes), 'x-wasm-runtime': R_NEW, 'x-made-from': m, ...said.get(m),
    } });
  } });
  const result = await rolls.roll(ON, db.pool, { deps: w.deps });
  // One of two switched apps inconclusive: had it failed, the roll would
  // have been held (or app 7 sent back to Node); it is neither.
  assert.deepEqual(result, {
    ready: '999999999999', runtime: R_NEW, switched: 2, made: 3,
    inconclusive: [{ app_id: 7, which: 'module', reason: 'Error: settings row missing (read at start)' }],
  });
  assert.deepEqual(steps(w.calls, 'store').map((c) => [c[1], c[4], c[5]]).sort(), [
    [mod(7), 'inconclusive', 'Error: settings row missing (read at start)'],
    [mod(9), 'started', null],
    [mod(90), 'started', null],
  ].sort());
  assert.deepEqual([db.wasm.get(7).runtime, db.wasm.get(9).previous_module, w.recorded, w.wakes], ['wasm', mod(90), [], []]);
  assert.deepEqual(steps(w.calls, 'apply'), [['apply', IMG_NEW]]);
  assert.deepEqual([db.state.ready_runtime, db.state.held_at ?? null], [R_NEW, null]);
  // The admins see which app was only partly checked, and why.
  assert.deepEqual((await rolls.adminPayload(db.pool)).inconclusive,
    [{ appId: 7, slug: 'app7', which: 'module', runtime: R_NEW, reason: 'Error: settings row missing (read at start)' }]);
}));

test('one switched app of five failing goes back to Node before the roll; the roll goes on', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  for (const id of [1, 2, 3, 4, 5]) db.addApp(id);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  w.answers.set(mod(3), { ok: false, refused: true, reason: 'the app did not listen' });
  const result = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.deepEqual([result.ready, result.fellBack, result.switched, result.made], ['999999999999', [3], 5, 4]);
  assert.equal(db.wasm.get(3).runtime, 'node');
  assert.match(db.wasm.get(3).error, /^Its module cannot be made again or started on the new runner runtime \(b{16}\): the app did not listen$/);
  assert.deepEqual(w.wakes, [3], 'its container wakes');
  assert.deepEqual(w.recorded.map((i) => [i.kind, i.appId, i.detail.outcome]), [[production.INCIDENT_KIND, 3, 'node']]);
  assert.equal(db.state.ready_runtime, R_NEW);
  // Two of five is not fewer than a quarter: held.
  const db2 = rollDb();
  for (const id of [1, 2, 3, 4, 5]) db2.addApp(id);
  db2.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w2 = world(db2);
  for (const id of [2, 4]) w2.answers.set(mod(id), { ok: false, refused: true, reason: 'boom' });
  assert.match((await rolls.roll(ON, db2.pool, { deps: w2.deps })).held, /^2 of 5 /);
  assert.deepEqual([...db2.wasm.values()].map((r) => r.runtime), ['wasm', 'wasm', 'wasm', 'wasm', 'wasm']);
}));

test('a failure that may pass is asked again once, after the runner has let it go', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  let tries = 0;
  w.answers.set(mod(7), () => (tries++ === 0 ? { ok: false, refused: false, reason: 'the runner answered 503 busy' } : null));
  assert.equal((await rolls.roll(ON, db.pool, { deps: w.deps })).made, 1);
  assert.deepEqual(steps(w.calls, 'sleep'), [['sleep', rolls.PASSING_RETRY_MS]]);
  assert.ok(rolls.PASSING_RETRY_MS > 10000, "longer than the runner remembers a passing failure");
}));

test('a check that keeps failing for a reason that may pass stops the roll with no decision; the next run tries again', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  for (const id of [1, 2, 3, 4, 5]) db.addApp(id);
  db.wasm.get(2).previous_module = mod(20);
  db.modules.set(mod(20), { runtime: R_OLD });
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  // The check runner was evicted while app 1's module was made: no answer, asked twice.
  w.answers.set(mod(1), { ok: false, refused: false, reason: 'the runner did not answer: connect ECONNREFUSED 10.0.0.7:3000' });
  const result = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.match(result.stopped, /^A check of app1's module on runtime b{16} failed for a reason that may pass \(the runner did not answer: connect ECONNREFUSED/);
  assert.match(result.stopped, /nothing was decided, and the next run tries again\.$/);
  assert.equal(steps(w.calls, 'check').filter((c) => c[1] === mod(1)).length, 2, 'asked twice');
  // Not the module's fault as far as anyone knows: one of five would have
  // gone back to Node, had the runner refused it. Nothing is decided.
  assert.deepEqual(steps(w.calls, 'apply'), [], "production's runners keep their image");
  assert.deepEqual([...db.wasm.values()].map((r) => r.runtime), ['wasm', 'wasm', 'wasm', 'wasm', 'wasm']);
  assert.equal(db.wasm.get(2).previous_module, mod(20), 'no rollback dropped');
  assert.deepEqual([w.recorded, w.wakes], [[], []], 'no incident, no container woken');
  assert.deepEqual([db.state.ready_image, db.state.rolling_since, db.state.rolling_image, db.state.held_at ?? null], [IMG_OLD, null, null, null]);
  assert.equal(steps(w.calls, 'delete').length, 2, 'its check runner goes');
  // Said where the admins look, until a run decides.
  assert.equal(db.state.stopped_reason, result.stopped);
  const shown = await rolls.adminPayload(db.pool);
  assert.deepEqual([shown.stoppedReason, typeof shown.stoppedAt, shown.heldReason], [result.stopped, 'string', null]);
  // The next run asks only for what is still not made, and goes on.
  w.answers.delete(mod(1));
  const stored = steps(w.calls, 'store').length;
  assert.equal(result.made, stored);
  w.calls.length = 0;
  const next = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.deepEqual([next.ready, next.runtime, next.switched], ['999999999999', R_NEW, 5]);
  assert.equal(result.made + next.made, 6, 'what the stopped run made is kept and not made again');
  assert.deepEqual([db.state.stopped_reason, db.state.stopped_at, db.state.stopped_count], [null, null, 0]);
  // A rollback module's check failing for such a reason stops it too: the rollback is kept.
  const db2 = rollDb();
  db2.addApp(7, { previous_module: mod(70) });
  for (const id of [8, 9, 10]) db2.addApp(id);
  db2.modules.set(mod(70), { runtime: R_OLD });
  db2.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w2 = world(db2);
  w2.answers.set(mod(70), { ok: false, refused: false, reason: 'the runner answered 503 busy' });
  assert.match((await rolls.roll(ON, db2.pool, { deps: w2.deps })).stopped, /^A check of app7's rollback module /);
  assert.deepEqual([db2.wasm.get(7).previous_module, w2.recorded, db2.state.ready_image], [mod(70), [], IMG_OLD]);
}));

test('one image stopping three runs in a row is told to the admins once; a decision or another image starts the count again', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  for (const id of [1, 2, 3, 4, 5]) db.addApp(id);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  w.answers.set(mod(1), { ok: false, refused: false, reason: 'the runner answered 503 busy' });
  const run = (config = ON) => rolls.roll(config, db.pool, { deps: w.deps });
  assert.deepEqual([(await run()).stops, (await run()).stops], [1, 2]);
  assert.deepEqual(w.recorded, [], 'two stops: still a failure that may pass');
  const third = await run();
  assert.equal(third.stops, rolls.STOPS_BEFORE_ALERT);
  assert.equal(w.recorded.length, 1);
  assert.equal(w.recorded[0].kind, incidents.KINDS.WASM_ROLL_HELD);
  assert.deepEqual([w.recorded[0].detail.outcome, w.recorded[0].detail.stops, w.recorded[0].detail.image, w.recorded[0].detail.runtime],
    ['stopped', 3, '999999999999', R_NEW]);
  assert.match(w.recorded[0].detail.why, /^A check of app1's module on runtime b{16} failed for a reason that may pass \(the runner answered 503 busy\)/);
  assert.equal((await rolls.adminPayload(db.pool)).stoppedCount, 3);
  // Later stops of the same image are not told again.
  assert.equal((await run()).stops, 4);
  assert.equal(w.recorded.length, 1);
  // Another image starts the count again.
  const other = `ghcr.io/example/wasm-runner@sha256:${'8'.repeat(64)}`;
  const otherConfig = { ...ON, kubernetes: { ...K8S, wasmRunnerImage: other } };
  assert.equal((await run(otherConfig)).stops, 1);
  assert.equal(db.state.stopped_image, other);
  // A run that decides (here: the image ready) starts it again too.
  w.answers.delete(mod(1));
  assert.equal((await run(otherConfig)).ready, '888888888888');
  assert.deepEqual([db.state.stopped_count, db.state.stopped_image, db.state.stopped_reason], [0, null, null]);
  assert.equal(w.recorded.length, 1);
}));

test('a roll left marked under way by a run that was killed is ended by the next run, and its check runner deleted', () => withEnv(ON_ENV, async () => {
  // Killed between marking the image ready and ending the roll.
  const db = rollDb();
  db.addApp(7);
  db.state = { ready_image: IMG_NEW, ready_runtime: R_NEW, previous_runtime: R_OLD,
    rolling_image: IMG_NEW, rolling_runtime: R_NEW, rolling_since: new Date(Date.now() - 3600 * 1000) };
  const w = world(db, { running: IMG_NEW });
  assert.deepEqual(await rolls.roll(ON, db.pool, { deps: w.deps }), { ready: '999999999999' });
  assert.deepEqual([db.state.rolling_since, db.state.rolling_image, db.state.rolling_runtime], [null, null, null]);
  assert.deepEqual(w.calls.map((c) => c[0]), ['lock', 'delete'], 'the check runner it left is deleted');
  // Killed mid-roll, and the next image is of the ready runtime: ended, then ready at once.
  const db2 = rollDb();
  db2.addApp(7);
  db2.state = { ready_image: IMG_OLD, ready_runtime: R_OLD, rolling_image: `ghcr.io/example/wasm-runner@sha256:${'5'.repeat(64)}`,
    rolling_runtime: 'c'.repeat(16), rolling_since: new Date() };
  const w2 = world(db2, { health: { runtime: R_OLD } });
  assert.deepEqual(await rolls.roll(ON, db2.pool, { deps: w2.deps }), { ready: '999999999999', runtime: R_OLD, same: true });
  assert.deepEqual([db2.state.rolling_since, db2.state.rolling_image, db2.state.ready_image], [null, null, IMG_NEW]);
  assert.deepEqual(w2.calls.map((c) => c[0]), ['lock', 'delete', 'start', 'apply', 'delete']);
  // A roll left while held keeps its hold (the image it is about), ended all the same.
  const db3 = rollDb();
  db3.addApp(7);
  db3.state = { ready_image: IMG_OLD, ready_runtime: R_OLD, rolling_image: IMG_NEW, rolling_runtime: R_NEW, rolling_since: new Date(),
    held_reason: 'held', held_key: 'checker', held_at: new Date() };
  const w3 = world(db3);
  assert.deepEqual(await rolls.roll(ON, db3.pool, { deps: w3.deps }), { held: 'held', image: '999999999999' });
  assert.deepEqual([db3.state.rolling_since, db3.state.rolling_image], [null, IMG_NEW]);
}));

test('a hold is told once however its words change between retries; another kind of failure, or other failing apps, is told again', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  const startChecker = w.deps.kubernetes.startWasmCheckRunner;
  let n = 0;
  // A check runner's error names its Pod and how long it waited: other words each time.
  w.deps.kubernetes.startWasmCheckRunner = async () => {
    n += 1;
    throw new Error(`The check runner usernode-wasm-prod-check-${n}a was not ready within 300 s: 10.0.3.${n}:3000 answered nothing for ${n * 7} s`);
  };
  let k = 0;
  const retry = async () => {
    k += 1;
    w.deps.now = () => Date.now() + k * (rolls.HOLD_RETRY_MS + 1000);
    return rolls.roll(ON, db.pool, { deps: w.deps });
  };
  for (let i = 0; i < 3; i += 1) assert.match((await retry()).held, /did not start/);
  assert.deepEqual(w.recorded.map((r) => r.kind), ['wasm_roll_held'], 'told once, though each retry said other words');
  assert.equal(db.state.held_key, 'checker');
  // The check runner starts, and the app's module is refused: another kind, told.
  w.deps.kubernetes.startWasmCheckRunner = startChecker;
  w.answers.set(mod(7), { ok: false, refused: true, reason: 'TypeError after 12 ms' });
  assert.match((await retry()).held, /^1 of 1 /);
  assert.equal(w.recorded.length, 2);
  assert.equal(db.state.held_key, 'apps:7');
  // The same app, in other words: not told again.
  w.answers.set(mod(7), { ok: false, refused: true, reason: 'TypeError after 15 ms' });
  assert.match((await retry()).held, /after 15 ms/);
  assert.equal(w.recorded.length, 2);
  // Another app failing too: told.
  db.addApp(8);
  w.answers.set(mod(8), { ok: false, refused: true, reason: 'ReferenceError' });
  assert.match((await retry()).held, /^2 of 2 /);
  assert.equal(w.recorded.length, 3);
  assert.equal(db.state.held_key, 'apps:7,8');
}));

test("a check runner that does not start, twice, holds the roll with why; a busy lock leaves the roll to its holder", () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  w.startError = 'The check runner was not ready within 300 s: not placed: 0/8 nodes are available';
  const result = await rolls.roll(ON, db.pool, { deps: w.deps });
  assert.match(result.held, /^The check runner of the new runner image did not start: The check runner was not ready within 300 s: not placed/);
  assert.deepEqual(steps(w.calls, 'start').length, 2, 'tried once more');
  assert.deepEqual([db.state.rolling_since, db.state.rolling_image, db.state.ready_image], [null, IMG_NEW, IMG_OLD]);
  assert.deepEqual(steps(w.calls, 'check'), []);
  assert.equal(w.recorded[0].kind, 'wasm_roll_held');
  // Another conductor holds the lock.
  const busy = world(db);
  busy.deps.locks = { ifSessionLockFree: async () => BUSY, BUSY };
  assert.deepEqual(await rolls.roll(ON, db.pool, { deps: busy.deps }), { skipped: 'busy' });
  assert.deepEqual(busy.calls, []);
  // An image the runner does not say its runtime of (from before runtime ids): held.
  const db3 = rollDb();
  db3.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const old = world(db3, { health: { ok: true, engine: 'c0ffee' } });
  assert.match((await rolls.roll(ON, db3.pool, { deps: old.deps })).held, /does not say its runtime id/);
  // Off, or no image by digest: nothing.
  assert.deepEqual(await rolls.roll({ ...ON, wasmProduction: { mode: 'off' } }, db.pool, { deps: w.deps }), { off: true });
  assert.deepEqual(await rolls.roll({ ...ON, kubernetes: { ...K8S, wasmRunnerImage: 'r:latest' } }, db.pool, { deps: w.deps }), { skipped: 'no_image' });
}));

test('a rollback to an older runtime makes the modules released since, and keeps the newer runtime as the one before', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  // Released on the newer runtime; its rollback module from before it.
  db.addApp(7, { previous_module: mod(70) });
  db.modules.set(mod(7), { runtime: R_NEW });
  db.modules.set(mod(70), { runtime: R_OLD });
  db.state = { ready_image: IMG_NEW, ready_runtime: R_NEW, previous_runtime: R_OLD };
  const w = world(db, { health: { runtime: R_OLD } });
  const result = await rolls.roll({ ...ON, kubernetes: { ...K8S, wasmRunnerImage: IMG_OLD } }, db.pool, { deps: w.deps });
  assert.deepEqual([result.ready, result.runtime, result.made], ['000000000000', R_OLD, 1]);
  assert.deepEqual(steps(w.calls, 'check').map((c) => [c[1], c[2]]), [[mod(7), R_OLD]]);
  assert.deepEqual([db.state.ready_runtime, db.state.previous_runtime, db.state.ready_image], [R_OLD, R_NEW, IMG_OLD]);
}));

test('a roll that fails half way is marked over and its check runner goes: the next run starts again', () => withEnv(ON_ENV, async () => {
  const db = rollDb();
  db.addApp(7);
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD };
  const w = world(db);
  w.deps.storeMade = async () => { throw new Error('connection reset'); };
  await assert.rejects(rolls.roll(ON, db.pool, { deps: w.deps }), /connection reset/);
  assert.deepEqual([db.state.rolling_since, db.state.rolling_image, db.state.ready_image], [null, null, IMG_OLD]);
  assert.deepEqual(steps(w.calls, 'delete'), [['delete'], ['delete']]);
}));

test('the admin API says where production\'s runner runtime stands', async () => {
  const db = rollDb();
  assert.deepEqual(await rolls.adminPayload(db.pool), {
    readyImage: null, readyRuntime: null, readyAt: null, previousRuntime: null,
    rollingImage: null, rollingRuntime: null, rollingSince: null, heldReason: null, heldAt: null,
    stoppedReason: null, stoppedAt: null, stoppedCount: 0, inconclusive: [],
  });
  const at = new Date(Date.UTC(2026, 11, 7, 12));
  db.state = { ready_image: IMG_OLD, ready_runtime: R_OLD, ready_at: at, previous_runtime: null, rolling_image: IMG_NEW,
    rolling_runtime: R_NEW, rolling_since: null, held_reason: '1 of 1 switched apps', held_at: at };
  const shown = await rolls.adminPayload(db.pool);
  assert.deepEqual([shown.readyImage, shown.readyRuntime, shown.readyAt, shown.heldReason, shown.heldAt, shown.rollingImage],
    [IMG_OLD, R_OLD, at.toISOString(), '1 of 1 switched apps', at.toISOString(), IMG_NEW]);
});

test('the wasm-backends clock job rolls production\'s runners after the backends, only where production has its pool', async () => {
  const { JOBS } = require('../src/workflow/clock/services.ts');
  const job = JOBS.find((j) => j.name === 'wasm-backends');
  const real = { ensure: kubernetes.ensureWasmBackends, roll: rolls.roll };
  const seen = [];
  kubernetes.ensureWasmBackends = async (_config, { pool }) => {
    seen.push(['ensure', pool.name]);
    return { runner: previews.RUNNER_NAME, productionRunner: production.RUNNER_NAME };
  };
  rolls.roll = async (_config, pool) => { seen.push(['roll', pool.name]); return { ready: 'abc' }; };
  try {
    const pool = { name: 'the pool' };
    assert.deepEqual(await job.run({}, { config: { appRuntime: 'kubernetes' }, pool }), { applied: previews.RUNNER_NAME, roll: { ready: 'abc' } });
    assert.deepEqual(seen, [['ensure', 'the pool'], ['roll', 'the pool']]);
    kubernetes.ensureWasmBackends = async () => ({ runner: previews.RUNNER_NAME });
    assert.deepEqual(await job.run({}, { config: { appRuntime: 'kubernetes' }, pool }), { applied: previews.RUNNER_NAME });
    assert.equal(seen.length, 2, 'no roll without production\'s pool');
  } finally {
    kubernetes.ensureWasmBackends = real.ensure;
    rolls.roll = real.roll;
  }
});

// ── Against PostgreSQL ─────────────────────────────────────────────────

test('against PostgreSQL: made modules stored, sent and swept, the roll state, and a switch refused while a roll is under way', { timeout: 120000 }, async (t) => {
  const { Pool } = require('pg');
  const dsn = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const admin = new Pool({ connectionString: dsn, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; TEST_DATABASE_URL requires this check');
    return;
  }
  const name = `app_wrolls_platform_${crypto.randomBytes(4).toString('hex')}`;
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(dsn);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
  });
  const { rows: [owner] } = await pool.query(`INSERT INTO users (username, password) VALUES ('wrolls-owner', 'x') RETURNING id`);
  const { rows: [app] } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, status, runtime_kind, runtime_name, main_sha, repo_url)
     VALUES ('Grocery', 'grocery', $1, 'running', 'kubernetes', 'sv-app-grocery', $2, 'https://github.com/example/grocery') RETURNING id`, [owner.id, SHA1]);
  const m1 = builtBytes(R_OLD, 'one');
  const m0 = builtBytes(R_NEW, 'zero');
  for (const [bytes, rt] of [[m1, R_OLD], [m0, null]]) {
    await pool.query(`INSERT INTO wasm_modules (sha256, bytes, size, app_id, runtime, used_at) VALUES ($1, $2, $3, $4, $5, now() - interval '3 days')`,
      [sha256(bytes), bytes, bytes.length, app.id, rt]);
  }
  await pool.query(`INSERT INTO wasm_production (app_id, runtime, module, previous_module, sha) VALUES ($1, 'wasm', $2, $3, $4)`,
    [app.id, sha256(m1), sha256(m0), SHA1]);

  // Stored in one statement, named for its runtime, and sent for it.
  const made = madeBytes(sha256(m1), R_NEW);
  assert.equal(await runtime.storeMade(pool, { from: sha256(m1), runtime: R_NEW, bytes: made, appId: app.id }), sha256(made));
  assert.equal(await runtime.storeMade(pool, { from: sha256(m1), runtime: R_NEW, bytes: made, appId: app.id }), sha256(made), 'stored twice, the same');
  assert.deepEqual((await pool.query('SELECT runtime, made_from FROM wasm_modules WHERE sha256 = $1', [sha256(made)])).rows[0],
    { runtime: R_NEW, made_from: sha256(m1) });
  assert.equal((await runtime.moduleFor(pool, sha256(m1), R_NEW)).sha, sha256(made));
  assert.equal((await runtime.moduleFor(pool, sha256(m1), R_OLD)).sha, sha256(m1));
  // One that already was the runtime's: its runtime recorded, and it names
  // itself for that runtime, so it is not asked for again.
  await runtime.storeMade(pool, { from: sha256(m0), runtime: R_NEW, bytes: m0 });
  assert.equal((await pool.query('SELECT runtime FROM wasm_modules WHERE sha256 = $1', [sha256(m0)])).rows[0].runtime, R_NEW);
  assert.deepEqual((await pool.query('SELECT made_sha, check_result FROM wasm_made WHERE from_sha = $1', [sha256(m0)])).rows,
    [{ made_sha: sha256(m0), check_result: 'started' }]);
  assert.equal((await runtime.moduleFor(pool, sha256(m0), R_NEW)).sha, sha256(m0));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM wasm_made')).rows[0].n, 2);
  await assert.rejects(pool.query(`UPDATE wasm_made SET check_result = 'maybe'`), /check_result/);

  // The roll's reads and writes on the real schema.
  assert.equal(await rolls.readState(pool), null);
  await rolls.recordFirstReady(pool, IMG_OLD);
  assert.equal((await rolls.readState(pool)).ready_image, IMG_OLD);
  const rows = await rolls.switchedRows(pool, R_NEW);
  assert.deepEqual(rows.map((r) => [r.app_id, r.module_ready, r.previous_ready]), [[app.id, true, true]]);
  assert.deepEqual((await rolls.switchedRows(pool, R_OLD)).map((r) => [r.module_ready, r.previous_ready]), [[true, false]]);

  // The sweep: a made module for no runtime in use goes after its day; one for the ready runtime stays.
  await pool.query(`UPDATE wasm_modules SET used_at = now() - interval '3 days'`);
  const extra = madeBytes(sha256(m1), 'c'.repeat(16));
  await runtime.storeMade(pool, { from: sha256(m1), runtime: 'c'.repeat(16), bytes: extra, appId: app.id });
  await pool.query(`UPDATE wasm_modules SET used_at = now() - interval '3 days'`);
  await pool.query(`UPDATE wasm_production_runtime SET ready_runtime = $1, previous_runtime = NULL`, [R_NEW]);
  assert.equal(await runtime.sweepModules(pool), 1);
  assert.deepEqual((await pool.query('SELECT runtime FROM wasm_made ORDER BY runtime')).rows.map((r) => r.runtime), [R_NEW, R_NEW], 'its name went with it');
  await pool.query(`UPDATE wasm_production_runtime SET ready_runtime = $1`, [R_OLD]);
  assert.equal(await runtime.sweepModules(pool), 1, 'made for a runtime no longer in use: dropped');
  assert.deepEqual((await pool.query('SELECT from_sha, made_sha FROM wasm_made')).rows, [{ from_sha: sha256(m0), made_sha: sha256(m0) }],
    'a module naming itself stays with it');

  // A whole roll on the real schema, the cluster and the runner stood in for.
  await withEnv(ON_ENV, async () => {
    const w = world({ get state() { return { rolling_since: true }; } });
    w.deps.storeMade = (p, options) => runtime.storeMade(p, options);
    w.deps.check = async ({ mod: m, runtime: rt }) => {
      const { rows: [r] } = await pool.query('SELECT rolling_since FROM wasm_production_runtime WHERE id = 1');
      assert.ok(r.rolling_since, 'marked under way');
      return { ok: true, sha: sha256(madeBytes(m, rt)), bytes: madeBytes(m, rt), runtime: rt, made: true,
        check: 'inconclusive', checkReason: 'Error: no rows' };
    };
    w.deps.locks = require('../src/db/session-locks');
    const result = await rolls.roll(ON, pool, { deps: w.deps });
    // Its module is made, its start inconclusive and kept; its rollback
    // module already is the new runtime's.
    assert.deepEqual([result.runtime, result.made, result.switched, result.inconclusive],
      [R_NEW, 1, 1, [{ app_id: app.id, which: 'module', reason: 'Error: no rows' }]]);
    const state = await rolls.readState(pool);
    assert.deepEqual([state.ready_image, state.ready_runtime, state.previous_runtime, state.rolling_since], [IMG_NEW, R_NEW, R_OLD, null]);
    assert.deepEqual((await rolls.adminPayload(pool)).inconclusive,
      [{ appId: app.id, slug: 'grocery', which: 'module', runtime: R_NEW, reason: 'Error: no rows' }]);
    // A switch in flight when a roll begins: built on the old runners, its
    // write refuses, and the row keeps the module the roll made again.
    const { module: before, generation } = (await pool.query('SELECT module, generation FROM wasm_production WHERE app_id = $1', [app.id])).rows[0];
    const deps = {
      checkout: async () => {}, needs: async () => null, stylesheet: async () => null,
      build: async () => {
        await pool.query('UPDATE wasm_production_runtime SET rolling_since = NOW()');
        return { moduleHash: mod(5), size: 1, stylesheet: 'built' };
      },
      makeLogin: async () => {}, tokens: async () => ({}), setup: async () => ({ ms: 1 }),
      sleep: async () => {}, hold: async () => {}, incidents: { record: async () => { throw new Error('nobody is told'); } },
    };
    const switched = await production.switchApp(ON, pool, { appId: app.id, generation, sha: SHA1 }, { deps });
    assert.deepEqual(switched, { skipped: 'moved_on' });
    assert.deepEqual((await pool.query('SELECT runtime, module FROM wasm_production WHERE app_id = $1', [app.id])).rows[0], { runtime: 'wasm', module: before });
    // While it is under way, a switch does not even start.
    assert.deepEqual(await production.switchApp(ON, pool, { appId: app.id, generation, sha: SHA1 }, { deps }), { skipped: 'rolling' });

    // The serving check takes the app tried longest ago, so one whose
    // module keeps failing for a reason that may pass never blocks the rest.
    const { rows: [notes] } = await pool.query(
      `INSERT INTO apps (name, slug, created_by, status, runtime_kind, runtime_name, main_sha, repo_url)
       VALUES ('Notes', 'notes', $1, 'running', 'kubernetes', 'sv-app-notes', $2, 'https://github.com/example/notes') RETURNING id`, [owner.id, SHA1]);
    const m2 = builtBytes(R_OLD, 'two');
    await pool.query(`INSERT INTO wasm_modules (sha256, bytes, size, app_id, runtime) VALUES ($1, $2, $3, $4, $5)`, [sha256(m2), m2, m2.length, notes.id, R_OLD]);
    await pool.query(`INSERT INTO wasm_production (app_id, runtime, module, sha) VALUES ($1, 'wasm', $2, $3)`, [notes.id, sha256(m2), SHA1]);
    const asked = [];
    const serving = {
      runnerOrigin: () => 'http://usernode-wasm-prod-runner.social-apps.svc:3000',
      check: async ({ app: id, runtime: rt }) => { asked.push([id, rt]); return { ok: false, refused: false, reason: 'the runner answered 503 busy' }; },
    };
    const R_X = 'd'.repeat(16);
    for (let i = 0; i < 3; i += 1) assert.match((await production.madeForReady(ON, pool, R_X, serving)).waits, /503 busy/);
    assert.deepEqual(asked, [[app.id, R_X], [notes.id, R_X], [app.id, R_X]]);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM wasm_production WHERE runtime_tried_at IS NOT NULL')).rows[0].n, 2);
  });
});
