'use strict';
// The checks of framework2-stack.sh (framework v2, step 2, build step 8):
// lines 1 to 6 of app-reviews/STEP2-FRONTEND-DESIGN.md, made exact by
// STEP2-BACKEND-DESIGN.md B16, against the real services.
//
//   node framework2-stack.js keys <dir>     fresh keys and env files (no output)
//   node framework2-stack.js seed           people, the projects, their repositories
//   node framework2-stack.js lines 1,2,3,5,6
//   node framework2-stack.js old-seed | old-checks <file> | old-record <file> <checks> | old-compare <a> <b> [out] [checksA] [checksB]   (line 4)
//
// It runs in a container of the platform's own image on the stack's network
// (framework2-stack.sh), so the app hosts resolve to the ingress, the
// platform's own modules are at hand (pg, bcrypt, its signers), and the
// repositories are the ones the platform reads. Results go to
// $OUT/results-<pg>.json, one entry a check: { line, name, ok, ms, detail }.
//
// People: each persona signs in to the platform with a password and asks
// GET /api/iframe-token for the app, as the shell does. A private app's
// non-member gets no token there (404, recorded); theirs is signed by the
// platform's own signer (services/platform-jwt.js) with the platform's key,
// which is what a member who has since left still holds.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const APP_ROOT = process.env.APP_ROOT || '/app';
const appRequire = (m) => require(require.resolve(m, { paths: [APP_ROOT] }));
const OUT = process.env.OUT || '/out';
const TEST = __dirname;
const APPS_DOMAIN = 'apps.homeroom.test';
const PLATFORM = process.env.PLATFORM || 'http://platform:3000';
const BROWSER = process.env.BROWSER || 'http://f2s8-browser:3000';
const AI = process.env.AI || 'http://f2s8-ai:3000';
const FRONTEND = process.env.FRONTEND || 'http://f2s8-frontend:3000';
const DATA_HOST = process.env.DATA_HOST || 'usernode-wasm-prod-data-pods.social-apps.svc';
const OWNER = 'f2-test';
const API = '/_homeroom/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ── Keys ────────────────────────────────────────────────────────────────

function keys(dir) {
  const hex = (n) => crypto.randomBytes(n).toString('hex');
  const edPem = () => crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const rawPub = (pem) => {
    const der = crypto.createPublicKey(pem).export({ format: 'der', type: 'spki' });
    return der.subarray(der.length - 32).toString('base64');
  };
  const oneLine = (pem) => String(pem).trim().replace(/\n/g, '\\n');
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const iframePriv = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const iframePub = rsa.publicKey.export({ type: 'spki', format: 'pem' });
  const prodPass = edPem();
  const prevPass = edPem();
  const frontPass = edPem();
  const prodDbSecret = hex(24);
  const prevDbSecret = hex(24);
  // The production runners' token, as wasm-production.js runnerToken derives it.
  const prodRunnerToken = crypto.createHmac('sha256', crypto.createPrivateKey(prodPass).export({ format: 'der', type: 'pkcs8' }))
    .update('usernode-wasm-prod-runner-token').digest('hex');
  const pgPassword = hex(16);
  const frontendDbPassword = hex(16);
  const people = Object.fromEntries(['ana', 'ben', 'boss', 'sam', 'platformadmin'].map((n) => [n, hex(12)]));
  const w = (name, lines) => fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`, { mode: 0o600 });
  w('pg.env', [`POSTGRES_PASSWORD=${pgPassword}`]);
  fs.writeFileSync(path.join(dir, 'frontend-db.password'), frontendDbPassword, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify(people), { mode: 0o600 });
  const platformEnv = [
    'NODE_ENV=development', 'PORT=3000', 'LOG_LEVEL=INFO',
    `DATABASE_URL=postgres://postgres:${pgPassword}@f2s8-pg:5432/usernode`,
    `SESSION_SECRET=${hex(32)}`, 'ADMIN_USERNAME=platformadmin', `ADMIN_PASSWORD=${people.platformadmin}`,
    `DATA_ENCRYPTION_KEY=${hex(32)}`, `EDGE_JWT_SECRET=${hex(32)}`, `WORKER_JWT_SECRET=${hex(32)}`,
    `IFRAME_JWT_PRIVATE_KEY=${oneLine(iframePriv)}`, `IFRAME_JWT_PUBLIC_KEY=${oneLine(iframePub)}`,
    'USERNODE_DOMAIN=homeroom.test', `USERNODE_APPS_DOMAIN=${APPS_DOMAIN}`, 'CLI_CANONICAL_ORIGIN=https://homeroom.test',
    // Lifecycle data production requires at boot; nothing here reaches a chain.
    'NODE_RPC_URL=http://chain.invalid:1', `TOPOCHAIN_PARTNER_API_KEY=${hex(16)}`,
    `NATIVE_SESSION_V2_TESTNET_CHAIN_ID=${(() => { const { bech32m } = appRequire('bech32'); return bech32m.encode('utc', bech32m.toWords(crypto.randomBytes(32)), 1023); })()}`,
    // Production's Wasm side, as the platform chart turns it on: the runners
    // (kubernetes runtime, app gate), production serving, its keys.
    'APP_RUNTIME=kubernetes', 'APP_GATE=on', 'WASM_PREVIEWS=on', 'WASM_PRODUCTION=on', 'APP_NAMESPACE=social-apps',
    `WASM_PROD_PASS_KEY=${Buffer.from(prodPass).toString('base64')}`, `WASM_PASS_KEY=${Buffer.from(prevPass).toString('base64')}`,
    `WASM_PROD_DB_SECRET=${prodDbSecret}`, `WASM_DB_SECRET=${prevDbSecret}`, `WASM_RUNNER_TOKEN=${hex(24)}`,
    `FRONTEND_PASS_KEY=${Buffer.from(frontPass).toString('base64')}`,
    // The address the platform gives apps for its AI proxy, the platform
    // API, storage and groups: the AI stand-in, which passes the rest on.
    'PLATFORM_INTERNAL_URL=http://f2s8-ai:3000',
    'DATABASE_FRONTEND_USER=homeroom_frontend',
  ];
  w('platform.env', platformEnv);
  w('frontend.env', [`FRONTEND_DATABASE_URL=postgres://homeroom_frontend:${frontendDbPassword}@f2s8-pg:5432/usernode`,
    `FRONTEND_PASS_PUBLIC_KEY=${rawPub(frontPass)}`]);
  w('data.env', [`WASM_PASS_PUBKEY=${rawPub(prodPass)}`, `WASM_DB_SECRET=${prodDbSecret}`]);
  w('tables.env', [`WASM_PASS_PUBKEY=${rawPub(prodPass)}`, `WASM_RUNNER_TOKEN=${prodRunnerToken}`]);
  w('runner.env', [`WASM_PROD_PASS_PUBKEY=${rawPub(prodPass)}`, `WASM_RUNNER_TOKEN=${prodRunnerToken}`,
    `USERNODE_JWT_PUBLIC_KEY=${oneLine(iframePub)}`]);
}

// ── The database, the platform's modules ───────────────────────────────

let pool = null;
function db() {
  if (!pool) {
    const { Pool } = appRequire('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  }
  return pool;
}
const q = async (sql, params) => (await db().query(sql, params)).rows;

function people() { return JSON.parse(fs.readFileSync(path.join(OUT, 'people.json'), 'utf8')); }

// ── HTTP ───────────────────────────────────────────────────────────────

async function call(url, { method = 'GET', headers = {}, body, redirect = 'manual', timeoutMs = 60000 } = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (!h['content-type']) h['content-type'] = 'application/json';
  }
  const t0 = performance.now();
  const res = await fetch(url, { method, headers: h, body: payload, redirect, signal: AbortSignal.timeout(timeoutMs) });
  const bytes = Buffer.from(await res.arrayBuffer());
  const ms = performance.now() - t0;
  let json;
  try { json = JSON.parse(bytes.toString('utf8')); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, bytes, text: bytes.toString('utf8'), body: json, ms };
}

const host = (slug) => `http://${slug}.${APPS_DOMAIN}`;

/** One API call as a person: their token in the header the SDK sends, an operation for a write. */
function apiAs(slug, token, { browser = false } = {}) {
  return (method, p, body, extra = {}) => {
    const headers = { accept: 'application/json', ...extra };
    if (token) headers['x-usernode-token'] = token;
    if (method !== 'GET' && !headers['x-homeroom-op']) headers['x-homeroom-op'] = crypto.randomUUID();
    if (browser) Object.assign(headers, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: host(slug) });
    return call(`${host(slug)}${API}${p}`, { method, headers, body });
  };
}

async function browser(cmd, body) {
  const r = await call(`${BROWSER}${cmd}`, { method: body === undefined ? 'GET' : 'POST', body, timeoutMs: 180000 });
  if (r.status !== 200) throw new Error(`browser ${cmd}: ${r.status} ${r.text.slice(0, 600)}`);
  return r.body;
}

// ── People and tokens ──────────────────────────────────────────────────

async function signIn(username) {
  const r = await call(`${PLATFORM}/api/auth/login`, { method: 'POST', body: { username, password: people()[username] } });
  if (r.status !== 200) throw new Error(`sign-in of ${username}: ${r.status} ${r.text.slice(0, 200)}`);
  const cookies = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return cookies;
}

const sessions = new Map();
async function iframeToken(username, slug) {
  if (!sessions.has(username)) sessions.set(username, await signIn(username));
  const r = await call(`${PLATFORM}/api/iframe-token?app=${encodeURIComponent(slug)}`, { headers: { cookie: sessions.get(username) } });
  return { status: r.status, token: r.status === 200 ? r.body.token : null };
}

/** A token the platform's own signer makes, with its key (for whom the route refuses one). */
function signedToken(user, appId, environment = 'production') {
  return appRequire('./src/services/platform-jwt').signAppIdentityToken({ appId, user: { id: user.id, username: user.username }, environment });
}

async function cast(app) {
  const users = new Map((await q('SELECT id, username FROM users WHERE username = ANY($1)', [['ana', 'ben', 'boss', 'sam']])).map((u) => [u.username, u]));
  const out = { guest: { name: null, token: null, id: null } };
  for (const [audience, name] of [['owner', 'ana'], ['member', 'ben'], ['admin', 'boss'], ['signed_in', 'sam']]) {
    const t = await iframeToken(name, app.slug);
    const token = t.token || signedToken(users.get(name), app.id);
    out[audience] = { name, id: users.get(name).id, token, route: t.status, signedHere: !t.token };
  }
  return out;
}

// ── Seed ───────────────────────────────────────────────────────────────

const git = (args, opts = {}) => execFileSync('git', ['-c', 'user.name=Stack', '-c', 'user.email=stack@homeroom.test', '-c', 'init.defaultBranch=main', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();

function copyTree(from, to, skip = new Set(['node_modules', '.homeroom'])) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyTree(a, b, skip);
    else fs.copyFileSync(a, b);
  }
}

function repoPaths(slug) {
  return { bare: path.join(OUT, 'repos', OWNER, `${slug}.git`), work: path.join(OUT, 'work', slug) };
}

/** A merge here: the working tree committed and pushed to the bare repository's main. */
function commit(slug, message, change) {
  const { work } = repoPaths(slug);
  if (change) change(work);
  git(['-C', work, 'add', '-A']);
  git(['-C', work, 'commit', '-q', '--allow-empty', '-m', message]);
  git(['-C', work, 'push', '-q', 'origin', 'HEAD:main']);
  return git(['-C', work, 'rev-parse', 'HEAD']);
}

function makeRepo(slug, from, extra) {
  const { bare, work } = repoPaths(slug);
  fs.rmSync(bare, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(['init', '-q', '--bare', bare]);
  git(['init', '-q', work]);
  copyTree(from, work);
  if (extra) extra(work);
  git(['-C', work, 'remote', 'add', 'origin', bare]);
  return commit(slug, 'Initial version');
}

async function ensureUser(username, password) {
  const bcrypt = appRequire('bcrypt');
  const hash = await bcrypt.hash(password, 10);
  const [u] = await q(
    `INSERT INTO users (username, password, has_platform_access) VALUES ($1, $2, TRUE)
     ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, has_platform_access = TRUE
     RETURNING id, username`, [username, hash]);
  return u;
}

async function ensureApp({ slug, name, visibility, creator, members, framework = 2, runtimeName = null }) {
  let [a] = await q(
    `INSERT INTO apps (name, slug, repo_url, status, created_by, view_visibility, collab_visibility, framework, runtime_name, llm_proxy_token)
     VALUES ($1, $2, $3, 'running', $4, $5, $5, $6, $7, $8)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [name, slug, `https://github.com/${OWNER}/${slug}`, creator.id, visibility, framework, runtimeName, crypto.randomBytes(24).toString('hex')]);
  // The community is made by an AFTER INSERT trigger, so read it back.
  [a] = await q('SELECT id, slug, community_id FROM apps WHERE id = $1', [a.id]);
  // An accepted collaborator, as an invite's acceptance writes it; the
  // app_collaborators_join_community trigger joins them to the community.
  for (const m of members) {
    await q(`INSERT INTO app_collaborators (app_id, user_id, status, invited_by, accepted_at) VALUES ($1, $2, 'member', $3, NOW())
             ON CONFLICT (app_id, user_id) DO UPDATE SET status = 'member'`, [a.id, m.id, creator.id]);
  }
  return a;
}

async function seed() {
  // The frontend server's login as production makes it: the bootstrap Job
  // (ensureReaderLogin, with a SCRAM verifier of its password), then the
  // migration Job's grants (ensureReaderGrants). This stack has one
  // administrator login instead of production's separate logins, so the
  // platform's own migration does not run that step here.
  const reader = appRequire('./src/framework2/frontend-reader-role');
  const { verifier } = appRequire('./scripts/bootstrap-database-roles');
  const role = reader.roleName();
  await reader.ensureReaderLogin(db(), role, verifier(fs.readFileSync(path.join(OUT, 'frontend-db.password'), 'utf8').trim()));
  const grants = await reader.ensureReaderGrants(db(), role);
  const pw = people();
  const u = {};
  for (const n of ['ana', 'ben', 'boss', 'sam']) u[n] = await ensureUser(n, pw[n]);
  const members = [u.ana, u.ben, u.boss];
  // Grocery list: a private community (Just you grown by invitation), on the new framework.
  const grocery = await ensureApp({ slug: 'grocery-v2', name: 'Grocery list', visibility: 'private', creator: u.boss, members });
  // The conformance project: public, so a guest and a signed-in non-member reach it.
  const conformance = await ensureApp({ slug: 'conformance', name: 'Conformance', visibility: 'public', creator: u.boss, members });
  makeRepo('grocery-v2', path.join(TEST, 'grocery-v2'));
  makeRepo('conformance', path.join(APP_ROOT, 'src', 'framework2', 'conformance', 'project'));
  // The platform's own derivation of production's runner token, against the one the services got.
  const derived = appRequire('./src/services/wasm-production').runnerToken();
  const given = fs.readFileSync(path.join(OUT, 'tables.env'), 'utf8').match(/WASM_RUNNER_TOKEN=(\S+)/)[1];
  assert.equal(derived, given, 'the runner token the services got is the platform\'s own derivation');
  const membership = await q(`SELECT a.slug, array_agg(u.username ORDER BY u.username) AS members FROM apps a
    JOIN community_members cm ON cm.community_id = a.community_id JOIN users u ON u.id = cm.user_id
    WHERE a.id = ANY($1) GROUP BY a.slug`, [[grocery.id, conformance.id]]);
  const out = { users: u, apps: { grocery, conformance }, membership, frontendGrants: grants };
  fs.writeFileSync(path.join(OUT, 'seed.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
}

// ── Releases through the platform's own path ───────────────────────────

let prNumber = 100;
/**
 * A merge's deploy: the commit is on main (commit() pushed it), and the
 * platform's DeployRequested goes to app-delivery as merge-followups asks
 * for it (reason merge, the PR and the merge commit). app-delivery hands a
 * framework-2 app's deploy to framework2-release, which reads main's tip,
 * builds and applies it, and answers. Resolves with the outcome.
 */
async function deploy(app, sha, { timeoutMs = 300000 } = {}) {
  const pr = prNumber++;
  const t0 = Date.now();
  const [ev] = await q(
    `INSERT INTO wf_events (machine, key, app_id, type, payload, source, request_key)
     VALUES ('app-delivery', $1, $2, 'DeployRequested', $3::jsonb, '{"kind":"system","name":"merge"}'::jsonb, $4) RETURNING id, created_at`,
    [`app:${app.id}`, app.id, JSON.stringify({ appId: app.id, reason: 'merge', prNumber: pr, revision: sha, reuse: null }), `deploy:merge:${crypto.randomUUID()}`]);
  await q("SELECT pg_notify('wf_events', 'app-delivery')");
  for (;;) {
    const rows = await q(
      `SELECT id, type, payload, created_at FROM wf_events
        WHERE machine = 'app-delivery' AND key = $1 AND id > $2 AND type IN ('Released', 'ReleaseFailed') ORDER BY id LIMIT 1`,
      [`app:${app.id}`, ev.id]);
    if (rows.length) {
      const r = rows[0];
      const [inst] = await q("SELECT data FROM wf_instances WHERE machine = 'framework2-release' AND key = $1", [`app:${app.id}`]);
      return { type: r.type, result: r.payload.result, ms: Date.now() - t0, eventMs: new Date(r.created_at) - new Date(ev.created_at),
        appendedAt: ev.created_at, answeredAt: r.created_at, last: inst?.data?.last || null, failure: inst?.data?.failure || null };
    }
    if (Date.now() - t0 > timeoutMs) {
      const pending = await q("SELECT machine, key, type, status, result, reason, error FROM wf_events WHERE id >= $1 ORDER BY id DESC LIMIT 20", [ev.id]);
      throw new Error(`no release outcome in ${timeoutMs} ms: ${JSON.stringify(pending).slice(0, 2000)}`);
    }
    await sleep(100);
  }
}

async function currentRelease(appId) {
  const [r] = await q(
    `SELECT r.seq, r.commit_sha, r.frontend_hash, r.declarations_hash, r.module, r.api_version, r.oldest_api_version, r.created_at
       FROM apps a JOIN releases r ON r.app_id = a.id AND r.seq = a.current_release WHERE a.id = $1`, [appId]);
  return r || null;
}

// ── Results ────────────────────────────────────────────────────────────

const results = [];
async function check(line, name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    results.push({ line, name, ok: true, ms: Math.round(performance.now() - t0), detail: detail ?? null });
    console.log(`  ok   [${line}] ${name}`);
  } catch (err) {
    results.push({ line, name, ok: false, ms: Math.round(performance.now() - t0), error: String(err && err.stack || err).slice(0, 4000), detail: (err && err.detail) ?? null });
    console.log(`  FAIL [${line}] ${name}\n${String(err && err.stack || err).slice(0, 1500).replace(/^/gm, '       ')}`);
  }
}

// ── The lines ──────────────────────────────────────────────────────────

async function firstReleases(ctx) {
  await check('setup', 'first release of grocery-v2 (database, schema, functions, frontend)', async () => {
    const before = Number((await q('SELECT count(*)::int AS n FROM wasm_modules'))[0].n);
    const out = await deploy(ctx.grocery, git(['-C', repoPaths('grocery-v2').work, 'rev-parse', 'HEAD']));
    assert.equal(out.type, 'Released', JSON.stringify(out));
    const rel = await currentRelease(ctx.grocery.id);
    assert.ok(rel && rel.module, 'a module');
    const after = Number((await q('SELECT count(*)::int AS n FROM wasm_modules'))[0].n);
    return { ms: out.ms, eventMs: out.eventMs, release: rel.seq, modulesBuilt: after - before, last: out.last };
  });
  await check('setup', 'first release of the conformance project', async () => {
    const out = await deploy(ctx.conformance, git(['-C', repoPaths('conformance').work, 'rev-parse', 'HEAD']));
    assert.equal(out.type, 'Released', JSON.stringify(out));
    return { ms: out.ms };
  });
  ctx.people = await cast(ctx.grocery);
  ctx.confPeople = await cast(ctx.conformance);
  await check('setup', 'tokens: members from /api/iframe-token; the private app refuses one to a non-member', async () => {
    const p = ctx.people;
    for (const a of ['owner', 'member', 'admin']) assert.equal(p[a].route, 200, `${a}: ${p[a].route}`);
    assert.equal(p.signed_in.route, 404, 'GET /api/iframe-token answers a non-member of a private app 404');
    assert.equal(ctx.confPeople.signed_in.route, 200, 'a public app gives a non-member a token');
    return { routes: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.route ?? null])) };
  });
}

/** Polls GET / as a member until the page has `text`; answers the ms it took. */
async function waitServed(app, token, text, { from = Date.now(), timeoutMs = 120000, pollMs = 50 } = {}) {
  for (;;) {
    const r = await call(`${host(app.slug)}/`, { headers: { 'x-usernode-token': token } }).catch(() => null);
    if (r && r.status === 200 && r.text.includes(text)) return Date.now() - from;
    if (Date.now() - from > timeoutMs) throw new Error(`"${text}" not served after ${timeoutMs} ms (last ${r && r.status})`);
    await sleep(pollMs);
  }
}

async function line1(ctx) {
  const app = ctx.grocery;
  const token = ctx.people.member.token;
  for (let i = 1; i <= 3; i++) {
    await check(1, `a frontend-only change, merge to live (run ${i})`, async () => {
      const before = await currentRelease(app.id);
      const modulesBefore = Number((await q('SELECT count(*)::int AS n FROM wasm_modules'))[0].n);
      const marker = `Groceries, run ${i} ${crypto.randomBytes(3).toString('hex')}`;
      const sha = commit(app.slug, `Frontend: the title says ${marker}`, (work) => {
        const f = path.join(work, 'public', 'index.html');
        fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/<h1 id="title" class="text-title">[^<]*<\/h1>/, `<h1 id="title" class="text-title">${marker}</h1>`));
      });
      const t0 = Date.now();
      const served = waitServed(app, token, marker, { from: t0 });
      const out = await deploy(app, sha);
      const liveMs = await served;
      assert.equal(out.type, 'Released', JSON.stringify(out));
      const after = await currentRelease(app.id);
      const modulesAfter = Number((await q('SELECT count(*)::int AS n FROM wasm_modules'))[0].n);
      assert.equal(out.last && out.last.frontendOnly, true, `the release says frontendOnly: ${JSON.stringify(out.last)}`);
      assert.equal(after.module, before.module, 'the same functions module');
      assert.equal(after.declarations_hash, before.declarations_hash, 'the same declarations');
      assert.notEqual(after.frontend_hash, before.frontend_hash, 'a new frontend');
      assert.equal(modulesAfter, modulesBefore, 'no module built');
      const schemaRuns = await q(`SELECT count(*)::int AS n FROM events WHERE event_type LIKE 'framework2%' AND created_at > $1`, [out.appendedAt]).catch(() => [{ n: null }]);
      return { mergeToLiveMs: liveMs, mergeToAnswerMs: out.ms, release: after.seq, frontendOnly: true, sha, schemaEvents: schemaRuns[0].n };
    });
  }
}

async function frontendFiles(app, token) {
  const page = await call(`${host(app.slug)}/`, { headers: { 'x-usernode-token': token } });
  const script = /<script src="(\/app\.[0-9a-f]+\.js)"/.exec(page.text);
  return { page, script: script ? script[1] : null };
}

async function line2(ctx) {
  const app = ctx.grocery;
  const p = ctx.people;
  const list = (await apiAs(app.slug, p.owner.token)('POST', '/t/lists', { name: 'Refusals' })).body;
  const { script } = await frontendFiles(app, p.member.token);
  assert.ok(script, 'the page names its script');
  const kinds = [
    ['/', (t) => call(`${host(app.slug)}/${t ? `?token=${encodeURIComponent(t)}` : ''}`, { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } })],
    ['a script', (t) => call(`${host(app.slug)}${script}`, { headers: t ? { 'x-usernode-token': t } : {} })],
    ['a table read', (t) => apiAs(app.slug, t)('GET', '/t/items?limit=5')],
    ['a table write', (t) => apiAs(app.slug, t)('POST', '/t/lists', { name: 'Not yours' })],
    ['a function call', (t) => apiAs(app.slug, t)('POST', '/f/suggest', { list: list ? list.id : 1 })],
  ];
  const seen = {};
  for (const [kind, send] of kinds) {
    await check(2, `refused alike, signed out and as a non-member: ${kind}`, async () => {
      const member = await send(p.member.token);
      const guest = await send(null);
      const sam = await send(p.signed_in.token);
      const ok = kind === '/' ? [200, 302, 303] : [200, 201];
      assert.ok(ok.includes(member.status), `a member is served (${member.status} ${member.text.slice(0, 120)})`);
      for (const [who, r] of [['guest', guest], ['non-member', sam]]) {
        assert.ok(r.status >= 300, `${who}: ${r.status} ${r.text.slice(0, 200)}`);
        assert.ok(!r.text.includes('Grocery') && !r.text.includes('homeroom.table'), `${who}: no app content`);
        if (kind === '/' && r.status < 400) {
          const loc = r.headers.get('location') || '';
          assert.ok(!loc.startsWith(`${host(app.slug)}/`) || /__access|signin|authorize/.test(loc), `${who}: sent away (${loc})`);
        }
      }
      // Alike: the same status, and a redirect to the same place (its one-time state and `next` aside).
      const where = (r) => { const l = r.headers.get('location'); return l ? l.split('?')[0] : null; };
      assert.equal(guest.status, sam.status, 'the same status signed out and as a non-member');
      assert.equal(where(guest), where(sam), 'the same redirect target');
      seen[kind] = { member: member.status, guest: [guest.status, short(guest)], nonMember: [sam.status, short(sam)] };
      return seen[kind];
    });
  }
  await check(2, 'the non-member\'s answers through the page\'s own door: the browser never reaches the app', async () => {
    const out = {};
    for (const [who, t] of [['guest', null], ['non-member', p.signed_in.token]]) {
      await browser('/open', { id: `l2-${who}`, url: `${host(app.slug)}/${t ? `?token=${encodeURIComponent(t)}` : ''}`, timeoutMs: 20000 }).catch((e) => ({ error: e.message }));
      const log = await browser(`/log?id=l2-${who}`);
      const appHits = log.requests.filter((r) => r.host === `${app.slug}.${APPS_DOMAIN}` && r.status === 200 && r.type !== 'document' && !ASSET_RE.test(r.path));
      out[who] = { navigations: log.navigations.map((n) => n.url.replace(/token=[^&]+/, 'token=…')), appFilesServed: appHits.map((r) => r.path) };
      assert.equal(appHits.length, 0, `${who}: no file of the app was served: ${JSON.stringify(appHits)}`);
      await browser('/close', { id: `l2-${who}` });
    }
    return out;
  });
  await check(2, 'the frontend server refuses a request without a valid pass', async () => {
    const rel = await currentRelease(app.id);
    const fp = appRequire('./src/framework2/frontend-pass');
    const good = fp.signPass({ appId: app.id, release: rel.frontend_hash });
    const otherKey = crypto.generateKeyPairSync('ed25519').privateKey;
    const forged = fp.signPass({ appId: app.id, release: rel.frontend_hash }, { key: otherKey });
    const expired = fp.signPass({ appId: app.id, release: rel.frontend_hash }, { now: Date.now() - 3600 * 1000 });
    const otherApp = fp.signPass({ appId: ctx.conformance.id, release: rel.frontend_hash });
    const get = (pass, p2 = '/v1/files/') => call(`${FRONTEND}${p2}`, { headers: pass ? { 'x-usernode-frontend-pass': pass } : {} });
    const r = {
      valid: (await get(good)).status,
      none: (await get(null)).status,
      forged: (await get(forged)).status,
      expired: (await get(expired)).status,
      anotherAppsPassForThisRelease: (await get(otherApp)).status,
      traversal: (await get(good, '/v1/files/%2e%2e/etc/passwd')).status,
      list: (await get(good, '/v1/list')).status,
      listWithout: (await get(null, '/v1/list')).status,
    };
    assert.equal(r.valid, 200);
    for (const k of ['none', 'forged', 'expired', 'listWithout']) assert.equal(r[k], 403, `${k}: ${r[k]}`);
    assert.equal(r.anotherAppsPassForThisRelease, 404);
    assert.equal(r.traversal, 404);
    return r;
  });
  results.push({ line: 2, name: 'an app pod refused by the network policy', ok: null, detail: 'needs a cluster: step 9' });
}

function short(r) {
  if (r.body && r.body.error) return typeof r.body.error === 'string' ? r.body.error : r.body.error.code;
  const loc = r.headers.get('location');
  if (loc) return `→ ${loc.replace(/token=[^&]+/, 'token=…').slice(0, 120)}`;
  return r.text.slice(0, 60);
}

async function line3(ctx) {
  const app = ctx.grocery;
  const p = ctx.people;
  // The page shows its items once a list exists: one, if none does yet.
  const lists = await apiAs(app.slug, p.member.token)('GET', '/t/lists?limit=1');
  if (!lists.body.rows.length) {
    const made = await apiAs(app.slug, p.member.token)('POST', '/t/lists', { name: 'Weekly shop' });
    assert.equal(made.status, 201, made.text);
  }
  // The breaking change: items.quantity removed (dropped), and the page no longer sends it.
  const breaking = (work, bump) => {
    const f = path.join(work, 'dapp.json');
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    delete m.tables.items.columns.quantity;
    m.drop = { columns: { items: ['quantity'] } };
    if (bump) m.apiVersion = 2;
    fs.writeFileSync(f, `${JSON.stringify(m, null, 2)}\n`);
    const js = path.join(work, 'public', 'app.js');
    fs.writeFileSync(js, fs.readFileSync(js, 'utf8')
      .replace("...(quantity ? { quantity } : {}), ", '')
      .replace('[item.quantity, aisleName(item.aisle)]', '[aisleName(item.aisle)]'));
  };
  await check(3, 'the build refuses a breaking change without a version bump', async () => {
    const before = await currentRelease(app.id);
    const sha = commit(app.slug, 'Remove quantities (no apiVersion bump)', (w) => breaking(w, false));
    try {
      const out = await deploy(app, sha);
      assert.equal(out.type, 'ReleaseFailed', JSON.stringify(out));
      assert.equal(out.result.failed, 'release_refused', JSON.stringify(out.result));
      assert.match(out.result.message, /raise dapp\.json's "apiVersion" to 2/, out.result.message);
      // The refusal's code is in the release work's own answer; the event
      // app-delivery gets carries `failed` and the message only.
      const [work] = await q(`SELECT payload->'result' AS result FROM wf_events
        WHERE machine = 'framework2-release' AND type = 'WorkSucceeded' AND payload->'result'->>'failed' = 'release_refused'
        ORDER BY id DESC LIMIT 1`);
      assert.equal(work.result.code, 'breaking_without_bump', JSON.stringify(work.result));
      const after = await currentRelease(app.id);
      assert.equal(after.seq, before.seq, 'the serving release did not move');
      return { ms: out.ms, eventMs: out.eventMs, refusal: work.result };
    } finally {
      // Put main back as it was, so the next change is the bumped one alone.
      commit(app.slug, 'Revert', (w) => git(['-C', w, 'checkout', 'HEAD~1', '--', '.']));
    }
  });

  // The SDK's calls, from a page, every 25 ms: what each answered, by the time it was sent.
  const LOOP = `(() => {
    window.__loop = { out: [], stop: false };
    const list = () => Number(document.getElementById('list-picker').value);
    (async () => {
      let i = 0;
      while (!window.__loop.stop) {
        const t = Math.round(performance.now());
        const write = i++ % 4 === 0;
        try {
          if (write) await homeroom.table('items').create({ list: list(), title: 'Mid-traffic ' + i });
          else await homeroom.table('items').list({ where: { list: list() }, limit: 5 });
          window.__loop.out.push([t, write ? 'create' : 'list', 'ok', Math.round(performance.now()) - t]);
        } catch (e) {
          window.__loop.out.push([t, write ? 'create' : 'list', (e && e.status) + ':' + (e && e.code), Math.round(performance.now()) - t]);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();
    return true;
  })()`;
  const apiAnswers = (log) => {
    const by = {};
    for (const r of log.requests.filter((x) => x.path.startsWith(API) && x.path !== `${API}/live`)) by[r.status] = (by[r.status] || 0) + 1;
    return by;
  };

  await check(3, 'a release mid-traffic (a column added, no version bump): every SDK call of an open page succeeds', async () => {
    const id = 'l3-mid';
    await browser('/open', { id, url: `${host(app.slug)}/?token=${encodeURIComponent(p.member.token)}`, waitFor: '#list-picker option', timeoutMs: 30000 });
    await browser('/wait', { id, fn: '() => !document.getElementById("items-section").hidden', timeoutMs: 20000 });
    await browser('/eval', { id, expr: LOOP });
    await sleep(1500);
    const sha = commit(app.slug, 'Items get a note', (w) => {
      const f = path.join(w, 'dapp.json');
      const m = JSON.parse(fs.readFileSync(f, 'utf8'));
      m.tables.items.columns.note = { type: 'text', maxLength: 200 };
      m.tables.items.index = [...(m.tables.items.index || []), ['list', 'title']];
      fs.writeFileSync(f, `${JSON.stringify(m, null, 2)}\n`);
    });
    const out = await deploy(app, sha);
    await sleep(3000);
    await browser('/eval', { id, expr: 'window.__loop.stop = true' });
    await sleep(1500);
    const loop = (await browser('/eval', { id, expr: 'window.__loop.out' })).value;
    const log = await browser(`/log?id=${id}`);
    await browser('/close', { id });
    assert.equal(out.type, 'Released', JSON.stringify(out));
    assert.equal(out.last.frontendOnly, false);
    const failed = loop.filter((x) => x[2] !== 'ok');
    const slowest = [...loop].sort((a, b) => b[3] - a[3]).slice(0, 3);
    // Each answer the SDK got and retried past (a refusal, then the call went through).
    const refusals = log.requests.filter((r) => r.path.startsWith(API) && r.path !== `${API}/live` && (r.status === null || r.status >= 400))
      .map((r) => [r.method, r.path.slice(API.length), r.status, r.said || r.error || undefined]);
    assert.deepEqual(failed, [], `calls that failed: ${JSON.stringify(failed.slice(0, 10))}; refusals: ${JSON.stringify(refusals)}`);
    const rel = await currentRelease(app.id);
    return { releaseMs: out.ms, sdkCalls: loop.length, failed: failed.length, apiAnswers: apiAnswers(log), refusals, slowestCallsMs: slowest.map((x) => x[3]),
      api: [rel.api_version, rel.oldest_api_version], navigations: log.navigations.length };
  });

  await check(3, 'an open old tab gets 426 and reloads onto the new release', async () => {
    const id = 'l3-tab';
    await browser('/open', { id, url: `${host(app.slug)}/?token=${encodeURIComponent(p.member.token)}`, waitFor: '#list-picker option', timeoutMs: 30000 });
    await browser('/eval', { id, expr: 'window.__oldTab = 1; document.querySelector(\'meta[name="usernode-api-version"]\').content' });
    await browser('/eval', { id, expr: LOOP });
    // Past the bridge's own check of the page's files, 2 s after load
    // (usernode-bridge.js checkFiles): a tab loaded just before a release
    // is reloaded by that check instead, with no 426. This is the tab that
    // has been open a while.
    await sleep(3000);
    const sha = commit(app.slug, 'Remove quantities, apiVersion 2', (w) => breaking(w, true));
    const t0 = Date.now();
    const tabT0 = (await browser(`/log?id=${id}`)).t0;
    const mergeT = t0 - tabT0;
    const out = await deploy(app, sha);
    assert.equal(out.type, 'Released', JSON.stringify(out));
    const rel = await currentRelease(app.id);
    assert.equal(rel.api_version, 2);
    assert.equal(rel.oldest_api_version, 2);
    // The tab's next API call (its live list re-reads on the change, or the
    // person adds an item): the gate answers 426, the bridge reloads once.
    const reloaded = await browser('/wait', { id, fn: '() => !window.__oldTab && document.querySelector(\'meta[name="usernode-api-version"]\') && document.querySelector(\'meta[name="usernode-api-version"]\').content === "2"', timeoutMs: 60000 });
    // The recorder settles the requests the reload cut (framework2-browser.js, 2 s at most).
    await sleep(2500);
    const log = await browser(`/log?id=${id}`);
    const after = log.requests;
    const r426 = after.filter((r) => r.status === 426);
    const r503 = after.filter((r) => r.status === 503 && r.path.startsWith(API));
    const added = await apiAs(app.slug, p.member.token)('GET', '/t/items?limit=200');
    await browser('/close', { id });
    const diag = {
      releaseMs: out.ms, waitedMs: reloaded.ms,
      // From the merge (the deploy's event appended) to the reloaded page's navigation.
      mergeToReloadMs: log.navigations.length >= 2 ? log.navigations[log.navigations.length - 1].t - mergeT : null,
      // The window between the switch and the next fresh decision: what the
      // tab's calls answered, in order, from the first after the merge.
      sequence: after.filter((r) => r.path.startsWith(API) && r.path !== `${API}/live`).map((r) => r.status)
        .reduce((acc, st) => { const l = acc[acc.length - 1]; if (l && l[0] === st) l[1]++; else acc.push([st, 1]); return acc; }, []),
      api426: r426.length, api503: r503.length, apiAnswers: apiAnswers(log),
      // Every API answer from 1 s before the merge to the reload, and what each refusal said.
      aroundSwitch: after.filter((r) => r.path.startsWith(API) && r.path !== `${API}/live` && r.t >= mergeT - 1000)
        .map((r) => [r.t - mergeT, r.method, r.path.slice(API.length), r.status, r.op ? r.op.slice(0, 8) : null, r.said || undefined,
          r.headAt != null ? r.headAt - mergeT : null, r.retryAfter || null, r.error || null]),
      liveAnswers: after.filter((r) => r.path === `${API}/live`).map((r) => [r.t - mergeT, r.status, r.said || undefined]),
      navigations: log.navigations.length,
      itemsHaveNoQuantity: (added.body.rows || []).every((r) => !('quantity' in r)),
      consoleErrors: log.console.filter((c) => c.type === 'error').map((c) => c.text),
      navigationsAt: log.navigations.map((n) => [n.t - mergeT, n.url.replace(/\?.*/, '')]),
    };
    const fail = (msg) => Object.assign(new assert.AssertionError({ message: msg }), { detail: diag });
    if (r426.length < 1) throw fail('no 426 reached the tab');
    if (log.navigations.length < 2) throw fail('the page did not load again');
    return diag;
  });
}

async function aiStats() { return (await call(`${AI}/_ai/stats`)).body; }
async function aiConfig(c) { return (await call(`${AI}/_ai/config`, { method: 'POST', body: c })).body; }

async function line5(ctx) {
  const app = ctx.grocery;
  const p = ctx.people;
  const id = 'l5';
  const openPage = async () => {
    await browser('/open', { id, url: `${host(app.slug)}/?token=${encodeURIComponent(p.member.token)}`, waitFor: '#list-picker option', timeoutMs: 30000 });
    await browser('/wait', { id, fn: '() => !document.getElementById("items-section").hidden', timeoutMs: 20000 });
  };
  const [{ id: listId }] = (await apiAs(app.slug, p.member.token)('GET', '/t/lists?limit=200&order=created_at')).body.rows;

  await check(5, 'a table create whose answer is lost is sent again by the SDK: one row, the first answer', async () => {
    await openPage();
    const title = `Lost answer ${crypto.randomBytes(3).toString('hex')}`;
    await browser('/lose', { id, method: 'POST', path: `${API}/t/items`, mode: 'after', count: 1 });
    const t0 = Date.now();
    const made = await browser('/eval', { id, expr: `homeroom.table('items').create({ list: Number(document.getElementById('list-picker').value), title: ${JSON.stringify(title)} })` });
    const ms = Date.now() - t0;
    const log = await browser(`/log?id=${id}`);
    const sent = log.requests.filter((r) => r.method === 'POST' && r.path === `${API}/t/items`);
    const n = (await apiAs(app.slug, p.member.token)('GET', `/t/items?${new URLSearchParams({ where: `title.eq.${title}` })}`)).body.rows;
    assert.equal(n.length, 1, `one row: ${JSON.stringify(n)}`);
    assert.equal(made.value.id, n[0].id, 'the answer the page got is the first one\'s row');
    assert.equal(sent.length, 2, `sent twice: ${JSON.stringify(sent)}`);
    assert.equal(sent[0].op, sent[1].op, 'under one operation ID');
    assert.ok(sent[0].lost && sent[0].status === 201 && sent[1].status === 201, JSON.stringify(sent));
    await browser('/close', { id });
    return { ms, sends: sent.map((s) => ({ status: s.status, lost: s.lost })), rows: n.length };
  });

  await check(5, 'a function call whose answer is lost is sent again: the first answer, the AI stand-in called once', async () => {
    await aiConfig({ reset: true, delayMs: 0, titles: ['Bananas', 'Oat milk', 'Coffee'] });
    await openPage();
    await browser('/lose', { id, method: 'POST', path: `${API}/f/suggest`, mode: 'after', count: 1 });
    const t0 = Date.now();
    const answer = await browser('/eval', { id, expr: `homeroom.call('suggest', { list: ${listId} })` });
    const ms = Date.now() - t0;
    const stats = await aiStats();
    const log = await browser(`/log?id=${id}`);
    const sent = log.requests.filter((r) => r.method === 'POST' && r.path === `${API}/f/suggest`);
    assert.equal(sent.length, 2, JSON.stringify(sent));
    assert.equal(sent[0].op, sent[1].op);
    assert.equal(stats.calls, 1, `the AI stand-in was called ${stats.calls} times`);
    assert.equal(answer.value.source, 'ai', JSON.stringify(answer.value));
    assert.deepEqual(answer.value.titles, ['Bananas', 'Oat milk', 'Coffee']);
    await browser('/close', { id });
    return { ms, aiCalls: stats.calls, aiCall: stats.log && stats.log[0], sends: sent.map((s) => ({ status: s.status, lost: s.lost })) };
  });

  await check(5, 'a repeat sent while the first call still waits on the AI: one call, one answer for both', async () => {
    await aiConfig({ reset: true, delayMs: 6000, titles: ['Rice', 'Beans'] });
    await openPage();
    await browser('/lose', { id, method: 'POST', path: `${API}/f/suggest`, mode: 'while', count: 1, abortAfterMs: 400 });
    const t0 = Date.now();
    const answer = await browser('/eval', { id, expr: `homeroom.call('suggest', { list: ${listId} })` });
    const ms = Date.now() - t0;
    await sleep(500);
    const stats = await aiStats();
    const log = await browser(`/log?id=${id}`);
    const sent = log.requests.filter((r) => r.method === 'POST' && r.path === `${API}/f/suggest`);
    assert.equal(sent.length, 2, JSON.stringify(sent));
    assert.equal(sent[0].op, sent[1].op);
    assert.equal(stats.calls, 1, `the AI stand-in was called ${stats.calls} times`);
    assert.deepEqual(answer.value.titles, ['Rice', 'Beans']);
    assert.ok(ms < 6000 + 2000 + 4000, `answered once the first finished (${ms} ms)`);
    await browser('/close', { id });
    const lost = log.lost[log.lost.length - 1];
    await aiConfig({ delayMs: 0 });
    return { ms, aiCalls: stats.calls, sends: sent.map((s) => ({ t: s.t, status: s.status, lost: s.lost })), firstAnsweredWith: lost && lost.lostLater };
  });

  await check(5, 'the same table write sent twice at once (one op): one row, one answer', async () => {
    const op = crypto.randomUUID();
    const title = `Twice at once ${crypto.randomBytes(3).toString('hex')}`;
    const send = () => apiAs(app.slug, p.member.token)('POST', '/t/items', { list: listId, title }, { 'x-homeroom-op': op });
    const [a, b] = await Promise.all([send(), send()]);
    const n = (await apiAs(app.slug, p.member.token)('GET', `/t/items?${new URLSearchParams({ where: `title.eq.${title}` })}`)).body.rows;
    assert.equal(n.length, 1);
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.equal(a.body.id, b.body.id);
    return { statuses: [a.status, b.status] };
  });
}

/** Expected answers for one table, one audience, from the rule (declarations.tableAccess). */
function expectFor(t, audience, isPrivateApp) {
  const { tableAccess } = appRequire('./src/framework2/declarations');
  // A private app's wall (edge-gate.js, every app's): a read is sent to the
  // sign-in hop, a write is the existence-hiding 404, before any table rule.
  if (isPrivateApp && (audience === 'guest' || audience === 'signed_in')) {
    return { get: [302], list: [302], count: [302], create: [404], update: [404], delete: [404] };
  }
  const access = tableAccess(t.read, t.write);
  const canRead = access.get('read').has(audience);
  const refusal = (readable) => {
    if (t.write === 'none' || (t.write === 'admin' && audience !== 'admin')) return [403, 'forbidden'];
    if (audience === 'guest') return [401, 'account_required'];
    if (audience === 'signed_in') return [403, 'join_required'];
    return readable ? [403, 'forbidden'] : [404, 'not_found'];
  };
  return {
    get: canRead ? [200] : t.read === 'none' ? [403, 'forbidden'] : [404, 'not_found'],
    list: t.read === 'none' ? [403, 'forbidden'] : [200, canRead ? 1 : 0],
    count: t.read === 'none' ? [403, 'forbidden'] : [200, canRead ? 1 : 0],
    create: access.get('create').has(audience) ? [201] : refusal(false),
    update: access.get('update').has(audience) ? [200] : refusal(canRead),
    delete: access.get('delete').has(audience) ? [200] : refusal(canRead),
  };
}

async function presetsMatrix(ctx, { browserShaped }) {
  const app = ctx.grocery;
  const p = ctx.people;
  const rel = await currentRelease(app.id);
  const [{ declarations }] = await q('SELECT declarations FROM releases WHERE app_id = $1 AND seq = $2', [app.id, rel.seq]);
  const owner = apiAs(app.slug, p.owner.token, { browser: browserShaped });
  const admin = apiAs(app.slug, p.admin.token, { browser: browserShaped });
  const [{ id: listId }] = (await owner('GET', '/t/lists?limit=1')).body.rows;
  const rowFor = {
    lists: () => ({ name: `M ${crypto.randomBytes(3).toString('hex')}` }),
    items: () => ({ list: listId, title: `M ${crypto.randomBytes(3).toString('hex')}` }),
    aisles: () => ({ name: `M ${crypto.randomBytes(4).toString('hex')}` }),
    staples: () => ({ title: `M ${crypto.randomBytes(3).toString('hex')}` }),
    suggestions: () => ({ list: listId, titles: [], source: 'history' }),
  };
  const changeFor = { lists: { name: 'Changed' }, items: { title: 'Changed' }, aisles: { name: `Changed ${crypto.randomBytes(3).toString('hex')}` }, staples: { title: `Changed ${crypto.randomBytes(3).toString('hex')}` }, suggestions: { source: 'ai' } };
  const counted = [];
  for (const [table, t] of Object.entries(declarations.tables)) {
    for (const audience of ['owner', 'member', 'admin', 'signed_in', 'guest']) {
      const name = `${table} as ${audience}${browserShaped ? ' (browser-shaped)' : ''}`;
      await check(6, `preset ${t.read}/${t.write}: ${name}`, async () => {
        // A row owned by `owner`, made by whoever may make one (a function for none/none).
        let id;
        if (t.write === 'none') {
          const r = await apiAs(app.slug, p.member.token)('POST', '/f/suggest', { list: listId });
          assert.equal(r.status, 200, r.text);
          id = null;
        } else {
          const maker = t.write === 'admin' ? admin : owner;
          const r = await maker('POST', `/t/${table}`, rowFor[table]());
          assert.equal(r.status, 201, `seed row: ${r.status} ${r.text.slice(0, 200)}`);
          id = r.body.id;
        }
        const exp = expectFor(t, audience, true);
        const who = audience === 'guest' ? null : p[audience].token;
        const as = apiAs(app.slug, who, { browser: browserShaped });
        const got = {};
        const ownWhere = id != null ? `?${new URLSearchParams({ where: `id.eq.${id}` })}` : '';
        const g = id != null ? await as('GET', `/t/${table}/${id}`) : await as('GET', `/t/${table}/1`);
        const l = await as('GET', `/t/${table}${ownWhere}`);
        const c = await as('GET', `/t/${table}/count${ownWhere}`);
        const m = await as('POST', `/t/${table}`, rowFor[table]());
        const u = await as('PATCH', `/t/${table}/${id ?? 1}`, changeFor[table]);
        const d = await as('DELETE', `/t/${table}/${id ?? 1}`);
        const code = (r) => (r.body && r.body.error ? r.body.error.code || r.body.error : null);
        got.get = [g.status, code(g)];
        got.list = [l.status, l.status === 200 ? l.body.rows.length : code(l)];
        got.count = [c.status, c.status === 200 ? c.body.count : code(c)];
        got.create = [m.status, code(m)];
        got.update = [u.status, code(u)];
        got.delete = [d.status, code(d)];
        if (g.status === 302) assert.match(g.headers.get('location') || '', /^https:\/\/homeroom\.test\/__access\/authorize\?/, 'the sign-in hop');
        if (m.status === 201) {
          const mine = audience === 'guest' ? null : p[audience].id;
          assert.equal(m.body.owner_id, mine, 'create stamps the creator as owner');
        }
        const mismatch = [];
        for (const op of ['get', 'list', 'count', 'create', 'update', 'delete']) {
          const e = exp[op];
          const a = got[op];
          if (t.read === 'none' && op === 'get' && e[0] === 403) { if (a[0] !== 403) mismatch.push(`${op}: want 403, got ${a}`); continue; }
          if (a[0] !== e[0]) { mismatch.push(`${op}: want ${e}, got ${a}`); continue; }
          if (e.length > 1 && op !== 'get' && String(a[1]) !== String(e[1])) mismatch.push(`${op}: want ${e}, got ${a}`);
          if (e.length > 1 && op === 'get' && a[1] !== e[1]) mismatch.push(`${op}: want ${e}, got ${a}`);
        }
        counted.push(6);
        assert.deepEqual(mismatch, [], mismatch.join('; '));
        return got;
      });
    }
  }
}

async function line6(ctx) {
  await presetsMatrix(ctx, { browserShaped: false });
  await presetsMatrix(ctx, { browserShaped: true });

  await check(6, 'presets from a real browser page: each member\'s SDK calls answer as the rules say', async () => {
    const app = ctx.grocery;
    const out = {};
    for (const audience of ['owner', 'member', 'admin']) {
      const id = `l6-${audience}`;
      await browser('/open', { id, url: `${host(app.slug)}/?token=${encodeURIComponent(ctx.people[audience].token)}`, waitFor: '#list-picker option', timeoutMs: 30000 });
      const r = await browser('/eval', { id, expr: `(async () => {
        const o = {};
        const t = (n) => homeroom.table(n);
        const tryIt = async (k, f) => { try { const v = await f(); o[k] = 'ok' + (v && v.rows ? ':' + v.rows.length : ''); } catch (e) { o[k] = e.status + ':' + e.code; } };
        await tryIt('aisles.create', () => t('aisles').create({ name: 'B ' + Math.random().toString(16).slice(2, 8) }));
        await tryIt('staples.create', () => t('staples').create({ title: 'B ' + Math.random().toString(16).slice(2, 8) }));
        await tryIt('staples.list', () => t('staples').list());
        await tryIt('suggestions.list', () => t('suggestions').list());
        await tryIt('lists.list', () => t('lists').list());
        return o;
      })()` });
      out[audience] = r.value;
      await browser('/close', { id });
    }
    assert.equal(out.admin['aisles.create'], 'ok');
    assert.equal(out.member['aisles.create'], '403:forbidden');
    assert.equal(out.owner['suggestions.list'], '403:forbidden');
    for (const a of ['owner', 'member', 'admin']) assert.equal(out[a]['staples.create'], 'ok');
    return out;
  });

  await check(6, 'presets from a real browser page on the public project: a guest reads anyone tables, a write is 401', async () => {
    const app = ctx.conformance;
    const id = 'l6-guest';
    await browser('/open', { id, url: `${host(app.slug)}/`, timeoutMs: 30000 });
    const r = await browser('/eval', { id, expr: `(async () => {
      const o = {};
      try { o.read = (await homeroom.table('p_anyone_members').list()).rows.length >= 0 ? 'ok' : 'no'; } catch (e) { o.read = e.status + ':' + e.code; }
      try { await homeroom.table('p_anyone_members').create({ label: 'guest' }); o.write = 'ok'; } catch (e) { o.write = e.status + ':' + e.code; }
      try { await homeroom.table('p_members_members').list(); o.membersRead = 'ok'; } catch (e) { o.membersRead = e.status + ':' + e.code; }
      try { await homeroom.call('echo', { n: 1 }); o.call = 'ok'; } catch (e) { o.call = e.status + ':' + e.code; }
      return o;
    })()` });
    await browser('/close', { id });
    assert.equal(r.value.read, 'ok');
    assert.equal(r.value.write, '401:account_required');
    assert.equal(r.value.call, '401:account_required');
    return r.value;
  });

  await check(6, 'the conformance suite against the real stack (the public project)', async () => {
    const { runConformance } = appRequire('./src/framework2/conformance');
    const cp = ctx.confPeople;
    const byName = new Map([['sam', cp.signed_in.token], ['ben', cp.member.token], ['ana', cp.owner.token], ['boss', cp.admin.token]]);
    const lines = [];
    const out = await runConformance({
      baseUrl: host(ctx.conformance.slug),
      headersFor: (name, role) => (role === 'guest' || !name ? {} : { 'x-usernode-token': byName.get(name) }),
      log: (s) => lines.push(String(s)),
    });
    const failed = out.failed || [];
    const passed = out.passed || [];
    assert.equal(failed.length, 0, JSON.stringify(failed).slice(0, 3000));
    return { passed: passed.length, failed: failed.length, names: passed.map((x) => (typeof x === 'string' ? x : x.name)) };
  });

  await attacks(ctx);
}

// ── The attacks of B16 that apply to a stack on one host ───────────────

class Conn {
  constructor(hostName, port) { Object.assign(this, { hostName, port, buf: Buffer.alloc(0), waiters: [], frames: [] }); }
  open() {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.port, this.hostName, () => resolve(this));
      this.sock.on('error', reject);
      this.sock.on('data', (d) => {
        this.buf = Buffer.concat([this.buf, d]);
        while (this.buf.length >= 4) {
          const n = this.buf.readUInt32LE(0);
          if (this.buf.length < 4 + n) break;
          const raw = this.buf.subarray(4, 4 + n).toString();
          this.buf = this.buf.subarray(4 + n);
          const w = this.waiters.shift();
          if (w) w(raw); else this.frames.push(raw);
        }
      });
    });
  }
  ask(obj, ms = 30000) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(b.length);
    this.sock.write(Buffer.concat([h, b]));
    if (this.frames.length) return Promise.resolve(JSON.parse(this.frames.shift()));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no frame in time')), ms);
      this.waiters.push((raw) => { clearTimeout(t); resolve(JSON.parse(raw)); });
    });
  }
  close() { this.sock.destroy(); }
}

async function attacks(ctx) {
  const app = ctx.grocery;
  const p = ctx.people;
  const rel = await currentRelease(app.id);
  const dbName = appRequire('./src/services/wasm-production').productionDb(app.slug);
  const prod = appRequire('./src/services/wasm-production');
  const pass = (scope, who = {}) => prod.signPass({ appId: app.id, db: dbName, scope, declHash: rel.declarations_hash,
    ...(scope === 'fn' || scope === 'req' ? { moduleHash: rel.module } : {}), role: who.role || 'member', userId: who.user ?? p.member.id, username: who.username || 'ben' });
  const c = await new Conn(DATA_HOST, 3000).open();
  const tables = (s, op) => c.ask({ pass: pass('tables'), r: 1, s, p: [], ...(op ? { op } : { ro: true }) });
  const fnq = (frame, who) => c.ask({ pass: pass('fn', who), r: 1, ...frame });
  const appDb = async (sql, params) => {
    const { Client } = appRequire('pg');
    const cl = new Client({ connectionString: process.env.DATABASE_URL.replace(/\/usernode$/, `/${dbName}`) });
    await cl.connect();
    try { return (await cl.query(sql, params)).rows; } finally { await cl.end(); }
  };

  await check(6, 'attack: statements the table scope must never run are refused before Postgres', async () => {
    const out = {};
    for (const [s, op] of [
      [`SET ROLE "${dbName}_owner"`, 'a1'], [`SET ROLE "${dbName}_fn"`, 'a2'], ['RESET ROLE', 'a3'], ['SELECT 1; BEGIN', undefined],
      ['SELECT * INTO stolen FROM public.items', undefined], ['SELECT * INTO TEMP stolen FROM public.items', undefined],
      ['/* a /* nested */ comment */ CREATE TABLE stolen (a int)', 'a4'], ['ALTER TABLE public.items DISABLE ROW LEVEL SECURITY', 'a5'],
      ['LISTEN x', undefined], ['DECLARE c CURSOR WITH HOLD FOR SELECT 1', undefined], ["ALTER ROLE CURRENT_USER SET role = 'x'", 'a6'],
      ["SET homeroom.user = '1'", 'a7'],
    ]) {
      const a = await tables(s, op);
      out[s] = a.code;
      assert.equal(a.code, 'refused', `${s}: ${JSON.stringify(a)}`);
    }
    const stolen = await appDb("SELECT count(*)::int AS n FROM pg_class WHERE relname = 'stolen'");
    assert.equal(stolen[0].n, 0);
    const rls = await appDb("SELECT relrowsecurity FROM pg_class WHERE relname = 'items'");
    assert.equal(rls[0].relrowsecurity, true);
    return out;
  });

  await check(6, 'attack: escapes through set_config, pg_settings, query_to_xml, locks, large objects, setseed (tables and fn)', async () => {
    const fnRole = `${dbName}_fn`;
    const escapes = [
      `SELECT pg_catalog.set_config('role', '${fnRole}', true)`, "SELECT set_config('homeroom.user', '1', true)",
      `UPDATE pg_catalog.pg_settings SET setting = '${fnRole}' WHERE name = 'role'`, `SELECT query_to_xml('SET ROLE "${fnRole}"', true, true, '')`,
      `SELECT query_to_xml('SET ROLE "${dbName}_owner"', true, true, '')`,
      "SELECT query_to_xml('SET LOCAL homeroom.role = ''admin''', true, true, '')", 'SELECT pg_advisory_lock(1)', 'SELECT pg_advisory_lock(1, 2)',
      'SELECT pg_try_advisory_lock_shared(1)', "SELECT lo_from_bytea(0, 'x')", 'SELECT lo_get(1)', 'SELECT lo_creat(-1)', 'SELECT setseed(0.5)',
    ];
    const out = { tables: {}, fn: {} };
    for (const s of escapes) {
      const a = await tables(s, s.startsWith('UPDATE') ? `e-${sha256(s).slice(0, 8)}` : undefined);
      out.tables[s] = a.code;
      assert.ok(a.e && ['42501', '25006', '0A000', 'refused'].includes(a.code), `tables ${s}: ${JSON.stringify(a)}`);
      const f = await fnq({ s });
      out.fn[s] = f.code;
      assert.ok(f.e, `fn ${s}: ${JSON.stringify(f)}`);
    }
    const who = await fnq({ s: "SELECT current_user, coalesce(current_setting('homeroom.user', true), '') AS u" });
    assert.deepEqual(who.rows, [[fnRole, String(p.member.id)]]);
    return out;
  });

  await check(6, 'attack: nothing a request sets is left on a connection for the next', async () => {
    const settings = "SELECT coalesce(current_setting('homeroom.user', true), '') AS u, coalesce(current_setting('homeroom.role', true), '') AS r, current_user AS who";
    await fnq({ s: 'SELECT pg_advisory_xact_lock(7)' });
    const seen = [];
    for (let i = 0; i < 6; i++) {
      const a = await c.ask({ pass: prod.signPass({ appId: app.id, db: dbName, scope: 'erase', userId: p.member.id }), r: 4, s: settings });
      seen.push(a.rows ? a.rows[0] : a);
    }
    for (const r of seen) assert.deepEqual(r.slice(0, 2), ['', ''], JSON.stringify(seen));
    const held = await appDb("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'");
    assert.equal(held[0].n, 0, 'no advisory lock held');
    return { seen };
  });

  await check(6, 'attack: the wall as the platform made it (its own check: revokes, roles, memberships, owner)', async () => {
    const problems = await appDb(appRequire('./src/framework2/schema/wall').checkSql(dbName));
    const settings = await appDb("SELECT has_table_privilege('public', 'pg_catalog.pg_settings', 'UPDATE') AS u, has_database_privilege('public', current_database(), 'TEMPORARY') AS t");
    assert.deepEqual(problems, [], JSON.stringify(problems));
    assert.deepEqual([settings[0].u, settings[0].t], [false, false]);
    return { problems: problems.length };
  });

  await check(6, 'attack: a database whose revokes are missing is refused by the data service, then served once fixed', async () => {
    await appDb('GRANT EXECUTE ON FUNCTION pg_catalog.setseed(double precision) TO PUBLIC');
    let refused;
    try {
      // A new connection is checked: wait out the idle ones (IDLE_MS 5 s).
      await sleep(6500);
      refused = await tables('SELECT 1 AS one');
    } finally {
      await appDb('REVOKE EXECUTE ON FUNCTION pg_catalog.setseed(double precision) FROM PUBLIC');
    }
    assert.match(refused.e || '', /not served/, `refused: ${JSON.stringify(refused)}`);
    await sleep(6500);
    const served = await tables('SELECT 1 AS one');
    assert.deepEqual(served.rows, [[1]], JSON.stringify(served));
    return { refused: refused.code, served: true };
  });

  await check(6, 'attack: a function\'s transaction is cut at 10 s', async () => {
    const t0 = Date.now();
    const cl = (frame) => c.ask({ pass: pass('fn'), r: 1, c: 9, ...frame }, 40000);
    await cl({ tx: 'begin' });
    const a = await cl({ s: 'SELECT pg_sleep(25)' });
    const ms = Date.now() - t0;
    assert.equal(a.code, 'tx_timeout', JSON.stringify(a));
    assert.ok(ms >= 9000 && ms < 13000, `cut after ${ms} ms`);
    assert.deepEqual((await cl({ s: 'SELECT 1 AS one' })).rows, [[1]], 'the next frame opens a new client');
    await cl({ rel: true });
    return { ms, code: a.code };
  });
  c.close();

  const owner = apiAs(app.slug, p.owner.token);
  const member = apiAs(app.slug, p.member.token);
  await check(6, 'attack: a body naming owner_id, a filter on another table\'s column, a cursor from another table', async () => {
    const [{ id: listId }] = (await owner('GET', '/t/lists?limit=1')).body.rows;
    const made = await member('POST', '/t/items', { list: listId, title: 'Mine', owner_id: p.owner.id });
    const filt = await member('GET', `/t/items?${new URLSearchParams({ where: 'name.eq.x' })}`);
    const page = await member('GET', '/t/lists?limit=1&order=name');
    const cursor = page.body.next;
    const wrongCursor = cursor ? await member('GET', `/t/items?limit=1&cursor=${encodeURIComponent(cursor)}`) : null;
    const patch = await member('PATCH', `/t/staples/1`, { owner_id: p.member.id });
    assert.ok(made.status === 400 || (made.status === 201 && made.body.owner_id === p.member.id), `owner_id: ${made.status} ${made.text}`);
    assert.equal(filt.status, 400, filt.text);
    if (wrongCursor) assert.equal(wrongCursor.status, 400, wrongCursor.text);
    return { ownerIdInBody: [made.status, made.body && (made.body.owner_id ?? made.body.error)], otherColumnFilter: filt.status,
      cursorFromAnotherTable: wrongCursor ? wrongCursor.status : 'no cursor', patchOwnerId: patch.status };
  });

  await check(6, 'attack: a duplicate on a private table\'s unique key tells nothing of another\'s row', async () => {
    const title = `Unique ${crypto.randomBytes(3).toString('hex')}`;
    const a1 = await owner('POST', '/t/staples', { title });
    const b1 = await member('POST', '/t/staples', { title });
    const a2 = await owner('POST', '/t/staples', { title });
    assert.deepEqual([a1.status, b1.status, a2.status], [201, 201, 409]);
    return { first: a1.status, anotherPersonSameTitle: b1.status, ownDuplicate: [a2.status, a2.body.error.code] };
  });

  await check(6, 'attack: a non-browser guest\'s write and function call (public project)', async () => {
    const g = apiAs(ctx.conformance.slug, null);
    const w = await g('POST', '/t/p_anyone_members', { label: 'x' });
    const f = await g('POST', '/f/echo', { n: 1 });
    assert.equal(w.status, 401);
    assert.equal(f.status, 401);
    return { write: [w.status, w.body.error.code || w.body.error], call: [f.status, f.body.error.code || f.body.error] };
  });

  await check(6, 'attack: a preview frame token sent to the production host names nobody', async () => {
    const [ben] = await q("SELECT id, username FROM users WHERE username = 'ben'");
    // On the private app: the same as no credential (the sign-in hop, the 404 for a write).
    const tok = signedToken(ben, app.id, 'preview');
    const read = await apiAs(app.slug, tok)('GET', '/t/lists');
    const write = await apiAs(app.slug, tok)('POST', '/t/lists', { name: 'From a preview token' });
    const none = await apiAs(app.slug, null)('GET', '/t/lists');
    assert.equal(read.status, none.status);
    assert.equal(write.status, 404);
    // On the public project: a guest, never ben.
    const ctok = signedToken(ben, ctx.conformance.id, 'preview');
    const me = await apiAs(ctx.conformance.slug, ctok)('GET', '/me');
    const cw = await apiAs(ctx.conformance.slug, ctok)('POST', '/t/p_anyone_members', { label: 'preview' });
    assert.equal(me.status, 200);
    assert.equal(me.body, null, `/me with a preview token: ${me.text}`);
    assert.equal(cw.status, 401);
    return { privateRead: [read.status, short(read)], privateWrite: write.status, publicMe: me.body, publicWrite: [cw.status, short(cw)] };
  });

  await check(6, 'attack: a sibling app\'s cross-origin write right after a same-origin read', async () => {
    const id = 'l6-sibling';
    await browser('/open', { id, url: `${host(app.slug)}/?token=${encodeURIComponent(p.member.token)}`, waitFor: '#list-picker option', timeoutMs: 30000 });
    await browser('/eval', { id, expr: `fetch('/_homeroom/v1/t/lists', { credentials: 'same-origin' }).then((r) => r.status)` });
    await browser('/eval', { id, expr: `location.href = '${host(ctx.conformance.slug)}/'` }).catch(() => null);
    await browser('/wait', { id, fn: `() => location.host === '${ctx.conformance.slug}.${APPS_DOMAIN}'`, timeoutMs: 15000 });
    const r = await browser('/eval', { id, expr: `fetch('${host(app.slug)}/_homeroom/v1/t/lists', { method: 'POST', credentials: 'include', mode: 'no-cors',
      headers: { 'content-type': 'text/plain', 'x-homeroom-op': 'sibling-' + Date.now() }, body: JSON.stringify({ name: 'From a sibling' }) }).then((x) => x.type + ':' + x.status, (e) => 'failed: ' + e.message)` });
    await sleep(500);
    const rows = (await owner('GET', `/t/lists?${new URLSearchParams({ where: 'name.eq.From a sibling' })}`)).body.rows;
    await browser('/close', { id });
    assert.equal(rows.length, 0, 'no row written from the sibling');
    return { sent: r.value, rowsWritten: rows.length };
  });

  await check(6, 'attack: signals on the live stream: a PATCH or DELETE that changes a row signals, one that changes none does not, nor a function that only reads', async () => {
    const live = await openLive(app.slug, p.member.token);
    try {
      const [{ id: listId }] = (await owner('GET', '/t/lists?limit=1')).body.rows;
      const it = (await member('POST', '/t/items', { list: listId, title: 'Signal' })).body;
      await live.settle();
      const n0 = live.changes;
      await member('PATCH', `/t/items/${it.id}`, { done: true });
      await live.settle();
      const afterPatch = live.changes - n0;
      await member('PATCH', '/t/items/999999999', { done: true });
      await member('DELETE', '/t/items/999999999');
      await live.settle();
      const afterNoop = live.changes - n0 - afterPatch;
      await member('DELETE', `/t/items/${it.id}`);
      await live.settle();
      const afterDelete = live.changes - n0 - afterPatch - afterNoop;
      const confLive = await openLive(ctx.conformance.slug, ctx.confPeople.member.token);
      await confLive.settle();
      const c0 = confLive.changes;
      await apiAs(ctx.conformance.slug, ctx.confPeople.member.token)('POST', '/f/echo', { n: 2 });
      await confLive.settle();
      const afterRead = confLive.changes - c0;
      confLive.close();
      assert.equal(afterPatch, 1);
      assert.equal(afterNoop, 0);
      assert.equal(afterDelete, 1);
      assert.equal(afterRead, 0);
      return { afterPatch, afterNoop, afterDelete, afterReadOnlyFunction: afterRead };
    } finally { live.close(); }
  });

  await check(6, 'attack: 1,100 live streams open through the one gate while table calls still answer', async () => {
    const token = ctx.confPeople.member.token;
    const streams = [];
    const agent = new http.Agent({ keepAlive: false, maxSockets: Infinity });
    const t0 = Date.now();
    try {
      await Promise.all(Array.from({ length: 1100 }, () => new Promise((resolve) => {
        const r = http.get({ host: `${ctx.conformance.slug}.${APPS_DOMAIN}`, path: `${API}/live`, agent, headers: { accept: 'text/event-stream', 'x-usernode-token': token } }, (res) => {
          streams.push({ res, status: res.statusCode });
          res.on('error', () => {});
          res.resume();
          resolve();
        });
        r.on('error', (e) => { streams.push({ error: e.code || e.message }); resolve(); });
        r.setTimeout(30000, () => { streams.push({ error: 'no answer in 30 s' }); r.destroy(); resolve(); });
      })));
      const openMs = Date.now() - t0;
      const okStreams = streams.filter((x) => x.status === 200).length;
      const timings = [];
      for (let i = 0; i < 20; i++) {
        const r = await apiAs(ctx.conformance.slug, token)('GET', '/t/p_anyone_members?limit=5');
        timings.push([r.status, Math.round(r.ms)]);
      }
      // Still open after the calls.
      const stillOpen = streams.filter((x) => x.res && !x.res.destroyed && !x.res.complete).length;
      assert.ok(okStreams >= 1100, `${okStreams} streams open: ${JSON.stringify([...new Set(streams.map((x) => x.status || x.error))])}`);
      assert.ok(timings.every(([st]) => st === 200), JSON.stringify(timings));
      const ms = timings.map(([, m]) => m).sort((a, b) => a - b);
      return { open: okStreams, stillOpen, openMs, tableCallMsMedian: ms[10], tableCallMsMax: ms[19], statuses: [...new Set(streams.map((x) => x.status || x.error))] };
    } finally {
      for (const x of streams) if (x.res) x.res.destroy();
      agent.destroy();
    }
  });

  results.push({ line: 6, name: 'attacks not run here', ok: null, detail: [
    'a preview and a framed page signed in with their role; a production token sent to a preview host; the shots\' fixture accounts on a preview: no preview on this stack (step 9)',
    'a framed private app with storage access granted: needs HTTPS and partitioned cookies (step 9)',
    'a delete of a parent with private rows under it, setNull on a required ref, a rename that opens a private table, a change that adds a data migration, a retry after an interrupted CREATE INDEX CONCURRENTLY: build- and proposal-time checks, run by the unit suites, not here',
    'a repeated write through two table-service replicas: one replica here; the same op twice at once through it is line 5',
    'a deep page of a sorted list (its plan): not measured here',
    'a function\'s SELECT * after a column\'s drop, a list ordered by a nullable column in mixed directions, a descending list past its nulls, zones: in the conformance suite above',
  ] });
}

/** A live stream as the SDK opens it; counts `event: change`. */
function openLive(slug, token) {
  return new Promise((resolve, reject) => {
    const s = { changes: 0, last: Date.now() };
    const req = http.get({ host: `${slug}.${APPS_DOMAIN}`, path: `${API}/live`, headers: { accept: 'text/event-stream', 'x-usernode-token': token } }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`live ${res.statusCode}`));
      let buf = '';
      res.on('data', (d) => {
        buf += d.toString();
        const blocks = buf.split(/\n\n/);
        buf = blocks.pop();
        for (const b of blocks) if (/^event: change/m.test(b)) { s.changes++; s.last = Date.now(); }
      });
      s.close = () => req.destroy();
      // Quiet for 1.5 s after the last signal (they come at most every 100 ms).
      s.settle = async () => { await sleep(400); while (Date.now() - s.last < 1500) await sleep(100); };
      setTimeout(() => resolve(s), 300);
    });
    req.on('error', reject);
  });
}

// ── Line 4: old apps unchanged ─────────────────────────────────────────

async function oldSeed() {
  const pw = people();
  const u = {};
  for (const n of ['ana', 'ben', 'boss', 'sam']) u[n] = await ensureUser(n, pw[n]);
  const out = {};
  for (const [slug, visibility] of [['grocery-old', 'public'], ['grocery-oldp', 'private']]) {
    let [a] = await q(
      `INSERT INTO apps (name, slug, repo_url, status, created_by, view_visibility, collab_visibility, runtime_name)
       VALUES ($1, $2, $3, 'running', $4, $5, $5, $6)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      ['Grocery Test', slug, `https://github.com/${OWNER}/${slug}`, u.boss.id, visibility, `usernode-app-${slug}`]);
    [a] = await q('SELECT id, slug, community_id FROM apps WHERE id = $1', [a.id]);
    for (const m of [u.ana, u.ben, u.boss]) {
      await q(`INSERT INTO app_collaborators (app_id, user_id, status, invited_by, accepted_at) VALUES ($1, $2, 'member', $3, NOW())
               ON CONFLICT (app_id, user_id) DO UPDATE SET status = 'member'`, [a.id, m.id, u.boss.id]);
    }
    out[slug] = a;
  }
  out.users = u;
  fs.writeFileSync(path.join(OUT, 'old-seed.json'), JSON.stringify(out));
  fs.writeFileSync(path.join(OUT, 'old-ids.env'), `old=${out['grocery-old'].id}\noldp=${out['grocery-oldp'].id}\n`);
  console.log(JSON.stringify(out));
}

/** A GET as recorded for line 4: status, headers, body hash; a stream's head only. */
async function record(url, headers) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15000);
  try {
    const res = await fetch(url, { headers, redirect: 'manual', signal: ac.signal });
    const hdrs = [];
    res.headers.forEach((v, k) => hdrs.push([k, v]));
    if (String(res.headers.get('content-type') || '').startsWith('text/event-stream')) {
      ac.abort();
      return { status: res.status, headers: hdrs, bytes: null, sha256: 'stream' };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    // A short body is kept as text, so a random sign-in state in it can be set aside.
    const text = bytes.length <= 2048 ? bytes.toString('utf8') : undefined;
    return { status: res.status, headers: hdrs, bytes: bytes.length, sha256: sha256(bytes), text };
  } catch (err) {
    return { status: `failed: ${err.name}`, headers: [], bytes: null, sha256: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Line 4, one run: the old Grocery List starter's declared checks in a real
 * browser, and every GET their page made, sent again directly through the
 * gate as five kinds of visitor, each as a page load and as a fetch.
 */
function oldTokens() {
  const seedOut = JSON.parse(fs.readFileSync(path.join(OUT, 'old-seed.json'), 'utf8'));
  const tokFile = path.join(OUT, 'old-tokens.json');
  // One token per person for every run (the platform's signer, made once).
  if (!fs.existsSync(tokFile)) {
    const t = {};
    for (const slug of ['grocery-old', 'grocery-oldp']) t[slug] = { ben: signedToken(seedOut.users.ben, seedOut[slug].id), sam: signedToken(seedOut.users.sam, seedOut[slug].id) };
    fs.writeFileSync(tokFile, JSON.stringify(t));
  }
  return JSON.parse(fs.readFileSync(tokFile, 'utf8'));
}

/**
 * The old starter's declared checks (dapp.json `tests`), as a preview's
 * runner opens them: public signed out, and private with a member's frame
 * token. Answers each check's outcome and the GET paths the pages asked
 * for. One of them adds an item, so it runs apart from the replays.
 */
async function oldChecks(file) {
  const tokens = oldTokens();
  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'proj', 'grocery-old', 'dapp.json'), 'utf8'));
  const out = { declared: [], paths: [] };
  const seen = new Set();
  for (const [who, slug, token] of [['public, signed out', 'grocery-old', null], ['private, a member\'s frame token', 'grocery-oldp', tokens['grocery-oldp'].ben]]) {
    for (const t of manifest.tests || []) {
      const id = `l4-${crypto.randomBytes(3).toString('hex')}`;
      const url = `${host(slug)}${t.path || '/'}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
      let ok = true;
      let error = null;
      try {
        await browser('/open', { id, url, timeoutMs: 30000 });
        if (t.expectSelector) await browser('/wait', { id, selector: t.expectSelector, timeoutMs: 20000 });
        if (t.expectText) await browser('/wait', { id, selector: 'body', text: t.expectText, timeoutMs: 20000 });
      } catch (err) { ok = false; error = err.message.slice(0, 300); }
      await sleep(500);
      const log = await browser(`/log?id=${id}`);
      for (const r of log.requests) {
        // A query the recorder shortened, or one carrying a token, is asked without it.
        if (r.method === 'GET' && r.host === `${slug}.${APPS_DOMAIN}`) seen.add(r.path + (r.query && r.query !== '(long)' && !/token=/.test(r.query) ? r.query : ''));
      }
      out.declared.push({ who, name: t.name, ok, error, consoleErrors: log.console.filter((c) => c.type === 'error').map((c) => c.text) });
      await browser('/close', { id });
    }
  }
  out.paths = [...seen].sort();
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`declared checks ${out.declared.filter((d) => d.ok).length}/${out.declared.length}; ${out.paths.length} paths`);
}

/** Every path the checks asked for, replayed as GETs by five kinds of visitor, as a document and as a fetch. */
async function oldRecord(file, pathsFile) {
  const tokens = oldTokens();
  const { paths } = JSON.parse(fs.readFileSync(pathsFile, 'utf8'));
  const out = { paths, answers: [] };
  const variants = [
    ['public, signed out', 'grocery-old', {}],
    ['public, a member\'s token header', 'grocery-old', { 'x-usernode-token': tokens['grocery-old'].ben }],
    ['private, a member\'s token header', 'grocery-oldp', { 'x-usernode-token': tokens['grocery-oldp'].ben }],
    ['private, a non-member\'s token header', 'grocery-oldp', { 'x-usernode-token': tokens['grocery-oldp'].sam }],
    ['private, signed out', 'grocery-oldp', {}],
  ];
  for (const [what, slug, headers] of variants) {
    for (const p of paths) {
      for (const mode of ['document', 'fetch']) {
        const h = { ...headers, ...(mode === 'document' ? { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } : { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' }) };
        out.answers.push({ what, slug, path: p, mode, ...(await record(`${host(slug)}${p}`, h)) });
      }
    }
  }
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`recorded ${out.answers.length} answers over ${paths.length} paths`);
}

const ASSET_RE = /^\/usernode-(?:bridge|native|tailwind)\//;

// What differs by itself from one answer to the next: the clock (Date, a
// cookie's Expires), the sign-in hop's random state (in the address, its
// cookie and the redirect's text), the old starter's own clock in its
// answer (`"now":"<time>"` in /api/list, and the ETag Express makes from
// that body), and the shared files' build time (their Last-Modified and the
// ETag made from it, when the bytes are the same).
const STATE_RE = /([?&]state=)[A-Za-z0-9_-]+/g;
const STATE_COOKIE_RE = /(__usernode_state=)[A-Za-z0-9_-]+/g;
const APP_NOW_RE = /("now":")[0-9T:.Z-]+(")/g;
const textOf = (x) => (x.text != null ? x.text.replace(STATE_RE, '$1…').replace(APP_NOW_RE, '$1…$2') : x.sha256);
function normAnswer(x, y) {
  const sameBytes = x.sha256 === y.sha256;
  const sameAsideClock = textOf(x) === textOf(y);
  const headers = x.headers.filter(([k]) => k !== 'date' && !(sameBytes && k === 'last-modified') && !((sameBytes || sameAsideClock) && k === 'etag')).map(([k, v]) => [k,
    k === 'set-cookie' ? v.replace(/Expires=[^;]+/gi, 'Expires=…').replace(STATE_COOKIE_RE, '$1…')
      : k === 'location' ? v.replace(STATE_RE, '$1…') : v]);
  return { status: x.status, headers, body: textOf(x) };
}

function oldCompare(a, b, outFile, checksA, checksB) {
  const A = JSON.parse(fs.readFileSync(a, 'utf8'));
  const B = JSON.parse(fs.readFileSync(b, 'utf8'));
  const diffs = { gate: [], assets: [] };
  const byKey = (x) => `${x.what} | ${x.mode} | ${x.path}`;
  const bMap = new Map(B.answers.map((y) => [byKey(y), y]));
  for (const x of A.answers) {
    const y = bMap.get(byKey(x));
    const where = ASSET_RE.test(x.path) ? diffs.assets : diffs.gate;
    if (!y) { where.push(`${byKey(x)}: not asked in the second run`); continue; }
    const nx = normAnswer(x, y);
    const ny = normAnswer(y, x);
    if (nx.status !== ny.status) where.push(`${byKey(x)}: status ${nx.status} → ${ny.status}`);
    if (nx.body !== ny.body) where.push(`${byKey(x)}: body ${x.bytes} → ${y.bytes} bytes`);
    const hx = JSON.stringify(nx.headers);
    const hy = JSON.stringify(ny.headers);
    if (hx !== hy) where.push(`${byKey(x)}: headers ${hx} → ${hy}`);
  }
  const cA = checksA ? JSON.parse(fs.readFileSync(checksA, 'utf8')) : null;
  const cB = checksB ? JSON.parse(fs.readFileSync(checksB, 'utf8')) : null;
  const summary = {
    paths: A.paths, samePaths: JSON.stringify(A.paths) === JSON.stringify(B.paths),
    answers: A.answers.length, statuses: [...new Set(A.answers.map((x) => x.status))],
    checksA: cA && cA.declared.map((d) => [d.who, d.name, d.ok]), checksB: cB && cB.declared.map((d) => [d.who, d.name, d.ok]),
    diffs,
  };
  fs.writeFileSync(outFile || path.join(OUT, 'line4.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ samePaths: summary.samePaths, answers: summary.answers, gateDiffs: diffs.gate.length, assetDiffs: diffs.assets.length,
    checksA: cA && cA.declared.map((d) => d.ok), checksB: cB && cB.declared.map((d) => d.ok) }));
  if (diffs.gate.length || !summary.samePaths) process.exitCode = 1;
}

// ── Main ───────────────────────────────────────────────────────────────

async function lines(which) {
  const want = new Set(String(which || '1,2,3,5,6').split(',').map(Number));
  const s = JSON.parse(fs.readFileSync(path.join(OUT, 'seed.json'), 'utf8'));
  const ctx = { grocery: s.apps.grocery, conformance: s.apps.conformance };
  const t0 = Date.now();
  await firstReleases(ctx);
  if (want.has(1)) await line1(ctx);
  if (want.has(2)) await line2(ctx);
  if (want.has(5)) await line5(ctx);
  if (want.has(6)) await line6(ctx);
  // Line 3 last: it removes a column the others use.
  if (want.has(3)) await line3(ctx);
  const pg = (await q('SHOW server_version'))[0].server_version;
  const file = path.join(OUT, `results-pg${pg.split('.')[0]}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify({ pg, ms: Date.now() - t0, results }, null, 2));
  const failed = results.filter((r) => r.ok === false);
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed.length} failed, ${results.filter((r) => r.ok === null).length} not run (${file})`);
  if (failed.length) process.exitCode = 1;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'keys') return keys(rest[0]);
    if (cmd === 'seed') return await seed();
    if (cmd === 'lines') return await lines(rest[0]);
    if (cmd === 'old-seed') return await oldSeed();
    if (cmd === 'old-checks') return await oldChecks(rest[0]);
    if (cmd === 'old-record') return await oldRecord(rest[0], rest[1]);
    if (cmd === 'old-compare') return oldCompare(rest[0], rest[1], rest[2], rest[3], rest[4]);
    console.error('usage: framework2-stack.js keys <dir> | seed | lines [1,2,3,5,6] | old-seed | old-record <file> | old-compare <a> <b>');
    process.exitCode = 2;
  } finally {
    if (pool) await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
