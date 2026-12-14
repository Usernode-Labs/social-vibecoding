// A project's template reaches the repository both ways a new app is built
// (request #3521): through GitHub, and through the local build when GitHub is
// off. A Retry re-enters createApp with the SAME row, so the same starter is
// needed again — that is the whole reason the id lives on apps.template.
//
// getTemplateFiles is stubbed so nothing is rendered; what is asserted is the
// option both calls receive.
//
// Run with: node --test tests/app-creator-template.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
}

function loadAppCreator({ githubEnabled = false } = {}) {
  const ids = {
    logger: require.resolve('../src/services/logger'),
    github: require.resolve('../src/services/github'),
    docker: require.resolve('../src/services/docker'),
    applicationRuntime: require.resolve('../src/services/application-runtime'),
    appStorageEnv: require.resolve('../src/services/app-storage-env'),
    deployFailure: require.resolve('../src/services/deploy-failure'),
    caddy: require.resolve('../src/services/caddy'),
    dbManager: require.resolve('../src/services/db-manager'),
    appManifest: require.resolve('../src/services/app-manifest'),
    appSecrets: require.resolve('../src/services/app-secrets'),
    appLlmEnv: require.resolve('../src/services/app-llm-env'),
    template: require.resolve('../src/services/template'),
    buildRetentionGuard: require.resolve('../src/services/build-retention-guard'),
    pool: require.resolve('../src/db/pool'),
    ws: require.resolve('../src/services/ws'),
    creationPhase: require.resolve('../src/services/app-creation-phase'),
    appCreator: require.resolve('../src/services/app-creator'),
  };
  for (const id of Object.values(ids)) delete require.cache[id];

  const calls = [];
  const pool = { async query() { return { rows: [], rowCount: 1 }; } };
  stub(ids.logger, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
  stub(ids.github, {
    isEnabled: () => githubEnabled,
    parseGithubUrl: () => null,
    getBotUsername: async () => 'usernode-bot',
    createRepo: async () => ({ html_url: 'https://github.com/usernode-bot/test-app' }),
    pushFiles: async () => {},
    getCloneUrl: async () => 'https://github.com/usernode-bot/test-app.git',
  });
  stub(ids.docker, {
    execFileAsync: async () => ({ stdout: '', stderr: '' }),
    buildImage: async () => {},
    stopAndRemove: async () => {},
    runContainer: async () => 'container-id-123',
    waitForHealthy: async () => {},
    getHostPort: async () => null,
  });
  stub(ids.caddy, { productionHostname: (slug) => `${slug}.example.test` });
  stub(ids.dbManager, {
    appDbName: (slug) => `app_${slug}`,
    createDatabase: async () => ({ password: 'pw' }),
    connectionUrl: () => 'postgres://x',
  });
  stub(ids.appManifest, {
    read: () => ({ secrets: [] }),
    reconcileAppName: async () => {},
    reconcileAppVisibility: async () => {},
    reconcileAppGovernance: async () => {},
    reconcileAppScreenshot: async () => {},
    reconcileAppIcon: async () => {},
    reconcileAppAdmins: async () => {},
  });
  stub(ids.appSecrets, {
    getRawValues: async () => ({}),
    mergeForDeploy: () => ({ missingRequired: [], env: {} }),
    platformDefaultsFromEnv: () => ({}),
  });
  stub(ids.appLlmEnv, { productionLlmEnv: async () => ({}) });
  stub(ids.appStorageEnv, { productionStorageEnv: async () => ({}) });
  stub(ids.applicationRuntime, {
    build: async () => ({ imageRef: 'image', buildRef: 'build' }),
    deploy: async () => ({ hostname: 'test-app.example.test', url: 'https://test-app.example.test', runtimeKind: 'docker', runtimeName: 'container' }),
  });
  stub(ids.template, {
    getTemplateFiles: (name, slug, dbUrl, repoUrl, options = {}) => {
      calls.push({ name, slug, repoUrl, options });
      return [];
    },
  });
  stub(ids.pool, { getPool: () => pool });
  stub(ids.buildRetentionGuard, { withBuildUse: (_config, fn) => fn() });
  stub(ids.ws, { pushAppStatusUpdate: () => {}, pushAppCreationPhase: () => {} });

  return { appCreator: require(ids.appCreator), calls };
}

const ROW = { id: 42, name: 'Star runs', slug: 'star-runs', template: 'game-2d', self_hosted: false };

test('the local build path passes the row\'s template', async () => {
  const { appCreator, calls } = loadAppCreator({ githubEnabled: false });
  await appCreator.createApp({}, { ...ROW });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.template, 'game-2d');
  assert.equal(calls[0].repoUrl, null, 'the local path has no repo URL');
});

test('the GitHub path passes the row\'s template too', async () => {
  const { appCreator, calls } = loadAppCreator({ githubEnabled: true });
  await appCreator.createApp({}, { ...ROW });
  const githubCall = calls.find((c) => c.repoUrl);
  assert.ok(githubCall, 'the repo was pushed through getTemplateFiles');
  assert.equal(githubCall.options.template, 'game-2d');
});

test('a Retry re-enters creation with the same starter', async () => {
  const { appCreator, calls } = loadAppCreator({ githubEnabled: false });
  await appCreator.createApp({}, { ...ROW });
  await appCreator.createApp({}, { ...ROW });
  assert.equal(calls.length, 2, 'both attempts built a repository');
  assert.deepEqual(calls.map((c) => c.options.template), ['game-2d', 'game-2d']);
});

test('a row with no template builds today\'s scaffold', async () => {
  const { appCreator, calls } = loadAppCreator({ githubEnabled: false });
  const { template, ...bare } = ROW;
  void template;
  await appCreator.createApp({}, bare);
  assert.equal(calls[0].options.template, 'empty');
});
