'use strict';

// Exercise production delivery and an isolated preview on PostgreSQL. The
// repository, ingress API and browser check service are test boundaries.
// TEST_DATABASE_URL requires an administrative PostgreSQL connection.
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
const release = require('../src/framework2-platform/release');
const store = require('../src/framework2/frontend-store');
const dbManager = require('../src/services/db-manager');
const S = require('../src/framework2/schema');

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
  [SHA('3'), tree({ tables: WITH_PINNED, body: 'v3' })],
  // A breaking change (a column dropped), without and with a version bump.
  [SHA('4'), tree({ tables: NO_NOTE, body: 'v4', migrations: PIN, drop: { columns: { notes: ['note'] } } })],
  [SHA('5'), tree({ tables: NO_NOTE, body: 'v5', migrations: PIN, drop: { columns: { notes: ['note'] } }, apiVersion: 2 })],
  [SHA('6'), tree({ tables: WITH_PINNED, migrations: PIN })],
  [SHA('8'), tree({ tables: { notes: { ...NOTES, columns: { ...WITH_PINNED.notes.columns, color: { type: 'text' } } } }, body: 'preview' })],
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
  if (!PREVIEW_DSN) {
    release.io.copyDatabase = async (_app, twin) => {
      await dbManager.createFramework2Database(twin);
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
    async listNamespacedIngress() { return { items: [...ingresses.values()] }; },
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
  const draft = require('../src/workflow/first-build-draft/machine.ts');
  const draftWork = require('../src/workflow/first-build-draft/services.ts').draftServices({ config, pool });
  draftWork[draft.VERIFY].backoffMs = () => 0;
  draftWork[draft.WORK].backoffMs = () => 0;
  const services = {
    ...draftWork,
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
  const rt = createRuntime({ pool, machines: [releaseMachine, delivery, governance, previews, draft.firstBuildDraft()], pollMs: 50, publish: async () => {}, services });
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

  await t.test('adding a column retains existing rows and supplies the default', async () => {
    await deploy(a, SHA('3'));
    assert.equal((await appRow(a)).current_release, 3);
    assert.match(await pageOf(a, 3), /<body>v3/);
    const result = await inDb(db, c => c.query('SELECT title, pinned FROM public.notes ORDER BY title'));
    assert.deepEqual(result.rows, [{ title: 'first', pinned: false }, { title: 'second', pinned: false }]);
  });

  await t.test('a release gives the project the icon and the first version\'s card picture its commit holds', async () => {
    const p = await app();
    const { rows: [issue] } = await pool.query('SELECT COALESCE(MAX(github_issue_number), 0) + 1 AS n FROM issues WHERE app_id = $1', [p.id]);
    await pool.query(
      `INSERT INTO homeroom_bot_first_versions (app_id, user_id, brief, bot_builds, status, issue_number) VALUES ($1, $2, 'Notes', TRUE, 'filed', $3)`,
      [p.id, owner.id, issue.n]);
    await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, linked_issues, merged_at) VALUES ($1, $2, ARRAY[$3::int], NOW())`,
      [p.id, owner.id, issue.n]);
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const files = tree({ tables: { notes: NOTES } });
    files[0].content = Buffer.from(JSON.stringify({ name: 'Notes', tables: { notes: NOTES }, icon: { image: 'brand/icon.png', emoji: '📝', color: '#FFA552' } }));
    COMMITS.set(SHA('c'), [...files, { path: 'brand/icon.png', content: PNG }, { path: 'brand/card.png', content: PNG }]);
    await deploy(p, SHA('c'));
    const row = await appRow(p);
    assert.equal(row.current_release, 1);
    assert.ok(row.icon_image_id);
    assert.equal(row.icon_color.toLowerCase(), '#ffa552');
    assert.equal(row.featured_illustration.tint, 'orange');
    const { rows: [icon] } = await pool.query('SELECT data FROM app_icons WHERE app_id = $1', [p.id]);
    assert.ok(icon.data.equals(PNG));
  });

  await t.test('server functions are built with their release, and a change to one moves only the pointer', async (t) => {
    const p = await app();
    const wasmRuntime = require('../src/services/wasm-runtime');
    const { buildModule } = wasmRuntime;
    t.after(() => { wasmRuntime.buildModule = buildModule; });
    const module = (c) => c.repeat(64);
    let answer = module('a');
    const asked = [];
    wasmRuntime.buildModule = async (_config, db, { archive, production, headers }) => {
      const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'f2-functions-'));
      try {
        require('node:child_process').execFileSync('tar', ['-xzf', '-', '-C', dir], { input: archive });
        asked.push({ production, headers, map: JSON.parse(fs.readFileSync(path.join(dir, 'homeroom.functions.json'), 'utf8')),
          files: fs.readdirSync(dir, { recursive: true }).filter((f) => /\.\w+$/.test(f)).sort() });
      } finally { fs.rmSync(dir, { recursive: true }); }
      if (!answer) throw Object.assign(new Error('Wasm build refused: x'), { wasmBuild: true, reason: 'src/lists.server.ts imports pg' });
      await db.query('INSERT INTO wasm_modules (sha256, bytes, size, app_id, used_at) VALUES ($1, $2, 1, $3, NOW() - INTERVAL \'3 days\')', [answer, Buffer.from('x'), p.id]);
      return { moduleHash: answer };
    };
    const commit = (body) => [...tree({ tables: { notes: { ...NOTES, viaFunctions: ['add'] } } }),
      { path: 'src/limits.ts', content: Buffer.from('export const MOST = 3;') },
      { path: 'src/notes.server.ts', content: Buffer.from(`import { serverFunction } from 'homeroom/server';
        export const addNote = serverFunction({ allow: { notes: ['add'] }, async run() { ${body} } });`) }];
    COMMITS.set(SHA('d'), commit('return 1;'));
    COMMITS.set(SHA('e'), commit('return 2;'));
    COMMITS.set(SHA('f'), commit('return 3;'));
    await deploy(p, SHA('d'));
    assert.deepEqual(asked[0], { production: true, headers: { 'x-wasm-framework': '2' }, map: { addNote: 'src/notes.server.ts' },
      files: ['homeroom.functions.json', 'src/limits.ts', 'src/notes.server.ts'] });
    const [r1] = await releases(p);
    assert.equal(r1.module, module('a'));
    assert.deepEqual(r1.declarations.functions, { addNote: { allow: { notes: ['add'] }, call: 'members', input: {} } });
    answer = module('b');
    await deploy(p, SHA('e'));
    assert.deepEqual((await switches(prodDb(p))).map((s) => s.release), ['1'], 'the database is not touched');
    assert.equal((await appRow(p)).current_release, 2);
    // The sweep keeps the module an address serves, however long unused.
    await wasmRuntime.sweepModules(pool);
    assert.deepEqual((await pool.query('SELECT sha256 FROM wasm_modules WHERE app_id = $1', [p.id])).rows, [{ sha256: module('b') }]);
    // A refused build leaves what serves, with the runner's reason.
    answer = null;
    await deploy(p, SHA('f'));
    assert.equal((await appRow(p)).current_release, 2);
    const event = (await told(DELIVERY, deliveryKey(p.id))).at(-1);
    assert.equal(event.type, 'ReleaseFailed');
    assert.match(event.payload.result.message, /The server functions were refused: src\/lists\.server\.ts imports pg/);
  });

  await t.test('a drop or custom migration leaves the serving pointer and items intact', async () => {
    for (const revision of ['4', '5', '6']) {
      await deploy(a, SHA(revision));
      assert.equal((await appRow(a)).current_release, 3);
      const event = (await told(DELIVERY, deliveryKey(a.id))).at(-1);
      assert.equal(event.type, 'ReleaseFailed');
      assert.equal(event.payload.result.failed, 'release_refused');
      const rows = await inDb(db, c => c.query('SELECT title FROM public.notes ORDER BY title'));
      assert.deepEqual(rows.rows.map(r => r.title), ['first', 'second']);
    }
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

  await t.test('a preview starts empty, keeps its writes isolated and retires its database', async () => {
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
    const recovery = require('../src/services/staging-recovery');
    assert.equal(await recovery.tablesPreviewStatus(row, SHA('8')), 'ready');
    assert.equal(await recovery.stagingNeedsRebuild(row, { headSha: SHA('8') }), false);
    assert.equal(await recovery.tablesPreviewStatus(row, SHA('3')), 'missing');
    assert.equal(await recovery.tablesPreviewStatus({ ...row, release_seq: null }), 'missing');
    const r = (await releases(a)).at(-1);
    assert.equal(r.commit_sha, SHA('8'));
    assert.equal(row.release_seq, r.seq);
    assert.equal((await appRow(a)).current_release, servingBefore, 'production does not move');
    assert.ok((await columns(twin, 'notes')).includes('color'));
    assert.ok(!(await columns(db, 'notes')).includes('color'), 'production\'s database does not change');
    const previewRows = await inDb(twin, c => c.query('SELECT title FROM public.notes'));
    assert.deepEqual(previewRows.rows, []);
    await inDb(twin, c => c.query("INSERT INTO public.notes (title, owner_id) VALUES ('preview only', 1)"));
    const liveRows = await inDb(db, c => c.query('SELECT title FROM public.notes ORDER BY title'));
    assert.deepEqual(liveRows.rows.map(r => r.title), ['first', 'second']);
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

  await t.test('a saved first build resumes on two isolated databases without publishing', async t => {
    const preparation = require('../src/framework2-creation/prepare-draft');
    const project = await app();
    const appId = project.id;
    const sha = crypto.randomBytes(20).toString('hex');
    await pool.query('UPDATE users SET has_platform_access=true WHERE id=$1', [owner.id]);
    await pool.query("UPDATE apps SET tables_starter='react-vite' WHERE id=$1", [appId]);
    await pool.query("INSERT INTO app_collaborators(app_id,user_id,status) VALUES ($1,$2,'member') ON CONFLICT DO NOTHING", [appId, owner.id]);
    await pool.query(`INSERT INTO homeroom_bot_first_versions
      (app_id,user_id,brief,bot_builds,status,issue_number,creation_contract_version)
      VALUES ($1,$2,'Tasks',true,'filed',1,2)`, [appId, owner.id]);
    const sessionId = (await pool.query(`INSERT INTO chat_sessions
      (app_id,user_id,status,branch_name,created_from_issue_number) VALUES ($1,$2,'active','draft',1) RETURNING id`,
    [appId, owner.id])).rows[0].id;
    const runId = (await pool.query(`INSERT INTO homeroom_bot_runs
      (app_id,issue_number,mode,verdict,build_session_id,go_ahead_at) VALUES ($1,1,'live','ready',$2,now()) RETURNING id`,
    [appId, sessionId])).rows[0].id;
    const key = { appId, runId, sessionId, sha };
    const plan = require('../src/framework2-creation/planning').prepare({ version: 2 }, { bullets: ['Tasks'], questions: [],
      mainAction: { open: '', fields: [{ label: 'Task', type: 'text' }], submit: 'Add', transition: '', result: '' } });
    plan.access = { version: 2, preset: 'members' };
    plan.accessDecision = plan.questions[0].accessId;
    plan.checkpoint = { runId, sessionId, sha };
    await pool.query('UPDATE homeroom_bot_runs SET plan=$2 WHERE id=$1', [runId, plan]);
    assert.deepEqual(await preparation.reconcile(pool), { requested: 0 }, 'leave old checkpoints alone');
    const drafts = require('../src/framework2-creation/drafts');
    await assert.rejects(drafts.transaction(pool, async db => {
      assert.equal(await preparation.request(db, key), true);
      throw new Error('checkpoint rolled back');
    }), /checkpoint rolled back/);
    // Simulate a committed reservation without an event.
    assert.ok(await drafts.reserve(pool, key));
    await pool.query('UPDATE first_build_drafts SET preparation_requested_at=now() WHERE session_id=$1', [sessionId]);
    assert.equal(await preparation.request(pool, key), false);
    const owned = async () => (await pool.query('SELECT * FROM first_build_drafts WHERE session_id=$1', [sessionId])).rows[0];
    const { draft_db, verify_db } = await owned();
    appDbs.add(draft_db);
    appDbs.add(verify_db);
    // Replace just the server boundary with the disposable PostgreSQL cluster.
    const create = dbManager.createFramework2Database;
    const apply = dbManager.applyFramework2Schema;
    const created = [];
    t.mock.method(dbManager, 'previewServerConfigured', () => true);
    t.mock.method(dbManager, 'previewServerDraining', () => false);
    t.mock.method(dbManager, 'createFramework2Database', async (db, opts) => {
      assert.equal(opts.server, dbManager.PREVIEW_SERVER);
      created.push(db);
      await create(db);
      if (created.length === 1) {
        assert.equal(await drafts.ready(pool, pending, () => assert.fail('premature verifier')), false);
        throw new Error('interrupted after creation');
      }
    });
    t.mock.method(dbManager, 'applyFramework2Schema', (db, options, opts) => {
      assert.equal(opts.server, dbManager.PREVIEW_SERVER);
      return apply(db, options);
    });
    COMMITS.set(sha, require('../src/services/app-creator').starterFiles(await appRow(project)));
    let builds = 0;
    t.mock.method(require('../src/framework2-platform/react-release'), 'buildReactAssets', async (_config, a, head) => {
      assert.equal(head, sha);
      builds++;
      return [{ path: 'public/index.html', content: Buffer.from(page('<div id="root"></div>')) }];
    });
    assert.deepEqual(await preparation.reconcile(pool), { requested: 1 });
    assert.deepEqual(await preparation.reconcile(pool), { requested: 0 });
    await draft.enqueue(pool, key);
    const gate = require('../src/services/edge-gate');
    const verifier = require('../src/framework2-creation/verify-draft');
    const access = async (spec, token, method = 'GET', host = new URL(spec.url).host, uri = '/_homeroom/v1/t/entries') => {
      const headers = {};
      const res = { set(k, v) { headers[k] = v; }, status(n) { this.code = n; return this; }, send() {} };
      await gate.handleAccess(pool, { headers: { 'x-forwarded-host': host, 'x-forwarded-method': method,
        'x-forwarded-uri': uri, 'x-usernode-gate': 'kubernetes', authorization: 'DraftProbe ' + token } }, res);
      return { status: res.code, pass: headers['X-Usernode-Pass'] };
    };
    const keys = crypto.generateKeyPairSync('ed25519');
    const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.WASM_PASS_KEY = process.env.FRONTEND_PASS_KEY = pem;
    const adminCall = dbManager.withAdminClient;
    let drafted = draft_db, opened = null;
    t.mock.method(dbManager, 'withAdminClient', (db, fn, options) => {
      assert.equal(db, drafted);
      assert.equal(options.server, dbManager.PREVIEW_SERVER);
      return adminCall(db, fn);
    });
    const jobs = [];
    const seen = [];
    const routeChecks = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const { host, pathname, search } = new URL(url);
      const ingress = [...ingresses.values()].find(i => i.spec.rules.some(r => r.host === host));
      assert.ok(ingress);
      Object.assign(ingress.metadata, { uid: 'owned', resourceVersion: '1' });
      const headers = new Headers();
      const res = { set(k, v) { headers.set(k, v); }, type() { return this; }, status(n) { this.code = n; return this; }, send() {} };
      const probe = host.includes('--v');
      if (!probe) assert.equal(options.headers.authorization, undefined);
      await gate.handleAccess(pool, { headers: { 'x-forwarded-host': host, 'x-forwarded-method': 'GET',
        'x-forwarded-uri': pathname + search, 'x-usernode-gate': probe ? 'kubernetes' : 'draft-v1',
        authorization: options.headers.authorization } }, res);
      assert.equal(res.code, 200);
      if (probe) headers.set('server-timing', 'hr-release;desc="' + headers.get('x-usernode-release') + '"');
      else headers.set('content-type', 'text/html');
      routeChecks.push(host);
      return { headers, status: res.code };
    });
    t.mock.method(require('../src/services/docker'), 'runOneShot', async (_name, options) => {
      const spec = JSON.parse(options.env.DRAFT_PROBE);
      if (opened) return opened(spec);
      jobs.push(spec);
      if (jobs.length === 1) return { stdout: 'VERIFIED wrong' };
      const host = new URL(spec.url).host;
      for (const bearer of [jobs[0].writer, '0'.repeat(64)]) seen.push((await access(spec, bearer)).status);
      seen.push((await access(spec, spec.reader, 'POST')).status);
      seen.push((await access(spec, spec.writer, 'GET', host.replace('--s' + sessionId, '--s99999'))).status);
      await pool.query("UPDATE first_build_drafts SET probe_until=now()-interval '1 second' WHERE session_id=$1", [sessionId]);
      seen.push((await access(spec, spec.writer)).status);
      await pool.query("UPDATE first_build_drafts SET probe_until=now()+interval '1 minute' WHERE session_id=$1", [sessionId]);
      seen.push((await access(spec, spec.writer, 'GET', host.replace('--v1.', '--v2.'))).status);
      seen.push((await access(spec, spec.writer, 'GET', host, '/_homeroom/v1/live')).status);
      seen.push((await access(spec, spec.writer, 'GET', host, '/')).status);
      for (const token of [spec.writer, spec.reader]) {
        const result = await access(spec, token);
        seen.push(JSON.parse(Buffer.from(result.pass.split('.')[0], 'base64url')));
      }
      await inDb(verify_db, c => c.query("INSERT INTO entries (text, owner_id) VALUES ('probe', 1)"));
      return { stdout: 'VERIFIED ' + spec.challenge };
    });
    const pending = { ...key, creatorId: owner.id, release: 1 };
    assert.equal(await drafts.ready(pool, pending, () => assert.fail('premature verifier')), false);
    await settle();
    const d = await owned();
    assert.deepEqual(created, [verify_db, verify_db, draft_db]);
    assert.equal(builds, 1);
    assert.equal((await releases(project)).length, 1);
    assert.ok(d.prepared_at && d.prepared_release);
    assert.equal(jobs.length, 2);
    assert.equal(routeChecks.length, 4);
    const routing = require('../src/framework2-creation/draft-routes');
    const routeName = 'sv-checkpoint-' + appId + '-s' + sessionId + '-r' + d.prepared_release;
    await routing.sweep(config, pool);
    assert.ok(ingresses.has(routeName));
    assert.deepEqual(seen.slice(0, 8), [404, 404, 404, 404, 404, 404, 404, 200]);
    assert.deepEqual(seen.slice(8).map(p => [p.db, p.role, p.user]), [[verify_db, 'member', 1], [verify_db, 'member', 2]]);
    assert.ok(d.ready_at && d.verified_at && d.probe_finished_at);
    assert.equal(d.probe_writer, null);
    assert.equal((await access(jobs[1], jobs[1].reader)).status, 404);
    assert.ok(await drafts.verified(pool, pending));
    assert.equal((await appRow(project)).current_release, null);
    assert.deepEqual((await pool.query('SELECT release_seq,wasm_twin FROM chat_sessions WHERE id=$1', [sessionId])).rows[0],
      { release_seq: null, wasm_twin: null });
    assert.equal(await inDb(draft_db, async c => (await c.query('SELECT * FROM entries')).rowCount), 0);
    const [stored] = await releases(project);
    await inDb(draft_db, c => c.query("INSERT INTO entries (text, owner_id) VALUES ('dirty', 1)"));
    assert.equal(await verifier.clean(draft_db, d.prepared_release, stored.declarations_hash, stored.declarations), false);
    assert.equal(await verifier.clean(draft_db, d.prepared_release + 1, stored.declarations_hash, stored.declarations), false);
    assert.equal(builds, 1);
    await pool.query("UPDATE chat_sessions SET status='archived' WHERE id=$1", [sessionId]);
    assert.deepEqual(await preparation.prepare(config, pool, key, { fence() {} }), { stale: true });
    assert.ok((await owned()).retired_at);

    await routing.sweep(config, pool);
    assert.ok(!ingresses.has(routeName));
    // The next eligible session cannot fall back to the primary server.
    const next = (await pool.query(`INSERT INTO chat_sessions
      (app_id,user_id,status,branch_name,created_from_issue_number) VALUES ($1,$2,'active','later',1) RETURNING id`,
    [appId, owner.id])).rows[0];
    const later = { ...key, sessionId: next.id };
    plan.checkpoint.sessionId = next.id;
    await pool.query('UPDATE homeroom_bot_runs SET plan=$2,build_session_id=$3 WHERE id=$1', [runId, plan, next.id]);
    assert.equal(await preparation.request(pool, later), true);
    const offline = t.mock.method(dbManager, 'previewServerDraining', () => true);
    await assert.rejects(preparation.prepare(config, pool, later, { fence() {}, triesLeft: 1 }), /unavailable/);
    offline.mock.restore();
    assert.equal(builds, 1);
    COMMITS.set(sha, [{ path: 'dapp.json', content: '{}' }]);
    await settle();
    const rejected = (await pool.query('SELECT * FROM first_build_drafts WHERE session_id=$1', [next.id])).rows[0];
    assert.ok(rejected.retired_at);
    assert.equal(rejected.prepared_at, null);
    assert.equal((await releases(project)).length, 1);
    assert.equal(created.length, 3);

    // A finished build nobody saved early, of a plan with no main action: it
    // goes the same way and is only opened. One that does not open is no draft.
    const files = require('../src/services/app-creator').starterFiles(await appRow(project));
    delete plan.mainAction;
    const landed = async (n, check) => {
      const id = (await pool.query(`INSERT INTO chat_sessions (app_id,user_id,status,branch_name,created_from_issue_number)
        VALUES ($1,$2,'active',$3,1) RETURNING id`, [appId, owner.id, 'landed' + n])).rows[0].id;
      const built = { ...key, sessionId: id };
      plan.checkpoint = { runId, sessionId: id, sha, finished: true };
      await pool.query('UPDATE homeroom_bot_runs SET plan=$2,build_session_id=$3 WHERE id=$1', [runId, plan, id]);
      COMMITS.set(sha, files);
      opened = check;
      assert.equal(await preparation.request(pool, built), true);
      const row = async () => (await pool.query('SELECT * FROM first_build_drafts WHERE session_id=$1', [id])).rows[0];
      const own = await row();
      drafted = own.draft_db;
      appDbs.add(own.draft_db);
      appDbs.add(own.verify_db);
      await settle();
      return row();
    };
    const actions = [];
    const broken = await landed(1, spec => {
      actions.push(spec.action);
      throw Object.assign(new Error('exit 1'), { stdout: 'FAILED opening' });
    });
    assert.ok(broken.prepared_at && broken.retired_at);
    assert.equal(broken.ready_at, null);
    const good = await landed(2, spec => { actions.push(spec.action); return { stdout: 'VERIFIED ' + spec.challenge }; });
    assert.ok(good.ready_at && good.verified_at);
    assert.ok(actions.length >= 2 && actions.every(a => a === null));
    assert.equal((await appRow(project)).current_release, null);
    COMMITS.delete(sha);
  });

  await t.test('a React project previews an additive edit and keeps published rows on promotion', async (t) => {
    const project = await app();
    await pool.query("UPDATE apps SET tables_starter = 'react-vite' WHERE id = $1", [project.id]);
    const files = require('../src/services/app-creator').starterFiles(project);
    const manifest = JSON.parse(files.find(f => f.path === 'dapp.json').content);
    manifest.tables.entries.columns.color = { type: 'text' };
    manifest.tables.notes = { preset: 'private', columns: { text: { type: 'text' } } };
    const changed = files.map(f => f.path === 'dapp.json' ? { ...f, content: JSON.stringify(manifest) } : f);
    COMMITS.set(SHA('0'), files);
    COMMITS.set(SHA('e'), changed);
    t.after(() => { for (const c of ['0', 'e', '7', '9']) COMMITS.delete(SHA(c)); });

    // This suite owns PostgreSQL and the workflow. Its disposable-worker boundary
    // returns the same browser assets a Vite build supplies to the frontend store.
    const worker = require('../src/framework2-platform/react-release');
    t.mock.method(worker, 'buildReactAssets', async (_config, app, sha) => {
      assert.equal(app.id, project.id);
      assert.ok(['0', 'e', '7', '9'].map(SHA).includes(sha));
      return [{ path: 'public/index.html', content: Buffer.from(page('<div id="root"></div>')) }];
    });
    await deploy(project, SHA('0'));
    const first = (await appRow(project)).current_release;
    assert.ok(first);
    assert.match(await pageOf(project, first), /id="root"/);
    const db = prodDb(project);
    const values = database => inDb(database, async c => (await c.query('SELECT text FROM entries ORDER BY id')).rows.map(row => row.text));
    await inDb(db, c => c.query("INSERT INTO entries (text, owner_id) VALUES ('keep me', 1)"));

    // The change that builds the first version stays shared, as its creator
    // agreed. The same commit is accepted from any other change.
    await pool.query(`INSERT INTO homeroom_bot_first_versions
      (app_id,user_id,brief,bot_builds,status,issue_number,creation_contract_version) VALUES ($1,$2,'Tasks',true,'filed',1,2)`,
    [project.id, owner.id]);
    const build = async issue => {
      const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions (app_id,user_id,status,branch_name,created_from_issue_number)
        VALUES ($1,$2,'active',$3,$4) RETURNING id`, [project.id, owner.id, 'issue-' + issue, issue]);
      return release.buildRelease(config, pool, { app: await appRow(project), source: { sha: SHA('e'), files: changed },
        base: await release.currentRelease(pool, project.id), isProduction: false, sessionId: s.id });
    };
    await assert.rejects(build(1), err => err.code === 'tables_only' && /creator agreed to shared data/.test(err.message));
    assert.ok((await build(2)).seq > first);

    const { rows: [session] } = await pool.query(
      "INSERT INTO chat_sessions (app_id, user_id, status, branch_name, pr_number, reviewed_head_sha) VALUES ($1,$2,'promoted','feature',42,$3) RETURNING id",
      [project.id, owner.id, SHA('e')]);
    await rt.append(previews, sessionKey(session.id), { type: 'RevisionSubmitted',
      payload: { sessionId: session.id, head: SHA('e'), source: 'test', trigger: 'commit-push' } },
      { requestKey: `t-${++rk}`, source: { kind: 'system' }, appId: project.id });
    await settle();
    const { rows: [preview] } = await pool.query('SELECT wasm_twin, release_seq FROM chat_sessions WHERE id=$1', [session.id]);
    assert.ok(preview.release_seq > first);
    // What people read before they vote: the version this change's head was
    // built into, compared with the one it was made from.
    const access = require('../src/framework2-platform/change-access');
    const row = (over) => ({ id: session.id, app_id: project.id, status: 'promoted', reviewed_head_sha: SHA('e'), ...over });
    const told = await access.forSession(pool, row());
    assert.deepEqual([told.state, told.first, told.items.map(i => [i.effect, i.kind, i.name])], ['changes', false, [['new', 'list', 'notes']]]);
    assert.deepEqual(await access.forSession(pool, row({ reviewed_head_sha: SHA('f') })), { state: 'unknown', first: false, items: [] },
      'a head with no version yet');
    assert.equal((await access.forSession(pool, row({ reviewed_head_sha: SHA('0') }))).first, true, 'the version the project started with');
    assert.equal((await access.forSessions(pool, [row(), row({ id: 0, app_id: 0 })])).size, 1, 'a change of no such app says nothing');
    const recorded = await pool.query('SELECT seq, base_seq, function_code FROM releases WHERE app_id = $1 ORDER BY seq', [project.id]);
    assert.deepEqual(recorded.rows.map(x => [Number(x.base_seq), x.function_code]), recorded.rows.map((x) => [Number(x.seq) === first ? 0 : first, {}]));
    const twin = preview.wasm_twin.db;
    appDbs.add(twin);
    assert.ok((await columns(twin, 'entries')).includes('color'));
    await inDb(twin, c => c.query("INSERT INTO entries (text, owner_id) VALUES ('preview only', 2)"));
    assert.deepEqual(await values(db), ['keep me']);
    assert.equal((await appRow(project)).current_release, first);
    await deploy(project, SHA('e'));
    assert.ok((await appRow(project)).current_release > first);
    assert.ok((await columns(db, 'entries')).includes('color'));
    assert.deepEqual(await values(db), ['keep me']);
    assert.deepEqual(await access.forSession(pool, row({ status: 'merged' })), told, 'the same once it is live');
    const rules = await inDb(db, c => c.query("SELECT qual FROM pg_policies WHERE tablename = 'notes' AND policyname = 'hr_select'"));
    assert.match(rules.rows[0].qual, /owner_id/, 'the private table is live with its rule');

    // A later change gives both live tables other rules, and another gives them back.
    const opened = JSON.parse(JSON.stringify(manifest));
    opened.tables.notes.preset = 'members';
    opened.tables.entries.preset = 'private';
    COMMITS.set(SHA('7'), changed.map(f => f.path === 'dapp.json' ? { ...f, content: JSON.stringify(opened) } : f));
    COMMITS.set(SHA('9'), changed);
    await inDb(db, c => c.query("INSERT INTO notes (text, owner_id) VALUES ('mine', 1)"));
    const seen = () => inDb(db, async (c) => {
      const as = async (id) => {
        await c.query('BEGIN');
        try {
          await c.query("SELECT set_config('homeroom.user', $1, true), set_config('homeroom.role', 'member', true)", [String(id)]);
          await c.query(`SET LOCAL ROLE "${S.roles(db).tbl}"`);
          return (await c.query('SELECT (SELECT count(*)::int FROM entries) AS entries, (SELECT count(*)::int FROM notes) AS notes')).rows[0];
        } finally { await c.query('ROLLBACK'); }
      };
      return [await as(1), await as(2)];
    });
    const one = { entries: 1, notes: 1 };
    assert.deepEqual(await seen(), [one, { entries: 1, notes: 0 }]);
    for (const [sha, other] of [[SHA('7'), { entries: 0, notes: 1 }], [SHA('9'), { entries: 1, notes: 0 }]]) {
      const was = (await appRow(project)).current_release;
      await deploy(project, sha);
      assert.ok((await appRow(project)).current_release > was, 'the release is live');
      assert.deepEqual(await seen(), [one, other]);
      assert.deepEqual(await values(db), ['keep me']);
    }
  });

  await t.test('deleting the app drops its database with its roles', async () => {
    const retention = require('../src/services/app-data-retention');
    await retention.purgeData(pool, config, { appId: a.id, dbName: db, framework: 2 }, { skip: ['template', 'files'] });
    assert.equal(await dbManager.databaseExists(db, { strict: true }), false);
    assert.deepEqual(await rolesOf(db), []);
  });
});
