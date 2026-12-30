// Wasm in production, one app at a time (runtime/wasm/README.md,
// "Production"; src/services/wasm-production.js): which databases a
// production pass may name, its own key and its own login secret, the switch
// (built and set up before the address moves, the container asleep after),
// the fall back to Node when a release fails on Wasm, the admin's list, the
// container held asleep through releases and wakes, and the module sweep.
// The gate's routing decision is pinned in tests/edge-gate.test.js. The last
// test runs the new SQL against a real PostgreSQL when one is reachable
// (TEST_DATABASE_URL, or a local postgres); without one it is skipped.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const production = require('../src/services/wasm-production');
const previews = require('../src/services/wasm-previews');
const dbManager = require('../src/services/db-manager');
const kubernetes = require('../src/services/kubernetes');
const sleep = require('../src/services/production-sleep');

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const SHA3 = '3'.repeat(40);
const M1 = 'a'.repeat(64);
const M2 = 'b'.repeat(64);
const M3 = 'c'.repeat(64);

const prodKey = crypto.generateKeyPairSync('ed25519');
const previewKey = crypto.generateKeyPairSync('ed25519');
const pem = (pair) => pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const rawPublic = (pair) => { const der = pair.publicKey.export({ format: 'der', type: 'spki' }); return der.subarray(der.length - 32); };

// What a deploy with Wasm in production on has (the values are the test's own).
const ON_ENV = {
  WASM_PROD_PASS_KEY: pem(prodKey), WASM_PROD_DB_SECRET: 'p'.repeat(40), WASM_PROD_PG_HOST: 'social-postgres-rw.db.svc',
  WASM_PASS_KEY: pem(previewKey), WASM_DB_SECRET: 's'.repeat(40),
  WASM_PRODUCTION: undefined, USERNODE_ENV: undefined, STAGING_SESSION_ID: undefined, APP_SLEEP_EXCLUDED_APPS: undefined,
};
const ON = Object.freeze({
  wasmProduction: { mode: 'on' }, wasmPreviews: { mode: 'on' }, appRuntime: 'kubernetes',
  kubernetes: { appGate: 'on', appNamespace: 'social-apps' }, appSleepExcludedApps: {},
});
const OFF = Object.freeze({ ...ON, wasmProduction: { mode: 'off' } });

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

const claimsOf = (pass) => JSON.parse(Buffer.from(pass.split('.')[0], 'base64url').toString());
const signedBy = (pass, pair) => {
  const [body, sig] = pass.split('.');
  return crypto.verify(null, Buffer.from(body), pair.publicKey, Buffer.from(sig, 'base64url'));
};

// ── Names, keys and secrets ────────────────────────────────────────────

test("a production pass names an app's own database, never one the preview side builds: the runtime's table", () => {
  // The same cases as runtime/wasm/common's production_db_rule, which holds the Rust rule to them.
  const longest = `app_${'x'.repeat(53)}`;
  const h12 = 'a'.repeat(12);
  const cases = [
    ['app_grocery', true], ['app_plant_pal', true], ['app_my_app_2', true], ['app_x', true], [longest, true],
    ['app_staging_tools', true], ['app_photo_shots_app', true], ['app_evidence_board', true], ['app_my_staging_area', true],
    ['app_grocery_staging_s1_abc123_w_v2', true], ['app_stgtmpl_notes', true], ['app_grocery_staging_abc123x', true],
    ['app_grocery_staging__abc123', true], [`app_grocery_shots_${h12}_c`, true], [`app_grocery_evsrc_${'a'.repeat(11)}`, true],
    ['app_grocery_staging_s101_abc123_w', false], ['app_grocery_staging_s101_abc123', false], ['app_grocery_staging_jo_abc123', false],
    ['app_grocery_staging_jo_latest', false], ['app_grocery_staging_jo_latest_w', false], ['app_staging_x_abc123', false],
    ['app_x_staging_s12345_ffffff_w', false], ['app_a_staging_s1_staging_s2_abcdef_w', false],
    [`app_grocery_shots_${h12}_b`, false], [`app_grocery_evidence_${h12}_h`, false], [`app_grocery_shots_${h12}_h`, false],
    [`app_grocery_evsrc_${h12}`, false], ['app_foo_evsrc_0123456789ab', false],
    ['app_grocery_stgtmpl', false], ['app_foo_stgtmpl', false], ['app_foo_stgtmpl_next', false],
    ['usernode', false], ['postgres', false], ['template1', false], ['', false], ['app', false], ['app_', false],
    ['xapp_grocery', false], ['app-grocery', false], ['app_Grocery', false], ['app_grocery;drop', false], ['app_grocery ', false],
    ['app_gröcery', false], [`app_${'x'.repeat(54)}`, false], [`app_${'x'.repeat(55)}`, false],
  ];
  for (const [db, want] of cases) assert.equal(production.isProductionDb(db), want, JSON.stringify(db));
  assert.equal(longest.length, 57);
  assert.equal(dbManager.wasmLoginName(longest).length, 62, 'its login and owner fit 63 bytes');
  // No name is both kinds: a preview pass and a production pass never share a database.
  for (const [db] of cases) assert.ok(!(production.isProductionDb(db) && previews.isTwinDb(db)), db);
  // An app's database, from its slug, as the platform names it.
  assert.equal(production.productionDb('plant-pal'), 'app_plant_pal');
  assert.equal(production.productionDb('x'.repeat(60)), null, 'too long for its login');
});

test('a production pass is signed with its own key, names no preview, and the previews\' key is refused for it', () => withEnv(ON_ENV, () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  const env = { USERNODE_APP_SLUG: 'grocery' };
  const pass = production.signPass({ appId: 7, moduleHash: M1, db: 'app_grocery', userId: 42, env }, { now });
  assert.deepEqual(claimsOf(pass), { v: 1, app: 7, ses: 0, mod: M1, db: 'app_grocery', user: 42, scope: 'req', exp: now / 1000 + 300, env });
  assert.ok(signedBy(pass, prodKey));
  assert.ok(!signedBy(pass, previewKey), "the previews' key does not check it");
  assert.equal(claimsOf(production.signPass({ appId: 7, moduleHash: M1, db: 'app_grocery', scope: 'setup' }, { now })).exp, now / 1000 + 300);
  assert.deepEqual(Buffer.from(production.passPublicKey(), 'base64'), rawPublic(prodKey));
  // Each side signs only for its own kind of database.
  assert.throws(() => production.signPass({ appId: 7, moduleHash: M1, db: 'app_grocery_staging_s101_abc123_w' }), /production database/);
  assert.throws(() => production.signPass({ appId: 7, moduleHash: 'nope', db: 'app_grocery' }), /SHA-256/);
  assert.throws(() => previews.signPass({ appId: 7, sessionId: 101, moduleHash: M1, db: 'app_grocery' }), /twin database/);
}).then(() => withEnv({ ...ON_ENV, WASM_PROD_PASS_KEY: pem(previewKey) }, () => {
  assert.throws(() => production.signPass({ appId: 7, moduleHash: M1, db: 'app_grocery' }), /must not be the previews'/);
})).then(() => withEnv({ ...ON_ENV, WASM_PROD_PASS_KEY: undefined }, () => {
  assert.throws(() => production.passPublicKey(), /WASM_PROD_PASS_KEY is not set/);
})));

// A request may wait as long as one on Node (an app's long AI answer): the
// runner's limit, the gate's wait for its answer and the pass's life fit
// inside one another, and under the ingress's 300 s of silence
// (usernode-infra, cilium-ingress streamIdleTimeout), read from their sources.
test('a long request fits: runner limit < gate wait < ingress, and the pass outlives it', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const ms = (text) => Number(text.replace(/_/g, ''));
  const config = read('runtime/wasm/runner/src/config.rs');
  const runnerDefault = (name) => ms(config.match(new RegExp(`num\\("${name}", ([0-9_]+)\\)`))[1]);
  const request = runnerDefault('WASM_REQUEST_TIMEOUT_MS');
  const call = runnerDefault('WASM_FETCH_TIMEOUT_MS');
  const gateWait = ms(read('scripts/app-gate.js').match(/const WASM_ANSWER_MS = ([0-9_]+);/)[1]);
  const INGRESS_IDLE_MS = 300_000;
  const GATE_DECISION_CACHE_MS = ms(read('src/services/wasm-production.js').match(/const GATE_DECISION_CACHE_MS = ([0-9_* ]+);/)[1].replace(/\s*\*\s*1000/, '000'));
  assert.ok(request >= 120_000, `a request may wait minutes, as on Node (${request} ms)`);
  assert.ok(call <= request, 'an outside call ends by the end of its request');
  assert.ok(request < gateWait, 'the runner answers (if only with its 504) before the gate gives up and sends the request again');
  assert.ok(gateWait < INGRESS_IDLE_MS, "the gate answers before the ingress closes the visitor's connection");
  for (const rel of ['src/services/wasm-production.js', 'src/shared/pass-claims.js']) {
    const life = Number(read(rel).match(/\['req', (\d+)\]/)[1]) * 1000;
    assert.ok(life >= request + GATE_DECISION_CACHE_MS, `${rel}: a request's pass holds for its last query (${life} ms)`);
  }
});

test("the Wasm login's password comes from the production secret, never the previews' one", () => withEnv(ON_ENV, () => {
  assert.equal(production.dbPassword('app_grocery'), crypto.createHmac('sha256', 'p'.repeat(40)).update('app_grocery').digest('hex'));
  assert.throws(() => production.dbPassword('app_grocery_staging_s101_abc123_w'), /production database/);
}).then(() => withEnv({ ...ON_ENV, WASM_PROD_DB_SECRET: 's'.repeat(40) }, () => {
  assert.throws(() => production.dbPassword('app_grocery'), /must not be the previews'/);
})).then(() => withEnv({ ...ON_ENV, WASM_PROD_DB_SECRET: 'short' }, () => {
  assert.throws(() => production.dbPassword('app_grocery'), /32 characters/);
})));

test("the data service's own login may become the database's owner and nothing else; the container's login is never touched", async () => {
  const password = 'f'.repeat(64);
  const [make, member, connect, reset] = dbManager.wasmLoginStatements('app_grocery', password);
  assert.match(make, /CREATE ROLE app_grocery_wasm LOGIN NOINHERIT PASSWORD 'f{64}'/);
  assert.match(make, /ALTER ROLE app_grocery_wasm WITH LOGIN NOINHERIT PASSWORD/, 'made again with the password the name derives');
  assert.match(make, /rolsuper OR r\.rolcreaterole OR r\.rolcreatedb OR r\.rolreplication OR r\.rolbypassrls/);
  assert.match(make, /RAISE EXCEPTION 'The role app_grocery_wasm exists and is not a Wasm login/, 'a role of that name that is more is left alone');
  assert.equal(member, 'GRANT app_grocery_owner TO app_grocery_wasm WITH INHERIT FALSE, SET TRUE');
  assert.equal(connect, 'GRANT CONNECT ON DATABASE app_grocery TO app_grocery_wasm');
  assert.equal(reset, 'ALTER ROLE app_grocery_wasm RESET ALL', "a setting the app's SQL put on its login goes with each switch");
  for (const sql of [make, member, connect, reset]) assert.doesNotMatch(sql, /ALTER ROLE app_grocery_owner/);
  assert.throws(() => dbManager.wasmLoginStatements('app_grocery', 'secret'), /password shape/);
  assert.throws(() => dbManager.wasmLoginStatements('app_gro"cery', password), /unsafe name/);
  assert.throws(() => dbManager.wasmLoginStatements(`app_${'x'.repeat(55)}`, password), /cut short|unsafe name/);
  const ran = [];
  await dbManager.ensureWasmLogin('app_grocery', password, { execute: async (sql) => { ran.push(sql); } });
  assert.deepEqual(ran, [make, member, connect, reset]);
  // Closed while Wasm does not serve the app; never a name that is not a production database's.
  const closed = [];
  await dbManager.closeWasmLogin('app_grocery', { execute: async (sql) => { closed.push(sql); } });
  assert.deepEqual(closed, ['ALTER ROLE app_grocery_wasm NOLOGIN']);
  await assert.rejects(dbManager.closeWasmLogin('app_grocery_staging_s101_abc123_w', { execute: async () => {} }), /not a production database/);
  // It goes with the database, before its owner; never for a preview's copy.
  const dropped = [];
  await dbManager.dropDatabase('app_grocery', { execute: async (sql) => { dropped.push(sql.replace(/\s+/g, ' ').trim()); } });
  const at = (re) => dropped.findIndex((s) => re.test(s));
  assert.ok(at(/^DROP ROLE IF EXISTS app_grocery_wasm$/) > at(/^DROP DATABASE IF EXISTS app_grocery$/));
  assert.ok(at(/^DROP ROLE IF EXISTS app_grocery_wasm$/) < at(/^DROP OWNED BY app_grocery_owner/));
  for (const copy of ['app_grocery_staging_jo_abc123', 'app_grocery_staging_s101_abc123_w', `app_grocery_shots_${'a'.repeat(12)}_b`]) {
    const preview = [];
    await dbManager.dropDatabase(copy, { execute: async (sql) => { preview.push(sql); } });
    assert.ok(preview.length && !preview.some((s) => /_wasm\b/.test(s)), copy);
  }
});

test('Wasm in production is on only with its own keys, the runners, the app gate and production sleep', () => withEnv(ON_ENV, () => {
  assert.deepEqual(production.deployState(ON), { on: true, why: null });
  assert.equal(production.deployState(OFF).why, 'WASM_PRODUCTION is off');
  assert.match(production.deployState({ ...ON, wasmPreviews: { mode: 'off' } }).why, /runners are off/);
  assert.match(production.deployState({ ...ON, kubernetes: { appGate: 'off' } }).why, /app gate is off/);
  const without = (key, fn) => {
    const saved = process.env[key];
    delete process.env[key];
    try { fn(); } finally { process.env[key] = saved; }
  };
  for (const key of ['WASM_PROD_PASS_KEY', 'WASM_PROD_DB_SECRET', 'WASM_PROD_PG_HOST']) {
    without(key, () => assert.match(production.deployState(ON).why, new RegExp(key)));
  }
  // The web Pods hold no Wasm login secret (the chart gives it to the conductor): their gate still
  // serves switched apps, as the conductor's sleep holds them, and a conductor without it puts them back.
  for (const key of ['WASM_PROD_DB_SECRET', 'WASM_PROD_PG_HOST']) {
    without(key, () => {
      assert.equal(production.servingState(ON).on, true);
      assert.equal(production.configured(ON), true);
    });
  }
  without('WASM_PROD_PASS_KEY', () => assert.equal(production.configured(ON), false, 'no pass to sign: nothing served'));
  assert.equal(production.configured(OFF), false);
}));

// The platform chart rendered with Wasm in production on (`extra` adds or overrides settings), as documents.
const NO_HELM = require('node:child_process').spawnSync('helm', ['version', '--short'], { stdio: 'ignore' }).status !== 0 && 'helm is not installed';
const renderChart = (extra = []) => require('node:child_process').execFileSync('helm', ['template', 't', 'deploy/helm/social-vibecoding-platform',
  '--set', 'enabled=true,secrets.create=true', '--set-string', `release.sourceRevision=${'a'.repeat(40)}`,
  '--set-string', 'secrets.databasePassword=x,secrets.githubAppId=1,secrets.githubPrivateKey=k,secrets.topochainPartnerApiKey=p',
  ...['image', 'workerImage', 'captureImage'].flatMap((i) => ['--set-string', `platform.${i}.digest=sha256:${'a'.repeat(64)}`]),
  '--set-string', 'secrets.wasmProdPassKey=test-pass-key,secrets.wasmProdDbSecret=test-db-secret',
  '--set-string', 'config.wasmProduction=on,config.wasmProdPgHost=social-postgres-rw.db.svc', ...extra,
], { encoding: 'utf8' }).split(/^---$/m);
const chartDoc = (docs, kind, name) => docs.find((d) => new RegExp(`^kind: ${kind}$`, 'm').test(d) && new RegExp(`^  name: ${name}$`, 'm').test(d));

test('the chart gives every platform Pod the production pass key, and the Wasm login secret to the conductor alone', { skip: NO_HELM }, () => {
  const render = renderChart;
  const doc = chartDoc;
  const docs = render();
  const shared = doc(docs, 'Secret', 'social-vibecoding');
  const own = doc(docs, 'Secret', 'social-vibecoding-conductor');
  assert.match(shared, /WASM_PROD_PASS_KEY: "test-pass-key"/);
  assert.match(shared, /WASM_PROD_DB_SECRET: ""/, 'said empty in the Secret the web Pods import');
  assert.doesNotMatch(shared, /test-db-secret/);
  assert.match(own, /WASM_PROD_DB_SECRET: "test-db-secret"/);
  for (const d of docs.filter((x) => /^kind: Deployment$/m.test(x) && /PROCESS_ROLE/.test(x))) {
    assert.match(d, /- \{name: WASM_PRODUCTION, value: "on"\}/);
    assert.match(d, /- \{name: WASM_PROD_PG_HOST, value: "social-postgres-rw\.db\.svc"\}/);
  }
  // Without the conductor, the platform Pods do its work and hold it.
  const alone = render(['--set', 'platform.conductor.enabled=false']);
  assert.ok(alone.some((d) => /^kind: Secret$/m.test(d) && /WASM_PROD_DB_SECRET: "test-db-secret"/.test(d)));
  // Off by default.
  const values = fs.readFileSync('deploy/helm/social-vibecoding-platform/values.yaml', 'utf8');
  assert.match(values, /^  wasmProduction: "off"$/m);
});

// 7 Dec 2026: the first switch failed with "fetch failed" because the platform's own policy let it
// reach the previews' runners only, so production's never got its build.
test('the platform Pods may reach production\'s runners, to build and set up a switched app, only with it on', { skip: NO_HELM }, () => {
  const egressTo = (docs, name) => {
    const policy = chartDoc(docs, 'NetworkPolicy', 'social-vibecoding-platform');
    assert.ok(policy, 'the platform Pods\' policy');
    const rule = policy.split(/^    - to:$/m).find((r) => new RegExp(`app\\.kubernetes\\.io/name: ${name}$`, 'm').test(r));
    return rule && rule.split(/^    -/m)[0];
  };
  const on = renderChart();
  const rule = egressTo(on, 'usernode-wasm-prod-runner');
  assert.ok(rule, 'an egress rule to production\'s runners');
  assert.match(rule, /kubernetes\.io\/metadata\.name: "social-apps"/);
  assert.match(rule, /app\.kubernetes\.io\/managed-by: social-vibecoding-wasm/);
  assert.match(rule, /ports: \[\{protocol: TCP, port: 3000\}\]/);
  // The labels the runner's Deployment carries (kubernetes.js), so the rule selects its Pods.
  assert.match(fs.readFileSync('src/services/kubernetes.js', 'utf8'), /^const WASM_MANAGED_BY = 'social-vibecoding-wasm';$/m);
  assert.equal(production.RUNNER_NAME, 'usernode-wasm-prod-runner');
  assert.equal(egressTo(renderChart(['--set-string', 'config.wasmProduction=off']), 'usernode-wasm-prod-runner'), undefined);
});

// ── The switch ─────────────────────────────────────────────────────────

// The platform database as wasm-production.js reads and writes it: apps and
// wasm_production rows, each statement answered as PostgreSQL would.
// `runtime` is wasm_production_runtime's one row (services/wasm-rolls.js),
// none until a test sets it.
function fakeDb() {
  const apps = new Map();
  const wasm = new Map();
  const state = { runtime: null, modules: new Map(), made: new Map(), tried: 0, generations: 1000 };
  const addApp = (a) => apps.set(a.id, {
    slug: 'grocery', name: 'Grocery', repo_url: 'https://github.com/example/grocery', status: 'running', self_hosted: false,
    runtime_kind: 'kubernetes', runtime_name: `sv-app-${a.id}-grocery`, main_sha: SHA1, deploy_state: null, ...a,
  });
  const addRow = (r) => wasm.set(r.app_id, {
    runtime: 'node', module: null, sha: null, previous_module: null, wasm_since: null, module_since: null, generation: 1,
    tried_sha: null, tried_generation: null, error: null, failed_at: null, updated_at: new Date(), ...r,
  });
  const pool = {
    async query(sql, params = []) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (text.startsWith('SELECT w.app_id, w.runtime')) {
        const [id] = params;
        const rows = [...wasm.values()].filter((w) => id == null || w.app_id === id).sort((x, y) => x.app_id - y.app_id)
          .map((w) => { const a = apps.get(w.app_id); return { ...w, ...a, main_sha: a.main_sha ? a.main_sha.toLowerCase() : null }; });
        return { rows };
      }
      if (text.startsWith('SELECT ready_image, ready_runtime, ready_at')) return { rows: state.runtime ? [{ ...state.runtime }] : [] };
      if (text.startsWith('SELECT w.app_id, w.module, w.sha, w.generation')) {
        // madeForReady: the switched app tried longest ago (never tried first) with nothing for the ready runtime.
        const [runtime] = params;
        const rows = [...wasm.values()].filter((w) => w.runtime === 'wasm' && w.module
          && state.modules.get(w.module)?.runtime !== runtime && !state.made.has(`${w.module}:${runtime}`))
          .sort((x, y) => (x.runtime_tried_at ?? -1) - (y.runtime_tried_at ?? -1) || x.app_id - y.app_id)
          .slice(0, 1).map((w) => ({ ...apps.get(w.app_id), ...w }));
        return { rows };
      }
      if (text === 'UPDATE wasm_production SET runtime_tried_at = NOW() WHERE app_id = $1') {
        const w = wasm.get(params[0]);
        if (w) w.runtime_tried_at = ++state.tried;
        return { rows: [], rowCount: w ? 1 : 0 };
      }
      if (text.startsWith("UPDATE wasm_production w SET runtime = 'wasm'")) {
        const [id, generation, mod, sha] = params;
        const w = wasm.get(id);
        const a = apps.get(id);
        if (!w || w.generation !== generation || a.main_sha?.toLowerCase() !== sha || a.deploy_state === 'deploying') return { rows: [] };
        if (state.runtime?.rolling_since) return { rows: [] };
        const now = new Date();
        if (w.module !== mod) Object.assign(w, { previous_module: w.module, module_since: now });
        if (w.runtime === 'node') w.wasm_since = now;
        Object.assign(w, { runtime: 'wasm', module: mod, sha, tried_sha: sha, tried_generation: w.generation, error: null, failed_at: null, updated_at: now });
        return { rows: [{ app_id: id }] };
      }
      if (text.startsWith("UPDATE wasm_production w SET runtime = 'node'")) {
        const [id, generation, sha, reason] = params;
        const w = wasm.get(id);
        if (!w || w.generation !== generation) return { rows: [] };
        const was = w.runtime;
        Object.assign(w, { runtime: 'node', tried_sha: sha, tried_generation: generation, error: reason, failed_at: new Date(), updated_at: new Date() });
        return { rows: [{ was }] };
      }
      if (text.startsWith('DELETE FROM wasm_production')) {
        const w = wasm.get(params[0]);
        wasm.delete(params[0]);
        return { rows: w ? [{ runtime: w.runtime }] : [] };
      }
      if (text === 'SELECT app_id FROM wasm_production') return { rows: [...wasm.keys()].map((app_id) => ({ app_id })) };
      if (text.startsWith('INSERT INTO wasm_production (app_id)')) {
        if (!wasm.has(params[0])) addRow({ app_id: params[0], generation: state.generations++ });
        return { rows: [] };
      }
      if (text.startsWith("UPDATE wasm_production SET generation = nextval('wasm_production_generation_seq')")) {
        const w = wasm.get(params[0]);
        if (w) Object.assign(w, { generation: state.generations++, error: null, failed_at: null });
        return { rows: [], rowCount: w ? 1 : 0 };
      }
      throw new Error(`fakeDb: unexpected SQL: ${text}`);
    },
  };
  return { pool, apps, wasm, addApp, addRow, state };
}

// The switch's outside work, each step recorded in order.
function effects() {
  const calls = [];
  const incidents = [];
  const wakes = [];
  const held = [];
  // The databases whose Wasm login can log in, and those the job closed.
  const open = new Set();
  const closedLogins = [];
  const deps = {
    checkout: async (_row, sha) => { calls.push(['checkout', sha]); },
    needs: async () => { calls.push(['needs']); return null; },
    stylesheet: async () => { calls.push(['stylesheet']); return { css: 'body{}' }; },
    build: async (_config, _pool, { stylesheet }) => {
      calls.push(['build', !!stylesheet]);
      return { moduleHash: M2, size: 1234, stylesheet: stylesheet ? 'sent' : 'built' };
    },
    makeLogin: async (db) => { calls.push(['login', db]); open.add(db); },
    logins: {
      openWasmLogins: async () => [...open].sort(),
      closeWasmLogin: async (db) => { open.delete(db); closedLogins.push(db); },
    },
    tokens: async (_pool, appId) => ({ llm_proxy_token: `llm-${appId}`, storage_api_token: null, groups_api_token: null }),
    setup: async (_config, { app, db, moduleHash }) => {
      // Its setup runs with the settings its container would get.
      assert.equal(production.appEnv(app).USERNODE_LLM_PROXY_TOKEN, `llm-${app.app_id}`);
      calls.push(['setup', db, moduleHash]);
      return { ms: 5 };
    },
    sleep: async (ms) => { calls.push(['settle', ms]); },
    hold: async (_config, _pool, appId) => { calls.push(['hold', appId]); },
    incidents: { record: async (_pool, incident) => { incidents.push(incident); } },
    productionSleep: {
      askWake: async (_pool, appId) => { wakes.push(appId); return true; },
      hold: async (_config, _pool, appId) => { held.push(appId); return { status: 'scaled' }; },
    },
  };
  return { deps, calls, incidents, wakes, held, open, closedLogins };
}

test('switching on: built, its login made and set up before the address moves, and the container sleeps once the caches have run out', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addRow({ app_id: 7 });
  const fx = effects();
  fx.deps.setup = async (_config, { db: name, moduleHash }) => {
    fx.calls.push(['setup', name, moduleHash]);
    assert.equal(db.wasm.get(7).runtime, 'node', 'its container still serves while it is set up');
    return { ms: 5 };
  };
  const look = await production.look(ON, db.pool, { deps: fx.deps });
  assert.deepEqual(look.items, [{ target: 'app:7', gen: `g1-${SHA1}`, input: { appId: 7, generation: 1, sha: SHA1 } }]);
  assert.deepEqual(await production.switchApp(ON, db.pool, look.items[0].input, { deps: fx.deps }), { switched: true, module: M2, sha: SHA1 });
  assert.deepEqual(fx.calls, [
    ['checkout', SHA1], ['needs'], ['stylesheet'], ['build', true], ['login', 'app_grocery'], ['setup', 'app_grocery', M2],
    ['settle', production.SETTLE_MS], ['hold', 7],
  ]);
  const row = db.wasm.get(7);
  assert.deepEqual([row.runtime, row.module, row.sha, row.previous_module], ['wasm', M2, SHA1, null]);
  assert.ok(row.wasm_since && row.module_since);
  // The platform's answer is kept 5 s and the gate's decision 5 s: the container sleeps after both.
  const gateKeeps = Number(/const ANON_CACHE_MS = (\d+);/.exec(fs.readFileSync(require.resolve('../scripts/app-gate.js'), 'utf8'))[1]);
  assert.ok(production.SETTLE_MS > production.CACHE_TTL_MS + gateKeeps);
  assert.deepEqual([fx.incidents, fx.wakes], [[], []]);
  // On its commit and asleep: nothing more to do.
  fx.deps.kubernetes = { inspectApplication: async () => ({ asleep: true }) };
  const again = await production.look(ON, db.pool, { deps: fx.deps });
  assert.deepEqual([again.items, again.wasm, again.held, fx.held], [[], 1, 1, []]);
  const payload = await production.adminPayload(db.pool, ON);
  assert.deepEqual([payload.runtime.readyImage, payload.runtime.heldReason], [null, null], "production's runner runtime, none marked yet");
  const [shown] = payload.apps;
  assert.deepEqual({ ...shown, wasmSince: typeof shown.wasmSince, moduleSince: typeof shown.moduleSince, updatedAt: null }, {
    id: 7, slug: 'grocery', name: 'Grocery', runtime: 'wasm', state: 'wasm', module: M2, sha: SHA1, previousModule: null,
    commit: SHA1, wasmSince: 'string', moduleSince: 'string', error: null, failedAt: null, updatedAt: null,
  });
}));

test('a release on Wasm moves to its own module, the one before kept for a rollback, with the container left asleep', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  const since = new Date(Date.UTC(2026, 11, 1));
  db.addApp({ id: 7, main_sha: SHA2 });
  db.addRow({ app_id: 7, runtime: 'wasm', module: M1, sha: SHA1, tried_sha: SHA1, tried_generation: 1, wasm_since: since, module_since: since });
  const fx = effects();
  assert.equal((await production.adminPayload(db.pool, ON)).apps[0].state, 'releasing');
  const { items } = await production.look(ON, db.pool, { deps: fx.deps });
  assert.deepEqual(await production.switchApp(ON, db.pool, items[0].input, { deps: fx.deps }), { switched: true, module: M2, sha: SHA2 });
  assert.deepEqual(fx.calls, [['checkout', SHA2], ['needs'], ['build', false], ['login', 'app_grocery'], ['setup', 'app_grocery', M2]],
    'released asleep, its container gives no stylesheet, and it is not put to sleep again');
  const row = db.wasm.get(7);
  assert.deepEqual([row.runtime, row.module, row.previous_module, row.sha, row.wasm_since], ['wasm', M2, M1, SHA2, since]);
}));

test('a release that fails on Wasm goes back to Node: its container wakes, the admins hear of it, and that commit waits for Try again', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7, main_sha: SHA2 });
  db.addRow({ app_id: 7, runtime: 'wasm', module: M1, sha: SHA1, tried_sha: SHA1, tried_generation: 1, wasm_since: new Date() });
  const fx = effects();
  const build = fx.deps.build;
  fx.deps.build = async () => { fx.calls.push(['build']); throw new Error('esbuild: Could not resolve "sharp"'); };
  const { items } = await production.look(ON, db.pool, { deps: fx.deps });
  assert.deepEqual(items.map((item) => item.gen), [`g1-${SHA2}`]);
  const result = await production.switchApp(ON, db.pool, items[0].input, { deps: fx.deps });
  assert.deepEqual(result, { switched: false, error: 'esbuild: Could not resolve "sharp"' });
  assert.deepEqual(fx.calls, [['checkout', SHA2], ['needs'], ['build']]);
  const row = db.wasm.get(7);
  assert.deepEqual([row.runtime, row.tried_sha, row.tried_generation, row.error], ['node', SHA2, 1, 'esbuild: Could not resolve "sharp"']);
  assert.deepEqual(fx.incidents, [{
    kind: production.INCIDENT_KIND, appId: 7, detail: { why: 'esbuild: Could not resolve "sharp"', outcome: 'node', sha: SHA2 },
  }]);
  assert.equal(require('../src/services/platform-incidents').KINDS.WASM_FELL_BACK, production.INCIDENT_KIND);
  assert.deepEqual(fx.wakes, [7], 'its container is woken');
  const shown = (await production.adminPayload(db.pool, ON)).apps[0];
  assert.deepEqual([shown.state, shown.runtime, shown.error], ['failed', 'node', 'esbuild: Could not resolve "sharp"']);
  // Not tried again on that commit, and not held asleep any more...
  fx.deps.kubernetes = { inspectApplication: async () => { throw new Error('not asked'); } };
  assert.deepEqual((await production.look(ON, db.pool, { deps: fx.deps })).items, []);
  // ...until an admin asks.
  assert.equal(await production.retry(db.pool, 7), true);
  assert.equal(await production.retry(db.pool, 8), false);
  const next = (await production.look(ON, db.pool, { deps: fx.deps })).items;
  assert.deepEqual(next.map((item) => item.gen), [`g1000-${SHA2}`]);
  fx.deps.build = build;
  fx.calls.length = 0;
  assert.equal((await production.switchApp(ON, db.pool, next[0].input, { deps: fx.deps })).switched, true);
  assert.deepEqual(fx.calls.at(-1), ['hold', 7], 'back on Wasm, its container sleeps again');
  assert.deepEqual([db.wasm.get(7).module, db.wasm.get(7).previous_module], [M2, M1]);
}));

test('a switch that fails while on Node leaves the app there with why, and tells nobody', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addRow({ app_id: 7 });
  const fx = effects();
  fx.deps.needs = async () => { fx.calls.push(['needs']); return 'It uses app secrets, which Wasm does not give it (STRIPE_KEY).'; };
  const result = await production.switchApp(ON, db.pool, { appId: 7, generation: 1, sha: SHA1 }, { deps: fx.deps });
  assert.match(result.error, /app secrets/);
  assert.deepEqual(fx.calls, [['checkout', SHA1], ['needs']]);
  assert.deepEqual([db.wasm.get(7).runtime, fx.incidents, fx.wakes], ['node', [], []]);
  // A stylesheet the runner cannot make, with no running container to give it, is a reason too.
  db.addRow({ app_id: 7 });
  const fy = effects();
  fy.deps.build = async () => ({ moduleHash: M2, size: 1, stylesheet: 'failed', stylesheetReason: 'tailwindcss exited 1' });
  const styled = await production.switchApp(ON, db.pool, { appId: 7, generation: 1, sha: SHA1 }, { deps: fy.deps });
  assert.match(styled.error, /cannot make its stylesheet \(tailwindcss exited 1\).*Try again/);
  assert.ok(!fy.calls.some(([step]) => step === 'login' || step === 'setup'), 'nothing is set up');
  assert.equal(production.stylesheetVerdict({ stylesheet: 'none', stylesheetReason: 'the project has no package.json' }), null);
  assert.equal(production.stylesheetVerdict({ stylesheet: 'none', stylesheetReason: 'package.json has no build script' }), null);
  assert.match(production.stylesheetVerdict({ stylesheet: 'none', stylesheetReason: 'the stylesheet guest is not installed' }), /cannot make/);
  // What the platform knows refuses without a checkout.
  db.apps.get(7).self_hosted = true;
  db.addRow({ app_id: 7 });
  const fz = effects();
  assert.match((await production.switchApp(ON, db.pool, { appId: 7, generation: 1, sha: SHA1 }, { deps: fz.deps })).error, /Homeroom itself/);
  assert.deepEqual(fz.calls, []);
}));

test("a production pass carries the platform settings its container gets, from its tokens", () => withEnv({ PLATFORM_INTERNAL_URL: 'http://web.platform.svc:3000' }, () => {
  const env = production.appEnv({ name: 'Grocery', slug: 'grocery', llm_proxy_token: 'l'.repeat(64), storage_api_token: 's'.repeat(64), groups_api_token: 'g'.repeat(64) });
  assert.equal(env.USERNODE_APP_SLUG, 'grocery');
  assert.equal(env.USERNODE_LLM_PROXY_URL, 'http://web.platform.svc:3000/api/app-llm');
  assert.equal(env.USERNODE_LLM_PROXY_TOKEN, 'l'.repeat(64));
  assert.equal(env.USERNODE_PLATFORM_API_URL, 'http://web.platform.svc:3000/api/app-platform');
  assert.equal(env.USERNODE_PLATFORM_API_V1_URL, 'http://web.platform.svc:3000/api/app-platform/v1');
  assert.equal(env.USERNODE_STORAGE_URL, 'http://web.platform.svc:3000/api/app-storage');
  assert.equal(env.USERNODE_STORAGE_TOKEN, 's'.repeat(64));
  assert.equal(env.USERNODE_GROUPS_URL, 'http://web.platform.svc:3000/api/app-groups');
  assert.equal(env.USERNODE_GROUPS_TOKEN, 'g'.repeat(64));
  // A token it has not got leaves that feature's settings out, as a container's deploy does.
  const some = production.appEnv({ name: 'Grocery', slug: 'grocery', storage_api_token: 's'.repeat(64) });
  assert.deepEqual(Object.keys(some).filter((k) => /LLM|PLATFORM_API|GROUPS/.test(k)), []);
  assert.equal(some.USERNODE_STORAGE_TOKEN, 's'.repeat(64));
  // Each address is one the production runners let an app call (runner fetch.rs PLATFORM_APP_PATHS).
  const rs = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'wasm', 'runner', 'src', 'fetch.rs'), 'utf8');
  const allowed = JSON.parse(`[${/PLATFORM_APP_PATHS: &\[&str\] = &\[([^\]]*)\]/.exec(rs)[1]}]`);
  for (const [k, v] of Object.entries(env)) {
    if (!k.endsWith('_URL') || k === 'USERNODE_PLATFORM_ORIGIN') continue;
    const p = new URL(v).pathname;
    assert.ok(allowed.some((base) => p === base || p.startsWith(`${base}/`)), `${k} (${p}) is an address the runner lets through`);
  }
}));

test("a commit whose server code uses what Wasm lacks stays on Node, with the release check's reason (wasm-compat.js)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-needs-'));
  const write = (rel, text) => fs.writeFileSync(path.join(dir, rel), text);
  const noSecrets = { query: async () => ({ rows: [] }) };
  const config = { dataEncryptionKey: 'k'.repeat(64) };
  try {
    write('server.js', "const express = require('express');\nmodule.exports = express();");
    assert.equal(await production.needs(config, noSecrets, { id: 7 }, dir), null);
    write('server.js', "const k = process.env.USERNODE_LLM_PROXY_URL;\nrows.sort((a, b) => a.n.localeCompare(b.n));");
    const why = await production.needs(config, noSecrets, { id: 7 }, dir);
    assert.match(why, /^Its server code uses what Wasm does not give it yet\./);
    assert.doesNotMatch(why, /USERNODE_LLM_PROXY_URL/, 'a production pass carries the platform settings');
    assert.match(why, /localeCompare \(server\.js:2\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a commit whose server code keeps values between requests stays on Node, with the state check\'s reason (wasm-state-guard.js)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-needs-'));
  const write = (rel, text) => fs.writeFileSync(path.join(dir, rel), text);
  const noSecrets = { query: async () => ({ rows: [] }) };
  const config = { dataEncryptionKey: 'k'.repeat(64) };
  try {
    write('server.js', "let cache = null;\napp.get('/n', async (req, res) => { cache = await load(); res.json(cache); });");
    const why = await production.needs(config, noSecrets, { id: 7 }, dir);
    assert.match(why, /^Its server code keeps values in memory between requests/);
    assert.match(why, /`cache` \(server\.js:1\), assigned at server\.js:2/);
    write('server.js', "// homeroom: per instance, a connection this process holds\nlet cache = null;\napp.get('/n', async (req, res) => { cache = await load(); res.json(cache); });");
    assert.equal(await production.needs(config, noSecrets, { id: 7 }, dir), null);
    // What Wasm lacks is said first: it is the one a release cannot get past.
    write('server.js', "let n = 0;\napp.get('/n', (req, res) => { n++; res.json([].sort((a, b) => a.localeCompare(b))); });");
    assert.match(await production.needs(config, noSecrets, { id: 7 }, dir), /^Its server code uses what Wasm does not give it yet\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a switch waits for a release under way, and one overtaken by the list or a release changes nothing', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7, deploy_state: 'deploying' });
  db.addRow({ app_id: 7 });
  const fx = effects();
  assert.deepEqual((await production.look(ON, db.pool, { deps: fx.deps })).items, [], 'no target while it deploys');
  await assert.rejects(production.switchApp(ON, db.pool, { appId: 7, generation: 1, sha: SHA1 }, { deps: fx.deps }), /release under way/);
  db.apps.get(7).deploy_state = null;
  assert.deepEqual(await production.switchApp(ON, db.pool, { appId: 7, generation: 2, sha: SHA1 }, { deps: fx.deps }), { skipped: 'moved_on' });
  assert.deepEqual(await production.switchApp(ON, db.pool, { appId: 7, generation: 1, sha: SHA2 }, { deps: fx.deps }), { skipped: 'moved_on' });
  assert.deepEqual(await production.switchApp(OFF, db.pool, { appId: 7, generation: 1, sha: SHA1 }, { deps: fx.deps }), { skipped: 'off' });
  assert.deepEqual(fx.calls, []);
  // Released while it was being set up: the next run switches to that release.
  fx.deps.setup = async () => { db.apps.get(7).main_sha = SHA3; return { ms: 1 }; };
  assert.deepEqual(await production.switchApp(ON, db.pool, { appId: 7, generation: 1, sha: SHA1 }, { deps: fx.deps }), { skipped: 'moved_on' });
  assert.deepEqual([db.wasm.get(7).runtime, fx.incidents, fx.calls.some(([step]) => step === 'hold')], ['node', [], false]);
  assert.deepEqual((await production.look(ON, db.pool, { deps: fx.deps })).items.map((item) => item.gen), [`g1-${SHA3}`]);
}));

test('a switch in flight when a runner roll begins changes nothing, none starts while it is under way, and each is asked again once it ends', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addRow({ app_id: 7 });
  const fx = effects();
  const { items: [item] } = await production.look(ON, db.pool, { deps: fx.deps });
  assert.equal(item.gen, `g1-${SHA1}`, 'no roll ever: the generation as before');
  // The roll is marked under way while the switch builds on the old runners: its write refuses.
  fx.deps.build = async () => {
    db.state.runtime = { rolling_since: new Date(), rolling_image: 'r@sha256:9', rolling_runtime: 'b'.repeat(16) };
    return { moduleHash: M2, size: 1, stylesheet: 'built' };
  };
  assert.deepEqual(await production.switchApp(ON, db.pool, item.input, { deps: fx.deps }), { skipped: 'moved_on' });
  assert.deepEqual([db.wasm.get(7).runtime, db.wasm.get(7).module, fx.incidents], ['node', null, []]);
  assert.ok(!fx.calls.some(([step]) => step === 'hold'), 'its container is not put to sleep');
  // While it is under way: no target, and a target already handed out does not start.
  const rolling = await production.look(ON, db.pool, { deps: fx.deps });
  assert.deepEqual([rolling.items, rolling.rolling], [[], true]);
  fx.calls.length = 0;
  assert.deepEqual(await production.switchApp(ON, db.pool, item.input, { deps: fx.deps }), { skipped: 'rolling' });
  assert.deepEqual(fx.calls, []);
  // Over: the same commit and generation are asked for again, under the roll's own generation.
  const readyAt = new Date(Date.UTC(2026, 11, 7, 18, 0, 0));
  db.state.runtime = { ready_image: 'r@sha256:9', ready_runtime: 'b'.repeat(16), ready_at: readyAt, rolling_since: null };
  const after = await production.look(ON, db.pool, { deps: { ...fx.deps, check: async () => { throw new Error('nothing switched to check'); } } });
  assert.deepEqual(after.items.map((x) => x.gen), [`g1-${SHA1}-r${readyAt.getTime() / 1000}`]);
  fx.deps.build = async () => ({ moduleHash: M2, size: 1, stylesheet: 'built' });
  assert.equal((await production.switchApp(ON, db.pool, after.items[0].input, { deps: fx.deps })).switched, true);
}));

test("each run has one switched app's module made for the ready runtime when none is stored; one that cannot be made goes back to Node", () => withEnv(ON_ENV, async () => {
  const R = 'b'.repeat(16);
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addApp({ id: 9, slug: 'notes' });
  db.addRow({ app_id: 7, runtime: 'wasm', module: M1, sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  db.addRow({ app_id: 9, runtime: 'wasm', module: M3, sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  db.state.modules.set(M3, { runtime: R });
  db.state.runtime = { ready_image: 'r@sha256:9', ready_runtime: R, ready_at: new Date() };
  const fx = effects();
  fx.deps.kubernetes = { inspectApplication: async () => ({ asleep: true }) };
  const asked = [];
  const stored = [];
  fx.deps.runnerOrigin = () => 'http://usernode-wasm-prod-runner.social-apps.svc:3000';
  fx.deps.storeMade = async (_pool, made) => { stored.push(made); db.state.made.set(`${made.from}:${made.runtime}`, 'x'); };
  fx.deps.check = async ({ origin, mod, runtime, env, app }) => {
    asked.push([origin, mod, runtime, env.USERNODE_ENV, env.USERNODE_APP_SLUG, app]);
    return { ok: true, sha: 'f'.repeat(64), bytes: Buffer.from('made'), runtime, made: true };
  };
  const first = await production.look(ON, db.pool, { deps: fx.deps });
  assert.deepEqual(first.made, { app: 7, made: true });
  assert.deepEqual(asked, [['http://usernode-wasm-prod-runner.social-apps.svc:3000', M1, R, 'production', 'grocery', 7]],
    "the module of the runtime's own (notes) is not asked for");
  assert.deepEqual(stored.map((m) => [m.from, m.runtime, m.appId]), [[M1, R, 7]]);
  // Nothing left: nothing asked.
  assert.equal((await production.look(ON, db.pool, { deps: fx.deps })).made, undefined);
  assert.equal(asked.length, 1);
  // A start that threw only for want of a database passes: kept with why, never back to Node.
  const M4 = 'd'.repeat(64);
  db.addApp({ id: 13, slug: 'kasirku' });
  db.addRow({ app_id: 13, runtime: 'wasm', module: M4, sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  fx.deps.check = async ({ runtime }) => ({ ok: true, sha: 'e'.repeat(64), bytes: Buffer.from('made'), runtime, made: true,
    check: 'inconclusive', checkReason: 'Error: no rows in products' });
  assert.deepEqual((await production.look(ON, db.pool, { deps: fx.deps })).made, { app: 13, made: true, inconclusive: 'Error: no rows in products' });
  assert.deepEqual(stored.map((m) => [m.from, m.check, m.checkReason]).slice(-1), [[M4, 'inconclusive', 'Error: no rows in products']]);
  assert.deepEqual([stored[0].check, stored[0].checkReason], ['started', null]);
  assert.deepEqual([db.wasm.get(13).runtime, fx.incidents, fx.wakes], ['wasm', [], []]);
  // A failure that may pass (a runner of the old runtime still answering) waits for the next run.
  db.addApp({ id: 11, slug: 'recipes' });
  db.addRow({ app_id: 11, runtime: 'wasm', module: M2, sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  fx.deps.check = async () => ({ ok: false, refused: false, reason: 'the runner answered for runtime aaaaaaaaaaaaaaaa' });
  assert.match((await production.look(ON, db.pool, { deps: fx.deps })).made.waits, /runtime a{16}/);
  assert.deepEqual([db.wasm.get(11).runtime, fx.incidents], ['wasm', []]);
  // One that cannot be made or started: back on Node with why.
  fx.deps.check = async () => ({ ok: false, refused: true, reason: 'ReferenceError: require is not defined' });
  assert.deepEqual((await production.look(ON, db.pool, { deps: fx.deps })).made, { app: 11, fellBack: true });
  assert.equal(db.wasm.get(11).runtime, 'node');
  assert.match(db.wasm.get(11).error, /^Its module cannot be made again or started on production's runner runtime \(b{16}\): ReferenceError/);
  assert.deepEqual([fx.incidents.map((i) => i.appId), fx.wakes], [[11], [11]]);
  // One whose making keeps failing for a reason that may pass never blocks
  // the others: the app tried longest ago goes first.
  db.addApp({ id: 15, slug: 'ledger' });
  db.addApp({ id: 17, slug: 'quiz' });
  db.addRow({ app_id: 15, runtime: 'wasm', module: 'e'.repeat(64), sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  db.addRow({ app_id: 17, runtime: 'wasm', module: 'f'.repeat(64), sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  fx.deps.check = async ({ app }) => ({ ok: false, refused: false, reason: `no answer for ${app}` });
  const order = [];
  for (let i = 0; i < 3; i += 1) order.push((await production.look(ON, db.pool, { deps: fx.deps })).made.app);
  assert.deepEqual(order, [15, 17, 15]);
  // No ready runtime yet, or a roll under way: nothing asked.
  for (const runtime of [null, { ready_runtime: R, rolling_since: new Date() }]) {
    db.state.runtime = runtime;
    db.state.made.clear();
    assert.equal((await production.look(ON, db.pool, { deps: { ...fx.deps, check: async () => { throw new Error('not asked'); } } })).made, undefined);
  }
}));

test('where this deploy cannot serve from Wasm, every switched app goes back to Node and its container wakes', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addApp({ id: 9, slug: 'notes' });
  db.addRow({ app_id: 7, runtime: 'wasm', module: M1, sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  db.addRow({ app_id: 9 });
  const fx = effects();
  fx.open.add('app_grocery');
  assert.deepEqual(await production.look(OFF, db.pool, { deps: fx.deps }), { off: true, why: 'WASM_PRODUCTION is off', listed: 2, closed: ['app_grocery'] });
  assert.deepEqual([...fx.open], [], 'nothing is served from Wasm: no login stays open');
  assert.deepEqual([db.wasm.get(7).runtime, db.wasm.get(9).runtime], ['node', 'node']);
  assert.match(db.wasm.get(7).error, /Wasm in production is off on this deploy: WASM_PRODUCTION is off/);
  assert.equal(db.wasm.get(9).error, null, 'an app not yet switched is left as it was');
  assert.deepEqual([fx.incidents.map((i) => i.appId), fx.wakes], [[7], [7]]);
}));

test('a Wasm login is open only while Wasm serves its app or is about to: closed on a failure and off the list, opened by the next switch', () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addApp({ id: 9, slug: 'notes' });
  db.addApp({ id: 11, slug: 'recipes' });
  db.addRow({ app_id: 7, runtime: 'wasm', module: M1, sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  db.addRow({ app_id: 9, tried_sha: SHA1, tried_generation: 1, error: 'It uses app secrets' });
  db.addRow({ app_id: 11 });
  const fx = effects();
  for (const name of ['app_grocery', 'app_notes', 'app_recipes', 'app_gone']) fx.open.add(name);
  const look = await production.look(ON, db.pool, { deps: fx.deps });
  assert.deepEqual(look.closed, ['app_gone', 'app_notes'], 'failed on this commit, or off the list');
  assert.deepEqual([...fx.open].sort(), ['app_grocery', 'app_recipes'], 'served, or its switch owed');
  assert.deepEqual(look.items.map((item) => item.input.appId), [11]);
  // Try again: owed once more, so kept, and the switch opens it before the setup.
  assert.equal(await production.retry(db.pool, 9), true);
  const again = await production.look(ON, db.pool, { deps: fx.deps });
  assert.equal(again.closed, undefined);
  const item = again.items.find((x) => x.input.appId === 9);
  assert.equal((await production.switchApp(ON, db.pool, item.input, { deps: fx.deps })).switched, true);
  assert.ok(fx.open.has('app_notes'));
  assert.ok(fx.calls.findIndex((c) => c[0] === 'login') < fx.calls.findIndex((c) => c[0] === 'setup'));
  // A failure to read or close the logins never holds up the job.
  fx.deps.logins = { openWasmLogins: async () => { throw new Error('connection reset'); }, closeWasmLogin: async () => { throw new Error('not asked'); } };
  assert.ok(Array.isArray((await production.look(ON, db.pool, { deps: fx.deps })).items));
  fx.deps.logins = { openWasmLogins: async () => ['app_gone'], closeWasmLogin: async () => { throw new Error('permission denied'); } };
  assert.equal((await production.look(ON, db.pool, { deps: fx.deps })).closed, undefined);
}));

test("a switched app's container found running is put back to sleep; a failure to is tried again next run", () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addRow({ app_id: 7, runtime: 'wasm', module: M1, sha: SHA1, tried_sha: SHA1, tried_generation: 1 });
  const fx = effects();
  fx.deps.kubernetes = { inspectApplication: async (_config, name) => { assert.equal(name, 'sv-app-7-grocery'); return { asleep: false }; } };
  assert.equal((await production.look(ON, db.pool, { deps: fx.deps })).held, 1);
  assert.deepEqual(fx.held, [7]);
  fx.deps.productionSleep.hold = async () => { throw new Error('conflict'); };
  assert.equal((await production.look(ON, db.pool, { deps: fx.deps })).held, 0);
}));

test("the admin's list: adding asks for a switch; removing puts the app back on Node at once", async () => withEnv(ON_ENV, async () => {
  const db = fakeDb();
  db.addApp({ id: 7 });
  db.addApp({ id: 9, slug: 'notes' });
  const fx = effects();
  assert.deepEqual(await production.applyList(ON, db.pool, { ids: [7, 9] }, { deps: fx.deps }), { added: [7, 9], removed: [] });
  assert.deepEqual([...db.wasm.keys()], [7, 9]);
  Object.assign(db.wasm.get(7), { runtime: 'wasm', module: M1, sha: SHA1 });
  const generations = [...db.wasm.values()].map((w) => w.generation);
  assert.deepEqual(await production.applyList(ON, db.pool, { ids: [] }, { deps: fx.deps }), { added: [], removed: [7, 9] });
  assert.deepEqual([db.wasm.size, fx.wakes], [0, [7]], 'only the one Wasm served is woken');
  // Put back, it gets a generation no earlier row had.
  await production.applyList(ON, db.pool, { ids: [7] }, { deps: fx.deps });
  assert.ok(!generations.includes(db.wasm.get(7).generation));
  assert.equal(production.validate([7, 9]), null);
  assert.match(production.validate('7'), /list/);
  assert.match(production.validate([0]), /project ids/);
  assert.match(production.validate(Array.from({ length: production.MAX_APPS + 1 }, (_, i) => i + 1)), /At most 20/);
  const app = { id: 7, slug: 'grocery', status: 'running', runtime_kind: 'kubernetes', self_hosted: false };
  assert.equal(production.refusal(ON, app), null);
  assert.match(production.refusal(ON, { ...app, status: 'stopped' }), /not running/);
  assert.match(production.refusal(ON, { ...app, runtime_kind: 'docker' }), /Kubernetes/);
  assert.match(production.refusal(ON, { ...app, slug: 'x'.repeat(60) }), /too long/);
  assert.match(production.refusal({ ...ON, appSleepExcludedApps: { 7: 'the demo' } }, app), /kept awake .*the demo/);
}));

// ── Its container, held asleep ─────────────────────────────────────────

test('a deploy of a switched app leaves its container asleep and waits for no Pod', async (t) => {
  t.after(() => kubernetes._setClientsForTest(null));
  kubernetes._resetPlatformAssetBackendForTest();
  const notFound = () => Object.assign(new Error('not found'), { code: 404 });
  let deployment = null;
  const reads = [];
  const missing = async () => { throw notFound(); };
  const record = async ({ body }) => body;
  kubernetes._setClientsForTest({
    core: { readNamespacedSecret: missing, createNamespacedSecret: record, readNamespacedService: missing, createNamespacedService: record },
    apps: {
      readNamespacedDeployment: async ({ name }) => {
        if (!deployment || name !== deployment.metadata.name) throw notFound();
        reads.push(name);
        return { ...deployment, metadata: { ...deployment.metadata, name, generation: 1 }, status: { observedGeneration: 1, replicas: 0 } };
      },
      createNamespacedDeployment: async ({ body }) => { deployment = body; return body; },
    },
    networking: { readNamespacedIngress: missing, createNamespacedIngress: record },
  });
  const config = { appRuntime: 'kubernetes', kubernetes: {
    appNamespace: 'social-apps', appDomain: 'apps.example.test', generatedAppServiceAccount: 'social-generated-app', ingressClassName: 'cilium',
  } };
  const asleepAt = '2026-12-07 12:00:00+00';
  const result = await require('../src/services/application-runtime').deploy(config, {
    app: { id: 7, slug: 'grocery' }, environment: 'production', imageRef: 'ghcr.io/example/grocery@sha256:feed', env: {}, asleepAt,
  });
  assert.equal(result.asleep, true);
  assert.equal(deployment.spec.replicas, 0);
  assert.equal(deployment.metadata.annotations[sleep.ANNOTATION], new Date(asleepAt).toISOString());
  assert.ok(sleep.isAsleep(deployment), 'health and heal read it as a sleeping app');
  assert.deepEqual(reads, [], 'no wait for a Pod that is not meant to start');
  await assert.rejects(kubernetes.deployApplication(config, {
    app: { id: 7, slug: 'grocery' }, environment: 'staging', sessionId: 4, imageRef: 'ghcr.io/example/grocery@sha256:feed', env: {}, asleepAt,
  }), /Only a production deploy/);
});

test('a wake is refused while Wasm serves the app, the idle sweep never wakes it, and a deploy finds it asleep', () => withEnv(ON_ENV, async () => {
  const locks = { withSessionLock: async (_pool, _key, fn) => fn() };
  const scaled = [];
  const k8s = {
    readProductionForSleep: async () => ({ metadata: { uid: 'u', resourceVersion: '1' } }),
    scaleProductionForSleep: async (_config, _deployment, replicas) => { scaled.push(replicas); return 'scaled'; },
    waitForPreview: async () => {},
  };
  const sleeper = (onWasm) => ({ query: async (sql) => {
    if (/^\s*SELECT a\.id, a\.slug, a\.runtime_name, s\.asleep_at/.test(sql)) {
      return { rows: [{ id: 7, slug: 'grocery', runtime_name: 'sv-app-7-grocery', asleep_at: '2026-12-07 12:00:00+00', deployment_uid: 'u', on_wasm: onWasm }] };
    }
    return { rows: [], rowCount: 1 };
  } });
  assert.deepEqual(await sleep.wake(ON, sleeper(true), 7, { deps: { kubernetes: k8s, locks } }), { status: 'held' });
  assert.deepEqual(scaled, []);
  // Where Wasm in production is off the mark means nothing: the app is woken as any other.
  assert.deepEqual(await sleep.wake(OFF, sleeper(true), 7, { deps: { kubernetes: k8s, locks } }), { status: 'started' });
  assert.deepEqual(await sleep.wake(ON, sleeper(false), 7, { deps: { kubernetes: k8s, locks } }), { status: 'started' });
  assert.deepEqual(scaled, [1, 1]);

  // The sweep wakes sleepers an exception covers, but never one Wasm holds.
  const woken = [];
  const sweepPool = { query: async (sql) => {
    if (/FROM apps a JOIN app_runtime_sleep s/.test(sql)) {
      return { rows: [7, 8].map((id) => ({ id, slug: `a${id}`, runtime_name: `sv-app-${id}`, asleep_at: '2026-12-07 12:00:00+00' })) };
    }
    if (/SELECT app_id FROM wasm_production WHERE runtime = 'wasm'/.test(sql)) return { rows: [{ app_id: 7 }] };
    return { rows: [] };
  } };
  const summary = await sleep.sweep({ ...ON, appSleepExcludedApps: { 7: 'kept', 8: 'kept' } }, sweepPool, { deps: {
    workflow: { reportAppWake: async (id) => { woken.push(id); } },
    kubernetes: { appGateActivity: async () => { throw new Error('not needed'); } },
  } });
  assert.deepEqual([woken, summary.waking], [[8], 1]);

  // A release reads whether its container is held asleep, and records nothing.
  const seen = [];
  const deployPool = { query: async (sql, params) => { seen.push(sql); return { rows: [{ asleep_at: '2026-12-07 12:00:00+00' }] }; } };
  assert.equal(await sleep.holdForDeploy(ON, deployPool, 7, { deps: { locks } }), '2026-12-07 12:00:00+00');
  assert.ok(seen.every((sql) => /^\s*SELECT/.test(sql)));
  assert.equal(await sleep.holdForDeploy(OFF, deployPool, 7, { deps: { locks } }), null);
  assert.equal(seen.length, 1, 'nothing read where Wasm in production is off');
}));

// ── Its own pool: runners and data service ────────────────────────────

test("production has its own runners and data service: each holds only production's key, token and address, and no preview runs there", () => withEnv({ ...ON_ENV, WASM_TEST_HOOKS: '1' }, () => {
  const { wasmRunnerManifest, wasmDataManifest, wasmServiceManifests } = kubernetes._wasmManifestsForTest;
  const cfg = { generatedAppServiceAccount: 'social-generated-app', wasmRunnerImage: 'r@sha256:1', wasmDataImage: 'd@sha256:2',
    wasmRuntimeClass: 'kata', wasmRunnerReplicas: 2, wasmProdRunnerReplicas: 3 };
  const envOf = (deployment) => new Map(deployment.spec.template.spec.containers[0].env.map((e) => [e.name, e]));
  const secretsOf = (env) => new Set([...env.values()].map((e) => e.valueFrom?.secretKeyRef?.name).filter(Boolean));
  const data = envOf(wasmDataManifest({ namespace: 'social-apps', cfg, name: production.DATA_NAME, pgHost: '10.0.0.9', pgPort: 5432, production: true }));
  assert.equal(data.get('WASM_DATA_MODE').value, 'production');
  assert.deepEqual(secretsOf(data), new Set(['usernode-wasm-prod-keys']), "production's data service reads production's own Secret alone");
  assert.equal(data.get('WASM_PG_HOST').value, '10.0.0.9');
  assert.equal(data.get('CAP').value, '40');
  const previewData = envOf(wasmDataManifest({ namespace: 'social-apps', cfg, name: previews.DATA_NAME, pgHost: '10.0.0.5', pgPort: 5432 }));
  assert.equal(previewData.has('WASM_DATA_MODE'), false);
  assert.deepEqual(secretsOf(previewData), new Set(['usernode-wasm-keys']));

  // The previews' runners: the previews' key, data service and token, and
  // nothing of production's.
  const previewRunner = wasmRunnerManifest({ namespace: 'social-apps', cfg, name: previews.RUNNER_NAME, platformUrl: 'http://platform' });
  const pr = envOf(previewRunner);
  assert.deepEqual(secretsOf(pr), new Set(['usernode-wasm-keys']));
  assert.equal(pr.get('WASM_DATA_ADDR').value, `${previews.DATA_NAME}-pods.social-apps.svc:3000`);
  assert.equal([...pr.keys()].some((k) => k.startsWith('WASM_PROD_')), false, "a previews' runner never learns production's key or data service");
  assert.equal(pr.get('WASM_TEST_HOOKS').value, '1');
  assert.equal(pr.has('WASM_PLATFORM_URL'), false, "a preview's app never calls the platform's addresses for apps");
  assert.equal(previewRunner.spec.replicas, 2);

  // Production's runners: production's key, data service and token, from
  // production's Secret alone, never test hooks, a node each apart from
  // the previews' (their anti-affinity counts only their own pool).
  const prodRunner = wasmRunnerManifest({ namespace: 'social-apps', cfg, name: production.RUNNER_NAME, platformUrl: 'http://platform', production: true });
  const r = envOf(prodRunner);
  assert.equal(prodRunner.metadata.name, 'usernode-wasm-prod-runner');
  assert.deepEqual(secretsOf(r), new Set(['usernode-wasm-prod-keys']));
  assert.deepEqual(r.get('WASM_PROD_PASS_PUBKEY').valueFrom.secretKeyRef, { name: 'usernode-wasm-prod-keys', key: 'pass-pubkey' });
  assert.equal(r.get('WASM_PROD_DATA_ADDR').value, `${production.DATA_NAME}-pods.social-apps.svc:3000`);
  assert.deepEqual(r.get('WASM_RUNNER_TOKEN').valueFrom.secretKeyRef, { name: 'usernode-wasm-prod-keys', key: 'runner-token' });
  assert.equal(r.has('WASM_PASS_PUBKEY') || r.has('WASM_DATA_ADDR'), false, 'the runner refuses both sides at once');
  assert.equal([...r.keys()].some((k) => /DB_SECRET/.test(k)), false, 'a runner never holds a database secret');
  assert.equal(r.get('WASM_TEST_HOOKS').value, '0', 'never on production, whatever the deploy says');
  assert.equal(r.get('WASM_PLATFORM_URL').value, 'http://platform', "a switched app calls the platform's addresses for apps, as its container does");
  assert.equal(prodRunner.spec.replicas, 3);
  assert.equal(prodRunner.spec.template.spec.runtimeClassName, 'kata');
  const apart = prodRunner.spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0];
  assert.deepEqual(apart.labelSelector.matchLabels, { 'social.usernode.io/runtime-name': production.RUNNER_NAME });
  assert.deepEqual(prodRunner.spec.selector.matchLabels, { 'social.usernode.io/runtime-name': production.RUNNER_NAME });

  // Its rooms runners are production's runner over again, let in wherever it
  // is, and told apart from it by their runtime name alone.
  const { wasmRoomsManifest } = kubernetes._wasmManifestsForTest;
  const rooms = wasmRoomsManifest({ namespace: 'social-apps', cfg, image: 'r@sha256:9', platformUrl: 'http://platform' });
  assert.equal(rooms.metadata.name, production.ROOMS_NAME);
  assert.equal(rooms.spec.replicas, 2);
  assert.equal(rooms.spec.template.spec.containers[0].image, 'r@sha256:9');
  assert.equal(rooms.spec.template.metadata.labels['app.kubernetes.io/name'], production.RUNNER_NAME);
  for (const labels of [rooms.spec.selector.matchLabels, rooms.spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0].labelSelector.matchLabels]) {
    assert.deepEqual(labels, { 'social.usernode.io/runtime-name': production.ROOMS_NAME });
  }
  const own = envOf(rooms);
  assert.equal(own.get('WASM_APP_MAX_REQUESTS').value, '200');
  own.delete('WASM_APP_MAX_REQUESTS');
  assert.deepEqual(own, r, 'its keys, services and limits are the same');

  const names = (production_) => wasmServiceManifests('social-apps', { production: production_ }).map((s) => s.metadata.name);
  assert.deepEqual(names(true).filter((n) => !names(false).includes(n)),
    [production.RUNNER_NAME, production.DATA_NAME, `${production.RUNNER_NAME}-pods`, `${production.DATA_NAME}-pods`]);
  const served = wasmServiceManifests('social-apps', { production: true, tables: true });
  for (const [name, clusterIP] of [[production.ROOMS_NAME, undefined], [`${production.ROOMS_NAME}-pods`, 'None']]) {
    const found = served.find((x) => x.metadata.name === name);
    assert.deepEqual([found.spec.selector, found.spec.clusterIP], [{ 'social.usernode.io/runtime-name': production.ROOMS_NAME }, clusterIP]);
  }
}));

// An app verifies a guest's token with USERNODE_GUEST_JWT_PUBLIC_KEY, which
// every container gets (app-identity-env.js). The runners never had it, so
// on Wasm The Best Color took its guests for strangers and refused their
// reads (7 Dec 2026). Both pools now get it from their own Secret, where
// guests exist, and the runner hands it to every app.
test("both pools' runners get the guest tokens' key, as every app container does, from their own Secret", () => withEnv({
  ...ON_ENV, IFRAME_JWT_PUBLIC_KEY: 'identity-pem', USERNODE_JWT_PUBLIC_KEY: undefined,
  EDGE_JWT_SECRET: 'wasm-guest-key-test-edge-secret-0123456789abcdef',
}, () => {
  const { wasmRunnerManifest, wasmIdentityKeys } = kubernetes._wasmManifestsForTest;
  const platformJwt = require('../src/services/platform-jwt');
  const jwt = require('jsonwebtoken');
  const cfg = { generatedAppServiceAccount: 'social-generated-app', wasmRunnerImage: 'r@sha256:1', wasmRuntimeClass: 'kata' };
  for (const [name, secret, isProduction] of [[previews.RUNNER_NAME, 'usernode-wasm-keys', false], [production.RUNNER_NAME, 'usernode-wasm-prod-keys', true]]) {
    const env = new Map(wasmRunnerManifest({ namespace: 'social-apps', cfg, name, platformUrl: 'http://platform', production: isProduction })
      .spec.template.spec.containers[0].env.map((e) => [e.name, e]));
    assert.deepEqual(env.get('USERNODE_GUEST_JWT_PUBLIC_KEY').valueFrom.secretKeyRef, { name: secret, key: 'guest-pubkey', optional: true }, name);
  }

  // The Secrets' identity keys: the signed-in key, and the guest key that checks a guest token the gate signs.
  const keys = wasmIdentityKeys();
  assert.deepEqual(Object.keys(keys), ['identity-pubkey', 'guest-pubkey']);
  assert.equal(keys['identity-pubkey'], 'identity-pem');
  assert.equal(keys['guest-pubkey'], platformJwt.guestPublicKeyPem());
  const claims = jwt.verify(platformJwt.signGuestToken({ appId: 7 }), keys['guest-pubkey'], { algorithms: ['ES256'] });
  assert.equal(claims.guest, true);

  // Where there are no guests (no edge secret: a staging copy), no key, and the runner starts without it, as an app's container does.
  const saved = process.env.EDGE_JWT_SECRET;
  delete process.env.EDGE_JWT_SECRET;
  try {
    assert.deepEqual(wasmIdentityKeys(), { 'identity-pubkey': 'identity-pem' });
    delete process.env.IFRAME_JWT_PUBLIC_KEY;
    assert.throws(() => wasmIdentityKeys(), /identity public key is not set/);
  } finally { process.env.EDGE_JWT_SECRET = saved; }
}));

test("production's builds, setups and module reads go to production's runners with production's own token", () => withEnv({ ...ON_ENV, WASM_RUNNER_TOKEN: 't'.repeat(40) }, async () => {
  const token = production.runnerToken();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, process.env.WASM_RUNNER_TOKEN);
  const der = prodKey.privateKey.export({ format: 'der', type: 'pkcs8' });
  assert.equal(token, crypto.createHmac('sha256', der).update('usernode-wasm-prod-runner-token').digest('hex'),
    'derived from the production pass key, which no runner holds');
  assert.equal(kubernetes.wasmRunnerOrigin(ON, { production: true }), 'http://usernode-wasm-prod-runner.social-apps.svc:3000');
  assert.equal(kubernetes.wasmRunnerOrigin(ON), `http://${previews.RUNNER_NAME}.social-apps.svc:3000`);

  const runtime = require('../src/services/wasm-runtime');
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    sent.push({ url: String(url), auth: init.headers.authorization });
    if (String(url).endsWith('/_wasm/setup')) return new Response(JSON.stringify({ ok: true, ms: 5 }), { status: 200 });
    return new Response(Buffer.from('module'), { status: 200 });
  };
  try {
    const noWasm = { ...ON, wasmPreviews: { mode: 'off' } }; // ensureWasmBackends makes nothing here
    const pool = { query: async () => ({ rows: [] }) };
    await runtime.buildModule(noWasm, pool, { app: { id: 7 }, archive: Buffer.from('tar'), production: true });
    await runtime.runSetup(noWasm, 'pass', { production: true });
    await runtime.buildModule(noWasm, pool, { app: { id: 7 }, archive: Buffer.from('tar') });
  } finally { global.fetch = realFetch; }
  assert.deepEqual(sent, [
    { url: 'http://usernode-wasm-prod-runner.social-apps.svc:3000/_wasm/build', auth: `Bearer ${token}` },
    { url: 'http://usernode-wasm-prod-runner.social-apps.svc:3000/_wasm/setup', auth: `Bearer ${token}` },
    { url: `http://${previews.RUNNER_NAME}.social-apps.svc:3000/_wasm/build`, auth: `Bearer ${'t'.repeat(40)}` },
  ]);

  // The module reads take either pool's token, and nothing else.
  const routes = require('../src/routes/wasm-internal')(ON);
  const handler = routes.stack.find((l) => l.route?.path === '/internal/wasm/modules/:sha256').route.stack[0].handle;
  const status = async (authorization) => {
    let code = null;
    const res = { status(c) { code = c; return this; }, end() { return this; }, set() { return this; }, send() { code = code || 200; return this; } };
    // Not a hash: a let-in read answers 404 without asking the database.
    await handler({ headers: { authorization }, params: { sha256: 'nope' } }, res);
    return code;
  };
  assert.equal(await status(`Bearer ${'x'.repeat(40)}`), 401);
  assert.equal(await status('Bearer '), 401);
  assert.equal(await status(`Bearer ${token}`), 404);
  assert.equal(await status(`Bearer ${'t'.repeat(40)}`), 404);
}));

test("the platform's own calls to a switched app (shell probe, erasure, design bot) go to production's runners with a pass, never to its sleeping container", () => withEnv(ON_ENV, async () => {
  const { productionTarget } = require('../src/services/application-runtime');
  const now = Date.now();
  const app = { id: 7, slug: 'grocery', runtime_kind: 'kubernetes', runtime_name: 'sv-app-7-grocery' };
  const env = { USERNODE_APP_SLUG: 'grocery' };
  const switched = {
    servingFor: async (_pool, id) => (id === 7 ? { mod: M1, db: 'app_grocery', env } : null),
    signPass: production.signPass,
  };
  const pool = {};
  // No runner listed (the headless Service empty, or its name not found): the
  // runner Service, which reaches any ready runner.
  const read = await productionTarget(ON, pool, app, { production: { ...switched, runnerAddresses: async () => [] } });
  assert.equal(read.origin, 'http://usernode-wasm-prod-runner.social-apps.svc:3000');
  const asked = [];
  assert.deepEqual(await production.runnerAddresses(ON, { lookupRunners: async (host) => { asked.push(host); return ['10.0.0.9']; } }), ['10.0.0.9']);
  assert.deepEqual(asked, ['usernode-wasm-prod-runner-pods.social-apps.svc'], "the runners are read from production's headless Service");
  assert.deepEqual(Object.keys(read.headers), ['x-usernode-pass'], 'a read gets no operation ID');
  const pass = read.headers['x-usernode-pass'];
  assert.ok(signedBy(pass, prodKey), "a production pass, which production's runners check");
  const claims = claimsOf(pass);
  assert.deepEqual({ app: claims.app, ses: claims.ses, mod: claims.mod, db: claims.db, user: claims.user, scope: claims.scope, env: claims.env },
    { app: 7, ses: 0, mod: M1, db: 'app_grocery', user: null, scope: 'req', env }, 'its module and database, as the gate names them, and no one signed in');
  assert.ok(claims.exp - now / 1000 <= 301, 'five minutes, as long as a request may last: each round of requests asks again');

  // A write carries an operation ID, as the gate gives every one.
  const write = await productionTarget(ON, pool, app, { write: true, production: switched });
  assert.match(write.headers['x-usernode-op'], /^[0-9a-f-]{36}$/);
  assert.notEqual(write.headers['x-usernode-op'], (await productionTarget(ON, pool, app, { write: true, production: switched })).headers['x-usernode-op']);

  // With runners listed, the one the gate sends the app's database to: its
  // pages' live updates are there, so a write sent anywhere else reaches none
  // of them. The same runner for a read and a write, whatever order the list
  // comes in.
  const { highestFor } = require('../src/services/wasm-runner-choice');
  const addrs = ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4'];
  const gates = highestFor('db:app_grocery', addrs);
  const erase = await productionTarget(ON, pool, app, { write: true, production: { ...switched, runnerAddresses: async () => addrs } });
  assert.equal(erase.origin, `http://${gates}:3000`);
  assert.equal((await productionTarget(ON, pool, app, { production: { ...switched, runnerAddresses: async () => [...addrs].reverse() } })).origin, `http://${gates}:3000`);

  // An app on Node, or a call with no pool to read the list from: its Service, with nothing added.
  assert.deepEqual(await productionTarget(ON, pool, { ...app, id: 8, runtime_name: 'sv-app-8-tea' }, { production: switched }),
    { origin: 'http://sv-app-8-tea.social-apps.svc:3000', headers: {} });
  assert.deepEqual(await productionTarget(ON, null, app, { production: switched }),
    { origin: 'http://sv-app-7-grocery.social-apps.svc:3000', headers: {} });
  // Where this deploy does not serve from Wasm, the list is not even read.
  const reads = { query: async () => { throw new Error('the list was read'); } };
  assert.deepEqual(await productionTarget(OFF, reads, app), { origin: 'http://sv-app-7-grocery.social-apps.svc:3000', headers: {} });
  // A list that cannot be read is not guessed past: the caller keeps what it had.
  const down = { servingFor: async () => { throw new Error('database down'); }, signPass: production.signPass };
  await assert.rejects(productionTarget(ON, pool, app, { production: down }), /database down/);
}));

test('the wasm-production clock job switches apps one target at a time, on the newest build only', async () => {
  const { JOBS } = require('../src/workflow/clock/services.ts');
  const job = JOBS.find((j) => j.name === 'wasm-production');
  assert.ok(job, 'the clock runs it');
  assert.equal(job.newestOnly, true);
  assert.equal(job.everyMs, 30 * 1000);
  assert.ok(job.item.maxAttempts >= 4, 'a target waiting for a release is tried again');
  await withEnv(ON_ENV, async () => {
    const db = fakeDb();
    db.addApp({ id: 7 });
    db.addRow({ app_id: 7 });
    assert.equal((await job.run({}, { pool: db.pool, config: ON })).items.length, 1);
    assert.deepEqual(await job.run({}, { pool: db.pool, config: OFF }), { off: true, why: 'WASM_PRODUCTION is off', listed: 1 });
  });
});

test('the modules a switched app serves, or keeps for a rollback, outlive the module sweep', async () => {
  const seen = [];
  await require('../src/services/wasm-runtime').sweepModules({ query: async (sql) => { seen.push(sql.replace(/\s+/g, ' ')); return { rowCount: 0 }; } });
  assert.match(seen[0], /NOT EXISTS \(SELECT 1 FROM wasm_production p WHERE m\.sha256 IN \(p\.module, p\.previous_module\)\)/);
});

// ── Against PostgreSQL ─────────────────────────────────────────────────

test('against PostgreSQL: the login, the switch, the fall back, the sweep and the sleep reads', { timeout: 120000 }, async (t) => {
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
  const tag = crypto.randomBytes(4).toString('hex');
  const platformDb = `app_wprod_platform_${tag}`;
  const appDb = `app_wprod_${tag}`;
  const squatted = `app_wprod_sq_${tag}`;
  const pools = [];
  const connect = (database, opts = {}) => {
    const url = new URL(dsn);
    url.pathname = `/${database}`;
    if (opts.user) { url.username = opts.user; url.password = opts.password; }
    const pool = new Pool({ connectionString: String(url), max: 4, ...(opts.options ? { options: opts.options } : {}) });
    pool.on('error', () => {});
    pools.push(pool);
    return pool;
  };
  t.after(async () => {
    for (const pool of pools) await pool.end().catch(() => {});
    for (const db of [platformDb, appDb, squatted]) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
    for (const role of [`${appDb}_wasm`, `${appDb}_owner`, `${squatted}_wasm`, `${squatted}_owner`, `wprod_other_${tag}`]) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }
    await admin.end();
  });

  // The login: made twice the same, it connects and becomes the owner, and reads nothing as itself.
  const ownerPassword = crypto.randomBytes(16).toString('hex');
  await admin.query(`CREATE ROLE ${appDb}_owner LOGIN PASSWORD '${ownerPassword}'`);
  await admin.query(`CREATE DATABASE ${appDb} OWNER ${appDb}_owner`);
  // As db-manager makes every app database: no CONNECT for PUBLIC.
  await admin.query(`REVOKE CONNECT ON DATABASE ${appDb} FROM PUBLIC`);
  await admin.query(`CREATE ROLE ${squatted}_owner`);
  await admin.query(`CREATE DATABASE ${squatted} OWNER ${squatted}_owner`);
  await admin.query(`REVOKE CONNECT ON DATABASE ${squatted} FROM PUBLIC`);
  const password = crypto.randomBytes(32).toString('hex');
  const execute = (sql) => admin.query(sql);
  await dbManager.ensureWasmLogin(appDb, password, { execute });
  await dbManager.ensureWasmLogin(appDb, password, { execute });
  const container = connect(appDb, { user: `${appDb}_owner`, password: ownerPassword });
  await container.query('CREATE TABLE notes (id serial PRIMARY KEY, body text)');
  await container.query(`INSERT INTO notes (body) VALUES ('hello')`);
  const wasm = connect(appDb, { user: `${appDb}_wasm`, password, options: `-c role=${appDb}_owner` });
  assert.deepEqual((await wasm.query('SELECT current_user, session_user')).rows[0], { current_user: `${appDb}_owner`, session_user: `${appDb}_wasm` });
  assert.equal((await wasm.query('SELECT body FROM notes')).rows[0].body, 'hello');
  await wasm.query('CREATE TABLE made_on_wasm (id int)');
  assert.equal((await admin.query(`SELECT pg_catalog.pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = 'made_on_wasm'`)).rows.length, 0,
    'made in its own database, not the maintenance one');
  const made = connect(appDb);
  assert.equal((await made.query(`SELECT pg_catalog.pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = 'made_on_wasm'`)).rows[0].owner,
    `${appDb}_owner`, 'what it makes belongs to the owner, as the container\'s would');
  const bare = connect(appDb, { user: `${appDb}_wasm`, password });
  await assert.rejects(bare.query('SELECT body FROM notes'), /permission denied/, 'it inherits nothing');
  await assert.rejects(bare.query('SET ROLE postgres'), /permission denied/);
  await assert.rejects(connect(squatted, { user: `${appDb}_wasm`, password }).query('SELECT 1'), /permission denied/,
    "another app's database is closed to it");
  // The container's own login keeps working with its own password.
  assert.equal((await container.query('SELECT count(*)::int AS n FROM notes')).rows[0].n, 1);
  // Closed, it cannot log in; the next switch opens it again, without what
  // the app's SQL set on it.
  assert.ok((await dbManager.openWasmLogins(admin)).includes(appDb));
  await dbManager.closeWasmLogin(appDb, { execute });
  assert.ok(!(await dbManager.openWasmLogins(admin)).includes(appDb));
  await assert.rejects(connect(appDb, { user: `${appDb}_wasm`, password }).query('SELECT 1'), /not permitted to log in/);
  await admin.query(`ALTER ROLE ${appDb}_wasm SET default_transaction_read_only = on`);
  await dbManager.ensureWasmLogin(appDb, password, { execute });
  assert.ok((await dbManager.openWasmLogins(admin)).includes(appDb));
  assert.equal((await admin.query('SELECT rolconfig FROM pg_roles WHERE rolname = $1', [`${appDb}_wasm`])).rows[0].rolconfig, null);
  assert.equal((await connect(appDb, { user: `${appDb}_wasm`, password, options: `-c role=${appDb}_owner` }).query('SELECT count(*)::int AS n FROM notes')).rows[0].n, 1);
  // A role of that name that is more than a Wasm login is refused, never altered.
  await admin.query(`CREATE ROLE wprod_other_${tag}`);
  await admin.query(`CREATE ROLE ${squatted}_wasm LOGIN IN ROLE wprod_other_${tag}`);
  await assert.rejects(dbManager.ensureWasmLogin(squatted, password, { execute }), /is not a Wasm login/);
  assert.ok(!(await dbManager.openWasmLogins(admin)).includes(squatted), 'a role that is more than a Wasm login is never listed to close');
  // Dropped with its database.
  for (const pool of [container, wasm, bare, made]) await pool.end();
  pools.length = 0;
  await dbManager.dropDatabase(appDb, { execute, strict: true });
  assert.deepEqual((await admin.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1)', [[`${appDb}_wasm`, `${appDb}_owner`]])).rows, []);

  // The platform's side on its real schema.
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, platformDb);
  const pool = connect(platformDb);
  const { rows: [owner] } = await pool.query(`INSERT INTO users (username, password) VALUES ('wprod-owner', 'x') RETURNING id`);
  const { rows: [app] } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, status, runtime_kind, runtime_name, main_sha, repo_url)
     VALUES ('Grocery', 'grocery', $1, 'running', 'kubernetes', 'sv-app-grocery', $2, 'https://github.com/example/grocery') RETURNING id`, [owner.id, SHA1]);
  await withEnv(ON_ENV, async () => {
    const fx = effects();
    delete fx.deps.incidents;
    await production.applyList(ON, pool, { ids: [app.id] }, { deps: fx.deps });
    const generationOf = async () => (await pool.query('SELECT generation FROM wasm_production WHERE app_id = $1', [app.id])).rows[0].generation;
    const first = await generationOf();
    assert.ok(first >= 1000, 'drawn from the sequence, above every generation used before it');
    const { items } = await production.look(ON, pool, { deps: fx.deps });
    const keys = new Set(items.map((item) => item.gen));
    assert.deepEqual([...keys], [`g${first}-${SHA1}`]);
    assert.equal((await production.switchApp(ON, pool, items[0].input, { deps: fx.deps })).switched, true);
    let row = (await pool.query('SELECT * FROM wasm_production WHERE app_id = $1', [app.id])).rows[0];
    assert.deepEqual([row.runtime, row.module, row.sha, row.tried_generation], ['wasm', M2, SHA1, first]);
    assert.equal((await production.servingFor(pool, app.id)), null, 'the gate reads its own environment, which is off here');
    assert.deepEqual([...await production.heldIds(ON, pool)], [app.id]);
    // A release that fails on Wasm: back on Node, recorded as an unexpected event.
    await pool.query('UPDATE apps SET main_sha = $2 WHERE id = $1', [app.id, SHA2]);
    fx.deps.build = async () => { throw new Error('the build ran out of memory'); };
    const [release] = (await production.look(ON, pool, { deps: fx.deps })).items;
    keys.add(release.gen);
    assert.equal((await production.switchApp(ON, pool, release.input, { deps: fx.deps })).switched, false);
    row = (await pool.query('SELECT * FROM wasm_production WHERE app_id = $1', [app.id])).rows[0];
    assert.deepEqual([row.runtime, row.tried_sha, row.error], ['node', SHA2, 'the build ran out of memory']);
    const incidents = await require('../src/services/platform-incidents').list(pool, { kind: production.INCIDENT_KIND });
    assert.deepEqual(incidents.items.map(({ kind, app: slug, why, outcome }) => ({ kind, slug, why, outcome })),
      [{ kind: production.INCIDENT_KIND, slug: 'grocery', why: 'the build ran out of memory', outcome: 'node' }]);
    assert.deepEqual(fx.wakes, [app.id]);
    assert.equal((await production.adminPayload(pool, ON)).apps[0].state, 'failed');
    assert.equal(await production.retry(pool, app.id), true);
    const retried = await generationOf();
    assert.ok(retried > first, 'Try again draws the next one');
    keys.add((await production.look(ON, pool, { deps: fx.deps })).items[0].gen);
    assert.equal(keys.size, 3);

    // The sweep keeps the modules a row names.
    await pool.query(`UPDATE wasm_production SET runtime = 'wasm', module = $2, previous_module = $3, sha = $4 WHERE app_id = $1`, [app.id, M2, M1, SHA2]);
    for (const m of [M1, M2, M3]) {
      await pool.query(`INSERT INTO wasm_modules (sha256, bytes, size, app_id, used_at) VALUES ($1, '\\x00', 1, $2, now() - interval '3 days')`, [m, app.id]);
    }
    assert.equal(await require('../src/services/wasm-runtime').sweepModules(pool), 1);
    assert.deepEqual((await pool.query('SELECT sha256 FROM wasm_modules ORDER BY sha256')).rows.map((r) => r.sha256), [M1, M2]);

    // The sleep reads: no sleep row yet, a deploy keeps it running; held asleep, it stays asleep.
    assert.equal(await sleep.holdForDeploy(ON, pool, app.id), null);
    await pool.query(`INSERT INTO app_runtime_sleep (app_id, asleep_at, runtime_name, deployment_uid) VALUES ($1, now(), 'sv-app-grocery', 'u')`, [app.id]);
    assert.match(await sleep.holdForDeploy(ON, pool, app.id), /^\d{4}-\d\d-\d\d /);
    const k8s = { readProductionForSleep: async () => { throw new Error('a held app is not read for a wake'); } };
    assert.deepEqual(await sleep.wake(ON, pool, app.id, { deps: { kubernetes: k8s } }), { status: 'held' });
    // Taken off the list: its row goes, and its wake is asked.
    const asked = [];
    await production.applyList(ON, pool, { ids: [] }, { deps: { sleepDeps: { workflow: { reportAppWake: async (id) => { asked.push(id); } } } } });
    assert.deepEqual([(await pool.query('SELECT count(*)::int AS n FROM wasm_production')).rows[0].n, asked], [0, [app.id]]);
    assert.equal(await sleep.holdForDeploy(ON, pool, app.id), null);
    // Put back on the same commit: a generation no earlier row had, so the
    // clock's item is a new one and the switch is asked again (7 Dec 2026,
    // a re-added row named the item its first switch had finished).
    await production.applyList(ON, pool, { ids: [app.id] }, { deps: fx.deps });
    assert.ok(await generationOf() > retried);
    const [back] = (await production.look(ON, pool, { deps: fx.deps })).items;
    assert.ok(back && !keys.has(back.gen), `a new item, not one of ${[...keys]}`);
  });
});
