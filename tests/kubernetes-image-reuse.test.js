// test:changed: when src/cli/ src/framework2/ src/shared/ src/prompts/ (worker source boundary)
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveImage, isTransientRegistryError } = require('../scripts/resolve-kubernetes-image');

const digest = `sha256:${'a'.repeat(64)}`;
const manifest = { digest, manifests: [{
  digest: `sha256:${'b'.repeat(64)}`,
  platform: { os: 'linux', architecture: 'amd64' },
}] };

function repository(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-image-reuse-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), contents);
  };
  for (const file of ['.dockerignore', 'worker/Dockerfile', 'worker/worker-run.sh',
    'worker/session-bootstrap.js', 'worker/shots-hosted-origins.js', 'worker/shots-hosted-app-contract.js', 'capture/Dockerfile',
    'capture/capture.js', 'shots/hosted-app-fixture.js', 'src/services/visible-changes.js',
    '.github/workflows/build-kubernetes-images.yml', '.github/actions/build-kubernetes-image/action.yml',
    'scripts/resolve-kubernetes-image.js', 'frontend/ui.js']) write(file, `original ${file}\n`);
  write('worker/Dockerfile.dockerignore', fs.readFileSync(path.join(__dirname, '../worker/Dockerfile.dockerignore')));
  write('capture/Dockerfile.dockerignore', fs.readFileSync(path.join(__dirname, '../capture/Dockerfile.dockerignore')));
  // Real Git trees, without commits or user Git signing hooks/configuration.
  const revision = () => { git('add', '.'); return git('write-tree'); };
  return { cwd, git, write, revision };
}

// `retry` collects the resolver's retry behaviour: every registry lookup, the
// delay before each retry and the warning it printed. Tests that do not care
// omit it; the sleep is always a no-op so a retrying test does not wait.
function resolve(repo, options = {}, inspect = () => JSON.stringify(manifest), retry = null) {
  return resolveImage({
    component: 'worker', owner: 'Usernode-Labs', revision: repo.revision(),
    ref: 'refs/heads/main', claudeCodeVersion: '2.1.251', ...options,
  }, {
    cwd: repo.cwd,
    run(file, args) {
      if (file === 'git') return repo.git(...args);
      assert.equal(file, 'docker');
      assert.deepEqual(args.slice(0, 3), ['buildx', 'imagetools', 'inspect']);
      assert.deepEqual(args.slice(4), ['--format', '{{json .Manifest}}']);
      if (retry) retry.lookups += 1;
      return inspect(args[3]);
    },
    sleep(ms) { if (retry) retry.delays.push(ms); },
    warn(message) { if (retry) retry.warnings.push(message); },
  });
}

function retryLog() {
  return { lookups: 0, delays: [], warnings: [] };
}

function registryError(stderr) {
  return Object.assign(new Error(`Command failed: docker buildx imagetools inspect\n${stderr}`), { stderr });
}

// The exact failure that skipped #2589's release.
const CONNECTION_RESET = 'ERROR: failed to copy: httpReadSeeker: failed open: failed to do request: '
  + 'Get "https://pkg-containers.githubusercontent.com/ghcrblobs07/blobs/sha256:603f39f2": '
  + 'read tcp 10.1.0.217:39248->185.199.110.154:443: read: connection reset by peer';

test('unchanged component reuses the index digest across unrelated source changes', t => {
  const repo = repository(t);
  const first = resolve(repo);
  repo.write('frontend/ui.js', 'changed UI\n');
  const next = resolve(repo);
  assert.equal(next.reuse_tag, first.reuse_tag);
  assert.equal(next.digest, digest); // Index digest, not its child image digest.
  assert.equal(next.image, 'ghcr.io/usernode-labs/social-vibecoding-worker');
  assert.equal(next.reason, 'matching-build-inputs');
});

test('all component inputs invalidate reuse, including modes, removals and Docker ignore rules', t => {
  const repo = repository(t);
  let previous = resolve(repo).reuse_tag;
  const changes = [
    () => repo.write('worker/worker-run.sh', 'new runtime behavior\n'),
    () => fs.chmodSync(path.join(repo.cwd, 'worker/worker-run.sh'), 0o755),
    () => repo.write('worker/Dockerfile', 'FROM new-base\n'),
    () => repo.write('worker/.dockerignore', '*.log\n'),
    () => repo.write('worker/new-dependency.lock', 'version=2\n'),
    () => fs.unlinkSync(path.join(repo.cwd, 'worker/new-dependency.lock')),
  ];
  for (const change of changes) {
    change();
    const next = resolve(repo).reuse_tag;
    assert.notEqual(next, previous);
    previous = next;
  }
});

test('Wasm image keys ignore only documentation excluded by Docker', t => {
  const repo = repository(t);
  const ignore = 'runtime/wasm/.dockerignore';
  repo.write(ignore, fs.readFileSync(path.join(__dirname, '..', ignore)));
  const keys = () => ['wasm-runner', 'wasm-data', 'wasm-tables'].map(component => resolve(repo, { component }).reuse_tag);
  const initial = keys();
  repo.write('runtime/wasm/README.md', 'new documentation');
  repo.write('runtime/wasm/tables/README.md', 'table documentation');
  assert.deepEqual(keys(), initial);
  let previous = initial;
  for (const file of ['Cargo.lock', 'runner/src/main.rs', 'intl/locales.txt', 'Dockerfile.tables',
    '.dockerignore', 'README.md']) {
    repo.write('runtime/wasm/' + file, 'changed input');
    const next = keys();
    next.forEach((key, i) => assert.notEqual(key, previous[i], file));
    previous = next;
  }
  repo.write(ignore, fs.readFileSync(path.join(__dirname, '..', ignore)));
  repo.write('runtime/wasm/Dockerfile.runner.dockerignore', 'target/');
  const overridden = keys();
  repo.write('runtime/wasm/tables/README.md', 'included by the override');
  assert.notDeepEqual(keys(), overridden);
});

test('worker and capture inputs are independent', t => {
  const repo = repository(t);
  const worker = resolve(repo).reuse_tag;
  let capture = resolve(repo, { component: 'capture' }).reuse_tag;
  for (const file of ['capture/capture.js', 'shots/hosted-app-fixture.js']) {
    repo.write(file, `new ${file} behavior\n`);
    const next = resolve(repo, { component: 'capture' }).reuse_tag;
    assert.equal(resolve(repo).reuse_tag, worker);
    assert.notEqual(next, capture);
    capture = next;
  }
  // Platform-only services are outside both contexts.
  repo.write('src/services/visible-changes.js', 'new declaration schema\n');
  assert.equal(resolve(repo, { component: 'capture' }).reuse_tag, capture);
  assert.equal(resolve(repo).reuse_tag, worker);
  repo.write('src/cli/app.js', 'new app command\n');
  assert.equal(resolve(repo, { component: 'capture' }).reuse_tag, capture);
  assert.notEqual(resolve(repo).reuse_tag, worker);
  const previous = resolve(repo).reuse_tag;
  repo.write('runtime/wasm/tables/src/http.rs', 'new table behavior');
  assert.notEqual(resolve(repo).reuse_tag, previous);
});

test('worker reuse tracks the local app runtime and excludes platform code', t => {
  const repo = repository(t);
  let key = resolve(repo).reuse_tag;
  for (const file of ['src/routes/apps.js', 'src/services/db-manager.js', 'src/services/template.js',
    'src/workflow/legacy.ts', 'src/framework2-platform/react-release.js', 'src/db/migrations/example.sql']) {
    repo.write(file, 'platform change');
    assert.equal(resolve(repo).reuse_tag, key, file);
  }
  for (const file of ['src/framework2/dev-host/index.ts', 'src/framework2/schema/apply.js',
    'src/framework2/starter/files/package-lock.json', 'src/shared/starter-page.js',
    'src/framework2/react-release-worker.js', 'src/framework2/react-conventions.md',
    'src/shared/new/nested.js', 'src/framework2/new-helper.js', 'src/prompts/app-conventions.md',
    'public/usernode-bridge/v1/bridge.js']) {
    repo.write(file, 'worker change');
    const next = resolve(repo).reuse_tag;
    assert.notEqual(next, key, file);
    key = next;
  }
});

function workerPackage(t) {
  const root = path.resolve(__dirname, '..');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-cli-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  // Copy rather than link source so relative imports cannot escape into the
  // full checkout. The Dockerfile runs the live database and preview tests.
  const rules = fs.readFileSync(path.join(root, 'worker/Dockerfile.dockerignore'), 'utf8');
  for (const line of rules.split(/\r?\n/)) {
    if (!/^!(src|public|tools|\.agents|package\.json)(\/|$)/.test(line)) continue;
    const file = line.slice(1);
    if (file.startsWith('src/')) {
      assert.ok(fs.statSync(path.join(root, file)).isDirectory(), 'Package a source directory, not ' + file);
    }
    fs.cpSync(path.join(root, file), path.join(cwd, file), { recursive: true });
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');
  return cwd;
}

// Parse imports even in lazy branches and entry points the CLI never loads.
// Resolve relative paths inside the isolated copy, never against the checkout.
function checkWorkerImports(cwd, files) {
  const ts = require('typescript');
  const { createRequire } = require('node:module');
  const src = path.join(cwd, 'src');
  for (const file of files || fs.readdirSync(src, { recursive: true })) {
    // Starter files are project input compiled by Vite, not worker modules.
    if (file.startsWith(path.join('framework2', 'starter', 'files') + path.sep)
        || !/\.[cm]?[jt]sx?$/.test(file)) continue;
    const full = path.join(src, file);
    const local = createRequire(full);
    const tree = ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest);
    // The dev host uses both createRequire(url)(name) and a named loader.
    // Collect declarations first so a lazy function above one is checked too.
    const factories = new Set(['createRequire']);
    const loaders = new Set(['require']);
    function collect(node) {
      if ((ts.isImportSpecifier(node) || ts.isBindingElement(node)) && node.propertyName?.text === 'createRequire') {
        factories.add(node.name.text);
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
          && isFactoryCall(node.initializer)) loaders.add(node.name.text);
      ts.forEachChild(node, collect);
    }
    function isFactoryCall(node) {
      return ts.isCallExpression(node) && (factories.has(node.expression.getText(tree))
        || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'createRequire'));
    }
    collect(tree);
    function visit(node) {
      let spec;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const loader = ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve'
          ? callee.expression : callee;
        if (callee.kind === ts.SyntaxKind.ImportKeyword || loaders.has(loader.getText(tree))
            || isFactoryCall(loader)) spec = node.arguments[0];
      }
      if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('.')) {
        assert.doesNotThrow(() => local.resolve(spec.text),
          file + ' imports ' + spec.text + ' outside the worker package or missing from it');
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
}

test('worker source cannot import platform services, even from an unused module', t => {
  const cwd = workerPackage(t);
  checkWorkerImports(cwd);
  const helper = 'shared/new-helper.ts';
  for (const code of [
    "export function lazy() { return require('../services/db-manager'); }",
    "import { value } from '../framework2-platform/release.js';",
    "export * from '../services/logger.js';",
    "const path = require.resolve('../services/logger.js');",
    "createRequire(import.meta.url)('../services/logger');",
    "const read = createRequire(import.meta.url); read('../services/logger');",
    "import { createRequire as make } from 'node:module'; const read = make(import.meta.url); read.resolve('../services/logger');",
    "const { createRequire: make } = require('node:module'); make(__filename)('../services/logger');",
    "const load = () => import('../services/logger.js');",
  ]) {
    fs.writeFileSync(path.join(cwd, 'src', helper), code);
    assert.throws(() => checkWorkerImports(cwd, [helper]), /new-helper.ts imports/);
  }
});

test('the standalone React starter matches an empty platform project', () => {
  const { starterFiles } = require('../src/framework2/starter');
  const { getTemplateFiles } = require('../src/services/template');
  assert.deepEqual(starterFiles(), starterFiles(getTemplateFiles('App', 'app', 'postgres://unused/unused')));
});

test('the packaged worker supports the app CLI and React release checkout', t => {
  const cwd = workerPackage(t);
  const run = (...args) => execFileSync(process.execPath, args, { cwd, encoding: 'utf8' });
  assert.match(run('tools/social-vibecoding', 'app', 'conventions', '--list'), /who-can-see-and-change-a-table/);
  run('-e', `
    const assert = require('node:assert/strict');
    const files = require('./src/framework2/starter').starterFiles();
    require('node:fs').writeFileSync('dapp.json', files.find(f => f.path === 'dapp.json').content);
    assert.deepEqual(require('./src/framework2/dev-host/project.ts').readProject('.').problems, []);
    require('./src/framework2/dev-host/index.ts');
    require('./src/framework2/dev-host/run-tests.ts');
    require('./src/framework2/react-toolchain');
    require('./src/framework2/project');
    require('./src/shared/app-host-config');
  `);
  assert.match(run('tools/social-vibecoding', 'app', 'conventions', '--list'), /typed-data-and-live-reads/);

  // The platform launches this script directly, outside the app CLI import
  // graph. Exercise its checkout against a local repository without credentials.
  const repo = repository(t);
  repo.write('dapp.json', fs.readFileSync(path.join(cwd, 'dapp.json')));
  const sha = repo.git('-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgSign=false', 'commit-tree', repo.revision(), '-m', 'Project');
  const checkout = fs.mkdtempSync(path.join(cwd, 'checkout-'));
  execFileSync(process.execPath, ['src/framework2/react-release-worker.js', 'checkout', checkout], {
    cwd, env: { ...process.env, REPO_URL: repo.cwd, GIT_REF: sha, PROJECT_SOURCE_TOKEN: '' },
  });
  assert.deepEqual(fs.readFileSync(path.join(checkout, 'dapp.json')), fs.readFileSync(path.join(cwd, 'dapp.json')));
});

test('the resolved Claude Code version invalidates only the worker image', t => {
  const repo = repository(t);
  const worker = resolve(repo, { claudeCodeVersion: '2.1.251' }).reuse_tag;
  const capture = resolve(repo, {
    component: 'capture', claudeCodeVersion: '2.1.251',
  }).reuse_tag;

  assert.notEqual(
    resolve(repo, { claudeCodeVersion: '2.1.272' }).reuse_tag,
    worker,
  );
  assert.equal(resolve(repo, {
    component: 'capture', claudeCodeVersion: '2.1.272',
  }).reuse_tag, capture);
});

test('release scheduling and database workflow edits preserve the reusable build keys', t => {
  const repo = repository(t);
  const components = ['worker', 'capture'];
  const before = components.map(component => resolve(repo, { component }).reuse_tag);
  repo.write('.github/workflows/build-kubernetes-images.yml', 'changed release lock and PostgreSQL check\n');
  assert.deepEqual(components.map(component => resolve(repo, { component }).reuse_tag), before);
});

test('build action and context assembler changes invalidate both keys', t => {
  const repo = repository(t);
  for (const file of ['.github/actions/build-kubernetes-image/action.yml', 'scripts/resolve-kubernetes-image.js']) {
    const before = ['worker', 'capture'].map(component => resolve(repo, { component }).reuse_tag);
    repo.write(file, 'changed build recipe\n');
    for (const [index, component] of ['worker', 'capture'].entries()) {
      assert.notEqual(resolve(repo, { component }).reuse_tag, before[index]);
    }
  }
});

test('capture keys change with its Docker ignore rules and every shared source it copies', t => {
  const repo = repository(t);
  const capture = () => resolve(repo, { component: 'capture' }).reuse_tag;
  let previous = capture();
  for (const file of ['capture/Dockerfile',
    'worker/session-bootstrap.js', 'worker/shots-hosted-origins.js', 'worker/shots-hosted-app-contract.js']) {
    repo.write(file, `changed ${file}\n`);
    const next = capture();
    assert.notEqual(next, previous, file);
    previous = next;
  }
  fs.chmodSync(path.join(repo.cwd, 'worker/session-bootstrap.js'), 0o755);
  assert.notEqual(capture(), previous, 'shared file modes also affect the image');
  previous = capture();
  repo.write('.dockerignore', 'root rules that apply to other Dockerfiles\n');
  repo.write('worker/worker-run.sh', 'worker-only runtime change\n');
  repo.write('shots/some-unrelated-tool.js', 'shots-only runtime change\n');
  assert.equal(capture(), previous);
});

test('adding a capture context path enables it and makes its changes affect reuse', t => {
  const repo = repository(t);
  const capture = () => resolve(repo, { component: 'capture' }).reuse_tag;
  const file = 'capture/Dockerfile.dockerignore';
  const rules = fs.readFileSync(path.join(repo.cwd, file), 'utf8');
  repo.write('worker/new-capture-helper.js', 'new helper\n');
  const before = capture();
  repo.write(file, `${rules}!worker/new-capture-helper.js\n`);
  const included = capture();
  assert.notEqual(included, before);
  repo.write('worker/new-capture-helper.js', 'revised helper\n');
  assert.notEqual(capture(), included);

  repo.write(file, '**\n!worker/*.js\n');
  assert.throws(capture, /allow only literal paths/, 'an unkeyed glob cannot broaden the context');
  repo.write(file, '!capture\n');
  assert.throws(capture, /must exclude \*\*/, 'the context is closed by default');
});

test('a published input key can only reuse the build it names', t => {
  for (const [component, file] of [
    ['worker', 'worker/Dockerfile'],
    ['capture', 'worker/shots-hosted-app-contract.js'],
  ]) {
    const repo = repository(t);
    const published = resolve(repo, { component }).reuse_tag;
    const inspect = tag => {
      if (tag === published) return JSON.stringify(manifest);
      throw registryError('manifest unknown');
    };
    repo.write('.github/workflows/build-kubernetes-images.yml', 'new release scheduler\n');
    assert.equal(resolve(repo, { component }, inspect).digest, digest);
    repo.write(file, 'changed build input\n');
    const next = resolve(repo, { component }, inspect);
    assert.equal(next.digest, '');
    assert.equal(next.reason, 'image-not-found');
  }
});

test('candidate branches cannot supply the stable reuse key', t => {
  const repo = repository(t);
  assert.notEqual(resolve(repo).reuse_tag, resolve(repo, { ref: 'refs/heads/feat/k8s' }).reuse_tag);
});

test('platform always builds without consulting the reuse registry', t => {
  const repo = repository(t);
  for (const forceRebuild of ['none', 'worker', 'capture', 'all']) {
    const result = resolve(repo, { component: 'platform', forceRebuild }, () => assert.fail('unexpected lookup'));
    assert.equal(result.digest, '');
    assert.equal(result.reuse_tag, '');
    assert.equal(result.refresh, String(forceRebuild === 'all'));
  }
});

test('manual refresh bypasses reuse only for selected components', t => {
  const repo = repository(t);
  for (const component of ['worker', 'capture']) {
    for (const forceRebuild of [component, 'all']) {
      const result = resolve(repo, { component, forceRebuild }, () => assert.fail('unexpected lookup'));
      assert.equal(result.digest, '');
      assert.equal(result.refresh, 'true');
      assert.equal(result.reason, 'forced-refresh');
      assert.match(result.reuse_tag, /:inputs-[a-f0-9]{64}$/);
    }
    const result = resolve(repo, { component, forceRebuild: component === 'worker' ? 'capture' : 'worker' });
    assert.equal(result.digest, digest);
    assert.equal(result.refresh, 'false');
  }
});

test('missing or deleted images rebuild without returning a digest', t => {
  const repo = repository(t);
  for (const stderr of ['ERROR: image: not found', 'manifest unknown', 'unexpected status: 404 Not Found']) {
    const result = resolve(repo, {}, () => { throw Object.assign(new Error('inspect failed'), { stderr }); });
    assert.equal(result.digest, '');
    assert.equal(result.reason, 'image-not-found');
    assert.equal(result.refresh, 'false');
  }
});

test('registry authentication and transport failures stop release resolution', t => {
  const repo = repository(t);
  for (const stderr of ['401 Unauthorized', '403 Forbidden', '429 Too Many Requests', 'TLS handshake timeout']) {
    assert.throws(() => resolve(repo, {}, () => {
      throw Object.assign(new Error(stderr), { stderr });
    }), new RegExp(stderr));
  }
});

test('a dropped registry connection is retried and the reused digest still resolves', t => {
  const repo = repository(t);
  const retry = retryLog();
  let failuresLeft = 2;
  const result = resolve(repo, {}, () => {
    if (failuresLeft-- > 0) throw registryError(CONNECTION_RESET);
    return JSON.stringify(manifest);
  }, retry);
  assert.equal(result.digest, digest);
  assert.equal(result.reason, 'matching-build-inputs');
  assert.equal(retry.lookups, 3);
  assert.deepEqual(retry.delays, [2000, 4000]); // Backs off; never sleeps after the last attempt.
  assert.equal(retry.warnings.length, 2);
  assert.match(retry.warnings[0], /attempt 1\/3.*retrying in 2000ms.*connection reset by peer/);
  assert.match(retry.warnings[0], /^ghcr\.io\/usernode-labs\/social-vibecoding-worker:inputs-/);
});

test('a registry that keeps failing exhausts three attempts and then fails the release', t => {
  const repo = repository(t);
  for (const stderr of [CONNECTION_RESET, '429 Too Many Requests', 'TLS handshake timeout',
    'unexpected status: 503 Service Unavailable', 'dial tcp: lookup ghcr.io: no such host']) {
    const retry = retryLog();
    assert.throws(() => resolve(repo, {}, () => { throw registryError(stderr); }, retry),
      error => error.stderr === stderr);
    assert.equal(retry.lookups, 3, stderr);
    assert.deepEqual(retry.delays, [2000, 4000], stderr);
  }
  // execFileSync's own deadline, which arrives as a code rather than as stderr.
  const retry = retryLog();
  assert.throws(() => resolve(repo, {}, () => {
    throw Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT', stderr: '' });
  }, retry), /ETIMEDOUT/);
  assert.equal(retry.lookups, 3);
});

test('authentication failures and cache misses are not retried', t => {
  const repo = repository(t);
  for (const stderr of ['401 Unauthorized', '403 Forbidden', 'denied: permission_denied']) {
    const retry = retryLog();
    assert.throws(() => resolve(repo, {}, () => { throw registryError(stderr); }, retry), new RegExp(stderr));
    assert.equal(retry.lookups, 1, stderr);
    assert.deepEqual(retry.delays, [], stderr);
  }
  const retry = retryLog();
  const result = resolve(repo, {}, () => { throw registryError('manifest unknown'); }, retry);
  assert.equal(result.reason, 'image-not-found');
  assert.equal(retry.lookups, 1);
  assert.deepEqual(retry.delays, []);
});

test('a transient error on a later attempt still counts against the same budget', t => {
  const repo = repository(t);
  const retry = retryLog();
  const failures = [CONNECTION_RESET, '401 Unauthorized'];
  assert.throws(() => resolve(repo, {}, () => { throw registryError(failures.shift()); }, retry),
    /401 Unauthorized/);
  // Retried the reset once, then stopped at the deterministic failure.
  assert.equal(retry.lookups, 2);
  assert.deepEqual(retry.delays, [2000]);
});

test('transient registry errors are recognised by what the registry client says', () => {
  for (const transient of [CONNECTION_RESET, 'connection refused', 'write: broken pipe',
    'unexpected EOF', 'i/o timeout', 'TLS handshake timeout', 'context deadline exceeded (Client.Timeout)',
    'lookup ghcr.io: no such host', 'lookup ghcr.io: server misbehaving',
    'unexpected status: 429 Too Many Requests', 'unexpected status: 502 Bad Gateway',
    'unexpected status code 503', 'received unexpected HTTP status: 500 Internal Server Error']) {
    assert.equal(isTransientRegistryError(registryError(transient)), true, transient);
  }
  assert.equal(isTransientRegistryError({ code: 'ETIMEDOUT' }), true);
  for (const deterministic of ['401 Unauthorized', '403 Forbidden', 'denied: permission_denied',
    'unexpected status: 400 Bad Request', 'manifest unknown', 'not found',
    'invalid reference format', '']) {
    assert.equal(isTransientRegistryError(registryError(deterministic)), false, deterministic);
  }
  // A digest or a URL that happens to contain three digits is not a status code.
  assert.equal(isTransientRegistryError(registryError(
    'ERROR: blobs/sha256:603f39f28e36ae7e13d3ae817d27aa5722275ab0927c12196fda0c282275946b: denied')), false);
  assert.equal(isTransientRegistryError(null), false);
});

test('invalid registry responses and incompatible platforms cannot become release digests', t => {
  const repo = repository(t);
  for (const response of ['not JSON', '{}', JSON.stringify({ ...manifest, digest: 'latest' }),
    JSON.stringify({ digest, manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }] })]) {
    assert.throws(() => resolve(repo, {}, () => response));
  }
});

test('invalid workflow inputs fail before consulting the registry', t => {
  const repo = repository(t);
  for (const options of [{ component: '../worker' }, { revision: 'main' }, { owner: 'owner\ninjected=x' },
    { ref: 'refs/tags/v1' }, { forceRebuild: 'yes' }, { claudeCodeVersion: undefined },
    { claudeCodeVersion: '' },
    { claudeCodeVersion: 'latest' }, { claudeCodeVersion: '2.1.251; echo unsafe' }]) {
    assert.throws(() => resolve(repo, options, () => assert.fail('unexpected lookup')));
  }
});

test('workflow CLI writes a reused digest to GitHub outputs without building', t => {
  const repo = repository(t);
  repo.write('bin/docker', `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(manifest)}'\n`);
  fs.chmodSync(path.join(repo.cwd, 'bin/docker'), 0o755);
  const output = path.join(repo.cwd, 'github-output');
  execFileSync(process.execPath, [path.resolve(__dirname, '../scripts/resolve-kubernetes-image.js')], {
    cwd: repo.cwd, encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(repo.cwd, 'bin')}:${process.env.PATH}`,
      COMPONENT: 'worker', GITHUB_REPOSITORY_OWNER: 'Usernode-Labs', GITHUB_SHA: repo.revision(),
      GITHUB_REF: 'refs/heads/main', FORCE_REBUILD: 'none', CLAUDE_CODE_VERSION: '2.1.272',
      GITHUB_OUTPUT: output },
  });
  const values = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
  assert.equal(values.digest, digest);
  assert.equal(values.refresh, 'false');
  assert.equal(values.reason, 'matching-build-inputs');
  assert.match(values.reuse_tag, /^ghcr\.io\/usernode-labs\/social-vibecoding-worker:inputs-[a-f0-9]{64}$/);
});

test('frontend warming only restores regular inputs from a two-parent candidate on current main', (t) => {
  const { cwd, git, write, revision } = repository(t);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const inputs = ['frontend/src/page.tsx', 'frontend/@/kit.ts', 'frontend/locales/en.json', 'public/js/app.js', 'styles/app.css'];
  for (const file of [...inputs, 'Dockerfile.kubernetes', 'frontend/package-lock.json', 'scripts/other.js']) write(file, 'original');
  const base = git('commit-tree', revision(), '-m', 'base');
  git('update-ref', 'HEAD', base);
  const head = git('commit-tree', revision(), '-p', base, '-m', 'proposal');
  const output = path.join(cwd, '.git', 'output');
  const run = (change, parents = [base, head]) => {
    change();
    const candidate = git('commit-tree', revision(), ...parents.flatMap((p) => ['-p', p]), '-m', 'candidate');
    git('restore', '--source=HEAD', '--staged', '--worktree', '--', '.');
    write('.git/FETCH_HEAD', candidate + '\n');
    write('.git/output', '');
    execFileSync('bash', [path.join(__dirname, '../scripts/prepare-frontend-cache.sh'), head],
      { cwd, env: { ...process.env, GITHUB_OUTPUT: output } });
    return fs.readFileSync(output, 'utf8');
  };
  const edit = () => write(inputs[0], 'new');
  assert.equal(run(edit, [head, base]), '', 'stale main or head');
  assert.equal(run(edit, [base]), '', 'not a merge');
  assert.equal(run(() => write('scripts/other.js', 'server only')), '');
  for (const file of ['Dockerfile.kubernetes', 'frontend/package-lock.json', '.dockerignore', 'scripts/build-tailwind.js']) {
    assert.equal(run(() => { edit(); write(file, 'new recipe'); }), '', file);
  }
  assert.equal(run(() => fs.symlinkSync('../../scripts', path.join(cwd, 'frontend/src/link'))), '');
  assert.equal(run(() => write('public/.gitattributes', 'unexpected')), '');
  assert.equal(run(() => { edit(); write('scripts/other.js', 'untrusted'); }), 'warm=true\n');
  assert.equal(fs.readFileSync(path.join(cwd, inputs[0]), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(cwd, 'scripts/other.js'), 'utf8'), 'original');
});

test('the main workflow warms an isolated offline target and only platform releases import its layers', () => {
  const YAML = require('yaml');
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const workflow = YAML.parse(read('.github/workflows/warm-platform-frontend.yml'));
  assert.deepEqual(workflow.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.deepEqual(workflow.on.workflow_run.types, ['requested']);
  const { steps, if: guard } = workflow.jobs.warm;
  assert.match(guard, /head_repository.id == github.event.repository.id/);
  assert.match(guard, /github.ref == 'refs\/heads\/main'/);
  assert.equal(steps[0].id, 'candidate');
  assert.ok(steps[0].run.includes('git checkout --detach --no-recurse-submodules "$GITHUB_SHA"'));
  assert.doesNotMatch(steps[0].run, /gh auth setup-git|git config --global/);
  const build = steps.at(-1);
  assert.equal(build.if, "steps.candidate.outputs.warm == 'true'");
  assert.match(build.with.script, /'--target', 'shell-assets'/);
  assert.match(build.with.script, /'--output', 'type=cacheonly'/);
  assert.match(build.with.script, /'--cache-to', 'type=gha,scope=platform-frontend-v1,mode=max,version=2'/);
  assert.doesNotMatch(build.with.script, /--push|--secret|--ssh|--allow/);
  const recipe = read('Dockerfile.kubernetes');
  const [before, after] = recipe.split('FROM shell-assets AS shell\n');
  const offline = before.slice(before.indexOf('COPY frontend ./frontend'));
  assert.doesNotMatch(offline, /^RUN (?!--network=none )/m);
  assert.match(offline, /--keep-prerender[\s\S]*build-tailwind\.js/);
  assert.doesNotMatch(before, /^ARG GIT_SHA/m);
  assert.match(after, /ARG GIT_SHA=dev[\s\S]*--document[\s\S]*build-shell-release\.js/);
  const action = YAML.parse(read('.github/actions/build-kubernetes-image/action.yml'));
  const options = action.runs.steps.find((s) => s.id === 'build').with;
  assert.match(options['cache-from'], /inputs.component == 'platform' && steps.reuse.outputs.refresh != 'true' && 'type=gha,scope=platform-frontend-v1,version=2'/);
  assert.doesNotMatch(options['cache-to'], /platform-frontend-v1/);
});

test('warm checkout tolerates unmapped gitlinks and runs only the pinned main selector', (t) => {
  if (require('node:child_process').spawnSync('jq', ['--version']).status !== 0) return t.skip('runner supplies jq');
  const { cwd, git, write, revision } = repository(t);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const selector = 'scripts/prepare-frontend-cache.sh';
  write(selector, fs.readFileSync(path.join(__dirname, '..', selector)));
  for (const dir of ['frontend/src', 'frontend/@', 'frontend/locales', 'public', 'styles']) write(dir + '/file', 'base');
  const link = git('commit-tree', revision(), '-m', 'unmapped project');
  const tree = () => {
    git('update-index', '--add', '--cacheinfo', '160000', link, 'unmapped');
    return git('write-tree');
  };
  const main = git('commit-tree', tree(), '-m', 'trusted');
  git('update-ref', 'HEAD', main);
  write('frontend/src/file', 'candidate');
  write(selector, 'exit 99\n');
  git('add', selector, 'frontend/src/file');
  const head = git('commit-tree', tree(), '-p', main, '-m', 'head');
  const merge = git('commit-tree', tree(), '-p', main, '-p', head, '-m', 'merge');
  git('update-ref', 'refs/pull/17/merge', merge);

  const run = require('yaml').parse(fs.readFileSync('.github/workflows/warm-platform-frontend.yml', 'utf8')).jobs.warm.steps[0].run;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-checkout-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  // Mirror GitHub's owner/repo.git URL with a local bare remote.
  const repo = { full_name: 'owner/project' };
  const server = path.join(cwd, 'server');
  fs.mkdirSync(path.join(server, 'owner'), { recursive: true });
  fs.symlinkSync(path.join(cwd, '.git'), path.join(server, 'owner/project.git'), 'dir');
  const output = path.join(cwd, 'output');
  const pulls = [{ number: 17, state: 'open', base: { repo, ref: 'main' }, head: { repo, sha: head } }];
  execFileSync('bash', ['-eo', 'pipefail', '-c', 'gh() { echo "$PULLS"; }\n' + run], {
    cwd: workspace, stdio: 'pipe', env: { ...process.env, GITHUB_SHA: main, HEAD_SHA: head,
      GITHUB_SERVER_URL: 'file://' + server, GITHUB_REPOSITORY: repo.full_name,
      GITHUB_OUTPUT: output, GH_TOKEN: 'fixture-token', PULLS: JSON.stringify(pulls) },
  });
  const read = (file) => fs.readFileSync(path.join(workspace, file), 'utf8');
  assert.equal(fs.readFileSync(output, 'utf8'), 'warm=true\n');
  assert.equal(read('frontend/src/file'), 'candidate');
  assert.equal(read('.git/HEAD').trim(), main);
  assert.doesNotMatch(read('.git/config'), /fixture-token|credential|extraheader/i);
  assert.match(execFileSync('git', ['ls-files', '-s', 'unmapped'], { cwd: workspace, encoding: 'utf8' }), /^160000 /);
});
