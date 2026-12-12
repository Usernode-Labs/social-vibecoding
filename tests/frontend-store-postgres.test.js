'use strict';

// The frontend tables (src/db/migrations/frontend-releases.sql) and the one
// module over them (framework2/frontend-store.js) on a real PostgreSQL:
//
//   1. The migration on a database that already holds apps and sessions (a
//      copy of production's shape): main's history first, rows in it, then
//      this build's migration; the old rows keep NULL in the new columns.
//   2. The store: a file stored once whatever carries it, a list per app,
//      reads by hash and path, a stored file checked against its hash.
//   3. What the keys hold: a release names its own app's list, an app's
//      current release is its own, the current release cannot be deleted, a
//      session's release goes NULL when it is, an app takes its own with it.
//   4. The frontend server's login (framework2-platform/frontend-reader-role.js): it
//      reads the two frontend tables and nothing else, writes nothing, and
//      the server serves through it.
//
// Required when TEST_DATABASE_URL is set; skipped when no server answers.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const { applySchemaWithLockRetry } = require('../src/db/schema-migrations');
const store = require('../src/framework2/frontend-store');
const reader = require('../src/framework2-platform/frontend-reader-role');
const frontendPass = require('../src/framework2-platform/frontend-pass');
const { verifier } = require('../scripts/bootstrap-database-roles');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const MIGRATIONS = path.join(__dirname, '..', 'src', 'db', 'migrations');
const MIGRATION = 'frontend-releases';
const COMMIT = 'c'.repeat(40);
const DECL = 'd'.repeat(64);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const noObserve = () => async () => {};

// main's migrations: this directory up to the frontend tables, which this
// build adds (later ones of this build, such as apps-framework, come after).
function mainHistory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-main-history-'));
  const manifest = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, 'manifest.json'), 'utf8'));
  const at = manifest.migrations.findIndex((m) => m.id === MIGRATION);
  assert.ok(at > 0, 'the frontend tables are one of this build\'s migrations');
  manifest.migrations = manifest.migrations.slice(0, at);
  for (const m of manifest.migrations) fs.copyFileSync(path.join(MIGRATIONS, `${m.id}.sql`), path.join(dir, `${m.id}.sql`));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

const failsWith = async (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code, err.message);
  return true;
});

test('frontend tables: migrated over existing rows, the store, the keys, and the read-only login', { timeout: 240000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000, max: 2 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const suffix = crypto.randomBytes(5).toString('hex');
  const name = `frontend_store_${suffix}`;
  const role = `frontend_reader_${suffix}`;
  const password = crypto.randomBytes(24).toString('base64url');
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  const dirs = [];
  // Closed last registered first, then the database and the role go.
  const closers = [() => pool.end()];
  t.after(async () => {
    for (const close of closers.reverse()) await Promise.resolve().then(close).catch(() => {});
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    await admin.end();
  });

  // 1. main's history, rows in it, then the migration.
  const before = mainHistory();
  dirs.push(before);
  await applySchemaWithLockRetry(pool, { dir: before, observe: noObserve });
  assert.equal((await pool.query("SELECT to_regclass('public.releases') AS r")).rows[0].r, null);
  const { rows: [a1] } = await pool.query("INSERT INTO apps (name, slug) VALUES ('One', 'one') RETURNING id");
  const { rows: [a2] } = await pool.query("INSERT INTO apps (name, slug) VALUES ('Two', 'two') RETURNING id");
  const { rows: [s1] } = await pool.query('INSERT INTO chat_sessions (app_id) VALUES ($1) RETURNING id', [a1.id]);
  await applySchemaWithLockRetry(pool, { observe: noObserve });
  const { rows: applied } = await pool.query('SELECT id FROM schema_migrations WHERE id = $1', [MIGRATION]);
  assert.equal(applied.length, 1);
  const { rows: [old] } = await pool.query(`SELECT (SELECT count(*)::int FROM apps WHERE current_release IS NULL) AS apps,
    (SELECT release_seq FROM chat_sessions WHERE id = $1) AS session`, [s1.id]);
  assert.deepEqual(old, { apps: 2, session: null }, 'existing apps and sessions have no release');
  await applySchemaWithLockRetry(pool, { observe: noObserve });

  // 2. The store.
  const page = Buffer.from('<!doctype html><title>One</title>');
  const shared = Buffer.from('console.log("same")');
  const frontend = [
    { path: 'index.html', bytes: page, type: 'text/html; charset=utf-8' },
    { path: 'app.js', bytes: shared, type: 'text/javascript; charset=utf-8' },
    { path: 'app.0123456789ab.js', bytes: shared, type: 'text/javascript; charset=utf-8', immutable: true },
  ];
  const one = await store.storeFrontend(pool, a1.id, frontend);
  assert.equal((await store.storeFrontend(pool, a1.id, [...frontend].reverse())).sha256, one.sha256, 'storing it again changes nothing');
  const two = await store.storeFrontend(pool, a2.id, frontend);
  assert.equal(two.sha256, one.sha256, 'the same frontend has the same hash');
  const counts = async () => (await pool.query(`SELECT (SELECT count(*)::int FROM frontend_files) AS files,
    (SELECT count(*)::int FROM frontend_lists) AS lists`)).rows[0];
  assert.deepEqual(await counts(), { files: 2, lists: 2 }, 'a file once by its hash; a list per app');
  const onlyOne = await store.storeFrontend(pool, a1.id, [{ path: 'index.html', bytes: Buffer.from('<p>v2</p>'), type: 'text/html' }]);

  assert.deepEqual((await store.readList(pool, a1.id, one.sha256)), one.list);
  assert.equal(await store.readList(pool, a2.id, onlyOne.sha256), null, 'another app\'s list is not this app\'s');
  assert.equal(await store.readList(pool, a1.id, 'nope'), null);
  const file = await store.readFile(pool, a1.id, one.sha256, 'app.js');
  assert.ok(file.bytes.equals(shared));
  assert.equal(file.entry.type, 'text/javascript; charset=utf-8');
  assert.equal(await store.readFile(pool, a1.id, one.sha256, '../app.js'), null);
  assert.equal(await store.readFile(pool, a1.id, one.sha256, 'missing.js'), null);
  assert.equal(await store.readFile(pool, a2.id, onlyOne.sha256, 'index.html'), null);
  await assert.rejects(store.storeFrontend(pool, a1.id, [{ path: '_homeroom/x', bytes: page, type: 'text/html' }]), { code: 'frontend_path' });
  await failsWith(pool.query("INSERT INTO frontend_files (sha256, size, bytes) VALUES ($1, 3, 'abcd')", [sha('abcd')]), '23514');
  // A stored file whose bytes no longer match its hash is never served.
  const victim = sha(Buffer.from('<p>v2</p>'));
  await pool.query("UPDATE frontend_files SET bytes = '<p>v3</p>' WHERE sha256 = $1", [victim]);
  await assert.rejects(store.readFileBytes(pool, victim), { code: 'frontend_corrupt' });

  // 3. Releases and what their keys hold.
  const release = (appId, seq, frontendHash, commit = COMMIT) => pool.query(`INSERT INTO releases
    (app_id, seq, commit_sha, frontend_hash, declarations, declarations_hash, api_version, oldest_api_version)
    VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, 1, 1)`, [appId, seq, commit, frontendHash, DECL]);
  await release(a1.id, 1, one.sha256);
  await release(a1.id, 2, onlyOne.sha256);
  await release(a1.id, 3, one.sha256, COMMIT);
  assert.equal((await pool.query('SELECT count(DISTINCT commit_sha)::int AS n FROM releases')).rows[0].n, 1,
    'one commit may make several releases');
  await failsWith(release(a2.id, 1, onlyOne.sha256), '23503');
  await failsWith(release(a1.id, 1, one.sha256), '23505');
  await failsWith(pool.query(`INSERT INTO releases (app_id, seq, commit_sha, frontend_hash, declarations_hash, api_version, oldest_api_version)
    VALUES ($1, 9, $2, $3, $4, 1, 2)`, [a1.id, COMMIT, one.sha256, DECL]), '23514');
  await pool.query('UPDATE apps SET current_release = 1 WHERE id = $1', [a1.id]);
  await failsWith(pool.query('UPDATE apps SET current_release = 1 WHERE id = $1', [a2.id]), '23503');
  await failsWith(pool.query('DELETE FROM releases WHERE app_id = $1 AND seq = 1', [a1.id]), '23503');
  await pool.query('UPDATE chat_sessions SET release_seq = 2 WHERE id = $1', [s1.id]);
  await pool.query('DELETE FROM releases WHERE app_id = $1 AND seq = 2', [a1.id]);
  const { rows: [session] } = await pool.query('SELECT app_id, release_seq FROM chat_sessions WHERE id = $1', [s1.id]);
  assert.deepEqual(session, { app_id: a1.id, release_seq: null }, 'a session loses its release, not its app');

  // 4. The frontend server's login.
  await admin.query(`CREATE ROLE ${role}`);
  await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`).catch(() => {});
  await pool.query(`GRANT SELECT, INSERT ON apps TO ${role}`);
  await reader.ensureReaderLogin(admin, role, verifier(password));
  await pool.query(`GRANT CONNECT ON DATABASE ${name} TO ${role}`);
  assert.equal((await reader.ensureReaderGrants(pool, 'no_such_role_here')).applied, 0);
  const applied4 = await reader.ensureReaderGrants(pool, role);
  assert.ok(applied4.revokedElsewhere >= 1, 'a stray grant is taken back');
  const { rows: [attrs] } = await admin.query(`SELECT rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolbypassrls, rolconnlimit,
    rolconfig FROM pg_roles WHERE rolname = $1`, [role]);
  assert.deepEqual({ ...attrs, rolconfig: [...attrs.rolconfig].sort() }, {
    rolsuper: false, rolinherit: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false,
    rolconnlimit: reader.CONNECTION_LIMIT, rolconfig: ['default_transaction_read_only=on', 'statement_timeout=10s'],
  });
  const { rows: readable } = await pool.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'credentials') AND c.relkind IN ('r','p','v','m','f')
      AND (has_table_privilege($1, c.oid, 'SELECT') OR has_any_column_privilege($1, c.oid, 'SELECT')) ORDER BY 1`, [role]);
  assert.deepEqual(readable.map((r) => r.relname), ['frontend_files', 'frontend_lists'], 'the frontend tables and nothing else');

  const readerUrl = new URL(DSN);
  readerUrl.pathname = `/${name}`;
  readerUrl.username = role;
  readerUrl.password = password;
  const readerPool = new Pool({ connectionString: String(readerUrl), max: 2 });
  closers.push(() => readerPool.end());
  assert.deepEqual(await store.readList(readerPool, a1.id, one.sha256), one.list);
  await failsWith(readerPool.query('SELECT 1 FROM apps LIMIT 1'), '42501');
  await failsWith(readerPool.query('SELECT 1 FROM releases LIMIT 1'), '42501');
  await failsWith(readerPool.query('SELECT 1 FROM users LIMIT 1'), '42501');
  await failsWith(readerPool.query("INSERT INTO frontend_files (sha256, size, bytes) VALUES ($1, 1, 'x')", [sha('x')]), '25006');
  // Even a transaction it opens read-write cannot change the tables it reads.
  const client = await readerPool.connect();
  try {
    await client.query('BEGIN READ WRITE');
    await failsWith(client.query('DELETE FROM frontend_lists'), '42501');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }

  // The frontend server, serving through that login.
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const srv = require('../scripts/serve-frontend').createServer({ db: readerPool, publicKey, log: { error() {} } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => srv.close(r)));
  const get = (p, appId, rel) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.address().port, path: p,
      headers: { 'x-usernode-frontend-pass': frontendPass.signPass({ appId, release: rel }, { key: privateKey }) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  const served = await get('/v1/files/app.0123456789ab.js', a1.id, one.sha256);
  assert.equal(served.status, 200);
  assert.ok(served.body.equals(shared));
  assert.equal((await get('/v1/files/', a2.id, onlyOne.sha256)).status, 404, 'app 2 cannot read app 1\'s release');
  assert.equal((await get('/v1/files/index.html', a1.id, onlyOne.sha256)).status, 500, 'a file that fails its hash is not served');

  // An app's deletion takes its releases and lists; files stay for others.
  await pool.query('DELETE FROM apps WHERE id = $1', [a1.id]);
  assert.deepEqual((await pool.query(`SELECT (SELECT count(*)::int FROM releases) AS releases,
    (SELECT count(*)::int FROM frontend_lists) AS lists, (SELECT count(*)::int FROM frontend_files) AS files`)).rows[0],
  { releases: 0, lists: 1, files: 3 });
});
