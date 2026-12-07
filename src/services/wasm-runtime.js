'use strict';

// The Wasm twin of a proposal preview (services/wasm-previews.js decides who
// gets one; runtime/wasm/README.md describes the runtime): what the
// preview's build does for it, beside the Node preview it already makes.
//
//   startTwin     as the preview's build starts, beside its Node image: the
//                 twin's database copy and its module at once, then its
//                 setup and route (pilot threshold W4: a twin ready within
//                 15 s of its database copy starting, measured in its
//                 timeline as `routed`).
//   finishTwin    once the Node preview is up: the twin startTwin made, or,
//                 for a module the runner could give no stylesheet, the
//                 module again with the Node preview's, then setup and route.
//   buildModule   the commit's tree goes to a runner, which bundles and
//                 compiles it inside its microVM and answers the module; the
//                 platform stores it by its SHA-256 and runs nothing of it.
//                 The runner makes the project's stylesheet in Wasm when its
//                 build is the template's Tailwind command
//                 (runtime/wasm/README.md, "The stylesheet").
//   prepareTwin   after its database is cloned: the owner login gets the
//                 password the data service derives, the app's setup code
//                 runs once against it (what a container does at every boot),
//                 and the twin's address is routed through the app gate.
//   removeTwin    its route; its database goes with the attempt's
//                 (workflow/preview/services.ts) and its module with the
//                 module sweep.
//
// A twin that fails never fails the Node preview: the build logs why and
// the preview serves without one.

const crypto = require('crypto');
const { execFile } = require('child_process');
const log = require('./logger');
const previews = require('./wasm-previews');

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
// The Node preview's compiled stylesheet, sent beside the source (never
// written into the checkout, whose files the proposal controls).
const MAX_STYLESHEET_BYTES = 2 * 1024 * 1024;
// Right after its deploy the Node preview may not answer yet (seen on the
// pilot, 1 Dec 2026: "fetch failed", then 200 a moment later): the stylesheet
// is asked for again after these waits, inside the twin's deadline.
const STYLESHEET_RETRIES_MS = Object.freeze([1000, 2000]);
// How long the twin may hold up the Node preview's publication, all steps
// together (WASM_TWIN_DEADLINE_MS): past it the preview serves without one.
const TWIN_DEADLINE_MS = Math.max(10000, parseInt(process.env.WASM_TWIN_DEADLINE_MS || '90000', 10) || 90000);
const BUILD_TIMEOUT_MS = 120000;
const SETUP_TIMEOUT_MS = 60000;

function kubernetes() { return require('./kubernetes'); }
function dbManager() { return require('./db-manager'); }

// The token of a pool's runners: the previews' (WASM_RUNNER_TOKEN) or
// production's own (wasm-production.runnerToken).
function runnerToken({ production = false } = {}) {
  if (production) return require('./wasm-production').runnerToken();
  const token = process.env.WASM_RUNNER_TOKEN || '';
  if (token.length < 32) throw new Error('WASM_RUNNER_TOKEN is not set (32 characters at least)');
  return token;
}

/** The twin's Kubernetes name (its Ingress) for a preview. */
function twinRuntimeName(appId, sessionId) {
  return `sv-wasm-${Number(appId)}-s${Number(sessionId)}`;
}

/** The checkout as a gzip tar, without its Git data or installed packages. */
function sourceArchive(dir) {
  return new Promise((resolve, reject) => {
    execFile('tar', ['-czf', '-', '--exclude=./.git', '--exclude=./node_modules', '-C', dir, '.'],
      { encoding: 'buffer', maxBuffer: MAX_SOURCE_BYTES + 1, timeout: 60000 },
      (err, stdout) => {
        if (err) {
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            return reject(Object.assign(new Error('The source is larger than 20 MB, too large for a Wasm build'), { wasmBuild: true }));
          }
          return reject(err);
        }
        resolve(stdout);
      });
  });
}

async function readReason(res) {
  const text = await res.text().catch(() => '');
  return text.slice(0, 600).trim() || `HTTP ${res.status}`;
}

/**
 * Build the commit's module on a runner and store it, from `archive` (the
 * tree as sourceArchive read it) or `sourceDir`. Answers { moduleHash, size,
 * ms, stylesheet, stylesheetReason, stylesheetMs }: `stylesheet` is how the
 * module got public/tailwind.css (stylesheetOf). A build the runner refuses
 * (an npm package the adapters do not cover, a syntax error) throws with
 * `wasmBuild: true` and the runner's reason.
 */
async function buildModule(config, pool, { app, sourceDir = null, archive = null, stylesheet = null, signal = null, production = false }) {
  const started = Date.now();
  await untilAborted(production ? kubernetes().ensureWasmProduction(config) : kubernetes().ensureWasmBackends(config), signal);
  if (!archive) archive = await sourceArchive(sourceDir);
  // The stylesheet, when there is one, goes first and the runner places it
  // (runtime/wasm/README.md, "Build"): the platform writes nothing into the tree.
  const css = stylesheet && stylesheet.length ? stylesheet : null;
  // Production's modules are built on production's runners only: no
  // previews' runner, which runs unvoted code, ever makes one.
  const res = await fetch(`${kubernetes().wasmRunnerOrigin(config, { production })}/_wasm/build`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${runnerToken({ production })}`, 'content-type': 'application/gzip',
      ...(css ? { 'x-wasm-stylesheet-length': String(css.length) } : {}),
    },
    body: css ? Buffer.concat([css, archive]) : archive,
    signal: anySignal([AbortSignal.timeout(BUILD_TIMEOUT_MS), signal]),
  });
  if (res.status === 422) throw Object.assign(new Error(`Wasm build refused: ${await readReason(res)}`), { wasmBuild: true });
  if (!res.ok) throw new Error(`Wasm build failed: ${await readReason(res)}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const moduleHash = crypto.createHash('sha256').update(bytes).digest('hex');
  const said = String(res.headers.get('x-module-sha256') || '').toLowerCase();
  if (said && said !== moduleHash) throw new Error('Wasm build answered a module that does not match its hash');
  await pool.query(
    `INSERT INTO wasm_modules (sha256, bytes, size, app_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (sha256) DO UPDATE SET used_at = NOW()`,
    [moduleHash, bytes, bytes.length, app.id]);
  const madeMs = res.headers.get('x-wasm-stylesheet-ms');
  return { moduleHash, size: bytes.length, ms: Date.now() - started, ...stylesheetOf(res, Boolean(css)), stylesheetMs: madeMs == null ? null : Number(madeMs) };
}

/**
 * How the module got its stylesheet, from the runner's `x-wasm-stylesheet`:
 * `sent` (the platform's), `built` (made in Wasm), or `none` or `failed`
 * with the reason. A runner from before it says nothing: sent, or none.
 */
function stylesheetOf(res, sent) {
  const said = String(res.headers.get('x-wasm-stylesheet') || '').trim();
  if (!said) return { stylesheet: sent ? 'sent' : 'none', stylesheetReason: sent ? null : 'the runner does not make stylesheets' };
  const i = said.indexOf(';');
  if (i < 0) return { stylesheet: said, stylesheetReason: null };
  return { stylesheet: said.slice(0, i).trim(), stylesheetReason: said.slice(i + 1).trim() || null };
}

/**
 * The twin, started with its preview's build, beside the Node image. Its
 * database copy (`clone`, which makes it) and its module at once, from the
 * tree read once here; then, when the runner made the module's stylesheet,
 * the app's setup and the twin's route. Answers at once:
 *   archived  settles once the tree is read: the checkout may go then;
 *   settled   never rejects: { cloned, built, twin, error } (the first two
 *             as Promise.allSettled has them), once nothing runs any more;
 *   abort()   stops what can be stopped (the copy finishes first);
 *   timeline  when each step ended, in ms from `startedAt`.
 * A module the runner could give no stylesheet is not set up here:
 * finishTwin builds it again with the Node preview's.
 */
function startTwin(config, pool, { app, sessionId, db, hostname, sourceDir, clone, startedAt = Date.now() }) {
  const stop = new AbortController();
  const timeline = {};
  const mark = (step) => { timeline[step] = Date.now() - startedAt; };
  const archived = sourceArchive(sourceDir);
  archived.catch(() => {}); // its rejection is the build's, read below
  const cloning = Promise.resolve().then(clone).then((v) => { mark('cloned'); return v; });
  const building = archived.then((archive) => buildModule(config, pool, { app, archive, signal: stop.signal }))
    .then((v) => { mark('built'); return v; });
  const settled = (async () => {
    const [cloned, built] = await Promise.allSettled([cloning, building]);
    const out = { cloned, built, twin: null, error: null };
    if (cloned.status !== 'fulfilled' || built.status !== 'fulfilled' || built.value.stylesheet !== 'built') return out;
    try {
      out.twin = await prepareTwin(config, {
        app, sessionId, db, cloned: cloned.value, moduleHash: built.value.moduleHash, hostname, signal: stop.signal,
      });
      mark('routed');
    } catch (err) {
      out.error = err;
    }
    return out;
  })();
  return { archived, settled, abort: () => stop.abort(), timeline, startedAt };
}

/**
 * The twin startTwin started, once its Node preview is up; the preview's
 * publication waits for this, at most TWIN_DEADLINE_MS (`deadlineMs`), then
 * stops the twin's work and goes on without one. Answers { twin, built,
 * made, nodeBytes, timeline }: twin as the preview machine keeps it
 * (workflow/preview/machine.ts Served.twin), built the module it serves,
 * made how the runner answered for a stylesheet of its own, nodeBytes the
 * Node preview's stylesheet when it was sent instead. Throws why there is
 * none (`timedOut` when the deadline passed).
 */
async function finishTwin(config, pool, early, { app, sessionId, db, hostname, nodeRef, deadlineMs = TWIN_DEADLINE_MS }) {
  const { timeline } = early;
  const mark = (step) => { timeline[step] = Date.now() - early.startedAt; };
  mark('previewUp');
  const deadline = AbortSignal.timeout(deadlineMs);
  const stopEarly = () => early.abort();
  deadline.addEventListener('abort', stopEarly, { once: true });
  const late = (err) => Object.assign(err, { timedOut: deadline.aborted });
  try {
    const got = await early.settled;
    if (got.cloned.status !== 'fulfilled') throw late(new Error(`The twin's database was not copied: ${got.cloned.reason?.message}`));
    if (got.built.status !== 'fulfilled') throw late(got.built.reason instanceof Error ? got.built.reason : new Error(String(got.built.reason)));
    if (got.error) throw late(got.error);
    const made = got.built.value;
    if (got.twin) return { twin: got.twin, built: made, made, nodeBytes: null, timeline };
    // No stylesheet made in Wasm: the module again, with the Node preview's.
    const stylesheet = await nodeStylesheet(config, nodeRef, { signal: deadline });
    const built = await buildModule(config, pool, { app, archive: await early.archived, stylesheet, signal: deadline });
    mark('rebuilt');
    const twin = await prepareTwin(config, {
      app, sessionId, db, cloned: got.cloned.value, moduleHash: built.moduleHash, hostname, signal: deadline,
    });
    mark('routed');
    return { twin, built, made, nodeBytes: stylesheet ? stylesheet.length : 0, timeline };
  } catch (err) {
    throw late(err);
  } finally {
    deadline.removeEventListener('abort', stopEarly);
  }
}

/**
 * Make a cloned twin database ready and route the twin. `cloned` is
 * db-manager.cloneDatabase's answer for `db`. Answers the twin's record, as
 * the preview machine keeps it (workflow/preview/machine.ts Served.twin).
 */
async function prepareTwin(config, { app, sessionId, db, cloned, moduleHash, hostname, signal = null }) {
  const dbm = dbManager();
  // The data service reaches the preview server only: a clone that went to
  // the main server (the preview server draining) gets no twin.
  if (cloned?.server !== dbm.PREVIEW_SERVER) throw new Error('The twin database is not on the preview database server');
  await dbm.setTwinOwnerPassword(db, previews.dbPassword(db), { server: cloned.server });
  const pass = previews.signPass({ appId: app.id, sessionId, moduleHash, db, scope: 'setup', env: previews.twinEnv(app) });
  const setup = await runSetup(config, pass, { signal, what: "The twin's" });
  if (signal?.aborted) throw new Error('The twin ran out of time before its route was made');
  const name = twinRuntimeName(app.id, sessionId);
  await kubernetes().applyTwinIngress(config, { app, sessionId, name, hostname });
  return { db, mod: moduleHash, host: hostname, url: `https://${hostname}`, name, setupMs: Number(setup.ms) || null };
}

/**
 * The app's setup code, run once on a runner against the database a setup
 * pass names (what a container does at every boot): a twin's, or an app's
 * production database (services/wasm-production.js). Answers the runner's
 * { ok: true, ms, statements }; throws, worded with `what`, for a setup that
 * failed or did not run.
 */
async function runSetup(config, pass, { signal = null, what = 'The', production = false } = {}) {
  const res = await fetch(`${kubernetes().wasmRunnerOrigin(config, { production })}/_wasm/setup`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runnerToken({ production })}`, 'x-usernode-pass': pass },
    signal: anySignal([AbortSignal.timeout(SETUP_TIMEOUT_MS), signal]),
  });
  if (!res.ok) throw new Error(`${what} setup failed: ${await readReason(res)}`);
  // The runner answers 200 for a setup that ran, and says in `ok` whether
  // the app's own setup succeeded: only `ok: true` counts.
  const setup = await res.json().catch(() => null);
  if (!setup || setup.ok !== true) {
    throw new Error(`${what} setup failed: ${String(setup?.error || 'no answer').slice(0, 400)}`);
  }
  return setup;
}

async function removeTwin(config, { appId, sessionId }) {
  await kubernetes().deleteTwinIngress(config, twinRuntimeName(appId, sessionId));
}

/**
 * The project's compiled stylesheet, from the Node preview just made from
 * the same commit: its image built it from the project's own Tailwind
 * config, which the platform never runs. Sent to the runner beside the
 * source (buildModule), never written into the checkout, so the twin's
 * module carries it: for a project whose stylesheet the runner does not
 * make itself (finishTwin). Best effort: a twin without it still works.
 */
async function nodeStylesheet(config, nodeRef, { signal = null, retriesMs = STYLESHEET_RETRIES_MS } = {}) {
  const origin = require('./application-runtime').appOrigin(config, nodeRef);
  if (!origin) return null;
  for (let attempt = 0; ; attempt += 1) {
    const got = await stylesheetOnce(origin, signal);
    if (got.css || !got.retry || attempt >= retriesMs.length || signal?.aborted) {
      if (got.err) log.warn('wasm-runtime', 'No stylesheet from the Node preview', { err: got.err, attempts: attempt + 1 });
      return got.css;
    }
    await new Promise((resolve) => {
      const t = setTimeout(resolve, retriesMs[attempt]);
      signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }
}

// One try: { css } when it came, else { css: null, retry, err }. Worth
// another try: no connection, or a 5xx; any other answer is the preview's.
async function stylesheetOnce(origin, signal) {
  let res;
  try {
    res = await fetch(`${origin}/tailwind.css`, {
      signal: anySignal([AbortSignal.timeout(5000), signal]), redirect: 'error',
    });
  } catch (err) {
    return { css: null, retry: !signal?.aborted, err: err.message };
  }
  if (!res.ok || !/text\/css/.test(String(res.headers.get('content-type') || ''))) {
    await res.body?.cancel();
    return { css: null, retry: res.status >= 500, err: res.status >= 500 ? `HTTP ${res.status}` : null };
  }
  try {
    // Read at most MAX_STYLESHEET_BYTES: a larger answer is no stylesheet of ours.
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_STYLESHEET_BYTES) throw new Error('the stylesheet is larger than 2 MB');
      chunks.push(Buffer.from(chunk));
    }
    return { css: Buffer.concat(chunks) };
  } catch (err) {
    return { css: null, retry: false, err: err.message };
  }
}

// A signal that aborts when any of `signals` does (null ones ignored).
function anySignal(signals) {
  const live = signals.filter(Boolean);
  return live.length === 1 ? live[0] : AbortSignal.any(live);
}

// `promise`, or a rejection as soon as `signal` aborts (the work it stands
// for may go on; nothing it makes is recorded).
function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('The twin ran out of time'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('The twin ran out of time'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

/** A module's bytes for a runner (routes/wasm-internal.js), marking it used. */
async function moduleBytes(pool, sha256) {
  if (!/^[0-9a-f]{64}$/.test(String(sha256))) return null;
  const { rows } = await pool.query(
    'UPDATE wasm_modules SET used_at = NOW() WHERE sha256 = $1 RETURNING bytes', [sha256]);
  return rows[0] ? rows[0].bytes : null;
}

/**
 * Modules no serving twin names and nothing has used for a day (a rebuild of
 * the same commit reuses one). Never one an app's production names, serving
 * or kept for its rollback (wasm_production's module and previous_module,
 * services/wasm-production.js), however long since a request used it.
 */
async function sweepModules(pool) {
  const { rowCount } = await pool.query(
    `DELETE FROM wasm_modules m
      WHERE m.used_at < NOW() - INTERVAL '1 day'
        AND NOT EXISTS (SELECT 1 FROM chat_sessions s WHERE s.wasm_twin ->> 'mod' = m.sha256)
        AND NOT EXISTS (SELECT 1 FROM wasm_production p WHERE m.sha256 IN (p.module, p.previous_module))`);
  if (rowCount) log.info('wasm-runtime', 'Unused Wasm modules dropped', { dropped: rowCount });
  return rowCount;
}

module.exports = {
  MAX_SOURCE_BYTES, MAX_STYLESHEET_BYTES, TWIN_DEADLINE_MS, twinRuntimeName, sourceArchive, buildModule, nodeStylesheet,
  startTwin, finishTwin, prepareTwin, runSetup, removeTwin, moduleBytes, sweepModules,
};
