'use strict';

// framework2-release (src/workflow/framework2-release/) against the full
// PostgreSQL schema, with the machines that hand off to it (app-delivery,
// governance-proposal's rename, the preview machine) and the real release
// steps (src/framework2/release.js): the frontend built and stored, the
// backend applied to a real new-framework database through
// db-manager.applyFramework2Schema, the pointer moved. What reaches outside
// the server is faked (release.io): the repository's commits, the data
// service that runs a data migration (here the same statements, run as
// `<db>_mig` with the data service's own records), and the route.
//
// The "Done when" of build step 6 (app framework v2, step 2): a
// frontend-only change, a change to both frontend and backend, a breaking
// change with and without an API version bump, a governance rename with no
// commit, a preview made and retired, and a failed apply that leaves the
// serving release untouched and resumes.
//
// Opt in with a server whose admin role is a SUPERUSER (the new-framework
// database's revokes need one), started with max_locks_per_transaction=1024,
// with psql on PATH (db-manager runs its drops through it). Set
// TEST_DATABASE_URL to require it; skipped otherwise. The preview's copy of
// production's database is the real one (db-manager.cloneDatabase, then
// prepareFramework2Copy) when TEST_PREVIEW_DATABASE_URL names a second
// address of a server (the same server under another port will do; it
// needs pg_dump and pg_restore on PATH); without it the copy is a database
// on the main server at production's schema, without its rows.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client, Pool } = require('pg');
const { waitFor } = require('./lib/wait-for');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const PREVIEW_DSN = process.env.TEST_PREVIEW_DATABASE_URL || null;
// db-manager's administrative logins, before anything reads them.
process.env.DB_ADMIN_URL = DSN;
if (PREVIEW_DSN) process.env.STAGING_DB_ADMIN_URL = PREVIEW_DSN;
else delete process.env.STAGING_DB_ADMIN_URL;
delete process.env.DATABASE_ROLE_SPLIT;
process.env.WASM_PROD_DB_SECRET = 'p'.repeat(48);
process.env.WASM_DB_SECRET = 'q'.repeat(48);
process.env.USERNODE_PREVIEWS_DOMAIN ||= 'apps.test';

const { createRuntime } = require('../src/workflow/kernel/index.ts');
const f2 = require('../src/workflow/framework2-release/machine.ts');
const { framework2ReleaseServices } = require('../src/workflow/framework2-release/services.ts');
const { appDelivery, appKey: deliveryKey, MACHINE: DELIVERY } = require('../src/workflow/app-delivery/machine.ts');
const { governanceProposal, issueKey, MACHINE: GOVERNANCE } = require('../src/workflow/governance-proposal/machine.ts');
const { preview, sessionKey, WORK: PREVIEW_WORK, MACHINE: PREVIEW } = require('../src/workflow/preview/machine.ts');
const { previewServices } = require('../src/workflow/preview/services.ts');
const release = require('../src/framework2/release');
const store = require('../src/framework2/frontend-store');
const dbManager = require('../src/services/db-manager');
const S = require('../src/framework2/schema');

// The data service's own record statements (runtime/wasm/dsvc/src/fw.rs).
function rustConst(file, name) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'wasm', 'dsvc', 'src', file), 'utf8');
  const m = src.match(new RegExp(`const ${name}: &str = "((?:[^"\\\\]|\\\\.)*)";`, 's'));
  assert.ok(m, `${file} ${name}`);
  return m[1].replace(/\\(.)/g, '$1');
}
const MIGRATE_GET = rustConst('fw.rs', 'MIGRATE_GET');
const MIGRATE_PUT = rustConst('fw.rs', 'MIGRATE_PUT');

const SHA = (c) => c.repeat(40);
const at = (db) => { const u = new URL(PREVIEW_DSN && require('../src/services/wasm-previews').isTwinDb(db) ? PREVIEW_DSN : DSN); u.pathname = `/${db}`; return String(u); };
async function open(db) {
  const c = new Client({ connectionString: at(db), connectionTimeoutMillis: 3000 });
  c.on('error', () => {});
  await c.connect();
  return c;
}

// ── The project's commits ─────────────────────────────────────────────

const page = (body) => `<!doctype html><html><head><title>{{APP_NAME}}</title></head><body>${body}</body></html>`;
const NOTES = { read: 'members', write: 'members', columns: { title: { type: 'text', required: true }, note: { type: 'text' } } };
const clone = (v) => JSON.parse(JSON.stringify(v));
function tree({ tables, body = 'v1', apiVersion = null, drop = null, migrations = {} }) {
  const manifest = { name: 'Notes', tables, ...(apiVersion ? { apiVersion } : {}), ...(drop ? { drop } : {}) };
  return [
    { path: 'dapp.json', content: Buffer.from(JSON.stringify(manifest)) },
    { path: 'public/index.html', content: Buffer.from(page(body)) },
    ...Object.entries(migrations).map(([name, sql]) => ({ path: `migrations/${name}`, content: Buffer.from(sql) })),
  ];
}
const WITH_PINNED = { notes: { ...clone(NOTES), columns: { ...clone(NOTES.columns), pinned: { type: 'bool', default: false } } } };
const NO_NOTE = (() => { const t = clone(WITH_PINNED); delete t.notes.columns.note; return t; })();
const PIN = { '001_pin.sql': `UPDATE public."notes" SET "pinned" = true WHERE "title" = 'first'` };
const COMMITS = new Map([
  [SHA('1'), tree({ tables: { notes: NOTES } })],
  // The frontend alone.
  [SHA('2'), tree({ tables: { notes: NOTES }, body: 'v2' })],
  // Both: a column, a data migration, and the page.
  [SHA('3'), tree({ tables: WITH_PINNED, body: 'v3', migrations: PIN })],
  // A breaking change (a column dropped), without and with a version bump.
  [SHA('4'), tree({ tables: NO_NOTE, body: 'v4', migrations: PIN, drop: { columns: { notes: ['note'] } } })],
  [SHA('5'), tree({ tables: NO_NOTE, body: 'v5', migrations: PIN, drop: { columns: { notes: ['note'] } }, apiVersion: 2 })],
  // A data migration that sorts before one already run.
  [SHA('6'), tree({ tables: NO_NOTE, body: 'v6', apiVersion: 2,
    migrations: { ...PIN, '000_early.sql': `UPDATE public."notes" SET "pinned" = false` } })],
  // A new data migration; its first run does not reach the data service.
  [SHA('7'), tree({ tables: NO_NOTE, body: 'v7', apiVersion: 2,
    migrations: { ...PIN, '002_unpin.sql': `UPDATE public."notes" SET "pinned" = false WHERE "title" = 'first'` } })],
  // A preview's head: one more column.
  [SHA('8'), tree({ tables: { notes: { ...clone(NO_NOTE.notes), columns: { ...clone(NO_NOTE.notes.columns), color: { type: 'text' } } } },
    body: 'v8', apiVersion: 2, migrations: { ...PIN, '002_unpin.sql': `UPDATE public."notes" SET "pinned" = false WHERE "title" = 'first'` } })],
]);

test('framework2-release against the full PostgreSQL schema', { timeout: 240000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  // db-manager's maintenance database on the main server.
  if (!(await admin.query(`SELECT 1 FROM pg_database WHERE datname = 'usernode'`)).rows.length) {
    await admin.query('CREATE DATABASE usernode').catch((err) => { if (err.code !== '42P04' && err.code !== '23505') throw err; });
  }
  const dbName = 'wf_f2release_' + crypto.randomBytes(6).toString('hex');
  await require('./lib/schema-db').create(admin, dbName);
  const pool = new Pool({ connectionString: at(dbName), max: 10 });
  pool.on('error', () => {});
  const runtimes = [];
  const appDbs = new Set();
  const io = { ...release.io };
  t.after(async () => {
    Object.assign(release.io, io);
    for (const r of runtimes) await r.stop();
    await pool.end();
    for (const db of appDbs) await dbManager.dropDatabase(db, { framework: 2 }).catch(() => {});
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  // The ownership guards of the machines that hand off (platform.ts syncSettings).
  for (const m of [DELIVERY, GOVERNANCE, PREVIEW]) {
    await pool.query(`INSERT INTO wf_settings (key, value) VALUES ('enabled:${m}', '1') ON CONFLICT DO NOTHING`);
  }

  // ── The world outside, faked ────────────────────────────────────────
  const reads = [];
  const main = new Map();   // app id → main's tip
  release.io.readCommit = async (config, app, { sha = null, branch = 'main' } = {}) => {
    const at = sha || main.get(Number(app.id));
    reads.push({ appId: Number(app.id), sha, branch, at });
    if (!COMMITS.has(at)) throw new Error(`no commit ${at}`);
    return { sha: at, files: COMMITS.get(at), archive: null };
  };
  release.io.buildFunctions = async () => { throw new Error('no functions in these projects'); };
  // The data service's `migrate` scope: the statement and its record in one
  // transaction, as <db>_mig. `failNext` makes the next one not reach it.
  const migrations = { ran: [], failNext: 0, seen: [] };
  release.io.migrationRunner = (config, { db, appId }) => async ({ decl, seq, sql, stmt }) => {
    const pointer = (await pool.query('SELECT current_release FROM apps WHERE id = $1', [appId])).rows[0]?.current_release ?? null;
    migrations.seen.push({ db, seq, pointer });
    if (migrations.failNext > 0) {
      migrations.failNext -= 1;
      throw Object.assign(new Error('The data service could not be reached'), { transport: true });
    }
    const c = await open(db);
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE "${S.roles(db).mig}"`);
      const { rows: [got] } = await c.query(MIGRATE_GET, [decl, String(seq)]);
      if (got) {
        await c.query('ROLLBACK');
        if (got.stmt !== stmt) throw Object.assign(new Error('retry_diverged'), { code: 'retry_diverged', dataService: true });
        return { done: true };
      }
      await c.query(sql);
      await c.query(MIGRATE_PUT, [decl, String(seq), stmt]);
      await c.query('COMMIT');
      migrations.ran.push({ db, seq });
      return { done: true };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      if (err.dataService) throw err;
      throw Object.assign(new Error(err.message), { code: err.code || null, dataService: true });
    } finally {
      await c.end().catch(() => {});
    }
  };
  // Without a preview server the copy is a database on the main one at
  // production's schema (the serving release's declarations), without its rows.
  if (!PREVIEW_DSN) {
    release.io.copyDatabase = async (app, twin) => {
      await dbManager.createFramework2Database(twin);
      const serving = await release.currentRelease(pool, app.id);
      if (serving) {
        await dbManager.applyFramework2Schema(twin, { declarations: serving.declarations, declHash: serving.declHash, release: serving.seq });
      }
      return { server: null };
    };
  }
  const routes = [];
  release.io.route = async (config, { app, sessionId }) => { routes.push({ appId: app.id, sessionId }); return release.io.address(app, sessionId); };

  // ── The runtime ─────────────────────────────────────────────────────
  const ingresses = new Map();
  const kube = require('../src/services/kubernetes');
  kube._setClientsForTest({ networking: {
    async readNamespacedIngress({ name }) {
      if (!ingresses.has(name)) throw Object.assign(new Error('missing ingress'), { code: 404 });
      return ingresses.get(name);
    },
    async deleteNamespacedIngress({ name }) { ingresses.delete(name); },
    async createNamespacedIngress({ body }) { ingresses.set(body.metadata.name, body); },
    async replaceNamespacedIngress({ body }) { ingresses.set(body.metadata.name, body); },
  } });
  t.after(() => kube._setClientsForTest(null));
  const config = { appRuntime: 'kubernetes', kubernetes: { appGate: 'on', appDomain: 'apps.test', appNamespace: 'apps' } };
  const releaseMachine = f2.framework2Release();
  const delivery = appDelivery({ healCooldownMs: 600000, githubOn: () => true, runtimeMode: 'kubernetes' });
  const governance = governanceProposal({ dataKey: 'synthetic-framework2-test-key' });
  const previews = preview({ maxRetries: 6, retireAfterMs: 0 });
  const real = framework2ReleaseServices({ config, pool }, { retryMs: 300 });
  // A rule left NOT VALID after the switch, as a result may carry one.
  const inject = { notValid: null };
  const releaseHandler = {
    ...real[f2.WORK.release],
    async run(ctx) {
      const out = await real[f2.WORK.release].run(ctx);
      return inject.notValid && out && !out.failed ? { ...out, notValid: inject.notValid } : out;
    },
  };
  const ok = (answer) => ({ maxAttempts: 2, backoffMs: () => 0, async run() { return answer; } });
  const previewReal = previewServices({ config, pool });
  const services = {
    [f2.WORK.release]: releaseHandler,
    [f2.WORK.preview]: real[f2.WORK.preview],
    'github.closeIssue': ok({ ok: true }), 'github.reopenIssue': ok({ ok: true }), 'governance.checkTarget': ok({ ok: true }),
    'bot.requestsClosed': ok({ ok: true }), 'threads.closeChanges': ok({ ok: true }),
    ...Object.fromEntries(Object.values(PREVIEW_WORK).map((k) => [k, ok({ ok: true })])),
    [PREVIEW_WORK.run]: ok({ outcome: 'verdict', state: 'passing', unitSuiteAbsent: true,
      results: [{ index: 0, name: 'Loads /', status: 'pass' }], console: { state: 'clean', errors: [] },
      history: [], capture: { state: 'console_only', detail: { media: false } }, visuals: false }),
    [PREVIEW_WORK.retire]: previewReal[PREVIEW_WORK.retire],
    [PREVIEW_WORK.retireAttempt]: previewReal[PREVIEW_WORK.retireAttempt],
  };
  const rt = createRuntime({ pool, machines: [releaseMachine, delivery, governance, previews], pollMs: 50, publish: async () => {}, services });
  runtimes.push(rt);
  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      await rt.drain();
      if (!await rt.runServices()) { await rt.drain(); if (!await rt.runServices()) return; }
    }
    throw new Error('did not settle');
  };
  // A failed work item comes back after its backoff: run the services until it is done.
  const waitRetry = (kind, key) => waitFor(async () => {
    const { rows: [w] } = await pool.query(`SELECT status FROM wf_work WHERE kind = $1 AND work_key = $2`, [kind, key]);
    if (!w || (w.status !== 'queued' && w.status !== 'running')) return true;
    await settle();
    return false;
  }, { label: `${kind} ${key} to finish`, timeoutMs: 10000, everyMs: 100 });

  // ── Fixture ─────────────────────────────────────────────────────────
  let seq = 0;
  let rk = 0;
  const user = async () => (await pool.query(`INSERT INTO users (username, password) VALUES ($1, 'x') RETURNING id, username`,
    [`f2u_${++seq}`])).rows[0];
  const owner = await user();
  async function app() {
    const slug = `f2rel-${crypto.randomBytes(4).toString('hex')}`;
    const { rows: [a] } = await pool.query(
      `INSERT INTO apps (name, slug, created_by, repo_url, status, main_sha, runtime_kind, framework, approvals_required)
       VALUES ('Notes', $1::text, $2, 'https://github.com/acme/' || $1::text, 'running', $3, 'kubernetes', 2, 1) RETURNING *`,
      [slug, owner.id, SHA('1')]);
    appDbs.add(`app_${slug.replace(/[^a-z0-9_]/g, '_')}`);
    return a;
  }
  const appRow = async (a) => (await pool.query('SELECT * FROM apps WHERE id = $1', [a.id])).rows[0];
  const releases = async (a) => (await pool.query('SELECT * FROM releases WHERE app_id = $1 ORDER BY seq', [a.id])).rows;
  const deliveryOf = async (a) => (await pool.query('SELECT state, data FROM wf_instances WHERE machine = $1 AND key = $2',
    [DELIVERY, deliveryKey(a.id)])).rows[0];
  const told = async (machine, key) => (await pool.query(
    `SELECT type, payload FROM wf_events WHERE machine = $1 AND key = $2 AND source->>'kind' = 'message' ORDER BY id`,
    [machine, key])).rows;
  // A deploy app-delivery is asked for, as a merge or the drift check asks.
  async function deploy(a, sha) {
    main.set(a.id, sha);
    await rt.append(delivery, deliveryKey(a.id), { type: 'DeployRequested', payload: { appId: a.id, reason: 'redeploy' } },
      { requestKey: `t-${++rk}`, appId: a.id, source: { kind: 'system', name: 'redeploy' } });
    await settle();
  }
  const prodDb = (a) => `app_${a.slug.replace(/[^a-z0-9_]/g, '_')}`;
  async function inDb(db, fn) {
    const c = await open(db);
    try { return await fn(c); } finally { await c.end().catch(() => {}); }
  }
  const columns = (db, table) => inDb(db, async (c) => (await c.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
    [table])).rows.map((r) => r.column_name));
  const switches = (db) => inDb(db, async (c) => (await c.query(
    `SELECT "release", "decl" FROM public."_homeroom_schema" WHERE "kind" = 'switch' ORDER BY "id"`)).rows);
  // A new-framework database's five roles, those of them that exist.
  const previewAdmin = PREVIEW_DSN ? new Pool({ connectionString: PREVIEW_DSN }) : admin;
  if (previewAdmin !== admin) t.after(() => previewAdmin.end());
  const rolesOf = async (name) => (await (require('../src/services/wasm-previews').isTwinDb(name) ? previewAdmin : admin).query(`SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname`,
    [[`${name}_owner`, ...S.extraRoles(name)]])).rows.map((r) => r.rolname);
  const pageOf = async (a, seqNo) => {
    const { rows: [r] } = await pool.query('SELECT frontend_hash FROM releases WHERE app_id = $1 AND seq = $2', [a.id, seqNo]);
    return (await store.readFile(pool, a.id, r.frontend_hash, 'index.html')).bytes.toString('utf8');
  };

  const a = await app();
  const db = prodDb(a);

  await t.test('the first release makes the database, applies the backend and moves the pointer; app-delivery is answered', async () => {
    await deploy(a, SHA('1'));
    const [r1] = await releases(a);
    const ingress = [...ingresses.values()].find((i) => i.spec.rules[0].host === `${a.slug}.apps.test`);
    assert.ok(ingress, 'the first production release is reachable on its host');
    assert.equal(ingress.spec.rules[0].http.paths.find((p) => p.path === '/').backend.service.name, 'usernode-app-gate');
    assert.equal(r1.seq, 1);
    assert.equal(r1.commit_sha, SHA('1'));
    assert.deepEqual([r1.api_version, r1.oldest_api_version], [1, 1]);
    assert.equal((await appRow(a)).current_release, 1);
    assert.deepEqual(await columns(db, 'notes'), ['created_at', 'id', 'note', 'owner_id', 'title', 'updated_at']);
    assert.deepEqual((await switches(db)).map((s) => s.release), ['1']);
    assert.match(await pageOf(a, 1), /<title>Notes<\/title>/);
    assert.match(await pageOf(a, 1), /<meta name="usernode-api-version" content="1">/);
    const d = await deliveryOf(a);
    assert.equal(d.state, 'idle');
    assert.equal(d.data.last.sha, SHA('1'));
    assert.deepEqual((await told(DELIVERY, deliveryKey(a.id))).map((e) => [e.type, e.payload.attempt, e.payload.result.release]),
      [['Released', 1, 1]], 'framework2-release answers the attempt it was asked for');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_work WHERE machine = $1 AND kind = 'delivery.deploy'`, [DELIVERY])).rows[0].n, 0,
      'no image is built for a new-framework app');
    // Rows the serving release wrote, for the releases after it.
    await inDb(db, (c) => c.query(`INSERT INTO public."notes" ("title", "owner_id") VALUES ('first', 1), ('second', 1)`));
  });

  await t.test('a frontend-only change stores the frontend and moves only the pointer', async () => {
    await deploy(a, SHA('2'));
    assert.equal((await appRow(a)).current_release, 2);
    assert.deepEqual((await switches(db)).map((s) => s.release), ['1'], 'the database is not touched: no new switch');
    const [r1, r2] = await releases(a);
    assert.equal(r2.declarations_hash, r1.declarations_hash);
    assert.notEqual(r2.frontend_hash, r1.frontend_hash);
    assert.match(await pageOf(a, 2), /<body>v2<\/body>/);
    const [, released] = await told(DELIVERY, deliveryKey(a.id));
    assert.deepEqual([released.type, released.payload.result.frontendOnly], ['Released', true]);
  });

  await t.test('a change to both: the frontend stored first, then the backend, then the pointer', async () => {
    migrations.seen.length = 0;
    await deploy(a, SHA('3'));
    const r3 = (await releases(a))[2];
    assert.equal(r3.seq, 3);
    assert.equal((await appRow(a)).current_release, 3);
    // While the migration ran, the new frontend was stored and the pointer had not moved.
    assert.deepEqual(migrations.seen.map((m) => m.pointer), [2]);
    assert.ok((await pool.query('SELECT 1 FROM frontend_lists WHERE app_id = $1 AND sha256 = $2', [a.id, r3.frontend_hash])).rows.length);
    assert.ok((await columns(db, 'notes')).includes('pinned'));
    const pinned = await inDb(db, async (c) => (await c.query(`SELECT "title", "pinned" FROM public."notes" ORDER BY "title"`)).rows);
    assert.deepEqual(pinned.map((r) => [r.title, r.pinned]), [['first', true], ['second', false]], 'the data migration ran');
    assert.deepEqual((await switches(db)).map((s) => s.release), ['1', '3']);
    assert.equal((await deliveryOf(a)).data.last.sha, SHA('3'));
  });

  await t.test('a breaking change without an API version bump is refused; with one it is released', async () => {
    // Asked by the drift check, whose failures are retried unless final.
    main.set(a.id, SHA('4'));
    await rt.append(delivery, deliveryKey(a.id), { type: 'MainMoved', payload: { appId: a.id, sha: SHA('4'), byHand: false } },
      { requestKey: `drift:${a.id}:${SHA('4')}`, appId: a.id, source: { kind: 'system', name: 'drift' } });
    await settle();
    assert.equal((await appRow(a)).current_release, 3, 'the serving release is untouched');
    assert.deepEqual((await switches(db)).map((s) => s.release), ['1', '3']);
    assert.ok((await columns(db, 'notes')).includes('note'));
    let d = await deliveryOf(a);
    assert.equal(d.state, 'idle');
    assert.match(d.data.failure.message, /raise dapp\.json's "apiVersion" to 2/);
    const failedAnswer = (await told(DELIVERY, deliveryKey(a.id))).at(-1);
    assert.deepEqual([failedAnswer.type, failedAnswer.payload.result.failed], ['ReleaseFailed', 'release_refused']);
    assert.equal(d.data.retry, null, 'a refusal is final for the commit: no drift retry builds it again');
    assert.equal((await releases(a)).length, 3, 'a refused change records no release');

    await deploy(a, SHA('5'));
    const r = (await releases(a)).at(-1);
    assert.deepEqual([r.commit_sha, r.api_version, r.oldest_api_version], [SHA('5'), 2, 2],
      'a breaking release serves only its own version from now on');
    assert.equal((await appRow(a)).current_release, r.seq);
    assert.ok(!(await columns(db, 'notes')).includes('note'), 'the dropped column went in the contract step');
    d = await deliveryOf(a);
    assert.equal(d.data.failure, null);
    assert.match(await pageOf(a, r.seq), /<meta name="usernode-api-version" content="2">/);
  });

  await t.test('a data migration sorting before one already run is refused with its message', async () => {
    const before = (await appRow(a)).current_release;
    await deploy(a, SHA('6'));
    assert.equal((await appRow(a)).current_release, before);
    assert.match((await deliveryOf(a)).data.failure.message, /rename the new file 000_early\.sql so it sorts after 001_pin\.sql/);
  });

  await t.test('a failed apply leaves the serving release untouched, and the retry resumes it', async () => {
    const before = (await appRow(a)).current_release;
    const count = (await releases(a)).length;
    const readsBefore = reads.length;
    migrations.failNext = 1;
    migrations.seen.length = 0;
    main.set(a.id, SHA('7'));
    await rt.append(delivery, deliveryKey(a.id), { type: 'DeployRequested', payload: { appId: a.id, reason: 'redeploy' } },
      { requestKey: `t-${++rk}`, appId: a.id, source: { kind: 'system', name: 'redeploy' } });
    await settle();
    // The first try failed at the data migration: nothing serving moved.
    assert.equal((await deliveryOf(a)).state, 'deploying', 'app-delivery still waits on the release');
    assert.equal((await appRow(a)).current_release, before);
    assert.equal((await releases(a)).length, count + 1, 'the release row is made once');
    assert.equal((await switches(db)).length, 3);
    const { rows: [w] } = await pool.query(`SELECT status, attempt_count, checkpoint FROM wf_work WHERE kind = $1 ORDER BY created_at DESC LIMIT 1`,
      [f2.WORK.release]);
    assert.equal(w.status, 'queued', 'tried again after its backoff');
    assert.ok(w.checkpoint?.build, 'the build is kept for the retry');
    await waitRetry(f2.WORK.release, 'release:7');
    const r = (await releases(a)).at(-1);
    assert.equal((await releases(a)).length, count + 1, 'the retry used the same release');
    assert.equal((await appRow(a)).current_release, r.seq);
    assert.equal(reads.length - readsBefore, 1, 'the commit was read once: the retry resumed from the checkpoint');
    assert.equal(migrations.seen.length, 2, 'the migration was tried twice, once per try');
    const pinned = await inDb(db, async (c) => (await c.query(`SELECT "pinned" FROM public."notes" WHERE "title" = 'first'`)).rows[0]);
    assert.equal(pinned.pinned, false);
    const d = await deliveryOf(a);
    assert.equal(d.state, 'idle');
    assert.equal(d.data.last.sha, SHA('7'));
  });

  await t.test('a rule left NOT VALID after the switch is an event of the release, which stands', async () => {
    inject.notValid = [{ table: 'notes', column: 'title', rule: 'maxLength', constraint: 'hr_c_x', reason: 'rows' }];
    try {
      await rt.append(releaseMachine, f2.appKey(a.id), { type: 'ReleaseRequested', payload: { appId: a.id, reason: 'deploy' } },
        { requestKey: `t-${++rk}`, appId: a.id, source: { kind: 'admin', name: 'test' } });
      await settle();
    } finally { inject.notValid = null; }
    const { rows } = await pool.query(`SELECT metadata FROM events WHERE app_id = $1 AND event_type = 'framework2_rule_not_valid'`, [a.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].metadata.notValid[0].reason, 'rows');
    assert.equal(rows[0].metadata.release, (await appRow(a)).current_release);
  });

  await t.test('a governance rename with no commit makes a release of the serving commit with the new name', async () => {
    const serving = (await appRow(a)).current_release;
    const servingRow = (await releases(a)).find((r) => r.seq === serving);
    main.set(a.id, SHA('8'));   // main moved on: the rename does not release it
    const author = await user();
    const { rows: [issue] } = await pool.query(
      `INSERT INTO issues (app_id, title, kind, payload, created_by) VALUES ($1, 'rename', 'rename', $2, $3) RETURNING *`,
      [a.id, JSON.stringify({ newName: 'Field Notes' }), author.id]);
    const send = (type, payload, o = {}) => rt.append(governance, issueKey(issue.id), { type, payload },
      { requestKey: `t-${++rk}`, source: { kind: 'route' }, actor: o.actor, appId: a.id });
    await send('Filed', { issueId: issue.id });
    await send('VoteCast', { userId: author.id, username: author.username, vote: 'up' }, { actor: `user:${author.id}` });
    await settle();
    assert.equal((await appRow(a)).name, 'Field Notes');
    const r = (await releases(a)).at(-1);
    assert.equal(r.commit_sha, servingRow.commit_sha, 'made from the serving release\'s own commit');
    assert.equal(r.declarations_hash, servingRow.declarations_hash);
    assert.equal((await appRow(a)).current_release, r.seq);
    assert.match(await pageOf(a, r.seq), /<title>Field Notes<\/title>/);
    assert.equal(reads.at(-1).sha, servingRow.commit_sha);
    assert.deepEqual((await told(f2.MACHINE, f2.appKey(a.id))).filter((e) => e.payload.reason === 'rename').length, 1,
      'the rename\'s write asked for it, once');
  });

  await t.test('a preview is a release on a copy of production\'s database, and goes with its copy when retired', async () => {
    const servingBefore = (await appRow(a)).current_release;
    const { rows: [s] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, branch_name, pr_number, reviewed_head_sha)
       VALUES ($1, $2, 'promoted', 'feature', 41, $3) RETURNING *`, [a.id, owner.id, SHA('8')]);
    await rt.append(previews, sessionKey(s.id), { type: 'RevisionSubmitted',
      payload: { sessionId: s.id, head: SHA('8'), source: 'test', trigger: 'commit-push' } },
    { requestKey: `t-${++rk}`, source: { kind: 'system' }, appId: a.id });
    await settle();
    const i = (await pool.query('SELECT state, data FROM wf_instances WHERE machine = $1 AND key = $2', [PREVIEW, sessionKey(s.id)])).rows[0];
    assert.equal(i.data.framework, 2);
    assert.equal(i.state, 'settled', `released, checked and settled (${i.data.failure || ''})`);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM wf_work WHERE machine = $1 AND kind = $2`, [PREVIEW, PREVIEW_WORK.prepare])).rows[0].n, 0,
      'no image is built for it');
    const row = (await pool.query('SELECT * FROM chat_sessions WHERE id = $1', [s.id])).rows[0];
    const twin = row.wasm_twin.db;
    assert.equal(twin, require('../src/services/wasm-previews').twinDb(i.data.serving.db));
    assert.equal(row.staging_url, `https://${a.slug}--s${s.id}.apps.test`);
    assert.equal(row.staging_runtime_kind, 'wasm');
    const r = (await releases(a)).at(-1);
    assert.equal(r.commit_sha, SHA('8'));
    assert.equal(row.release_seq, r.seq);
    assert.equal((await appRow(a)).current_release, servingBefore, 'production does not move');
    assert.ok((await columns(twin, 'notes')).includes('color'));
    assert.ok(!(await columns(db, 'notes')).includes('color'), 'production\'s database does not change');
    if (PREVIEW_DSN) {
      const titles = await inDb(twin, async (c) => (await c.query(`SELECT "title" FROM public."notes" ORDER BY "title"`)).rows.map((x) => x.title));
      assert.deepEqual(titles, ['first', 'second'], 'the copy holds production\'s rows');
    }
    assert.deepEqual(routes.at(-1), { appId: a.id, sessionId: s.id });

    // Retired once the proposal closes: its copy goes, with its roles.
    await pool.query(`UPDATE chat_sessions SET status = 'archived' WHERE id = $1`, [s.id]);
    await rt.append(previews, sessionKey(s.id), { type: 'RetireRequested', payload: { reason: 'archived', terminal: true, sessionId: s.id } },
      { requestKey: `t-${++rk}`, source: { kind: 'system' }, appId: a.id });
    await settle();
    assert.equal((await pool.query('SELECT state FROM wf_instances WHERE machine = $1 AND key = $2', [PREVIEW, sessionKey(s.id)])).rows[0].state, 'retired');
    assert.equal(await dbManager.databaseExists(twin, { strict: true }), false);
    assert.deepEqual(await rolesOf(twin), [], 'the copy\'s five roles went with it');
    const after = (await pool.query('SELECT release_seq, wasm_twin, staging_url FROM chat_sessions WHERE id = $1', [s.id])).rows[0];
    assert.deepEqual([after.release_seq, after.wasm_twin, after.staging_url], [null, null, null]);
  });

  await t.test('account deletion erases live and kept personal data, and the clock expires kept tables', async () => {
    const b = await app();
    await deploy(b, SHA('1'));
    const database = prodDb(b);
    const person = await user();
    const receipt = crypto.randomBytes(16).toString('hex');
    await pool.query("INSERT INTO account_deletions (id,user_id,mode) VALUES ($1,$2,'self')", [receipt, person.id]);
    await inDb(database, async (c) => {
      await c.query("INSERT INTO public.notes (owner_id,title,note) VALUES ($1,'keep title','old note')", [person.id]);
      const declarations = (await release.currentRelease(pool, b.id)).declarations;
      delete declarations.tables.notes.columns.note;
      declarations.drop = { tables: [], columns: { notes: ['note'] } };
      await S.applySchema(c, { db: database, declarations, declHash: 'd'.repeat(64), release: 2 });
    });
    const service = require('../src/framework2/data-client');
    const erase = service.erase;
    service.erase = async (_config, target, statements, userId, declHash) => {
      assert.equal(target.db, database);
      assert.equal(declHash, 'd'.repeat(64));
      if (process.env.TEST_FRAMEWORK2_ERASE_REPLICA) {
        return erase(_config, target, statements, userId, declHash, { resolve: async () => [process.env.TEST_FRAMEWORK2_ERASE_REPLICA] });
      }
      return inDb(database, async (c) => {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE "${S.roles(database).fn}"`);
        for (const { sql } of statements) await c.query(sql, [userId]);
        await c.query('COMMIT');
      });
    };
    try {
      const task = { kind: 'app_data', target: String(b.id), deletion_id: receipt };
      await require('../src/services/account-deletion-cleanup').perform(task, config, pool);
      await require('../src/services/account-deletion-cleanup').perform(task, config, pool);
    } finally { service.erase = erase; }
    const kept = await inDb(database, async (c) => {
      const [k] = await S.personData.readKept(c);
      for (const name of [k.name, 'notes']) assert.equal((await c.query(`SELECT 1 FROM public."${name}" WHERE owner_id=$1`, [person.id])).rowCount, 0);
      await c.query(`UPDATE public."_homeroom_schema" SET detail=jsonb_set(detail,'{until}',to_jsonb(now() - interval '1 second')) WHERE kind='kept'`);
      return k.name;
    });
    const job = require('../src/workflow/clock/services.ts').JOBS.find((j) => j.name === 'framework2-kept-retention');
    await job.run({ signal: new AbortController().signal }, { pool, config });
    await inDb(database, async (c) => assert.equal((await c.query('SELECT to_regclass($1) AS kept', ['public.' + kept])).rows[0].kept, null));
  });

  await t.test('the module sweep retains live functions and frees an unreferenced module', async () => {
    const runtime = require('../src/services/wasm-runtime');
    const storeModule = async (label) => {
      const bytes = Buffer.from(label);
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      await pool.query(`INSERT INTO wasm_modules (app_id, sha256, bytes, size, used_at)
        VALUES ($1, $2, $3, $4, now() - interval '2 days')`, [a.id, hash, bytes, bytes.length]);
      return hash;
    };
    const live = await storeModule('live');
    const retired = await storeModule('retired');
    await pool.query('UPDATE releases SET module = $2 WHERE app_id = $1 AND seq = (SELECT current_release FROM apps WHERE id = $1)', [a.id, live]);
    await runtime.sweepModules(pool);
    assert.deepEqual(await runtime.moduleBytes(pool, live), Buffer.from('live'));
    assert.equal(await runtime.moduleBytes(pool, retired), null);
  });

  await t.test('what the functions build warns of is an event of the release; a release without one has none', async () => {
    const b = await app();
    const manifest = { name: 'Notes', tables: { notes: NOTES }, functions: { add: { input: { title: { type: 'text', required: true } } } } };
    const files = [
      { path: 'dapp.json', content: Buffer.from(JSON.stringify(manifest)) },
      { path: 'public/index.html', content: Buffer.from(page('fn')) },
      { path: 'functions/add.js', content: Buffer.from('export default async ({ title }, ctx) => ctx.db.query(\'SELECT 1\');') },
    ];
    COMMITS.set(SHA('9'), files);
    COMMITS.set(SHA('a'), files.map((f) => (f.path === 'public/index.html' ? { ...f, content: Buffer.from(page('fn2')) } : f)));
    const warning = 'functions/add.js writes twice outside db.tx: a resend may write the first again. Put both in one db.tx.';
    const built = [];
    const fake = release.io.buildFunctions;
    release.io.buildFunctions = async (config, p, opts) => {
      built.push(opts.declHash);
      return { moduleHash: 'c'.repeat(64), size: 1, warning: built.length === 1 ? warning : null };
    };
    try {
      await deploy(b, SHA('9'));
      await deploy(b, SHA('a'));
    } finally { release.io.buildFunctions = fake; }
    const [r1, r2] = await releases(b);
    assert.equal(r1.module, 'c'.repeat(64));
    assert.equal((await appRow(b)).current_release, r2.seq);
    const { rows } = await pool.query(
      `SELECT session_id, metadata FROM events WHERE app_id = $1 AND event_type = $2 ORDER BY id`, [b.id, release.FUNCTIONS_WARNING_EVENT]);
    assert.deepEqual(rows, [{ session_id: null, metadata: { release: r1.seq, warning } }], 'one event, of the release that warned');
    assert.equal(built.length, 2);
  });

  await t.test('deleting the app drops its database with its roles', async () => {
    const retention = require('../src/services/app-data-retention');
    await retention.purgeData(pool, config, { appId: a.id, dbName: db, framework: 2 }, { skip: ['template', 'files'] });
    assert.equal(await dbManager.databaseExists(db, { strict: true }), false);
    assert.deepEqual(await rolesOf(db), []);
  });
});
