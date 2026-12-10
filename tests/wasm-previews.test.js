// Wasm previews, a pilot (runtime/wasm/README.md): the rules the platform
// shares about a preview's Wasm twin (src/services/wasm-previews.js), how the
// databases and the sweeps see a twin's copy, and the app gate's part: the
// platform's pass passed on, an operation ID on every write, one more send,
// with the same ID, when a runner fails before answering, and each twin kept
// on one runner, which holds its pages' live updates.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const previews = require('../src/services/wasm-previews');
const dbManager = require('../src/services/db-manager');
const { createGate, highestFor } = require('../scripts/app-gate');

const ATTEMPT = 'app_grocery_staging_s101_abc123';

function withEnv(vars, fn) {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  previews._resetForTest();
  try { return fn(); } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    previews._resetForTest();
  }
}

const passKey = crypto.generateKeyPairSync('ed25519');
const passEnv = { WASM_PASS_KEY: passKey.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };

test('a twin database is its attempt database with _w, short enough for its owner login', () => {
  assert.equal(previews.twinDb(ATTEMPT), `${ATTEMPT}_w`);
  assert.ok(previews.isTwinDb(`${ATTEMPT}_w`));
  assert.equal(previews.isTwinDb(ATTEMPT), false);
  // The longest attempt name (57 bytes) still leaves room for `_owner`.
  const long = `app_${'x'.repeat(57 - 'app_'.length - '_staging_s123456_abcdef'.length)}_staging_s123456_abcdef`;
  assert.equal(long.length, 57);
  const twin = previews.twinDb(long);
  assert.ok(twin.length + '_owner'.length <= 63, twin);
  assert.ok(twin.endsWith('_staging_s123456_abcdef_w'));
  // A name that is not an attempt's (a platform preview, an older build) gets none.
  assert.equal(previews.twinDb('app_grocery_staging_s101_latest'), null);
  assert.equal(previews.twinDb('app_grocery'), null);
});

test('a twin copy is a preview database: on the preview server and swept with its session', () => {
  assert.ok(dbManager.isStagingCloneDb(`${ATTEMPT}_w`));
  assert.ok(dbManager.isStagingCloneDb(ATTEMPT));
  assert.equal(dbManager.isStagingCloneDb(`${ATTEMPT}_x`), false);
  const reap = require('node:fs').readFileSync(require.resolve('../src/services/staging-reap.js'), 'utf8');
  const re = new RegExp(/const STAGING_DB_NAME_RE = \/(.+)\/;/.exec(reap)[1]);
  assert.deepEqual(re.exec(`${ATTEMPT}_w`).slice(1, 3), ['101', 'abc123_w']);
});

test('a twin address is its preview address with --wasm, which the gate reads as that preview', () => {
  assert.equal(previews.twinLabel('grocery', 101), 'grocery--s101--wasm');
  assert.deepEqual(previews.twinOfLabel('grocery--s101--wasm'), { slug: 'grocery', sessionId: 101 });
  assert.equal(previews.twinOfLabel('grocery--s101'), null);
  assert.equal(previews.twinOfLabel('grocery'), null);
  const { parseAppHost } = require('../src/services/app-access');
  const parsed = parseAppHost(`grocery--s101--wasm.${process.env.USERNODE_PREVIEWS_DOMAIN || process.env.USERNODE_APPS_DOMAIN || 'onhomeroom.app'}`);
  if (parsed) assert.equal(parsed.slug, 'grocery');
});

test('a pass names the project, preview, module, database and person, signed with Ed25519', () => withEnv(passEnv, () => {
  const mod = 'a'.repeat(64);
  const now = Date.UTC(2026, 10, 27, 12, 0, 0);
  const pass = previews.signPass({ appId: 7, sessionId: 101, moduleHash: mod, db: `${ATTEMPT}_w`, userId: 42 }, { now });
  const [body, sig] = pass.split('.');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  assert.deepEqual(claims, { v: 1, app: 7, ses: 101, mod, db: `${ATTEMPT}_w`, user: 42, scope: 'req', exp: now / 1000 + 300 });
  assert.ok(crypto.verify(null, Buffer.from(body), passKey.publicKey, Buffer.from(sig, 'base64url')));
  // The raw public half the runners and the data service are given.
  const raw = Buffer.from(previews.passPublicKey(), 'base64');
  assert.equal(raw.length, 32);
  const spki = passKey.publicKey.export({ format: 'der', type: 'spki' });
  assert.deepEqual(raw, spki.subarray(spki.length - 32));
  const setup = previews.signPass({ appId: 7, sessionId: 101, moduleHash: mod, db: `${ATTEMPT}_w`, scope: 'setup' }, { now });
  assert.equal(JSON.parse(Buffer.from(setup.split('.')[0], 'base64url').toString()).exp, now / 1000 + 300);
  // What the twin's code finds in process.env rides in the pass, as its container's env would.
  const env = previews.twinEnv({ name: 'Grocery List', slug: 'grocery' });
  assert.equal(env.USERNODE_APP_NAME, 'Grocery List');
  assert.equal(env.USERNODE_APP_SLUG, 'grocery');
  const withEnv = previews.signPass({ appId: 7, sessionId: 101, moduleHash: mod, db: `${ATTEMPT}_w`, env }, { now });
  assert.deepEqual(JSON.parse(Buffer.from(withEnv.split('.')[0], 'base64url').toString()).env, env);
  assert.throws(() => previews.signPass({ appId: 7, sessionId: 101, moduleHash: mod, db: ATTEMPT }), /twin database/);
  assert.throws(() => previews.signPass({ appId: 7, sessionId: 101, moduleHash: 'nope', db: `${ATTEMPT}_w` }), /SHA-256/);
}));

test('a twin login password is derived from the database name, and only for twins', () => {
  withEnv({ WASM_DB_SECRET: 's'.repeat(40) }, () => {
    const p = previews.dbPassword(`${ATTEMPT}_w`);
    assert.match(p, /^[0-9a-f]{64}$/);
    assert.equal(p, crypto.createHmac('sha256', 's'.repeat(40)).update(`${ATTEMPT}_w`).digest('hex'));
    assert.throws(() => previews.dbPassword(ATTEMPT), /twin/);
  });
  withEnv({ WASM_DB_SECRET: 'short' }, () => assert.throws(() => previews.dbPassword(`${ATTEMPT}_w`), /WASM_DB_SECRET/));
});

test('only a Kubernetes deploy with WASM_PREVIEWS=on builds twins, and only for listed projects', async () => {
  const pool = { query: async () => ({ rows: [{ value: '[7, 9]' }] }) };
  const on = { wasmPreviews: { mode: 'on' }, appRuntime: 'kubernetes' };
  assert.equal(await previews.enabledFor(on, pool, 7), true);
  assert.equal(await previews.enabledFor(on, pool, 8), false);
  assert.equal(await previews.enabledFor({ ...on, wasmPreviews: { mode: 'off' } }, pool, 7), false);
  assert.equal(await previews.enabledFor({ ...on, appRuntime: 'docker' }, pool, 7), false);
  const broken = { query: async () => { throw new Error('down'); } };
  assert.equal(await previews.enabledFor(on, broken, 7), false);
  assert.equal(previews.validate([1, 2]), null);
  assert.match(previews.validate('1'), /list/);
  assert.match(previews.validate([0]), /ids/);
});

test('the gate passes a twin request on with the pass, an operation ID per write, and sends it once more if the runner dies first', async () => {
  const pass = 'PASS.SIG';
  const platform = http.createServer((req, res) => {
    res.writeHead(200, {
      'x-usernode-upstream': 'usernode-wasm-runner', 'x-usernode-runtime': 'wasm',
      'x-usernode-pass': pass, 'x-usernode-identity': 'ID.TOKEN',
    });
    res.end('ok');
  });
  const seen = [];
  let drops = 1;
  const runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      // The first write: the runner goes away after reading it, before answering.
      if (req.method === 'POST' && drops > 0) { drops -= 1; req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ n: seen.length }));
    });
  });
  const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  const platformPort = await listen(platform);
  const runnerPort = await listen(runner);
  const gate = createGate({
    platformUrl: `http://127.0.0.1:${platformPort}`,
    resolveUpstream: () => ({ host: '127.0.0.1', port: runnerPort }),
    log: { error() {}, warn() {} },
  });
  const gatePort = await listen(gate);
  const ask = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gatePort, method, path,
      headers: { host: 'grocery--s101--wasm.example', ...headers, ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('error', reject);
    req.end(body || undefined);
  });
  try {
    const write = await ask('POST', '/api/items', '{"text":"milk"}', { 'x-usernode-pass': 'forged', 'x-usernode-op': 'mine' });
    assert.equal(write.status, 200);
    const posts = seen.filter((s) => s.method === 'POST');
    assert.equal(posts.length, 2, 'sent once more after the runner died');
    assert.equal(posts[0].headers['x-usernode-op'], posts[1].headers['x-usernode-op'], 'with the same operation ID');
    assert.equal(posts[0].headers['x-usernode-resend'], undefined);
    assert.equal(posts[1].headers['x-usernode-resend'], '1', 'the resend says so, and a runner applies no test hook to it');
    assert.match(posts[0].headers['x-usernode-op'], /^[0-9a-f-]{36}$/);
    assert.notEqual(posts[0].headers['x-usernode-op'], 'mine', "a client's operation ID is never used");
    for (const p of posts) {
      assert.equal(p.headers['x-usernode-pass'], pass, "the platform's pass, never the client's");
      assert.equal(p.headers['x-usernode-token'], 'ID.TOKEN');
      assert.equal(p.body, '{"text":"milk"}');
    }
    const read = await ask('GET', '/api/list');
    assert.equal(read.status, 200);
    const get = seen.find((s) => s.method === 'GET');
    assert.equal(get.headers['x-usernode-op'], undefined, 'a read carries no operation ID');
    assert.equal(get.headers['x-usernode-pass'], pass);
  } finally {
    for (const s of [gate, runner, platform]) {
      if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      await new Promise((r) => s.close(() => r()));
    }
  }
});

test('the runners are Kata microVMs with no init container, one per node, and their keys only from the Secret', () => {
  const { wasmRunnerManifest, wasmDataManifest } = require('../src/services/kubernetes')._wasmManifestsForTest;
  const cfg = { generatedAppServiceAccount: 'social-generated-app', wasmRunnerImage: 'r@sha256:1', wasmDataImage: 'd@sha256:2',
    wasmRuntimeClass: 'kata', wasmRunnerReplicas: 2 };
  const runner = wasmRunnerManifest({ namespace: 'social-apps', cfg, name: previews.RUNNER_NAME, platformUrl: 'http://platform' });
  const pod = runner.spec.template.spec;
  assert.equal(pod.runtimeClassName, 'kata');
  // Work in an init container killed a Kata VM 45 s in (27 Nov 2026).
  assert.equal(pod.initContainers, undefined);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0].topologyKey, 'kubernetes.io/hostname');
  const env = new Map(pod.containers[0].env.map((e) => [e.name, e]));
  for (const key of ['WASM_PASS_PUBKEY', 'WASM_RUNNER_TOKEN', 'USERNODE_JWT_PUBLIC_KEY']) {
    assert.ok(env.get(key).valueFrom.secretKeyRef, `${key} comes from the Secret`);
  }
  assert.equal(env.get('WASM_MODULE_URL').value, 'http://platform/internal/wasm/modules');
  // Every data service replica by address: the runner keeps each database on one of them.
  assert.equal(env.get('WASM_DATA_ADDR').value, `${previews.DATA_NAME}-pods.social-apps.svc:3000`);
  // Warm instances are the runner's own default: the platform passes WASM_WARM
  // only when KUBERNETES_WASM_WARM sets it (0 turns them off).
  assert.equal(env.has('WASM_WARM'), false);
  const off = wasmRunnerManifest({ namespace: 'social-apps', cfg: { ...cfg, wasmWarm: 0 }, name: previews.RUNNER_NAME, platformUrl: 'http://platform' });
  assert.equal(off.spec.template.spec.containers[0].env.find((e) => e.name === 'WASM_WARM').value, '0');
  assert.equal(env.has('WASM_DB_SECRET'), false, 'a runner never holds the database secret');
  // Runners carry no environment label, so the preview database never admits them.
  assert.equal(runner.spec.template.metadata.labels['social.usernode.io/environment'], undefined);
  const data = wasmDataManifest({ namespace: 'social-apps', cfg, name: previews.DATA_NAME, pgHost: '10.0.0.5', pgPort: 5432 });
  const dataPod = data.spec.template.spec;
  assert.equal(dataPod.runtimeClassName, undefined);
  // Their own identity, so no app-runtime policy selects either (finding 4 of the review).
  assert.equal(data.spec.template.metadata.labels['app.kubernetes.io/managed-by'], 'social-vibecoding-wasm');
  assert.equal(runner.spec.template.metadata.labels['app.kubernetes.io/managed-by'], 'social-vibecoding-wasm');
  assert.equal(data.spec.template.metadata.labels['social.usernode.io/environment'], undefined);
  // Replaced one at a time: with one runner per node and as many runners as nodes, a surge has nowhere to go.
  assert.deepEqual(runner.spec.strategy.rollingUpdate, { maxUnavailable: 1, maxSurge: 0 });
  // A replaced runner keeps serving while the gates' lists still name it: Kata stops one without a SIGTERM
  // handler at once (9 errors in 12,000 when the runners were rolled, 2 Dec 2026).
  assert.deepEqual(pod.containers[0].lifecycle, { preStop: { sleep: { seconds: 10 } } });
  assert.ok(10 < (pod.terminationGracePeriodSeconds ?? 30), 'the wait fits in the grace period');
  const dataEnv = new Map(dataPod.containers[0].env.map((e) => [e.name, e]));
  assert.equal(dataEnv.get('WASM_PG_HOST').value, '10.0.0.5');
  // A login per busy app, held while it is busy: 200 busy apps fit the two replicas' caps (27 Nov: a cap of 20 each
  // logged in for almost every statement). An app's share is on one replica; logins at once are bounded.
  assert.deepEqual(['CAP', 'PER_APP', 'LOGINS', 'IDLE_MS'].map((k) => dataEnv.get(k).value), ['100', '8', '4', '5000']);
  assert.ok(Number(dataEnv.get('CAP').value) * data.spec.replicas <= 400 - 100, 'the twins leave the preview server room');
  assert.ok(dataEnv.get('WASM_DB_SECRET').valueFrom.secretKeyRef);
  assert.equal(dataPod.containers[0].ports[0].containerPort, 3000);
});

test('the runners reach the data service replicas one by one, and the gate the runners', () => {
  const previews = require('../src/services/wasm-previews');
  const { wasmServiceManifests } = require('../src/services/kubernetes')._wasmManifestsForTest;
  const byName = new Map(wasmServiceManifests('social-apps').map((s) => [s.metadata.name, s]));
  // Headless: the replicas' own addresses, ready ones only, so a database stays on one data service replica.
  const dataPods = byName.get(`${previews.DATA_NAME}-pods`);
  assert.equal(dataPods.spec.clusterIP, 'None');
  assert.equal(dataPods.spec.publishNotReadyAddresses, undefined);
  assert.deepEqual(dataPods.spec.selector, { 'social.usernode.io/runtime-name': previews.DATA_NAME });
  assert.equal(dataPods.spec.ports[0].port, 3000);
  assert.equal(byName.get(`${previews.RUNNER_NAME}-pods`).spec.clusterIP, 'None');
  // The Service addresses stay: the gate's fallback, and the previous release's runners while they are replaced.
  for (const name of [previews.RUNNER_NAME, previews.DATA_NAME]) assert.equal(byName.get(name).spec.type, 'ClusterIP');
  for (const s of byName.values()) assert.equal(s.metadata.labels['app.kubernetes.io/managed-by'], 'social-vibecoding-wasm');
});

test('both sides\' runners find the declarations at the platform their modules come from, with no new setting', () => {
  // A new setting would change the runners' pod template, and restart
  // production's on their old image before the runtime roll restarts them
  // again; the runner reads the platform from WASM_MODULE_URL instead
  // (runner config.rs declarations_base).
  const { wasmRunnerManifest } = require('../src/services/kubernetes')._wasmManifestsForTest;
  for (const production of [false, true]) {
    const d = wasmRunnerManifest({ namespace: 'social-apps', cfg: { generatedAppServiceAccount: 'apps', wasmRunnerImage: 'img' }, name: 'r', platformUrl: 'http://platform.social:3000/', production });
    const env = new Map(d.spec.template.spec.containers[0].env.map((e) => [e.name, e.value]));
    assert.equal(env.get('PLATFORM_INTERNAL_URL'), undefined);
    assert.equal(env.get('WASM_MODULE_URL'), 'http://platform.social:3000/internal/wasm/modules');
  }
});

test('new-framework table services: none without their image; with it, one a side beside its data service', () => {
  const previews = require('../src/services/wasm-previews');
  const production = require('../src/services/wasm-production');
  const { TABLES_UPSTREAM } = require('../src/framework2/decision');
  const { wasmServiceManifests, wasmTablesManifest } = require('../src/services/kubernetes')._wasmManifestsForTest;
  const names = (opts) => wasmServiceManifests('social-apps', opts).map((s) => s.metadata.name);
  assert.deepEqual(names({ production: true }), names({ production: true, tables: false }), 'no table Service unless asked');
  assert.ok(!names({ production: true }).some((n) => n.includes('tables')));
  assert.deepEqual(names({ tables: true }).filter((n) => n.includes('tables')), [TABLES_UPSTREAM.preview]);
  assert.deepEqual(names({ production: true, tables: true }).filter((n) => n.includes('tables')), [TABLES_UPSTREAM.preview, TABLES_UPSTREAM.production]);

  const cfg = { wasmTablesImage: `ghcr.io/x/tables@sha256:${'b'.repeat(64)}`, generatedAppServiceAccount: 'apps', stagingDatabaseNode: '', databaseNode: '' };
  for (const [side, name, dataName, secret] of [
    [false, TABLES_UPSTREAM.preview, previews.DATA_NAME, 'usernode-wasm-keys'],
    [true, TABLES_UPSTREAM.production, production.DATA_NAME, 'usernode-wasm-prod-keys'],
  ]) {
    const d = wasmTablesManifest({ namespace: 'social-apps', cfg, name, platformUrl: 'http://platform.social:3000/', production: side });
    const pod = d.spec.template.spec;
    assert.equal(pod.runtimeClassName, undefined, 'no app code, no microVM');
    assert.equal(pod.automountServiceAccountToken, false);
    const env = new Map(pod.containers[0].env.map((e) => [e.name, e.value ?? e.valueFrom.secretKeyRef]));
    assert.equal(env.get('DSVC_URLS'), `${dataName}-pods.social-apps.svc:3000`);
    assert.equal(env.get('DSVC_WATCH_PORT'), '3001');
    assert.equal(env.get('PLATFORM_INTERNAL_URL'), 'http://platform.social:3000');
    assert.deepEqual(env.get('WASM_PASS_PUBKEY'), { name: secret, key: 'pass-pubkey' });
    assert.deepEqual(env.get('WASM_RUNNER_TOKEN'), { name: secret, key: 'runner-token' });
    assert.ok(![...env.keys()].some((k) => /PG|DB_SECRET|JWT/.test(k)), 'no database login, no identity key');
    assert.equal(d.metadata.labels['app.kubernetes.io/managed-by'], 'social-vibecoding-wasm');
  }
});

test('the chart keeps the runner\'s warm default: KUBERNETES_WASM_WARM only when config.wasmWarm is set', {
  skip: require('node:child_process').spawnSync('helm', ['version', '--short'], { stdio: 'ignore' }).status !== 0 && 'helm is not installed',
}, () => {
  // The chart passed `wasmWarm | default 0`, so switching Wasm previews on
  // started every runner with fresh instances, whatever the runner's default
  // (warm instances since #7310). Unset, nothing is passed and the platform
  // passes no WASM_WARM; 0 still turns warm instances off.
  const { execFileSync } = require('node:child_process');
  const digest = `sha256:${'a'.repeat(64)}`;
  const render = (...extra) => execFileSync('helm', ['template', 'wasm-warm-test', 'deploy/helm/social-vibecoding-platform',
    '--set', 'enabled=true,secrets.create=true',
    '--set-string', `release.sourceRevision=${'a'.repeat(40)}`,
    '--set-string', 'secrets.databasePassword=test-only-password',
    '--set-string', 'secrets.githubAppId=123,secrets.githubPrivateKey=test-key,secrets.topochainPartnerApiKey=test-partner',
    '--set-string', ['image', 'workerImage', 'captureImage', 'wasmRunnerImage', 'wasmDataImage'].map((i) => `platform.${i}.digest=${digest}`).join(','),
    '--set-string', 'config.wasmPreviews=on', ...extra], { encoding: 'utf8' });
  const warm = (out) => (/- \{name: KUBERNETES_WASM_WARM, value: "([^"]*)"\}/.exec(out) || [])[1];
  const unset = render();
  assert.match(unset, /- \{name: KUBERNETES_WASM_RUNNER_IMAGE, value: "[^"]+@sha256:a{64}"\}/, 'Wasm previews are on in this render');
  assert.equal(warm(unset), undefined, 'unset: the runner keeps its own default');
  assert.equal(warm(render('--set', 'config.wasmWarm=0')), '0', '0 turns warm instances off');
  assert.equal(warm(render('--set', 'config.wasmWarm=50')), '50');
});

test('the Wasm images pass the release image check: no Node probe, patched base, a scannable SBOM, esbuild from source', () => {
  // #7278 put these images in the release and every release failed until #7279
  // took them out (27 Nov 2026): the check probed Node in images without it,
  // the Debian base carried a fixed high finding, and the SBOM scanned empty.
  const fs = require('node:fs');
  const check = fs.readFileSync(require.resolve('../scripts/check-image-security.sh'), 'utf8');
  const wasmCase = /\n\s+wasm-runner\|wasm-data\|wasm-tables\)\n([\s\S]*?);;/.exec(check);
  assert.ok(wasmCase, 'the check has its own case for the Wasm images');
  assert.doesNotMatch(wasmCase[1], /--entrypoint node/, 'and runs no Node in them');
  assert.match(wasmCase[1], /docker pull --quiet "\$image"/, 'but still pulls the image for the full-image scan');
  // A pull request's image is built here under a local tag, which no registry holds (#7297's first run).
  assert.match(wasmCase[1], /! docker image inspect "\$image"/, 'only when it is not already here');
  for (const name of ['data', 'runner', 'tables']) {
    const file = fs.readFileSync(require.resolve(`../runtime/wasm/Dockerfile.${name}`), 'utf8');
    assert.match(file, /cargo auditable build --release --locked/, `${name}: the crates are embedded for the SBOM`);
    assert.match(file, /apt-get upgrade -y --no-install-recommends/, `${name}: the base's packages are upgraded`);
  }
  const runner = fs.readFileSync(require.resolve('../runtime/wasm/Dockerfile.runner'), 'utf8');
  assert.match(runner, /go install -trimpath "github\.com\/evanw\/esbuild\/cmd\/esbuild@v\$\{ESBUILD_VERSION\}"/);
  assert.doesNotMatch(runner, /registry\.npmjs\.org\/@esbuild/, "npm's prebuilt esbuild carries an old Go");
});

test('the engine plugin is built from plugin/ on the pinned Javy, and the guest uses its row builder when there', () => {
  const fs = require('node:fs');
  const runner = fs.readFileSync(require.resolve('../runtime/wasm/Dockerfile.runner'), 'utf8');
  // Javy's stock plugin has no __rows: the image's plugin is ours, made ready by the pinned Javy.
  assert.doesNotMatch(runner, /javy emit-plugin/);
  assert.match(runner, /\nCOPY plugin \.\/\n/);
  assert.match(runner, /cargo build --release --locked \\\n && cp target\/wasm32-wasip1\/release\/plugin\.wasm /);
  assert.match(runner, /echo "\$\{sdk_sha\}  \/tmp\/wasi-sdk\.tar\.gz" \| sha256sum -c -/, 'the WASI SDK is pinned by SHA-256');
  assert.match(runner, /javy init-plugin \/tmp\/plugin-build\.wasm -o \/opt\/wasm\/plugin\.wasm/);
  assert.match(runner, /ARG JAVY_VERSION=9\.1\.0\n/);
  const manifest = fs.readFileSync(require.resolve('../runtime/wasm/plugin/Cargo.toml'), 'utf8');
  assert.match(manifest, /javy-plugin-api = \{ version = "=7\.1\.0", features = \["json"\] \}/, "the plugin API Javy 9.1.0's own plugin uses");
  const lock = fs.readFileSync(require.resolve('../runtime/wasm/plugin/Cargo.lock'), 'utf8');
  for (const [name, version] of [['rquickjs-sys', '0.12.0'], ['rquickjs-core', '0.12.0'], ['simd-json', '0.17.0']]) {
    assert.match(lock, new RegExp(`name = "${name}"\\nversion = "${version.replace(/\./g, '\\.')}"`), `${name} at Javy 9.1.0's own version`);
  }
  const lib = fs.readFileSync(require.resolve('../runtime/wasm/plugin/src/lib.rs'), 'utf8');
  assert.match(lib, /import_namespace!\("javy-default-plugin-v4"\)/);
  assert.match(lib, /\.set\("__rows", Func::from\(rows::native_rows\)\)/);
  const guest = fs.readFileSync(require.resolve('../runtime/wasm/guest/runtime.js'), 'utf8');
  assert.match(guest, /const nativeRows = typeof __rows === 'function' \? __rows : null;/, 'a plugin without it still works');
  assert.match(guest, /f\.indexOf\('__proto__'\) === -1/, 'assigning __proto__ sets the prototype: that stays with the loop');
});

test('a resend goes to another runner, also when the first one accepts and never answers', async () => {
  // Two runners by address (the headless Service): one hangs, one answers.
  const platform = http.createServer((req, res) => {
    res.writeHead(200, { 'x-usernode-upstream': 'usernode-wasm-runner', 'x-usernode-runtime': 'wasm', 'x-usernode-pass': 'P.S' });
    res.end('ok');
  });
  const hung = [];
  const silent = http.createServer((req) => { hung.push(req.headers); });
  const good = [];
  const answering = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { good.push(req.headers); res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  const platformPort = await listen(platform);
  const silentPort = await listen(silent);
  const goodPort = await listen(answering);
  // Both runners on 127.0.0.1 here, told apart by port through the seam.
  const ports = new Map([['10.0.0.1', silentPort], ['10.0.0.2', goodPort]]);
  let firstPick = true;
  const gate = createGate({
    platformUrl: `http://127.0.0.1:${platformPort}`,
    resolveUpstream: () => ({ host: '127.0.0.1', port: 0 }),
    resolveRunners: async () => (firstPick ? (firstPick = false, ['10.0.0.1']) : ['10.0.0.1', '10.0.0.2']),
    wasmAnswerMs: 300,
    log: { error() {}, warn() {} },
  });
  const realRequest = http.request;
  http.request = (opts, cb) => realRequest({ ...opts, hostname: '127.0.0.1', port: ports.get(opts.hostname) ?? opts.port }, cb);
  const gatePort = await listen(gate);
  try {
    const answer = await new Promise((resolve, reject) => {
      const req = realRequest({ host: '127.0.0.1', port: gatePort, method: 'POST', path: '/api/items',
        headers: { host: 'grocery--s101--wasm.example', 'content-type': 'application/json' } }, (res) => {
        let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, d }));
      });
      req.on('error', reject);
      req.end('{"text":"milk"}');
    });
    assert.equal(answer.status, 201, 'answered by the other runner');
    assert.equal(hung.length, 1);
    assert.equal(good.length, 1);
    assert.equal(good[0]['x-usernode-resend'], '1');
    assert.equal(good[0]['x-usernode-op'], hung[0]['x-usernode-op'], 'the same operation');
  } finally {
    http.request = realRequest;
    for (const s of [gate, silent, answering, platform]) {
      if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      await new Promise((r) => s.close(() => r()));
    }
  }
});

// A gate in front of fake runners, all on 127.0.0.1 and told apart by port: `runners` maps an address to its
// server, `service` is the runner Service's. Returns the gate's ask(method, path) and a close().
async function gateOverRunners({ runners, service, ...options }) {
  const platform = http.createServer((req, res) => {
    res.writeHead(200, { 'x-usernode-upstream': 'usernode-wasm-runner', 'x-usernode-runtime': 'wasm', 'x-usernode-pass': 'P.S' });
    res.end('ok');
  });
  const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  const platformPort = await listen(platform);
  const servicePort = await listen(service);
  const ports = new Map();
  for (const [addr, s] of runners) ports.set(addr, await listen(s));
  const gate = createGate({
    platformUrl: `http://127.0.0.1:${platformPort}`,
    resolveUpstream: () => ({ host: '127.0.0.1', port: servicePort }),
    log: { error() {}, warn() {} },
    ...options,
  });
  const realRequest = http.request;
  http.request = (opts, cb) => realRequest({ ...opts, hostname: '127.0.0.1', port: ports.get(opts.hostname) ?? opts.port }, cb);
  const gatePort = await listen(gate);
  const ask = (method, path) => new Promise((resolve, reject) => {
    const req = realRequest({ host: '127.0.0.1', port: gatePort, method, path, headers: { host: 'grocery--s101--wasm.example' } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, d }));
    });
    req.on('error', reject);
    req.end();
  });
  const close = async () => {
    http.request = realRequest;
    for (const s of [gate, ...runners.values(), service, platform]) {
      if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      await new Promise((r) => s.close(() => r()));
    }
  };
  return { ask, close };
}
// A runner that answers every request, keeping each one's headers.
function answeringRunner(seen) {
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { seen.push(req.headers); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
}

test('a resend never goes back to the runner it failed on: with no other listed, the Service address takes it', async () => {
  // A rollout of the runners (2 Dec 2026): the gate's list named only the runner being replaced, already gone,
  // and the resend went to that same runner, so the visitor got the restarting page.
  const gone = [];
  const replaced = http.createServer((req) => { gone.push(req.headers); req.socket.destroy(); });
  const viaService = [];
  const { ask, close } = await gateOverRunners({
    runners: new Map([['10.0.0.1', replaced]]),
    service: answeringRunner(viaService),
    resolveRunners: async () => ['10.0.0.1'],
  });
  try {
    assert.equal((await ask('GET', '/api/list')).status, 200);
    assert.equal(gone.length, 1, 'the failed runner was asked once');
    assert.equal(viaService.length, 1, 'the resend went to the Service address');
    assert.equal(viaService[0]['x-usernode-resend'], '1');
  } finally {
    await close();
  }
});

test('after a runner fails, the gate reads the runners again, so the resend reaches its replacement', async () => {
  // The list is kept 5 s: read again on a failure, the resend finds the runner that replaced the failed one.
  // The runners are read through the system's resolver (dns.lookup), which completes the short name with the
  // pod's search domains; dns.resolve4 does not, and in the cluster it found no runner at all (3 Dec 2026).
  const dns = require('node:dns');
  const realLookup = dns.promises.lookup;
  const realResolve = dns.promises.resolve4;
  const lookups = [];
  const resolve4Calls = [];
  dns.promises.lookup = async (host, opts) => {
    lookups.push(host);
    assert.deepEqual(opts, { all: true, family: 4 }, 'every address of the name, IPv4');
    return [{ address: lookups.length === 1 ? '10.0.0.1' : '10.0.0.2', family: 4 }];
  };
  dns.promises.resolve4 = async (host) => { resolve4Calls.push(host); return []; };
  const gone = [];
  const replacement = [];
  const viaService = [];
  const { ask, close } = await gateOverRunners({
    runners: new Map([
      ['10.0.0.1', http.createServer((req) => { gone.push(req.headers); req.socket.destroy(); })],
      ['10.0.0.2', answeringRunner(replacement)],
    ]),
    service: answeringRunner(viaService),
    wasmRecheckMs: 0,
  });
  try {
    assert.equal((await ask('GET', '/api/list')).status, 200);
    assert.deepEqual(lookups, ['usernode-wasm-runner-pods', 'usernode-wasm-runner-pods'], 'read again after the failure');
    assert.equal(gone.length, 1);
    assert.equal(replacement.length, 1, 'the resend reached the replacement');
    assert.equal(replacement[0]['x-usernode-resend'], '1');
    assert.equal(viaService.length, 0);
    // A request soon after uses the list just read.
    assert.equal((await ask('GET', '/api/list')).status, 200);
    assert.equal(lookups.length, 2);
    assert.equal(replacement.length, 2);
    assert.deepEqual(resolve4Calls, [], 'never dns.resolve4, which skips the search domains');
  } finally {
    dns.promises.lookup = realLookup;
    dns.promises.resolve4 = realResolve;
    await close();
  }
});

test('each twin ranks the runners the same way, and a runner that goes moves only its own twins', () => {
  const three = ['10.0.0.1', '10.0.0.2', '10.0.0.3'];
  const twins = Array.from({ length: 300 }, (_, i) => `app${i}--s${i}--wasm.example`);
  const first = new Map(twins.map((t) => [t, highestFor(t, three)]));
  for (const t of twins) assert.equal(highestFor(t, [...three].reverse()), first.get(t), 'the order the addresses come in does not matter');
  const share = new Map(three.map((a) => [a, twins.filter((t) => first.get(t) === a).length]));
  for (const [addr, n] of share) assert.ok(n > 60, `${addr} has its share of twins: ${n}`);
  const two = three.filter((a) => a !== '10.0.0.3');
  for (const t of twins) {
    if (first.get(t) !== '10.0.0.3') assert.equal(highestFor(t, two), first.get(t), 'a twin on a runner that stayed does not move');
  }
  assert.equal(highestFor('x', []), null);
});

test('the gate keeps a twin on one runner, its live updates on their own connections, and moves them when that runner fails', async () => {
  const platform = http.createServer((req, res) => {
    res.writeHead(200, { 'x-usernode-upstream': 'usernode-wasm-runner', 'x-usernode-runtime': 'wasm', 'x-usernode-pass': 'P.S' });
    res.end('ok');
  });
  const twin = 'grocery--s101--wasm.example';
  const addrs = ['10.0.0.1', '10.0.0.2'];
  const preferred = highestFor(twin, addrs);
  const other = addrs.find((a) => a !== preferred);
  const seen = []; // { at, method, url, connection }
  const runner = (at) => http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ at, method: req.method, url: req.url, connection: req.headers.connection });
      if (req.url === '/api/changes') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('retry: 3000\n\n');
        return; // kept open, as a runner keeps a live-update stream
      }
      // The preferred runner dies on a write, before answering.
      if (req.method === 'POST' && at === preferred) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  const runners = new Map(addrs.map((a) => [a, runner(a)]));
  const platformPort = await listen(platform);
  const ports = new Map();
  for (const [a, s] of runners) ports.set(a, await listen(s));
  const gate = createGate({
    platformUrl: `http://127.0.0.1:${platformPort}`,
    resolveUpstream: () => ({ host: '127.0.0.1', port: 0 }),
    resolveRunners: async () => addrs,
    log: { error() {}, warn() {} },
  });
  const realRequest = http.request;
  http.request = (opts, cb) => realRequest({ ...opts, hostname: '127.0.0.1', port: ports.get(opts.hostname) ?? opts.port }, cb);
  const gatePort = await listen(gate);
  const ask = (method, path, body) => new Promise((resolve, reject) => {
    const req = realRequest({ host: '127.0.0.1', port: gatePort, method, path,
      headers: { host: twin, ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, d }));
    });
    req.on('error', reject);
    req.end(body || undefined);
  });
  const stream = () => new Promise((resolve, reject) => {
    const req = realRequest({ host: '127.0.0.1', port: gatePort, method: 'GET', path: '/api/changes',
      headers: { host: twin, accept: 'text/event-stream' } }, (res) => {
      let text = '';
      const ended = new Promise((r) => { res.on('end', r); res.on('close', r); });
      res.on('data', (c) => { text += c; });
      res.once('data', () => resolve({ status: res.statusCode, ended, text: () => text, close: () => req.destroy() }));
    });
    req.on('error', reject);
    req.end();
  });
  let page;
  try {
    for (let i = 0; i < 6; i += 1) assert.equal((await ask('GET', `/api/list?i=${i}`)).status, 200);
    assert.deepEqual([...new Set(seen.map((s) => s.at))], [preferred], "every request of the twin went to its runner");
    assert.ok(seen.every((s) => s.connection === 'keep-alive'), 'reads share the pooled connections');

    page = await stream();
    assert.equal(page.status, 200);
    assert.match(page.text(), /retry: 3000/);
    const opened = seen.find((s) => s.url === '/api/changes');
    assert.equal(opened.at, preferred, 'the page listens where the writes go');
    assert.equal(opened.connection, 'close', 'a live-update stream has its own connection, outside the pool');

    // Its runner fails a write: the write is answered by the other runner, and
    // the page's stream on the failed one ends, so the page reconnects there.
    const write = await ask('POST', '/api/items', '{"text":"milk"}');
    assert.equal(write.status, 200);
    assert.equal(seen.filter((s) => s.method === 'POST').at(-1).at, other);
    const ended = await Promise.race([page.ended.then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))]);
    assert.ok(ended, "the stream on the runner the twin left was ended");

    const again = await stream();
    assert.equal(seen.filter((s) => s.url === '/api/changes').at(-1).at, other, 'the page reconnects to the runner its writes now reach');
    again.close();
  } finally {
    page?.close();
    http.request = realRequest;
    for (const s of [gate, ...runners.values(), platform]) {
      if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      await new Promise((r) => s.close(() => r()));
    }
  }
});

test('a request is routed by the app database its pass names, not by the host it came in on', () => {
  const { routeKey } = require('../src/services/wasm-runner-choice');
  const pass = (claims) => `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2lnbmF0dXJl`;
  assert.equal(routeKey(pass({ v: 1, app: 7, db: 'app_grocery' }), 'grocery.example'), 'db:app_grocery');
  // Read, not trusted: the runner checks the signature. What cannot be read
  // routes by the fallback, so a request is never left without a runner.
  assert.equal(routeKey('P.S', 'grocery.example'), 'grocery.example');
  assert.equal(routeKey('', 'grocery.example'), 'grocery.example');
  assert.equal(routeKey(pass({ v: 1, app: 7 }), 'grocery.example'), 'grocery.example', 'a pass with no database');
  assert.equal(routeKey(pass({ v: 1, app: 7, db: 42 }), 'h'), 'h', 'a database that is not a name');
});

test('the gate sends one app database to one runner under any of its hosts', async () => {
  const db = 'app_grocery';
  const pass = `${Buffer.from(JSON.stringify({ v: 1, app: 7, db })).toString('base64url')}.c2ln`;
  const platform = http.createServer((req, res) => {
    res.writeHead(200, { 'x-usernode-upstream': 'usernode-wasm-prod-runner', 'x-usernode-runtime': 'wasm', 'x-usernode-pass': pass });
    res.end('ok');
  });
  const addrs = ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4'];
  const expected = highestFor(`db:${db}`, addrs);
  // Two hosts that would land on different runners if the host decided.
  const hosts = Array.from({ length: 40 }, (_, i) => `grocery${i}.example`);
  const a = hosts[0];
  const b = hosts.find((h) => highestFor(h, addrs) !== highestFor(a, addrs));
  assert.ok(b, 'two hosts the host alone would split');
  const seen = [];
  const runner = (at) => http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ at, host: req.headers.host });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const runners = new Map(addrs.map((addr) => [addr, runner(addr)]));
  const platformPort = await listen(platform);
  const ports = new Map();
  for (const [addr, srv] of runners) ports.set(addr, await listen(srv));
  const gate = createGate({
    platformUrl: `http://127.0.0.1:${platformPort}`,
    resolveUpstream: () => ({ host: '127.0.0.1', port: 0 }),
    resolveRunners: async () => addrs,
    log: { error() {}, warn() {} },
  });
  const realRequest = http.request;
  http.request = (opts, cb) => realRequest({ ...opts, hostname: '127.0.0.1', port: ports.get(opts.hostname) ?? opts.port }, cb);
  const gatePort = await listen(gate);
  const ask = (method, host) => new Promise((resolve, reject) => {
    const req = realRequest({ host: '127.0.0.1', port: gatePort, method, path: '/api/items', headers: { host } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    for (const host of [a, b, a, b]) {
      assert.equal(await ask('GET', host), 200);
      assert.equal(await ask('POST', host), 200);
    }
    assert.equal(seen.length, 8);
    assert.deepEqual([...new Set(seen.map((s) => s.at))], [expected], 'every request of the database, under either host, went to its runner');
  } finally {
    http.request = realRequest;
    for (const srv of [gate, ...runners.values(), platform]) {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      await new Promise((r) => srv.close(() => r()));
    }
  }
});

test('a release puts its runner and data images in place when it starts, not at the next twin build', async () => {
  const { JOBS } = require('../src/workflow/clock/services.ts');
  const job = JOBS.find((j) => j.name === 'wasm-backends');
  assert.ok(job, 'the clock runs it');
  assert.equal(job.newestOnly, true, 'only the newest build applies its images, as for the gate');
  assert.deepEqual(await job.run({}, { config: { appRuntime: 'docker' } }), { off: true }, 'nothing off Kubernetes');
  const k8s = require('../src/services/kubernetes');
  const real = k8s.ensureWasmBackends;
  const seen = [];
  k8s.ensureWasmBackends = async (config) => {
    seen.push(config.appRuntime);
    return seen.length === 1 ? { runner: 'usernode-wasm-runner', data: 'usernode-wasm-data', namespace: 'social-apps' } : null;
  };
  try {
    assert.deepEqual(await job.run({}, { config: { appRuntime: 'kubernetes' } }), { applied: 'usernode-wasm-runner' });
    assert.deepEqual(await job.run({}, { config: { appRuntime: 'kubernetes' } }), { off: true }, 'Wasm previews off: nothing applied');
    assert.deepEqual(seen, ['kubernetes', 'kubernetes']);
  } finally {
    k8s.ensureWasmBackends = real;
  }
});

test("the Node preview's stylesheet is asked for again while the preview is still coming up, and only then", async () => {
  const runtime = require('../src/services/wasm-runtime');
  const ref = { runtimeName: 'node-preview', runtimeKind: 'docker' };
  const css = 'body{color:red}';
  const realFetch = globalThis.fetch;
  const run = async (answers, opts = {}) => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(url);
      const a = answers[Math.min(calls.length - 1, answers.length - 1)];
      if (a === 'down') throw new TypeError('fetch failed');
      return new Response(a === 200 ? css : 'nope', { status: a, headers: { 'content-type': a === 200 ? 'text/css' : 'text/plain' } });
    };
    try {
      const got = await runtime.nodeStylesheet({ appRuntime: 'docker' }, ref, { retriesMs: [1, 1], ...opts });
      return { got: got && got.toString(), calls: calls.length };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  assert.deepEqual(await run(['down', 200]), { got: css, calls: 2 }, 'not answering yet: asked again');
  assert.deepEqual(await run([503, 503, 200]), { got: css, calls: 3 }, 'a 5xx: asked again');
  assert.deepEqual(await run([404]), { got: null, calls: 1 }, "no stylesheet is the preview's answer: not asked again");
  assert.deepEqual(await run(['down']), { got: null, calls: 3 }, 'three tries at most');
  const done = new AbortController();
  done.abort();
  assert.deepEqual(await run(['down'], { signal: done.signal }), { got: null, calls: 1 }, "past the twin's deadline: no second try");
});

// ── The twin, started with the build (wasm-runtime startTwin, finishTwin) ──

// The runner, the cluster and the databases stood in for: `build(n, sent)`
// answers the n-th module build (sent: the stylesheet's length, if one was
// sent beside the source), `setup(signal)` the app's setup.
async function withTwinRig({ build, setup }, fn) {
  const runtime = require('../src/services/wasm-runtime');
  const k8s = require('../src/services/kubernetes');
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const saved = {
    ensure: k8s.ensureWasmBackends, origin: k8s.wasmRunnerOrigin, ingress: k8s.applyTwinIngress,
    password: dbManager.setTwinOwnerPassword, fetch: globalThis.fetch,
  };
  const env = { ...passEnv, WASM_RUNNER_TOKEN: 'r'.repeat(40), WASM_DB_SECRET: 's'.repeat(40) };
  const savedEnv = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  previews._resetForTest();
  const seen = { builds: [], setups: 0, routes: [], nodeStylesheets: 0 };
  k8s.ensureWasmBackends = async () => ({});
  k8s.wasmRunnerOrigin = () => 'http://runner.test';
  k8s.applyTwinIngress = async (_config, { hostname }) => { seen.routes.push(hostname); };
  dbManager.setTwinOwnerPassword = async () => {};
  globalThis.fetch = async (url, opts = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/_wasm/build') {
      const sent = opts.headers['x-wasm-stylesheet-length'];
      seen.builds.push(sent ? Number(sent) : null);
      return build(seen.builds.length, sent ? Number(sent) : null);
    }
    if (pathname === '/_wasm/setup') { seen.setups += 1; return setup(opts.signal); }
    if (pathname === '/tailwind.css') {
      seen.nodeStylesheets += 1;
      return new Response('body{color:red}', { headers: { 'content-type': 'text/css' } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'twin-src-'));
  await fsp.writeFile(path.join(dir, 'server.js'), 'require("express")().listen(3000);\n');
  const start = (extra = {}) => runtime.startTwin({}, { query: async () => ({ rows: [], rowCount: 1 }) }, {
    app: { id: 5, slug: 'grocery', name: 'Grocery' }, sessionId: 101, db: previews.twinDb(ATTEMPT), hostname: 'grocery--s101--wasm.test',
    sourceDir: dir, clone: async () => ({ server: dbManager.PREVIEW_SERVER }), ...extra,
  });
  const finish = (early, opts = {}) => runtime.finishTwin({}, { query: async () => ({ rows: [], rowCount: 1 }) }, early, {
    app: { id: 5, slug: 'grocery', name: 'Grocery' }, sessionId: 101, db: previews.twinDb(ATTEMPT), hostname: 'grocery--s101--wasm.test',
    nodeRef: { runtimeKind: 'docker', runtimeName: 'node-preview' }, ...opts,
  });
  try {
    return await fn({ start, finish, seen });
  } finally {
    Object.assign(k8s, { ensureWasmBackends: saved.ensure, wasmRunnerOrigin: saved.origin, applyTwinIngress: saved.ingress });
    dbManager.setTwinOwnerPassword = saved.password;
    globalThis.fetch = saved.fetch;
    for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    previews._resetForTest();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

function moduleAnswer(stylesheet, { n = 1 } = {}) {
  const bytes = Buffer.from(`module ${n}`);
  const headers = { 'x-module-sha256': crypto.createHash('sha256').update(bytes).digest('hex') };
  if (stylesheet) headers['x-wasm-stylesheet'] = stylesheet;
  if (stylesheet === 'built') headers['x-wasm-stylesheet-ms'] = '1200';
  return new Response(bytes, { headers });
}
const setupOk = async () => new Response(JSON.stringify({ ok: true, ms: 4 }), { headers: { 'content-type': 'application/json' } });

test('a twin starts with the build: its stylesheet made in Wasm, it is set up and routed before the Node preview is up', async () => {
  await withTwinRig({ build: () => moduleAnswer('built'), setup: setupOk }, async ({ start, finish, seen }) => {
    const early = start();
    await early.archived;
    const got = await early.settled;
    assert.ok(got.twin, 'set up and routed on its own');
    assert.deepEqual(Object.keys(early.timeline).sort(), ['built', 'cloned', 'routed']);
    assert.deepEqual(seen.builds, [null], 'one build, no stylesheet sent');
    assert.deepEqual(seen.routes, ['grocery--s101--wasm.test']);
    const done = await finish(early);
    assert.equal(done.twin, got.twin, 'the twin started is the one kept');
    assert.deepEqual([done.made.stylesheet, done.made.stylesheetMs, done.nodeBytes], ['built', 1200, null]);
    assert.equal(seen.nodeStylesheets, 0, "the Node preview's stylesheet is not asked for");
    assert.ok('previewUp' in done.timeline);
  });
});

test("a twin whose stylesheet the runner does not make gets the Node preview's, after the deploy", async () => {
  for (const said of ['none; the build script is not a Tailwind command this builds', null]) {
    await withTwinRig({ build: (n) => moduleAnswer(n === 1 ? said : 'sent', { n }), setup: setupOk }, async ({ start, finish, seen }) => {
      const early = start();
      const got = await early.settled;
      assert.equal(got.twin, null, 'not set up without its stylesheet');
      assert.equal(seen.setups, 0);
      const done = await finish(early);
      assert.deepEqual(seen.builds, [null, 'body{color:red}'.length], 'built again with the Node preview\'s stylesheet');
      assert.equal(seen.nodeStylesheets, 1);
      assert.equal(done.made.stylesheet, 'none');
      assert.equal(done.made.stylesheetReason, said ? 'the build script is not a Tailwind command this builds' : 'the runner does not make stylesheets');
      assert.equal(done.built.stylesheet, 'sent');
      assert.equal(done.twin.mod, crypto.createHash('sha256').update('module 2').digest('hex'), 'the module served is the second one');
      assert.ok(done.timeline.rebuilt <= done.timeline.routed);
    });
  }
});

test('a twin the runner refuses is not built twice, and one past its deadline stops and leaves the preview without it', async () => {
  const refused = () => new Response('the npm package sharp is not covered by the adapters', { status: 422 });
  await withTwinRig({ build: refused, setup: setupOk }, async ({ start, finish, seen }) => {
    await assert.rejects(finish(start()), (err) => err.wasmBuild === true && /sharp/.test(err.message) && !err.timedOut);
    assert.deepEqual(seen.builds, [null], 'one try');
  });
  const hangs = (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await withTwinRig({ build: () => moduleAnswer('built'), setup: hangs }, async ({ start, finish, seen }) => {
    const early = start();
    await assert.rejects(finish(early, { deadlineMs: 50 }), (err) => err.timedOut === true);
    assert.equal(seen.routes.length, 0, 'not routed');
    assert.equal((await early.settled).twin, null);
  });
});

test('the staging build starts the twin before its image, lets the checkout go once read, and stops the twin when it fails', () => {
  const src = require('node:fs').readFileSync(require.resolve('../src/services/staging.js'), 'utf8');
  const started = src.indexOf("require('./wasm-runtime').startTwin(");
  assert.ok(started > 0 && started < src.indexOf('await Promise.allSettled([buildImage(), cloneDatabase()])'), 'started before the image build');
  assert.match(src, /if \(twinWork\) await twinWork\.archived\.catch\(\(\) => \{\}\);\n\s+await docker\.execFileAsync\('rm', \['-rf', cloneDir\]\)/);
  assert.match(src, /log\.error\('staging', 'Staging build failed'[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(twinWork\) \{\n\s*twinWork\.abort\(\);\n\s*await twinWork\.settled;/);
});
