const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const kubernetes = require('../src/services/kubernetes');

function notFound() {
  const error = new Error('not found');
  error.code = 404;
  return error;
}

function config() {
  return {
    workerContractVersion: 'v6',
    kubernetes: {
      buildNamespace: 'social-builds', appNamespace: 'social-apps', workerNamespace: 'social-workers',
      buildServiceAccount: 'social-kpack-builder', generatedAppServiceAccount: 'social-generated-app',
      repositoryPrefix: 'ghcr.io/example/social-apps', cacheRepositoryPrefix: 'ghcr.io/example/social-cache',
      builderImage: 'builder.example/image@sha256:abc', nodeVersion: '22.*', activeDeadlineSeconds: 30,
      appDomain: 'apps.example.test', ingressClassName: 'cilium', clusterIssuer: 'letsencrypt-public',
      workerServiceAccount: 'social-worker', workerImage: 'ghcr.io/example/social-worker@sha256:cafe',
      captureImage: 'ghcr.io/example/social-capture@sha256:babe', workerStorageClass: 'openebs-lvm-retain',
      workerStorageSize: '5Gi',
    },
  };
}

test.afterEach(() => kubernetes._setClientsForTest(null));

for (const conflict of ['terminating', 'disappeared']) {
  test(`kpack recreates a pruned Build when its conflicting object is ${conflict}`, async () => {
    let creates = 0;
    let reads = 0;
    kubernetes._setClientsForTest({ custom: {
      async createNamespacedCustomObject() {
        if (++creates === 1) throw Object.assign(new Error('exists'), { code: 409 });
      },
      async getNamespacedCustomObject() {
        if (++reads === 1) {
          if (conflict === 'disappeared') throw notFound();
          return { metadata: { deletionTimestamp: new Date().toISOString() },
            status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'old-image' } };
        }
        return { status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'new-image' } };
      },
    } });
    const result = await kubernetes.createBuild(config(), {
      app: { id: 7, slug: 'demo', repo_url: 'https://github.com/example/demo' },
      revision: 'a'.repeat(40), environment: 'production',
    });
    assert.equal(creates, 2);
    assert.equal(result.imageRef, 'new-image');
  });
}

test('kpack Build is isolated in social-builds and returns status.latestImage', async () => {
  let created;
  kubernetes._setClientsForTest({
    custom: {
      async createNamespacedCustomObject(request) { created = request; },
      async getNamespacedCustomObject() {
        return { status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'ghcr.io/example/social-apps/demo@sha256:deadbeef' } };
      },
    },
  });
  const revision = 'a'.repeat(40);
  const result = await kubernetes.createBuild(config(), {
    app: { id: 7, slug: 'Demo App', repo_url: 'https://github.com/example/demo' },
    revision, environment: 'production',
  });
  assert.equal(created.namespace, 'social-builds');
  assert.equal(created.body.spec.source.git.revision, revision);
  assert.equal(created.body.spec.serviceAccountName, 'social-kpack-builder');
  assert.deepEqual(created.body.spec.env, [
    { name: 'BP_NODE_VERSION', value: '22.*' },
    { name: 'NODE_ENV', value: 'production' },
    { name: 'GIT_SHA', value: revision },
    { name: 'BPE_OVERRIDE_GIT_SHA', value: revision },
  ]);
  assert.equal(result.imageRef, 'ghcr.io/example/social-apps/demo@sha256:deadbeef');
  assert.match(result.buildRef, /^social-builds\//);
  const unstampedRecipe = crypto.createHash('sha256').update(JSON.stringify({
    builder: config().kubernetes.builderImage,
    env: created.body.spec.env.filter(entry => !['GIT_SHA', 'BPE_OVERRIDE_GIT_SHA'].includes(entry.name)),
  })).digest('hex').slice(0, 12);
  assert.ok(!created.body.spec.tags[0].endsWith(`-${unstampedRecipe}`), 'the same commit must rebuild its previously unstamped image');
});

test('a build pool of their own applies to kpack Build Pods too', async () => {
  let created;
  kubernetes._setClientsForTest({
    core: { async listNode({ labelSelector }) {
      assert.equal(labelSelector, 'pool=build', 'the build waits for its own pool');
      return { items: [{ metadata: {}, spec: {}, status: { conditions: [{ type: 'Ready', status: 'True' }] } }] };
    } },
    custom: {
      async createNamespacedCustomObject(request) { created = request; },
      async getNamespacedCustomObject() {
        return { status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'registry.test/demo@sha256:built' } };
      },
    },
  });
  try {
    const cfg = config();
    Object.assign(cfg.kubernetes, { checkNodePoolRequired: true, checkNodePool: 'pool=batch', buildNodePool: 'pool=build',
      builderImage: `builder.example/image@sha256:${'d'.repeat(64)}` });
    await kubernetes.createBuild(cfg, { app: { id: 7, slug: 'demo', repo_url: 'https://github.com/example/demo' },
      revision: 'f'.repeat(40), environment: 'production' });
    assert.deepEqual(created.body.spec.nodeSelector, { pool: 'build' });
    assert.deepEqual(created.body.spec.tolerations, [{ key: 'pool', operator: 'Equal', value: 'build', effect: 'NoSchedule' }]);
  } finally {
    kubernetes._setClientsForTest(null);
  }
});

test('strict batch placement applies to kpack Build Pods and reuses completed images without a pool', async () => {
  let created;
  let available = true;
  kubernetes._setClientsForTest({
    core: { async listNode() {
      assert.ok(available, 'a completed build must be reused without checking node availability');
      return { items: [{ metadata: {}, spec: {}, status: { allocatable: { cpu: '96', memory: '125Gi', pods: '110' },
        conditions: [{ type: 'Ready', status: 'True' }] } }] };
    } },
    custom: {
      async createNamespacedCustomObject(request) { created = request; },
      async getNamespacedCustomObject() {
        return { status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'registry.test/demo@sha256:built' } };
      },
    },
  });
  const cfg = config();
  Object.assign(cfg.kubernetes, { checkNodePoolRequired: true, checkNodePool: 'pool=batch',
    builderImage: `builder.example/image@sha256:${'d'.repeat(64)}` });
  const params = { app: { id: 7, slug: 'demo', repo_url: 'https://github.com/example/demo' },
    revision: 'c'.repeat(40), environment: 'production' };
  await kubernetes.createBuild(cfg, params);
  assert.deepEqual(created.body.spec.nodeSelector, { pool: 'batch' });
  assert.deepEqual(created.body.spec.tolerations, [{ key: 'pool', operator: 'Equal', value: 'batch', effect: 'NoSchedule' }]);
  available = false;
  // Existing completed-image lookup uses list, distinct from the live status read.
  const previous = { ...created.body, metadata: { ...created.body.metadata, name: 'retained-build' },
    status: { conditions: [{ type: 'Succeeded', status: 'True', lastTransitionTime: new Date().toISOString() }],
      latestImage: `ghcr.io/example/social-apps/demo@sha256:${'e'.repeat(64)}` } };
  kubernetes._setClientsForTest({ custom: { async listNamespacedCustomObject() {
    return { items: [previous] };
  } } });
  assert.equal((await kubernetes.createBuild(cfg, params)).imageRef, previous.status.latestImage);
});

test('kpack runs the shell generator during build when the checked-out app declares it', async (t) => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usernode-kpack-source-'));
  t.after(() => fs.rmSync(sourceDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify({
    scripts: { 'ensure:shell': 'node scripts/ensure-shell-artifacts.js --runtime' },
  }));
  let created;
  kubernetes._setClientsForTest({
    custom: {
      async createNamespacedCustomObject(request) { created = request; },
      async getNamespacedCustomObject() {
        return { status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'ghcr.io/example/demo@sha256:built' } };
      },
    },
  });

  await kubernetes.createBuild(config(), {
    app: { id: 10, slug: 'self-app', repo_url: 'https://github.com/example/self-app' },
    revision: 'b'.repeat(40), environment: 'staging', sessionId: 42, sourceDir,
  });

  assert.deepEqual(created.body.spec.env, [
    { name: 'BP_NODE_VERSION', value: '22.*' },
    { name: 'NODE_ENV', value: 'production' },
    { name: 'GIT_SHA', value: 'b'.repeat(40) },
    { name: 'BPE_OVERRIDE_GIT_SHA', value: 'b'.repeat(40) },
    { name: 'BP_NODE_RUN_SCRIPTS', value: 'ensure:shell' },
  ]);
  // The source SHA is unchanged: adding production mode must invalidate the
  // successful Build/image made by the old adapter with development React.
  const oldRecipe = crypto.createHash('sha256').update(JSON.stringify({
    builder: config().kubernetes.builderImage,
    env: created.body.spec.env.filter((entry) => entry.name !== 'NODE_ENV'),
  })).digest('hex').slice(0, 12);
  assert.notEqual(created.body.metadata.name, `sv-10-s42-${'b'.repeat(12)}-${oldRecipe}`);
  assert.ok(!created.body.spec.tags[0].endsWith(`-${oldRecipe}`));
});

test('kpack selects a declared build script but preserves shell ordering and legacy apps', async (t) => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usernode-kpack-build-script-'));
  t.after(() => fs.rmSync(sourceDir, { recursive: true, force: true }));
  let created;
  kubernetes._setClientsForTest({ custom: {
    async createNamespacedCustomObject(request) { created = request; },
    async getNamespacedCustomObject() {
      return { status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'ghcr.io/example/demo@sha256:built' } };
    },
  } });
  for (const [scripts, expected] of [
    [{ start: 'node server.js', build: 'npm run build:css' }, 'build'],
    [{ build: 'other', 'ensure:shell': 'node ensure.js' }, 'ensure:shell'],
    [{ start: 'node server.js' }, undefined],
    [{ build: true }, undefined],
    [{ 'build:css': 'tailwindcss' }, undefined],
  ]) {
    fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify({ scripts }));
    await kubernetes.createBuild(config(), {
      app: { id: 11, slug: 'demo', repo_url: 'https://github.com/example/demo' },
      revision: 'd'.repeat(40), environment: 'production', sourceDir,
    });
    assert.equal(created.body.spec.env.find((v) => v.name === 'BP_NODE_RUN_SCRIPTS')?.value, expected);
    assert.equal(created.body.spec.env.find((v) => v.name === 'NODE_ENV')?.value, 'production');
  }
});

test('a terminal failed kpack Build is deleted before the failure returns', async () => {
  let deleted;
  let created;
  kubernetes._setClientsForTest({
    custom: {
      async createNamespacedCustomObject(request) { created = request; },
      async getNamespacedCustomObject() {
        return { status: { conditions: [{ type: 'Succeeded', status: 'False', message: 'npm failed' }] } };
      },
      async deleteNamespacedCustomObject(request) { deleted = request; },
    },
  });

  await assert.rejects(kubernetes.createBuild(config(), {
    app: { id: 7, slug: 'demo', repo_url: 'https://github.com/example/demo' },
    revision: 'c'.repeat(40), environment: 'production',
  }), /npm failed/);
  assert.equal(deleted.name, created.body.metadata.name);
  assert.match(deleted.name, /^sv-7-c{12}-[a-f0-9]{12}$/);
  assert.equal(deleted.namespace, 'social-builds');
  assert.equal(deleted.propagationPolicy, 'Background');
});

test('changing the builder or Node version rebuilds the same Git revision', async () => {
  const builds = [];
  kubernetes._setClientsForTest({ custom: {
    async createNamespacedCustomObject({ body }) { builds.push(body); },
    async getNamespacedCustomObject() {
      return { status: { conditions: [{ type: 'Succeeded', status: 'True' }], latestImage: 'ghcr.io/example/demo@sha256:built' } };
    },
  } });
  const options = {
    app: { id: 7, slug: 'demo', repo_url: 'https://github.com/example/demo' },
    revision: 'e'.repeat(40), environment: 'production',
  };
  const cfg = config();
  await kubernetes.createBuild(cfg, options);
  await kubernetes.createBuild(cfg, options);
  await kubernetes.createBuild({ ...cfg, kubernetes: { ...cfg.kubernetes, builderImage: 'builder.example/image@sha256:new' } }, options);
  await kubernetes.createBuild({ ...cfg, kubernetes: { ...cfg.kubernetes, nodeVersion: '22.1.0' } }, options);
  assert.equal(builds[0].metadata.name, builds[1].metadata.name);
  assert.deepEqual(builds[0].spec.tags, builds[1].spec.tags);
  assert.equal(new Set([builds[0], builds[2], builds[3]].map(b => b.metadata.name)).size, 3);
  assert.equal(new Set([builds[0], builds[2], builds[3]].map(b => b.spec.tags[0])).size, 3);
});

test('failed-build sweep removes only terminal failed managed Builds', async () => {
  const deleted = [];
  kubernetes._setClientsForTest({
    custom: {
      async listNamespacedCustomObject() {
        return { items: [
          { metadata: { name: 'failed' }, status: { conditions: [{ type: 'Succeeded', status: 'False' }] } },
          { metadata: { name: 'running' }, status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] } },
          { metadata: { name: 'passed' }, status: { conditions: [{ type: 'Succeeded', status: 'True' }] } },
        ] };
      },
      async deleteNamespacedCustomObject({ name }) { deleted.push(name); },
    },
  });

  assert.deepEqual(await kubernetes.deleteFailedBuilds(config()), { examined: 3, deleted: 1 });
  assert.deepEqual(deleted, ['failed']);
});

test('application deploy reconciles Secret, Deployment, Service and Ingress with a digest', async () => {
  // The asset backend is memoised per process, so clear it: otherwise
  // whether this test sees it reconciled depends on which deploy test ran
  // first in this file.
  kubernetes._resetPlatformAssetBackendForTest();
  kubernetes._resetAppModulesForTest();
  const written = [];
  const missingReads = {
    readNamespacedSecret: async () => { throw notFound(); },
    readNamespacedService: async () => { throw notFound(); },
    readNamespacedDeployment: async ({ name }) => {
      if (written.some((item) => item.kind === 'Deployment')) {
        return { ...written.find(item => item.kind === 'Deployment').body,
          metadata: { name, generation: 1 }, status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
      }
      throw notFound();
    },
    readNamespacedIngress: async () => { throw notFound(); },
  };
  const record = (kind) => async ({ body }) => { written.push({ kind, body }); return body; };
  kubernetes._setClientsForTest({
    core: { ...missingReads, createNamespacedSecret: record('Secret'), createNamespacedService: record('Service') },
    apps: { ...missingReads, createNamespacedDeployment: record('Deployment') },
    networking: { ...missingReads, createNamespacedIngress: record('Ingress') },
  });
  const result = await require('../src/services/application-runtime').deploy({ ...config(), appRuntime: 'kubernetes' }, {
    app: { id: 7, slug: 'demo' }, environment: 'production',
    imageRef: 'ghcr.io/example/social-apps/demo@sha256:deadbeef',
    env: { DATABASE_URL: 'postgres://redacted', PORT: '3000' },
    command: ['node', '/app/shots-hosted-app-fixture.js'],
    labels: { 'usernode.env.fp': '0123456789abcdef', 'app.kubernetes.io/managed-by': 'cannot-override-owner' },
  });
  // The app's own four resources — everything except the shared backend.
  // (Its Secret is named <runtimeName>-env, so match by exclusion.)
  const shared = new Set([kubernetes.PLATFORM_ASSET_NAME, kubernetes.APP_MODULES_NAME]);
  const appResources = written.filter((item) => !shared.has(item.body.metadata.name));
  assert.deepEqual(appResources.map((item) => item.kind).sort(), ['Deployment', 'Ingress', 'Secret', 'Service']);
  // homeroom/state: the deploy makes the modules' Secret when it is missing
  // (the clock's app-modules job keeps it on the newest build's files), and
  // the app's container mounts it read-only at /node_modules/homeroom,
  // optional so a missing Secret starts the app as before.
  const modules = written.filter((item) => item.body.metadata.name === kubernetes.APP_MODULES_NAME);
  assert.equal(modules.length, 1);
  assert.deepEqual(Object.keys(modules[0].body.stringData).sort(), ['package.json', 'state.js']);
  assert.match(modules[0].body.stringData['state.js'], /homeroom\/state on Node/);
  assert.equal(JSON.parse(modules[0].body.stringData['package.json']).exports['./state'], './state.js');
  // A deploy ALSO reconciles the shared platform-asset backend — the
  // Service every app's Ingress routes /usernode-bridge/, /usernode-native/
  // and /usernode-tailwind/ to. It is idempotent and memoised per process,
  // and it runs here rather than at boot so the Service is guaranteed to
  // exist before the Ingress that names it.
  assert.ok(written.some((item) => item.body.metadata.name === kubernetes.PLATFORM_ASSET_NAME),
    'the shared asset backend is reconciled alongside the app');
  const deployment = written.find((item) => item.kind === 'Deployment').body;
  assert.equal(deployment.spec.template.metadata.labels['usernode.env.fp'], '0123456789abcdef');
  assert.equal(deployment.metadata.labels['app.kubernetes.io/managed-by'], 'social-vibecoding-runtime');
  assert.deepEqual(deployment.spec.selector.matchLabels, { 'social.usernode.io/runtime-name': result.runtimeName });
  assert.equal((await kubernetes.inspectApplication(config(), result.runtimeName)).labels['usernode.env.fp'], '0123456789abcdef');
  assert.equal(deployment.spec.template.spec.containers[0].image, 'ghcr.io/example/social-apps/demo@sha256:deadbeef');
  assert.deepEqual(deployment.spec.template.spec.containers[0].command,
    ['node', '/app/shots-hosted-app-fixture.js']);
  assert.deepEqual(deployment.spec.template.spec.containers[0].volumeMounts,
    [{ name: 'homeroom-modules', mountPath: '/node_modules/homeroom', readOnly: true }]);
  assert.deepEqual(deployment.spec.template.spec.volumes,
    [{ name: 'homeroom-modules', secret: { secretName: kubernetes.APP_MODULES_NAME, optional: true, defaultMode: 0o444 } }]);
  assert.equal(deployment.spec.template.spec.serviceAccountName, 'social-generated-app');
  assert.equal(
    deployment.spec.template.metadata.annotations['social.usernode.io/env-checksum'],
    kubernetes._envChecksumForTest({ DATABASE_URL: 'postgres://redacted', PORT: '3000' })
  );
  // The setup-attempt stamp is a worker-retry mechanism; an app Deployment
  // never carries it.
  assert.equal(deployment.spec.template.metadata.annotations['social.usernode.io/setup-attempt'], undefined);
  const ingress = written.find((item) => item.kind === 'Ingress').body;
  assert.equal(ingress.spec.ingressClassName, 'cilium');
  assert.equal(ingress.metadata.annotations['cert-manager.io/cluster-issuer'], undefined);
  assert.deepEqual(ingress.spec.tls, [{ hosts: ['demo.apps.example.test'], secretName: 'social-apps-wildcard-tls' }]);
  assert.equal(result.url, 'https://demo.apps.example.test');
});

test('internal-only evidence deploy creates no Ingress or shared public asset route', async () => {
  kubernetes._resetPlatformAssetBackendForTest();
  const written = [];
  let deployment = null;
  const missing = async () => { throw notFound(); };
  const record = (kind) => async ({ body }) => {
    written.push({ kind, body });
    if (kind === 'Deployment') deployment = body;
    return body;
  };
  kubernetes._setClientsForTest({
    core: {
      readNamespacedSecret: missing, createNamespacedSecret: record('Secret'),
      readNamespacedService: missing, createNamespacedService: record('Service'),
    },
    apps: {
      readNamespacedDeployment: async ({ name }) => {
        if (!deployment) throw notFound();
        return { ...deployment, metadata: { ...deployment.metadata, name, generation: 1 },
          status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
      },
      createNamespacedDeployment: record('Deployment'),
    },
    networking: {
      async readNamespacedIngress() { throw new Error('internal deploy must not read Ingress'); },
      async createNamespacedIngress() { throw new Error('internal deploy must not create Ingress'); },
    },
  });
  const result = await kubernetes.deployApplication(config(), {
    app: { id: 7, slug: 'demo' }, environment: 'staging', sessionId: 42,
    imageRef: 'ghcr.io/example/demo@sha256:deadbeef', env: {},
    runtimeName: 'sv-shots-0123456789abcdef-b', internalOnly: true,
  });
  assert.deepEqual(written.map((item) => item.kind).sort(), ['Deployment', 'Secret', 'Service']);
  assert.equal(result.runtimeName, 'sv-shots-0123456789abcdef-b');
  assert.equal(result.url, 'http://sv-shots-0123456789abcdef-b.social-apps.svc:3000');
  assert.equal(result.hostname, 'sv-shots-0123456789abcdef-b.social-apps.svc');
});

for (const [name, environment, database, preferred] of [
  ['configured staging', 'staging', { previewDatabaseNamespace: 'database-ns', previewDatabaseCluster: 'writer-cluster' }, true],
  ['configured production app', 'production', { previewDatabaseNamespace: 'database-ns', previewDatabaseCluster: 'writer-cluster' }, true],
  ['unconfigured staging', 'staging', {}, false],
  ['unconfigured production app', 'production', {}, false],
  ['staging without database namespace', 'staging', { previewDatabaseCluster: 'writer-cluster' }, false],
  ['staging without database cluster', 'staging', { previewDatabaseNamespace: 'database-ns' }, false],
]) {
  test(`database primary placement: ${name}`, async () => {
    let deployment;
    const missing = async () => { throw notFound(); };
    const record = async ({ body }) => body;
    // Deliberately no Pod/node discovery API: the scheduler resolves the
    // current primary, including after failover or when none matches.
    kubernetes._setClientsForTest({
      core: {
        readNamespacedSecret: missing, createNamespacedSecret: record,
        readNamespacedService: missing, createNamespacedService: record,
      },
      apps: {
        readNamespacedDeployment: async () => {
          if (!deployment) throw notFound();
          return { ...deployment, metadata: { ...deployment.metadata, generation: 1 },
            status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
        },
        createNamespacedDeployment: async ({ body }) => { deployment = body; return body; },
      },
      networking: { readNamespacedIngress: missing, createNamespacedIngress: record },
    });
    const cfg = config();
    Object.assign(cfg.kubernetes, database);
    await kubernetes.deployApplication(cfg, {
      app: { id: 7, slug: 'demo' }, environment, sessionId: 42,
      imageRef: 'ghcr.io/example/demo@sha256:deadbeef', env: {},
    });
    const spec = deployment.spec.template.spec;
    assert.equal(deployment.metadata.namespace, 'social-apps');
    assert.equal(spec.nodeName, undefined, 'never pin to a specific node');
    assert.equal(spec.nodeSelector, undefined, 'other eligible nodes remain available');
    if (preferred) {
      const primary = {
        namespaces: ['database-ns'],
        labelSelector: { matchLabels: {
          'cnpg.io/cluster': 'writer-cluster', 'cnpg.io/instanceRole': 'primary',
        } },
      };
      // The zone is the whole preference: a node in the primary's data centre
      // is near enough, a node in another one is not, and a term for the
      // primary's own host packs the fleet onto it (the evidence for both is
      // in the comment on databaseAffinity). It stays soft so a full zone
      // still schedules.
      assert.deepEqual(spec.affinity, {
        podAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [
          { weight: 100, podAffinityTerm: { ...primary, topologyKey: 'topology.kubernetes.io/zone' } },
        ] },
      }, 'prefer the current primary’s zone, never its host, and require neither');
      assert.equal(spec.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution, undefined);
    } else {
      assert.equal(spec.affinity, undefined);
    }
  });
}

for (const [name, listPods, expected] of [
  ['the ready Pod of this image', async () => ({ items: [
    { metadata: { deletionTimestamp: '2026-10-01T00:00:00Z' }, spec: { nodeName: 'old-node',
      containers: [{ name: 'app', image: 'ghcr.io/example/demo@sha256:deadbeef' }] },
    status: { conditions: [{ type: 'Ready', status: 'True' }] } },
    { metadata: {}, spec: { nodeName: 'previous-image-node',
      containers: [{ name: 'app', image: 'ghcr.io/example/demo@sha256:0ld' }] },
    status: { conditions: [{ type: 'Ready', status: 'True' }] } },
    { metadata: {}, spec: { nodeName: 'talos-hel1-node',
      containers: [{ name: 'app', image: 'ghcr.io/example/demo@sha256:deadbeef' }] },
    status: { conditions: [{ type: 'Ready', status: 'True' }] } },
  ] }), 'talos-hel1-node'],
  ['no ready Pod', async () => ({ items: [{ metadata: {}, spec: { nodeName: 'pending-node',
    containers: [{ name: 'app', image: 'ghcr.io/example/demo@sha256:deadbeef' }] },
    status: { conditions: [{ type: 'Ready', status: 'False' }] } }] }), undefined],
  ['a failing Pod lookup', async () => { throw new Error('forbidden'); }, undefined],
]) {
  test(`deploy reports the node it was scheduled on: ${name}`, async () => {
    let deployment;
    const missing = async () => { throw notFound(); };
    const record = async ({ body }) => body;
    kubernetes._setClientsForTest({
      core: {
        readNamespacedSecret: missing, createNamespacedSecret: record,
        readNamespacedService: missing, createNamespacedService: record,
        listNamespacedPod: listPods,
      },
      apps: {
        readNamespacedDeployment: async () => {
          if (!deployment) throw notFound();
          return { ...deployment, metadata: { ...deployment.metadata, generation: 1 },
            status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
        },
        createNamespacedDeployment: async ({ body }) => { deployment = body; return body; },
      },
      networking: { readNamespacedIngress: missing, createNamespacedIngress: record },
    });
    const result = await kubernetes.deployApplication(config(), {
      app: { id: 7, slug: 'demo' }, environment: 'staging', sessionId: 42,
      imageRef: 'ghcr.io/example/demo@sha256:deadbeef', env: {},
    });
    // The lookup is diagnostic: it never fails a deploy that succeeded.
    assert.equal(result.url, 'https://demo--s42.apps.example.test');
    assert.equal(result.node, expected);
  });
}

// #4895: how the new Pod's start was spent, read off its own status, and the
// moment everything is applied, for app-creator's 'deploy' and 'rollout'.
const TIMED_POD = {
  metadata: { creationTimestamp: '2026-10-12T15:32:10Z' },
  spec: { nodeName: 'talos-hel1-node', containers: [{ name: 'app', image: 'ghcr.io/example/demo@sha256:deadbeef' }] },
  status: {
    conditions: [
      { type: 'PodScheduled', status: 'True', lastTransitionTime: '2026-10-12T15:32:11Z' },
      { type: 'Ready', status: 'True', lastTransitionTime: '2026-10-12T15:32:19Z' },
    ],
    containerStatuses: [{ name: 'app', restartCount: 0, state: { running: { startedAt: '2026-10-12T15:32:16Z' } } }],
  },
};

test('podStartTimeline: scheduled, pulled and started, booted to Ready', () => {
  assert.deepEqual(kubernetes.podStartTimeline(TIMED_POD), { scheduleMs: 1000, startMs: 5000, readyMs: 3000 });
  assert.equal(kubernetes.podStartTimeline(null), null);
  const restarted = structuredClone(TIMED_POD);
  restarted.status.containerStatuses[0].restartCount = 1;
  assert.equal(kubernetes.podStartTimeline(restarted), null, 'a restart is not the first start');
  const waiting = structuredClone(TIMED_POD);
  waiting.status.containerStatuses[0].state = { waiting: { reason: 'ContainerCreating' } };
  assert.equal(kubernetes.podStartTimeline(waiting), null);
});

test('deploy says when everything is applied, then returns the Pod\'s start timeline', async () => {
  let deployment;
  const order = [];
  const missing = async () => { throw notFound(); };
  const record = async ({ body }) => body;
  kubernetes._setClientsForTest({
    core: {
      readNamespacedSecret: missing, createNamespacedSecret: record,
      readNamespacedService: missing, createNamespacedService: record,
      listNamespacedPod: async () => ({ items: [TIMED_POD] }),
    },
    apps: {
      readNamespacedDeployment: async () => {
        if (!deployment) throw notFound();
        order.push('rollout read');
        return { ...deployment, metadata: { ...deployment.metadata, generation: 1 },
          status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
      },
      createNamespacedDeployment: async ({ body }) => { deployment = body; return body; },
    },
    networking: { readNamespacedIngress: missing, createNamespacedIngress: async ({ body }) => { order.push('ingress'); return body; } },
  });
  const result = await kubernetes.deployApplication(config(), {
    app: { id: 7, slug: 'demo' }, environment: 'staging', sessionId: 42,
    imageRef: 'ghcr.io/example/demo@sha256:deadbeef', env: {},
    onRollout: () => { order.push('applied'); throw new Error('an observer cannot fail the deploy'); },
  });
  assert.deepEqual(order.slice(0, 2), ['ingress', 'applied']);
  assert.ok(order.indexOf('applied') < order.lastIndexOf('rollout read'));
  assert.equal(result.node, 'talos-hel1-node');
  assert.deepEqual(result.podTimeline, { scheduleMs: 1000, startMs: 5000, readyMs: 3000 });
});

test('the staging deploy log names the node the preview was scheduled on', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/staging.js'), 'utf8');
  const call = src.slice(src.indexOf("log.info('staging', 'Staging deployed'"));
  assert.match(call.slice(0, 300), /deployed\.node \? \{ node: deployed\.node \}/);
});

test('mutable image tags are refused before any Kubernetes write', async () => {
  await assert.rejects(
    kubernetes.deployApplication(config(), {
      app: { id: 7, slug: 'demo' }, environment: 'production', imageRef: 'ghcr.io/example/demo:latest', env: {},
    }),
    /immutable image digest/
  );
});

test('a failed staging rollout removes its quota-consuming resources', async () => {
  let deploymentCreated = false;
  const deleted = [];
  const missing = async () => { throw notFound(); };
  const remove = (kind) => async ({ name }) => { deleted.push(`${kind}/${name}`); };
  kubernetes._setClientsForTest({
    core: {
      readNamespacedSecret: missing,
      readNamespacedService: missing,
      async createNamespacedSecret() {},
      async createNamespacedService() {},
      deleteNamespacedSecret: remove('Secret'),
      deleteNamespacedService: remove('Service'),
    },
    apps: {
      async readNamespacedDeployment() {
        if (!deploymentCreated) throw notFound();
        throw new Error('quota denied');
      },
      async createNamespacedDeployment() { deploymentCreated = true; },
      deleteNamespacedDeployment: remove('Deployment'),
    },
    networking: {
      readNamespacedIngress: missing,
      async createNamespacedIngress() {},
      deleteNamespacedIngress: remove('Ingress'),
    },
  });

  await assert.rejects(kubernetes.deployApplication({ ...config(), selfAppSlug: 'self-app' }, {
    app: { id: 10, slug: 'self-app' }, environment: 'staging', sessionId: 42,
    imageRef: 'ghcr.io/example/self-app@sha256:deadbeef', env: {},
  }), /quota denied/);

  assert.deepEqual(deleted.sort(), [
    'Deployment/sv-preview-10-s42',
    'Ingress/sv-preview-10-s42',
    'Secret/sv-preview-10-s42-env',
    'Service/sv-preview-10-s42',
  ]);
});

test('worker runtime reconciles a retained PVC, Secret and warm Deployment', async () => {
  const written = [];
  const record = (kind) => async ({ body }) => { written.push({ kind, body }); return body; };
  kubernetes._setClientsForTest({
    core: {
      createNamespacedPersistentVolumeClaim: record('PersistentVolumeClaim'),
      readNamespacedSecret: async () => { throw notFound(); },
      createNamespacedSecret: record('Secret'),
      listNamespacedPod: async () => ({ items: [{
        metadata: { name: 'worker-pod', annotations: { 'social.usernode.io/env-checksum': kubernetes._envChecksumForTest({ WORKER_JWT: 'redacted' }) } },
        spec: { containers: [{ name: 'worker', image: config().kubernetes.workerImage }] },
        status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ name: 'worker', ready: true, state: { running: {} } }] },
      }] }),
      readNamespacedPodLog: async () => '__USERNODE_PHASE__ warm-ready',
    },
    apps: {
      readNamespacedDeployment: async ({ name }) => {
        if (written.some((item) => item.kind === 'Deployment')) {
          return { metadata: { name, generation: 1 }, status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
        }
        throw notFound();
      },
      createNamespacedDeployment: record('Deployment'),
    },
  });
  const result = await kubernetes.ensureWorker(config(), { sessionId: 42, env: { WORKER_JWT: 'redacted' } });
  assert.deepEqual(written.map((item) => item.kind), ['PersistentVolumeClaim', 'Secret', 'Deployment']);
  const pvc = written.find((item) => item.kind === 'PersistentVolumeClaim').body;
  assert.equal(pvc.spec.storageClassName, 'openebs-lvm-retain');
  const deployment = written.find((item) => item.kind === 'Deployment').body;
  assert.equal(deployment.spec.strategy.type, 'Recreate');
  // The pause container is PID 1 and reaps the zombies `sleep infinity` never would.
  assert.equal(deployment.spec.template.spec.shareProcessNamespace, true);
  const workerContainer = deployment.spec.template.spec.containers[0];
  assert.deepEqual(workerContainer.startupProbe.exec.command, ['test', '-f', '/tmp/usernode-worker-ready']);
  assert.deepEqual(workerContainer.readinessProbe.exec.command, workerContainer.startupProbe.exec.command);
  assert.deepEqual(workerContainer.env, [{ name: 'USERNODE_WORKER_REQUIRE_READY', value: '1' }]);
  assert.equal(deployment.metadata.labels['social.usernode.io/worker-contract'], 'v6');
  assert.equal(deployment.spec.template.metadata.labels['social.usernode.io/worker-contract'], 'v6');
  assert.deepEqual(
    {
      runAsNonRoot: deployment.spec.template.spec.securityContext.runAsNonRoot,
      runAsUser: deployment.spec.template.spec.securityContext.runAsUser,
      runAsGroup: deployment.spec.template.spec.securityContext.runAsGroup,
      fsGroup: deployment.spec.template.spec.securityContext.fsGroup,
    },
    { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
  );
  assert.equal(
    deployment.spec.template.metadata.annotations['social.usernode.io/env-checksum'],
    kubernetes._envChecksumForTest({ WORKER_JWT: 'redacted' })
  );
  assert.equal(deployment.spec.template.spec.volumes[0].persistentVolumeClaim.claimName, result.pvcName);
});

test('temporary shots worker uses pod storage without allocating a PVC', async () => {
  const written = [];
  const record = (kind) => async ({ body }) => { written.push({ kind, body }); return body; };
  kubernetes._setClientsForTest({
    core: {
      createNamespacedPersistentVolumeClaim: record('PersistentVolumeClaim'),
      readNamespacedSecret: async () => { throw notFound(); },
      createNamespacedSecret: record('Secret'),
      listNamespacedPod: async () => ({ items: [{
        metadata: { name: 'worker-pod', annotations: { 'social.usernode.io/env-checksum': kubernetes._envChecksumForTest({}) } },
        spec: { containers: [{ name: 'worker', image: config().kubernetes.workerImage }] },
        status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ name: 'worker', ready: true, state: { running: {} } }] },
      }] }),
      readNamespacedPodLog: async () => '__USERNODE_PHASE__ warm-ready',
    },
    apps: {
      readNamespacedDeployment: async ({ name }) => {
        if (written.some((item) => item.kind === 'Deployment')) {
          return { metadata: { name, generation: 1 }, status: { observedGeneration: 1,
            replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
        }
        throw notFound();
      },
      createNamespacedDeployment: record('Deployment'),
    },
  });
  const result = await kubernetes.ensureWorker(config(), { sessionId: 43, env: {}, temporary: true });
  assert.deepEqual(written.map((item) => item.kind), ['Secret', 'Deployment']);
  assert.equal(result.pvcName, null);
  const deployment = written.find((item) => item.kind === 'Deployment').body;
  assert.deepEqual(deployment.spec.template.spec.volumes, [{ name: 'state', emptyDir: {} }]);
  assert.equal(deployment.metadata.labels['social.usernode.io/storage-mode'], 'temporary');
  // No limit given and none configured: the historical 2Gi.
  assert.equal(deployment.spec.template.spec.containers[0].resources.limits.memory, '2Gi');
});

test('a worker\'s memory limit is the one it is made with, in Kubernetes units, else the configured one', async () => {
  const limits = [];
  kubernetes._setClientsForTest({
    core: {
      readNamespacedSecret: async () => { throw notFound(); },
      createNamespacedSecret: async ({ body }) => body,
      listNamespacedPod: async () => ({ items: [{
        metadata: { name: 'worker-pod', annotations: { 'social.usernode.io/env-checksum': kubernetes._envChecksumForTest({}) } },
        spec: { containers: [{ name: 'worker', image: config().kubernetes.workerImage }] },
        status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ name: 'worker', ready: true, state: { running: {} } }] },
      }] }),
      readNamespacedPodLog: async () => '__USERNODE_PHASE__ warm-ready',
    },
    apps: {
      readNamespacedDeployment: async ({ name }) => {
        if (limits.length) {
          return { metadata: { name, generation: 1 }, status: { observedGeneration: 1,
            replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
        }
        throw notFound();
      },
      createNamespacedDeployment: async ({ body }) => { limits.push(body.spec.template.spec.containers[0].resources.limits.memory); return body; },
      replaceNamespacedDeployment: async ({ body }) => { limits.push(body.spec.template.spec.containers[0].resources.limits.memory); return body; },
    },
  });
  // A worker on the platform's own repository (worker.js workerMemoryFor).
  await kubernetes.ensureWorker(config(), { sessionId: 45, env: {}, temporary: true, memory: '4g' });
  await kubernetes.ensureWorker({ ...config(), workerMemory: '2g' }, { sessionId: 45, env: {}, temporary: true });
  await kubernetes.ensureWorker(config(), { sessionId: 45, env: {}, temporary: true, memory: '1280m' });
  assert.deepEqual(limits, ['4Gi', '2Gi', '1280Mi']);
});

test('a worker setup retry stamps its attempt on the Pod template, so the stuck Pod is replaced', async () => {
  const deployments = [];
  let current = null;
  kubernetes._setClientsForTest({
    core: {
      createNamespacedPersistentVolumeClaim: async ({ body }) => body,
      readNamespacedSecret: async () => { throw notFound(); },
      createNamespacedSecret: async ({ body }) => body,
      listNamespacedPod: async () => ({ items: [{
        metadata: { name: 'worker-pod', annotations: { 'social.usernode.io/env-checksum': kubernetes._envChecksumForTest({}) } },
        spec: { containers: [{ name: 'worker', image: config().kubernetes.workerImage }] },
        status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ name: 'worker', ready: true, state: { running: {} } }] },
      }] }),
      readNamespacedPodLog: async () => '__USERNODE_PHASE__ warm-ready',
    },
    apps: {
      readNamespacedDeployment: async ({ name }) => {
        if (!current) throw notFound();
        return { ...current, metadata: { ...current.metadata, name, resourceVersion: '1', generation: deployments.length },
          status: { observedGeneration: deployments.length, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
      },
      createNamespacedDeployment: async ({ body }) => { deployments.push(body); current = body; return { ...body, metadata: { ...body.metadata, generation: 1 } }; },
      replaceNamespacedDeployment: async ({ body }) => { deployments.push(body); current = body; return { ...body, metadata: { ...body.metadata, generation: deployments.length } }; },
    },
  });
  await kubernetes.ensureWorker(config(), { sessionId: 44, env: {} });
  await kubernetes.ensureWorker(config(), { sessionId: 44, env: {}, retryAttempt: 2 });
  assert.equal(deployments.length, 2);
  const [first, retry] = deployments.map((d) => d.spec.template.metadata.annotations);
  assert.equal(first['social.usernode.io/setup-attempt'], undefined, 'a first dispatch applies the plain template');
  assert.equal(retry['social.usernode.io/setup-attempt'], '2');
  assert.equal(retry['social.usernode.io/env-checksum'], first['social.usernode.io/env-checksum']);
  assert.notDeepEqual(retry, first, 'the retry changes the template, which is what replaces the Pod');
  // Only the template moves: the Deployment, its strategy and its volume are the same objects.
  assert.equal(deployments[1].metadata.name, deployments[0].metadata.name);
  assert.equal(deployments[1].spec.strategy.type, 'Recreate');
  assert.deepEqual(deployments[1].spec.template.spec.volumes, deployments[0].spec.template.spec.volumes);
  assert.equal(deployments[1].metadata.annotations?.['social.usernode.io/setup-attempt'], undefined);
});

test('worker contract and immutable image are read from the live Kubernetes Deployment', async () => {
  kubernetes._setClientsForTest({
    apps: {
      async readNamespacedDeployment() {
        return {
          metadata: { labels: { 'social.usernode.io/worker-contract': 'v6' } },
          spec: { template: { spec: { volumes: [{ name: 'state', persistentVolumeClaim: { claimName: 'sv-worker-s42-state' } }], containers: [
            { name: 'sidecar', image: 'example/sidecar@sha256:dead' },
            { name: 'worker', image: config().kubernetes.workerImage },
          ] } } },
        };
      },
    },
  });
  assert.deepEqual(await kubernetes.getWorkerRuntimeMetadata(config(), 'sv-worker-s42'), {
    contractVersion: 'v6',
    imageRef: config().kubernetes.workerImage,
    storageMode: 'persistent',
  });
  assert.equal(await kubernetes.getWorkerContractVersion(config(), 'sv-worker-s42'), 'v6');
});

test('environment checksum is stable by key order and changes with secret values', () => {
  const first = kubernetes._envChecksumForTest({ PORT: 3000, DATABASE_URL: 'postgres://one' });
  const reordered = kubernetes._envChecksumForTest({ DATABASE_URL: 'postgres://one', PORT: '3000' });
  const changed = kubernetes._envChecksumForTest({ DATABASE_URL: 'postgres://two', PORT: '3000' });
  assert.equal(first, reordered);
  assert.notEqual(first, changed);
  assert.match(first, /^[a-f0-9]{64}$/);
});

test('capture runtime uses a bounded Job and caps log retrieval', async () => {
  let created;
  let logRequest;
  kubernetes._setClientsForTest({
    batch: {
      async createNamespacedJob(request) { created = request; },
      async readNamespacedJob() { return { status: { succeeded: 1 } }; },
    },
    core: {
      async listNamespacedPod() { return { items: [{ metadata: { name: 'capture-pod' } }] }; },
      async readNamespacedPodLog(request) { logRequest = request; return 'result'; },
    },
  });
  const result = await kubernetes.runCaptureJob(config(), { sessionId: 42, env: { CAPTURE_INPUT: '{}' }, timeoutMs: 120000 });
  assert.equal(created.namespace, 'social-workers');
  assert.equal(created.body.spec.backoffLimit, 0);
  assert.equal(created.body.spec.activeDeadlineSeconds, 120);
  assert.equal(created.body.spec.ttlSecondsAfterFinished, 3600);
  assert.equal(created.body.spec.template.spec.automountServiceAccountToken, false);
  assert.equal(created.body.spec.template.spec.shareProcessNamespace, true);
  assert.deepEqual(created.body.spec.template.spec.containers[0].resources, {
    requests: { cpu: '4', memory: '3Gi', 'ephemeral-storage': '1Gi' },
    // 6Gi: the pool is sixteen pages now (services/visuals.js CAPTURE_MEMORY
    // and tests/checks-budget.test.js carry the sizing).
    limits: { cpu: '8', memory: '6Gi', 'ephemeral-storage': '4Gi' },
  });
  assert.equal(created.body.spec.template.spec.securityContext.runAsUser, 1000);
  assert.equal(created.body.spec.template.spec.securityContext.runAsGroup, 1000);
  assert.equal(created.body.spec.template.spec.securityContext.fsGroup, 1000);
  assert.equal(logRequest.limitBytes, 64 * 1024 * 1024 + 1);
  assert.equal(result.stdout, 'result');
});

for (const kind of ['Capture', 'UnitSuite']) {
  for (const [cpus, memory, expectedMemory, expectedRequestMemory] of [
    ['6', '6g', '6Gi', kind === 'UnitSuite' ? '1Gi' : '3Gi'],
    ['0.5', '512m', '512Mi', '512Mi'],
  ]) {
    test(`${kind} honors resource overrides ${cpus} CPU / ${memory} without exceeding limits`, async () => {
      let created;
      kubernetes._setClientsForTest({
        batch: {
          async createNamespacedJob({ body }) { created = body; },
          async readNamespacedJob() { return { status: { succeeded: 1 } }; },
        },
        core: {
          async createNamespacedSecret() {},
          async deleteNamespacedSecret() {},
          async listNamespacedPod() { return { items: [{ metadata: { name: 'check-pod' } }] }; },
          async readNamespacedPodLog() { return 'passed'; },
        },
      });
      await kubernetes[`run${kind}Job`](config(), { sessionId: 42, env: {}, cpus, memory });
      const { requests, limits } = created.spec.template.spec.containers[0].resources;
      assert.equal(limits.cpu, cpus);
      assert.equal(limits.memory, expectedMemory);
      assert.equal(requests.cpu, Number(cpus) < 4 ? cpus : '4');
      assert.equal(requests.memory, expectedRequestMemory);
    });
  }
}

// CHECK_NODE_POOL (services/kubernetes.js checkPlacement): the Jobs both check
// kinds create, with the pool set as `checkNodePool`.
async function checkJobsWithNodePool(checkNodePool, required = false) {
  const jobs = [];
  kubernetes._setClientsForTest({
    batch: {
      async createNamespacedJob({ body }) { jobs.push(body); },
      async readNamespacedJob() { return { status: { succeeded: 1 } }; },
    },
    core: {
      async listNode() { return { items: [{ metadata: { name: 'checks' }, spec: {}, status: {
        allocatable: { cpu: '96', memory: '125Gi', pods: '110' },
        conditions: [{ type: 'Ready', status: 'True' }],
      } }] }; },
      async createNamespacedSecret() {},
      async deleteNamespacedSecret() {},
      async listNamespacedPod() { return { items: [{ metadata: { name: 'check-pod' } }] }; },
      async readNamespacedPodLog() { return 'passed'; },
    },
  });
  const cfg = config();
  cfg.kubernetes.checkNodePool = checkNodePool;
  cfg.kubernetes.checkNodePoolRequired = required;
  for (const [index, kind] of ['Capture', 'UnitSuite'].entries()) {
    await kubernetes[`run${kind}Job`](cfg, { sessionId: 60 + index, env: {}, previewRunId: `pool-${index}` });
  }
  assert.equal(jobs.length, 2);
  return jobs.map((job) => job.spec.template.spec);
}

test('checks tolerate and prefer a configured node pool, and drop the host spread', async () => {
  for (const pod of await checkJobsWithNodePool('usernodelabs.org/node-pool=cpu-heavy')) {
    assert.deepEqual(pod.tolerations, [{
      key: 'usernodelabs.org/node-pool', operator: 'Equal', value: 'cpu-heavy', effect: 'NoSchedule',
    }]);
    assert.deepEqual(pod.affinity, { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{
      weight: 100,
      preference: { matchExpressions: [{ key: 'usernodelabs.org/node-pool', operator: 'In', values: ['cpu-heavy'] }] },
    }] } });
    assert.equal(pod.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution, undefined,
      'a preference: checks still run elsewhere when the pool is full or down');
    assert.equal(pod.nodeSelector, undefined);
    assert.equal(pod.topologySpreadConstraints, undefined,
      'the spread would push Pods off a pool of one large node');
  }
});

test('an empty or malformed node pool leaves checks on the default spread', async () => {
  for (const value of ['', '   ', 'cpu-heavy', 'usernodelabs.org/node-pool=', '=cpu-heavy',
    'usernodelabs.org/node-pool=cpu heavy', 'a=b=c', 'Bad_Prefix/pool=x', `pool=${'x'.repeat(64)}`]) {
    for (const pod of await checkJobsWithNodePool(value)) {
      assert.equal(pod.tolerations, undefined, JSON.stringify(value));
      assert.equal(pod.affinity, undefined, JSON.stringify(value));
      assert.equal(pod.topologySpreadConstraints.length, 1, JSON.stringify(value));
      assert.equal(pod.topologySpreadConstraints[0].topologyKey, 'kubernetes.io/hostname');
    }
  }
});

test('a node pool label without a prefix is accepted', async () => {
  for (const pod of await checkJobsWithNodePool(' pool=checks_1.a ')) {
    assert.deepEqual(pod.tolerations, [{ key: 'pool', operator: 'Equal', value: 'checks_1.a', effect: 'NoSchedule' }]);
  }
});

test('required checks placement cannot spill onto app nodes, for both check kinds', async () => {
  for (const pod of await checkJobsWithNodePool('pool=checks', true)) {
    assert.deepEqual(pod.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution, {
      nodeSelectorTerms: [{ matchExpressions: [{ key: 'pool', operator: 'In', values: ['checks'] }] }],
    });
    assert.equal(pod.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution, undefined);
  }
  for (const pool of ['', 'not a label']) {
    await assert.rejects(checkJobsWithNodePool(pool, true), /needs a valid CHECK_NODE_POOL/);
  }
});

test('dedicated pool capacity excludes down, cordoned and untolerated nodes', async () => {
  const node = (over = {}) => ({ metadata: { name: 'checks' }, spec: {}, status: {
    allocatable: { cpu: '95950m', memory: '125Gi', pods: '110' },
    conditions: [{ type: 'Ready', status: 'True' }],
  }, ...over });
  let nodes = [node({ spec: { taints: [{ key: 'pool', value: 'checks', effect: 'NoSchedule' }] } })];
  kubernetes._setClientsForTest({ core: { async listNode({ labelSelector }) {
    assert.equal(labelSelector, 'pool=checks'); return { items: nodes };
  } } });
  const cfg = { kubernetes: { checkNodePool: 'pool=checks', checkNodePoolRequired: true } };
  const capacity = await kubernetes.checkPoolCapacity(cfg);
  assert.equal(capacity.available, true);
  assert.ok(capacity.cap >= 4);
  for (const bad of [node({ spec: { unschedulable: true } }),
    node({ spec: { taints: [{ key: 'node.kubernetes.io/not-ready', effect: 'NoExecute' }] } }),
    node({ status: { conditions: [{ type: 'Ready', status: 'False' }] } })]) {
    nodes = [bad];
    assert.deepEqual(await kubernetes.checkPoolCapacity(cfg), { available: false, cap: 0, nodes: 0 });
  }
});

test('Prometheus capacity mode needs no cluster-wide node permission and fails closed on invalid metrics', async (t) => {
  const pool = require('../src/services/check-pool');
  const metrics = ['cpu', 'memory', 'pods'].map((resource, i) => ({
    metric: { node: 'checks', resource }, value: [0, ['95.95', String(125 * 1024 ** 3), '110'][i]],
  }));
  kubernetes._setClientsForTest({ core: { listNode() { assert.fail('production metrics mode must not read nodes'); } } });
  let broken = false;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url.hostname, 'prometheus.monitoring.svc');
    const query = url.searchParams.get('query');
    assert.ok(query.includes('label_usernodelabs_org_node_pool="cpu-heavy"'));
    assert.ok(query.includes('NoExecute'));
    assert.ok(query.includes('timestamp('));
    return { ok: true, json: async () => broken ? { status: 'error' }
      : { status: 'success', data: { resultType: 'vector', result: metrics } } };
  });
  const cfg = { kubernetes: { checkNodePool: 'usernodelabs.org/node-pool=cpu-heavy',
    checkNodePoolRequired: true, checkPoolMetricsUrl: 'http://prometheus.monitoring.svc:9090' } };
  assert.ok((await kubernetes.checkPoolCapacity(cfg)).cap >= 4);
  broken = true;
  await assert.rejects(kubernetes.checkPoolCapacity(cfg), /Invalid check-pool metrics/);
  assert.deepEqual(pool.fromMetrics([]), { available: false, cap: 0, nodes: 0 });
  assert.throws(() => pool.fromMetrics([{ metric: { node: 'checks', resource: 'cpu' }, value: [0, 'NaN'] }]), /Invalid/);
});

test('capacity shard budgets match the runner parsers for invalid and valid counts', (t) => {
  const pool = require('../src/services/check-pool');
  const { unitSuiteShardCount, jobDefinition } = require('../src/services/unit-suite');
  const { captureShardCount } = require('../src/services/visuals');
  const keys = ['UNIT_SUITE_SHARDS', 'CAPTURE_SHARDS'];
  const saved = keys.map((key) => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
  }));
  for (const raw of ['', '-1', '0', 'nonsense', '1', '3', '9', '4.5']) {
    for (const key of keys) process.env[key] = raw;
    const budget = pool.budgets();
    const unit = unitSuiteShardCount(raw); const capture = captureShardCount(raw);
    assert.equal(budget.pods, unit + capture, raw);
    assert.equal(budget.mainMemory, unit * 1024 ** 3, raw);
    assert.equal(budget.mainCpu, Math.max(4, unit * pool.quantity(jobDefinition().shardCpuRequest)), raw);
    assert.equal(budget.memory, (unit + capture * 3) * 1024 ** 3, raw);
  }
});

test('batch admission waits through transient metrics errors before allowing resource creation', async (t) => {
  const cfg = { kubernetes: { checkNodePoolRequired: true, checkNodePool: 'pool=batch',
    checkPoolMetricsUrl: 'http://prometheus.monitoring.svc:9090' } };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary monitoring connection reset');
    if (calls === 2) return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ status: 'success', data: { resultType: 'vector', result:
      ['cpu', 'memory', 'pods'].map((resource, i) => ({ metric: { node: 'batch', resource },
        value: [0, ['95.95', String(125 * 1024 ** 3), '110'][i]] })) } }) };
  });
  await kubernetes.waitForBatchPool(cfg, { waitMs: 250, pollMs: 1 });
  assert.equal(calls, 3);
});

test('an exhausted batch wait is infrastructure failure and an aborted wait stays cancelled', async (t) => {
  const cfg = { kubernetes: { checkNodePoolRequired: true, checkNodePool: 'pool=batch',
    checkPoolMetricsUrl: 'http://prometheus.monitoring.svc:9090' } };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503 }));
  await assert.rejects(kubernetes.waitForBatchPool(cfg, { waitMs: 10, pollMs: 1 }),
    (err) => err.infrastructure === true && /dedicated checks pool/.test(err.message));
  const controller = new AbortController();
  const pending = kubernetes.waitForBatchPool(cfg, { waitMs: 250, pollMs: 50, signal: controller.signal });
  controller.abort(new Error('cancelled batch wait'));
  await assert.rejects(pending, /cancelled batch wait/);
});

test('with a build pool of their own, builds wait for that pool, not for room in the checks pool', async (t) => {
  const cfg = { kubernetes: { checkNodePoolRequired: true, checkNodePool: 'pool=batch', buildNodePool: 'pool=build',
    checkPoolMetricsUrl: 'http://prometheus.monitoring.svc:9090' } };
  const asked = [];
  let nodes = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    asked.push(new URL(url).searchParams.get('query'));
    return { ok: true, json: async () => ({ status: 'success', data: { resultType: 'vector', result: nodes } }) };
  });
  await assert.rejects(kubernetes.waitForBatchPool(cfg, { waitMs: 10, pollMs: 1 }),
    (err) => err.infrastructure === true && /dedicated build pool/.test(err.message), 'no Ready node there yet');
  assert.ok(asked.every((q) => q.includes('label_pool="build"')), 'it asks about the build pool only');
  // One small Ready node is enough: the scheduler judges a build's room.
  nodes = [{ metric: { node: 'small', resource: 'cpu' }, value: [0, '12'] }];
  await kubernetes.waitForBatchPool(cfg, { waitMs: 250, pollMs: 1 });
});

test('the build pool through the node API: Ready, schedulable, tainted only with its own pair', async () => {
  const node = (extra = {}) => ({ metadata: {}, spec: { taints: [{ key: 'pool', value: 'build', effect: 'NoSchedule' }], ...extra },
    status: { conditions: [{ type: 'Ready', status: 'True' }] } });
  let items = [];
  const selectors = [];
  kubernetes._setClientsForTest({ core: { async listNode({ labelSelector }) { selectors.push(labelSelector); return { items }; } } });
  try {
    const cfg = { kubernetes: { buildNodePool: 'pool=build' } };
    items = [node({ unschedulable: true }), node({ taints: [{ key: 'other', value: 'x', effect: 'NoSchedule' }] })];
    await assert.rejects(kubernetes.waitForBatchPool(cfg, { waitMs: 10, pollMs: 1 }), /dedicated build pool/);
    items = [node()];
    await kubernetes.waitForBatchPool(cfg, { waitMs: 250, pollMs: 1 });
    assert.ok(selectors.every((s) => s === 'pool=build'));
  } finally {
    kubernetes._setClientsForTest(null);
  }
});

test('batch configuration errors fail immediately rather than entering a monitoring retry', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('invalid configuration must not query monitoring'));
  for (const settings of [{ checkNodePool: '' }, { checkNodePool: 'pool=batch', checkPoolMetricsUrl: 'not a URL' },
    { checkNodePool: 'pool=batch', checkPoolMetricsUrl: 'file:///tmp/metrics' }]) {
    await assert.rejects(kubernetes.waitForBatchPool({ kubernetes: { checkNodePoolRequired: true, ...settings } },
      { waitMs: 250, pollMs: 1 }), (err) => err.code === 'CHECK_POOL_CONFIG' && err.infrastructure === true);
  }
});

test('only explicitly assigned ordinary production apps use smaller requests; all keep their ceilings', () => {
  const profiles = require('../src/services/app-resource-profiles');
  const cfg = { selfAppSlug: 'platform', kubernetes: { appResourceProfiles: '{"7":"small","2147482999":"small"}' } };
  const app = { id: 7, slug: 'demo' };
  assert.deepEqual(profiles.forApp(cfg, app, 'production'), {
    profile: 'small', resources: { requests: { cpu: '25m', memory: '64Mi' }, limits: { cpu: '1', memory: '1Gi' } },
  });
  for (const [candidate, env, opts] of [[app, 'staging', {}], [app, 'production', { internalOnly: true }],
    [{ ...app, slug: 'platform' }, 'production', {}], [{ ...app, self_hosted: true }, 'production', {}],
    [{ ...app, id: 2147482999 }, 'production', {}], [{ ...app, id: 8 }, 'production', {}]]) {
    assert.equal(profiles.forApp(cfg, candidate, env, opts).profile, 'standard');
  }
  assert.equal(profiles.forApp(cfg, app, 'production', { cpus: '2' }).resources.limits.cpu, '2');
  for (const bad of ['invalid', '[]', 'null', '{"7":"tiny"}', '{"-1":"small"}', '{"7":"__proto__"}']) {
    assert.throws(() => profiles.assignments(bad), /resource profile|RESOURCE_PROFILES/);
  }
});

test('resource profile reconciliation rolls one ready assigned app, preserves ceilings/storage, and can restore standard', async () => {
  const profiles = require('../src/services/app-resource-profiles');
  const deployments = [7, 8].map((id) => ({ metadata: { name: `app-${id}`, resourceVersion: '7', generation: 1,
    labels: { 'social.usernode.io/app-id': String(id) } }, spec: { replicas: 1, template: {
      metadata: { annotations: {} }, spec: { containers: [{ name: 'app', resources: {
        requests: { cpu: '100m', memory: '128Mi', 'ephemeral-storage': '256Mi' },
        limits: { cpu: '2', memory: '2Gi', 'ephemeral-storage': '2Gi' },
      } }] },
    } }, status: { observedGeneration: 1, replicas: 1, readyReplicas: 1, updatedReplicas: 1 } }));
  const writes = [];
  kubernetes._setClientsForTest({ apps: {
    async listNamespacedDeployment() { return { items: deployments }; },
    async replaceNamespacedDeployment({ body }) { writes.push(body); },
  } });
  const cfg = config(); cfg.kubernetes.appResourceProfiles = { 7: 'small', 8: 'small' };
  const rows = [7, 8].map((id) => ({ id, slug: `demo-${id}` }));
  assert.equal((await kubernetes.reconcileAppResourceProfiles(cfg, rows)).changed, 1);
  assert.equal(writes.length, 1);
  const changed = writes[0].spec.template.spec.containers[0].resources;
  assert.deepEqual(changed.requests, { cpu: '25m', memory: '64Mi', 'ephemeral-storage': '256Mi' });
  assert.deepEqual(changed.limits, deployments[0].spec.template.spec.containers[0].resources.limits);
  assert.equal(writes[0].metadata.resourceVersion, '7');
  deployments[0] = writes[0]; deployments[0].status = { observedGeneration: 1, replicas: 1, readyReplicas: 1, updatedReplicas: 1 };
  cfg.kubernetes.appResourceProfiles = {};
  assert.equal((await kubernetes.reconcileAppResourceProfiles(cfg, rows)).changed, 1);
  assert.equal(writes.at(-1).spec.template.metadata.annotations[profiles.ANNOTATION], 'standard');
  assert.deepEqual(writes.at(-1).spec.template.spec.containers[0].resources.requests,
    { cpu: '100m', memory: '128Mi', 'ephemeral-storage': '256Mi' });
});

test('check kinds and sessions share one spread group without including resident workers', async () => {
  const jobs = [];
  kubernetes._setClientsForTest({
    batch: {
      async createNamespacedJob({ body }) { jobs.push(body); },
      async readNamespacedJob() { return { status: { succeeded: 1 } }; },
    },
    core: {
      async createNamespacedSecret() {},
      async deleteNamespacedSecret() {},
      async listNamespacedPod() { return { items: [{ metadata: { name: 'check-pod' } }] }; },
      async readNamespacedPodLog() { return 'passed'; },
    },
  });
  for (const [index, kind] of ['Capture', 'UnitSuite'].entries()) {
    await kubernetes[`run${kind}Job`](config(), { sessionId: 42 + index, env: {}, previewRunId: `run-${index}` });
  }
  const expected = {
    maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway',
    nodeAffinityPolicy: 'Honor', nodeTaintsPolicy: 'Honor',
    labelSelector: { matchLabels: {
      'app.kubernetes.io/managed-by': 'social-vibecoding-runtime',
      'app.kubernetes.io/part-of': 'social-vibecoding',
      'social.usernode.io/workload': 'check',
    } },
  };
  for (const job of jobs) {
    const pod = job.spec.template;
    assert.deepEqual(pod.spec.topologySpreadConstraints, [expected]);
    for (const [key, value] of Object.entries(expected.labelSelector.matchLabels)) {
      assert.equal(pod.metadata.labels[key], value);
      assert.equal(job.metadata.labels[key], value);
    }
    assert.equal(pod.spec.containers[0].resources.requests.cpu, '4');
    assert.equal(pod.spec.affinity, undefined, 'checks must not inherit preview database affinity');
    assert.equal(pod.spec.nodeSelector, undefined);
  }
  // Existing coding workers share runtime/part-of and worker environment labels,
  // but do not carry the dedicated check label required by the spread selector.
  const workerLabels = {
    'app.kubernetes.io/managed-by': 'social-vibecoding-runtime',
    'app.kubernetes.io/part-of': 'social-vibecoding',
    'social.usernode.io/environment': 'worker',
  };
  assert.equal(Object.entries(expected.labelSelector.matchLabels)
    .every(([key, value]) => workerLabels[key] === value), false);
});

test('invalid capture resource limits fail before creating credentials or workloads', async () => {
  kubernetes._setClientsForTest({});
  for (const options of [{ cpus: '0' }, { cpus: 'invalid' }, { memory: '-1g' }]) {
    await assert.rejects(kubernetes.runCaptureJob(config(), {
      sessionId: 42, env: {}, stdinPayload: '{}', ...options,
    }), /Invalid check (CPU|memory) limit/);
  }
});

test('capture runtime transports oversized test input through a temporary Secret volume', async () => {
  let createdJob;
  let createdSecret;
  let deletedSecret;
  kubernetes._setClientsForTest({
    batch: {
      async createNamespacedJob(request) { createdJob = request; },
      async readNamespacedJob() { return { status: { succeeded: 1 } }; },
    },
    core: {
      async createNamespacedSecret(request) { createdSecret = request; },
      async deleteNamespacedSecret(request) { deletedSecret = request; },
      async listNamespacedPod() { return { items: [{ metadata: { name: 'capture-pod' } }] }; },
      async readNamespacedPodLog() { return 'result'; },
    },
  });
  const payload = JSON.stringify([{ url: 'https://preview.example.invalid/' }]);
  await kubernetes.runCaptureJob(config(), {
    sessionId: 42, env: { TESTS: '@stdin' }, stdinPayload: payload, timeoutMs: 120000,
  });
  assert.equal(createdSecret.body.stringData['tests.json'], payload);
  const podSpec = createdJob.body.spec.template.spec;
  assert.match(podSpec.containers[0].args[0], /capture\.js < \/var\/run\/usernode-capture\/tests\.json/);
  assert.equal(podSpec.volumes[0].secret.secretName, createdSecret.body.metadata.name);
  assert.equal(deletedSecret.name, createdSecret.body.metadata.name);
});

test('status inventory normalizes application, preview and worker readiness from Deployments and Pods', async () => {
  const deploymentsByNamespace = {
    'social-apps': [
      {
        metadata: {
          name: 'sv-app-7-demo', uid: 'app-deploy', generation: 2,
          labels: {
            'social.usernode.io/environment': 'production',
            'social.usernode.io/app-id': '7',
          },
        },
        spec: { replicas: 1, template: { spec: { containers: [{ image: 'example/app@sha256:one' }] } } },
        status: { observedGeneration: 2, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 },
      },
      {
        metadata: {
          name: 'sv-preview-7-s42', uid: 'preview-deploy', generation: 3,
          labels: {
            'social.usernode.io/environment': 'staging',
            'social.usernode.io/app-id': '7',
            'social.usernode.io/session-id': '42',
          },
        },
        spec: { replicas: 1, template: { spec: { containers: [{ image: 'example/app@sha256:two' }] } } },
        status: { observedGeneration: 3, replicas: 1, unavailableReplicas: 1 },
      },
    ],
    'social-workers': [
      {
        metadata: {
          name: 'sv-worker-s42', uid: 'worker-deploy', generation: 1,
          labels: {
            'social.usernode.io/environment': 'worker',
            'social.usernode.io/session-id': '42',
          },
        },
        spec: { replicas: 1, template: { spec: { containers: [{ image: 'example/worker@sha256:three' }] } } },
        status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 },
      },
    ],
  };
  const podsByNamespace = {
    'social-apps': [{
      metadata: {
        name: 'sv-app-7-demo-pod', uid: 'app-pod', creationTimestamp: '2026-08-05T08:00:00Z',
        labels: { 'social.usernode.io/runtime-name': 'sv-app-7-demo' },
      },
      status: {
        conditions: [{ type: 'Ready', status: 'True' }],
        containerStatuses: [{ restartCount: 2 }],
      },
    }],
    'social-workers': [{
      metadata: {
        name: 'sv-worker-s42-pod', uid: 'worker-pod', creationTimestamp: '2026-08-05T08:05:00Z',
        labels: { 'social.usernode.io/runtime-name': 'sv-worker-s42' },
      },
      status: { conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ restartCount: 0 }] },
    }],
  };
  kubernetes._setClientsForTest({
    apps: {
      async listNamespacedDeployment({ namespace }) { return { items: deploymentsByNamespace[namespace] || [] }; },
    },
    core: {
      async listNamespacedPod({ namespace }) { return { items: podsByNamespace[namespace] || [] }; },
    },
  });

  const inventory = await kubernetes.listStatusResources(config());
  const app = inventory.find((item) => item.name === 'sv-app-7-demo');
  const preview = inventory.find((item) => item.name === 'sv-preview-7-s42');
  const worker = inventory.find((item) => item.name === 'sv-worker-s42');
  assert.equal(app.resourceType, 'app');
  assert.equal(app.state, 'running');
  assert.equal(app.startedAt, '2026-08-05T08:00:00Z');
  assert.match(app.status, /2 restarts/);
  assert.equal(preview.resourceType, 'staging');
  assert.equal(preview.state, 'restarting');
  assert.equal(preview.sessionId, 42);
  assert.equal(worker.resourceType, 'worker');
  assert.equal(worker.state, 'running');
});

test('namespace capacity reports requests and pod quota without claiming live usage', async () => {
  kubernetes._setClientsForTest({
    core: {
      async listNamespacedResourceQuota({ namespace }) {
        return {
          items: [{
            metadata: { name: 'social-vibecoding' },
            status: {
              hard: { pods: '100', 'requests.cpu': '16', 'requests.memory': '32Gi' },
              used: { pods: namespace === 'social-apps' ? '4' : '0', 'requests.cpu': '750m', 'requests.memory': '1536Mi' },
            },
          }],
        };
      },
    },
  });

  const capacity = await kubernetes.listNamespaceCapacity(config());
  const apps = capacity.find((item) => item.namespace === 'social-apps');
  assert.deepEqual(apps.resources.pods, { used: '4', hard: '100', percent: 4, headroomPercent: 96 });
  assert.deepEqual(apps.resources.requestsCpu, { used: '750m', hard: '16', percent: 4.7, headroomPercent: 95.3 });
  assert.deepEqual(apps.resources.requestsMemory, { used: '1536Mi', hard: '32Gi', percent: 4.7, headroomPercent: 95.3 });
  assert.equal(kubernetes._quantityNumberForTest('1Gi'), 2 ** 30);
  assert.equal(kubernetes._quantityNumberForTest('250m'), 0.25);
});

test('capacity exposes saturated limit, storage and object quotas when CPU limits are unquoted', async () => {
  kubernetes._setClientsForTest({ core: {
    async listNamespacedResourceQuota() {
      return { items: [{ metadata: { name: 'social-vibecoding' }, status: {
        hard: {
          'requests.cpu': '24', 'limits.memory': '128Gi', 'requests.storage': '600Gi',
          'requests.ephemeral-storage': '100Gi', 'limits.ephemeral-storage': '400Gi',
          persistentvolumeclaims: '120', services: '128', secrets: '200', configmaps: '100',
          'count/jobs.batch': '100', 'count/builds.kpack.io': '100',
        },
        used: {
          'requests.cpu': '1', 'limits.memory': '128Gi', 'requests.storage': '500Gi',
          'requests.ephemeral-storage': '75Gi', 'limits.ephemeral-storage': '300Gi',
          persistentvolumeclaims: '119', services: '64', secrets: '180', configmaps: '10',
          'count/jobs.batch': '90', 'count/builds.kpack.io': '100',
        },
      } }] };
    },
  } });
  const [{ resources }] = await kubernetes.listNamespaceCapacity(config());
  assert.equal(resources.limitsCpu, null, 'no aggregate CPU limit must not invent a capacity');
  assert.equal(resources.requestsCpu.percent, 4.2);
  assert.equal(resources.limitsMemory.percent, 100, 'memory blocks admission despite low CPU requests');
  assert.equal(resources.limitsMemory.headroomPercent, 0);
  assert.equal(resources.requestsStorage.percent, 83.3);
  assert.equal(resources.persistentVolumeClaims.percent, 99.2);
  assert.equal(resources.requestsEphemeralStorage.percent, 75);
  assert.equal(resources.limitsEphemeralStorage.percent, 75);
  assert.equal(resources.services.percent, 50);
  assert.equal(resources.secrets.percent, 90);
  assert.equal(resources.configMaps.percent, 10);
  assert.equal(resources.jobs.percent, 90);
  assert.equal(resources.builds.percent, 100);
});


for (const failed of [false, true]) {
  test(`unit-suite Job ${failed ? 'preserves failures' : 'completes'} with private input and no cluster credentials`, async () => {
    let job, secret, removed;
    kubernetes._setClientsForTest({
      batch: {
        async createNamespacedJob(r) { job = r.body; },
        async readNamespacedJob() { return { status: failed ? { failed: 1 } : { succeeded: 1 } }; },
      },
      core: {
        async createNamespacedSecret(r) { secret = r.body; },
        async deleteNamespacedSecret(r) { removed = r.name; },
        async listNamespacedPod() { return { items: [{ metadata: { name: 'suite-pod' }, status: { containerStatuses: [{ name: 'unit-suite', state: { terminated: { exitCode: 1, reason: 'Error' } } }] } }] }; },
        async readNamespacedPodLog(r) { assert.equal(r.container, 'unit-suite'); return '# tests 2\n# fail 1\nnot ok 2 - regression\n'; },
      },
    });
    const options = { sessionId: 42, cmd: ['bash', '-c', 'npm test'], env: { REPO_URL: 'https://private-token@example.test/repo' }, memory: '2g', cpus: '4', timeoutMs: 60000 };
    if (failed) {
      await assert.rejects(kubernetes.runUnitSuiteJob(config(), options), err => {
        assert.equal(err.code, 1);
        assert.match(err.stdout, /not ok 2 - regression/);
        return true;
      });
    } else {
      assert.match((await kubernetes.runUnitSuiteJob(config(), options)).stdout, /# tests 2/);
    }
    const pod = job.spec.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.shareProcessNamespace, true);
    assert.equal(pod.securityContext.runAsUser, 1000);
    assert.equal(job.spec.backoffLimit, 0);
    assert.equal(job.spec.activeDeadlineSeconds, 60);
    assert.equal(job.spec.ttlSecondsAfterFinished, 3600);
    assert.equal(pod.containers[0].image, config().kubernetes.workerImage);
    assert.equal(pod.containers[0].resources.limits.memory, '2Gi');
    assert.equal(pod.containers[0].resources.limits.cpu, '4');
    assert.deepEqual(pod.containers[0].command, options.cmd);
    assert.ok(!JSON.stringify(job).includes('private-token'));
    assert.equal(secret.stringData.REPO_URL, options.env.REPO_URL);
    assert.equal(removed, secret.metadata.name);
  });
}

test('unit-suite input Secret is removed when Job admission fails', async () => {
  let removed = false;
  kubernetes._setClientsForTest({
    batch: { async createNamespacedJob() { throw new Error('quota'); } },
    core: { async createNamespacedSecret() {}, async deleteNamespacedSecret() { removed = true; } },
  });
  await assert.rejects(kubernetes.runUnitSuiteJob(config(), { sessionId: 1, env: {}, cmd: ['true'] }), /quota/);
  assert.equal(removed, true);
});


test('unit-suite credentials are owned by the Job and cleaned after its deadline', async (t) => {
  let secret, deletedJob, deletedSecret, owned;
  let clock = 0;
  // Four reads before the wait: the run's name, when the Job was asked for
  // and created (its phase times), and its deadline.
  t.mock.method(Date, 'now', () => ++clock <= 4 ? 0 : 20000);
  kubernetes._setClientsForTest({
    batch: {
      async createNamespacedJob() { return { metadata: { uid: 'job-uid' } }; },
      async deleteNamespacedJob(r) { deletedJob = r; },
    },
    core: {
      async createNamespacedSecret(r) { secret = r.body; },
      async readNamespacedSecret() { return secret; },
      async replaceNamespacedSecret(r) { owned = r.body.metadata.ownerReferences; },
      async deleteNamespacedSecret(r) { deletedSecret = r.name; },
    },
  });
  await assert.rejects(kubernetes.runUnitSuiteJob(config(), { sessionId: 1, env: {}, cmd: ['sleep', '60'], timeoutMs: 1000 }), err => err.killed === true);
  assert.equal(owned[0].uid, 'job-uid');
  assert.equal(owned[0].kind, 'Job');
  assert.equal(deletedJob.propagationPolicy, 'Background');
  assert.equal(deletedSecret, secret.metadata.name);
});

test('unit suite refuses a mutable worker image before creating any resources', async () => {
  const cfg = config();
  cfg.kubernetes.workerImage = 'example/worker:latest';
  kubernetes._setClientsForTest({});
  await assert.rejects(kubernetes.runUnitSuiteJob(cfg, { sessionId: 1 }), /immutable digest/);
});

test('a deploy asked to run a root image as a numeric user says so in the pod, and nothing else does', async () => {
  // The shots copies' fallback for a before-side image that names no USER
  // (services/shots-environment.js deployShotsRuntime). Every other deploy
  // keeps runAsNonRoot with no runAsUser, so an image's own USER stands.
  kubernetes._resetPlatformAssetBackendForTest();
  const deployments = [];
  let deployment = null;
  const missing = async () => { throw notFound(); };
  kubernetes._setClientsForTest({
    core: {
      readNamespacedSecret: missing, createNamespacedSecret: async () => {},
      readNamespacedService: missing, createNamespacedService: async () => {},
    },
    apps: {
      readNamespacedDeployment: async ({ name }) => {
        if (!deployment) throw notFound();
        return { ...deployment, metadata: { ...deployment.metadata, name, generation: 1 },
          status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } };
      },
      createNamespacedDeployment: async ({ body }) => { deployment = body; deployments.push(body); return body; },
      replaceNamespacedDeployment: async ({ body }) => { deployment = body; deployments.push(body); return body; },
    },
    networking: {},
  });
  const base = {
    app: { id: 7, slug: 'demo' }, environment: 'staging', sessionId: 42,
    imageRef: 'ghcr.io/example/demo@sha256:deadbeef', env: {},
    runtimeName: 'sv-shots-0123456789abcdef-b', internalOnly: true,
  };
  await kubernetes.deployApplication(config(), base);
  assert.deepEqual(deployments[0].spec.template.spec.securityContext,
    { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });

  deployment = null;
  await kubernetes.deployApplication(config(), { ...base, runAsUser: 1000 });
  assert.deepEqual(deployments[1].spec.template.spec.securityContext, {
    runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' }, runAsUser: 1000, runAsGroup: 1000,
  });

  for (const bad of [0, -1, 1.5, '1000']) {
    await assert.rejects(kubernetes.deployApplication(config(), { ...base, runAsUser: bad }),
      /runAsUser must be a positive integer/);
  }
});

test("the platform never makes a bare Pod: its role in the apps namespace may make Deployments and only read Pods", () => {
  // usernode-infra's social-runtime-app-manager role: deployments create to
  // delete, pods get/list/watch. A createNamespacedPod would be refused with
  // a 403 there; the Wasm roll's check runner is a Deployment of one.
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(c?js|ts)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(__dirname, '..', 'src'));
  const making = files.filter((file) => /\bcreateNamespacedPod\b/.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(making, []);
  const { wasmCheckRunnerManifest } = kubernetes._wasmManifestsForTest;
  const checker = wasmCheckRunnerManifest({ namespace: 'social-apps', cfg: { wasmRuntimeClass: 'kata', generatedAppServiceAccount: 'social-generated-app', wasmProdRunnerReplicas: 2 },
    name: 'usernode-wasm-prod-check-0a1b2c', run: '0a1b2c', image: `r@sha256:${'1'.repeat(64)}`, platformUrl: 'http://platform' });
  assert.deepEqual([checker.kind, checker.spec.replicas, checker.spec.strategy.type], ['Deployment', 1, 'Recreate']);
  assert.deepEqual(checker.spec.selector.matchLabels, { 'social.usernode.io/runtime-name': 'usernode-wasm-prod-check', 'social.usernode.io/wasm-check-run': '0a1b2c' });
  assert.equal(checker.spec.template.metadata.labels['app.kubernetes.io/name'], 'usernode-wasm-prod-runner');
});

test('the app modules Secret takes the newest build\'s files when they changed, and a deploy only makes it when missing', async () => {
  const fresh = kubernetes.appModulesSecret('social-apps');
  const sha = fresh.metadata.annotations['social.usernode.io/app-modules-sha256'];
  let current = null;
  const writes = [];
  kubernetes._setClientsForTest({
    core: {
      readNamespacedSecret: async () => { if (!current) throw notFound(); return current; },
      createNamespacedSecret: async ({ body }) => { writes.push(['create', body]); current = { ...body, metadata: { ...body.metadata, resourceVersion: '1' } }; return body; },
      replaceNamespacedSecret: async ({ body }) => { writes.push(['replace', body]); current = { ...body, metadata: { ...body.metadata, resourceVersion: '2' } }; return body; },
    },
  });
  const cfg = { kubernetes: { appNamespace: 'social-apps' } };
  assert.deepEqual(await kubernetes.ensureAppModules(cfg), { sha, written: true }, 'made when missing');
  assert.deepEqual(await kubernetes.ensureAppModules(cfg), { sha, written: false }, 'unchanged: nothing written');
  current = { ...current, metadata: { ...current.metadata, annotations: { 'social.usernode.io/app-modules-sha256': 'older' } } };
  assert.deepEqual(await kubernetes.ensureAppModules(cfg, { replace: false }), { sha: 'older', written: false },
    'a deploy never overwrites: an older build still deploying during a rollout cannot put its copy back');
  assert.deepEqual(await kubernetes.ensureAppModules(cfg), { sha, written: true }, 'the clock job writes the newest build\'s');
  assert.deepEqual(writes.map(([how, body]) => [how, body.metadata.resourceVersion || null]), [['create', null], ['replace', '1']]);
});
