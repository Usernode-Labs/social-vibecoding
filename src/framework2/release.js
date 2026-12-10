'use strict';

// A release builds and stores a commit's frontend, applies its additive table
// declarations and moves the serving pointer. A preview uses a fresh database
// for that attempt. The workflow records steps so an interrupted release resumes.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const D = require('./declarations');
const frontendBuild = require('./frontend-build');
const tablesOnly = require('./tables-only');

const MANIFEST = 'dapp.json';
const MIGRATION_RE = /^migrations\/([^/]+\.sql)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const DB_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_TREE_FILES = 5000;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
// The schema step's refusals that no retry changes (framework2/schema/model.js).
const SCHEMA_REFUSALS = new Set([
  'undeclared_removal', 'type_change', 'name_reused', 'validation_failed', 'migration_changed', 'migration_order',
  'bad_migration', 'no_migration_runner', 'not_utf8', 'no_icu',
]);

class ReleaseRefused extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReleaseRefused';
    this.code = code;
    this.refused = true;
  }
}

const dbManager = () => require('../services/db-manager');
const production = () => require('../services/wasm-production');
const previews = () => require('../services/wasm-previews');

// ── Reading a commit ────────────────────────────────────────────────────

async function readTree(dir) {
  const files = [];
  let total = 0;
  const walk = async (rel) => {
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(p);
        continue;
      }
      if (!e.isFile()) continue;
      const content = await fs.readFile(path.join(dir, p));
      total += content.length;
      if (files.length >= MAX_TREE_FILES || total > MAX_TREE_BYTES) {
        throw new ReleaseRefused('tree_too_large', `The project is larger than a new-framework release takes (${MAX_TREE_FILES} files, 64 MB)`);
      }
      files.push({ path: p, content });
    }
  };
  await walk('');
  return files;
}

/**
 * One commit of the project's repository: `sha`, or the tip of `branch`.
 * Answers { sha, files: [{ path, content: Buffer }], archive } (`archive`,
 * the gzip tar a runner builds functions from, only when there are any).
 * The checkout is a temporary directory, gone when this answers.
 */
async function readCommit(config, app, { sha = null, branch = 'main' } = {}) {
  const repoRef = require('../services/repo-ref');
  const { owner, repo } = repoRef.ownerRepo(app.repo_url) || {};
  if (!owner || !repo) throw new ReleaseRefused('no_repo', 'The project has no repository to release from');
  const cloneUrl = await require('../services/github').getCloneUrl(owner, repo);
  const git = require('../services/project-source').checkoutGit(app.repo_url, cloneUrl);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `usernode-release-${Number(app.id)}-`));
  try {
    await git(['init', '-q', dir], { timeout: 30000 });
    await git(['-C', dir, 'fetch', '-q', '--depth', '1', '--no-recurse-submodules', cloneUrl, sha || branch], { timeout: 120000 });
    await git(['-C', dir, 'checkout', '-q', '--detach', 'FETCH_HEAD'], { timeout: 60000 });
    const { stdout } = await git(['-C', dir, 'rev-parse', 'HEAD'], { timeout: 10000 });
    const head = String(stdout || '').trim().toLowerCase();
    if (!SHA_RE.test(head) || (sha && head !== String(sha).toLowerCase())) throw new Error(`The checkout is not at ${sha || branch}`);
    const files = await readTree(dir);
    return { sha: head, files };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── What a tree declares ───────────────────────────────────────────────

function manifestOf(files) {
  const f = files.find((x) => x.path === MANIFEST);
  if (!f) throw new ReleaseRefused('no_manifest', 'A new-framework project needs a dapp.json');
  try {
    const value = JSON.parse(Buffer.isBuffer(f.content) ? f.content.toString('utf8') : String(f.content));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch (err) {
    throw new ReleaseRefused('bad_manifest', `dapp.json cannot be read: ${err.message}`);
  }
}

/** dapp.json's `apiVersion`: an integer from 1, 1 when absent (A4). */
function apiVersionOf(manifest) {
  const v = manifest.apiVersion;
  if (v === undefined || v === null) return 1;
  if (!Number.isInteger(v) || v < 1 || v > 2147483647) throw new ReleaseRefused('bad_api_version', 'dapp.json\'s "apiVersion" is an integer from 1 to 2147483647');
  return v;
}

function declarationsOf(manifest) {
  try {
    return D.normalizeDeclarations(manifest);
  } catch (err) {
    if (err instanceof D.DeclarationError) throw new ReleaseRefused('declarations', err.message);
    throw err;
  }
}

/** The data migrations, in name order (apply.js sorts them the same way). */
function migrationsOf(files) {
  const out = [];
  for (const f of files) {
    const m = MIGRATION_RE.exec(f.path);
    if (m) out.push({ name: m[1], sql: Buffer.isBuffer(f.content) ? f.content.toString('utf8') : String(f.content) });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The API versions of the next release (A4), given the comparison with the
 * serving one (`base`, null for the first). Answers { apiVersion, oldest };
 * throws a refusal for a version that went down or a breaking change that
 * did not raise it.
 */
function versionsOf(base, apiVersion, cmp) {
  if (!base) return { apiVersion, oldest: apiVersion };
  if (apiVersion < base.apiVersion) {
    throw new ReleaseRefused('api_version_down',
      `dapp.json's "apiVersion" is ${apiVersion}, below the ${base.apiVersion} of the release serving now: it never goes down`);
  }
  if (cmp.breaking.length) {
    if (apiVersion <= base.apiVersion) {
      const what = cmp.breaking.slice(0, 5).map((b) => b.message).join('; ');
      throw new ReleaseRefused('breaking_without_bump',
        `This change breaks what pages of the release serving now may still call (${what}): `
        + `raise dapp.json's "apiVersion" to ${base.apiVersion + 1}`);
    }
    return { apiVersion, oldest: apiVersion };
  }
  return { apiVersion, oldest: Math.min(base.oldest, apiVersion) };
}

// ── Rows ───────────────────────────────────────────────────────────────

async function appRow(pool, appId) {
  const { rows: [a] } = await pool.query(
    'SELECT id, slug, name, repo_url, framework, current_release, status FROM apps WHERE id = $1', [appId]);
  return a || null;
}

function releaseShape(r) {
  return {
    seq: Number(r.seq), commitSha: r.commit_sha, frontendHash: r.frontend_hash, declarations: r.declarations,
    declHash: r.declarations_hash, apiVersion: Number(r.api_version), oldest: Number(r.oldest_api_version),
    spa: r.spa === true,
  };
}

async function releaseRow(pool, appId, seq) {
  const { rows: [r] } = await pool.query(
    `SELECT seq, commit_sha, frontend_hash, declarations, declarations_hash, api_version, oldest_api_version, spa
       FROM releases WHERE app_id = $1 AND seq = $2`, [appId, seq]);
  return r ? releaseShape(r) : null;
}

/** The release production serves now, or null. */
async function currentRelease(pool, appId) {
  const { rows: [a] } = await pool.query('SELECT current_release FROM apps WHERE id = $1', [appId]);
  return a?.current_release ? releaseRow(pool, appId, Number(a.current_release)) : null;
}

// One above the app's last; a row another release took meanwhile is tried again.
// With a warning (`r.warning`), its event is written in the same statement,
// so a release and what its build warned of are recorded together.
async function insertRelease(pool, appId, r) {
  const values = [appId, r.sha, r.frontendHash, JSON.stringify(r.declarations), r.declHash, r.apiVersion, r.oldest, r.spa];
  for (let tries = 0; ; tries += 1) {
    try {
      const { rows: [row] } = await pool.query(
          `INSERT INTO releases (app_id, seq, commit_sha, frontend_hash, declarations, declarations_hash,
                                 api_version, oldest_api_version, spa)
           SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4::jsonb, $5, $6, $7, $8 FROM releases WHERE app_id = $1
           RETURNING seq`,
          values);
      return Number(row.seq);
    } catch (err) {
      if (err && err.code === '23505' && tries < 5) continue;
      throw err;
    }
  }
}

// ── Building a release ─────────────────────────────────────────────────

/**
 * Makes a release from a commit (`source`, readCommit's answer) and records
 * it. Answers { seq, sha, declHash, module, migrations, warning }. Throws a
 * ReleaseRefused for what the change itself gets wrong. What the functions
 * build warned of is recorded as the release's event, with the preview's
 * session (`sessionId`) for a preview's release.
 */
async function buildRelease(config, pool, { app, source, base, isProduction, sessionId = null, signal = null, compile = undefined }) {
  const manifest = manifestOf(source.files);
  const declarations = declarationsOf(manifest);
  const declHash = D.declarationsHash(declarations);
  const cmp = D.compareDeclarations(base ? base.declarations : null, declarations);
  if (!cmp.ok) throw new ReleaseRefused('declarations', `This change is refused: ${cmp.refusals.map((x) => x.message).join('; ')}`);
  const { apiVersion, oldest } = versionsOf(base, apiVersionOf(manifest), cmp);
  const spa = !!manifest.frontend && typeof manifest.frontend === 'object' && manifest.frontend.spa === true;
  const problems = [...tablesOnly.sourceProblems(source.files.map(f => f.path), declarations),
    ...tablesOnly.changeProblems(base?.declarations, declarations)];
  if (problems.length) throw new ReleaseRefused('tables_only', problems.join(' '));
  // The frontend first: stored, and named by its list's hash.
  const built = await frontendBuild.buildFrontend(source.files, { appName: app.name, apiVersion, ...(compile ? { compile } : {}) })
    .catch((err) => { throw err && /^frontend_/.test(String(err.code || '')) ? new ReleaseRefused(err.code, err.message) : err; });
  const stored = await frontendBuild.storeBuild(pool, app.id, built);
  const seq = await insertRelease(pool, app.id, {
    sha: source.sha, frontendHash: stored.sha256, declarations, declHash, apiVersion, oldest, spa,
  });
  return { seq, sha: source.sha, declHash };
}

// ── Applying one ───────────────────────────────────────────────────────

/**
 * Whether nothing of the backend changes from `base` to `release`: the same
 * declarations and module, and the database last switched to them with
 * every migration file of the release already run (one read).
 */
async function backendUnchanged(db, { server }, release, base) {
  if (!base || base.declHash !== release.declHash) return false;
  const N = require('./schema').names;
  // The app database's own records (framework2/schema), not a platform table.
  const records = N.table(N.SCHEMA);
  try {
    return await dbManager().withAdminClient(db, async (c) => {
      const { rows: [sw] } = await c.query(
        `SELECT "decl" FROM ${records} WHERE "kind" = 'switch' ORDER BY "id" DESC LIMIT 1`);
      return sw?.decl === release.declHash;
    }, server ? { server } : {});
  } catch {
    return false;
  }
}

// A refusal of the schema step, as the release's own; anything else as it is.
function asRefusal(err) {
  if (err && err.name === 'SchemaError' && SCHEMA_REFUSALS.has(err.code)) return new ReleaseRefused(err.code, err.message);
  return err;
}

async function applyRelease(db, { server, release, onSwitched }) {
  try {
    return await dbManager().applyFramework2Schema(db, {
      declarations: release.declarations, declHash: release.declHash, release: release.seq,
      onSwitched,
    }, server ? { server } : {});
  } catch (err) {
    throw asRefusal(err);
  }
}

// A refusal, as app-delivery reads a deploy's: `release_refused` is final for
// the commit (its drift retry does not build it again).
const refusedResult = (err) => ({ failed: 'release_refused', code: err.code, message: err.message });

/**
 * A production release of a new-framework app (the work `framework2.release`).
 * `source`: 'main' (main's tip), or 'current' (the serving release's own
 * commit: a rename). Answers { sha, release, frontendOnly, notValid } or a
 * refusal; throws what a retry may get past.
 */
async function releaseProduction(config, pool, { appId, source = 'main' }, { signal = null, steps }) {
  const app = await appRow(pool, appId);
  if (!app) return { failed: 'gone', message: 'The app no longer exists' };
  if (Number(app.framework) !== 2) return { failed: 'release_refused', message: 'The app is not on the new framework' };
  // The release serving when this work began, kept: a try after the
  // pointer moved compares with it still, and finishes the same path.
  const baseSeq = await steps.once('base', async () => (await currentRelease(pool, app.id))?.seq ?? null);
  const base = baseSeq ? await releaseRow(pool, app.id, baseSeq) : null;
  const db = production().productionDb(app.slug);
  try {
    const made = await steps.once('build', async () => {
      const commit = source === 'current' && base ? await io.readCommit(config, app, { sha: base.commitSha })
        : await io.readCommit(config, app, { branch: 'main' });
      return buildRelease(config, pool, { app, source: commit, base, isProduction: true, signal });
    });
    const row = await releaseRow(pool, app.id, made.seq);
    const release = row;
    if (require('../services/application-runtime').mode(config) === 'kubernetes') {
      await steps.once('ingress', () => require('../services/kubernetes').applyFramework2ProductionIngress(config, app));
    }
    const movePointer = () => pool.query('UPDATE apps SET current_release = $2 WHERE id = $1', [app.id, release.seq]);
    if (await steps.once('frontendOnly', () => backendUnchanged(db, { server: null }, release, base))) {
      await movePointer();
      return { sha: made.sha, release: release.seq, frontendOnly: true, notValid: [] };
    }
    // The app's first release makes its database (idempotent: an earlier try
    // that made it finds it).
    if (!base) await dbManager().createFramework2Database(db);
    const report = await applyRelease(db, {
      server: null, release,
      onSwitched: movePointer,
    });
    return {
      sha: made.sha, release: release.seq, frontendOnly: false, migrations: report.migrations || 0,
      notValid: report.afterSwitch?.notValid || [],
    };
  } catch (err) {
    if (err && err.refused) return refusedResult(err);
    throw err;
  }
}

// ── Previews ───────────────────────────────────────────────────────────

/** Whether the preview machine still prepares attempt `n` of the session. */
async function stillPreparing(pool, sessionId, n) {
  const { rows } = await pool.query(
    `SELECT 1 FROM wf_instances WHERE machine = 'preview' AND key = $1 AND (data->'preparing'->>'n')::int = $2`,
    [`session:${Number(sessionId)}`, Number(n)]);
  return rows.length > 0;
}

/** The preview's copy of production's database, made once (UTF8, walled for its own name). */
async function copyDatabase(app, twin) {
  const dbm = dbManager();
  if (!dbm.previewServerConfigured()) throw new Error('The preview database server is not taking copies');
  await dbm.createFramework2Database(twin, { server: dbm.PREVIEW_SERVER });
  return { server: dbm.PREVIEW_SERVER };
}

/** The preview's address to the app gate: `<slug>--s<session>`. */
async function route(config, { app, sessionId }) {
  const name = require('../services/wasm-runtime').twinRuntimeName(app.id, sessionId);
  const host = require('../services/caddy').stagingHostname(app.slug, `s${Number(sessionId)}`);
  if (require('../services/application-runtime').mode(config) === 'kubernetes') {
    await require('../services/kubernetes').applyTwinIngress(config, { app, sessionId, name, hostname: host });
  }
  return { name, host, url: `https://${host}` };
}

async function dropCopy(twin) {
  await dbManager().dropDatabase(twin, { strict: true, framework: 2 }).catch(() => {});
}

/**
 * Attempt `n` of a preview of a new-framework app (the work
 * `framework2.preview`): the release of `head` on a copy of production's
 * database named after the attempt's (`db`). Answers the preview machine's
 * PrepareResult: { ok: true, db, url, runtimeKind: 'wasm', runtimeName,
 * twin } or { ok: false, detail }; { ok: false, stale: true } for an attempt
 * the preview machine no longer prepares.
 */
async function releasePreview(config, pool, { sessionId, appId, n, head, db }, { signal = null, steps }) {
  if (!SHA_RE.test(String(head || '')) || !DB_RE.test(String(db || ''))) return { ok: false, detail: 'The preview asked for is not one' };
  const app = await appRow(pool, appId);
  const { rows: [session] } = await pool.query('SELECT id FROM chat_sessions WHERE id = $1 AND app_id = $2', [sessionId, appId]);
  if (!app || !session) return { ok: false, detail: 'The proposal or its app no longer exists' };
  if (Number(app.framework) !== 2) return { ok: false, detail: 'The app is not on the new framework' };
  const twin = previews().twinDb(db);
  if (!twin) return { ok: false, detail: 'The preview\'s database has no usable name' };
  if (!await stillPreparing(pool, sessionId, n)) return { ok: false, stale: true, detail: 'A newer attempt replaced this one' };
  const base = await currentRelease(pool, app.id);
  try {
    const made = await steps.once('build', async () => {
      const commit = await io.readCommit(config, app, { sha: head });
      return buildRelease(config, pool, { app, source: commit, base, isProduction: false, sessionId, signal });
    });
    const row = await releaseRow(pool, app.id, made.seq);
    const release = row;
    const copied = await steps.once('copy', () => io.copyDatabase(app, twin));
    const where = io.address(app, sessionId);
    const twinRecord = { db: twin, url: where.url, host: where.host, name: where.name, release: release.seq, framework: 2 };
    // The preview's pointer: its release and its copy, together, while the
    // preview machine still prepares this attempt.
    const movePointer = async () => {
      const { rowCount } = await pool.query(
        `UPDATE chat_sessions SET release_seq = $3, wasm_twin = $4::jsonb
          WHERE id = $1 AND app_id = $2
            AND EXISTS (SELECT 1 FROM wf_instances WHERE machine = 'preview' AND key = $5
                         AND (data->'preparing'->>'n')::int = $6)`,
        [sessionId, app.id, release.seq, JSON.stringify(twinRecord), `session:${Number(sessionId)}`, Number(n)]);
      if (!rowCount) throw Object.assign(new Error('A newer attempt replaced this one'), { stale: true });
    };
    let report;
    try {
      report = await applyRelease(twin, {
        server: copied.server, release,
        onSwitched: movePointer,
      });
    } catch (err) {
      if (err && err.stale) {
        await dropCopy(twin);
        return { ok: false, stale: true, detail: err.message };
      }
      throw err;
    }
    await io.route(config, { app, sessionId });
    return {
      ok: true, db, url: where.url, runtimeKind: 'wasm', runtimeName: where.name, containerId: null, imageRef: null, buildRef: null,
      twin: twinRecord, release: release.seq, notValid: report.afterSwitch?.notValid || [],
    };
  } catch (err) {
    if (err && err.refused) return { ok: false, detail: err.message, refused: err.code };
    throw err;
  }
}

/**
 * A new-framework app's preview retired (the preview machine's retirement
 * work, for an app with `framework: 2`): the copies named after the
 * attempts' databases (`dbs`, the attempt names or the copies' own) dropped
 * with their four roles, never the one the preview serves from. `whole`:
 * the preview itself, so its route goes and its pointer is cleared too.
 * Throws while anything is left, for the work to try again.
 */
async function retirePreview(config, pool, { appId, sessionId, dbs = [], whole = false }) {
  const p = previews();
  const twins = [...new Set(dbs.map((db) => (p.isTwinDb(db) ? db : p.twinDb(db))).filter(Boolean))];
  const { rows: [s] } = await pool.query(`SELECT wasm_twin->>'db' AS db FROM chat_sessions WHERE id = $1`, [sessionId]);
  if (s?.db && twins.includes(s.db)) throw new Error(`The preview still serves from ${s.db}; not retired`);
  if (whole) {
    if (require('../services/application-runtime').mode(config) === 'kubernetes') {
      await require('../services/wasm-runtime').removeTwin(config, { appId, sessionId });
    }
    await pool.query('UPDATE chat_sessions SET release_seq = NULL WHERE id = $1 AND app_id = $2', [sessionId, appId]);
  }
  for (const twin of twins) await dbManager().dropDatabase(twin, { strict: true, framework: 2 });
  const left = [];
  for (const twin of twins) if (await dbManager().databaseExists(twin, { strict: true })) left.push(twin);
  if (left.length) throw new Error(`Still present after retirement: ${left.join(', ')}`);
  return whole ? { closed: true, dropped: twins } : { dropped: twins };
}

/** Where a preview of `app` is reached (no route made). */
function address(app, sessionId) {
  const name = require('../services/wasm-runtime').twinRuntimeName(app.id, sessionId);
  const host = require('../services/caddy').stagingHostname(app.slug, `s${Number(sessionId)}`);
  return { name, host, url: `https://${host}` };
}

// What reaches outside the platform's database, in one place: tests replace
// these (the repository, the runners, the data service, the cluster).
const io = {
  readCommit,
  copyDatabase,
  address,
  route,
};

module.exports = {
  ReleaseRefused, io,
  readTree, manifestOf, apiVersionOf, migrationsOf, versionsOf, asRefusal, currentRelease, releaseRow,
  buildRelease, backendUnchanged, releaseProduction, releasePreview, retirePreview, stillPreparing,
};
