const crypto = require('crypto');
const docker = require('./docker');
const caddy = require('./caddy');
const kubernetes = require('./kubernetes');
// A third kind of runtime, beside docker and kubernetes, and never the
// process's mode: a project made inside a platform preview, which production
// builds and runs for the preview (services/preview-projects-client.js).
// New builds and deploys take it only in a preview production gave the
// credential to; everything later dispatches on the row's runtime_kind.
const previewProjects = require('./preview-projects-client');

function mode(config) {
  const value = config?.appRuntime || process.env.APP_RUNTIME || 'docker';
  if (!['docker', 'kubernetes'].includes(value)) throw new Error(`Unsupported APP_RUNTIME=${value}`);
  return value;
}

function productionRef(config, app) {
  const runtimeKind = app.runtime_kind || mode(config);
  if (runtimeKind === previewProjects.RUNTIME_KIND) return { runtimeKind, runtimeName: app.runtime_name || app.slug };
  return { runtimeKind, runtimeName: app.runtime_name || (runtimeKind === 'kubernetes'
    ? kubernetes.appResourceName(app, 'production') : `usernode-app-${app.slug}`) };
}

const brokered = (ref) => ref?.runtimeKind === previewProjects.RUNTIME_KIND;

// `onProgress(image)` reports the image build as it goes, in the runtime's
// own terms: kpack lifecycle phases with their times on kubernetes, the
// builder's step counter on docker. See each module for the shape.
// `starterTree`: the revision is the app's starter exactly as the platform
// just generated it (services/app-creator.js), so a BuildKit build may
// write that starter's shared layer cache (services/kubernetes-buildkit.js).
// `detach`: start the build and return without waiting for it, for a
// caller that will build the same revision later and wants to find it made
// (kubernetes.createBuild); `{ skipped }` where that cannot be done.
// `shared`: on the BuildKit lane, the revision's build rather than the
// session's, which every caller of the same revision joins
// (kubernetes-buildkit.js); kpack keeps its per-session Build.
async function build(config, {
  app, revision, environment, sessionId, sourceDir, dockerImage, starterTree = false, onProgress = null,
  detach = false, shared = false,
}) {
  if (detach) {
    if (mode(config) !== 'kubernetes' || previewProjects.active()) return { skipped: 'runtime' };
    return kubernetes.createBuild(config, { app, revision, environment, sessionId, sourceDir, detach: true, shared });
  }
  if (environment === 'production' && previewProjects.active()) {
    return previewProjects.build(config, { app, sourceDir, onProgress });
  }
  if (mode(config) === 'docker') {
    await docker.buildImage(sourceDir, dockerImage, { GIT_SHA: revision }, { onProgress });
    return { runtimeKind: 'docker', imageRef: dockerImage, buildRef: null };
  }
  return kubernetes.createBuild(config, { app, revision, environment, sessionId, sourceDir, starterTree, onProgress, shared });
}

// Whether `build` needs every file of `sourceDir`. Docker builds FROM that
// directory, submodules included. A Kubernetes build fetches the commit from
// GitHub itself and only looks at the directory's root, so a caller there can
// hand over a checkout of the root alone (services/staging.js does).
function buildReadsWholeSource(config) {
  if (mode(config) === 'docker') return true;
  return kubernetes.buildReadsBelowSourceRoot(config);
}

async function cleanupFailedBuilds(config) {
  if (mode(config) !== 'kubernetes') return { examined: 0, deleted: 0 };
  return kubernetes.deleteFailedBuilds(config);
}

// The short, DNS-resolvable identity a container is reachable by, given the
// (possibly over-long) name it is created with.
//
// Container names are not bounded: `usernode-staging-<slug>--<sessionId>` is
// 66 bytes for a 43-character slug, and 63 is the hard limit on a DNS label —
// so above that, Docker's embedded DNS cannot answer for the name at all and
// every peer (the capture browser, Caddy) gets NXDOMAIN. The alias is what
// they resolve instead.
//
// Staging is UNCONDITIONAL: `usernode-staging-s<sessionId>` is ~25 bytes for
// any app, contains no slug, and is derivable by regex from the request host,
// which is what lets Caddy's map row target it without knowing the slug's
// length. Making it conditional on the name being long would mean two
// different upstreams for Caddy to choose between, decided by a fact the
// proxy cannot see.
//
// Production is conditional: `usernode-app-<slug>` is the name a decade of
// operator muscle memory, `docker logs` and the Caddyfile all use, and it is
// already resolvable whenever it fits. Only when it does not do we hang the
// clamped hostname on it as a second name.
function dnsAlias({ environment, sessionId, dockerName }) {
  if (environment !== 'production') {
    return sessionId ? `usernode-staging-s${sessionId}` : null;
  }
  const name = String(dockerName || '');
  return name.length > 63 ? docker.containerHostname(name) : null;
}

// `onRollout()` is called once the runtime's objects are in place and only
// the wait for the app to answer /health is left (Docker: the container is
// running; Kubernetes: everything is applied), so a caller can time the two
// apart (services/app-creator.js). An observer: it cannot fail the deploy.
async function deploy(config, {
  app, environment, sessionId, imageRef, env, dockerName,
  port = 3000, memory, cpus, labels, runtimeName = null, internalOnly = false,
  command = [], runAsUser = null, onRollout = null, attempt = null, servingAttempt = null, claim = 0,
  asleepAt = null,
}) {
  const previewPolicy = require('./platform-preview-data-policy');
  if (environment === 'staging' && app.slug === previewPolicy.PLATFORM_SLUG
      && labels?.[previewPolicy.LABEL] !== previewPolicy.DIGEST) {
    throw previewPolicy.refuse('platform deploy requires a verified sanitized clone', { policySkew: true });
  }
  if (environment === 'production' && previewProjects.active()) {
    return previewProjects.deploy(config, { app, imageRef, env, onRollout });
  }
  if (mode(config) === 'docker') {
    const name = runtimeName || dockerName;
    if (!name) throw new Error('Docker deployment requires a runtime name');
    // Image-provided labels are untrusted. Opaque shots need authenticated
    // app scope even for authored apps, otherwise a platform image could
    // masquerade as another app to evade security retirement.
    const policyTag = app.slug === previewPolicy.PLATFORM_SLUG ? previewPolicy.DIGEST : 'authored';
    const runtimeLabels = environment === 'staging'
      && (app.slug === previewPolicy.PLATFORM_SLUG || previewPolicy.isOpaqueDockerPreview(name))
      ? { ...labels, [previewPolicy.APP_ID_LABEL]: String(app.id), [previewPolicy.LABEL]: policyTag,
        [previewPolicy.RECEIPT_LABEL]: previewPolicy.runtimeReceipt(config, {
          appId: app.id, runtimeName: name, policyTag, databaseUrl: env?.DATABASE_URL,
        }) }
      : labels;
    const alias = internalOnly ? null : dnsAlias({ environment, sessionId, dockerName: name });
    let containerId = null;
    let replaced = false;
    // A preview attempt (the preview machine): the container carries its
    // attempt number, and an older attempt never replaces a newer one. The
    // read and the replacement hold one lock per session, so the label read
    // is still true when the old container goes.
    const replace = async () => {
      if (attempt) {
        const current = await docker.inspectContainer(name).catch(() => null);
        // A newer attempt, or a later claim of this one (kubernetes.js
        // attemptFence: `n.k`).
        const written = kubernetes.attemptFence(current?.labels?.[kubernetes.PREVIEW_ATTEMPT_ANNOTATION]);
        if (kubernetes.fenceNewer(written, attempt, claim)) {
          throw Object.assign(new Error(`Preview attempt ${kubernetes.fenceValue(attempt, claim)} was superseded by ${kubernetes.fenceValue(written.attempt, written.claim)}`),
            { code: 'attempt_superseded', permanent: true });
        }
      }
      await docker.stopAndRemove(name).catch(() => {});
      replaced = true;
      containerId = await docker.runContainer(name, {
        image: imageRef, env, port, memory, cpus,
        labels: attempt ? { ...runtimeLabels, [kubernetes.PREVIEW_ATTEMPT_ANNOTATION]: kubernetes.fenceValue(attempt, claim) } : runtimeLabels,
        aliases: alias ? [alias] : [],
        command,
      });
      if (typeof onRollout === 'function') { try { onRollout(); } catch { /* observer only */ } }
    };
    try {
      if (attempt) await withPreviewDeployLock(config, sessionId, replace);
      else await replace();
      await docker.waitForHealthy(name, port, '/health');
    } catch (err) {
      // Docker has one container per session: what served is gone. What
      // this deploy started is named by its id, since by now the name may
      // be a newer attempt's container.
      if (attempt && replaced) Object.assign(err, { servingRemoved: true, containerId: containerId || null });
      throw err;
    }
    if (internalOnly) {
      return {
        runtimeKind: 'docker', runtimeName: name, imageRef,
        hostname: name, url: `http://${name}:${port}`,
      };
    }
    const hostname = environment === 'production'
      ? caddy.productionHostname(app.slug)
      : caddy.stagingHostname(app.slug, `s${sessionId}`);
    let url = `https://${hostname}`;
    const isLocal = process.env.NODE_ENV === 'development' || process.env.USERNODE_LOCAL_DEV === '1';
    if (isLocal) {
      const hostPort = await docker.getHostPort(name, port);
      if (hostPort) url = `http://localhost:${hostPort}`;
    }
    // Docker returns the container's full ID from `docker run`, but that ID
    // is not a name Docker's embedded DNS resolves from peer containers.
    // `runtimeName` is used both for later Docker commands (which accept the
    // stable --name value) and as the proposal-check capture hostname, so
    // persist the deterministic name rather than the opaque run result.
    return { runtimeKind: 'docker', runtimeName: name, imageRef, hostname, url };
  }
  // runAsUser is Kubernetes-only: Docker runs the image as its own user and
  // has no runAsNonRoot to refuse a root image.
  return kubernetes.deployApplication(config, {
    app, environment, sessionId, imageRef, env, cpus, labels, runtimeName, internalOnly,
    command, ...(runAsUser != null ? { runAsUser } : {}),
    ...(onRollout ? { onRollout } : {}),
    ...(attempt ? { attempt, servingAttempt, claim } : {}),
    // A production container Wasm holds asleep (production-sleep.holdForDeploy).
    ...(asleepAt != null ? { asleepAt } : {}),
  });
}

// The session-scoped advisory lock of a Docker preview attempt's
// replacement (advisory-locks.PREVIEW_DOCKER_DEPLOY_LOCK), on its own
// connection so it is released however the replacement ends.
async function withPreviewDeployLock(config, sessionId, fn) {
  const { PREVIEW_DOCKER_DEPLOY_LOCK } = require('./advisory-locks');
  const client = await require('../db/pool').getPool(config).connect();
  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [PREVIEW_DOCKER_DEPLOY_LOCK, Number(sessionId)]);
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [PREVIEW_DOCKER_DEPLOY_LOCK, Number(sessionId)]);
    }
  } finally {
    client.release();
  }
}

async function inspect(config, ref) {
  if (brokered(ref)) return previewProjects.inspect(config, ref);
  if ((ref.runtimeKind || mode(config)) === 'docker') return docker.inspectContainer(ref.runtimeName);
  return kubernetes.inspectApplication(config, ref.runtimeName);
}

async function status(config, ref) {
  if (brokered(ref)) return previewProjects.status(config, ref);
  if ((ref.runtimeKind || mode(config)) === 'docker') return docker.getContainerStatus(ref.runtimeName);
  return kubernetes.getApplicationStatus(config, ref.runtimeName);
}

// THE ONE PLACE THAT KNOWS HOW TO REACH A RUNNING APP FROM THE PLATFORM,
// given the ref productionRef() hands back. Every in-cluster caller goes
// through this rather than building the host itself, because the host is
// runtime-specific and a caller that hardcodes one lane silently stops
// reaching apps in the other — with no error to read, just a connection
// that never lands.
//
// That is #1894 exactly: the anonymous-shell probe built
// `usernode-app-<slug>` inline, which is the DOCKER container name. On
// kubernetes every probe failed DNS, classified the app 'unknown', and the
// directory read `requires_login` off that verdict — so the whole fleet
// showed as "account required" while nothing logged an error.
//
// The two lanes:
//   docker      the container name IS the hostname on the shared network
//   kubernetes  a ClusterIP Service in `appNamespace`, which is NOT the
//               platform's own namespace, so the name needs qualifying
//
// Port 3000 in both: the app container listens on it, and
// createApplication()'s Service declares `port: 3000, targetPort: 3000`.
const APP_PORT = 3000;

function appOrigin(config, ref) {
  if (!ref || !ref.runtimeName) return null;
  // Production runs it, so from a preview it is reached at its own address.
  if (brokered(ref)) return previewProjects.appOrigin(config, ref);
  if ((ref.runtimeKind || mode(config)) === 'docker') {
    return `http://${ref.runtimeName}:${APP_PORT}`;
  }
  const namespace = config?.kubernetes?.appNamespace || process.env.APP_NAMESPACE || 'social-apps';
  return `http://${ref.runtimeName}.${namespace}.svc:${APP_PORT}`;
}

/**
 * Where the platform itself asks an app's production server (the shell
 * probe, an account's erasure, the design bot's stylesheet read):
 * { origin, headers }, or null when it has no address. An app served from
 * Wasm (services/wasm-production.js) is asked at production's runners with a
 * pass naming its module and database, as the gate asks for a visitor: its
 * container is held asleep and never woken, so its Service answers nothing.
 * It is asked at the runner the gate sends that database to
 * (wasm-runner-choice.js), which holds its pages' live updates: a write sent
 * to another runner would reach none of them. The runner Service, which
 * reaches any runner, only when no runner is listed.
 * `write` adds the operation ID the gate gives every write. A pass lasts a
 * minute: ask again for a later round of requests.
 *
 * The app ROW decides the address, not the slug alone: `runtime_kind` and
 * `runtime_name` are what the deploy created. A row with neither
 * `runtime_name` nor an id and slug names no workload, and gets no address:
 * productionRef derives rather than validates, and would make up a name
 * that resolves nowhere (`sv-app-undefined-undefined`), which the shell
 * probe would read as an app that gates everyone (#1894).
 */
async function productionTarget(config, pool, app, { write = false, production = require('./wasm-production') } = {}) {
  if (!app || (!app.runtime_name && !(app.id && app.slug))) return null;
  const ref = productionRef(config, app);
  if (pool && app.id && !brokered(ref)) {
    const served = await production.servingFor(pool, app.id);
    if (served) {
      const headers = {
        'x-usernode-pass': production.signPass({ appId: app.id, moduleHash: served.mod, db: served.db, env: served.env }),
      };
      if (write) headers['x-usernode-op'] = crypto.randomUUID();
      const { highestFor, routeKey } = require('./wasm-runner-choice');
      const runners = typeof production.runnerAddresses === 'function' ? await production.runnerAddresses(config) : [];
      const runner = highestFor(routeKey(headers['x-usernode-pass']), runners);
      return { origin: runner ? `http://${runner}:3000` : kubernetes.wasmRunnerOrigin(config, { production: true }), headers };
    }
  }
  const origin = appOrigin(config, ref);
  return origin ? { origin, headers: {} } : null;
}

async function probeHealth(config, ref, { timeoutMs = 3000 } = {}) {
  if (brokered(ref)) return previewProjects.probeHealth(config, ref, { timeoutMs });
  if ((ref.runtimeKind || mode(config)) === 'docker') {
    return docker.probeHealthOnce(ref.runtimeName, 3000, '/health', { timeoutMs });
  }
  const origin = appOrigin(config, ref);
  if (!origin) return false;
  try {
    const response = await fetch(`${origin}/health`, {
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
    await response.body?.cancel();
    return response.ok;
  } catch (_) { return false; }
}

async function logs(config, ref, tailLines) {
  if (brokered(ref)) return previewProjects.logs(config, ref, tailLines);
  if ((ref.runtimeKind || mode(config)) === 'docker') {
    const { stdout, stderr } = await docker.execFileAsync('docker', ['logs', '--tail', String(tailLines || 200), ref.runtimeName]);
    return stdout + stderr;
  }
  return kubernetes.getApplicationLogs(config, ref.runtimeName, tailLines);
}

async function restart(config, ref) {
  if (brokered(ref)) return previewProjects.restart(config, ref);
  if ((ref.runtimeKind || mode(config)) === 'docker') return docker.restartContainer(ref.runtimeName);
  return kubernetes.restartApplication(config, ref.runtimeName);
}

async function remove(config, ref, options = {}) {
  if (!ref?.runtimeName) return;
  if (brokered(ref)) return previewProjects.remove(config, ref);
  if ((ref.runtimeKind || mode(config)) === 'docker') return docker.stopAndRemove(ref.runtimeName, options);
  await kubernetes.deleteApplication(config, ref.runtimeName);
  if (options.deleteBuilds && ref.appId != null) await kubernetes.deleteBuilds(config, ref.appId);
}

module.exports = {
  mode, productionRef, appOrigin, productionTarget, build, buildReadsWholeSource, cleanupFailedBuilds, deploy, dnsAlias, status, inspect, probeHealth, logs, restart, remove,
};
