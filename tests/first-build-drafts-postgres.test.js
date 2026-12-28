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
    VALUES ('Tasks','tasks','running',$1,2,'react-vite') RETURNING id`, [creator.id]);
  await pool.query("INSERT INTO app_collaborators(app_id,user_id,status) VALUES ($1,$2,'member') ON CONFLICT DO NOTHING",
    [app.id, creator.id]);
  await pool.query(`INSERT INTO homeroom_bot_first_versions
    (app_id,user_id,brief,bot_builds,status,issue_number,creation_contract_version)
    VALUES ($1,$2,'Tasks',true,'filed',1,2)`, [app.id, creator.id]);
  const hash = 'f'.repeat(64);
  await pool.query("INSERT INTO frontend_lists(app_id,sha256,files) VALUES ($1,$2,'{}')", [app.id, hash]);
  const action = { open: '', fields: [{ label: 'Task', type: 'text' }], submit: 'Add', transition: 'Finish', result: 'Done' };
  function pass(input) {
    assert.deepEqual(input.action, action);
    return { ...input, actionPassed: true, persisted: true, shared: true, accessible: true, cleanBinding: true };
  }
  async function candidate(release, previous) {
    const sha = release.toString(16).padStart(40, '0');
    const { rows: [s] } = await pool.query(`INSERT INTO chat_sessions
      (app_id,user_id,branch_name,status,session_title,created_from_issue_number)
      VALUES ($1,$2,$3,'active','Tasks',1) RETURNING id`, [app.id, creator.id, 'branch' + release]);
    const { rows: [run] } = previous
      ? await pool.query('UPDATE homeroom_bot_runs SET build_session_id=$1 WHERE id=$2 RETURNING id', [s.id, previous.runId])
      : await pool.query(`INSERT INTO homeroom_bot_runs
      (app_id,issue_number,mode,verdict,build_session_id,go_ahead_at)
      VALUES ($1,1,'live','ready',$2,now()) RETURNING id`, [app.id, s.id]);
    const key = { runId: run.id, sessionId: s.id, sha };
    const plan = { mainAction: action, accessDecision: 'members:tap', access: { version: 2, preset: 'members' },
      questions: [{ accessId: 'members:tap' }], checkpoint: key };
    await pool.query('UPDATE homeroom_bot_runs SET plan=$2 WHERE id=$1', [run.id, plan]);
    await pool.query(`INSERT INTO releases(app_id,seq,commit_sha,frontend_hash,declarations_hash,api_version,oldest_api_version)
      VALUES ($1,$2,$3,$4,$4,1,1)`, [app.id, release, sha, hash]);
    return { ...key, release, appId: app.id, creatorId: creator.id };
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
  // Rules other than shared data count too, as the creator ticked them.
  const { rows: [{ plan: shared }] } = await pool.query('SELECT plan FROM homeroom_bot_runs WHERE id=$1', [first.runId]);
  const data = [{ what: 'Tasks', who: 'author_only', table: 'tasks' }];
  const listed = async (access, card) => {
    await pool.query('UPDATE homeroom_bot_runs SET plan=$2 WHERE id=$1',
      [first.runId, { ...shared, access: { version: 2, ...access }, questions: [{ ...shared.questions[0], ...card }] }]);
    return (await pool.query('SELECT 1 FROM first_build_draft_sources WHERE session_id=$1', [first.sessionId])).rowCount;
  };
  assert.equal(await listed({ preset: 'rules', data }, { preset: 'rules', data }), 1);
  assert.equal(await listed({ preset: 'rules', data }, { preset: 'rules', data: [{ ...data[0], who: 'everyone' }] }), 0);
  assert.equal(await listed({ preset: 'rules' }, { preset: 'rules' }), 0);
  assert.equal(await listed({ preset: 'rules', data }, { data }), 0);
  assert.equal(await listed({ preset: 'members' }, {}), 1);
  const [owned, retry] = await Promise.all([drafts.reserve(pool, first), drafts.reserve(pool, first)]);
  assert.ok(owned);
  assert.deepEqual(owned, retry);
  assert.notEqual(owned.draft_db, owned.verify_db);
  for (const db of [owned.draft_db, owned.verify_db]) assert.ok(require('../src/services/wasm-previews').isTwinDb(db));
  assert.equal(await drafts.verified(pool, first), null);
  assert.equal(await drafts.ready(pool, first), false);
  assert.equal(await drafts.ready(pool, first, () => true), false);
  await assert.rejects(drafts.ready(pool, first, async () => { throw new Error('probe failed'); }), /probe failed/);
  for (const mismatch of [{ sha: 'f'.repeat(40) }, { release: 2 }, { sessionId: 0 }, { draftDb: owned.verify_db },
    { actionPassed: false }, { shared: false }, { persisted: false }, { accessible: false }, { cleanBinding: false }]) {
    assert.equal(await drafts.ready(pool, first, input => ({ ...pass(input), ...mismatch })), false);
    assert.equal(await drafts.verified(pool, first), null);
  }
  // A finished build is opened, not used. Neither proof stands for the other.
  const opened = input => {
    assert.equal(input.action, null);
    return { ...input, opened: true, accessible: true, cleanBinding: true };
  };
  assert.equal(await drafts.ready(pool, first, input => ({ ...input, opened: true, accessible: true, cleanBinding: true })), false);
  const { rows: [{ plan: early }] } = await pool.query('SELECT plan FROM homeroom_bot_runs WHERE id=$1', [first.runId]);
  const replan = plan => pool.query('UPDATE homeroom_bot_runs SET plan=$2 WHERE id=$1', [first.runId, plan]);
  const { mainAction: _none, ...unplanned } = early;
  await replan(unplanned);
  assert.equal(await drafts.ready(pool, first, () => assert.fail('nothing to check it by')), false);
  const landed = { ...unplanned, checkpoint: { ...early.checkpoint, finished: true } };
  await replan(landed);
  for (const mismatch of [{ opened: false }, { accessible: false }, { cleanBinding: false }, { sha: 'f'.repeat(40) }]) {
    assert.equal(await drafts.ready(pool, first, input => ({ ...opened(input), ...mismatch })), false);
  }
  assert.equal(await drafts.ready(pool, first, async input => { await replan(early); return opened(input); }), false,
    'the plan it was checked by changed');
  // A plan that names a main action changes nothing for a finished build.
  await replan({ ...landed, mainAction: action });
  const finished = await drafts.ready(pool, first, async input => { await replan(landed); return opened(input); });
  assert.equal(finished, false);
  assert.equal(await drafts.verified(pool, first), null);
  await replan(early);
  assert.equal(await drafts.ready(pool, first, pass), true);
  assert.equal((await drafts.verified(pool, first)).draft_db, owned.draft_db);
  for (const wrong of [{ appId: 0 }, { creatorId: 0 }, { sessionId: 0 }, { runId: 0 }, { sha: 'b'.repeat(40) }, { release: 2 }]) {
    assert.equal(await drafts.verified(pool, { ...first, ...wrong }), null);
  }
  // Exercise the same gate as a real frame, including the login and single
  // redemption in PostgreSQL. The verifier and normal preview have no grant.
  const delivery = require('../src/framework2-creation/creator-draft');
  const events = require('../src/framework2-creation/creator-delivery');
  const edge = require('../src/services/edge-gate');
  const login = crypto.randomBytes(32).toString('hex');
  const pem = () => crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  process.env.EDGE_JWT_SECRET = crypto.randomBytes(48).toString('hex');
  process.env.FRONTEND_PASS_KEY = pem();
  process.env.WASM_PASS_KEY = pem();
  const signIn = () => pool.query("INSERT INTO sessions(token,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
    [login, creator.id]);
  await signIn();
  function response() {
    return {
      code: 200, headers: {}, set(k, v) { this.headers[k] = v; return this; },
      status(code) { this.code = code; return this; }, type() { return this; }, sendStatus(code) { this.code = code; return this; },
      cookie(k, v, options) { this.cookies = { [k]: v }; this.options = options; },
      redirect(code) { this.code = code; return this; }, send() { return this; }, json(body) { this.body = body; return this; },
    };
  }
  const open = (key, user = creator) => delivery.launch(pool, {
    user, params: { id: key.sessionId }, query: {}, body: { ...key, kind: 'open' },
    headers: { 'sec-fetch-site': 'same-origin', cookie: 'session=' + login },
  }, response());
  const host = delivery.hostname('tasks', first.sessionId, first.release);
  const access = (cookies, uri = '/', method = 'GET', headers = {}) => edge.handleAccess(pool, { cookies,
    headers: { 'x-forwarded-host': host, 'x-forwarded-method': method, 'x-forwarded-uri': uri,
      'x-usernode-gate': 'draft-v1', origin: 'https://' + host, ...headers },
  }, response());
  assert.deepEqual(await delivery.discover(pool, app.id, creator.id), { sessionId: first.sessionId, release: 1, sha: first.sha });
  assert.equal(await delivery.discover(pool, app.id, creator.id + 1), null);
  assert.equal((await open(first, { id: creator.id + 1, is_admin: true })).code, 404);
  assert.equal((await open({ ...first, release: 2 })).code, 404);
  const launch = await open(first);
  assert.equal(launch.body.visit, null);
  assert.equal(launch.body.url, 'https://' + host + '/_homeroom/draft-start');
  const redeem = () => access({}, '/_homeroom/draft-start', 'POST', { authorization: 'DraftLaunch ' + launch.body.grant });
  const grant = await redeem();
  assert.equal(grant.code, 303);
  assert.equal(grant.options.partitioned, true);
  assert.equal((await redeem()).code, 404);
  const cookies = grant.cookies;
  assert.equal((await access({}, '/', 'GET', { 'x-usernode-token': 'preview' })).code, 404);
  assert.equal((await access(cookies)).code, 200);
  for (const other of [delivery.hostname('tasks', first.sessionId, 2), delivery.hostname('tasks', first.sessionId + 1, 1),
    delivery.hostname('other', first.sessionId, 1)]) {
    assert.equal((await access(cookies, '/', 'GET', { 'x-forwarded-host': other })).code, 404);
  }
  const path = '/_homeroom/v1/t/tasks';
  assert.equal((await access(cookies, path, 'POST', { origin: 'https://other.invalid' })).code, 404);
  assert.equal((await access(cookies, '/sw.js', 'GET', { 'service-worker': 'script' })).code, 404);
  const fn = '/_homeroom/v1/f/addTask';
  assert.equal((await access(cookies, fn, 'POST')).code, 404, 'this release has no functions');
  await pool.query('UPDATE releases SET module=$2 WHERE app_id=$1 AND seq=1', [app.id, hash]);
  assert.equal((await access(cookies, fn, 'POST', { origin: 'https://other.invalid' })).code, 404);
  for (const [uri, method] of [[path, 'GET'], [path, 'POST'], [fn, 'POST'], ['/_homeroom/v1/live', 'GET']]) {
    const result = await access(cookies, uri, method);
    const claims = JSON.parse(Buffer.from(result.headers['X-Usernode-Pass'].split('.')[0], 'base64url'));
    assert.equal(claims.db, owned.draft_db);
    assert.equal(claims.role, 'admin');
  }
  await pool.query(`INSERT INTO events(app_id,user_id,event_type,metadata)
    VALUES ($1,$2,'tables_creation','{"key":"request"}')`, [app.id, creator.id]);
  let measured = false;
  await delivery.measure(pool, first, 'tasks', async (url, options) => {
    assert.equal(url, 'https://' + host + '/?un-observe=1');
    const headers = options.headers;
    assert.equal((await access({}, '/?un-observe=1', options.method, headers)).code, 200);
    assert.equal((await access({}, '/?un-observe=1', 'GET', headers)).code, 404);
    assert.equal((await access({}, path, 'HEAD', headers)).code, 404);
    measured = true;
    return new Response(null, { headers: { 'server-timing': 'hr-release;desc="1"' } });
  });
  assert.equal(measured, true);
  assert.equal((await pool.query("SELECT 1 FROM events WHERE metadata->>'kind'='creator_servable'")).rowCount, 1);
  const { visit } = (await open(first)).body;
  const d = await drafts.verified(pool, first);
  const write = await access(cookies, path, 'POST', { 'x-homeroom-visit': visit });
  const proof = write.headers['X-Usernode-Write-Proofs'].split('.')[0];
  await events.observe(pool, d, { event: 'write_ok', visit, proof: 'made-up' });
  const count = async () => (await pool.query("SELECT 1 FROM events WHERE metadata->>'kind'='creator_write_ok'")).rowCount;
  assert.equal(await count(), 0);
  await events.observe(pool, d, { event: 'write_ok', visit, proof });
  assert.equal(await count(), 1);
  await pool.query('DELETE FROM sessions WHERE token=$1', [login]);
  assert.equal((await access(cookies)).code, 404);
  await signIn();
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

  // A real failure closes the session BEFORE claimAutoRetry moves the run.
  const { createRuntime } = require('../src/workflow/kernel/index.ts');
  const { proposal, sessionKey, WORK } = require('../src/workflow/proposal/machine.ts');
  const machine = proposal({ idleMs: 300000, exemptFixtures: false, reviewCheckMs: 3600000,
    staleNotifyMs: 604800000, staleGraceMs: 259200000 });
  const rt = createRuntime({ pool, machines: [machine], pollMs: 50, publish: async () => {},
    services: Object.fromEntries(Object.values(WORK).map(k => [k, async () => {}])) });
  try {
    await rt.append(machine, sessionKey(first.sessionId), { type: 'Close',
      payload: { sessionId: first.sessionId, from: 'active', reason: 'bot-failed' } },
    { requestKey: 'draft-close', source: { kind: 'system' }, appId: app.id });
    await rt.drain();
  } finally { await rt.stop(); }
  assert.deepEqual((await pool.query('SELECT status,close_reason FROM chat_sessions WHERE id=$1', [first.sessionId])).rows[0],
    { status: 'archived', close_reason: 'bot-failed' });
  assert.equal(await drafts.verified(pool, first), null);
  await drafts.sweep(pool, preview);
  assert.deepEqual(dropped, [owned.verify_db]);
  assert.equal(await require('../src/services/homeroom-bot').claimAutoRetry(pool, {
    runId: first.runId, appId: app.id, issueNumber: 1, memberAccess: true,
    built: { sessionId: first.sessionId, error: 'build failed', specMd: 'Tasks' },
  }), true);
  assert.equal((await current(first)).current_build, false);
  assert.equal(await drafts.ready(pool, first, pass), false);
  assert.ok(await drafts.verified(pool, first));
  await drafts.sweep(pool, preview);
  assert.deepEqual(dropped, [owned.verify_db]);
  const second = await candidate(2, first);
  const next = await drafts.reserve(pool, second);
  assert.equal(await drafts.ready(pool, { ...second, release: 1 }, pass), false);
  assert.equal(await drafts.ready(pool, second, () => false), false);
  assert.ok(await drafts.verified(pool, first));
  assert.ok(await current(first));
  assert.deepEqual(await Promise.all([drafts.ready(pool, second, pass), drafts.ready(pool, second, pass)]), [true, true]);
  assert.equal((await access(cookies)).code, 404);
  assert.equal(await current(first), undefined);
  assert.equal(await drafts.ready(pool, first), false);
  await pool.query("UPDATE chat_sessions SET status='merged', merged_at=now() WHERE id=$1", [second.sessionId]);
  assert.ok(await current(second));
  assert.equal((await open(second)).code, 200);
  await pool.query("UPDATE chat_sessions SET merged_at=now()-interval '16 minutes' WHERE id=$1", [second.sessionId]);
  assert.equal(await current(second), undefined);
  assert.equal((await open(second)).code, 404);
  await drafts.sweep(pool, { ...preview, dropDatabase: async () => { throw new Error('temporary outage'); } });
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM first_build_drafts WHERE cleaned_at IS NULL')).rows[0].n, 2);
  await Promise.all([drafts.sweep(pool, preview), drafts.sweep(pool, preview)]);
  assert.deepEqual(dropped.sort(), [owned.draft_db, owned.verify_db, next.draft_db, next.verify_db].sort());
  assert.equal((await pool.query('SELECT * FROM releases')).rowCount, 2);
  const third = await candidate(3);
  await drafts.reserve(pool, third);
  assert.ok(await drafts.ready(pool, third, pass));
  await pool.query("UPDATE first_build_drafts SET ready_at=now()-interval '61 minutes' WHERE session_id=$1", [third.sessionId]);
  assert.equal(await current(third), undefined);
  const fourth = await candidate(4);
  await drafts.reserve(pool, fourth);
  await drafts.retire(pool, fourth);
  assert.equal(await drafts.reserve(pool, fourth), null);
  const fifth = await candidate(5);
  const last = await drafts.reserve(pool, fifth);
  assert.ok(await drafts.ready(pool, fifth, pass));
  await pool.query('INSERT INTO user_app_blocks (user_id,app_id) VALUES ($1,$2)', [creator.id, app.id]);
  assert.equal(await current(fifth), undefined);
  await pool.query('DELETE FROM user_app_blocks WHERE app_id=$1', [app.id]);
  assert.equal(await drafts.verified(pool, fifth), null);
  await pool.query('DELETE FROM chat_sessions WHERE id=$1', [fifth.sessionId]);
  await drafts.sweep(pool, preview);
  assert.ok(dropped.includes(last.draft_db));
  const sixth = await candidate(6);
  assert.ok(await drafts.reserve(pool, sixth));
  await pool.query("UPDATE chat_sessions SET status='archived' WHERE id=$1", [sixth.sessionId]);
  assert.equal(await current(sixth), undefined);
  assert.equal(await drafts.ready(pool, sixth, pass), false);
  const seventh = await candidate(7);
  assert.ok(await drafts.reserve(pool, seventh));
  await pool.query("UPDATE first_build_drafts SET reserved_at=now()-interval '61 minutes' WHERE session_id=$1", [seventh.sessionId]);
  assert.equal(await drafts.ready(pool, seventh, pass), false);

  const { rows: [community] } = await pool.query('SELECT community_id FROM apps WHERE id=$1', [app.id]);
  async function leaveAndRejoin() {
    await pool.query('DELETE FROM community_members WHERE community_id=$1 AND user_id=$2', [community.community_id, creator.id]);
    await pool.query('INSERT INTO community_members(community_id,user_id) VALUES ($1,$2)', [community.community_id, creator.id]);
  }
  const eighth = await candidate(8);
  assert.ok(await drafts.reserve(pool, eighth));
  assert.equal(await drafts.ready(pool, eighth, async input => {
    await leaveAndRejoin();
    return pass(input);
  }), false);
  assert.equal(await drafts.reserve(pool, eighth), null);
  const changed = await candidate(9);
  assert.ok(await drafts.reserve(pool, changed));
  assert.equal(await drafts.ready(pool, changed, async input => {
    await pool.query("UPDATE homeroom_bot_runs SET plan=plan-'mainAction' WHERE id=$1", [changed.runId]);
    return pass(input);
  }), false);
  assert.equal(await drafts.ready(pool, changed, pass), false);
  await pool.query("UPDATE chat_sessions SET status='archived',close_reason='bot-failed' WHERE id=$1", [changed.sessionId]);
  assert.equal(await current(changed), undefined);

  let seq = 10;
  for (const revokeAndRestore of [
    leaveAndRejoin,
    async key => {
      await pool.query('UPDATE homeroom_bot_runs SET build_ok=false WHERE id=$1', [key.runId]);
      await pool.query('UPDATE homeroom_bot_runs SET build_ok=NULL WHERE id=$1', [key.runId]);
    },
    async () => {
      await pool.query("UPDATE apps SET view_visibility='private',collab_visibility='private' WHERE id=$1", [app.id]);
      await pool.query('DELETE FROM app_collaborators WHERE app_id=$1 AND user_id=$2', [app.id, creator.id]);
      await pool.query("INSERT INTO app_collaborators(app_id,user_id,status) VALUES ($1,$2,'member')", [app.id, creator.id]);
    },
    () => pool.query('UPDATE users SET has_platform_access=false; UPDATE users SET has_platform_access=true'),
    () => pool.query('UPDATE apps SET moderation_suspended_at=now(); UPDATE apps SET moderation_suspended_at=NULL'),
    async key => {
      await pool.query("UPDATE chat_sessions SET status='archived' WHERE id=$1", [key.sessionId]);
      await pool.query("UPDATE chat_sessions SET status='active' WHERE id=$1", [key.sessionId]);
    },
  ]) {
    const key = await candidate(seq++);
    assert.ok(await drafts.reserve(pool, key));
    assert.ok(await drafts.ready(pool, key, pass));
    await revokeAndRestore(key);
    assert.equal(await drafts.verified(pool, key), null);
    assert.equal(await current(key), undefined);
  }
});
