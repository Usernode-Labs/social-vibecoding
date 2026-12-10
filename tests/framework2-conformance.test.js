'use strict';

// The new framework's local loop against PostgreSQL (app framework v2, step
// 2, B13): the conformance suite (src/framework2/conformance) passes against
// the dev host serving its project, and the starter's own tests pass under
// `social-vibecoding app test`.
//
// Needs a PostgreSQL 17 or 18 with ICU and a superuser login. Set
// TEST_DATABASE_URL to require it; skipped otherwise. Run once per version:
//   TEST_DATABASE_URL=postgres://postgres:homeroom-dev@127.0.0.1:<port>/postgres node --test tests/framework2-conformance.test.js
// (`social-vibecoding app dev` starts one in Docker as homeroom-dev-postgres-17.)

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');

const { startDevHost } = require('../src/framework2/dev-host');
const { runProjectTests } = require('../src/framework2/dev-host/run-tests');
const { runConformance, PROJECT_DIR } = require('../src/framework2/conformance');
const starter = require('../src/framework2/starter');

const BASE = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const REQUIRED = !!process.env.TEST_DATABASE_URL;

let reachable = null;
async function serverOrSkip(t) {
  if (reachable === null) {
    const c = new Client({ connectionString: BASE, connectionTimeoutMillis: 3000 });
    c.on('error', () => {});
    try { await c.connect(); await c.end(); reachable = true; } catch (err) {
      if (REQUIRED) throw err;
      reachable = false;
    }
  }
  if (!reachable) t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
  return reachable;
}

test('the conformance suite passes against the dev host', async (t) => {
  if (!(await serverOrSkip(t))) return;
  const lines = [];
  const host = await startDevHost({
    dir: PROJECT_DIR, databaseUrl: BASE, db: `app_conf_${crypto.randomBytes(4).toString('hex')}`, strict: true,
    log: (level, text) => lines.push(`[${level}] ${text}`),
  });
  t.after(() => host.close({ drop: true }));
  const { passed, failed } = await runConformance({ baseUrl: host.url });
  assert.deepEqual(failed, [], failed.map((f) => `${f.name}: ${f.message}`).join('\n'));
  assert.ok(passed.length >= 10);
});

test('the dev host serves the frontend as built, and refuses what the build refuses', async (t) => {
  if (!(await serverOrSkip(t))) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw2-dev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  starter.writeStarter(path.join(dir, 'app'));
  const logs = [];
  const host = await startDevHost({
    dir: path.join(dir, 'app'), databaseUrl: BASE, db: `app_dev_${crypto.randomBytes(4).toString('hex')}`, appName: 'Notes',
    log: (level, text) => logs.push({ level, text }),
  });
  t.after(() => host.close({ drop: true }));
  const page = await fetch(`${host.url}/?as=ana&role=admin`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('set-cookie'), /homeroom_dev_as=ana%3Aadmin/);
  const html = await page.text();
  assert.match(html, /<title>Notes<\/title>/);
  const bridge = await fetch(`${host.url}/usernode-bridge/v1/bridge.js`);
  assert.equal(bridge.status, 200);
  assert.match(await bridge.text(), /__USERNODE_HOMEROOM_SDK_BEGIN__/);
  // The bridge asks where the platform is on every load: answered, so the
  // page logs no error.
  const platform = await fetch(`${host.url}/usernode-bridge/v1/platform.json`);
  assert.equal(platform.status, 200);
  assert.equal((await platform.json()).version, 1);
  const me = await fetch(`${host.url}/_homeroom/v1/me`, { headers: { cookie: page.headers.get('set-cookie').split(';')[0] } });
  assert.equal((await me.json()).role, 'admin');

  // A table removed without `drop` is refused, as the build refuses it, and
  // the database keeps the table.
  const manifest = path.join(dir, 'app', 'dapp.json');
  const before = fs.readFileSync(manifest, 'utf8');
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(before), tables: {}, functions: {} }));
  fs.rmSync(path.join(dir, 'app', 'functions', 'stats.js'));
  await host.reload();
  assert.ok(host.problems.some((p) => /notes/.test(p)), host.problems.join('\n'));
  const down = await fetch(`${host.url}/_homeroom/v1/t/notes`);
  assert.equal(down.status, 503);
  fs.writeFileSync(manifest, before);
  fs.writeFileSync(path.join(dir, 'app', 'functions', 'stats.js'), starter.starterFiles().find((f) => f.path === 'functions/stats.js').content);
  await host.reload();
  assert.deepEqual(host.problems, []);
  assert.equal((await fetch(`${host.url}/_homeroom/v1/t/notes`)).status, 200);

  // What the build warns about is said, and served all the same: two writes
  // outside db.tx, then a function removed (breaking: open pages may call it).
  const stats = path.join(dir, 'app', 'functions', 'stats.js');
  fs.writeFileSync(stats, "export default async (i, { db }) => {\n  await db.query('DELETE FROM notes');\n  await db.query('DELETE FROM notes');\n  return {};\n};\n");
  await host.reload();
  assert.deepEqual(host.problems, []);
  assert.ok(logs.some((l) => l.level === 'warn' && /^The build would warn: functions\/stats\.js: 2 writes outside db\.tx \(lines 2, 3\)/.test(l.text)), JSON.stringify(logs));
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(before), functions: {} }));
  fs.rmSync(stats);
  await host.reload();
  assert.deepEqual(host.problems, []);
  assert.ok(logs.some((l) => l.level === 'warn' && /functions\.stats.*raised above the serving release's \(this project says 1\)/.test(l.text)), JSON.stringify(logs));
});

test('`app test` runs the starter\'s tests and they pass', async (t) => {
  if (!(await serverOrSkip(t))) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw2-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  starter.writeStarter(path.join(dir, 'app'));
  let err = '';
  const code = await runProjectTests({
    dir: path.join(dir, 'app'), databaseUrl: BASE, out: () => {}, err: (s) => { err += s; },
    extraArgs: ['--test-reporter=dot'],
  });
  assert.equal(code, 0, err);
});
