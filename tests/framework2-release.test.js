'use strict';

// A new-framework release's rules and clients, without a database
// (src/framework2/release.js, data-client.js, functions-build.js): the API
// version rule (A4), what a commit's tree declares, which failures are the
// change's own, the data service's `migrate` frames and its replicas'
// order, and the runner's functions build. The release itself, on a real
// database and through the machines, is
// tests/workflow-framework2-release-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');

const release = require('../src/framework2/release');
const dataClient = require('../src/framework2/data-client');
const functionsBuild = require('../src/framework2/functions-build');
const { SchemaError } = require('../src/framework2/schema/model');

const file = (path, content) => ({ path, content: Buffer.from(content) });
const refusedWith = (code) => (err) => err instanceof release.ReleaseRefused && err.code === code;

test('dapp.json\'s apiVersion is an integer from 1, and 1 when absent', () => {
  assert.equal(release.apiVersionOf({}), 1);
  assert.equal(release.apiVersionOf({ apiVersion: 2147483647 }), 2147483647);
  assert.throws(() => release.apiVersionOf({ apiVersion: 2147483648 }), refusedWith('bad_api_version'));
  assert.equal(release.apiVersionOf({ apiVersion: 3 }), 3);
  for (const bad of [0, -1, 1.5, '2', true]) {
    assert.throws(() => release.apiVersionOf({ apiVersion: bad }), refusedWith('bad_api_version'), String(bad));
  }
});

test('the API version never goes down, and a breaking change must raise it', () => {
  const none = { breaking: [] };
  const breaking = { breaking: [{ kind: 'column_removed', message: 'tables.notes.columns.note: the column "note" is dropped' }] };
  assert.deepEqual(release.versionsOf(null, 1, none), { apiVersion: 1, oldest: 1 }, 'the first release serves its own version');
  assert.deepEqual(release.versionsOf(null, 4, breaking), { apiVersion: 4, oldest: 4 });
  const base = { apiVersion: 3, oldest: 2 };
  assert.deepEqual(release.versionsOf(base, 3, none), { apiVersion: 3, oldest: 2 }, 'nothing breaks: the oldest still served stays');
  assert.deepEqual(release.versionsOf(base, 5, none), { apiVersion: 5, oldest: 2 }, 'a raise alone serves the older pages still');
  assert.deepEqual(release.versionsOf(base, 4, breaking), { apiVersion: 4, oldest: 4 }, 'a breaking release serves only its own');
  assert.throws(() => release.versionsOf(base, 2, none), refusedWith('api_version_down'));
  assert.throws(() => release.versionsOf(base, 3, breaking),
    (err) => refusedWith('breaking_without_bump')(err) && /the column "note" is dropped/.test(err.message) && /to 4/.test(err.message));
});

test('a tree\'s manifest and data migrations', () => {
  assert.throws(() => release.manifestOf([file('public/index.html', '')]), refusedWith('no_manifest'));
  assert.throws(() => release.manifestOf([file('dapp.json', '{')]), refusedWith('bad_manifest'));
  assert.throws(() => release.manifestOf([file('dapp.json', '[]')]), refusedWith('bad_manifest'));
  assert.deepEqual(release.manifestOf([file('dapp.json', '{"name":"x"}')]), { name: 'x' });
  const got = release.migrationsOf([
    file('migrations/002_b.sql', 'SELECT 2'), file('migrations/001_a.sql', 'SELECT 1'),
    file('migrations/notes.txt', 'x'), file('migrations/deeper/003.sql', 'x'), file('public/migrations/004.sql', 'x'),
  ]);
  assert.deepEqual(got, [{ name: '001_a.sql', sql: 'SELECT 1' }, { name: '002_b.sql', sql: 'SELECT 2' }], 'in name order, as the schema step runs them');
});

test('what fails a release for good, and what is tried again', () => {
  for (const code of ['undeclared_removal', 'type_change', 'validation_failed', 'migration_order', 'migration_changed', 'not_utf8']) {
    const out = release.asRefusal(new SchemaError(code, `${code} said`));
    assert.ok(out instanceof release.ReleaseRefused, code);
    assert.equal(out.message, `${code} said`, 'the schema step\'s message is the release\'s failure');
  }
  const migration = (cause) => Object.assign(new SchemaError('migration_failed', 'The migration 001.sql failed'), { cause });
  for (const sqlstate of ['22P02', '23505', '42703', '42501']) {
    assert.ok(release.asRefusal(migration({ dataService: true, code: sqlstate })) instanceof release.ReleaseRefused, sqlstate);
  }
  for (const cause of [{ transport: true }, { dataService: true, code: 'pass' }, { dataService: true, code: '40001' },
    { dataService: true, code: '55P03' }, { dataService: true, code: '57014' }, { dataService: true, code: 'retry_diverged' }]) {
    const err = migration(cause);
    assert.equal(release.asRefusal(err), err, JSON.stringify(cause));
  }
  const other = new Error('connection refused');
  assert.equal(release.asRefusal(other), other);
  assert.equal(release.asRefusal(new SchemaError('not_expanded', 'x')).name, 'SchemaError', 'a switch that found nothing expanded is tried again');
});

// ── The data service ────────────────────────────────────────────────────

test('replicas are ranked by the runners\' own rendezvous weight', () => {
  // runtime/wasm/common/src/rank.rs same_as_the_runners.
  assert.equal(dataClient.weight('', '10.0.0.1:3000'), 5943899466043693117n);
  assert.equal(dataClient.weight('app_grocery', '10.0.0.1:3000'), 8281832237507113252n);
  assert.equal(dataClient.addrString('10.0.0.2'), '10.0.0.2:3000');
  assert.equal(dataClient.addrString('fd00::1', 3001), '[fd00::1]:3001');
  const addrs = ['10.0.0.1:3000', '10.0.0.2:3000', '10.0.0.3:3000'];
  const first = dataClient.order(addrs, 'app_grocery');
  assert.deepEqual([...first].sort(), addrs);
  assert.deepEqual(dataClient.order([...addrs].reverse(), 'app_grocery'), first, 'the order does not depend on how they were listed');
  assert.equal(dataClient.order(addrs.filter((a) => a !== first[0]), 'app_grocery')[0], first[1], 'a replica gone moves only its own databases');
});

test('a frame is a little-endian length and JSON', () => {
  const frame = dataClient.encodeFrame({ seq: 3 });
  assert.equal(frame.readUInt32LE(0), frame.length - 4);
  assert.deepEqual(JSON.parse(frame.subarray(4).toString('utf8')), { seq: 3 });
});

// A data service of one replica: answers each frame with `answer(request)`,
// or closes the connection when that is null.
async function fakeService(answer) {
  const seen = [];
  const server = net.createServer((socket) => {
    let got = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      got = Buffer.concat([got, chunk]);
      if (got.length < 4 || got.length < 4 + got.readUInt32LE(0)) return;
      const request = JSON.parse(got.subarray(4, 4 + got.readUInt32LE(0)).toString('utf8'));
      seen.push(request);
      const out = answer(request);
      if (out === null) { socket.destroy(); return; }
      socket.end(dataClient.encodeFrame(out));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { addr: `127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('a migration statement goes to the heaviest replica that answers, under its pass', async (t) => {
  const up = await fakeService((r) => ({ v: { done: true }, seq: r.seq }));
  const down = await fakeService(() => null);
  t.after(async () => { await up.close(); await down.close(); });
  const signed = [];
  const db = 'app_notes';
  const run = dataClient.migrationRunner({
    db, sign: ({ declHash }) => { signed.push(declHash); return `pass-for-${declHash}`; },
    resolve: async () => [up.addr, down.addr],
  });
  const answer = await run({ decl: 'd'.repeat(64), seq: 4, sql: 'UPDATE public."notes" SET "pinned" = true' });
  assert.deepEqual(answer, { v: { done: true }, seq: 4 });
  assert.deepEqual(signed, ['d'.repeat(64)]);
  assert.equal(up.seen.length, 1);
  assert.deepEqual(up.seen[0], { pass: `pass-for-${'d'.repeat(64)}`, r: 1, s: 'UPDATE public."notes" SET "pinned" = true', p: [], seq: 4 });
  const order = dataClient.order([up.addr, down.addr], db);
  assert.equal(down.seen.length, order[0] === down.addr ? 1 : 0, 'the one that closed was passed over only when it came first');
});

test('the data service\'s own refusal is thrown with its code; nothing reachable is a transport failure', async (t) => {
  const refusing = await fakeService(() => ({ e: 'column "x" does not exist', code: '42703' }));
  t.after(() => refusing.close());
  const run = dataClient.migrationRunner({ db: 'app_notes', sign: () => 'p', resolve: async () => [refusing.addr] });
  await assert.rejects(run({ decl: 'd', seq: 0, sql: 'SELECT x' }),
    (err) => err.dataService === true && err.code === '42703' && /does not exist/.test(err.message));
  const closed = await fakeService(() => null);
  t.after(() => closed.close());
  const nowhere = dataClient.migrationRunner({ db: 'app_notes', sign: () => 'p', resolve: async () => [closed.addr] });
  await assert.rejects(nowhere({ decl: 'd', seq: 0, sql: 'SELECT 1' }), (err) => err.transport === true);
  const empty = dataClient.migrationRunner({ db: 'app_notes', sign: () => 'p', resolve: async () => [] });
  await assert.rejects(empty({ decl: 'd', seq: 0, sql: 'SELECT 1' }), (err) => err.transport === true);
  await assert.rejects(empty({ decl: 'd', seq: -1, sql: 'SELECT 1' }), /position/);
});

test('the data service is named as the runners name it', () => {
  const prod = dataClient.serviceHost({ kubernetes: { appNamespace: 'apps-x' } }, { production: true });
  const previews = dataClient.serviceHost({ kubernetes: { appNamespace: 'apps-x' } });
  assert.equal(prod, `${require('../src/services/wasm-production').DATA_NAME}-pods.apps-x.svc`);
  assert.equal(previews, `${require('../src/services/wasm-previews').DATA_NAME}-pods.apps-x.svc`);
});

// ── The functions build ─────────────────────────────────────────────────

test('the functions module is built by a runner for the new framework, checked and stored', async (t) => {
  const kubernetes = require('../src/services/kubernetes');
  const ensure = kubernetes.ensureWasmBackends;
  kubernetes.ensureWasmBackends = async () => {};
  const token = process.env.WASM_RUNNER_TOKEN;
  process.env.WASM_RUNNER_TOKEN = 't'.repeat(40);
  t.after(() => {
    kubernetes.ensureWasmBackends = ensure;
    if (token === undefined) delete process.env.WASM_RUNNER_TOKEN; else process.env.WASM_RUNNER_TOKEN = token;
  });
  assert.equal(functionsBuild.hasFunctions([file('functions/stats.js', '')]), true);
  assert.equal(functionsBuild.hasFunctions([file('functions/', ''), file('public/functions/x.js', '')]), false);

  const declarations = { v: 1, tables: {}, functions: { stats: { input: {} } }, drop: { tables: [], columns: {} } };
  const bytes = Buffer.from('\0asm module');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const calls = [];
  const stored = [];
  const pool = { query: async (sql, values) => { stored.push(values); return { rows: [] }; } };
  const answer = (status, body, headers = {}) => async (url, init) => {
    calls.push({ url, init });
    return new Response(body, { status, headers });
  };
  const opts = { app: { id: 7 }, archive: Buffer.from('tar'), declarations, declHash: 'e'.repeat(64) };

  const out = await functionsBuild.buildFunctions({}, pool, { ...opts, fetchImpl: answer(200, bytes, { 'x-module-sha256': hash }) });
  assert.deepEqual(out, { moduleHash: hash, size: bytes.length, warning: null });
  const [{ url, init }] = calls;
  assert.match(url, /\/_wasm\/build$/);
  assert.equal(init.headers['x-wasm-framework'], '2');
  assert.equal(init.headers.authorization, `Bearer ${'t'.repeat(40)}`);
  assert.equal(init.headers['x-wasm-declarations-sha256'], 'e'.repeat(64));
  assert.deepEqual(JSON.parse(Buffer.from(init.headers['x-wasm-declarations'], 'base64url').toString('utf8')), declarations);
  assert.equal(stored[0][0], hash);
  assert.equal(stored[0][3], 7);

  // What the build warns of comes back with the module, for the release to record.
  const warned = await functionsBuild.buildFunctions({}, pool, {
    ...opts, fetchImpl: answer(200, bytes, { 'x-module-sha256': hash, 'x-wasm-warning': ' functions/stats.js writes twice outside db.tx ' }),
  });
  assert.equal(warned.warning, 'functions/stats.js writes twice outside db.tx');
  const long = await functionsBuild.buildFunctions({}, pool, { ...opts, fetchImpl: answer(200, bytes, { 'x-wasm-warning': 'w'.repeat(1500) }) });
  assert.equal(long.warning.length, 1000, 'cut as the runner cuts it');

  await assert.rejects(functionsBuild.buildFunctions({}, pool, { ...opts, fetchImpl: answer(422, 'stats: no default export') }),
    (err) => err.refused === true && /no default export/.test(err.message));
  await assert.rejects(functionsBuild.buildFunctions({}, pool, { ...opts, fetchImpl: answer(503, 'busy') }),
    (err) => !err.refused && /busy/.test(err.message));
  await assert.rejects(functionsBuild.buildFunctions({}, pool, { ...opts, fetchImpl: answer(200, bytes, { 'x-module-sha256': 'f'.repeat(64) }) }),
    /does not match its hash/);
});

// ── The build's warning, recorded with the release ──────────────────────

test('what the functions build warns of is written with the release, as its event', async (t) => {
  const frontendBuild = require('../src/framework2/frontend-build');
  const saved = { build: frontendBuild.buildFrontend, store: frontendBuild.storeBuild, fns: release.io.buildFunctions };
  t.after(() => {
    frontendBuild.buildFrontend = saved.build;
    frontendBuild.storeBuild = saved.store;
    release.io.buildFunctions = saved.fns;
  });
  frontendBuild.buildFrontend = async () => ({});
  frontendBuild.storeBuild = async () => ({ sha256: 'f'.repeat(64) });
  let warning = null;
  release.io.buildFunctions = async () => ({ moduleHash: 'c'.repeat(64), size: 1, warning });
  const queries = [];
  const pool = { query: async (sql, values) => { queries.push({ sql, values }); return { rows: [{ seq: 4 }] }; } };
  const manifest = { name: 'Shifts', functions: { claim: { input: { shift: 'int' } } } };
  const source = { sha: '1'.repeat(40), archive: Buffer.from('tar'), files: [
    file('dapp.json', JSON.stringify(manifest)), file('public/index.html', '<p>x</p>'), file('functions/claim.js', 'export default () => 1;'),
  ] };
  const app = { id: 7, name: 'Shifts' };

  // No warning: the release's own statement, as before.
  let made = await release.buildRelease({}, pool, { app, source, base: null, isProduction: true });
  assert.equal(made.warning, null);
  assert.doesNotMatch(queries.at(-1).sql, /INSERT INTO events/);
  assert.equal(queries.at(-1).values.length, 9);

  // A warning: the release and its event, in one statement.
  warning = 'functions/claim.js writes twice outside db.tx';
  made = await release.buildRelease({}, pool, { app, source, base: null, isProduction: true, sessionId: 12 });
  assert.equal(made.warning, warning);
  let q = queries.at(-1);
  assert.match(q.sql, /INSERT INTO releases[\s\S]*INSERT INTO events[\s\S]*'framework2_functions_warning'[\s\S]*jsonb_build_object\('release', made\.seq, 'warning'/);
  assert.deepEqual(q.values.slice(9), [null, warning], 'production\'s release names no session');

  // A preview's release: its event names the preview's session.
  made = await release.buildRelease({}, pool, { app, source, base: null, isProduction: false, sessionId: 12 });
  q = queries.at(-1);
  assert.deepEqual(q.values.slice(9), [12, warning]);
});
