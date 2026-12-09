'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const environment = require('../src/services/shots-environment');
const runtime = require('../src/services/application-runtime');
const dbManager = require('../src/services/db-manager');
const fixtures = require('../src/services/shots-fixtures');
const demoStates = require('../src/services/shots-demo-states');

test('shots resource names are deterministic, side-specific, and bounded', () => {
  const runId = '0123456789abcdef0123456789abcdef';
  assert.equal(environment.runtimeName(runId, 'base', 'docker'), 'usernode-shots-0123456789abcdef-base');
  assert.equal(environment.runtimeName(runId, 'head', 'kubernetes'), 'sv-shots-0123456789abcdef-h');
  assert.ok(environment.runtimeName(runId, 'base', 'kubernetes').length <= 63);
  assert.notEqual(environment.runtimeName(runId, 'base'), environment.runtimeName(runId, 'head'));
  assert.throws(() => environment.runtimeName(runId, 'other'), /invalid/i);
});

test('shots image tags key the exact revision and recipe', () => {
  const sha = 'a'.repeat(40);
  const tag = environment.dockerImageName({ id: 42 }, sha);
  assert.equal(tag, `usernode-shots-42:${'a'.repeat(16)}-${environment.IMAGE_RECIPE}`);
  assert.throws(() => environment.dockerImageName({ id: 42 }, 'main'), /exact 40-character/);
});

test('the before side is built as the revision\'s, without a session, so runs on one base share one build', async (t) => {
  const calls = [];
  t.mock.method(runtime, 'build', async (_config, params) => {
    calls.push(params);
    return { imageRef: `registry.test/apps/demo@sha256:${'e'.repeat(64)}`, buildRef: 'bk/x' };
  });
  const config = { appRuntime: 'kubernetes' };
  const app = { id: 12, slug: 'demo' };
  const session = { id: 42 };
  const checkout = { sha: 'b'.repeat(40), dir: '/tmp/none' };
  await environment.buildRevision(config, { app, session, checkout, shared: true });
  await environment.buildRevision(config, { app, session, checkout });
  assert.equal(calls[0].shared, true, 'on the BuildKit lane, one Job per revision');
  assert.equal(calls[0].sessionId, 42, 'kpack keeps its per-session Build');
  assert.equal(calls[1].shared, false, 'the head is the proposal\'s own');
  // A joined Job that failed: the shared build is tried once more; a session's is not.
  calls.length = 0;
  let failures = 1;
  runtime.build.mock.mockImplementation(async (_config, params) => {
    calls.push(params);
    if (failures-- > 0) throw Object.assign(new Error('joined Job failed'), { buildFailed: true });
    return { imageRef: 'registry.test/apps/demo@sha256:1', buildRef: 'bk/y' };
  });
  const again = await environment.buildRevision(config, { app, session, checkout, shared: true });
  assert.equal(again.buildRef, 'bk/y');
  assert.equal(calls.length, 2);
  failures = 1;
  await assert.rejects(environment.buildRevision(config, { app, session, checkout }), /joined Job failed/);
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/shots-environment.js'), 'utf8');
  assert.match(src, /buildRevision\(config, \{ app, session, checkout: baseCheckout, onProgress, shared: true \}\)/);
});

test('the before side\'s image is started ahead only on Kubernetes, for a declared change with an exact base', async (t) => {
  const build = t.mock.method(runtime, 'build', async () => ({ pending: true }));
  const app = { id: 12, slug: 'demo', repo_url: 'https://github.com/example/demo' };
  const declared = { id: 42, handoff_base_sha: 'b'.repeat(40), shots_detail: { intent: { stories: [] } } };
  assert.deepEqual(await environment.warmBaseImage({ appRuntime: 'docker' }, { app, session: declared }), { skipped: 'runtime' });
  assert.deepEqual(await environment.warmBaseImage({ appRuntime: 'kubernetes' }, {
    app, session: { ...declared, shots_detail: null },
  }), { skipped: 'no_declaration' });
  assert.deepEqual(await environment.warmBaseImage({ appRuntime: 'kubernetes' }, {
    app, session: { ...declared, shots_detail: { intent: { impact: 'none', stories: [] } } },
  }), { skipped: 'no_declaration' }, 'nothing to shoot, nothing to build');
  assert.deepEqual(await environment.warmBaseImage({ appRuntime: 'kubernetes' }, {
    app, session: { ...declared, handoff_base_sha: 'main' },
  }), { skipped: 'no_base' });
  assert.equal(build.mock.callCount(), 0);
  // The preview's build starts it beside its own, is never failed by it, and never waits for it.
  const staging = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/staging.js'), 'utf8');
  assert.match(staging, /\n\s+require\('\.\/shots-environment'\)\.warmBaseImage\(config, \{ app, session \}\)\n\s+\.then\(/);
  assert.match(staging, /const reportImage = \(image\) => \{\n\s+startBaseWarm\(\);/, 'once the head\'s own build has its place on the lane');
  assert.match(staging, /onProgress: reportImage,/);
});

test('only the Homeroom self-app shots runtime bypasses the server app cap', () => {
  const config = { selfAppSlug: 'usernode-2d5619' };
  assert.deepEqual(environment.shotsCapacityEnv(config, { slug: 'usernode-2d5619' }), {
    MAX_APPS: '0',
  });
  assert.deepEqual(environment.shotsCapacityEnv(config, { slug: 'another-app' }), {});
});

test('only Homeroom\'s own pair gets a phone sign-in code, one per pair, six digits', () => {
  const config = { selfAppSlug: 'usernode-2d5619' };
  assert.deepEqual(environment.shotsPhoneSignInEnv(config, { slug: 'usernode-2d5619' }, '048213'), {
    SHOTS_PHONE_TEST_CODE: '048213',
  });
  assert.deepEqual(environment.shotsPhoneSignInEnv(config, { slug: 'another-app' }, '048213'), {},
    'a child app has no phone sign-in');
  for (const bad of [null, '', '4821', 'abcdef', '1234567']) {
    assert.deepEqual(environment.shotsPhoneSignInEnv(config, { slug: 'usernode-2d5619' }, bad), {}, String(bad));
  }
  const pair = { app: { slug: 'usernode-2d5619' } };
  const code = environment.pairPhoneTestCode(config, pair);
  assert.match(code, /^[0-9]{6}$/);
  assert.equal(environment.pairPhoneTestCode(config, pair), code, 'every reset of the pair keeps it');
  assert.equal(pair.phoneTestCode, code);
  assert.equal(environment.pairPhoneTestCode(config, { app: { slug: 'another-app' } }), null);
  const codes = new Set(Array.from({ length: 20 }, () =>
    environment.pairPhoneTestCode(config, { app: { slug: 'usernode-2d5619' } })));
  assert.ok(codes.size > 1, 'each pair makes its own');
});

test('an ordinary staging preview is never given the phone code, and no dapp.json can give it one', () => {
  const appManifest = require('../src/services/app-manifest');
  const appSecrets = require('../src/services/app-secrets');
  const stagingEnv = require('../src/services/staging-env');
  // The platform-owned half of every preview's env (staging.js) carries none.
  assert.equal('SHOTS_PHONE_TEST_CODE' in stagingEnv.platformStagingEnv({ id: 1 }, {}), false);
  // A manifest declaring it, with a default, is refused like every reserved
  // key, so the merged env a preview (or a shots side) starts from has none.
  assert.ok(appManifest.RESERVED_KEYS.has('SHOTS_PHONE_TEST_CODE'));
  const secrets = appManifest.readSecrets({
    secrets: [{ key: 'SHOTS_PHONE_TEST_CODE', default: '123456' }, { key: 'OTHER', default: 'x' }],
  });
  assert.deepEqual(secrets.map((entry) => entry.key), ['OTHER']);
  const merged = appSecrets.mergeForDeploy({ secrets }, {}, {}, { forStaging: true });
  assert.equal('SHOTS_PHONE_TEST_CODE' in merged.env, false);
});

test('only a stored repository address is accepted (services/repo-ref.js)', () => {
  assert.deepEqual(environment.repoParts('https://github.com/Usernode-Labs/example.git'), {
    owner: 'Usernode-Labs', repo: 'example',
  });
  assert.throws(() => environment.repoParts('https://example.com/owner/repo'), /need a repository/);
  assert.throws(() => environment.repoParts('https://github.com/owner'), /need a repository/);
  assert.throws(() => environment.repoParts(null), /need a repository/);
  const prior = process.env.GIT_HOST_URL;
  process.env.GIT_HOST_URL = 'https://git.example.test';
  try {
    assert.deepEqual(environment.repoParts('https://git.example.test/apps/example'), { owner: 'apps', repo: 'example' });
  } finally {
    if (prior === undefined) delete process.env.GIT_HOST_URL;
    else process.env.GIT_HOST_URL = prior;
  }
});

test('parallel cleanup waits for every sibling before surfacing a failure', async () => {
  const order = [];
  let release;
  const slow = new Promise((resolve) => { release = () => { order.push('slow'); resolve('ok'); }; });
  const pending = environment.allSettledValues([
    slow,
    Promise.reject(new Error('boom')),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  let settled = false;
  pending.catch(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  release();
  await assert.rejects(pending, /boom/);
  assert.deepEqual(order, ['slow']);
});

test('each paired reset serializes clones and adds the same fixtures to both revisions', async () => {
  const original = {
    remove: runtime.remove, deploy: runtime.deploy, appOrigin: runtime.appOrigin,
    clone: dbManager.cloneFromPreparedSource, connectionUrl: dbManager.connectionUrl,
    fullAdmin: fixtures.ensureFullAdminIdentity,
    hostedApp: fixtures.ensureHostedAppFixture,
    invitedCan: fixtures.canInstallInvitedFixtures, invited: fixtures.ensureInvitedFixtures,
    newcomerCan: fixtures.canInstallNewcomerFixtures, newcomer: fixtures.ensureNewcomerFixtures,
    inspectDemo: demoStates.inspectDemoStates, installDemo: demoStates.installDemoStates,
  };
  const runId = '2'.repeat(32);
  const slug = 'usernode-2d5619';
  const pair = {
    app: { slug }, runId, sessionId: 42,
    preparedSource: { fingerprint: 'source-fingerprint' },
    sides: Object.fromEntries(['base', 'head'].map((side) => [side, {
      dbName: dbManager.shotsDbName(slug, runId, side), runtimeName: `shots-${side}`,
      sha: side === 'base' ? 'a'.repeat(40) : 'b'.repeat(40),
      imageRef: `image-${side}`, imageDigest: `digest-${side}`, env: {},
    }])),
  };
  const order = [];
  const deployedEnvs = [];
  const deployedLabels = [];
  let cloneActive = false;
  try {
    runtime.remove = async () => {};
    runtime.deploy = async (_config, spec) => {
      deployedEnvs.push(spec.env);
      deployedLabels.push(spec.labels);
      return { runtimeName: spec.runtimeName };
    };
    runtime.appOrigin = (_config, deployment) => `http://${deployment.runtimeName}`;
    dbManager.cloneFromPreparedSource = async (_source, dbName, { onProgress }) => {
      assert.equal(cloneActive, false, 'the next clone must wait for the prior redaction pass');
      cloneActive = true;
      order.push(dbName);
      onProgress('copy_template');
      await new Promise((resolve) => setImmediate(resolve));
      onProgress('scrub_private');
      cloneActive = false;
      return { password: 'disposable' };
    };
    dbManager.connectionUrl = (dbName) => `postgres://fixture@db/${dbName}`;
    // Every writer is handed the pair's one moment, the same on both sides.
    const moments = [];
    fixtures.ensureFullAdminIdentity = async ({ side, at }) => (moments.push(['admin', side, at]), {
      id: fixtures.FULL_ADMIN_PROFILE, persona: 'full_admin', path: '/#admin/users',
      appMembership: { appId: 42, slug, status: 'member' }, side,
    });
    fixtures.ensureHostedAppFixture = async ({ side, at }) => (moments.push(['hosted', side, at]), {
      id: fixtures.HOSTED_APP_PROFILE, persona: 'member', startPath: '/#apps',
      path: `/app/${fixtures.hostedAppSlug(runId)}`,
      appSlug: fixtures.hostedAppSlug(runId),
    });
    // The invited fixtures (#4437), seeded beside the hosted app's: each
    // side's install is handed the pair's one moment.
    fixtures.canInstallInvitedFixtures = async () => true;
    fixtures.ensureInvitedFixtures = async ({ side, at }) => (moments.push(['invited', side, at]), [
      { id: fixtures.INVITED_FIRST_VISIT_PROFILE, persona: 'invited_member', path: '/', side },
      { id: fixtures.INVITED_LISTED_PROFILE, persona: 'invited_member_listed', path: '/', side },
      { id: fixtures.INVITE_LINK_PROFILE, persona: 'guest', path: `/invite/${fixtures.invitedInviteToken(runId)}`, side },
    ]);
    // The newcomers (#4105), seeded after the invited fixtures, both sides.
    fixtures.canInstallNewcomerFixtures = async () => true;
    fixtures.ensureNewcomerFixtures = async ({ side, at }) => (moments.push(['newcomer', side, at]), [
      { id: fixtures.NEWCOMER_FIRST_RUN_PROFILE, persona: 'newcomer', path: '/', side },
      { id: fixtures.NEWCOMER_WAITLIST_PROFILE, persona: 'newcomer_waitlist', path: '/', side },
    ]);
    // Each side can hold some demo states; only those BOTH can hold are
    // written, and both sides are written together.
    const [first, second, third] = demoStates.STATE_IDS;
    demoStates.inspectDemoStates = async ({ side }) => (side === 'base' ? [first, second, third] : [third, first]);
    const demoCalls = [];
    demoStates.installDemoStates = async (inputs, stateIds) => {
      demoCalls.push({ sides: Object.keys(inputs), dbs: [inputs.base.databaseUrl, inputs.head.databaseUrl], stateIds });
      moments.push(['demo', 'base', inputs.base.at], ['demo', 'head', inputs.head.at]);
      return {
        installed: stateIds.map((id) => ({ id, persona: 'member', shows: [{ state: id, path: '/#messages' }] })),
        skipped: [],
      };
    };
    const progress = [];
    const captureDigest = `capture@sha256:${'c'.repeat(64)}`;
    const deployment = await environment.resetPair({
      selfAppSlug: slug,
      appRuntime: 'kubernetes',
      kubernetes: { captureImage: captureDigest, appDomain: 'apps.example.invalid', platformDomain: 'example.invalid' },
    }, pair,
      { onProgress: (event) => progress.push(event.stage) });
    assert.deepEqual(order, [pair.sides.base.dbName, pair.sides.head.dbName]);
    assert.equal(moments.length, 10);
    assert.equal(new Set(moments.map(([, , at]) => at)).size, 1, 'one moment, read once per reset');
    assert.equal(moments[0][2], new Date(Date.parse(moments[0][2])).toISOString());
    assert.deepEqual(progress.slice(0, 6), [
      'clone_base', 'clone_base_copy_template', 'clone_base_scrub_private',
      'clone_head', 'clone_head_copy_template', 'clone_head_scrub_private',
    ]);
    assert.deepEqual(demoCalls, [{
      sides: ['base', 'head'],
      dbs: [`postgres://fixture@db/${pair.sides.base.dbName}`, `postgres://fixture@db/${pair.sides.head.dbName}`],
      stateIds: [first, third],
    }]);
    assert.deepEqual(deployment.availableFixtures.slice(7).map((fixture) => fixture.id), [first, third]);
    assert.ok(progress.includes('seed_invited_fixtures'));
    assert.ok(progress.includes('seed_newcomer_fixtures'));
    assert.ok(progress.includes('seed_shots_demo_states'));
    assert.equal(deployment.availableFixtures.length, 9);
    assert.equal(deployment.availableFixtures[0].persona, 'full_admin');
    assert.deepEqual(deployment.availableFixtures[0].appMembership,
      { appId: 42, slug, status: 'member' });
    assert.equal(deployment.availableFixtures[1].appSlug, fixtures.hostedAppSlug(runId));
    // The invited fixtures' three entries, after the hosted app's: two
    // invited members and the link, the guest's path naming its token.
    assert.deepEqual(deployment.availableFixtures.slice(2, 5).map((fixture) => fixture.id), [
      fixtures.INVITED_FIRST_VISIT_PROFILE, fixtures.INVITED_LISTED_PROFILE, fixtures.INVITE_LINK_PROFILE,
    ]);
    assert.equal(deployment.availableFixtures[2].persona, 'invited_member');
    assert.equal(deployment.availableFixtures[3].persona, 'invited_member_listed');
    assert.equal(deployment.availableFixtures[4].persona, 'guest');
    assert.equal(deployment.availableFixtures[4].path,
      `/invite/${fixtures.invitedInviteToken(runId)}`);
    assert.deepEqual(deployment.availableFixtures.slice(5, 7).map((fixture) => fixture.persona),
      ['newcomer', 'newcomer_waitlist']);
    assert.equal(deployment.availableFixtures[7].persona, 'member', 'a demo state');
    const pairedEnvs = deployedEnvs.filter((env) => env.DATABASE_URL);
    assert.equal(pairedEnvs.length, 2);
    assert.ok(pairedEnvs.every((env) => env.MAX_APPS === '0'));
    // Phone sign-in's test numbers: one random code, the same on both sides,
    // handed on for the brief and kept out of the env fingerprint label.
    const [baseCode, headCode] = pairedEnvs.map((env) => env.SHOTS_PHONE_TEST_CODE);
    assert.match(baseCode, /^[0-9]{6}$/);
    assert.equal(headCode, baseCode, 'the same code on both sides of the pair');
    assert.equal(deployment.phoneTestCode, baseCode);
    assert.equal(pair.phoneTestCode, baseCode, 'kept on the pair for a later reset');
    const stagingEnv = require('../src/services/staging-env');
    const pairedLabels = deployedLabels.filter((labels) => labels?.[environment.SHOTS_SIDE_LABEL] !== 'hosted-app');
    assert.equal(pairedLabels.length, 2);
    for (const labels of pairedLabels) {
      assert.equal(labels[stagingEnv.LABEL_ENV_FP], stagingEnv.envFingerprint({ MAX_APPS: '0' }),
        'the label describes the env without the code');
    }
    assert.ok(progress.includes('seed_shots_identities'));
    assert.ok(progress.includes('deploy_hosted_app_fixture'));
    assert.ok(progress.includes('seed_hosted_app_fixture'));
    assert.equal(deployment.fixtureFingerprint, crypto.createHash('sha256')
      .update(`source-fingerprint\nchange-seeds:2ed27c1421e6+${fixtures.FULL_ADMIN_PROFILE}`
        + `+${fixtures.HOSTED_APP_PROFILE}@${captureDigest}`
        + `+${fixtures.INVITED_FIRST_VISIT_PROFILE}+${fixtures.INVITED_LISTED_PROFILE}`
        + `+${fixtures.INVITE_LINK_PROFILE}`
        + `+${fixtures.NEWCOMER_FIRST_RUN_PROFILE}+${fixtures.NEWCOMER_WAITLIST_PROFILE}`
        + `+${first}+${third}`).digest('hex'));
  } finally {
    runtime.remove = original.remove;
    runtime.deploy = original.deploy;
    runtime.appOrigin = original.appOrigin;
    dbManager.cloneFromPreparedSource = original.clone;
    dbManager.connectionUrl = original.connectionUrl;
    fixtures.ensureFullAdminIdentity = original.fullAdmin;
    fixtures.ensureHostedAppFixture = original.hostedApp;
    fixtures.canInstallInvitedFixtures = original.invitedCan;
    fixtures.ensureInvitedFixtures = original.invited;
    fixtures.canInstallNewcomerFixtures = original.newcomerCan;
    fixtures.ensureNewcomerFixtures = original.newcomer;
    demoStates.inspectDemoStates = original.inspectDemo;
    demoStates.installDemoStates = original.installDemo;
  }
});

test('a child app\'s pair gets no phone sign-in code', async () => {
  const original = {
    remove: runtime.remove, deploy: runtime.deploy, appOrigin: runtime.appOrigin,
    clone: dbManager.cloneFromPreparedSource, connectionUrl: dbManager.connectionUrl,
  };
  const runId = '3'.repeat(32);
  const slug = 'family-chores';
  const pair = {
    app: { slug }, runId, sessionId: 43,
    preparedSource: { fingerprint: 'source-fingerprint' },
    sides: Object.fromEntries(['base', 'head'].map((side) => [side, {
      dbName: dbManager.shotsDbName(slug, runId, side), runtimeName: `shots-${side}`,
      sha: side === 'base' ? 'a'.repeat(40) : 'b'.repeat(40),
      imageRef: `image-${side}`, imageDigest: `digest-${side}`, env: { USERNODE_ENV: 'staging' },
    }])),
  };
  const deployedEnvs = [];
  try {
    runtime.remove = async () => {};
    runtime.deploy = async (_config, spec) => {
      deployedEnvs.push(spec.env);
      return { runtimeName: spec.runtimeName };
    };
    runtime.appOrigin = (_config, deployment) => `http://${deployment.runtimeName}`;
    dbManager.cloneFromPreparedSource = async () => ({ password: 'disposable' });
    dbManager.connectionUrl = (dbName) => `postgres://fixture@db/${dbName}`;
    const deployment = await environment.resetPair({ selfAppSlug: 'usernode-2d5619' }, pair);
    assert.equal(deployedEnvs.length, 2);
    assert.ok(deployedEnvs.every((env) => !('SHOTS_PHONE_TEST_CODE' in env) && !('MAX_APPS' in env)));
    assert.equal(deployment.phoneTestCode, null);
    assert.equal('phoneTestCode' in pair, false);
  } finally {
    runtime.remove = original.remove;
    runtime.deploy = original.deploy;
    runtime.appOrigin = original.appOrigin;
    dbManager.cloneFromPreparedSource = original.clone;
    dbManager.connectionUrl = original.connectionUrl;
  }
});

test('paired cleanup removes the hosted app runtime with both exact revisions', async () => {
  const original = {
    remove: runtime.remove,
    drop: dbManager.dropDatabase,
    release: dbManager.releasePreparedCloneSource,
  };
  const removed = [];
  try {
    runtime.remove = async (_config, ref) => { removed.push(ref.runtimeName); };
    dbManager.dropDatabase = async () => {};
    dbManager.releasePreparedCloneSource = async () => {};
    const pair = {
      runId: 'f'.repeat(32),
      sides: {
        base: { runtimeName: 'shots-base', dbName: 'fixture-base' },
        head: { runtimeName: 'shots-head', dbName: 'fixture-head' },
      },
      hostedFixtureRef: { runtimeKind: 'kubernetes', runtimeName: 'shots-hosted-app' },
      hostedFixtureDeployment: { runtimeName: 'shots-hosted-app' },
      preparedSource: { fingerprint: 'fixture' },
    };
    const result = await environment.cleanupPair({ appRuntime: 'kubernetes' }, pair);
    assert.equal(result.cleaned, true);
    assert.deepEqual(removed.sort(), [
      'shots-base', 'shots-head', 'shots-hosted-app',
    ]);
    assert.equal(pair.hostedFixtureDeployment, null);
  } finally {
    runtime.remove = original.remove;
    dbManager.dropDatabase = original.drop;
    dbManager.releasePreparedCloneSource = original.release;
  }
});

test('a failed checkout clone is retried from a clean directory, a bounded number of times', async (t) => {
  const docker = require('../src/services/docker');
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const pathMod = require('node:path');
  const saved = docker.execFileAsync;
  t.after(() => { docker.execFileAsync = saved; });
  const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'shots-clone-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const target = pathMod.join(dir, 'base');

  // Fails twice, leaving a partial directory each time, then succeeds.
  let calls = 0;
  const seen = [];
  docker.execFileAsync = async (cmd, args) => {
    calls += 1;
    seen.push({ cmd, args, existed: await fsp.stat(target).then(() => true, () => false) });
    if (calls < 3) {
      await fsp.mkdir(target, { recursive: true });
      await fsp.writeFile(pathMod.join(target, 'partial'), 'x');
      throw Object.assign(new Error('Command failed: git clone'), { code: 128 });
    }
    return { stdout: '', stderr: '' };
  };
  const waits = [];
  await environment.cloneWithRetry('https://github.com/o/r.git', target, { wait: async (ms) => { waits.push(ms); } });
  assert.equal(calls, 3);
  assert.deepEqual(seen.map((s) => s.existed), [false, false, false], 'each attempt starts from no directory');
  assert.deepEqual(waits, [2000, 6000]);
  assert.deepEqual(seen[0].args.slice(0, 6),
    ['clone', '--depth', '1', '--no-tags', '--recurse-submodules', '--shallow-submodules'],
    'the clone itself is unchanged');

  // Out of attempts: the last error surfaces, so the run still fails loudly.
  calls = 0;
  docker.execFileAsync = async () => { calls += 1; throw Object.assign(new Error('still down'), { code: 128 }); };
  await assert.rejects(environment.cloneWithRetry('https://github.com/o/r.git', target, { wait: async () => {} }),
    (error) => /still down/.test(error.message)
      // A platform step: the run is taken again once (shots-gc.retryPlatformFaults).
      && error.shotsPlatformFault === 'clone');
  assert.equal(calls, environment.CLONE_ATTEMPTS);

  const src = require('node:fs').readFileSync(pathMod.join(__dirname, '../src/services/shots-environment.js'), 'utf8');
  assert.match(src, /const checkoutDir = path\.join\(parentDir, side\);[\s\S]{0,200}await cloneWithRetry\(cloneUrl, checkoutDir, \{ checkoutGit \}\);/,
    'the exact-revision checkout clones through the retry');
});

test('a before-side image that runs as root is started as the conventional app user, and only then', async () => {
  const rejection = Object.assign(
    new Error('Deployment social-apps/sv-shots-635f26f930d88a1f-b cannot start: app: CreateContainerConfigError: container has runAsNonRoot and image will run as root'),
    { terminalPodFailure: true }
  );
  const calls = [];
  const deploy = async (_config, params) => {
    calls.push(params);
    if (params.runAsUser == null) throw rejection;
    return { runtimeName: params.runtimeName };
  };
  const params = { runtimeName: 'sv-shots-635f26f930d88a1f-b', imageRef: 'x@sha256:1' };
  const deployed = await environment.deployShotsRuntime({}, params, deploy);
  assert.deepEqual(deployed, { runtimeName: params.runtimeName });
  assert.deepEqual(calls.map((c) => c.runAsUser), [undefined, environment.SHOTS_FALLBACK_UID]);
  assert.equal(environment.SHOTS_FALLBACK_UID, 1000, 'the uid app Dockerfiles declare (USER 1000:1000)');

  // Any other failure is the run's real failure: no second attempt.
  const other = new Error('Deployment social-apps/x cannot start: app: CrashLoopBackOff');
  let tries = 0;
  await assert.rejects(environment.deployShotsRuntime({}, params, async () => { tries += 1; throw other; }), other);
  assert.equal(tries, 1);

  // The fallback is tried once: if uid 1000 is also refused, that error stands.
  let attempts = 0;
  const still = new Error('container has runAsNonRoot and image will run as root');
  await assert.rejects(environment.deployShotsRuntime({}, params, async () => { attempts += 1; throw still; }), still);
  assert.equal(attempts, 2);

  // The rejection can arrive in the pod details rather than the message.
  const detailed = Object.assign(new Error('Deployment social-apps/x cannot start'), {
    terminalPodDetails: 'app: CreateContainerConfigError: container has runAsNonRoot and image will run as root',
  });
  const seen = [];
  await environment.deployShotsRuntime({}, params, async (_c, p) => {
    seen.push(p.runAsUser);
    if (p.runAsUser == null) throw detailed;
    return {};
  });
  assert.deepEqual(seen, [undefined, 1000]);

  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/shots-environment.js'), 'utf8');
  assert.match(src, /const deployed = await deployShotsRuntime\(config, \{/, 'both shots sides deploy through the fallback');
  assert.doesNotMatch(src, /await applicationRuntime\.deploy\(config, \{\n\s+app: pair\.app,/);
});

test('the self app\'s reset writes the change\'s seeds into the before copy, names a seed it cannot hold, and removes the runner', async () => {
  const original = {
    remove: runtime.remove, deploy: runtime.deploy, appOrigin: runtime.appOrigin,
    clone: dbManager.cloneFromPreparedSource, connectionUrl: dbManager.connectionUrl,
    fullAdmin: fixtures.ensureFullAdminIdentity, hostedApp: fixtures.ensureHostedAppFixture,
    invitedCan: fixtures.canInstallInvitedFixtures, invited: fixtures.ensureInvitedFixtures,
    newcomerCan: fixtures.canInstallNewcomerFixtures, newcomer: fixtures.ensureNewcomerFixtures,
    inspectDemo: demoStates.inspectDemoStates, fetch: global.fetch,
  };
  const runId = '5'.repeat(32);
  const slug = 'usernode-2d5619';
  const pair = {
    app: { slug }, runId, sessionId: 45,
    preparedSource: { fingerprint: 'source-fingerprint' },
    sides: Object.fromEntries(['base', 'head'].map((side) => [side, {
      dbName: dbManager.shotsDbName(slug, runId, side), runtimeName: `shots-${side}`,
      sha: side === 'base' ? 'a'.repeat(40) : 'b'.repeat(40),
      imageRef: `image-${side}`, imageDigest: `digest-${side}`, env: {},
      ...(side === 'head' ? { hasBeforeSeedRunner: true } : {}),
    }])),
  };
  const deployed = [];
  const removed = [];
  try {
    runtime.remove = async (_config, ref) => { removed.push(ref.runtimeName); };
    runtime.deploy = async (_config, spec) => { deployed.push(spec); return { runtimeName: spec.runtimeName }; };
    runtime.appOrigin = (_config, deployment) => `http://${deployment.runtimeName}`;
    dbManager.cloneFromPreparedSource = async () => ({ password: 'disposable' });
    dbManager.connectionUrl = (dbName) => `postgres://fixture@db/${dbName}`;
    fixtures.ensureFullAdminIdentity = async () => ({ id: fixtures.FULL_ADMIN_PROFILE, persona: 'full_admin', path: '/#admin/users' });
    fixtures.ensureHostedAppFixture = async () => ({ id: fixtures.HOSTED_APP_PROFILE, persona: 'member', path: '/#' });
    fixtures.canInstallInvitedFixtures = async () => false;
    fixtures.ensureInvitedFixtures = async () => [];
    // #4105: the before copy cannot hold the newcomers, so neither side
    // gets them and nothing is installed on the after side alone.
    const newcomerInstalls = [];
    fixtures.canInstallNewcomerFixtures = async ({ side }) => side === 'head';
    fixtures.ensureNewcomerFixtures = async ({ side }) => (newcomerInstalls.push(side), []);
    demoStates.inspectDemoStates = async () => [];
    // The seed runner's /result, and the hosted fixture's health probe, both
    // answer from here.
    global.fetch = async () => ({
      ok: false,
      status: 200,
      text: async () => JSON.stringify({
        version: 1,
        applied: ['seedStagingLandingDirectory'],
        leftOut: [{ name: 'seedNeedsNewTable', why: 'schema' }],
      }),
    });
    const deployment = await environment.resetPair({
      selfAppSlug: slug,
      appRuntime: 'kubernetes',
      kubernetes: { captureImage: `capture@sha256:${'c'.repeat(64)}`, appDomain: 'apps.example.invalid', platformDomain: 'example.invalid' },
    }, pair);
    const seeds = deployed.filter((spec) => spec.command?.[0] === 'node'
      && spec.command?.[1] === 'scripts/shots-before-seeds.js');
    assert.equal(seeds.length, 1, 'one seed runtime for the pair');
    assert.equal(seeds[0].imageRef, 'image-head', 'the change\'s own image runs the seeds');
    assert.equal(seeds[0].env.DATABASE_URL,
      `postgres://fixture@db/${pair.sides.base.dbName}`, 'pointed at the before copy');
    assert.equal(seeds[0].env.SHOTS_SEED_SLUG, slug);
    assert.equal(seeds[0].env.SHOTS_SEED_RUN_ID, runId);
    assert.equal(seeds[0].internalOnly, true);
    assert.deepEqual(deployment.beforeSeeds, {
      ran: true,
      applied: ['seedStagingLandingDirectory'],
      leftOut: [{ name: 'seedNeedsNewTable', why: 'schema' }],
    });
    assert.deepEqual(newcomerInstalls, [], 'the newcomers go in on both sides or neither');
    assert.ok(!deployment.availableFixtures.some((fixture) => /^newcomer/.test(fixture.persona)));
    assert.ok(removed.includes(`${pair.sides.head.runtimeName}-seeds`), 'the runner is removed');
    assert.equal(pair.seedsDeployment, null);
  } finally {
    runtime.remove = original.remove;
    runtime.deploy = original.deploy;
    runtime.appOrigin = original.appOrigin;
    dbManager.cloneFromPreparedSource = original.clone;
    dbManager.connectionUrl = original.connectionUrl;
    fixtures.ensureFullAdminIdentity = original.fullAdmin;
    fixtures.ensureHostedAppFixture = original.hostedApp;
    fixtures.canInstallInvitedFixtures = original.invitedCan;
    fixtures.ensureInvitedFixtures = original.invited;
    fixtures.canInstallNewcomerFixtures = original.newcomerCan;
    fixtures.ensureNewcomerFixtures = original.newcomer;
    demoStates.inspectDemoStates = original.inspectDemo;
    global.fetch = original.fetch;
  }
});

test('a change no seed can read skips the before-copy seed runner; the base copy\'s boot already ran those seeds', async () => {
  const original = {
    remove: runtime.remove, deploy: runtime.deploy, appOrigin: runtime.appOrigin,
    clone: dbManager.cloneFromPreparedSource, connectionUrl: dbManager.connectionUrl,
    fullAdmin: fixtures.ensureFullAdminIdentity, hostedApp: fixtures.ensureHostedAppFixture,
    invitedCan: fixtures.canInstallInvitedFixtures, invited: fixtures.ensureInvitedFixtures,
    inspectDemo: demoStates.inspectDemoStates, fetch: global.fetch, readReport: environment.seedReports.read,
  };
  const runId = '8'.repeat(32);
  const slug = 'usernode-2d5619';
  const pair = {
    app: { slug }, runId, sessionId: 48,
    preparedSource: { fingerprint: 'source-fingerprint' },
    sides: Object.fromEntries(['base', 'head'].map((side) => [side, {
      dbName: dbManager.shotsDbName(slug, runId, side), runtimeName: `shots-${side}`,
      sha: side === 'base' ? 'a'.repeat(40) : 'b'.repeat(40),
      imageRef: `image-${side}`, imageDigest: `digest-${side}`, env: {},
      ...(side === 'head' ? { hasBeforeSeedRunner: true, seedsAsBase: true } : {}),
    }])),
  };
  const deployed = [];
  const stages = [];
  try {
    runtime.remove = async () => {};
    runtime.deploy = async (_config, spec) => { deployed.push(spec); return { runtimeName: spec.runtimeName }; };
    runtime.appOrigin = (_config, deployment) => `http://${deployment.runtimeName}`;
    dbManager.cloneFromPreparedSource = async () => ({ password: 'disposable' });
    dbManager.connectionUrl = (dbName) => `postgres://fixture@db/${dbName}`;
    fixtures.ensureFullAdminIdentity = async () => ({ id: fixtures.FULL_ADMIN_PROFILE, persona: 'full_admin', path: '/#admin/users' });
    fixtures.ensureHostedAppFixture = async () => ({ id: fixtures.HOSTED_APP_PROFILE, persona: 'member', path: '/#' });
    fixtures.canInstallInvitedFixtures = async () => false;
    fixtures.ensureInvitedFixtures = async () => [];
    demoStates.inspectDemoStates = async () => [];
    global.fetch = async () => ({ ok: true, status: 200, text: async () => 'ok' });
    const reads = [];
    environment.seedReports.read = async (_config, _pair, _clones, side) => {
      reads.push(side);
      return side === 'base'
        ? { version: 1, settled: true, outcomes: [{ name: 'seedA', outcome: 'skipped', reason: 'no row x' }] }
        : null;
    };
    const deployment = await environment.resetPair({
      selfAppSlug: slug,
      appRuntime: 'kubernetes',
      kubernetes: { captureImage: `capture@sha256:${'c'.repeat(64)}`, appDomain: 'apps.example.invalid', platformDomain: 'example.invalid' },
    }, pair, { onProgress: (event) => stages.push(event.stage) });
    assert.ok(!deployed.some((spec) => (spec.command || []).includes('scripts/shots-before-seeds.js')),
      'no seed runner is deployed');
    assert.ok(stages.includes('seed_before_copy_same') && !stages.includes('seed_before_copy'),
      'the skipped step has its own stage name in the run\'s timings');
    assert.equal(deployment.beforeSeeds.ran, true, 'the before copy holds the seeds: its boot ran them');
    assert.deepEqual(deployment.beforeSeeds.leftOut, []);
    assert.equal(deployment.beforeSeeds.same, true);
    assert.deepEqual(deployment.beforeSeeds.outcomes, [{ name: 'seedA', outcome: 'skipped', reason: 'no row x' }],
      'the base boot\'s own report says which seeds wrote nothing there');
    assert.ok(reads.includes('base'));
  } finally {
    environment.seedReports.read = original.readReport;
    runtime.remove = original.remove;
    runtime.deploy = original.deploy;
    runtime.appOrigin = original.appOrigin;
    dbManager.cloneFromPreparedSource = original.clone;
    dbManager.connectionUrl = original.connectionUrl;
    fixtures.ensureFullAdminIdentity = original.fullAdmin;
    fixtures.ensureHostedAppFixture = original.hostedApp;
    fixtures.canInstallInvitedFixtures = original.invitedCan;
    fixtures.ensureInvitedFixtures = original.invited;
    demoStates.inspectDemoStates = original.inspectDemo;
    global.fetch = original.fetch;
  }
});

test('the base copy stands in only once its boot says every seed finished; otherwise the runner runs', async () => {
  const original = environment.seedReports.read;
  const pair = { runId: '9'.repeat(32) };
  const answer = (reports) => {
    let i = 0;
    environment.seedReports.read = async () => reports[Math.min(i++, reports.length - 1)];
  };
  try {
    answer([{ version: 1, outcomes: [], settled: false }, { version: 1, outcomes: [], settled: true }]);
    assert.deepEqual(await environment.settledBaseSeeds({}, pair, {}, { settleMs: 1_000, pollMs: 1 }),
      { ran: true, applied: [], leftOut: [], same: true }, 'waits for the background seeds');
    answer([{ version: 1, outcomes: [], settled: false }]);
    assert.equal(await environment.settledBaseSeeds({}, pair, {}, { settleMs: 20, pollMs: 5 }), null,
      'a boot still seeding past the wait hands over to the runner');
    answer([{ version: 1, outcomes: [] }]);
    assert.equal(await environment.settledBaseSeeds({}, pair, {}, { settleMs: 20, pollMs: 5 }), null,
      'a base revision that does not say whether it settled hands over to the runner');
    answer([null]);
    assert.equal(await environment.settledBaseSeeds({}, pair, {}, { settleMs: 20, pollMs: 5 }), null,
      'a missing or unreadable report hands over to the runner');
    answer([{ version: 1, settled: true, outcomes: [{ name: 'seedFlaky', outcome: 'failed', reason: 'deadlock' }] }]);
    assert.equal(await environment.settledBaseSeeds({}, pair, {}, { settleMs: 20, pollMs: 5 }), null,
      'a seed that failed on the base boot gets the runner\'s second try');
    answer([{ version: 1, settled: true, outcomes: [{ name: 'x', outcome: 'exploded' }] }]);
    assert.equal(await environment.settledBaseSeeds({}, pair, {}, { settleMs: 20, pollMs: 5 }), null);
  } finally {
    environment.seedReports.read = original;
  }
});

test('seed inputs match only when every differing path is one no seed reads', async () => {
  const fsSync = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'seed-inputs-'));
  const repo = (name, files) => {
    const dir = path.join(root, name);
    for (const [file, text] of Object.entries(files)) {
      fsSync.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fsSync.writeFileSync(path.join(dir, file), text);
    }
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'add', '-A']);
    return dir;
  };
  const common = { 'src/db/migrate.js': 'seeds', 'dapp.json': '{}', 'frontend/locales/en/a.json': '{}' };
  try {
    const base = repo('base', { ...common, 'frontend/src/a.tsx': 'a', 'tests/a.test.js': 'a', 'docs/x.md': 'x' });
    const ui = repo('ui', { ...common, 'frontend/src/a.tsx': 'b', 'public/css/app.css': 'c', 'tests/b.test.js': 'b', 'AGENTS.md': 'y' });
    assert.equal(await environment.seedInputsMatch(base, ui), true, 'a UI, test and docs change cannot change a seed');
    for (const [label, files] of [
      ['server code', { 'src/db/migrate.js': 'other seeds' }],
      ['the manifest', { 'dapp.json': '{"topics":[]}' }],
      ['a catalog', { 'frontend/locales/en/a.json': '{"x":1}' }],
      ['a new script', { 'scripts/new.js': 'x' }],
      ['a nested markdown file', { 'src/prompts/guide.md': 'x' }],
    ]) {
      const head = repo(`head-${label.replace(/\W/g, '')}`, { ...common, 'frontend/src/a.tsx': 'a', ...files });
      assert.equal(await environment.seedInputsMatch(base, head), false, `${label} may change what a seed writes`);
    }
    const removed = repo('removed', { 'src/db/migrate.js': 'seeds', 'frontend/locales/en/a.json': '{}' });
    assert.equal(await environment.seedInputsMatch(base, removed), false, 'a deleted seed input counts too');
    assert.equal(await environment.seedInputsMatch(base, path.join(root, 'missing')), false,
      'an unreadable checkout runs the seeds');
  } finally {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
  for (const inert of ['frontend/src/x.tsx', 'frontend/@/components/ui/button.tsx', 'public/js/app.js', 'public/css/app.css',
    'tests/x.test.js', 'docs/a.md', '.agents/skills/x/SKILL.md', 'README.md']) {
    assert.match(inert, environment.SEED_INERT_PATH, inert);
  }
  for (const live of ['src/db/migrate.js', 'scripts/shots-before-seeds.js', 'frontend/locales/en/a.json', 'dapp.json',
    'package.json', 'public/index.html', 'public/brand/x.png', 'src/prompts/design-guidance.md']) {
    assert.doesNotMatch(live, environment.SEED_INERT_PATH, live);
  }
});

test('a seed runner that says its seeds failed ends the wait at once, and is removed', async () => {
  const original = {
    remove: runtime.remove, deploy: runtime.deploy, appOrigin: runtime.appOrigin,
    clone: dbManager.cloneFromPreparedSource, connectionUrl: dbManager.connectionUrl,
    fullAdmin: fixtures.ensureFullAdminIdentity, hostedApp: fixtures.ensureHostedAppFixture,
    invitedCan: fixtures.canInstallInvitedFixtures, invited: fixtures.ensureInvitedFixtures,
    newcomerCan: fixtures.canInstallNewcomerFixtures, newcomer: fixtures.ensureNewcomerFixtures,
    inspectDemo: demoStates.inspectDemoStates, fetch: global.fetch,
  };
  const runId = '7'.repeat(32);
  const slug = 'usernode-2d5619';
  const pair = {
    app: { slug }, runId, sessionId: 47,
    preparedSource: { fingerprint: 'source-fingerprint' },
    sides: Object.fromEntries(['base', 'head'].map((side) => [side, {
      dbName: dbManager.shotsDbName(slug, runId, side), runtimeName: `shots-${side}`,
      sha: side === 'base' ? 'a'.repeat(40) : 'b'.repeat(40),
      imageRef: `image-${side}`, imageDigest: `digest-${side}`, env: {},
      ...(side === 'head' ? { hasBeforeSeedRunner: true } : {}),
    }])),
  };
  const removed = [];
  let resultReads = 0;
  try {
    runtime.remove = async (_config, ref) => { removed.push(ref.runtimeName); };
    runtime.deploy = async (_config, spec) => ({ runtimeName: spec.runtimeName });
    runtime.appOrigin = (_config, deployment) => `http://${deployment.runtimeName}`;
    dbManager.cloneFromPreparedSource = async () => ({ password: 'disposable' });
    dbManager.connectionUrl = (dbName) => `postgres://fixture@db/${dbName}`;
    fixtures.ensureFullAdminIdentity = async () => ({ id: fixtures.FULL_ADMIN_PROFILE, persona: 'full_admin', path: '/#admin/users' });
    fixtures.ensureHostedAppFixture = async () => ({ id: fixtures.HOSTED_APP_PROFILE, persona: 'member', path: '/#' });
    fixtures.canInstallInvitedFixtures = async () => false;
    fixtures.ensureInvitedFixtures = async () => [];
    // #4105: a newcomer install that fails leaves them out, never fails the reset.
    fixtures.canInstallNewcomerFixtures = async () => true;
    fixtures.ensureNewcomerFixtures = async () => { throw new Error('newcomer insert failed'); };
    demoStates.inspectDemoStates = async () => [];
    global.fetch = async (url) => {
      if (String(url).endsWith('/result')) resultReads += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: 1, failed: true }) };
    };
    const started = Date.now();
    const deployment = await environment.resetPair({
      selfAppSlug: slug,
      appRuntime: 'kubernetes',
      kubernetes: { captureImage: `capture@sha256:${'c'.repeat(64)}`, appDomain: 'apps.example.invalid', platformDomain: 'example.invalid' },
    }, pair);
    assert.deepEqual(deployment.beforeSeeds, { ran: false, reason: 'failed' });
    assert.ok(!deployment.availableFixtures.some((fixture) => /^newcomer/.test(fixture.persona)));
    assert.equal(resultReads, 1, 'one read of /result, not a poll until the deadline');
    assert.ok(Date.now() - started < 5_000, 'the reset does not wait out SEEDS_TIMEOUT_MS');
    assert.ok(removed.includes(`${pair.sides.head.runtimeName}-seeds`), 'the runner is removed');
    assert.equal(pair.seedsDeployment, null);
  } finally {
    runtime.remove = original.remove;
    runtime.deploy = original.deploy;
    runtime.appOrigin = original.appOrigin;
    dbManager.cloneFromPreparedSource = original.clone;
    dbManager.connectionUrl = original.connectionUrl;
    fixtures.ensureFullAdminIdentity = original.fullAdmin;
    fixtures.ensureHostedAppFixture = original.hostedApp;
    fixtures.canInstallInvitedFixtures = original.invitedCan;
    fixtures.ensureInvitedFixtures = original.invited;
    fixtures.canInstallNewcomerFixtures = original.newcomerCan;
    fixtures.ensureNewcomerFixtures = original.newcomer;
    demoStates.inspectDemoStates = original.inspectDemo;
    global.fetch = original.fetch;
  }
});

test('a child app\'s reset never runs the before-copy seed runner', async () => {
  const original = {
    remove: runtime.remove, deploy: runtime.deploy, appOrigin: runtime.appOrigin,
    clone: dbManager.cloneFromPreparedSource, connectionUrl: dbManager.connectionUrl,
  };
  const runId = '6'.repeat(32);
  const slug = 'family-chores';
  const pair = {
    app: { slug }, runId, sessionId: 46,
    preparedSource: { fingerprint: 'source-fingerprint' },
    sides: Object.fromEntries(['base', 'head'].map((side) => [side, {
      dbName: dbManager.shotsDbName(slug, runId, side), runtimeName: `shots-${side}`,
      sha: side === 'base' ? 'a'.repeat(40) : 'b'.repeat(40),
      imageRef: `image-${side}`, imageDigest: `digest-${side}`, env: { USERNODE_ENV: 'staging' },
      hasBeforeSeedRunner: true,
    }])),
  };
  const commands = [];
  try {
    runtime.remove = async () => {};
    runtime.deploy = async (_config, spec) => { commands.push(spec.command || []); return { runtimeName: spec.runtimeName }; };
    runtime.appOrigin = (_config, deployment) => `http://${deployment.runtimeName}`;
    dbManager.cloneFromPreparedSource = async () => ({ password: 'disposable' });
    dbManager.connectionUrl = (dbName) => `postgres://fixture@db/${dbName}`;
    const deployment = await environment.resetPair({ selfAppSlug: 'usernode-2d5619', appRuntime: 'kubernetes' }, pair);
    assert.ok(!commands.some((command) => command.includes('scripts/shots-before-seeds.js')),
      'a child app has no shared seed step to run');
    assert.equal(deployment.beforeSeeds, null);
  } finally {
    runtime.remove = original.remove;
    runtime.deploy = original.deploy;
    runtime.appOrigin = original.appOrigin;
    dbManager.cloneFromPreparedSource = original.clone;
    dbManager.connectionUrl = original.connectionUrl;
  }
});

test('#7172: a seed result may carry outcomes, and an unreadable one is refused', () => {
  const base = { version: 1, applied: ['seedA'], leftOut: [] };
  assert.deepEqual(environment.validSeedsResult(base), { ran: true, applied: ['seedA'], leftOut: [] },
    'an older head image without outcomes still validates');
  const outcomes = [{ name: 'seedA', outcome: 'skipped', reason: 'no project staging-demo-pin-1' }];
  assert.deepEqual(environment.validSeedsResult({ ...base, outcomes }).outcomes, outcomes);
  assert.equal(environment.validSeedsResult({ ...base, outcomes: [{ name: 'seedA', outcome: 'exploded', reason: 'x' }] }), null);
  assert.equal(environment.validSeedsResult({ ...base, outcomes: [{ name: 'x', outcome: 'skipped', reason: 'x' }] }), null,
    'a seed name must be a real one');
  assert.equal(environment.validSeedOutcomes([{ name: 'seedA', outcome: 'wrote' }]), null,
    'a seed that wrote is not a note');
});
