'use strict';

// Before and after shots of an app made on the new framework
// (src/framework2-platform/shots.js), on PostgreSQL: making the pair through
// the environment's own functions, the app gate's answer for each side and
// person, and what the cleanup and the sweep do with it. The repository and
// the ingress API are test boundaries. An older app's pair is a clone of
// production and two images, neither of which such an app has: the first run
// for one stopped at "permission denied for function set_config".
//
// TEST_DATABASE_URL needs an administrative connection. Without a second
// server in TEST_PREVIEW_DATABASE_URL, the first one under another of its
// names stands in for the preview server.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client, Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const PREVIEW_DSN = process.env.TEST_PREVIEW_DATABASE_URL || (() => {
  const u = new URL(DSN);
  u.hostname = u.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  return String(u);
})();
process.env.DB_ADMIN_URL = DSN;
process.env.STAGING_DB_ADMIN_URL = PREVIEW_DSN;
delete process.env.DATABASE_ROLE_SPLIT;
delete process.env.STAGING_DB_SERVER_DRAIN;
process.env.WASM_PROD_DB_SECRET = 'p'.repeat(48);
process.env.WASM_DB_SECRET = 'q'.repeat(48);
process.env.USERNODE_PREVIEWS_DOMAIN = 'apps.test';
process.env.USERNODE_APPS_DOMAIN = 'apps.test';
process.env.EDGE_JWT_SECRET ||= 'framework2-shots-postgres-test';
require('./platform-keys').setPlatformKeys();
for (const name of ['FRONTEND_PASS_KEY', 'WASM_PASS_KEY']) {
  process.env[name] ||= Buffer.from(crypto.generateKeyPairSync('ed25519').privateKey
    .export({ format: 'pem', type: 'pkcs8' })).toString('base64');
}

const release = require('../src/framework2-platform/release');
const shots = require('../src/framework2-platform/shots');
const environment = require('../src/services/shots-environment');
const identities = require('../src/services/shots-identities');
const fixtures = require('../src/services/shots-fixtures');
const visuals = require('../src/services/visuals');
const edgeGate = require('../src/services/edge-gate');
const kube = require('../src/services/kubernetes');
const dbManager = require('../src/services/db-manager');

const BASE = '1'.repeat(40);
const HEAD = '2'.repeat(40);
const NOTES = { read: 'members', write: 'members', columns: { title: { type: 'text', required: true } } };
const commit = (tables, body) => [
  { path: 'dapp.json', content: Buffer.from(JSON.stringify({ name: 'Notes', tables })) },
  { path: 'public/index.html', content: Buffer.from(`<!doctype html><html><head><title>Notes</title></head><body>${body}</body></html>`) },
];
const COMMITS = new Map([
  [BASE, commit({ notes: NOTES }, 'before')],
  [HEAD, commit({ notes: NOTES, tags: { read: 'members', write: 'members', columns: { word: { type: 'text' } } } }, 'after').concat({
    path: 'src/tags.server.ts',
    content: Buffer.from("import { serverFunction } from 'homeroom/server';\nexport const tag = serverFunction({ run() {} });"),
  })],
]);
const MODULE = 'c'.repeat(64);

test('before and after copies of a new-framework app', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  for (const dsn of new Set([DSN, PREVIEW_DSN])) {
    const c = new Client({ connectionString: dsn });
    await c.connect();
    if (!(await c.query(`SELECT 1 FROM pg_database WHERE datname = 'usernode'`)).rows.length) {
      await c.query('CREATE DATABASE usernode').catch((err) => { if (err.code !== '42P04' && err.code !== '23505') throw err; });
    }
    await c.end();
  }
  const dbName = 'f2shots_' + crypto.randomBytes(6).toString('hex');
  await require('./lib/schema-db').create(admin, dbName);
  const at = (dsn, db) => { const u = new URL(dsn); u.pathname = `/${db}`; return String(u); };
  const pool = new Pool({ connectionString: at(DSN, dbName), max: 5 });
  pool.on('error', () => {});

  const io = { ...release.io };
  const reads = [];
  release.io.readCommit = async (_config, _app, { sha }) => {
    reads.push(sha);
    return { sha, files: COMMITS.get(sha), archive: null };
  };
  const wasmRuntime = require('../src/services/wasm-runtime');
  const { buildModule } = wasmRuntime;
  const builds = [];
  wasmRuntime.buildModule = async (_config, db, { app, production, headers }) => {
    builds.push({ production, headers });
    await db.query('INSERT INTO wasm_modules (sha256, bytes, size, app_id) VALUES ($1, $2, 1, $3) ON CONFLICT DO NOTHING', [MODULE, Buffer.from('x'), app.id]);
    return { moduleHash: MODULE };
  };
  const ingresses = new Map();
  const missing = () => Object.assign(new Error('missing'), { code: 404 });
  const gone = async () => { throw missing(); };
  kube._setClientsForTest({
    networking: {
      async readNamespacedIngress({ name }) { if (!ingresses.has(name)) throw missing(); return ingresses.get(name); },
      async listNamespacedIngress() { return { items: [...ingresses.values()] }; },
      async deleteNamespacedIngress({ name }) { if (!ingresses.delete(name)) throw missing(); },
      async createNamespacedIngress({ body }) { ingresses.set(body.metadata.name, body); return body; },
      async replaceNamespacedIngress({ body }) { ingresses.set(body.metadata.name, body); return body; },
    },
    apps: { listNamespacedDeployment: async () => ({ items: [] }), deleteNamespacedDeployment: gone, readNamespacedDeployment: gone },
    core: new Proxy({}, { get: (_t, key) => (String(key).startsWith('list') ? async () => ({ items: [] }) : gone) }),
  });
  const config = { appRuntime: 'kubernetes', kubernetes: { appGate: 'on', appDomain: 'apps.test', appNamespace: 'apps' } };

  // One request as the app gate asks the platform about it.
  async function ask(host, uri = '/', { token = null, gate = 'kubernetes', headers = {} } = {}) {
    const out = { status: 200, headers: new Map(), body: null };
    const res = {
      set(k, v) { out.headers.set(String(k).toLowerCase(), v); return res; },
      get: (k) => out.headers.get(String(k).toLowerCase()),
      setHeader(k, v) { return res.set(k, v); },
      status(code) { out.status = code; return res; },
      type(v) { return res.set('content-type', v); },
      send(body) { out.body = body; return res; }, json(body) { out.body = body; return res; }, end(body) { out.body = body; return res; },
    };
    await edgeGate.handleAccess(pool, { headers: { 'x-forwarded-host': host, 'x-forwarded-method': 'GET', 'x-forwarded-uri': uri,
      ...(gate ? { 'x-usernode-gate': gate } : {}), ...(token ? { 'x-usernode-token': token } : {}), ...headers } }, res);
    return out;
  }
  // The address as the network reaches it: only once it is routed.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    if (![...ingresses.values()].some((i) => i.spec.rules[0].host === u.host)) throw new Error('not routed');
    const answer = await ask(u.host, u.pathname + u.search, { token: options.headers['x-usernode-token'] });
    return new Response('', { status: answer.status, headers: { 'server-timing': `hr-release;desc="${answer.headers.get('x-usernode-release')}"` } });
  };

  const slug = `f2shots-${crypto.randomBytes(3).toString('hex')}`;
  const { rows: [owner] } = await pool.query(`INSERT INTO users (username, password) VALUES ('f2shots_owner', 'x') RETURNING id, username`);
  for (const [name, isAdmin] of [[visuals.CAPTURE_USERNAME, false], [visuals.CAPTURE_ADMIN_USERNAME, true]]) {
    await pool.query(`INSERT INTO users (username, password, is_admin, admin_readonly) VALUES ($1, 'x', $2, $2)
      ON CONFLICT (username) DO UPDATE SET is_admin = $2, admin_readonly = $2`, [name, isAdmin]);
  }
  const { rows: [app] } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, repo_url, status, main_sha, runtime_kind, framework, collab_visibility, view_visibility)
     VALUES ('Notes', $1::text, $2, 'https://github.com/acme/' || $1::text, 'running', $3, 'kubernetes', 2, 'private', 'private') RETURNING *`,
    [slug, owner.id, BASE]);
  const { rows: [session] } = await pool.query('INSERT INTO chat_sessions (app_id, user_id) VALUES ($1, $2) RETURNING *', [app.id, owner.id]);
  const runId = crypto.randomBytes(16).toString('hex');
  await pool.query(`INSERT INTO shot_runs (id, session_id, base_sha, head_sha, intent, state) VALUES ($1, $2, $3, $4, '{}', 'provisioning')`,
    [runId, session.id, BASE, HEAD]);
  const state = (value) => pool.query('UPDATE shot_runs SET state = $2 WHERE id = $1', [runId, value]);
  const names = shots.SIDES.map((side) => shots.databaseName(slug, session.id, runId, side));
  const hosts = Object.fromEntries(shots.SIDES.map((side) => [side, shots.hostname(slug, session.id, runId, side)]));
  const existing = async () => {
    const c = new Client({ connectionString: PREVIEW_DSN });
    await c.connect();
    try { return (await c.query('SELECT datname FROM pg_database WHERE datname = ANY($1::text[]) ORDER BY datname', [names])).rows.map((r) => r.datname); } finally { await c.end(); }
  };
  const roles = async () => {
    const c = new Client({ connectionString: PREVIEW_DSN });
    await c.connect();
    try { return (await c.query('SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE ANY($1::text[])', [names.map((n) => `${n.replaceAll('_', '\\_')}%`)])).rows[0].n; } finally { await c.end(); }
  };
  t.after(async () => {
    globalThis.fetch = realFetch;
    Object.assign(release.io, io);
    wasmRuntime.buildModule = buildModule;
    for (const db of names) await dbManager.dropDatabase(db, { framework: 2 }).catch(() => {});
    kube._setClientsForTest(null);
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });

  // Production serves the before commit already; nothing has the after one.
  const before = await release.buildRelease(config, pool, { app, source: await release.io.readCommit(config, app, { sha: BASE }), base: null, isProduction: false });
  reads.length = 0;
  const makePair = async () => ({
    runId, sessionId: session.id, app, pool, tables: true, rootDir: null, fixtureFingerprint: 'empty', deployments: null,
    sides: Object.fromEntries(Object.entries(await shots.prepare(config, pool, { app, session, runId, shas: { base: BASE, head: HEAD } }))
      .map(([side, made]) => [side, { sha: side === 'base' ? BASE : HEAD, runtimeName: environment.runtimeName(runId, side, 'kubernetes'), ...made }])),
  });
  const pair = await makePair();
  const tokens = await identities.mintShotsAuthTokens(pool, app.id);

  await t.test('each side is its commit\'s release: the one there is, or one made now', async () => {
    assert.equal(pair.sides.base.release.seq, before.seq);
    assert.notEqual(pair.sides.head.release.seq, before.seq);
    assert.deepEqual(reads, [HEAD]);
    assert.equal((await makePair()).sides.head.release.seq, pair.sides.head.release.seq, 'a second run reuses it');
    assert.deepEqual(reads, [HEAD]);
  });

  await t.test('the pair is two databases with their own tables and two addresses', async () => {
    const stages = [];
    const info = await environment.resetPair(config, pair, { onProgress: (p) => stages.push(p.stage) });
    // The browser opens them under private names (a preloaded domain such as
    // .dev is https only), which the proxy sends on to these hosts.
    const label = (host) => host.split('.')[0];
    assert.deepEqual(info.origins, {
      base: `http://${label(hosts.base)}.shots.internal`, head: `http://${label(hosts.head)}.shots.internal`,
    });
    assert.equal(shots.upstreamDomain(), 'apps.test');
    assert.equal(`${label(hosts.base)}.${shots.upstreamDomain()}`, hosts.base);
    assert.deepEqual([info.baseSha, info.headSha], [BASE, HEAD]);
    assert.match(info.baseImageDigest, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(info.baseImageDigest, info.headImageDigest);
    assert.deepEqual(stages, ['create_base', 'create_head', 'deploy_pair']);
    assert.deepEqual(await existing(), [...names].sort());
    const tables = async (db) => {
      const c = new Client({ connectionString: at(PREVIEW_DSN, db) });
      await c.connect();
      try { return (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('notes', 'tags') ORDER BY 1`)).rows.map((r) => r.tablename); } finally { await c.end(); }
    };
    assert.deepEqual([await tables(names[0]), await tables(names[1])], [['notes'], ['notes', 'tags']]);
    assert.deepEqual((await kube.listShotsRuntimes(config)).map((r) => r.runtimeName).sort(),
      shots.SIDES.map((side) => environment.runtimeName(runId, side, 'kubernetes')).sort());
  });

  const pass = (answer) => JSON.parse(Buffer.from(answer.headers.get('x-usernode-pass').split('.')[0], 'base64url'));
  const read = '/_homeroom/v1/t/notes';
  await t.test('each side answers with its own release and database, to the run\'s people only', async () => {
    for (const side of shots.SIDES) {
      const page = await ask(hosts[side], '/', { token: tokens.member });
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('x-usernode-kind'), 'file');
      assert.equal(page.headers.get('x-usernode-release'), String(pair.sides[side].release.seq));
      const rows = await ask(hosts[side], read, { token: tokens.member });
      assert.equal(rows.status, 200);
      assert.equal(pass(rows).db, pair.sides[side].dbName);
      assert.equal(pass(rows).role, 'member');
    }
    assert.equal(pass(await ask(hosts.head, read, { token: tokens.read_only_admin })).role, 'admin');
    const second = pass(await ask(hosts.head, read, { token: tokens.full_admin }));
    assert.equal(second.role, 'member');
    assert.equal(second.user, fixtures.FULL_ADMIN_USER_ID);
    // The page's own address may carry it, as the browser's proxy sends it.
    assert.equal((await ask(hosts.head, `/?token=${tokens.member}`)).status, 200);
  });

  await t.test('a side with server functions sends their calls to a previews\' runner, for its own module', async () => {
    const call = '/_homeroom/v1/f/tag';
    const answer = await ask(hosts.head, call, { token: tokens.member });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('x-usernode-kind'), 'fn');
    assert.equal(answer.headers.get('x-usernode-upstream'), 'usernode-wasm-runner');
    const { scope, mod, db, decl, role } = pass(answer);
    assert.deepEqual({ scope, mod, db, decl, role }, { scope: 'fn', mod: MODULE, db: pair.sides.head.dbName, decl: pair.sides.head.release.declHash, role: 'member' });
    assert.equal(pass(await ask(hosts.head, read, { token: tokens.member })).mod, undefined, 'a table call names no module');
    assert.equal((await ask(hosts.base, call, { token: tokens.member })).status, 404, 'the before commit has none');
    assert.deepEqual(builds, [{ production: false, headers: { 'x-wasm-framework': '2' } }]);
  });

  await t.test('a room is the one socket a copy has, for its own module and release', async () => {
    const room = '/_homeroom/v1/r/match/7?v=1';
    const ws = { upgrade: 'websocket', connection: 'upgrade' };
    const answer = await ask(hosts.head, room, { token: tokens.member, headers: ws });
    assert.equal(answer.status, 200);
    assert.deepEqual([answer.headers.get('x-usernode-kind'), answer.headers.get('x-usernode-upstream')], ['room', 'usernode-wasm-runner']);
    const { scope, mod, db, decl, role, rel, visitor } = pass(answer);
    assert.deepEqual({ scope, mod, db, decl, role, rel, visitor }, { scope: 'room', mod: MODULE, db: pair.sides.head.dbName, decl: pair.sides.head.release.declHash,
      role: 'member', rel: pair.sides.head.release.seq, visitor: undefined });
    assert.equal((await ask(hosts.head, room, { headers: ws })).status, 403, 'nobody else');
    assert.equal((await ask(hosts.base, room, { token: tokens.member, headers: ws })).status, 404, 'no module, no room');
    assert.equal((await ask(hosts.head, read, { token: tokens.member, headers: ws })).status, 404, 'a table has no socket');
  });

  await t.test('a commit whose module was swept gets a release with a new one', async () => {
    await pool.query('DELETE FROM wasm_modules');
    const again = await shots.releaseOfCommit(config, pool, app.id, HEAD);
    assert.notEqual(again.seq, pair.sides.head.release.seq);
    assert.equal(again.module, MODULE);
    assert.equal(builds.length, 2);
    await pool.query('DELETE FROM releases WHERE app_id = $1 AND seq = $2', [app.id, again.seq]);
  });

  await t.test('nobody else gets in, and the people list names nobody else', async () => {
    const jwt = require('../src/services/platform-jwt');
    const as = (user, more = {}) => jwt.signAppIdentityToken({ appId: app.id, user, ttl: '5m', environment: 'preview', ...more });
    assert.equal((await ask(hosts.head)).status, 403);
    assert.equal((await ask(hosts.head, '/', { token: as(owner) })).status, 403, 'the owner\'s own preview identity');
    assert.equal((await ask(hosts.head, '/', { token: as({ id: fixtures.FULL_ADMIN_USER_ID, username: 'x' }, { environment: 'production' }) })).status, 403);
    assert.equal((await ask(hosts.head, '/', { token: as({ id: fixtures.FULL_ADMIN_USER_ID, username: 'x' }, { appId: app.id + 1 }) })).status, 403);
    const people = await ask(hosts.head, '/_homeroom/v1/people', { token: tokens.member });
    assert.equal(people.status, 200);
    const text = JSON.stringify(people.body);
    for (const name of [visuals.CAPTURE_USERNAME, visuals.CAPTURE_ADMIN_USERNAME, fixtures.FULL_ADMIN_USERNAME]) assert.ok(text.includes(name), name);
    assert.ok(!text.includes(owner.username));
    await pool.query(`UPDATE apps SET view_visibility = 'public' WHERE id = $1`, [app.id]);
    const outside = pass(await ask(hosts.head, read));
    assert.deepEqual([outside.role, outside.visitor], ['guest', true], 'a public app is shared with them');
    assert.equal('visitor' in pass(await ask(hosts.head, read, { token: tokens.member })), false);
    await pool.query(`UPDATE apps SET view_visibility = 'private' WHERE id = $1`, [app.id]);
  });

  await t.test('no other address, gate or socket reaches a copy', async () => {
    const token = tokens.member;
    const other = `${slug}--s${session.id}--h${'0'.repeat(8)}.apps.test`;
    assert.equal((await ask(other, '/', { token })).status, 404);
    assert.equal((await ask(hosts.head.replace(`--s${session.id}--`, `--s${session.id + 1}--`), '/', { token })).status, 404);
    assert.equal((await ask(hosts.head, '/', { token, gate: null })).status, 404);
    assert.equal((await ask(hosts.head, '/', { token, headers: { upgrade: 'websocket', connection: 'upgrade' } })).status, 404);
    await pool.query('UPDATE apps SET moderation_suspended_at = NOW() WHERE id = $1', [app.id]);
    assert.equal((await ask(hosts.head, '/', { token })).status, 404);
    await pool.query('UPDATE apps SET moderation_suspended_at = NULL WHERE id = $1', [app.id]);
  });

  await t.test('the copies are kept while the run is under way, and answer nothing after it', async () => {
    assert.deepEqual((await shots.activeDatabases(pool)).sort(), [...names].sort());
    await state('reviewing');
    assert.equal((await ask(hosts.base, '/', { token: tokens.member })).status, 200);
    await state('failed');
    assert.deepEqual(await shots.activeDatabases(pool), []);
    assert.equal((await ask(hosts.base, '/', { token: tokens.member })).status, 404);
    await state('provisioning');
  });

  await t.test('a run that lost its place stops before it makes anything, and one that still owns it cleans up', async () => {
    const lost = Object.assign(new Error('lost'), { code: 'lost' });
    const guard = async (stage) => { if (stage === 'create_head') throw lost; };
    await assert.rejects(environment.resetPair(config, pair, { guard, owns: () => false }), lost);
    assert.equal((await existing()).length, 2, 'the new owner\'s copies are left alone');
    await assert.rejects(environment.resetPair(config, pair, { guard, owns: () => true }), lost);
    assert.deepEqual(await existing(), []);
  });

  await t.test('cleaning up leaves no address, database or login, and may run twice', async () => {
    await environment.resetPair(config, pair);
    assert.equal((await existing()).length, 2);
    const gc = require('../src/services/shots-gc');
    const run = { id: runId, app_slug: slug, session_id: session.id, framework: 2 };
    assert.deepEqual(await gc.cleanupRunResources(config, run), []);
    assert.deepEqual(await existing(), []);
    assert.equal(ingresses.size, 0);
    assert.equal(await roles(), 0);
    assert.deepEqual(await gc.cleanupRunResources(config, run), []);
    await environment.resetPair(config, pair);
    await environment.cleanupPair(config, pair);
    assert.deepEqual(await existing(), []);
    assert.equal(ingresses.size, 0);
    assert.equal(await roles(), 0);
  });
});
