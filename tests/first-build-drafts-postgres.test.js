'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const drafts = require('../src/framework2-creation/drafts');
const manager = require('../src/services/db-manager');
const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('first-build draft ownership, revocation and cleanup', { timeout: 180000 }, async t => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip('PostgreSQL unavailable');
  }
  const name = 'drafts_' + crypto.randomBytes(6).toString('hex');
  await admin.query('CREATE DATABASE ' + name);
  const url = new URL(DSN);
  url.pathname = '/' + name;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query('DROP DATABASE ' + name);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  const { rows: [creator] } = await pool.query(`INSERT INTO users (username,password,has_platform_access)
    VALUES ('maker','x',true) RETURNING id`);
  const { rows: [app] } = await pool.query(`INSERT INTO apps (name,slug,status,created_by,framework,tables_starter)
    VALUES ('Tasks','tasks','running',$1,2,'react-vite') RETURNING id,community_id`, [creator.id]);
  await pool.query("INSERT INTO app_collaborators(app_id,user_id,status) VALUES ($1,$2,'member') ON CONFLICT DO NOTHING",
    [app.id, creator.id]);
  await pool.query(`INSERT INTO homeroom_bot_first_versions
    (app_id,user_id,brief,bot_builds,status,issue_number,creation_contract_version)
    VALUES ($1,$2,'Tasks',true,'filed',1,2)`, [app.id, creator.id]);
  const hash = 'f'.repeat(64);
  await pool.query("INSERT INTO frontend_lists(app_id,sha256,files) VALUES ($1,$2,'{}')", [app.id, hash]);
  async function candidate(release) {
    const sha = String(release).repeat(40);
    const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions
      (app_id,user_id,branch_name,status,session_title,created_from_issue_number)
      VALUES ($1,$2,$3,'active','Tasks',1) RETURNING id`, [app.id, creator.id, 'branch' + release]);
    const { rows: [run] } = await pool.query(`INSERT INTO homeroom_bot_runs
      (app_id,issue_number,mode,verdict,build_session_id,go_ahead_at)
      VALUES ($1,1,'live','ready',$2,now()) RETURNING id`, [app.id, s.id]);
    const key = { runId: run.id, sessionId: s.id, sha };
    const plan = { accessDecision: 'members:tap', access: { version: 2, preset: 'members' },
      questions: [{ accessId: 'members:tap' }], checkpoint: key };
    await pool.query('UPDATE homeroom_bot_runs SET plan=$2 WHERE id=$1', [run.id, plan]);
    await pool.query(`INSERT INTO releases(app_id,seq,commit_sha,frontend_hash,declarations_hash,api_version,oldest_api_version)
      VALUES ($1,$2,$3,$4,$4,1,1)`, [app.id, release, sha, hash]);
    return { ...key, release };
  }
  const current = async key => (await pool.query('SELECT * FROM current_first_build_drafts WHERE session_id=$1',
    [key.sessionId])).rows[0];
  const dropped = [];
  const preview = { PREVIEW_SERVER: 'preview', previewServerConfigured: () => true,
    async dropDatabase(db, options) {
      assert.deepEqual(options, { server: 'preview', framework: 2, strict: true });
      dropped.push(db);
    } };

  const first = await candidate(1);
  assert.equal(await drafts.reserve(pool, { ...first, sha: 'a'.repeat(40) }), null);
  await pool.query('UPDATE homeroom_bot_first_versions SET creation_contract_version=NULL');
  assert.equal(await drafts.reserve(pool, first), null);
  await pool.query('UPDATE homeroom_bot_first_versions SET creation_contract_version=2');
  const [owned, retry] = await Promise.all([drafts.reserve(pool, first), drafts.reserve(pool, first)]);
  assert.ok(owned);
  assert.deepEqual(owned, retry);
  assert.notEqual(owned.draft_db, owned.verify_db);
  for (const db of [owned.draft_db, owned.verify_db]) assert.ok(require('../src/services/wasm-previews').isTwinDb(db));
  assert.equal(await drafts.ready(pool, first), true);
  const original = await current(first);
  assert.equal(await drafts.ready(pool, first), true);
  assert.deepEqual(await current(first), original);
  await drafts.sweep(pool, preview);
  assert.deepEqual(dropped, [owned.verify_db]);

  const visits = [];
  t.mock.method(manager, 'withAdminClient', async db => { visits.push(db); });
  await require('../src/framework2-platform/maintenance').erasePerson(pool, {}, app.id, creator.id);
  assert.ok(visits.includes(owned.draft_db));
  assert.ok(!visits.includes(owned.verify_db));

  await pool.query(`UPDATE homeroom_bot_runs SET build_retry=jsonb_build_object('session_id', build_session_id),
    build_session_id=NULL, plan=plan-'checkpoint' WHERE id=$1`, [first.runId]);
  assert.equal((await current(first)).current_build, false);
  assert.equal(await drafts.ready(pool, first), false);
  await drafts.sweep(pool, preview);
  assert.deepEqual(dropped, [owned.verify_db]);
  const second = await candidate(2);
  const next = await drafts.reserve(pool, second);
  assert.equal(await drafts.ready(pool, { ...second, release: 1 }), false);
  assert.ok(await current(first));
  assert.equal(await drafts.ready(pool, second), true);
  assert.equal(await current(first), undefined);
  assert.equal(await drafts.ready(pool, first), false);
  await pool.query("UPDATE chat_sessions SET status='merged', merged_at=now() WHERE id=$1", [second.sessionId]);
  assert.ok(await current(second));
  await pool.query("UPDATE chat_sessions SET merged_at=now()-interval '16 minutes' WHERE id=$1", [second.sessionId]);
  assert.equal(await current(second), undefined);
  await drafts.sweep(pool, { ...preview, dropDatabase: async () => { throw new Error('temporary outage'); } });
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM first_build_drafts WHERE cleaned_at IS NULL')).rows[0].n, 2);
  await Promise.all([drafts.sweep(pool, preview), drafts.sweep(pool, preview)]);
  assert.deepEqual(dropped.sort(), [owned.draft_db, owned.verify_db, next.draft_db, next.verify_db].sort());
  assert.equal((await pool.query('SELECT * FROM releases')).rowCount, 2);
  const third = await candidate(3);
  await drafts.reserve(pool, third);
  assert.ok(await drafts.ready(pool, third));
  await pool.query("UPDATE first_build_drafts SET ready_at=now()-interval '61 minutes' WHERE session_id=$1", [third.sessionId]);
  assert.equal(await current(third), undefined);
  const fourth = await candidate(4);
  await drafts.reserve(pool, fourth);
  await drafts.retire(pool, fourth);
  assert.equal(await drafts.reserve(pool, fourth), null);
  const fifth = await candidate(5);
  const last = await drafts.reserve(pool, fifth);
  assert.ok(await drafts.ready(pool, fifth));
  await pool.query('INSERT INTO user_app_blocks (user_id,app_id) VALUES ($1,$2)', [creator.id, app.id]);
  assert.equal(await current(fifth), undefined);
  await pool.query('DELETE FROM chat_sessions WHERE id=$1', [fifth.sessionId]);
  await drafts.sweep(pool, preview);
  assert.ok(dropped.includes(last.draft_db));
  const sixth = await candidate(6);
  await pool.query('DELETE FROM user_app_blocks WHERE app_id=$1', [app.id]);
  assert.ok(await drafts.reserve(pool, sixth));
  await pool.query("UPDATE chat_sessions SET status='archived' WHERE id=$1", [sixth.sessionId]);
  assert.equal(await current(sixth), undefined);
  assert.equal(await drafts.ready(pool, sixth), false);
  const seventh = await candidate(7);
  assert.ok(await drafts.reserve(pool, seventh));
  await pool.query("UPDATE first_build_drafts SET reserved_at=now()-interval '61 minutes' WHERE session_id=$1", [seventh.sessionId]);
  assert.equal(await drafts.ready(pool, seventh), false);
});
