'use strict';

// A first version's recorded timings against the real schema (newcomer run
// five, 13 October 2026): its timeline rows (services/first-version-timeline.js,
// events 'first_version_stage') for its maker and project, and none for a
// run that is not a first version; when it went ahead (go_ahead_at, which
// the build's start leaves) and how long it then waited for its slot
// (claimLiveBuild's waitedMs); its plan written at Make it and by the triage;
// its merge and the moment it was live (homeroom-bot-dm.js
// noteProposalMerged); and the shape of a plan reply that could not be used
// (homeroom_bot_first_versions.early_plan_reply), never its words.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/first-version-timeline-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

let pool = null;
require('../src/db/pool').getPool = () => pool;

const bot = require('../src/services/homeroom-bot');
const dm = require('../src/services/homeroom-bot-dm');
const timeline = require('../src/services/first-version-timeline');
const fvPlan = require('../src/services/first-version-plan');

test('a first version\'s timings are recorded where a run report reads them', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `fv_timeline_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  // A second boot verifies receipts and leaves the new columns intact.
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

  const user = async (username) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access) VALUES ($1, 'x', TRUE) RETURNING id, username`,
    [username],
  )).rows[0];
  const maker = await user('alex_t1013');
  const other = await user('sam_t1013');
  const app = async (slug, by) => (await pool.query(
    `INSERT INTO apps (name, slug, status, created_by) VALUES ($1, $1, 'running', $2) RETURNING id, slug, name`,
    [slug, by.id],
  )).rows[0];
  const clubVotes = await app('club-votes', maker);
  const older = await app('older-project', other);
  await pool.query(
    `INSERT INTO homeroom_bot_first_versions (app_id, user_id, brief, bot_builds, status, issue_number)
     VALUES ($1, $2, 'Polls for the club', TRUE, 'filed', 1)`,
    [clubVotes.id, maker.id],
  );
  const run = async (appId, issue, fields = {}) => (await pool.query(
    `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, awaiting_go_at, plan)
     VALUES ($1, $2, $3, 'ready', $4, $5::jsonb) RETURNING id`,
    [appId, issue, fields.mode || 'live', fields.awaiting || null, JSON.stringify(fields.plan || null)],
  )).rows[0].id;
  const stages = async (appId) => (await pool.query(
    `SELECT user_id, app_id, session_id, metadata FROM events
      WHERE event_type = 'first_version_stage' AND app_id = $1 ORDER BY id`,
    [appId],
  )).rows;

  await t.test('a stage is a row for the first version\'s maker and project; any other run writes none', async () => {
    const first = await run(clubVotes.id, 1);
    const later = await run(clubVotes.id, 2);
    const shadow = await run(clubVotes.id, 1, { mode: 'shadow' });
    const elsewhere = await run(older.id, 1);
    assert.equal(await timeline.record(pool, { runId: first, stage: 'build_started', detail: { partial: false, note: 'Free text is left out' } }), true);
    assert.equal(await timeline.record(pool, { runId: later, stage: 'build_started' }), false, 'a later request on the project');
    assert.equal(await timeline.record(pool, { runId: shadow, stage: 'build_started' }), false, 'a shadow build of it');
    assert.equal(await timeline.record(pool, { runId: elsewhere, stage: 'build_started' }), false, 'a project with no first version');
    assert.equal(await timeline.record(pool, { runId: first, stage: 'not_a_stage' }), false);
    assert.equal(await timeline.record(pool, { runId: first, stage: 'review_round', sessionId: 999999 }), false,
      'a session that is not there is a row not written, never a throw');
    // A plan written at Make it, before there is a run.
    assert.equal(await timeline.record(pool, { appId: clubVotes.id, stage: 'plan_written', detail: { source: 'make_it', questions: 2 } }), true);
    assert.equal(await timeline.record(pool, { appId: older.id, stage: 'plan_written' }), false);
    const rows = await stages(clubVotes.id);
    assert.deepEqual(rows.map((r) => [r.user_id, r.app_id, r.session_id]), [[maker.id, clubVotes.id, null], [maker.id, clubVotes.id, null]]);
    assert.deepEqual(rows[0].metadata, { stage: 'build_started', partial: false, runId: first, issueNumber: 1 });
    assert.deepEqual(rows[1].metadata, { stage: 'plan_written', source: 'make_it', questions: 2, issueNumber: 1 });
    assert.deepEqual(await stages(older.id), []);
    await pool.query(`DELETE FROM events WHERE event_type = 'first_version_stage'`);
  });

  await t.test('Build it keeps when it went ahead, and the build says how long it then waited for its slot', async () => {
    const PLAN = { bullets: ['Make a poll'], questions: [{ question: 'Who can make a poll?', answers: ['Anyone', 'Only you'] }] };
    const runId = await run(clubVotes.id, 1, { awaiting: new Date(), plan: PLAN });
    const went = await bot.goAhead(pool, { runId, answers: ['Only you'] });
    assert.equal(went.ok, true);
    const { rows: [after] } = await pool.query('SELECT go_ahead_at, live_build_waiting_at FROM homeroom_bot_runs WHERE id = $1', [runId]);
    assert.ok(after.go_ahead_at && after.live_build_waiting_at);
    // Its go-ahead, as a stage too (recorded without waiting on it).
    for (let i = 0; i < 50 && !(await stages(clubVotes.id)).length; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((await stages(clubVotes.id)).map((r) => r.metadata), [{ stage: 'go_ahead', answers: 1, runId, issueNumber: 1 }]);

    // Ninety seconds later, the build takes its slot.
    await pool.query(`UPDATE homeroom_bot_runs SET go_ahead_at = NOW() - INTERVAL '90 seconds' WHERE id = $1`, [runId]);
    const { rows: [session] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, session_title) VALUES ($1, $2, 'bot-1', 'active', 'x') RETURNING id`,
      [clubVotes.id, maker.id],
    );
    const claim = await bot.claimLiveBuild(pool, { runId, sessionId: session.id });
    assert.equal(claim.claimed, true);
    assert.ok(claim.waitedMs >= 89000 && claim.waitedMs < 120000, `waited ${claim.waitedMs} ms`);
    const { rows: [claimed] } = await pool.query(
      'SELECT go_ahead_at, live_build_waiting_at, build_session_id FROM homeroom_bot_runs WHERE id = $1', [runId],
    );
    assert.equal(claimed.live_build_waiting_at, null, 'the wait is over');
    assert.ok(claimed.go_ahead_at, 'and when it went ahead is kept');
    assert.equal(Number(claimed.build_session_id), Number(session.id));
    // Once: another build's claim is refused, and says nothing about waiting.
    const { rows: [other] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, session_title) VALUES ($1, $2, 'bot-2', 'active', 'x') RETURNING id`,
      [clubVotes.id, maker.id],
    );
    assert.deepEqual(await bot.claimLiveBuild(pool, { runId, sessionId: other.id }), { claimed: false, waitedMs: null });
    // The same build claiming again (a restart before it saved its claim) keeps its claim.
    assert.equal((await bot.claimLiveBuild(pool, { runId, sessionId: session.id })).claimed, true);
    await pool.query(`DELETE FROM events WHERE event_type = 'first_version_stage'`);
  });

  await t.test('a ready verdict queued with no Build it to wait for goes ahead as it is queued, once', async () => {
    const runId = await run(older.id, 5);
    await bot.queueLiveBuild(pool, { runId, appId: older.id });
    const { rows: [first] } = await pool.query('SELECT go_ahead_at FROM homeroom_bot_runs WHERE id = $1', [runId]);
    assert.ok(first.go_ahead_at);
    await pool.query(`UPDATE homeroom_bot_runs SET go_ahead_at = go_ahead_at - INTERVAL '1 hour', live_build_waiting_at = NULL WHERE id = $1`, [runId]);
    await bot.queueLiveBuild(pool, { runId, appId: older.id });
    const { rows: [again] } = await pool.query(
      'SELECT go_ahead_at < NOW() - INTERVAL \'59 minutes\' AS kept FROM homeroom_bot_runs WHERE id = $1', [runId],
    );
    assert.equal(again.kept, true, 'queued again, it keeps the first go-ahead');
  });

  await t.test('the plan: written by the triage at its run, and at Make it before there is one', async () => {
    const sent = [];
    const deps = { dm: { async sendPlanCard(_pool, args) { sent.push(args.runId); return { messageId: 7 }; } } };
    const triaged = await run(clubVotes.id, 1);
    const parsed = { plan: { bullets: ['Make a poll'], questions: [{ question: 'Who?', answers: ['a', 'b'] }] } };
    assert.equal(await bot.awaitGo(pool, { runId: triaged, app: clubVotes, issueNumber: 1, parsed, bot: { id: 1 }, deps }), 'waiting');
    // From Make it (planFromEarly): recorded when it was written, not again here.
    const early = await run(clubVotes.id, 1);
    assert.equal(await bot.awaitGo(pool, { runId: early, app: clubVotes, issueNumber: 1, parsed: { ...parsed, fromMakeIt: true }, bot: { id: 1 }, deps }), 'waiting');
    assert.deepEqual(sent, [triaged, early]);
    for (let i = 0; i < 50 && !(await stages(clubVotes.id)).length; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((await stages(clubVotes.id)).map((r) => r.metadata),
      [{ stage: 'plan_written', source: 'triage', questions: 1, runId: triaged, issueNumber: 1 }]);
    await pool.query(`DELETE FROM events WHERE event_type = 'first_version_stage'`);

    // At Make it: a plan written is a stage of its own; a reply that could
    // not be used keeps its shape on the row, and no word of it.
    const madeApp = await app('trivia-night', maker);
    await pool.query(
      `INSERT INTO homeroom_bot_first_versions (app_id, user_id, brief, bot_builds) VALUES ($1, $2, 'Trivia', TRUE)`,
      [madeApp.id, maker.id],
    );
    const llm = (reply) => ({
      isEnabled: () => true, estimateCostCents: () => 0,
      async generateFirstVersionPlan() { return reply; },
    });
    const base = { limits: { async recordSpend() {} }, bot: { projectMembers: async () => null, starterOfApp: async () => null }, botConfigs: { async currentVersion() { return null; } } };
    const secret = 'A private sentence about the club';
    // Claimed with its making's work (PlanOwed → app.plan), which writes it.
    const unusable = {
      ...base,
      llm: llm({
        text: JSON.stringify({ plan: [{ line: secret }], choices: [], build_note: secret, assumptions: [] }),
        reply: { finishReason: 'tool_calls', toolCallCount: 1, textChars: 0, routedProvider: 'Z.AI' },
      }),
    };
    assert.equal(await fvPlan.startEarlyPlan(pool, { app: madeApp, user: maker, brief: 'Trivia' }, unusable), true);
    const { rows: owed } = await pool.query(`SELECT machine, key, payload FROM wf_events WHERE type = 'PlanOwed' AND app_id = $1`, [madeApp.id]);
    assert.deepEqual(owed.map((e) => [e.machine, e.key, e.payload.appId]), [['app-creation', `app:${madeApp.id}`, madeApp.id]]);
    assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: madeApp.id }, unusable), { planned: false });
    const { rows: [failed] } = await pool.query(
      'SELECT early_plan_status, early_plan_error, early_plan_reply FROM homeroom_bot_first_versions WHERE app_id = $1', [madeApp.id],
    );
    assert.equal(failed.early_plan_status, 'failed');
    assert.equal(failed.early_plan_error, 'unusable_reply');
    assert.equal(failed.early_plan_reply.why, 'no_plan');
    assert.deepEqual(failed.early_plan_reply.keys.find((k) => k.key === 'plan'), { key: 'plan', type: 'array', length: 1, items: ['object'] });
    assert.equal(failed.early_plan_reply.routedProvider, 'Z.AI');
    assert.equal(failed.early_plan_reply.finishReason, 'tool_calls');
    assert.equal(JSON.stringify(failed.early_plan_reply).includes(secret), false, 'its shape, never its words');
    assert.deepEqual(await stages(madeApp.id), [], 'no plan, no stage');

    // Asked again (a new project), it is used: the row has no shape, and its
    // timeline starts.
    const usedApp = await app('book-swap', maker);
    await pool.query(
      `INSERT INTO homeroom_bot_first_versions (app_id, user_id, brief, bot_builds) VALUES ($1, $2, 'Books', TRUE)`,
      [usedApp.id, maker.id],
    );
    const usable = {
      ...base,
      llm: llm({ text: JSON.stringify({ plan: ['Swap books', 'See who has what', 'Ask for one'], choices: [], build_note: 'One list.', assumptions: [] }) }),
    };
    await fvPlan.startEarlyPlan(pool, { app: usedApp, user: maker, brief: 'Books' }, usable);
    assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: usedApp.id }, usable), { planned: true });
    const { rows: [used] } = await pool.query(
      'SELECT early_plan_status, early_plan_reply FROM homeroom_bot_first_versions WHERE app_id = $1', [usedApp.id],
    );
    assert.deepEqual([used.early_plan_status, used.early_plan_reply], ['ready', null]);
    const written = await stages(usedApp.id);
    assert.deepEqual(written.map((r) => [r.user_id, r.metadata]), [[maker.id, { stage: 'plan_written', source: 'make_it', questions: 0, issueNumber: null }]]);
  });

  await t.test('its merge, and the moment it is live, from the bot\'s own merge path', async () => {
    const { rows: [proposal] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, session_title, linked_issues)
       VALUES ($1, $2, 'bot-merged', 'merged', 'Club Votes', '{1}') RETURNING id, app_id, user_id`,
      [clubVotes.id, maker.id],
    );
    const runId = await run(clubVotes.id, 1);
    await pool.query('UPDATE homeroom_bot_runs SET proposal_session_id = $2, build_ok = TRUE WHERE id = $1', [runId, proposal.id]);
    await dm.noteProposalMerged(pool, proposal, { live: true, deps: { voice: { async dropAsks() {} } } });
    for (let i = 0; i < 50 && (await stages(clubVotes.id)).length < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
    const rows = await stages(clubVotes.id);
    assert.deepEqual(rows.map((r) => r.metadata.stage).sort(), ['live', 'merged']);
    for (const r of rows) {
      assert.equal(r.metadata.runId, runId);
      assert.equal(Number(r.session_id), Number(proposal.id));
      assert.equal(r.user_id, maker.id);
    }
  });
  await t.test('only the current approved live first build can save its exact checkpoint once', async () => {
    const { install } = require('../src/framework2-creation/checkpoint');
    const { id } = await app('checkpoint', maker);
    const project = (await pool.query(`UPDATE apps SET framework=2, tables_starter='react-vite',
      repo_url='https://github.com/example/test' WHERE id=$1 RETURNING *`, [id])).rows[0];
    await pool.query(`INSERT INTO homeroom_bot_first_versions
      (app_id,user_id,brief,bot_builds,status,issue_number,creation_contract_version)
      VALUES ($1,$2,'Tasks',TRUE,'filed',1,2)`, [id, maker.id]);
    const mainAction = { open: '', fields: [{ label: 'Task', type: 'text' }], submit: 'Add', transition: 'Finish', result: 'Done' };
    const plan = require('../src/framework2-creation/planning').prepare({ version: 2 },
      { bullets: ['Tasks'], questions: [], mainAction });
    plan.access = { version: 2, preset: 'members' };
    plan.accessDecision = plan.questions[0].accessId;
    const runId = await run(id, 1, { plan });
    const session = (await pool.query(`INSERT INTO chat_sessions
      (app_id,user_id,branch_name,status,session_title,created_from_issue_number)
      VALUES ($1,$2,'build','active','Tasks',1) RETURNING *`, [id, other.id])).rows[0];
    const sha = 'a'.repeat(40);
    let candidate = sha, pushed = 'b'.repeat(40);
    const events = [], pushes = [];
    const worker = {
      async runLiveScript(name, script, opts) {
        if (opts.files) { assert.match(opts.files[0].content, /nominate/); return ''; }
        return candidate;
      },
      async execPushFromWorker(...args) { pushes.push(args); return { sha: pushed }; },
    };
    const ctx = { worker, session, pool, app: project, mainAction, origin: { lane: 'live', runId },
      containerName: 'worker', steps: { fence() {} }, measure: (...args) => events.push(args) };
    assert.equal(await install(ctx), null);
    await pool.query('UPDATE homeroom_bot_runs SET build_session_id=$2, go_ahead_at=NOW() WHERE id=$1', [runId, session.id]);
    for (const overrides of [{ app: { ...project, framework: 1 } }, { mainAction: null },
      { origin: { lane: 'shadow', runId } }, { session: { ...session, branch_name: 'other' } },
      { mainAction: { ...mainAction, submit: 'Something else' } }]) {
      assert.equal(await install({ ...ctx, ...overrides }), null);
    }
    await pool.query("INSERT INTO app_collaborators(app_id,user_id,status) VALUES ($1,$2,'member') ON CONFLICT DO NOTHING", [id, maker.id]);
    const prior = await install(ctx);
    assert.doesNotMatch(prior.prompt, /useLiveRows/);
    prior.stop();
    await pool.query('UPDATE homeroom_bot_first_versions SET guidance_version = 2 WHERE app_id = $1', [id]);
    const probe = await install(ctx);
    assert.match(probe.prompt, /useLiveRows/);
    assert.match(probe.prompt, /Task/);
    candidate = 'not a SHA';
    assert.equal(await probe.watch(), false);
    assert.equal(pushes.length, 0);
    candidate = sha;
    assert.equal(await probe.watch(), false);
    assert.deepEqual(events, []);
    assert.deepEqual(pushes[0], [session.id, 'build', { expectedSha: sha, expectedAppId: id,
      expectedRepoUrl: project.repo_url, expectedUserId: other.id, checkpoint: true }]);
    pushed = sha;
    assert.equal(await probe.watch(), true);
    assert.equal(await install(ctx), null);
    assert.equal(await probe.watch(), false);
    assert.equal(pushes.length, 2);
    assert.deepEqual(events, [[session.id, 'checkpoint_saved', sha]]);
    const stored = (await pool.query('SELECT plan FROM homeroom_bot_runs WHERE id=$1', [runId])).rows[0].plan;
    assert.equal(stored.checkpoint.sha, sha);
    assert.equal(stored.checkpoint.sessionId, session.id);
    assert.deepEqual(stored.mainAction, mainAction);
    const requests = await pool.query("SELECT payload FROM wf_events WHERE machine='first-build-draft'");
    assert.deepEqual(requests.rows, [{ payload: { appId: id, runId, sessionId: session.id, sha } }]);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM first_build_drafts')).rows[0].n, 1);

    // The first finished build becomes the draft only where nothing was saved.
    const { finished } = require('../src/framework2-creation/checkpoint');
    const built = 'c'.repeat(40);
    const saved = async () => (await pool.query('SELECT plan FROM homeroom_bot_runs WHERE id=$1', [runId])).rows[0].plan.checkpoint;
    let own = session;
    const land = (more = {}) => finished({ session: own, app: project, origin: ctx.origin, mainAction, sha: built, steps: ctx.steps, pool,
      measure: ctx.measure, ...more });
    events.length = 0;
    assert.equal(await land(), false, 'the agent saved one');
    assert.equal((await saved()).sha, sha);
    const another = async (withAction) => {
      own = (await pool.query(`INSERT INTO chat_sessions (app_id,user_id,branch_name,status,session_title,created_from_issue_number)
        VALUES ($1,$2,'build','active','Tasks',1) RETURNING *`, [id, other.id])).rows[0];
      const { checkpoint, mainAction: named, ...rest } = stored;
      await pool.query('UPDATE homeroom_bot_runs SET plan=$2, build_session_id=$3 WHERE id=$1',
        [runId, { ...rest, ...(withAction ? { mainAction: named } : {}) }, own.id]);
    };
    await another(true);
    for (const more of [{ sha: null }, { sha: 'not a SHA' }, { origin: { lane: 'bench', runId } }, { app: { ...project, framework: 1 } },
      { session: { ...own, branch_name: 'other' } }]) {
      assert.equal(await land(more), false);
    }
    assert.equal(await saved(), undefined);
    assert.deepEqual(events, []);
    assert.equal(await land(), true);
    assert.equal(await land({ sha: 'd'.repeat(40) }), false, 'it does not move');
    assert.deepEqual([(await saved()).sha, (await saved()).finished], [built, true]);
    const first = own.id;
    await another(false);
    assert.equal(await land({ mainAction: null }), true, 'nor does it need a main action');
    assert.deepEqual(events, [[first, 'draft_from_build', built, null, { why: 'not_saved' }],
      [own.id, 'draft_from_build', built, null, { why: 'no_main_action' }]]);
    assert.deepEqual((await pool.query("SELECT payload FROM wf_events WHERE machine='first-build-draft' ORDER BY id")).rows.slice(1)
      .map(e => e.payload), [first, own.id].map(sessionId => ({ appId: id, runId, sessionId, sha: built })));
    assert.equal((await pool.query('SELECT 1 FROM first_build_drafts WHERE sha=$1 AND preparation_requested_at IS NOT NULL', [built])).rowCount, 2);
  });

  await t.test('measured first builds retain separate retries and revisions until objection', async (t) => {
    const journey = require('../src/framework2-creation/journey');
    const { VARIANT } = require('../src/framework2-creation/eligibility');
    const report = require('../src/services/run-report');
    const leftOut = require('../src/services/journey-left-out');
    const creator = await user('measured_maker');
    const { id } = await app('measured', creator);
    const project = (await pool.query("UPDATE apps SET framework=2, tables_starter='react-vite' WHERE id=$1 RETURNING *", [id])).rows[0];
    const count = async () => (await pool.query("SELECT id FROM events WHERE app_id=$1 AND event_type='tables_creation'", [id])).rowCount;
    const begin = () => journey.begin(pool, project, creator, new Date(), 'bogus');
    await begin();
    assert.equal(await count(), 0);
    await pool.query(`INSERT INTO homeroom_bot_first_versions (app_id,user_id,brief,bot_builds,status,issue_number,creation_variant)
      VALUES ($1,$2,'sensitive',TRUE,'filed',1,$3)`, [id, creator.id, VARIANT]);
    await Promise.all([begin(), begin()]);
    assert.equal(await count(), 1);
    const runId = await run(id, 1);
    const observe = await journey.forRun(pool, id, runId);
    const retry = await journey.forRun(pool, id, runId);
    const sessions = (await pool.query(`INSERT INTO chat_sessions (app_id,user_id,branch_name,status,session_title)
      VALUES ($1,$2,'build1','active','x'),($1,$2,'build2','active','y') RETURNING id`, [id, creator.id])).rows;
    const [first, second] = sessions.map(s => s.id);
    await Promise.all([observe(first, 'allocated'), retry(first, 'allocated'), observe(second, 'allocated')]);
    assert.equal(await count(), 3);
    const accessConflict = { stage: 'generated', source: 'markdown', reason: 'ownership' };
    await observe(first, 'failed', null, null, { ...accessConflict, raw: 'sensitive' });
    const failure = await pool.query(`SELECT metadata FROM events WHERE app_id=$1 AND event_type='tables_creation'
      AND metadata->>'kind' = 'failed'`, [id]);
    assert.deepEqual(failure.rows[0].metadata.accessConflict, accessConflict);
    assert.doesNotMatch(JSON.stringify(failure.rows), /sensitive/);
    const sha = 'a'.repeat(40);
    const turn = crypto.randomUUID();
    await observe(second, 'starter_ready', null, turn);
    await observe(second, 'starter_ready', null, crypto.randomUUID());
    await observe(second, 'revision_pushed', sha);
    await observe(second, 'draft_from_build', sha, null, { why: 'not_saved', raw: 'sensitive' });
    await journey.draftFailed(pool, { appId: id, runId, sessionId: second, sha }, 'check_opening');
    await journey.draftFailed(pool, { appId: id, runId, sessionId: first, sha }, 'Sensitive words');
    const capture = {
      id: crypto.randomUUID(), index: 0, purpose: 'initial', outcome: 'captured',
      start: '2026-12-14T10:00:00.000Z', end: '2026-12-14T10:00:02.500Z', workerMs: 1900,
      shots: ['sensitive'], error: 'sensitive',
    };
    const record = (fn, session, timing) => fn(session, 'review_capture', sha, null, timing);
    await record(observe, second, { ...capture, outcome: 'reused', purpose: 'final' });
    await record(observe, second, capture);
    await record(retry, second, capture);
    await record(observe, first, capture);
    await record(observe, second, { ...capture, id: crypto.randomUUID(), index: 1, purpose: 'repeat',
      outcome: 'failed', start: null, workerMs: -1, recovery: 'resumed' });
    await record(observe, second, { ...capture, id: 'sensitive' });
    const stored = await pool.query(`SELECT metadata FROM events WHERE app_id=$1 AND event_type='tables_creation'
      AND metadata->>'kind' = 'review_capture'`, [id]);
    assert.equal(stored.rows.length, 4);
    assert.doesNotMatch(JSON.stringify(stored.rows), /sensitive/);
    await pool.query(`INSERT INTO wf_work(machine,key,kind,work_key,input,status,result,settled_at)
      VALUES ('preview','session:'||$1::text,'checks.run','run-1-2',$2,'settled',$3,NOW())`,
    [second, { head: sha, payload: 'sensitive' }, { value: { state: 'passing' } }]);
    const { journey: result } = await report.build(pool, { appId: id });
    assert.equal(result.events.find(e => e.kind === 'failed').sessionId, first);
    assert.deepEqual(result.events.find(e => e.kind === 'failed').accessConflict, accessConflict);
    assert.equal(result.events.filter(e => e.kind === 'starter_ready').length, 2);
    const drafted = kind => result.events.filter(e => e.kind === kind).map(e => [e.sessionId, e.revision, e.why]);
    assert.deepEqual(drafted('draft_from_build'), [[second, sha, 'not_saved']]);
    assert.deepEqual(drafted('draft_failed'), [[second, sha, 'check_opening'], [first, sha, null]]);
    const captures = result.events.filter(e => e.kind === 'review_capture');
    assert.equal(captures.length, 3);
    const initial = captures.find(e => e.sessionId === second && e.captureIndex === 0);
    assert.equal(initial.revision, sha);
    assert.equal(initial.runId, Number(runId));
    assert.equal(initial.elapsedMs, 2500);
    assert.equal(initial.workerMs, 1900);
    assert.equal(initial.at, capture.end);
    const failed = captures.find(e => e.captureIndex === 1);
    assert.equal(failed.elapsedMs, null);
    assert.equal(failed.workerMs, null);
    assert.equal(failed.recovery, 'resumed');
    const reused = result.events.find(e => e.kind === 'review_capture_reused');
    assert.equal(reused.elapsedMs, null);
    assert.equal(reused.workerMs, null);
    const checks = result.events.find(e => e.kind === 'checks_settled');
    assert.equal(checks.revision, sha);
    assert.equal(checks.sessionId, second);
    assert.equal(checks.result, 'passing');
    assert.ok(!JSON.stringify(result).includes('sensitive'));
    await t.test('preview observations bind creator, release, visit and authenticated table outcome', async (t) => {
      const preview = require('../src/framework2-creation/preview-journey');
      const old = process.env.EDGE_JWT_SECRET;
      process.env.EDGE_JWT_SECRET = crypto.randomUUID();
      t.after(() => { if (old) process.env.EDGE_JWT_SECRET = old; else delete process.env.EDGE_JWT_SECRET; });
      const host = require('../src/services/caddy').stagingHostname(project.slug, 's' + second);
      const url = 'https://' + host;
      const hash = 'a'.repeat(64);
      await pool.query("INSERT INTO frontend_lists (app_id, sha256, files) VALUES ($1, $2, '{}')", [id, hash]);
      await pool.query(`INSERT INTO releases (app_id, seq, commit_sha, frontend_hash, declarations_hash, api_version, oldest_api_version)
        VALUES ($1, 9, $2, $3, $3, 1, 1)`, [id, sha, hash]);
      const twin = { release: 9, framework: 2, commit: sha, url, host,
        db: 'app_measured_staging_s' + second + '_abcdef_w', since: new Date().toISOString() };
      await pool.query('UPDATE homeroom_bot_runs SET build_session_id=$2 WHERE id=$1', [runId, second]);
      const s = (await pool.query(`UPDATE chat_sessions SET staging_commit_sha=$2, checks_commit_sha=$2,
        staging_url=$3, staging_runtime_kind='wasm', release_seq=9, wasm_twin=$4, shared_at='2026-12-12T10:00:00.123456Z'
        WHERE id=$1 RETURNING *`, [second, sha, url, twin])).rows[0];
      const req = { user: creator, headers: { 'sec-fetch-site': 'same-origin' } };
      const ready = async () => ({ status: 'ready' });
      for (const excluded of [{ user: other }, { query: { demo: '1' } }, { headers: {} },
        { headers: { ...req.headers, authorization: 'Bearer worker' } }]) {
        const result = await ready();
        await preview.prepare(pool, { ...req, ...excluded }, s, result);
        assert.equal(result.observation, undefined);
      }
      const send = (kind, extra = {}, allowed = true) => preview.observe(pool, {
        ...req, body: { kind, sha, at: new Date().toISOString(), ...extra },
      }, s, allowed, ready);
      await pool.query("UPDATE chat_sessions SET check_state='pending' WHERE id=$1", [second]);
      const hub = require('../src/framework2-creation/hub-preview');
      const { mayOpenPreview } = require('../src/routes/sessions').previewAccess(pool, {});
      const check = (viewer, expected, inspectPreview = ready, session = second) =>
        hub.inspect(pool, viewer, { mayOpenPreview, inspectPreview }, project.slug, session, expected);
      const ref = { sha, release: 9 };
      const state = (viewerId, hub) => dm.firstVersionState(pool, id, {
        viewerId, hub, workState: { forItems: async () => [{ stage: 'checking' }] },
      });
      assert.equal((await state(creator.id, true)).previewSession, second);
      assert.equal((await state(other.id, true)).previewSession, undefined);
      assert.equal((await state(creator.id, false)).previewSession, undefined);
      assert.equal(await check(req, ref), null, 'creator without membership');
      await pool.query('INSERT INTO app_collaborators (app_id,user_id) VALUES ($1,$2)', [id,creator.id]);
      assert.equal(await check({ ...req, user: other }, ref), null);
      assert.equal(await check(req, ref, ready, first), null);
      assert.equal(await check(req, { ...ref, release: 8 }), null);
      assert.equal(await check(req, { ...ref, sha: 'b'.repeat(40) }), null);
      assert.equal(await check(req, ref, async () => ({ status: 'missing' })), null);
      assert.deepEqual((await check(req, ref))?.ref, { sessionId: second, ...ref });
      assert.equal(await check(req, ref, async () => {
        await pool.query("UPDATE chat_sessions SET check_state='passing' WHERE id=$1", [second]);
        return ready();
      }), null);
      await pool.query("UPDATE chat_sessions SET check_state='pending' WHERE id=$1", [second]);
      assert.equal(await check(req, ref, async () => {
        await pool.query('DELETE FROM app_collaborators WHERE app_id=$1 AND user_id=$2', [id, creator.id]);
        return ready();
      }), null, 'revoked during inspection');
      await pool.query('INSERT INTO app_collaborators (app_id,user_id) VALUES ($1,$2)', [id, creator.id]);
      await pool.query('UPDATE chat_sessions SET user_id=$2, shared_at=NULL WHERE id=$1', [second, other.id]);
      assert.equal(await check(req, ref), null, 'unshared session belonging to someone else');
      await pool.query('UPDATE chat_sessions SET shared_at=NOW() WHERE id=$1', [second]);
      const newer = await run(id, 1);
      assert.equal(await check(req, ref), null, 'a retry has superseded this session');
      await pool.query('DELETE FROM homeroom_bot_runs WHERE id=$1', [newer]);
      const clock = require('../src/framework2-creation/draft-clock');
      const input = { sessionId: second, appId: id, head: sha };
      const work = async () => {
        const { rows: [w] } = await pool.query(`INSERT INTO wf_work(machine,key,kind,work_key,input,status,claim_id,lease_until)
          VALUES ('preview','session:'||$1::text,'checks.run',$2,$3,'running',gen_random_uuid(),NOW()+interval '1 minute')
          RETURNING id`, [second, crypto.randomUUID(), input]);
        return { workId: w.id, input, signal: new AbortController().signal };
      };
      const db = t.mock.method(require('../src/services/db-manager'), 'databaseExists', async name => name === twin.db);
      const current = (await pool.query('SELECT * FROM chat_sessions WHERE id=$1', [second])).rows[0];
      let probes = 0;
      const get = async () => { probes++; return true; };
      const ctx = await work();
      await clock.measure(pool, { ...project, framework: 1 }, current, ctx, get);
      await clock.measure(pool, project, { ...current, staging_url: 'https://other.invalid' }, ctx, get);
      assert.equal(probes, 0);
      await clock.measure(pool, project, current, ctx, async () => {
        await pool.query("UPDATE chat_sessions SET check_state='passing' WHERE id=$1", [second]);
        return true;
      });
      const missed = (await report.build(pool, { appId: id })).journey;
      assert.ok(missed.draftWindows[0]?.missedAt);
      assert.equal(missed.draftWindows[0].servableAt, null);
      await pool.query("UPDATE chat_sessions SET check_state='pending' WHERE id=$1", [second]);
      const revoked = await work();
      await clock.measure(pool, project, current, revoked, async () => {
        await pool.query('DELETE FROM app_collaborators WHERE app_id=$1 AND user_id=$2', [id, creator.id]);
        return true;
      });
      const afterRevoke = (await report.build(pool, { appId: id })).journey;
      assert.ok(afterRevoke.draftWindows.every(w => w.missedAt && !w.servableAt));
      await pool.query('INSERT INTO app_collaborators (app_id,user_id) VALUES ($1,$2)', [id, creator.id]);
      const retry = await work();
      const interrupted = new AbortController();
      await clock.measure(pool, project, current, { ...retry, signal: interrupted.signal }, async () => {
        interrupted.abort();
        return true;
      });
      await clock.measure(pool, project, current, retry, get);
      await clock.measure(pool, project, current, retry, get);
      db.mock.restore();
      assert.equal(probes, 1);
      const beforeBrowser = (await report.build(pool, { appId: id })).journey;
      assert.equal(beforeBrowser.events.filter(e => e.kind === 'draft_servable').length, 1);
      const verified = beforeBrowser.draftWindows.filter(w => w.servableAt);
      assert.equal(verified.length, 1);
      assert.equal(verified[0].checkId, retry.workId);
      assert.ok(Number.isFinite(verified[0].verificationMs));
      assert.equal(verified[0].readyObservedAt, null);
      const discovery = await check(req, null);
      assert.ok(discovery);
      assert.equal(discovery.result.observation, undefined);
      await send('hub_visible', { release: 8 });
      await send('hub_visible', { release: 9 });
      const discoveryReport = (await report.build(pool, { appId: id })).journey;
      assert.equal(discoveryReport.previewVisits.length, 0);
      const visible = discoveryReport.events.filter(e => e.kind === 'hub_visible');
      assert.equal(visible.length, 1);
      assert.ok(Number.isFinite(visible[0].readyToVisibleMs));
      await pool.query('UPDATE chat_sessions SET user_id=$2, shared_at=$3 WHERE id=$1', [second, creator.id, s.shared_at]);
      await send('workshop_visible');
      await preview.prepare(pool, req, s, { status: 'missing' });
      const answer = await ready();
      await preview.prepare(pool, req, s, answer);
      const obs = answer.observation;
      assert.equal(obs.sha, sha);
      await send('preview_opened', { ...obs, surface: 'hub' });
      await send('preview_painted', { ...obs, sha: 'c'.repeat(40) });
      await send('preview_painted', { ...obs, release: 10 });
      const [ok, denied] = preview.writeReceipts(obs.visit, creator.id, second, 9).split('.');
      assert.equal(preview.writeReceipts(obs.visit, creator.id, second, 8), null);
      assert.equal(preview.writeReceipts(obs.visit, other.id, second, 9), null);
      await send('table_write_ok', { ...obs, proof: denied });
      await send('table_write_failed', { ...obs, proof: denied });
      const visits = async () => (await report.build(pool, { appId: id })).journey.previewVisits;
      const [before] = await visits();
      assert.equal(before.surface, 'hub');
      assert.ok(before.hubVisibleAt);
      assert.ok(before.openedAt && before.writeFailedAt);
      assert.equal(before.workshopVisibleAt, null, 'the open came from the Hub');
      assert.equal(before.paintedAt, null);
      assert.equal(before.writeConfirmedAt, null);
      await send('preview_painted', obs);
      await send('table_write_ok', { ...obs, proof: ok, contents: 'sensitive' });
      await send('table_write_ok', { ...obs, proof: ok });
      const next = await ready();
      await preview.prepare(pool, req, s, next);
      assert.equal((await visits()).length, 1, 'another readiness check is not a visit');
      await send('preview_opened', { ...next.observation, surface: 'workshop' });
      await send('preview_failed', next.observation);
      await send('table_write_ok', { ...next.observation, proof: ok }, false);
      const { journey: measured } = await report.build(pool, { appId: id });
      const [success, failed] = measured.previewVisits;
      assert.ok(success.paintedAt && success.writeConfirmedAt);
      assert.equal(success.creatorFlowCompletedAt, null);
      assert.ok(failed.failedAt && failed.revokedAt);
      assert.ok(failed.workshopVisibleAt);
      assert.equal(failed.hubVisibleAt, null);
      assert.equal(failed.surface, 'workshop');
      const repeat = await ready();
      await preview.prepare(pool, req, s, repeat);
      await send('preview_opened', { ...repeat.observation, surface: 'workshop' });
      assert.equal((await visits())[2].visibleToOpenMs, null, 'do not reuse the visibility on a later visit');
      assert.equal(failed.writeConfirmedAt, null);
      assert.ok(measured.events.some(e => e.kind === 'preview_unavailable'));
      assert.equal(measured.events.filter(e => e.kind === 'table_write_ok').length, 1);
      for (const secret of [ok, obs.visit, 'sensitive', url]) assert.ok(!JSON.stringify(measured).includes(secret));
    });
    const vite = require('../src/framework2-creation/vite-builds');
    const job = (stage, revision = sha, session = second) => vite.job(pool, id, session, stage, revision);
    const line = (ms, outcome = 'passed') => `__HR_VITE__ ${crypto.randomUUID()} ${outcome} ${ms} ${'b'.repeat(64)}`;
    const previewBuild = await job('preview');
    await (await job('draft'))(line(97));
    assert.equal(await job('preview', sha, first), null);
    assert.equal(await job('release'), null);
    const firstLine = line(123);
    await previewBuild('sensitive\n' + firstLine);
    await (await job('preview'))(firstLine); // replay of the same job
    await previewBuild(line(10, 'failed'));
    await previewBuild(firstLine + '\n' + line(500)); // ambiguous
    await previewBuild('sensitive');
    await (await job('preview', 'b'.repeat(40)))(line(50));
    await (await vite.testJob(pool, id, second, sha))(line(60));
    await observe(second, 'vite_build', null, turn, { ...vite.parse(line(80), 'fix_test'), extra: 'sensitive' });
    await observe(second, 'vite_build', null, turn, { ...vite.parse(line(80), 'fix_test'), inputs: 'sensitive' });
    const merge = 'c'.repeat(40);
    await pool.query("UPDATE chat_sessions SET status='merged',merge_commit_sha=$2 WHERE id=$1", [second, merge]);
    assert.equal(await job('preview'), null);
    assert.equal(await job('release', sha), null);
    await (await job('release', merge, null))(Buffer.from(line(42)));
    await (await vite.testJob(pool, id, 'main-' + id, merge))(line(7));
    const measured = (await report.build(pool, { appId: id })).journey;
    const builds = measured.events.filter(e => e.kind === 'vite_build');
    assert.equal(builds.length, 8);
    assert.ok(builds.every(e => e.sessionId === second && e.inputs === 'b'.repeat(64)));
    assert.equal(builds.find(e => e.stage === 'fix_test').revision, null);
    assert.equal(measured.viteBuilds.length, 7);
    assert.equal(measured.viteBuilds.find(g => g.stage === 'draft').durationMs, 97);
    assert.deepEqual(measured.viteBuilds.find(g => g.stage === 'preview' && g.revision === sha), {
      stage: 'preview', revision: sha, inputs: 'b'.repeat(64), count: 2, failed: 1, durationMs: 133,
    });
    assert.doesNotMatch(JSON.stringify(measured), /sensitive/);
    // An in-flight writer holds its receipt until commit. Erasure must
    // include it and prevent a previously constructed callback writing later.
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      const pending = await journey.forRun(writer, id, runId);
      await pending(second, 'worker_ready');
      const objection = leftOut.add(pool, { userId: creator.id, reason: 'objected' });
      await writer.query('COMMIT');
      await objection;
      await previewBuild(line(25));
      assert.equal(await job('release', merge), null);
      await observe(second, 'proposed', sha);
      await record(observe, second, { ...capture, id: crypto.randomUUID() });
    } finally { writer.release(); }
    assert.equal(await count(), 0);
    await leftOut.remove(pool, creator.id);
    await begin();
    await Promise.all([retry(first, 'worker_ready'), retry(second, 'worker_ready')]);
    const again = await journey.forRun(pool, id, runId);
    await Promise.all([again(first, 'allocated'), again(second, 'allocated')]);
    assert.equal(await count(), 3);
    await pool.query('DELETE FROM chat_sessions WHERE app_id = $1', [id]);
    await leftOut.add(pool, { userId: creator.id, reason: 'objected' });
    await begin();
    assert.equal(await count(), 0);
    assert.equal(await journey.forRun(pool, id, runId), null);
    assert.equal((await report.build(pool, { appId: id })).journey, undefined);
  });
});
