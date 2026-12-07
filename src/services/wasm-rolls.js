'use strict';

// A new runner runtime reaching production's Wasm runners
// (app-reviews/wasm-bench/RUNTIME-UPDATES-PLAN.md, section 3). A module is
// made by one runtime: the runner's two engines, its guest runtime and
// adapters, its bundler and the steps' own code, named by a 16-hex runtime
// id the runner reports on /health. A runner of another runtime makes a
// module again from the app's own files, which every module carries
// (services/wasm-runtime.js). Production does that ahead of time, so that
// no switched app meets a module that does not make or start on the
// runners that serve it:
//
//   THE READY IMAGE  production's runners run the runner image last marked
//                    ready (wasm_production_runtime.ready_image), never a
//                    build's own (kubernetes.js ensureWasmBackends). The
//                    previews' runners take each build's image as before.
//   THE ROLL         run by the `wasm-backends` clock job after the
//                    backends are written (src/workflow/clock/services.ts),
//                    on one conductor at a time (WASM_ROLL_LOCK, tried, held
//                    for the whole run). When the build's runner image is
//                    not the ready one:
//                    1. a check runner of the build's image starts
//                       (kubernetes.js startWasmCheckRunner; tried twice)
//                       and says its runtime id. The same id as the ready
//                       one: nothing to make, the image is ready at once;
//                    2. otherwise the roll is marked under way: while it is,
//                       the switch moves no app to Wasm and no switched app
//                       to a new module (wasm-production.js switchApp);
//                    3. every switched app's module, and the one before it
//                       (its rollback), that has no module made for that
//                       runtime yet is made again and started once on the
//                       check runner, two at a time, with production's
//                       environment and no database (POST /_wasm/check),
//                       and what it made is stored (storeMade). A start
//                       that threw only for want of a database (the
//                       runner's x-wasm-check: inconclusive) passes: the
//                       module is kept, and the admins see the app was only
//                       partly checked (adminPayload). The list is
//                       read again until nothing new is owed, so a switch
//                       that wrote its row as the roll began is made too;
//                    4. only a module the runner refuses (a 422: it cannot
//                       be made or started) counts as failing. A check that
//                       fails for a reason that may pass (no answer, a 503,
//                       the check runner evicted or out of memory), asked
//                       twice, stops the roll with no decision: nothing goes
//                       back to Node, no rollback is dropped, production's
//                       runners keep their image, and the next run tries
//                       again (said in the log and the admin API). The
//                       same image stopping STOPS_BEFORE_ALERT runs in a
//                       row is told to the admins once (`wasm_roll_held`);
//                    5. a rollback module that fails stops being one (the
//                       admins hear of it). Current modules that fail go
//                       back to Node first (wasm-production.js fallBack),
//                       but only up to two, and fewer than a quarter of the
//                       switched apps: more is the runtime's problem, not
//                       theirs, and the roll is held instead, with the
//                       admins told (`wasm_roll_held`), rather than waking
//                       many containers at once;
//                    6. the image is marked ready (the runtime before it kept
//                       for a rollback), production's runner Deployment is
//                       written with it, the roll ends and the check runner
//                       goes.
//                    Every way out of a run ends the roll it marked and
//                    deletes its check runner; a run whose conductor was
//                    killed is cleaned up by the next one, which starts by
//                    ending a roll still marked under way and deleting any
//                    check runner left.
//   A HELD ROLL      is tried again once nothing it found failing is still
//                    switched (an admin took those apps off the list), or
//                    after HOLD_RETRY_MS, whichever comes first. The admins
//                    are told once per hold: the same image, kind of
//                    failure and failing apps on a retry is not news.
//   SERVING          a production runner asks for a module for its runtime
//                    and is sent the one made for it (routes/wasm-internal.js);
//                    the switch's clock job makes any one still missing
//                    (wasm-production.js look).
//
// The roll works per (module, runtime id), whatever the runtime: a platform
// rolled back to an older runtime makes the modules released since, the same
// way. What it catches is a module that does not make, link or start on the
// new runtime; a runtime that changes an app's answers without failing those
// is for the tests before the change merges.

const log = require('./logger');
const production = require('./wasm-production');

// A held roll is tried again after this long.
const HOLD_RETRY_MS = 30 * 60 * 1000;
// Modules made again and started at once on the check runner (1 CPU).
const CHECKS_AT_ONCE = 2;
// The runner remembers a failure that may pass for 10 s: a module is asked
// again once, after that.
const PASSING_RETRY_MS = 11000;
// How many times the switched list is read: the second read normally finds
// nothing new; it is there for a switch that wrote its row as the roll began.
const LIST_READS = 3;
// Runs in a row that stop with no decision for one image before the admins
// are told (about half an hour at the wasm-backends job's 10 minutes).
const STOPS_BEFORE_ALERT = 3;
// Current modules that may fail and go back to Node without holding the roll:
// at most this many, and fewer than a quarter of the switched apps.
const MAX_FALL_BACKS = 2;
const RUNTIME_RE = /^[0-9a-f]{16}$/;

function runtimeId(value) {
  const id = String(value || '').trim().toLowerCase();
  return RUNTIME_RE.test(id) ? id : null;
}

// Short for the logs and the result: a digest's first 12 hex.
function shortImage(image) {
  const at = String(image || '').indexOf('@sha256:');
  return at < 0 ? String(image || '') : String(image).slice(at + 8, at + 20);
}

const briefError = (err) => String(err?.message || err || 'failed').replace(/\s+/g, ' ').trim().slice(0, 600);

// ── The state row ────────────────────────────────────────────────────────

/** Production's runner runtime: wasm_production_runtime's one row, or null. */
async function readState(pool) {
  const { rows: [row] } = await pool.query(
    `SELECT ready_image, ready_runtime, ready_at, previous_runtime, rolling_image, rolling_runtime, rolling_since,
            held_reason, held_at, held_key, stopped_reason, stopped_at, stopped_image, stopped_count, updated_at
       FROM wasm_production_runtime WHERE id = 1`);
  return row || null;
}

/** The first image production's runners get, marked ready (kubernetes.js productionRunnerImage). */
async function recordFirstReady(pool, image) {
  await pool.query(
    `INSERT INTO wasm_production_runtime (id, ready_image, ready_at, updated_at) VALUES (1, $1, NOW(), NOW())
     ON CONFLICT (id) DO UPDATE SET ready_image = EXCLUDED.ready_image, ready_at = NOW(), updated_at = NOW()
      WHERE wasm_production_runtime.ready_image IS NULL`, [image]);
}

async function startRolling(pool, image, runtime) {
  await pool.query(
    `INSERT INTO wasm_production_runtime (id, rolling_image, rolling_runtime, rolling_since, updated_at)
     VALUES (1, $1, $2, NOW(), NOW())
     ON CONFLICT (id) DO UPDATE SET rolling_image = EXCLUDED.rolling_image, rolling_runtime = EXCLUDED.rolling_runtime,
            rolling_since = NOW(), held_reason = NULL, held_at = NULL, held_key = NULL, updated_at = NOW()`, [image, runtime]);
}

// Ready: `runtime` serves, the one before it kept for a rollback (unless it
// is the same one again). The roll's own columns stay until it ends.
async function markReady(pool, image, runtime) {
  await pool.query(
    `INSERT INTO wasm_production_runtime (id, ready_image, ready_runtime, ready_at, updated_at) VALUES (1, $1, $2, NOW(), NOW())
     ON CONFLICT (id) DO UPDATE SET
            previous_runtime = CASE WHEN wasm_production_runtime.ready_runtime IS DISTINCT FROM EXCLUDED.ready_runtime
                                    THEN wasm_production_runtime.ready_runtime ELSE wasm_production_runtime.previous_runtime END,
            ready_image = EXCLUDED.ready_image, ready_runtime = EXCLUDED.ready_runtime, ready_at = NOW(),
            held_reason = NULL, held_at = NULL, held_key = NULL,
            stopped_reason = NULL, stopped_at = NULL, stopped_image = NULL, stopped_count = 0, updated_at = NOW()`, [image, runtime]);
}

// The roll is over: the switch may move apps again. The image it was about
// and its runtime stay named while it is held (rolling_image), else go.
async function endRoll(pool) {
  await pool.query(
    `UPDATE wasm_production_runtime SET rolling_since = NULL,
            rolling_image = CASE WHEN held_at IS NULL THEN NULL ELSE rolling_image END,
            rolling_runtime = CASE WHEN held_at IS NULL THEN NULL ELSE rolling_runtime END,
            updated_at = NOW()
      WHERE id = 1 AND rolling_since IS NOT NULL`);
}

async function recordHold(pool, image, runtime, key, reason) {
  await pool.query(
    `INSERT INTO wasm_production_runtime (id, rolling_image, rolling_runtime, held_reason, held_key, held_at, updated_at)
     VALUES (1, $1, $2, $3, $4, NOW(), NOW())
     ON CONFLICT (id) DO UPDATE SET rolling_image = EXCLUDED.rolling_image, rolling_runtime = EXCLUDED.rolling_runtime,
            rolling_since = NULL, held_reason = EXCLUDED.held_reason, held_key = EXCLUDED.held_key, held_at = NOW(),
            stopped_reason = NULL, stopped_at = NULL, stopped_image = NULL, stopped_count = 0, updated_at = NOW()`,
    [image, runtime, String(reason).slice(0, 2000), key]);
}

// A roll that stopped with no decision (a failure that may pass): said in
// the admin API until a run decides; the roll itself ends as any run's does.
// Stops are counted per image across runs (a run that decides, or another
// image, starts the count again). Answers how many in a row for `image`.
async function recordStopped(pool, image, reason) {
  const { rows: [row] } = await pool.query(
    `UPDATE wasm_production_runtime
        SET stopped_count = CASE WHEN stopped_image = $1 THEN stopped_count + 1 ELSE 1 END,
            stopped_image = $1, stopped_reason = $2, stopped_at = NOW(), updated_at = NOW()
      WHERE id = 1
      RETURNING stopped_count`,
    [image, String(reason).slice(0, 2000)]);
  return Number(row?.stopped_count || 1);
}

// ── The switched apps ────────────────────────────────────────────────────

// Every app Wasm serves, with whether its module and its rollback module
// have one for `runtime`: made by it (wasm_modules.runtime), or made again
// for it (wasm_made). A row with no rollback module needs none.
async function switchedRows(pool, runtime) {
  const { rows } = await pool.query(
    `SELECT w.app_id, w.module, w.previous_module, w.sha, w.generation,
            a.slug, a.name, a.llm_proxy_token, a.storage_api_token, a.groups_api_token,
            COALESCE(m.runtime = $1, FALSE)
              OR EXISTS (SELECT 1 FROM wasm_made d WHERE d.from_sha = w.module AND d.runtime = $1) AS module_ready,
            w.previous_module IS NULL OR COALESCE(pm.runtime = $1, FALSE)
              OR EXISTS (SELECT 1 FROM wasm_made d WHERE d.from_sha = w.previous_module AND d.runtime = $1) AS previous_ready
       FROM wasm_production w JOIN apps a ON a.id = w.app_id
       LEFT JOIN wasm_modules m ON m.sha256 = w.module
       LEFT JOIN wasm_modules pm ON pm.sha256 = w.previous_module
      WHERE w.runtime = 'wasm' AND w.module IS NOT NULL
      ORDER BY w.app_id`, [runtime]);
  return rows.map((r) => ({ ...r, app_id: Number(r.app_id), generation: Number(r.generation) }));
}

// What a switched app finds in process.env on production's runners, beside
// what the runner sets: a check starts it with that.
function checkEnv(row) {
  return { ...production.appEnv(row), USERNODE_ENV: 'production' };
}

// `fn` over `items`, at most `limit` at once.
async function eachLimited(items, limit, fn) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(lanes);
}

/**
 * Every switched app's module and rollback module, made for `runtime` on
 * the check runner at `origin`, the list read again until nothing new is
 * owed. Answers { rows, failures, made, inconclusive, stopped }: the switched
 * apps as last read; each module the runner refused (a 422: it cannot be
 * made or started), as { app_id, which: 'module' | 'previous_module', mod,
 * reason, row }; each one made and kept whose start was inconclusive (it
 * threw only for want of a database), as { app_id, slug, which, mod, reason };
 * and, when a check failed for a reason that may pass (no answer, a 503, a
 * check runner evicted or out of memory, a time limit) twice, that failure,
 * as { app_id, slug, which, mod, reason }: nothing more is asked then, and the
 * roll decides nothing on what it has.
 */
async function makeAll(pool, { origin, runtime }, d) {
  const refused = new Map();
  const unsure = new Map();
  let stopped = null;
  let made = 0;
  let rows = [];
  for (let read = 0; read < LIST_READS && !stopped; read += 1) {
    rows = await switchedRows(pool, runtime);
    const owed = new Map();
    for (const row of rows) {
      for (const [which, ready] of [['module', row.module_ready], ['previous_module', row.previous_ready]]) {
        const mod = row[which];
        if (ready || !mod || refused.has(mod)) continue;
        if (!owed.has(mod)) owed.set(mod, { mod, row, which });
      }
    }
    if (!owed.size) break;
    await eachLimited([...owed.values()], CHECKS_AT_ONCE, async ({ mod, row, which }) => {
      if (stopped) return;
      const ask = () => d.check({ origin, mod, env: checkEnv(row), app: row.app_id, runtime });
      let got = await ask();
      if (!got.ok && !got.refused && !stopped) {
        await d.sleep(PASSING_RETRY_MS);
        got = await ask();
      }
      if (!got.ok && got.refused) {
        refused.set(mod, got.reason);
        return;
      }
      if (!got.ok) {
        stopped ||= { app_id: row.app_id, slug: row.slug, which, mod, reason: got.reason };
        return;
      }
      const check = got.check || 'started';
      await d.storeMade(pool, { from: mod, runtime, bytes: got.bytes, appId: row.app_id, check, checkReason: got.checkReason || null });
      made += 1;
      if (check === 'inconclusive') {
        unsure.set(mod, got.checkReason || null);
        log.info('wasm-rolls', 'A module made for the new runtime, its start inconclusive without a database: kept', {
          app: row.slug, runtime, reason: got.checkReason || null,
        });
      }
    });
  }
  const failures = [];
  const inconclusive = [];
  for (const row of rows) {
    for (const which of ['module', 'previous_module']) {
      const mod = row[which];
      if (mod && refused.has(mod)) failures.push({ app_id: row.app_id, which, mod, reason: refused.get(mod), row });
      if (mod && unsure.has(mod)) inconclusive.push({ app_id: row.app_id, slug: row.slug, which, mod, reason: unsure.get(mod) });
    }
  }
  return { rows, failures, made, inconclusive, stopped };
}

// ── The roll ─────────────────────────────────────────────────────────────

const DEFAULT_DEPS = Object.freeze({
  kubernetes: null, // require('./kubernetes'), read when first used
  locks: null, // require('../db/session-locks')
  check: (options) => require('./wasm-runtime').checkModule(options),
  storeMade: (pool, options) => require('./wasm-runtime').storeMade(pool, options),
  incidents: null, // require('./platform-incidents')
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
});

function depsOf(deps) {
  const d = { ...DEFAULT_DEPS, ...deps };
  d.kubernetes ||= require('./kubernetes');
  d.locks ||= require('../db/session-locks');
  d.incidents ||= require('./platform-incidents');
  return d;
}

/**
 * A run of the roll, from the `wasm-backends` clock job: the build's runner
 * image (config.kubernetes.wasmRunnerImage) to production's runners, once
 * checked. Answers what it did, for the job's result; throws only for what
 * the clock should try again sooner (the Kubernetes or database API failing).
 */
async function roll(config, pool, { deps = {} } = {}) {
  if (!production.deployState(config).on) return { off: true };
  const image = String(config?.kubernetes?.wasmRunnerImage || '');
  if (!image.includes('@sha256:')) return { skipped: 'no_image' };
  const d = depsOf(deps);
  const { WASM_ROLL_LOCK } = require('./advisory-locks');
  const done = await d.locks.ifSessionLockFree(pool, [WASM_ROLL_LOCK, 0], () => rollLocked(config, pool, image, d));
  // Another conductor is rolling.
  if (done === d.locks.BUSY) return { skipped: 'busy' };
  return done;
}

async function rollLocked(config, pool, image, d) {
  let state = (await readState(pool)) || {};
  const short = shortImage(image);
  // Under the lock no other roll runs: a roll still marked under way, or a
  // check runner still there, was left by a run that never finished (its
  // conductor killed). Ended first, or the switch would stay stopped for good.
  if (state.rolling_since) {
    await endRoll(pool);
    log.warn('wasm-rolls', 'A roll left under way by a run that did not finish is ended', {
      image: shortImage(state.rolling_image), runtime: state.rolling_runtime || null,
    });
    state = (await readState(pool)) || {};
  }
  await deleteCheckers(config, d);
  if (state.ready_image === image) {
    // Ready already: production's runners run it, or are written again
    // (a write that failed, or an older process that wrote another).
    const current = await d.kubernetes.wasmProductionRunnerImage(config);
    if (current === image) return { ready: short };
    await d.kubernetes.applyWasmProductionRunner(config, image);
    log.info('wasm-rolls', "Production's Wasm runners written again with the ready image", { image: short, was: shortImage(current) });
    return { ready: short, rewritten: true };
  }
  if (state.held_at && state.rolling_image === image) {
    const due = d.now() - new Date(state.held_at).getTime() >= HOLD_RETRY_MS;
    if (!due && !(await holdCleared(pool, state))) return { held: state.held_reason, image: short };
  }

  // Every way out of what follows ends what this run started: the roll's
  // mark and the check runner.
  let rolling = false;
  let checking = false;
  try {
    checking = true;
    const checker = await startChecker(config, image, d);
    if (checker.error) return await hold(pool, d, { image, runtime: null, key: 'checker', reason: checker.error, state });
    const runtime = runtimeId(checker.health?.runtime);
    if (!runtime) {
      return await hold(pool, d, { image, runtime: null, key: 'no_runtime', state,
        reason: 'The new runner image does not say its runtime id (/health has no runtime): it cannot make modules again.' });
    }
    if (runtime === state.ready_runtime) {
      // A new image of the same runtime: every module already serves on it.
      await markReady(pool, image, runtime);
      await d.kubernetes.applyWasmProductionRunner(config, image);
      log.info('wasm-rolls', "Production's Wasm runners take a new image of the same runtime", { image: short, runtime });
      return { ready: short, runtime, same: true };
    }
    await startRolling(pool, image, runtime);
    rolling = true;
    log.info('wasm-rolls', 'Runner roll under way: switched apps\' modules made again on the new runtime', {
      image: short, runtime, from: state.ready_runtime || null,
    });
    const { rows, failures, made, inconclusive, stopped } = await makeAll(pool, { origin: checker.origin, runtime }, d);
    if (stopped) {
      // Not the module's fault, as far as anyone knows: nothing is decided
      // on it (no app goes back to Node, no rollback is dropped, no hold),
      // production's runners keep their image, and the next run asks again
      // for what is still not made.
      const what = stopped.which === 'module' ? 'module' : 'rollback module';
      const reason = `A check of ${stopped.slug}'s ${what} on runtime ${runtime} failed for a reason that may pass (${stopped.reason}): `
        + 'nothing was decided, and the next run tries again.';
      const stops = await recordStopped(pool, image, reason);
      log.warn('wasm-rolls', 'Runner roll stopped with no decision', { image: short, runtime, app: stopped.slug, err: stopped.reason, made, stops });
      // Stopping again and again is no longer a passing failure: the admins
      // are told once for this image, when it reaches STOPS_BEFORE_ALERT.
      if (stops === STOPS_BEFORE_ALERT) {
        await d.incidents.record(pool, {
          kind: d.incidents.KINDS.WASM_ROLL_HELD,
          detail: { why: reason.slice(0, 300), outcome: 'stopped', image: short, runtime, stops },
        });
      }
      return { stopped: reason, image: short, runtime, switched: rows.length, made, stops };
    }
    const current = failures.filter((f) => f.which === 'module');
    const previous = failures.filter((f) => f.which === 'previous_module');
    if (current.length && !(current.length <= MAX_FALL_BACKS && current.length * 4 < rows.length)) {
      const list = current.slice(0, 5).map((f) => `${f.row.slug}: ${f.reason}`).join('; ');
      const ids = [...new Set(current.map((f) => f.app_id))].sort((a, b) => a - b);
      return await hold(pool, d, { image, runtime, state, key: `apps:${ids.join(',')}`,
        reason: `${current.length} of ${rows.length} switched apps' modules cannot be made again or started on runtime ${runtime} (${list}).` });
    }
    for (const f of previous) await dropRollback(pool, d, f, runtime);
    for (const f of current) {
      await production.fallBack(config, pool, f.row, {
        sha: f.row.sha, generation: f.row.generation,
        reason: `Its module cannot be made again or started on the new runner runtime (${runtime}): ${f.reason}`,
      }, { incidents: d.incidents, ...(d.fallBackDeps || {}) });
    }
    await markReady(pool, image, runtime);
    await d.kubernetes.applyWasmProductionRunner(config, image);
    log.info('wasm-rolls', 'Runner roll done: production\'s Wasm runners take the new runtime', {
      image: short, runtime, switched: rows.length, made, fellBack: current.length, rollbacksDropped: previous.length,
      inconclusive: inconclusive.length,
    });
    return {
      ready: short, runtime, switched: rows.length, made,
      ...(current.length ? { fellBack: current.map((f) => f.app_id) } : {}),
      ...(inconclusive.length ? { inconclusive: inconclusive.map(({ app_id, which, reason }) => ({ app_id, which, reason })) } : {}),
      ...(previous.length ? { rollbacksDropped: previous.map((f) => f.app_id) } : {}),
    };
  } finally {
    if (rolling) await endRoll(pool).catch((err) => log.warn('wasm-rolls', 'Roll not marked over; the next run ends it', { err: err.message }));
    if (checking) await deleteCheckers(config, d);
  }
}

// Every check runner, deleted; one that stays is deleted by the next run.
async function deleteCheckers(config, d) {
  await d.kubernetes.deleteWasmCheckRunners(config).catch((err) => {
    log.warn('wasm-rolls', 'Check runner not deleted; the next roll deletes it', { err: err.message });
  });
}

// Whether a held roll's failures are gone: every switched app's current
// module has one made for the held runtime, so the ones that failed are off
// the list (an admin took them off, which releases the hold). A switched
// app released since, whose new module has nothing made yet, keeps it held
// until the retry. A hold from before the runtime was known (the check
// runner did not start) waits for the retry.
async function holdCleared(pool, state) {
  if (!state.rolling_runtime) return false;
  const rows = await switchedRows(pool, state.rolling_runtime);
  return rows.every((r) => r.module_ready);
}

// The check runner, started; a start that fails is tried once more.
// { origin, health } or { error }.
async function startChecker(config, image, d) {
  let last = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await d.kubernetes.startWasmCheckRunner(config, { image });
    } catch (err) {
      last = briefError(err);
      log.warn('wasm-rolls', 'The check runner did not start', { image: shortImage(image), attempt, err: last });
    }
  }
  return { error: `The check runner of the new runner image did not start: ${last}` };
}

// Held: production's runners keep the image they run, the switch goes on,
// and the admins are told once per hold: for this image, this kind of
// failure (`key`: 'checker', 'no_runtime', or 'apps:<the failing app ids>'),
// whatever the reason's words (a check runner's error names its Pod's
// address and how long it waited, which differ each retry).
async function hold(pool, d, { image, runtime, key, reason, state }) {
  const again = Boolean(state.held_at) && state.rolling_image === image && state.held_key === key;
  await recordHold(pool, image, runtime, key, reason);
  log.warn('wasm-rolls', 'Runner roll held', { image: shortImage(image), runtime, reason });
  if (!again) {
    await d.incidents.record(pool, {
      kind: d.incidents.KINDS.WASM_ROLL_HELD,
      detail: { why: String(reason).slice(0, 300), outcome: 'held', image: shortImage(image), runtime },
    });
  }
  return { held: reason, image: shortImage(image), ...(runtime ? { runtime } : {}) };
}

// A rollback module that does not make or start on the new runtime stops
// being one: rolling back to it would fail the same way. The app stays on
// its current module, and the admins hear of it.
async function dropRollback(pool, d, f, runtime) {
  const { rowCount } = await pool.query(
    `UPDATE wasm_production SET previous_module = NULL, updated_at = NOW() WHERE app_id = $1 AND previous_module = $2`,
    [f.app_id, f.mod]);
  if (!rowCount) return;
  log.warn('wasm-rolls', 'A rollback module was dropped: it does not run on the new runtime', { app: f.row.slug, runtime, reason: f.reason });
  await d.incidents.record(pool, {
    kind: production.INCIDENT_KIND, appId: f.app_id,
    detail: {
      why: `Its rollback module cannot be made again or started on the new runner runtime (${runtime}): ${f.reason}`.slice(0, 300),
      outcome: 'no_rollback', sha: f.row.sha || null,
    },
  });
}

// Switched apps whose module or rollback module, made for the ready runtime
// or the one being rolled to, started only inconclusively on its check (it
// threw for want of a database): partly checked, which the admins see.
async function inconclusiveApps(pool) {
  const { rows } = await pool.query(
    `SELECT w.app_id, a.slug, x.which, d.runtime, d.check_reason
       FROM wasm_production w JOIN apps a ON a.id = w.app_id
      CROSS JOIN LATERAL (VALUES ('module', w.module), ('previous_module', w.previous_module)) AS x(which, mod)
       JOIN wasm_made d ON d.from_sha = x.mod
       JOIN wasm_production_runtime r ON r.id = 1 AND d.runtime IN (r.ready_runtime, r.rolling_runtime)
      WHERE w.runtime = 'wasm' AND d.check_result = 'inconclusive'
      ORDER BY w.app_id, x.which, d.runtime`);
  return rows.map((r) => ({ appId: Number(r.app_id), slug: r.slug, which: r.which, runtime: r.runtime, reason: r.check_reason || null }));
}

/** What the admin API says of production's runner runtime (wasm-production.js adminPayload). */
async function adminPayload(pool) {
  const s = await readState(pool);
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  return {
    readyImage: s?.ready_image || null, readyRuntime: s?.ready_runtime || null, readyAt: iso(s?.ready_at),
    previousRuntime: s?.previous_runtime || null,
    rollingImage: s?.rolling_image || null, rollingRuntime: s?.rolling_runtime || null, rollingSince: iso(s?.rolling_since),
    heldReason: s?.held_reason || null, heldAt: iso(s?.held_at),
    stoppedReason: s?.stopped_reason || null, stoppedAt: iso(s?.stopped_at), stoppedCount: Number(s?.stopped_count || 0),
    inconclusive: s ? await inconclusiveApps(pool) : [],
  };
}

module.exports = {
  HOLD_RETRY_MS, CHECKS_AT_ONCE, PASSING_RETRY_MS, MAX_FALL_BACKS, STOPS_BEFORE_ALERT,
  readState, recordFirstReady, roll, adminPayload, switchedRows,
};
