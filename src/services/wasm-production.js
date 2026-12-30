'use strict';

// Wasm in production (runtime/wasm/README.md, "Production"): an admin
// switches an app, one at a time, from its own container to production's
// Wasm runners, a pool of their own beside the previews' ones
// (services/wasm-previews.js): no preview ever runs on them. Only apps
// that gave the same answers on both in the side-by-side check are meant to
// be listed; nothing here decides that.
//
//   THE LIST     wasm_production, one row per listed app: whether its
//                production address goes to the runners now ('wasm') or to
//                its container ('node'), which module serves, and what the
//                last try did. An admin adds and removes rows
//                (routes/admin.js); the `wasm-production` clock job does
//                the rest (src/workflow/clock/services.ts).
//   SWITCHING ON the commit production runs (apps.main_sha) is checked out,
//                built into a module on production's runners, the app's database gets
//                the data service's login, and its setup code runs once
//                against it, as a container's does at every boot. Only then
//                does the row say 'wasm', which routes its address to
//                production's runners (edge-gate.js), and once the gates have heard it the
//                container is put to sleep (production-sleep.hold).
//   RELEASES     a switched app's new commit is applied to its container
//                asleep (staging.js, `asleepAt`), and the clock job builds
//                and sets up its module before the route moves to it. A
//                build or setup that fails puts the app back on Node: the
//                row says 'node' with why, its container wakes, and the
//                admins see an Unexpected event (`wasm_fell_back`). The old
//                module never serves the new release.
//   ONE RUNTIME  while the row says 'wasm' the container stays asleep: a
//                wake is refused (production-sleep.wake), the sleep sweep
//                leaves it, and the clock job puts it back to sleep if a
//                deploy started it. Removing the app from the list, or a
//                fall back, routes the address back and wakes it, as a
//                sleeping app wakes today. Both runtimes use the one
//                database, so nothing written on either is lost.
//   THE PASS     signed with WASM_PROD_PASS_KEY, apart from the previews'
//                key, naming the app's production database. Production's
//                runners, which have no other key, check it with its public
//                half and send its database calls to the production data
//                service, which checks it again with that key alone, so no
//                preview pass opens a production database and no production
//                pass a twin. The platform calls those runners with a token
//                of their own (runnerToken), which no previews' runner has.
//   RUNTIMES     production's runners run the runner image last marked
//                ready, and a new runner runtime reaches them only after a
//                check runner made every switched app's module again on it
//                (services/wasm-rolls.js). While that roll is under way no
//                app is switched and no switched app moves to a new module:
//                the switch's write refuses, and the job asks again once the
//                roll is over. Each run of the job also has one switched
//                app's module made for the ready runtime when none is stored
//                yet (madeForReady), and an app whose module cannot be made
//                or started on it goes back to Node, with why.
//   THE LOGIN    `<db>_wasm` on the main server (db-manager.ensureWasmLogin),
//                its password derived from the database name with
//                WASM_PROD_DB_SECRET: it may only become the database's
//                owner role. The platform never changes the container's own
//                login or password. The login is closed (NOLOGIN) while
//                Wasm does not serve the app and is not about to: each run
//                of the job closes the others (closeLogins), and a switch
//                opens it again.
//
// What a pass carries is all the app gets: its name, address, the
// platform's origin, and the platform's settings its container gets from its
// tokens (platformEnv: the AI proxy, the platform API, file storage, groups),
// whose addresses production's runners let it call and nothing else private.
// Each switch and release reads the commit's server code first (`needs`): an
// app that needs app secrets, or uses what the runtime does not give it yet
// (Intl, timers, files the image build makes: wasm-compat.js), stays on Node
// with that reason. Packages and Node modules the runtime lacks (sockets, child
// processes) fail the module build. A value its server code keeps in memory
// between requests keeps it on Node too (wasm-state-guard.js), so a release
// that adds one goes back to Node with the variable named; what that reading
// cannot see is the side-by-side check's, with two instances, to keep off
// the list.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./logger');
const previews = require('./wasm-previews');

// Production's runners and data service, beside the previews' ones (kubernetes.js).
const RUNNER_NAME = 'usernode-wasm-prod-runner';
const DATA_NAME = 'usernode-wasm-prod-data';
// The runners that hold live rooms, and nothing else: a game's steps never
// wait behind, or hold up, a page's function calls (kubernetes.js,
// wasmRoomsManifest). A preview's rooms open on the previews' own runners.
const ROOMS_NAME = 'usernode-wasm-prod-rooms';
const MAX_APPS = 20;
// How long the gate's answer for a production address may be kept.
const CACHE_TTL_MS = 5 * 1000;
// The app gate keeps an anonymous decision this long (scripts/app-gate.js
// ANON_CACHE_MS): a switch waits for both, and a second, before it puts the
// container to sleep, so no gate still sends a request to it.
const GATE_DECISION_CACHE_MS = 5 * 1000;
const SETTLE_MS = CACHE_TTL_MS + GATE_DECISION_CACHE_MS + 1000;
const PASS_VERSION = 1;
// A request's pass outlives the request: the runner gives one 280 s
// (WASM_REQUEST_TIMEOUT_MS), and the data service checks the pass at every
// query, so one saving a long AI answer must still hold. A pass is bound to
// one app database whatever its age.
// The new framework's scopes beside them, as the previews sign them
// (wasm-previews.js, app-reviews/STEP2-BUILD-CONTRACT.md section 2).
const PASS_TTL_S = new Map([
  ['req', 300], ['setup', 300],
  ['tables', 60], ['fn', 300], ['watch', 1800], ['erase', 300], ['migrate', 600], ['room', 120],
]);
// An app's production database (db-manager.appDbName), short enough for its
// `<db>_wasm` login and `<db>_owner` role: never a name the preview side
// builds. The runner and the data service hold the same rule
// (runtime/wasm/common is_production_db).
const PRODUCTION_DB_RE = /^app_[a-z0-9_]+$/;
const PRODUCTION_DB_MAX_BYTES = 57;
const NOT_PRODUCTION_DB_RES = Object.freeze([
  /^app_[a-z0-9_]+_staging_s\d+_[0-9a-f]{6}_w$/,
  /_staging_[a-z0-9_]+_(?:[0-9a-f]{6}|latest)(?:_w)?$/,
  /_(?:shots|evidence)_[0-9a-f]{12}_[bh]$/,
  /_evsrc_[0-9a-f]{12}$/,
  /_stgtmpl(?:_next)?$/,
]);
// The runner's `none` answers for a project that builds no stylesheet
// (runner/src/stylesheet.rs plan): its tree is what its container serves.
const NO_STYLESHEET_BUILD = Object.freeze(['the project has no package.json', 'package.json has no build script']);
const INCIDENT_KIND = 'wasm_fell_back';
const SHA_RE = /^[0-9a-f]{40}$/;
const MODULE_RE = /^[0-9a-f]{64}$/;

function dbManager() { return require('./db-manager'); }

// ── Whether this deploy can ─────────────────────────────────────────────

/**
 * { on, why }: whether a switched app is served from Wasm here: what the
 * gate (signing its passes) and production sleep (holding its container)
 * need. WASM_PRODUCTION=on, the runners (Wasm previews on), the app gate,
 * production sleep, and the production pass key. Every platform Pod has
 * these, so the web Pods' gate and the conductor's sleep agree. `why` says
 * what is missing.
 */
function servingState(config) {
  const value = config?.wasmProduction?.mode ?? process.env.WASM_PRODUCTION ?? 'off';
  if (String(value).trim().toLowerCase() !== 'on') return { on: false, why: 'WASM_PRODUCTION is off' };
  if (!previews.deployOn(config)) return { on: false, why: 'the runners are off (WASM_PREVIEWS)' };
  if ((config?.kubernetes?.appGate ?? process.env.APP_GATE) !== 'on') return { on: false, why: 'the app gate is off (APP_GATE)' };
  let sleep;
  try { sleep = require('./production-sleep').policy(config); } catch (err) { return { on: false, why: err.message }; }
  if (!sleep.supported) return { on: false, why: 'production sleep is not supported here' };
  if (!process.env.WASM_PROD_PASS_KEY) return { on: false, why: 'WASM_PROD_PASS_KEY is not set' };
  return { on: true, why: null };
}

/**
 * { on, why }: whether apps can be switched here: serving, and the
 * conductor's own two, the Wasm logins' secret and the main database's
 * address. Only the conductor holds the secret (the platform chart); where
 * it reads off, the wasm-production job puts every switched app back on
 * Node, which the gate then follows.
 */
function deployState(config) {
  const serving = servingState(config);
  if (!serving.on) return serving;
  if (String(process.env.WASM_PROD_DB_SECRET || '').length < 32) return { on: false, why: 'WASM_PROD_DB_SECRET is not set (32 characters at least)' };
  if (!String(process.env.WASM_PROD_PG_HOST || '').trim()) return { on: false, why: 'WASM_PROD_PG_HOST is not set' };
  return { on: true, why: null };
}

// Whether a switched app is served from Wasm (servingState). No config: the
// process's own environment, read on every production request by the gate,
// which does not change.
let envState = null;
function configured(config = null) {
  if (config) return servingState(config).on;
  if (!envState) envState = servingState(null);
  return envState.on;
}

// ── Names ────────────────────────────────────────────────────────────────

function isProductionDb(name) {
  const value = String(name || '');
  return PRODUCTION_DB_RE.test(value) && Buffer.byteLength(value) <= PRODUCTION_DB_MAX_BYTES
    && !NOT_PRODUCTION_DB_RES.some((re) => re.test(value));
}

/** The app's production database when it can be served from Wasm, else null. */
function productionDb(slug) {
  const db = dbManager().appDbName(String(slug || ''));
  return isProductionDb(db) ? db : null;
}

/**
 * The platform's settings a production container gets from its tokens
 * (app-llm-env.js, app-storage-env.js, app-groups-env.js): the AI proxy
 * and the platform API on one token, file storage, the groups API. `app`
 * carries `llm_proxy_token`, `storage_api_token` and `groups_api_token`;
 * one that is missing leaves its settings out, as a container's deploy
 * does when it cannot read it. Production's runners let an app's calls
 * through to these addresses only (WASM_PLATFORM_URL, runner fetch.rs).
 */
function platformEnv(app) {
  const env = {};
  if (app?.llm_proxy_token) {
    const llm = require('./app-llm-env');
    Object.assign(env, {
      USERNODE_LLM_PROXY_URL: llm.llmProxyBaseUrl(),
      USERNODE_LLM_PROXY_TOKEN: String(app.llm_proxy_token),
      USERNODE_PLATFORM_API_URL: llm.platformApiBaseUrl(),
      USERNODE_PLATFORM_API_V1_URL: `${llm.platformApiBaseUrl()}/v1`,
    });
  }
  if (app?.storage_api_token) {
    env.USERNODE_STORAGE_URL = require('./app-storage-env').storageBaseUrl();
    env.USERNODE_STORAGE_TOKEN = String(app.storage_api_token);
  }
  if (app?.groups_api_token) {
    env.USERNODE_GROUPS_URL = require('./app-groups-env').groupsBaseUrl();
    env.USERNODE_GROUPS_TOKEN = String(app.groups_api_token);
  }
  return env;
}

/**
 * What the app finds in process.env beside what the runner sets: a twin's
 * names, and the platform's settings its container would get.
 */
function appEnv(app) {
  return { ...previews.twinEnv(app), ...platformEnv(app) };
}

/** The app's three tokens, made where it has none yet, as a production deploy makes them. */
async function platformTokens(pool, appId) {
  const settled = await Promise.allSettled([
    require('./app-llm-env').ensureLlmProxyToken(pool, appId),
    require('./app-storage-env').ensureStorageApiToken(pool, appId),
    require('./app-groups-env').ensureGroupsApiToken(pool, appId),
  ]);
  const [llm, storage, groups] = settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
  return { llm_proxy_token: llm, storage_api_token: storage, groups_api_token: groups };
}

// ── Passes ───────────────────────────────────────────────────────────────

function rawPublic(key) {
  const der = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32).toString('base64');
}

let signingKey = null;
function passKey() {
  if (signingKey) return signingKey;
  const pem = process.env.WASM_PROD_PASS_KEY || '';
  if (!pem) throw new Error('WASM_PROD_PASS_KEY is not set; no app can serve from Wasm in production');
  const key = crypto.createPrivateKey(pem.includes('BEGIN') ? pem : Buffer.from(pem, 'base64').toString('utf8'));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('WASM_PROD_PASS_KEY must be an Ed25519 key');
  // One key for both would let a preview pass open a production database.
  if (process.env.WASM_PASS_KEY && rawPublic(key) === previews.passPublicKey()) {
    throw new Error("WASM_PROD_PASS_KEY must not be the previews' WASM_PASS_KEY");
  }
  signingKey = key;
  return key;
}

/** The raw 32-byte public half, base64: what runners and the production data service check with. */
function passPublicKey() {
  return rawPublic(passKey());
}

/**
 * Production's runners' token, between them and the platform (build, setup,
 * and their module reads): an HMAC of a fixed name with the production pass
 * key, which only the platform holds. The previews' runners have their own
 * (WASM_RUNNER_TOKEN) and can derive nothing from it, so one of them that
 * reached production's runners still could not have them build or set up.
 */
function runnerToken() {
  const der = passKey().export({ format: 'der', type: 'pkcs8' });
  return crypto.createHmac('sha256', der).update('usernode-wasm-prod-runner-token').digest('hex');
}

/**
 * A pass for one request to a switched app (`scope` 'req') or for its
 * setup ('setup'): the app, its module, its production database, and who
 * is signed in. No preview (`ses` 0).
 */
function signPass({
  appId, moduleHash = null, db, userId = null, scope = 'req', env = null,
  username = null, role = null, declHash = null, visitor = false, release = null,
}, { now = Date.now() } = {}) {
  if (!PASS_TTL_S.has(scope)) throw new Error(`Unknown pass scope ${scope}`);
  if ((scope === 'req' || scope === 'setup' || scope === 'fn' || scope === 'room') && !MODULE_RE.test(String(moduleHash || ''))) {
    throw new Error('A pass names its module by its SHA-256');
  }
  if (!isProductionDb(db)) throw new Error("A production pass names an app's production database");
  const claims = previews.passClaims({
    appId, ses: 0, moduleHash, db, userId, scope, env, username, role, declHash, visitor, release,
  }, { now, ttl: PASS_TTL_S });
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.sign(null, Buffer.from(body), passKey()).toString('base64url');
  return `${body}.${sig}`;
}

// ── The data service's login ─────────────────────────────────────────────

/** WASM_PROD_DB_SECRET, never the previews' one. */
function dbSecret() {
  const secret = process.env.WASM_PROD_DB_SECRET || '';
  if (secret.length < 32) throw new Error('WASM_PROD_DB_SECRET is not set (32 characters at least)');
  if (secret === process.env.WASM_DB_SECRET) throw new Error("WASM_PROD_DB_SECRET must not be the previews' WASM_DB_SECRET");
  return secret;
}

/** hex(HMAC-SHA256(WASM_PROD_DB_SECRET, db)): set here, derived by the production data service. */
function dbPassword(db) {
  if (!isProductionDb(db)) throw new Error("Only an app's production database gets a Wasm login");
  return crypto.createHmac('sha256', dbSecret()).update(db).digest('hex');
}

function makeLogin(db) {
  return dbManager().ensureWasmLogin(db, dbPassword(db));
}

// ── What the gate reads ──────────────────────────────────────────────────

// pool → { at, apps: Map<appId, { mod, db, env }>, going }
const serving = new WeakMap();

async function readServing(pool) {
  const { rows } = await pool.query(
    `SELECT w.app_id, w.module, a.slug, a.name, a.llm_proxy_token, a.storage_api_token, a.groups_api_token
       FROM wasm_production w JOIN apps a ON a.id = w.app_id
      WHERE w.runtime = 'wasm' AND a.status = 'running' AND a.self_hosted IS NOT TRUE`);
  const apps = new Map();
  for (const r of rows) {
    const db = productionDb(r.slug);
    if (db && MODULE_RE.test(String(r.module || ''))) apps.set(Number(r.app_id), { mod: r.module, db, env: appEnv(r) });
  }
  return apps;
}

/**
 * The module and database an app's production address is served from now,
 * or null for its container. Read once every CACHE_TTL_MS for all switched
 * apps. A failed read keeps the last answer; with none it throws, as the
 * gate's other reads of the same database would.
 */
async function servingFor(pool, appId) {
  if (!configured()) return null;
  let cache = serving.get(pool);
  if (!cache) serving.set(pool, cache = { at: -Infinity, apps: null, going: null });
  if (Date.now() - cache.at >= CACHE_TTL_MS) {
    if (!cache.going) {
      cache.going = readServing(pool).then((apps) => {
        cache.apps = apps;
        cache.at = Date.now();
      }).catch((err) => {
        if (!cache.apps) throw err;
        log.warn('wasm-production', 'Switched apps not read; the gate keeps its last answer', { err: err.message });
      }).finally(() => { cache.going = null; });
    }
    await cache.going;
  }
  return cache.apps.get(Number(appId)) || null;
}

/**
 * The ready addresses of production's runners, read from their headless
 * Service (wasm-runner-choice.js): [] when none is listed or the name does
 * not resolve. The platform's own calls to a switched app pick among them as
 * the gate does (application-runtime productionTarget).
 */
async function runnerAddresses(config, { lookupRunners = require('./wasm-runner-choice').lookupRunners } = {}) {
  return lookupRunners(require('./kubernetes').wasmRunnerHost(config, { production: true, pods: true }));
}

/** The ids of apps whose container Wasm keeps asleep (none where Wasm in production is off). */
async function heldIds(config, pool) {
  if (!configured(config)) return new Set();
  const { rows } = await pool.query(`SELECT app_id FROM wasm_production WHERE runtime = 'wasm'`);
  return new Set(rows.map((r) => Number(r.app_id)));
}

// ── The list ─────────────────────────────────────────────────────────────

async function listRows(pool, appId = null) {
  const { rows } = await pool.query(
    `SELECT w.app_id, w.runtime, w.module, w.sha, w.previous_module, w.wasm_since, w.module_since, w.generation,
            w.tried_sha, w.tried_generation, w.error, w.failed_at, w.updated_at,
            a.id, a.slug, a.name, a.repo_url, a.status, a.self_hosted, a.runtime_kind, a.runtime_name,
            lower(a.main_sha) AS main_sha, a.deploy_state
       FROM wasm_production w JOIN apps a ON a.id = w.app_id
      WHERE $1::int IS NULL OR w.app_id = $1::int
      ORDER BY w.app_id`, [appId]);
  return rows.map((r) => ({ ...r, app_id: Number(r.app_id), id: Number(r.id), generation: Number(r.generation),
    tried_generation: r.tried_generation == null ? null : Number(r.tried_generation) }));
}

/** null when acceptable, else the reason: a list of project ids. */
function validate(value) {
  if (!Array.isArray(value)) return 'apps must be a list of project ids.';
  if (value.length > MAX_APPS) return `At most ${MAX_APPS} apps can serve from Wasm in production.`;
  if (!value.every((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0)) return 'apps must be project ids.';
  return null;
}

/**
 * Why an app cannot serve from Wasm in production, from what the platform
 * knows of it without its source, or null. `app` is an apps row.
 */
function refusal(config, app) {
  if (!app) return 'It is not a project.';
  if (app.self_hosted) return 'Homeroom itself is not served from Wasm.';
  if (app.status !== 'running') return 'It is not running.';
  if (app.runtime_kind !== 'kubernetes') return 'Its container does not run on Kubernetes.';
  if (!productionDb(app.slug)) return 'Its database name is too long for a Wasm login.';
  let sleep;
  try { sleep = require('./production-sleep').policy(config); } catch { sleep = { excluded: {} }; }
  if (sleep.excluded[app.id]) return `It is kept awake (APP_SLEEP_EXCLUDED_APPS: ${sleep.excluded[app.id]}).`;
  return null;
}

// Where a row stands, for the admin page.
function stateOf(row) {
  const commit = row.main_sha;
  const tried = row.tried_generation === row.generation && row.tried_sha === commit;
  if (row.runtime === 'wasm') return row.sha === commit ? 'wasm' : 'releasing';
  if (tried) return 'failed';
  return 'switching';
}

const iso = (v) => (v ? new Date(v).toISOString() : null);

/**
 * What the admin API answers: whether this deploy serves switched apps
 * (read on a web Pod, which has no Wasm login secret: an app the conductor
 * cannot switch says why in its own row), and each listed app's state.
 */
async function adminPayload(pool, config) {
  const state = servingState(config);
  const rows = await listRows(pool);
  return {
    deploy: state.on ? 'on' : 'off',
    why: state.why,
    max: MAX_APPS,
    // Production's runner runtime: the image they may run, a roll under way
    // or held (services/wasm-rolls.js).
    runtime: await require('./wasm-rolls').adminPayload(pool),
    apps: rows.map((r) => ({
      id: r.app_id, slug: r.slug, name: r.name,
      runtime: r.runtime, state: stateOf(r),
      module: r.module || null, sha: r.sha || null, previousModule: r.previous_module || null,
      commit: r.main_sha || null,
      wasmSince: iso(r.wasm_since), moduleSince: iso(r.module_since),
      error: r.error || null, failedAt: iso(r.failed_at), updatedAt: iso(r.updated_at),
    })),
  };
}

/**
 * The admin's list, as a whole: apps not listed yet get a row (the clock
 * job switches them on), and listed apps left out are switched off and
 * their row removed. Answers { added, removed }.
 */
async function applyList(config, pool, { ids, actorId = null }, { deps = {} } = {}) {
  const wanted = new Set(ids.map(Number));
  const { rows } = await pool.query('SELECT app_id FROM wasm_production');
  const have = new Set(rows.map((r) => Number(r.app_id)));
  const added = [...wanted].filter((id) => !have.has(id));
  const removed = [...have].filter((id) => !wanted.has(id));
  for (const id of added) {
    // Its generation is the sequence's next (the column's default): an app
    // put back after it was taken off never reuses the one its earlier row
    // had, whose clock item is already finished.
    await pool.query('INSERT INTO wasm_production (app_id) VALUES ($1) ON CONFLICT (app_id) DO NOTHING', [id]);
  }
  for (const id of removed) await switchOff(config, pool, id, { deps });
  if (added.length || removed.length) {
    log.info('wasm-production', 'Wasm production list changed', { added, removed, by: actorId });
  }
  return { added, removed };
}

/**
 * "Try again": the app's switch is tried once more, on the commit production
 * runs. Its new generation comes from the sequence a new row's does
 * (migration wasm-production-generations.sql), so no row of an app ever
 * names a clock item an earlier one finished.
 */
async function retry(pool, appId) {
  const { rowCount } = await pool.query(
    `UPDATE wasm_production SET generation = nextval('wasm_production_generation_seq'), error = NULL, failed_at = NULL,
            updated_at = NOW()
      WHERE app_id = $1`, [appId]);
  return rowCount > 0;
}

/** An app left out of the list: its row goes, and its container wakes if Wasm served it. */
async function switchOff(config, pool, appId, { deps = {} } = {}) {
  const { rows: [gone] } = await pool.query(
    'DELETE FROM wasm_production WHERE app_id = $1 RETURNING runtime', [appId]);
  if (gone?.runtime === 'wasm') {
    log.info('wasm-production', 'App back on Node', { appId });
    await wakeContainer(pool, appId, deps);
  }
  return gone ? gone.runtime : null;
}

async function wakeContainer(pool, appId, deps) {
  const sleep = deps.productionSleep || require('./production-sleep');
  await sleep.askWake(pool, appId, { deps: deps.sleepDeps || {} }).catch((err) => {
    // The next visit wakes it, as any sleeping app's does.
    log.warn('wasm-production', 'Wake not asked; the next visit wakes the container', { appId, err: err.message });
  });
}

/**
 * Back on Node, with why: an app whose switch or release failed. Its row
 * stays, so the admin page says why, and that commit is not tried again in
 * this generation. If Wasm served it, its container wakes and the admins
 * hear of it (an Unexpected event).
 */
async function fallBack(config, pool, row, { sha, generation, reason }, deps = {}) {
  const { rows: [r] } = await pool.query(
    `UPDATE wasm_production w SET runtime = 'node', tried_sha = $3, tried_generation = $2, error = $4,
            failed_at = NOW(), updated_at = NOW()
       FROM (SELECT app_id, runtime FROM wasm_production WHERE app_id = $1 FOR UPDATE) o
      WHERE w.app_id = o.app_id AND w.generation = $2
     RETURNING o.runtime AS was`, [row.app_id, generation, sha, String(reason).slice(0, 600)]);
  if (!r) return null;
  if (r.was === 'wasm') {
    log.warn('wasm-production', 'App fell back to Node', { app: row.slug, sha: String(sha || '').slice(0, 7), reason });
    await (deps.incidents || require('./platform-incidents')).record(pool, {
      kind: INCIDENT_KIND, appId: row.app_id,
      detail: { why: String(reason).slice(0, 300), outcome: 'node', sha: sha || null },
    });
    await wakeContainer(pool, row.app_id, deps);
  } else {
    log.warn('wasm-production', 'App not switched to Wasm', { app: row.slug, sha: String(sha || '').slice(0, 7), reason });
  }
  return r.was;
}

// ── The clock job ────────────────────────────────────────────────────────

/**
 * A run of the `wasm-production` clock job. Each listed app owed a switch
 * (on, or to its new release's module) is a target, once per generation and
 * commit; an app still deploying waits for its release. A switched app whose
 * container is not asleep (a deploy that started it) is put back to sleep.
 * Where this deploy cannot serve from Wasm, every switched app goes back to
 * Node.
 */
async function look(config, pool, { deps = {} } = {}) {
  const state = deployState(config);
  const rows = await listRows(pool);
  const summary = { listed: rows.length, wasm: 0, held: 0, items: [] };
  const runtime = await require('./wasm-rolls').readState(pool);
  const rolling = Boolean(runtime?.rolling_since);
  // A switch the roll refused finished with its target's generation used:
  // when a roll ends (ready or held) the generation names it, so what it
  // refused is asked for again.
  const at = (v) => (v ? new Date(v).getTime() || 0 : 0);
  const ended = Math.max(at(runtime?.ready_at), at(runtime?.held_at));
  const epoch = ended ? `-r${Math.floor(ended / 1000)}` : '';
  if (!state.on) {
    for (const r of rows.filter((x) => x.runtime === 'wasm')) {
      await fallBack(config, pool, r, { sha: r.sha, generation: r.generation, reason: `Wasm in production is off on this deploy: ${state.why}` }, deps);
    }
    // Nothing is served from Wasm here: every login is closed.
    const closed = await closeLogins(pool, new Set(), deps);
    return { off: true, why: state.why, listed: rows.length, ...(closed.length ? { closed } : {}) };
  }
  for (const r of rows) {
    if (r.runtime === 'wasm') summary.wasm += 1;
    if (r.deploy_state === 'deploying' || !SHA_RE.test(String(r.main_sha || ''))) continue;
    const tried = r.tried_generation === r.generation && r.tried_sha === r.main_sha;
    if (r.runtime === 'wasm' && r.sha === r.main_sha) {
      if (await keepAsleep(config, pool, r, deps)) summary.held += 1;
    } else if (!tried && !rolling) {
      summary.items.push({
        target: `app:${r.app_id}`, gen: `g${r.generation}-${r.main_sha}${epoch}`,
        input: { appId: r.app_id, generation: r.generation, sha: r.main_sha },
      });
    }
  }
  if (rolling) summary.rolling = true;
  else if (runtime?.ready_runtime) {
    const made = await madeForReady(config, pool, runtime.ready_runtime, deps);
    if (made) summary.made = made;
  }
  const closed = await closeLogins(pool, loginsKept(rows), deps);
  if (closed.length) summary.closed = closed;
  return summary;
}

/**
 * One switched app whose module has nothing made for the ready runtime
 * (`runtime`): made again and started on production's runners
 * (POST /_wasm/check), and stored, so a runner fetches it instead of making
 * it on a request. A module built while production's runners still rolled
 * to that runtime is one; the roll made all the others. A module that cannot
 * be made or started puts its app back on Node with why, rather than a
 * runner answering its requests with an error nobody is told of. A failure
 * that may pass (no answer, a runner of the old runtime still serving) is
 * asked again on a later run. At most one a run, the app tried longest ago
 * first (wasm_production.runtime_tried_at, marked before it is asked), so
 * one module whose making keeps failing never holds up the others; never
 * throws.
 */
async function madeForReady(config, pool, runtime, deps = {}) {
  let row;
  try {
    ({ rows: [row] } = await pool.query(
      `SELECT w.app_id, w.module, w.sha, w.generation, a.slug, a.name, a.llm_proxy_token, a.storage_api_token, a.groups_api_token
         FROM wasm_production w JOIN apps a ON a.id = w.app_id
         LEFT JOIN wasm_modules m ON m.sha256 = w.module
        WHERE w.runtime = 'wasm' AND w.module IS NOT NULL AND m.runtime IS DISTINCT FROM $1
          AND NOT EXISTS (SELECT 1 FROM wasm_made d WHERE d.from_sha = w.module AND d.runtime = $1)
        ORDER BY w.runtime_tried_at NULLS FIRST, w.app_id LIMIT 1`, [runtime]));
    if (!row) return null;
    await pool.query('UPDATE wasm_production SET runtime_tried_at = NOW() WHERE app_id = $1', [row.app_id]);
    const wasmRuntime = require('./wasm-runtime');
    const origin = deps.runnerOrigin ? deps.runnerOrigin(config) : require('./kubernetes').wasmRunnerOrigin(config, { production: true });
    const got = await (deps.check || wasmRuntime.checkModule)({
      origin, mod: row.module, app: Number(row.app_id), runtime, env: { ...appEnv(row), USERNODE_ENV: 'production' },
    });
    if (got.ok) {
      // An inconclusive start (it threw only for want of a database) passes;
      // it is kept with its reason, which the admin API lists.
      const check = got.check || 'started';
      await (deps.storeMade || wasmRuntime.storeMade)(pool, {
        from: row.module, runtime: got.runtime, bytes: got.bytes, appId: row.app_id, check, checkReason: got.checkReason || null,
      });
      log.info('wasm-production', "A switched app's module made for the ready runtime", {
        app: row.slug, runtime, made: got.made, check, ...(check === 'inconclusive' ? { reason: got.checkReason || null } : {}),
      });
      return { app: Number(row.app_id), made: true, ...(check === 'inconclusive' ? { inconclusive: got.checkReason || 'no reason given' } : {}) };
    }
    if (!got.refused) {
      log.warn('wasm-production', "A switched app's module not made for the ready runtime yet", { app: row.slug, runtime, err: got.reason });
      return { app: Number(row.app_id), waits: got.reason };
    }
    await fallBack(config, pool, { ...row, app_id: Number(row.app_id) }, {
      sha: row.sha, generation: Number(row.generation),
      reason: `Its module cannot be made again or started on production's runner runtime (${runtime}): ${got.reason}`,
    }, deps);
    return { app: Number(row.app_id), fellBack: true };
  } catch (err) {
    log.warn('wasm-production', 'Switched modules not checked for the ready runtime', { err: err.message });
    return null;
  }
}

// The databases whose Wasm login stays open: those Wasm serves, and those
// whose switch is owed or under way (a switch opens its login before it
// sets the app up, and a switch in flight was owed when these rows were
// read). An app that failed on this commit, or left the list, has its
// login closed until Try again, a release or the list brings it back.
function loginsKept(rows) {
  const kept = new Set();
  for (const r of rows) {
    const tried = r.tried_generation === r.generation && r.tried_sha === r.main_sha;
    const db = productionDb(r.slug);
    if (db && (r.runtime === 'wasm' || !tried)) kept.add(db);
  }
  return kept;
}

// Closes every open Wasm login but those kept: whoever learns the
// production secret can log in only where Wasm serves now. A failure is
// logged and tried again on the next run; it never holds up the job.
async function closeLogins(pool, kept, deps = {}) {
  const logins = deps.logins || dbManager();
  let open;
  try { open = await logins.openWasmLogins(pool); } catch (err) {
    log.warn('wasm-production', 'Could not read the open Wasm logins', { err: err.message });
    return [];
  }
  const closed = [];
  for (const db of open) {
    if (kept.has(db)) continue;
    try {
      await logins.closeWasmLogin(db);
      closed.push(db);
    } catch (err) {
      log.warn('wasm-production', 'Could not close a Wasm login', { db, err: err.message });
    }
  }
  if (closed.length) log.info('wasm-production', 'Wasm logins closed', { closed });
  return closed;
}

// A switched app's container, put back to sleep when something started it.
// Answers whether it is asleep now. Never throws: the next run tries again.
async function keepAsleep(config, pool, row, deps) {
  try {
    const kubernetes = deps.kubernetes || require('./kubernetes');
    const inspected = await kubernetes.inspectApplication(config, row.runtime_name);
    if (inspected?.asleep) return true;
    await (deps.productionSleep || require('./production-sleep')).hold(config, pool, row.app_id, { deps: deps.sleepDeps || {} });
    log.warn('wasm-production', 'A switched app\'s container was running; put back to sleep', { app: row.slug });
    return true;
  } catch (err) {
    log.warn('wasm-production', 'A switched app\'s container could not be put to sleep', { app: row.slug, err: err.message });
    return false;
  }
}

/** The commit's tree, fetched by its SHA, as a production deploy's clone reads it. */
async function checkoutCommit(app, sha, dir) {
  const docker = require('./docker');
  const repoRef = require('./repo-ref');
  if (!app.repo_url) throw new Error('The project has no repository');
  const { owner, repo } = repoRef.ownerRepo(app.repo_url) || {};
  if (!owner || !repo) throw new Error('Could not parse repo URL');
  const cloneUrl = await require('./github').getCloneUrl(owner, repo);
  const local = (args, options) => docker.execFileAsync('git', args, options);
  const remote = require('./project-source').checkoutGit(app.repo_url, cloneUrl, local);
  await local(['init', '--quiet', dir], { timeout: 30000 });
  await remote(['-C', dir, 'fetch', '--quiet', '--depth', '1', '--no-tags', cloneUrl, sha], { timeout: 120000 });
  await local(['-C', dir, 'checkout', '--quiet', '--detach', sha], { timeout: 30000 });
  await remote(['-C', dir, 'submodule', 'update', '--init', '--recursive', '--depth', '1'], { timeout: 120000 })
    .catch(() => {});
}

/**
 * What the app needs that Wasm does not give it, from its source: the app
 * secrets its dapp.json declares that its container would get a value for
 * (stored, the platform's, or a default), then what its server code uses
 * that the runtime lacks (wasm-compat.js), then values its server code keeps
 * in memory between requests, which each warm instance would keep apart
 * (wasm-state-guard.js). null when none.
 */
async function needs(config, pool, app, dir) {
  const manifest = require('./app-manifest').read(dir);
  const secrets = require('./app-secrets');
  const stored = await secrets.getRawValues(pool, app.id, config.dataEncryptionKey);
  const merged = secrets.mergeForDeploy(manifest, stored, secrets.platformDefaultsFromEnv());
  const used = (manifest.secrets || []).map((s) => s.key).filter((k) => merged.env[k] != null);
  if (used.length) return `It uses app secrets, which Wasm does not give it (${used.slice(0, 5).join(', ')}).`;
  if (merged.missingRequired.length) return `It needs app secrets, which Wasm does not give it (${merged.missingRequired.slice(0, 5).join(', ')}).`;
  return require('./wasm-compat').verdict(dir) || require('./wasm-state-guard').verdict(dir);
}

// Production's own stylesheet, while its container is awake and runs this
// commit (switching on): sent beside the source, as a twin gets its Node
// preview's. None when it is asleep: the runner makes its own, or cannot.
async function productionStylesheet(config, app) {
  const runtime = require('./application-runtime');
  const ref = runtime.productionRef(config, app);
  const inspected = await runtime.inspect(config, ref).catch(() => null);
  if (!inspected || inspected.asleep || inspected.status !== 'running') return null;
  return require('./wasm-runtime').nodeStylesheet(config, ref, { retriesMs: [] }).catch(() => null);
}

/**
 * null when the module has the stylesheet its container serves, else why
 * not. One the runner cannot make is taken from the running container,
 * which a released app's (asleep, never run on that commit) cannot give.
 */
function stylesheetVerdict(built) {
  if (built.stylesheet === 'built' || built.stylesheet === 'sent') return null;
  const why = String(built.stylesheetReason || built.stylesheet || 'none');
  if (built.stylesheet === 'none' && NO_STYLESHEET_BUILD.some((reason) => why.startsWith(reason))) return null;
  return `The runner cannot make its stylesheet (${why}), and no running container of this commit gave it one: `
    + 'with the app awake on Node, Try again.';
}

async function runSetup(config, { app, db, moduleHash }) {
  const pass = signPass({ appId: app.id, moduleHash, db, scope: 'setup', env: appEnv(app) });
  return require('./wasm-runtime').runSetup(config, pass, { what: 'Its', production: true });
}

const DEFAULT_DEPS = Object.freeze({
  checkout: checkoutCommit,
  needs,
  stylesheet: productionStylesheet,
  build: (config, pool, options) => require('./wasm-runtime').buildModule(config, pool, { ...options, production: true }),
  makeLogin,
  setup: runSetup,
  tokens: platformTokens,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  hold: (config, pool, appId) => require('./production-sleep').hold(config, pool, appId),
});

function briefError(err) {
  return String(err?.message || err || 'failed').replace(/\s+/g, ' ').trim().slice(0, 600);
}

/**
 * One target of the clock job: switch the app to Wasm on `sha`, or move it
 * to that release's module. Every failure leaves it on Node, with why (a
 * fall back when Wasm served it). Throws only to wait for a release under
 * way, which the clock tries again.
 */
async function switchApp(config, pool, { appId, generation, sha }, { deps = {} } = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const [row] = await listRows(pool, Number(appId));
  if (!row || row.generation !== Number(generation) || row.main_sha !== sha) return { skipped: 'moved_on' };
  if (!deployState(config).on) return { skipped: 'off' };
  if (row.deploy_state === 'deploying') throw new Error('It waits for the release under way');
  // A runner roll under way: nothing moves until it is over, and the job
  // asks again then (look).
  if ((await require('./wasm-rolls').readState(pool))?.rolling_since) return { skipped: 'rolling' };
  const was = row.runtime;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `usernode-wasm-prod-${row.app_id}-`));
  const started = Date.now();
  try {
    const refused = refusal(config, row);
    if (refused) throw new Error(refused);
    const db = productionDb(row.slug);
    await d.checkout(row, sha, dir);
    const missing = await d.needs(config, pool, row, dir);
    if (missing) throw new Error(missing);
    // Released while on Wasm, its container is asleep and never ran this commit.
    const stylesheet = was === 'node' ? await d.stylesheet(config, row) : null;
    const built = await d.build(config, pool, { app: row, sourceDir: dir, stylesheet });
    const style = stylesheetVerdict(built);
    if (style) throw new Error(style);
    await d.makeLogin(db);
    const tokens = await d.tokens(pool, row.app_id);
    const setup = await d.setup(config, { app: { ...row, ...tokens }, db, moduleHash: built.moduleHash });
    const { rows: [moved] } = await pool.query(
      `UPDATE wasm_production w SET runtime = 'wasm',
              previous_module = CASE WHEN w.module IS DISTINCT FROM $3 THEN w.module ELSE w.previous_module END,
              module_since = CASE WHEN w.module IS DISTINCT FROM $3 THEN NOW() ELSE w.module_since END,
              wasm_since = CASE WHEN w.runtime = 'node' THEN NOW() ELSE w.wasm_since END,
              module = $3, sha = $4, tried_sha = $4, tried_generation = w.generation,
              error = NULL, failed_at = NULL, updated_at = NOW()
         FROM apps a
        WHERE w.app_id = $1 AND w.generation = $2 AND a.id = w.app_id AND lower(a.main_sha) = $4
          AND a.deploy_state IS DISTINCT FROM 'deploying'
          AND NOT EXISTS (SELECT 1 FROM wasm_production_runtime WHERE rolling_since IS NOT NULL)
       RETURNING w.app_id`, [row.app_id, row.generation, built.moduleHash, sha]);
    // Taken off the list, tried again, released meanwhile, or a runner roll
    // began (services/wasm-rolls.js): the next run decides.
    if (!moved) return { skipped: 'moved_on' };
    log.info('wasm-production', was === 'node' ? 'App switched to Wasm' : 'Switched app on its new release', {
      app: row.slug, sha: sha.slice(0, 7), module: built.moduleHash.slice(0, 12), size: built.size,
      stylesheet: built.stylesheet, setupMs: setup?.ms ?? null, ms: Date.now() - started,
    });
    if (was === 'node') {
      // Once every gate sends its address to the runners, the container sleeps.
      await d.sleep(SETTLE_MS);
      await Promise.resolve().then(() => d.hold(config, pool, row.app_id)).catch((err) => {
        log.warn('wasm-production', 'Container not put to sleep yet; the next run tries again', { app: row.slug, err: briefError(err) });
      });
    }
    return { switched: true, module: built.moduleHash, sha };
  } catch (err) {
    const reason = briefError(err);
    await fallBack(config, pool, row, { sha, generation: row.generation, reason }, d);
    return { switched: false, error: reason };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function _resetForTest() {
  signingKey = null;
  envState = null;
}

module.exports = {
  RUNNER_NAME, ROOMS_NAME, DATA_NAME, MAX_APPS, CACHE_TTL_MS, SETTLE_MS, INCIDENT_KIND,
  servingState, deployState, configured, isProductionDb, productionDb, appEnv, platformEnv,
  signPass, passPublicKey, runnerToken, dbSecret, dbPassword, makeLogin,
  servingFor, runnerAddresses, heldIds,
  validate, refusal, adminPayload, applyList, retry, switchOff, fallBack,
  look, madeForReady, switchApp, stylesheetVerdict, needs, checkoutCommit,
  _resetForTest,
};
