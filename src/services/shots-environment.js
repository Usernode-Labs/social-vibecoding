'use strict';

// #2380 — exact-revision, internal-only base/head environments for visual
// shots. Both databases are recreated from one immutable redacted source
// before exploration and before each clean replay pass. No caller receives a
// public hostname and the app is not told which side it is rendering.

const fs = require('fs/promises');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const applicationRuntime = require('./application-runtime');
const appManifest = require('./app-manifest');
const appSecrets = require('./app-secrets');
const dbManager = require('./db-manager');
const docker = require('./docker');
const github = require('./github');
const log = require('./logger');
const pendingSecrets = require('./pending-secrets');
const stagingEnv = require('./staging-env');
const shotsFixtures = require('./shots-fixtures');
const shotsDemoStates = require('./shots-demo-states');
const { getPool } = require('../db/pool');
const repoRef = require('./repo-ref');
const { Client } = require('pg');

const IMAGE_RECIPE = 'v1';
const SHOTS_LABEL = 'social.usernode.io/shots-run';
const SHOTS_SIDE_LABEL = 'social.usernode.io/shots-side';
// Earlier recovery marked cleanup complete without removing hosted fixtures.
const RESOURCE_CLEANUP_VERSION = 2;

class ShotsEnvironmentError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'ShotsEnvironmentError';
    this.code = code;
    this.detail = detail;
  }
}

// Promise.all rejects before sibling work settles. That is unsafe for source
// checkouts, image builds, database clones, and deploys because cleanup could
// remove a directory or template while the sibling still uses it.
async function allSettledValues(tasks) {
  const results = await Promise.allSettled(tasks);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((result) => result.value);
}

function exactSha(value, label = 'revision') {
  const sha = String(value || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new ShotsEnvironmentError('invalid_shots_revision', `${label} must be an exact 40-character commit SHA.`);
  }
  return sha;
}

function repoParts(repoUrl) {
  const ref = repoRef.ownerRepo(repoUrl);
  if (!ref) throw new ShotsEnvironmentError('invalid_shots_repository', 'Before/after shots need a repository.');
  return ref;
}

function runtimeName(runId, side, kind = 'docker') {
  if (!/^[0-9a-f]{32}$/.test(String(runId || '')) || !['base', 'head'].includes(side)) {
    throw new ShotsEnvironmentError('invalid_shots_runtime', 'Shots runtime identity is invalid.');
  }
  const token = runId.slice(0, 16);
  return kind === 'kubernetes'
    ? `sv-shots-${token}-${side === 'base' ? 'b' : 'h'}`
    : `usernode-shots-${token}-${side}`;
}

// The name a run's runtime had before the rename, when shots were "visual
// evidence". Recovery removes it too, for a run the previous release started.
function legacyRuntimeName(runId, side, kind = 'docker') {
  return runtimeName(runId, side, kind).replace(/^(sv|usernode)-shots-/, '$1-evidence-');
}

function dockerImageName(app, sha) {
  const appId = Number(app?.id);
  if (!Number.isInteger(appId) || appId <= 0) throw new ShotsEnvironmentError('invalid_shots_app', 'Shots app id is invalid.');
  return `usernode-shots-${appId}:${exactSha(sha).slice(0, 16)}-${IMAGE_RECIPE}`;
}

function shotsCapacityEnv(config, app) {
  return app?.slug === config?.selfAppSlug ? { MAX_APPS: '0' } : {};
}

// Phone sign-in on Homeroom's own pair. The copies run the platform image,
// whose NODE_ENV is 'production', so PHONE_TEST_CODE is refused there and a
// change to the Join sheet's phone step could not be shot ("Phone sign-in is
// not offered on these copies"). Each run gets its own random six-digit
// code, the same on both sides, as SHOTS_PHONE_TEST_CODE: the fictional
// test numbers (+1, any area code, 555 0100 to 0199) sign in with it and no
// text is sent. A copy honours it only because it runs as
// USERNODE_ENV=staging (config.js shotsPhoneTestCodeFrom); production and an
// ordinary staging preview are never given it. A child app has no phone
// sign-in, so its pair gets nothing.
const PHONE_TEST_CODE_RE = /^[0-9]{6}$/;

function newPhoneTestCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function shotsPhoneSignInEnv(config, app, code) {
  return app?.slug === config?.selfAppSlug && PHONE_TEST_CODE_RE.test(String(code || ''))
    ? { SHOTS_PHONE_TEST_CODE: code } : {};
}

// The pair's code: made on its first reset and kept for every later one, so
// both sides and every pass agree. Null for a child app.
function pairPhoneTestCode(config, pair) {
  if (pair?.app?.slug !== config?.selfAppSlug) return null;
  if (!PHONE_TEST_CODE_RE.test(String(pair.phoneTestCode || ''))) pair.phoneTestCode = newPhoneTestCode();
  return pair.phoneTestCode;
}

function hostedFixtureApp(runId) {
  return {
    id: shotsFixtures.HOSTED_APP_ID,
    slug: shotsFixtures.hostedAppSlug(runId),
    name: 'Homeroom shots app',
  };
}

function hostedFixtureRefs(config, runId) {
  const app = hostedFixtureApp(runId);
  return [app, { ...app, slug: app.slug.replace(/^homeroom-shots-/, 'homeroom-evidence-') }]
    .map((fixture) => applicationRuntime.productionRef(config, fixture));
}

async function removeRuntime(config, ref, options) {
  const result = await applicationRuntime.remove(config, ref, options);
  // The Docker adapter reports a surviving container instead of rejecting.
  if (result?.removed === false) {
    throw new ShotsEnvironmentError('shots_cleanup_incomplete', result.error || 'Shots runtime is still present.');
  }
  return result;
}

async function hostedFixtureImageRef(config) {
  if (applicationRuntime.mode(config) === 'kubernetes') {
    const imageRef = config?.kubernetes?.captureImage;
    if (!imageRef?.includes('@sha256:')) {
      throw new ShotsEnvironmentError(
        'missing_shots_fixture_image',
        'The hosted-app shots fixture requires the immutable capture image.'
      );
    }
    return imageRef;
  }
  const visuals = require('./visuals');
  await visuals.ensureCaptureImage();
  return visuals.CAPTURE_IMAGE;
}

async function ensureHostedFixtureRuntime(config, pair, { onProgress = null } = {}) {
  const app = hostedFixtureApp(pair.runId);
  const ref = applicationRuntime.productionRef(config, app);
  pair.hostedFixtureRef = ref;
  if (pair.hostedFixtureDeployment
      && await applicationRuntime.probeHealth(config, ref, { timeoutMs: 3_000 })) {
    return pair.hostedFixtureDeployment;
  }
  if (pair.hostedFixtureDeployment) {
    await applicationRuntime.remove(config, ref).catch(() => {});
    pair.hostedFixtureDeployment = null;
  }
  onProgress?.({ stage: 'deploy_hosted_app_fixture' });
  const imageRef = await hostedFixtureImageRef(config);
  const imageDigest = await immutableImageDigest(config, imageRef);
  if (pair.hostedFixtureImageDigest && pair.hostedFixtureImageDigest !== imageDigest) {
    throw new ShotsEnvironmentError(
      'shots_fixture_mismatch',
      'The hosted-app shots fixture image changed during the run.'
    );
  }
  pair.hostedFixtureImageDigest = imageDigest;
  try {
    pair.hostedFixtureDeployment = await applicationRuntime.deploy(config, {
      app,
      environment: 'production',
      sessionId: pair.sessionId,
      imageRef,
      dockerName: ref.runtimeName,
      runtimeName: ref.runtimeName,
      internalOnly: false,
      command: ['node', '/app/shots-hosted-app-fixture.js'],
      env: { NODE_ENV: 'production', PORT: '3000' },
      port: 3000,
      memory: '256m',
      cpus: '0.5',
      labels: {
        [SHOTS_LABEL]: pair.runId,
        [SHOTS_SIDE_LABEL]: 'hosted-app',
      },
    });
    return pair.hostedFixtureDeployment;
  } catch (error) {
    await applicationRuntime.remove(config, ref).catch(() => {});
    throw error;
  }
}

async function git(args, options = {}) {
  return docker.execFileAsync('git', args, { timeout: options.timeout || 120_000, maxBuffer: 4 * 1024 * 1024 });
}

// A shallow clone from GitHub fails now and then for reasons that say
// nothing about the proposal: exit 128 on a reset connection or a GitHub
// 5xx. One failed attempt used to fail the whole run (two runs on
// 2026-09-30, both at 13:22 UTC). Retry a bounded number of times, with a
// pause that gives a brief outage room to pass.
const CLONE_ATTEMPTS = 3;
const CLONE_BACKOFF_MS = Object.freeze([2_000, 6_000]);

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// A step the platform runs for the copies, failed past its own retries:
// nothing in it is about the proposal. The kind rides on the error so the
// run's trace records it and the recovery sweep takes the run again once
// (shots-orchestrator.platformFault, shots-gc.retryPlatformFaults).
function platformFaultError(error, kind) {
  if (error && typeof error === 'object' && !error.shotsPlatformFault) error.shotsPlatformFault = kind;
  return error;
}

async function cloneWithRetry(cloneUrl, checkoutDir, {
  attempts = CLONE_ATTEMPTS, backoffMs = CLONE_BACKOFF_MS, wait = sleep, checkoutGit = git,
} = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      // Submodules stay in the clone even though checkoutExactRevision
      // updates them for the exact revision afterwards: that update is
      // best-effort (a pinned commit a depth-1 fetch cannot reach fails
      // it), and then this copy is the only one the build has.
      await checkoutGit(['clone', '--depth', '1', '--no-tags', '--recurse-submodules', '--shallow-submodules', cloneUrl, checkoutDir]);
      return;
    } catch (error) {
      lastError = error;
      // A partial clone leaves a directory `git clone` refuses to reuse.
      await fs.rm(checkoutDir, { recursive: true, force: true }).catch(() => {});
      if (attempt < attempts) {
        log.warn('shots', 'Shots checkout clone failed; retrying', {
          attempt, attempts, exitCode: error?.code ?? null,
        });
        await wait(backoffMs[Math.min(attempt - 1, backoffMs.length - 1)]);
      }
    }
  }
  throw platformFaultError(lastError, 'clone');
}

async function checkoutExactRevision({ app, session, sha, side, parentDir }) {
  const revision = exactSha(sha, `${side} SHA`);
  const { owner, repo } = repoParts(app.repo_url);
  const cloneUrl = await github.getCloneUrl(owner, repo);
  const checkoutDir = path.join(parentDir, side);
  const checkoutGit = require('./project-source').checkoutGit(app.repo_url, cloneUrl, git);
  await cloneWithRetry(cloneUrl, checkoutDir, { checkoutGit });

  const refs = [];
  // GitHub's pull ref first; a repository on Homeroom's git host has none,
  // and its commits are fetched by sha.
  if (side === 'head' && Number(session?.pr_number) > 0 && !repoRef.isHosted(app.repo_url)) {
    refs.push(`refs/pull/${Number(session.pr_number)}/head`);
  }
  refs.push(revision);
  let checkedOut = false;
  let lastError = null;
  try {
    await checkoutGit(['-C', checkoutDir, 'checkout', '--detach', revision], { timeout: 30_000 });
    checkedOut = true;
  } catch (err) { lastError = err; }
  for (const ref of refs) {
    if (checkedOut) break;
    try {
      await checkoutGit(['-C', checkoutDir, 'fetch', '--depth', '1', '--no-tags', 'origin', ref]);
      await checkoutGit(['-C', checkoutDir, 'checkout', '--detach', revision], { timeout: 30_000 });
      checkedOut = true;
    } catch (err) { lastError = err; }
  }
  if (!checkedOut) {
    throw new ShotsEnvironmentError('shots_revision_unreachable', `Could not check out the exact ${side} revision.`, lastError?.message || null);
  }
  await checkoutGit(['-C', checkoutDir, 'submodule', 'update', '--init', '--recursive', '--depth', '1']).catch(() => {});
  const { stdout } = await checkoutGit(['-C', checkoutDir, 'rev-parse', 'HEAD'], { timeout: 5_000 });
  const resolved = String(stdout || '').trim().toLowerCase();
  if (resolved !== revision) {
    throw new ShotsEnvironmentError('shots_revision_mismatch', `${side} checkout resolved to a different commit.`);
  }
  return { side, sha: revision, dir: checkoutDir };
}

async function resolvedStagingEnv(config, pool, session, app, checkoutDir) {
  const manifest = appManifest.read(checkoutDir);
  const stored = await appSecrets.getRawValues(pool, app.id, config.dataEncryptionKey);
  try {
    const held = await pendingSecrets.rawValuesForSession(pool, session.id, config.dataEncryptionKey);
    for (const [key, value] of Object.entries(held || {})) {
      if (!Object.prototype.hasOwnProperty.call(stored, key)) stored[key] = value;
    }
  } catch (err) {
    log.warn('shots', 'Pending proposal secrets unavailable for shots environment', {
      sessionId: session.id, error: err.message,
    });
  }
  const merged = appSecrets.mergeForDeploy(
    manifest, stored, appSecrets.platformDefaultsFromEnv(), { forStaging: true }
  );
  if (merged.missingRequired.length || merged.missingPrivateStagingDefault.length) {
    throw new ShotsEnvironmentError(
      'shots_missing_secrets',
      'The paired shots environment cannot start because its exact revision is missing staging-safe variables.',
      {
        missingRequired: merged.missingRequired,
        missingPrivateStagingDefault: merged.missingPrivateStagingDefault,
      }
    );
  }
  return { ...stagingEnv.platformStagingEnv(app, config), ...merged.env };
}

async function immutableImageDigest(config, imageRef) {
  return applicationRuntime.mode(config) === 'docker' ? docker.imageDigest(imageRef) : imageRef;
}

// `shared`: the build is the revision's, not the proposal's (the base
// side, a commit of main): on the BuildKit lane it carries no session, so
// every proposal on the same base, and warmBaseImage before them, names one
// and the same Job (kpack keeps its per-session Build). Two runs on one new base then build it once, and a Job warmBaseImage
// started is joined while it runs, or reused once it has finished. A
// joined Job that fails fails every build waiting on it, and its waiters
// delete it: the shared build is tried once more, as a build of its own,
// so a warm Job's bad luck never fails a run that would have built anyway.
async function buildRevision(config, {
  app, session, checkout, reuseImageRef = null, onProgress = null, shared = false,
}) {
  if (reuseImageRef && session.staging_commit_sha === checkout.sha) {
    const reusable = applicationRuntime.mode(config) !== 'docker' || await docker.imageExists(reuseImageRef);
    if (reusable) {
      return {
        imageRef: reuseImageRef,
        buildRef: session.staging_build_ref || null,
        imageDigest: await immutableImageDigest(config, reuseImageRef),
        reused: true,
      };
    }
  }

  const dockerImage = dockerImageName(app, checkout.sha);
  if (applicationRuntime.mode(config) === 'docker' && await docker.imageExists(dockerImage)) {
    return {
      imageRef: dockerImage, buildRef: null,
      imageDigest: await docker.imageDigest(dockerImage), reused: true,
    };
  }
  const params = {
    app,
    revision: checkout.sha,
    environment: 'staging',
    sessionId: session.id,
    shared,
    sourceDir: checkout.dir,
    dockerImage,
    onProgress,
  };
  let built;
  try {
    built = await applicationRuntime.build(config, params);
  } catch (err) {
    if (!shared || applicationRuntime.mode(config) !== 'kubernetes') throw err;
    log.warn('shots', 'Shared before-side build failed; building it once more', {
      appId: app.id, revision: checkout.sha, error: err?.message || String(err),
    });
    built = await applicationRuntime.build(config, params);
  }
  return {
    ...built,
    imageDigest: await immutableImageDigest(config, built.imageRef),
    reused: !!built.reused,
  };
}

// An image that names no USER runs as root, and the pod's runAsNonRoot
// refuses it before the process starts ("CreateContainerConfigError:
// container has runAsNonRoot and image will run as root"). App Dockerfiles the
// platform writes have declared USER 1000:1000 since #2302, but a proposal's
// BASE side is rebuilt from the commit the proposal started from, which can
// predate an app's own fix; the proposal is sometimes that fix ("... and fix
// Dockerfile", 2026-09-30). The shots copies are disposable, so in exactly
// that case run the image as the conventional app user and take the shots,
// instead of failing the run over a before-side the app has already fixed.
// Every other image keeps its own user.
const ROOT_IMAGE_REJECTION = /runAsNonRoot and image will run as root/;
const SHOTS_FALLBACK_UID = 1000;

// The before side's image, started while the proposal's own preview is
// built (services/staging.js), so the shots that follow find it made. The
// base is a commit of main that no preview builds, and its first shots run
// used to build it while the copies waited: 60 s at the median and up to
// three minutes on the platform (shot_runs, 8-9 Dec 2026), on about a third
// of its runs. Only for a proposal that declared visible changes, on the
// BuildKit lane, and never waited on: the Job is named as the shots' own
// base build names it (buildRevision `shared`), which joins it or reuses
// its image. Anything that goes wrong only means the shots build it, as
// before.
async function warmBaseImage(config, { app, session }) {
  if (applicationRuntime.mode(config) !== 'kubernetes') return { skipped: 'runtime' };
  const intent = session?.shots_detail?.intent;
  if (!intent || intent.impact === 'none') return { skipped: 'no_declaration' };
  const sha = String(session.handoff_base_sha || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) return { skipped: 'no_base' };
  const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), `usernode-shots-warm-${session.id}-`));
  try {
    const checkout = await checkoutExactRevision({ app, session, sha, side: 'base', parentDir });
    return await applicationRuntime.build(config, {
      app, revision: checkout.sha, environment: 'staging', sessionId: session.id, sourceDir: checkout.dir,
      detach: true, shared: true,
    });
  } finally {
    await fs.rm(parentDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function deployShotsRuntime(config, params, deploy = applicationRuntime.deploy) {
  try {
    return await deploy(config, params);
  } catch (error) {
    const text = [error?.message, error?.terminalPodDetails, error?.containerLogs]
      .filter(Boolean).join('\n');
    if (params.runAsUser != null || !ROOT_IMAGE_REJECTION.test(text)) throw error;
    log.warn('shots', 'Shots runtime image runs as root; starting it as the conventional app user', {
      runtimeName: params.runtimeName || null, uid: SHOTS_FALLBACK_UID,
    });
    return deploy(config, { ...params, runAsUser: SHOTS_FALLBACK_UID });
  }
}

// Paths no staging seed reads, at run time or through the image the seeds run
// from: the shell's UI source (built into public/index.html and the bundle,
// which no seed opens), its stylesheets and classic scripts, the tests, and
// prose for people and agents. A path outside these may reach a seed:
// everything under src/ and scripts/, frontend/locales (the server reads the
// catalogs), dapp.json (seedSelfApp writes the manifest), the packages.
const SEED_INERT_PATH = /^(?:frontend\/src\/|frontend\/@\/|public\/css\/|public\/js\/|tests\/|docs\/|\.agents\/|\.claude\/|\.github\/|[^/]+\.md$)/;

async function trackedBlobs(dir) {
  const { stdout } = await git(['-C', dir, 'ls-files', '-s', '-z'], { timeout: 30_000 });
  const blobs = new Map();
  for (const entry of String(stdout || '').split('\0')) {
    if (!entry) continue;
    // "<mode> <object> <stage>\t<path>"
    const tab = entry.indexOf('\t');
    if (tab < 0) throw new Error('unreadable ls-files entry');
    blobs.set(entry.slice(tab + 1), entry.slice(0, tab));
  }
  return blobs;
}

/**
 * Whether the head checkout's staging seeds are exactly the base's: every
 * tracked file outside SEED_INERT_PATH has the same mode and content on both
 * sides. The base copy's own boot has then already run these very seeds, so
 * running them again from the head image (applyChangeSeedsToBefore) writes
 * nothing the after copy's boot did not. Anything unreadable answers false,
 * and the seeds run as before.
 */
async function seedInputsMatch(baseDir, headDir) {
  try {
    const [base, head] = await Promise.all([trackedBlobs(baseDir), trackedBlobs(headDir)]);
    if (!base.size || !head.size) return false;
    for (const [file, blob] of head) {
      if (base.get(file) !== blob && !SEED_INERT_PATH.test(file)) return false;
    }
    for (const file of base.keys()) {
      if (!head.has(file) && !SEED_INERT_PATH.test(file)) return false;
    }
    return true;
  } catch (error) {
    log.warn('shots', 'Could not compare the revisions\' seed inputs; the before-copy seeds will run', {
      error: error?.message || String(error),
    });
    return false;
  }
}

// `images`: both sides' images a previous attempt of the same run already
// built (the shots machine's checkpoint), taken as they are; `onImages`
// hears them once built, before anything else is done with them.
async function preparePair(config, {
  pool = getPool(config), run, session, app, onProgress = null, images = null, onImages = null, lean = false,
}) {
  if (!run?.id) throw new ShotsEnvironmentError('invalid_shots_run', 'Shots run is required.');
  const baseSha = exactSha(run.base_sha || run.baseSha, 'base SHA');
  const headSha = exactSha(run.head_sha || run.headSha, 'head SHA');
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `usernode-shots-${run.id.slice(0, 8)}-`));
  let prepared = null;
  const stage = (name) => {
    if (typeof onProgress === 'function') onProgress({ stage: name });
  };
  try {
    stage('checkout_revisions');
    const [baseCheckout, headCheckout] = await allSettledValues([
      checkoutExactRevision({ app, session, sha: baseSha, side: 'base', parentDir: rootDir }),
      checkoutExactRevision({ app, session, sha: headSha, side: 'head', parentDir: rootDir }),
    ]);
    // A new-framework app has no image and no database to clone: each side
    // is its commit's release (framework2-platform/shots.js).
    if (Number(app.framework) === 2) {
      stage('build_revisions');
      const tables = require('../framework2-platform/shots');
      const sides = await tables.prepare(config, pool, {
        app, session, runId: run.id, shas: { base: baseSha, head: headSha },
      });
      return {
        runId: run.id, sessionId: session.id, app, rootDir, pool, tables: true,
        // Both sides start empty.
        fixtureFingerprint: crypto.createHash('sha256').update('framework2:empty').digest('hex'),
        sides: {
          base: { sha: baseSha, checkout: baseCheckout.dir, runtimeName: runtimeName(run.id, 'base', 'kubernetes'), ...sides.base },
          head: { sha: headSha, checkout: headCheckout.dir, runtimeName: runtimeName(run.id, 'head', 'kubernetes'), ...sides.head },
        },
        deployments: null,
      };
    }
    // Both revisions boot a platform pair from empty databases their own
    // code fills; a revision from before that cannot (platform-preview-data-policy.js).
    const previewPolicy = require('./platform-preview-data-policy');
    if (previewPolicy.sourceIdentity(dbManager.appDbName(app.slug))
        && ![baseCheckout, headCheckout].every((checkout) => previewPolicy.startsEmpty(checkout.dir))) {
      throw new ShotsEnvironmentError('shots_preview_needs_update', previewPolicy.NEEDS_UPDATE);
    }
    stage('resolve_staging_env');
    const [baseEnv, headEnv] = await allSettledValues([
      resolvedStagingEnv(config, pool, session, app, baseCheckout.dir),
      resolvedStagingEnv(config, pool, session, app, headCheckout.dir),
    ]);
    stage('prepare_fixture');
    const source = await dbManager.prepareStagingCloneSource(
      dbManager.appDbName(app.slug), { sourceId: run.id }
    ).catch((error) => { throw platformFaultError(error, 'database'); });
    prepared = source;
    stage('build_revisions');
    const [baseImage, headImage] = images?.base && images?.head ? [images.base, images.head]
      : await allSettledValues([
        buildRevision(config, { app, session, checkout: baseCheckout, onProgress, shared: true }),
        buildRevision(config, {
          app, session, checkout: headCheckout,
          reuseImageRef: session.staging_image_ref || null, onProgress,
        }),
      ]);
    if (typeof onImages === 'function') await onImages({ base: baseImage, head: headImage });
    // The head checkout is removed before a later reset, so record here
    // whether this revision can run its seeds against the before copy, and
    // whether its seeds can differ from the ones the base copy's boot runs.
    const hasBeforeSeedRunner = await fs.access(
      path.join(headCheckout.dir, 'scripts/shots-before-seeds.js')
    ).then(() => true, () => false);
    const seedsAsBase = hasBeforeSeedRunner
      && stagingEnv.envFingerprint(baseEnv) === stagingEnv.envFingerprint(headEnv)
      && await seedInputsMatch(baseCheckout.dir, headCheckout.dir);
    const kind = applicationRuntime.mode(config);
    return {
      runId: run.id,
      sessionId: session.id,
      app,
      rootDir,
      preparedSource: source,
      fixtureFingerprint: source.fingerprint,
      fixtureProfileSet: false,
      fixtureProfile: null,
      availableFixtures: [],
      hostedFixtureRef: null,
      hostedFixtureDeployment: null,
      hostedFixtureImageDigest: null,
      // #7795 (services/shots-fixed-copies.js): a run of read-only fixed
      // shots leaves out the fixtures none of its changes can use.
      lean: lean === true,
      sides: {
        base: {
          sha: baseSha, checkout: baseCheckout.dir, env: baseEnv,
          dbName: dbManager.shotsDbName(app.slug, run.id, 'base'),
          runtimeName: runtimeName(run.id, 'base', kind), ...baseImage,
        },
        head: {
          sha: headSha, checkout: headCheckout.dir, env: headEnv,
          dbName: dbManager.shotsDbName(app.slug, run.id, 'head'),
          runtimeName: runtimeName(run.id, 'head', kind), ...headImage,
          hasBeforeSeedRunner,
          seedsAsBase,
        },
      },
      deployments: null,
    };
  } catch (err) {
    if (prepared) await dbManager.releasePreparedCloneSource(prepared).catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function runtimeRef(config, pair, side) {
  if (side === 'seeds') {
    return {
      runtimeKind: applicationRuntime.mode(config),
      runtimeName: pair.seedsDeployment.runtimeName,
    };
  }
  return { runtimeKind: applicationRuntime.mode(config), runtimeName: pair.sides[side].runtimeName };
}

async function stopPair(config, pair, { strict = false } = {}) {
  const refs = ['base', 'head'].map((side) => runtimeRef(config, pair, side));
  if (pair.seedsDeployment) refs.push(runtimeRef(config, pair, 'seeds'));
  const results = await Promise.allSettled(refs.map((ref) => removeRuntime(
    config, ref, { stopTimeoutSec: docker.STAGING_STOP_GRACE_SEC }
  )));
  const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
  for (const err of errors) {
    log.warn('shots', 'Shots runtime cleanup failed', {
      runId: pair.runId, error: err.message,
    });
  }
  pair.deployments = null;
  pair.seedsDeployment = null;
  if (strict && errors.length) {
    throw new ShotsEnvironmentError(
      'shots_runtime_reset_failed',
      'The previous before and after builds could not be stopped cleanly.',
      errors.map((err) => err.message).slice(0, 4)
    );
  }
  return { stopped: errors.length === 0, errors };
}

// How long the change's own seeds may run against the before copy. Past it,
// what was written stays and the run carries on.
const SEEDS_TIMEOUT_MS = 180_000;
const SEEDS_MAX_ENTRIES = 300;
const SEEDS_NAME_RE = /^[A-Za-z][A-Za-z0-9]{2,79}$/;

// A seed name and why it could not be written: `schema` (a table, column or
// constraint the before copy lacks) or `media` (a file only the after copy
// holds). Anything else is unreadable, and the run says nothing was applied.
const SEED_OUTCOMES = new Set(['wrote', 'nothing', 'skipped', 'failed']);
const REASON_MAX = 200;

// #7172: the seeds' own report (staging-seed-outcome.js) when a copy carries
// one. `null` for an older head image, an unreadable row, or a copy whose
// schema has no platform_settings at all.
function validSeedOutcomes(value) {
  const list = Array.isArray(value) ? value : value?.outcomes;
  if (!Array.isArray(list)) return null;
  if (list.length > SEEDS_MAX_ENTRIES) return null;
  const outcomes = [];
  for (const entry of list) {
    if (!entry || !SEEDS_NAME_RE.test(String(entry.name || ''))) return null;
    if (!SEED_OUTCOMES.has(entry.outcome)) return null;
    if (entry.reason != null && typeof entry.reason !== 'string') return null;
    if (entry.outcome === 'wrote') continue;
    outcomes.push({
      name: entry.name,
      outcome: entry.outcome,
      reason: typeof entry.reason === 'string' ? entry.reason.slice(0, REASON_MAX) : null,
    });
  }
  return outcomes.length ? { outcomes } : null;
}

function validSeedsResult(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.applied) || !Array.isArray(value.leftOut)) return null;
  if (value.applied.length + value.leftOut.length > SEEDS_MAX_ENTRIES) return null;
  if (!value.applied.every((name) => typeof name === 'string' && SEEDS_NAME_RE.test(name))) return null;
  const leftOut = [];
  for (const entry of value.leftOut) {
    if (!entry || !SEEDS_NAME_RE.test(String(entry.name || ''))) return null;
    if (!['schema', 'media'].includes(entry.why)) return null;
    leftOut.push({ name: entry.name, why: entry.why });
  }
  const outcomes = validSeedOutcomes(value.outcomes);
  if (value.outcomes != null && !outcomes) return null;
  return { ran: true, applied: value.applied, leftOut, ...(outcomes ? { outcomes: outcomes.outcomes } : {}) };
}

// A copy's own report of what its boot's staging seeds did, read from the
// copy's platform_settings once it has booted: the parsed row, or null when
// the copy has none (an older image, or an app with no such key) or it could
// not be read. Never throws.
async function readSeedReport(config, pair, cloneBySide, side) {
  const url = dbManager.connectionUrl(
    pair.sides[side].dbName, cloneBySide[side].password, { server: cloneBySide[side].server }
  );
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    query_timeout: 5_000,
    application_name: require('../db/connection-options').connectionName('shots-seeds-report'),
  });
  try {
    await client.connect();
    const { rows } = await client.query("SELECT value FROM platform_settings WHERE key = 'staging_seed_report'");
    if (!rows.length) return null;
    try { return JSON.parse(rows[0].value); } catch (_) { return null; }
  } catch (error) {
    log.warn('shots', 'Could not read a copy\'s staging seed report', {
      runId: pair.runId, side, error: error?.message || String(error),
    });
    return null;
  } finally {
    await client.end().catch(() => {});
  }
}
// Through this object so a test can answer for a copy's database.
const seedReports = { read: readSeedReport };

// The head copy's report, for the shots agent's notes on seeds that wrote
// nothing there.
async function readAfterSeeds(config, pair, cloneBySide) {
  const parsed = await seedReports.read(config, pair, cloneBySide, 'head');
  if (!parsed) return null;
  const valid = validSeedOutcomes(parsed);
  if (!valid) {
    log.warn('shots', 'The after copy answered an unreadable staging seed report', { runId: pair.runId });
    return null;
  }
  return { ran: true, ...valid };
}

// How long to wait for the base copy's boot to say its background seeds are
// done (the translations import, bounded at 10 s by its own timeout) before
// running the seed runner instead.
const BASE_SEEDS_SETTLE_MS = 30_000;
const BASE_SEEDS_POLL_MS = 1_000;

/**
 * The before copy's seeds when its boot already ran the very seeds the runner
 * would: the base copy's own report, once it says every seed (background ones
 * too) has finished. Null when the report is missing, unreadable, from a
 * revision that does not say whether it settled, or not settled in time: the
 * caller then runs the seed runner as before.
 */
async function settledBaseSeeds(config, pair, cloneBySide, {
  settleMs = BASE_SEEDS_SETTLE_MS, pollMs = BASE_SEEDS_POLL_MS,
} = {}) {
  const deadline = Date.now() + settleMs;
  for (;;) {
    const parsed = await seedReports.read(config, pair, cloneBySide, 'base');
    if (!parsed || parsed.version !== 1 || typeof parsed.settled !== 'boolean') return null;
    if (parsed.settled) {
      const listed = Array.isArray(parsed.outcomes) && parsed.outcomes.length;
      const outcomes = listed ? validSeedOutcomes(parsed) : { outcomes: [] };
      if (!outcomes) return null;
      // A seed that failed on the base boot may succeed on a second try, as
      // the runner would give it: hand over to the runner.
      if (outcomes.outcomes.some((entry) => entry.outcome === 'failed')) return null;
      return {
        ran: true, applied: [], leftOut: [], same: true,
        ...(outcomes.outcomes.length ? { outcomes: outcomes.outcomes } : {}),
      };
    }
    if (Date.now() + pollMs > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// `/result` is pending (202, "pending") until the runner has an answer. Docker
// reaches it as its own health probe does, from inside the container; on
// Kubernetes the platform reaches the service in the app namespace.
async function readSeedsResult(config, deployment) {
  if (applicationRuntime.mode(config) === 'docker') {
    const { stdout } = await docker.execFileAsync('docker', [
      'exec', deployment.runtimeName, 'wget', '-qO-', '--timeout=3',
      'http://127.0.0.1:3000/result',
    ], { timeout: 5_000 });
    return String(stdout || '').trim();
  }
  const origin = applicationRuntime.appOrigin(config, deployment);
  if (!origin) return '';
  const response = await fetch(`${origin}/result`, {
    signal: AbortSignal.timeout(5_000), redirect: 'error',
  });
  const text = await response.text();
  return response.status === 200 ? text.trim() : '';
}

// A label of what the change's seeds did on the before copy, so a replay
// reset whose outcome differs is a fixture mismatch rather than a quietly
// different pair.
function changeSeedsProfile(beforeSeeds) {
  const names = (beforeSeeds.leftOut || []).map((entry) => entry.name).sort();
  const digest = crypto.createHash('sha256')
    .update(`${beforeSeeds.ran}\n${names.join('\n')}`).digest('hex').slice(0, 12);
  return `change-seeds:${digest}`;
}

// Run the change's own staging seeds against the before copy, from the head
// image, so both sides hold the demo data the change adds when the before
// copy's schema can hold it. Never throws: a failure here leaves the run as
// it was and is only logged.
async function applyChangeSeedsToBefore(config, pair, cloneBySide) {
  if (!pair.sides.head.hasBeforeSeedRunner) return { ran: false, reason: 'no_runner' };
  const name = `${pair.sides.head.runtimeName}-seeds`;
  const beforeUrl = dbManager.connectionUrl(
    pair.sides.base.dbName, cloneBySide.base.password, { server: cloneBySide.base.server }
  );
  const previewPolicy = require('./platform-preview-data-policy');
  try {
    const deployed = await deployShotsRuntime(config, {
      app: pair.app,
      environment: 'staging',
      sessionId: pair.sessionId,
      imageRef: pair.sides.head.imageRef,
      dockerName: name,
      runtimeName: name,
      internalOnly: true,
      command: ['node', 'scripts/shots-before-seeds.js'],
      env: {
        ...pair.sides.head.env,
        DATABASE_URL: beforeUrl,
        SHOTS_SEED_SLUG: pair.app.slug,
        SHOTS_SEED_RUN_ID: pair.runId,
      },
      port: 3000,
      memory: docker.STAGING_MEMORY,
      cpus: docker.STAGING_CPUS,
      labels: {
        [SHOTS_LABEL]: pair.runId,
        [SHOTS_SIDE_LABEL]: 'seeds',
        'social.usernode.io/app-id': String(pair.app.id),
        ...previewPolicy.runtimeLabels(cloneBySide.base),
        [stagingEnv.LABEL_ENV_FP]: stagingEnv.envFingerprint({
          ...pair.sides.head.env, SHOTS_SEED_RUN_ID: pair.runId,
        }),
      },
    });
    pair.seedsDeployment = deployed;
    const deadline = Date.now() + SEEDS_TIMEOUT_MS;
    while (Date.now() < deadline) {
      let text = '';
      try { text = await readSeedsResult(config, deployed); } catch (_) { text = ''; }
      if (text.startsWith('{')) {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
        // The runner says its seeds could not run (their error is in its
        // own log): nothing more will come, so the wait ends here.
        if (parsed && parsed.version === 1 && parsed.failed === true) {
          log.warn('shots', 'The before-copy seed runner could not apply the seeds', { runId: pair.runId });
          return { ran: false, reason: 'failed' };
        }
        const value = validSeedsResult(parsed);
        if (value) return value;
        log.warn('shots', 'The before-copy seed runner answered an unreadable result', { runId: pair.runId });
        return { ran: false, reason: 'unreadable' };
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    log.warn('shots', 'The before-copy seed runner did not finish in time', { runId: pair.runId });
    return { ran: 'partial', leftOut: [] };
  } catch (error) {
    log.warn('shots', 'The before-copy seed runner could not run', {
      runId: pair.runId, error: error?.message || String(error),
    });
    return { ran: false, reason: 'unreadable' };
  } finally {
    if (pair.seedsDeployment) {
      await removeRuntime(config, runtimeRef(config, pair, 'seeds'), {
        stopTimeoutSec: docker.STAGING_STOP_GRACE_SEC,
      }).catch(() => {});
      pair.seedsDeployment = null;
    }
  }
}

// `guard`: asked before each clone and before the copies are deployed; it
// throws when the caller may no longer make them (its lease lost, or its
// release replaced: shots-orchestrator.buildCopies).
// `owns`: whether the caller still owns the copies. A failure removes what
// this reset made only while it does: the copies are named by the run, so a
// caller that lost them to another process would otherwise remove that
// process's copies (two owners of one run, across a release).
async function resetPair(config, pair, { onProgress = null, guard = null, owns = null } = {}) {
  if (pair?.tables) return startTablesPair(config, pair, { onProgress, guard, owns });
  if (!pair?.preparedSource || !pair?.sides) throw new ShotsEnvironmentError('invalid_shots_pair', 'Prepared shots pair is required.');
  await stopPair(config, pair, { strict: true });
  try {
    // Two real shots resets timed out while the clone passes ran together.
    // The ownership/redaction passes scan this app's large schema; serialize
    // them to reduce contention against the same immutable source.
    const clones = [];
    for (const side of ['base', 'head']) {
      // A clone drops a database of the same name first: asked before each,
      // so a caller that lost the copies never replaces its successor's.
      if (typeof guard === 'function') await guard(`clone_${side}`);
      onProgress?.({ stage: `clone_${side}` });
      const spec = pair.sides[side];
      const cloned = await dbManager.cloneFromPreparedSource(pair.preparedSource, spec.dbName, {
        onProgress: (phase) => onProgress?.({ stage: `clone_${side}_${phase}` }),
      }).catch((error) => { throw platformFaultError(error, 'database'); });
      clones.push([side, cloned]);
    }
    const cloneBySide = Object.fromEntries(clones);
    const phoneTestCode = pairPhoneTestCode(config, pair);
    if (typeof guard === 'function') await guard('deploy_pair');
    onProgress?.({ stage: 'deploy_pair' });
    const deployments = await allSettledValues(['base', 'head'].map(async (side) => {
      const spec = pair.sides[side];
      // A production clone can legitimately sit at the platform's app cap.
      // That makes ordinary create-dialog stories unreachable even though
      // the feature works for a member on a server with capacity. Disable
      // only this self-app limit inside disposable shots runtimes; neither
      // production nor an ordinary staging preview receives the override.
      // Phone sign-in's test numbers are the same kind of shots-only
      // override (shotsPhoneSignInEnv), and are left out of the fingerprint
      // label below: a six-digit value's digest is a million guesses away.
      const shotsEnv = shotsCapacityEnv(config, pair.app);
      const deployed = await deployShotsRuntime(config, {
        app: pair.app,
        environment: 'staging',
        sessionId: pair.sessionId,
        imageRef: spec.imageRef,
        dockerName: spec.runtimeName,
        runtimeName: spec.runtimeName,
        internalOnly: true,
        env: {
          DATABASE_URL: dbManager.connectionUrl(spec.dbName, cloneBySide[side].password, { server: cloneBySide[side].server }),
          ...spec.env,
          ...shotsEnv,
          ...shotsPhoneSignInEnv(config, pair.app, phoneTestCode),
        },
        port: 3000,
        memory: docker.STAGING_MEMORY,
        cpus: docker.STAGING_CPUS,
        labels: {
          [SHOTS_LABEL]: pair.runId,
          [SHOTS_SIDE_LABEL]: side,
          'social.usernode.io/app-id': String(pair.app.id),
          ...require('./platform-preview-data-policy').runtimeLabels(cloneBySide[side]),
          [stagingEnv.LABEL_ENV_FP]: stagingEnv.envFingerprint({ ...spec.env, ...shotsEnv }),
        },
      });
      return [side, deployed];
    }));
    pair.deployments = Object.fromEntries(deployments);
    // #7172: what the head copy's own seeds wrote, or why they wrote
    // nothing, read from that copy once it has booted.
    const afterSeeds = await readAfterSeeds(config, pair, cloneBySide);
    let fixtureProfile = null;
    let availableFixtures = [];
    let beforeSeeds = null;
    if (pair.app.slug === config.selfAppSlug) {
      // The change's own staging seeds, written into the before copy too. A
      // seed whose tables the before copy lacks is rolled back there and
      // named, so the shots agent can say why a claim was skipped.
      // The change cannot alter what the seeds write, and the base copy's
      // boot ran them: once its report says they all finished, that report
      // is the before copy's. Otherwise the runner writes them, as before.
      if (pair.sides.head.seedsAsBase) {
        onProgress?.({ stage: 'seed_before_copy_same' });
        beforeSeeds = await settledBaseSeeds(config, pair, cloneBySide);
      }
      if (!beforeSeeds) {
        onProgress?.({ stage: 'seed_before_copy' });
        beforeSeeds = await applyChangeSeedsToBefore(config, pair, cloneBySide);
      }
      pair.beforeSeeds = beforeSeeds;
      const fixtureProfiles = [changeSeedsProfile(beforeSeeds)];
      // One moment for every row written below, on both sides: read once
      // here, never by either side's own clock (shots-fixtures.pairMoment).
      const at = shotsFixtures.pairMoment();
      const fixtureInputs = Object.fromEntries(['base', 'head'].map((side) => [side, {
        databaseUrl: dbManager.connectionUrl(pair.sides[side].dbName, cloneBySide[side].password, { server: cloneBySide[side].server }),
        slug: pair.app.slug, runId: pair.runId, side, at,
      }]));
      onProgress?.({ stage: 'seed_shots_identities' });
      const admins = await allSettledValues(['base', 'head'].map((side) =>
        shotsFixtures.ensureFullAdminIdentity(fixtureInputs[side])));
      fixtureProfiles.push(shotsFixtures.FULL_ADMIN_PROFILE);
      availableFixtures.push(admins[0]);
      if (!pair.lean) {
        await ensureHostedFixtureRuntime(config, pair, { onProgress });
        onProgress?.({ stage: 'seed_hosted_app_fixture' });
        const hostedApps = await allSettledValues(['base', 'head'].map((side) =>
          shotsFixtures.ensureHostedAppFixture(fixtureInputs[side])));
        fixtureProfiles.push(`${shotsFixtures.HOSTED_APP_PROFILE}@${pair.hostedFixtureImageDigest}`);
        availableFixtures.push(hostedApps[0]);
      }
      // The invited-member fixtures (#4437): a private project with a
      // sketch, its two invited members and a live invite link. Left out of
      // BOTH sides when either revision cannot hold them, and never thrown
      // over: they widen what shots can show, they do not gate the run.
      let invitedReady = [false];
      if (!pair.lean) {
        onProgress?.({ stage: 'seed_invited_fixtures' });
        invitedReady = await allSettledValues(['base', 'head'].map((side) =>
          shotsFixtures.canInstallInvitedFixtures({
            ...fixtureInputs[side], selfAppSlug: config.selfAppSlug,
          })));
      }
      if (invitedReady.every(Boolean)) {
        try {
          const invited = await allSettledValues(['base', 'head'].map((side) =>
            shotsFixtures.ensureInvitedFixtures({
              ...fixtureInputs[side], selfAppSlug: config.selfAppSlug,
            })));
          availableFixtures.push(...invited[0]);
          fixtureProfiles.push(...invited[0].map((entry) => entry.id));
        } catch (error) {
          log.warn('shots', 'Invited-member fixtures left out of a pair', {
            runId: pair.runId, error: error?.message || String(error),
          });
        }
      }
      // The newcomer fixtures (#4105): an account in its first run and one
      // on the waitlist. Both sides or neither, and never thrown over.
      if (!pair.lean) onProgress?.({ stage: 'seed_newcomer_fixtures' });
      try {
        const newcomerReady = pair.lean ? [false] : await allSettledValues(['base', 'head'].map((side) =>
          shotsFixtures.canInstallNewcomerFixtures(fixtureInputs[side])));
        if (newcomerReady.every(Boolean)) {
          const newcomer = await allSettledValues(['base', 'head'].map((side) =>
            shotsFixtures.ensureNewcomerFixtures(fixtureInputs[side])));
          availableFixtures.push(...newcomer[0]);
          fixtureProfiles.push(...newcomer[0].map((entry) => entry.id));
        }
      } catch (error) {
        log.warn('shots', 'Newcomer fixtures left out of a pair', {
          runId: pair.runId, error: error?.message || String(error),
        });
      }
      // The demo states (shots-demo-states.js) a screen needs. Each goes
      // in only where both revisions can hold it.
      onProgress?.({ stage: 'seed_shots_demo_states' });
      const demoInputs = Object.fromEntries(['base', 'head'].map((side) =>
        [side, { ...fixtureInputs[side], selfAppSlug: config.selfAppSlug }]));
      const demoReady = await allSettledValues(['base', 'head'].map((side) =>
        shotsDemoStates.inspectDemoStates(demoInputs[side])));
      const stateIds = shotsDemoStates.STATE_IDS.filter((id) =>
        demoReady.every((ready) => ready.includes(id)));
      if (stateIds.length) {
        const demo = await shotsDemoStates.installDemoStates(demoInputs, stateIds);
        fixtureProfiles.push(...demo.installed.map((state) => state.id));
        availableFixtures.push(...demo.installed);
        if (demo.skipped.length) {
          log.warn('shots', 'Shots demo states left out of a pair', { runId: pair.runId, skipped: demo.skipped });
        }
      }
      fixtureProfile = fixtureProfiles.join('+');
    }
    if (pair.fixtureProfileSet && pair.fixtureProfile !== fixtureProfile) {
      throw new ShotsEnvironmentError('shots_fixture_mismatch',
        'A paired shots reset changed the available fixture profile.');
    }
    pair.fixtureProfileSet = true;
    pair.fixtureProfile = fixtureProfile;
    pair.availableFixtures = availableFixtures;
    pair.fixtureFingerprint = fixtureProfile
      ? crypto.createHash('sha256').update(`${pair.preparedSource.fingerprint}\n${fixtureProfile}`).digest('hex')
      : pair.preparedSource.fingerprint;
    return {
      origins: {
        base: applicationRuntime.appOrigin(config, pair.deployments.base),
        head: applicationRuntime.appOrigin(config, pair.deployments.head),
      },
      baseSha: pair.sides.base.sha,
      headSha: pair.sides.head.sha,
      fixtureFingerprint: pair.fixtureFingerprint,
      availableFixtures,
      beforeSeeds,
      afterSeeds,
      baseImageDigest: pair.sides.base.imageDigest,
      headImageDigest: pair.sides.head.imageDigest,
      // For the shots agent's brief only (shots-orchestrator.js shotsBrief),
      // which masks it out of everything the run stores.
      phoneTestCode,
    };
  } catch (err) {
    if (typeof owns !== 'function' || owns()) {
      await stopPair(config, pair);
      await Promise.all(['base', 'head'].map((side) => dbManager.dropDatabase(pair.sides[side].dbName, { strict: true }).catch(() => {})));
    }
    throw err;
  }
}

// resetPair for a new-framework app: the same answer, with nothing seeded.
async function startTablesPair(config, pair, { onProgress, guard, owns }) {
  const tables = require('../framework2-platform/shots');
  try {
    const origins = await tables.start(config, pair.pool, {
      app: pair.app, sessionId: pair.sessionId, runId: pair.runId, sides: pair.sides,
    }, { onProgress, guard });
    return {
      origins,
      baseSha: pair.sides.base.sha,
      headSha: pair.sides.head.sha,
      fixtureFingerprint: pair.fixtureFingerprint,
      availableFixtures: [],
      beforeSeeds: null,
      afterSeeds: null,
      baseImageDigest: pair.sides.base.imageDigest,
      headImageDigest: pair.sides.head.imageDigest,
      phoneTestCode: null,
    };
  } catch (err) {
    if (typeof owns !== 'function' || owns()) {
      await tables.remove(config, { runId: pair.runId, slug: pair.app.slug, sessionId: pair.sessionId });
    }
    throw err;
  }
}

async function cleanupPair(config, pair) {
  if (!pair) return { cleaned: true, errors: [] };
  const errors = [];
  const stopped = await stopPair(config, pair).catch((err) => ({ errors: [err] }));
  errors.push(...(stopped.errors || []));
  if (pair.hostedFixtureRef) {
    await removeRuntime(config, pair.hostedFixtureRef)
      .catch((err) => errors.push(err));
    pair.hostedFixtureDeployment = null;
  }
  for (const side of ['base', 'head']) {
    const dbName = pair.sides?.[side]?.dbName;
    if (dbName) await dbManager.dropDatabase(dbName, { strict: true, ...(pair.tables ? { framework: 2 } : {}) }).catch((err) => errors.push(err));
  }
  if (pair.preparedSource) {
    await dbManager.releasePreparedCloneSource(pair.preparedSource).catch((err) => errors.push(err));
  }
  if (pair.rootDir) await fs.rm(pair.rootDir, { recursive: true, force: true }).catch((err) => errors.push(err));
  if (errors.length) {
    log.warn('shots', 'Shots pair cleanup completed with leaks to sweep', {
      runId: pair.runId, errors: errors.map((err) => err.message).slice(0, 6),
    });
  }
  return { cleaned: errors.length === 0, errors: errors.map((err) => err.message) };
}

module.exports = {
  IMAGE_RECIPE,
  SHOTS_LABEL,
  SHOTS_SIDE_LABEL,
  RESOURCE_CLEANUP_VERSION,
  ShotsEnvironmentError,
  allSettledValues,
  exactSha,
  repoParts,
  runtimeName,
  legacyRuntimeName,
  dockerImageName,
  shotsCapacityEnv,
  shotsPhoneSignInEnv,
  pairPhoneTestCode,
  hostedFixtureApp,
  hostedFixtureRefs,
  removeRuntime,
  hostedFixtureImageRef,
  ensureHostedFixtureRuntime,
  CLONE_ATTEMPTS,
  cloneWithRetry,
  platformFaultError,
  SHOTS_FALLBACK_UID,
  deployShotsRuntime,
  checkoutExactRevision,
  resolvedStagingEnv,
  buildRevision,
  warmBaseImage,
  SEED_INERT_PATH,
  seedInputsMatch,
  settledBaseSeeds,
  seedReports,
  preparePair,
  resetPair,
  stopPair,
  // #7172: the seed-result shapes, as their test seams.
  validSeedsResult,
  validSeedOutcomes,
  cleanupPair,
};
