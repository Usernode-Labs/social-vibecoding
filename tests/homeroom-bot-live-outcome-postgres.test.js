'use strict';

// A live build always records what became of it, against the FULL
// PostgreSQL schema.
//
// Run 613 (recipebot #48, 2026-10-01): a live build had its session
// (build_session_id 5658), the session ended archived with no commits, and
// the run had no build_ok and no build_error, with nothing said on the
// issue. A redeploy had interrupted the build before it committed anything;
// the restart recovery of the time sent the issue back to be triaged again
// and recorded nothing on the run, and the wake it sent started a refresh
// that read the issue as unchanged since that same run and deleted the
// row the bot had queued for itself before any pass took it. So the issue
// was never looked at again. Builds outlive a restart now (durable builds
// on the workflow kernel: services/build-runs.js), and nothing sends one
// back.
//
// Pinned here, through the real planner:
//   - a row the bot queued for itself survives the refresh while its issue
//     is open and nobody else's;
//   - a build that kept its plan is built from it without being planned
//     again;
//   - a run is built once, and a request is not read again or built twice
//     while its build waits or runs.
//
// The queue is the bot-request machine's projection: a runtime of that
// machine alone (its work faked; the lane is not run, so nothing is granted
// and every request waits where it is put) applies what the refresh, a
// merge and an ask append. Rows an older release wrote are adopted by their
// machines first, as at boot.
//
// Like the repository's other postgres tests it skips when no database is
// reachable, unless TEST_DATABASE_URL insists on one.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const bot = require('../src/services/homeroom-bot');
const live = require('../src/services/homeroom-bot-live');
const rules = require('../src/workflow/rules/bot-loop.ts');
const platform = require('../src/workflow/platform.ts');
const { createRuntime } = require('../src/workflow/kernel/index.ts');
const requestMachine = require('../src/workflow/bot-request/machine.ts');
const { TURN_STOP } = require('../src/workflow/rules/turn-stop.ts');

function botLoop(pool) {
  const kinds = [...Object.values(requestMachine.WORK), TURN_STOP];
  const services = Object.fromEntries(kinds.map((k) => [k, {
    maxAttempts: 1, backoffMs: () => 0, leaseMs: 600, concurrency: 4, async run() { return { outcome: 'done' }; },
  }]));
  return createRuntime({ pool, pollMs: 50, publish: async () => {}, services, machines: [requestMachine.botRequest({ staging: false })] });
}

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

// What the issue looked like when run 613 read it: nothing on it since.
const SEEN = '2026-09-30T16:43:12Z';

test('a live build always records its outcome, against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `hbot_live_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  const real = {
    post: live.post, advanceSeen: live.advanceSeen, mentionTargets: live.mentionTargets,
    buildAndPropose: live.buildAndPropose, botUsernameOf: live.botUsernameOf,
  };
  t.after(async () => {
    Object.assign(live, real);
    bot._resetForTests();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

  const setting = (key, value) => pool.query(
    `INSERT INTO platform_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value],
  );
  // The bot acts on every app but a paused one: the quiet app is paused.
  await setting('homeroom_bot_mode', 'shadow');
  await setting('homeroom_bot_paused_apps', JSON.stringify(['quiet-app']));
  const { rows: [botUser] } = await pool.query(
    `INSERT INTO users (username, password, is_synthetic) VALUES ('homeroom_bot', 'x', TRUE) RETURNING id, username`,
  );
  const app = async (slug) => (await pool.query(
    `INSERT INTO apps (name, slug, status, repo_url) VALUES ($1, $1, 'running', $2) RETURNING id, slug, name, repo_url`,
    [slug, `https://github.com/usernode-bot/${slug}`],
  )).rows[0];
  const recipebot = await app('recipebot');
  const quiet = await app('quiet-app'); // paused, so not live

  const rt = botLoop(pool);
  t.after(() => rt.stop());
  let rk = 0;
  const tell = async (appId, n, type, payload, source = { kind: 'system', name: 'test' }) => {
    await rt.append(requestMachine.MACHINE, rules.requestKey(appId, n), { type, payload: { appId, issueNumber: n, ...payload } },
      { requestKey: `t:${++rk}`, source });
    await rt.drain();
  };
  // Queue rows with their requests' instances, as the machine leaves them
  // (a started row: a read under way).
  const put = async (rows) => {
    for (const [n, priority, reason, started = false] of rows) {
      await pool.query(
        `INSERT INTO homeroom_bot_queue (app_id, issue_number, priority, reason, started_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN NOW() END)`, [recipebot.id, n, priority, reason, started]);
    }
    await require('./lib/bot-request-fixture').seedRequests(pool, { appId: recipebot.id });
  };
  // Every request forgotten (no wf_settings guard here, so by hand).
  const resetQueue = async () => {
    const cl = await pool.connect();
    try {
      await cl.query(`BEGIN; SET LOCAL app.wf_writer = 'transition'`);
      await cl.query('DELETE FROM wf_instances WHERE machine = $1', [requestMachine.MACHINE]);
      await cl.query('DELETE FROM wf_events WHERE machine = $1', [requestMachine.MACHINE]);
      await cl.query('DELETE FROM wf_receipts WHERE machine = $1', [requestMachine.MACHINE]);
      await cl.query('DELETE FROM wf_work WHERE machine = $1', [requestMachine.MACHINE]);
      await cl.query('DELETE FROM homeroom_bot_queue');
      await cl.query('COMMIT');
    } finally { cl.release(); }
  };
  const refresh = async (appRow, opts) => {
    const out = await bot.refreshApp(pool, appRow, opts);
    await rt.drain();
    return out;
  };
  // What the lane would grant on recipebot now.
  const readable = async () => (await pool.query(rules.READ_CANDIDATES_SQL, [botUser.id, ['quiet-app']])).rows
    .filter((c) => Number(c.app_id) === Number(recipebot.id)).map((c) => Number(c.issue_number));
  const buildable = async (paused = ['quiet-app']) => (await pool.query(rules.BUILD_CANDIDATES_SQL, [paused])).rows;
  const runOf = async (id) => (await pool.query('SELECT * FROM homeroom_bot_runs WHERE id = $1', [id])).rows[0];

  const session = async (appRow, { status = 'active', activeTurn = null } = {}) => (await pool.query(
    `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, is_headless, linked_issues, active_turn)
     VALUES ($1, $2, $3, $4, FALSE, '{}', $5) RETURNING id`,
    [appRow.id, botUser.id, `dev/homeroom_bot-${crypto.randomBytes(3).toString('hex')}`, status,
      activeTurn ? JSON.stringify(activeTurn) : null],
  )).rows[0].id;
  const liveRun = async (appRow, issue, sessionId, { ago = 3 * 3600 } = {}) => (await pool.query(
    `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, thread_seen_at,
                                    build_session_id, created_at)
     VALUES ($1, $2, 'live', 'ready', 'build it', $3, $4, NOW() - make_interval(secs => $5))
     RETURNING id`,
    [appRow.id, issue, SEEN, sessionId, ago],
  )).rows[0].id;
  const runRow = async (id) => (await pool.query(
    'SELECT build_ok, build_error, proposal_session_id FROM homeroom_bot_runs WHERE id = $1', [id],
  )).rows[0];
  const statusOf = async (id) => (await pool.query('SELECT status FROM chat_sessions WHERE id = $1', [id])).rows[0].status;
  const queueRows = async () => (await pool.query(
    'SELECT issue_number, reason FROM homeroom_bot_queue WHERE app_id = $1 ORDER BY issue_number', [recipebot.id],
  )).rows;

  const issues = (numbers) => ({
    async fetchPublicIssues() {
      return { issues: numbers.map((n) => ({ number: n, state: 'open', createdAt: SEEN, updatedAt: SEEN })) };
    },
  });
  const noSpend = { managedOpenRouter: { async usesIncludedKey() { return false; } }, limits: {} };

  await t.test('a row the bot queued for itself survives the refresh while its issue is open and nobody else\'s', async () => {
    bot._resetForTests();
    // #48's run read it at SEEN, and its build is over.
    const runId = await liveRun(recipebot, 48, await session(recipebot, { status: 'archived' }), { ago: 600 });
    await pool.query(
      `UPDATE homeroom_bot_runs SET build_ok = FALSE, build_error = 'the build produced no change to propose' WHERE id = $1`, [runId],
    );
    await liveRun(recipebot, 49, null, { ago: 600 });
    const capRoom = { proposals_per_app: 5, proposals_total: 5 };
    // The refresh reads #48 as unchanged since its run. Run 613's deleted
    // the bot's own row here, and the issue was never looked at. A
    // refresh's own row for an unchanged issue (#49) still goes.
    for (const reason of bot.SELF_QUEUED_REASONS) {
      await resetQueue();
      await put([[48, 1, reason], [49, 2, 'changed']]);
      const out = await refresh(recipebot, { github: issues([48, 49]), bot: botUser, capRoom });
      assert.equal(out.removed, 2, `${reason}: both are told they are not owed, as unchanged and nobody else's`);
      assert.deepEqual(await queueRows(), [{ issue_number: 48, reason }],
        `${reason}: the row is kept, reason and all, so the next look does not say "looking" twice`);
    }
    // #6859: the loop leaves the last of the bot's own reasons on the row;
    // this part reads a look started over by a person's message, so its row
    // is put back as that (the loop's last reason is not it).
    const own = bot.READ_AGAIN_REASON;
    await resetQueue();
    await put([[48, 1, own]]);

    // Activity on the issue keeps the reason too.
    await pool.query('UPDATE homeroom_bot_runs SET thread_seen_at = $2 WHERE id = $1', [runId, '2026-09-01T00:00:00Z']);
    await refresh(recipebot, { github: issues([48]), bot: botUser, capRoom: { proposals_per_app: 5 } });
    assert.deepEqual(await queueRows(), [{ issue_number: 48, reason: own }]);

    // Somebody else's (a person claimed it) or closed: it goes.
    const { rows: [ada] } = await pool.query(`INSERT INTO users (username, password) VALUES ('ada', 'x') RETURNING id`);
    await pool.query(
      'INSERT INTO issue_claims (app_id, github_issue_number, user_id) VALUES ($1, 48, $2)', [recipebot.id, ada.id],
    );
    await refresh(recipebot, { github: issues([48]), bot: botUser });
    assert.deepEqual(await queueRows(), [], 'the bot never competes with a person who started');
    await pool.query('DELETE FROM issue_claims');
    await tell(recipebot.id, 48, 'Owed', { reason: own, priority: 1 });
    assert.deepEqual(await queueRows(), [{ issue_number: 48, reason: own }]);
    await refresh(recipebot, { github: issues([]), bot: botUser });
    assert.deepEqual(await queueRows(), [], 'a closed issue is not triaged again');
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  await t.test('a ready verdict waits on its run for a build slot on its project', async () => {
    await resetQueue();
    const waiting = async (appRow, issue) => (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, thread_seen_at)
       VALUES ($1, $2, 'live', 'ready', 'build it', $3) RETURNING id`,
      [appRow.id, issue, SEEN],
    )).rows[0].id;
    // Outside a look, its request owes the build at once (bot-request
    // BuildOwed), and waits for a build slot.
    const first = await waiting(recipebot, 80);
    await bot.queueLiveBuild(pool, { runId: first, appId: recipebot.id });
    await rt.drain();
    const second = await waiting(recipebot, 81);
    await bot.queueLiveBuild(pool, { runId: second, appId: recipebot.id });
    const quietRun = await waiting(quiet, 82);
    await bot.queueLiveBuild(pool, { runId: quietRun, appId: quiet.id });
    await rt.drain();
    assert.ok((await runOf(first)).live_build_waiting_at, 'its run says it waits');
    const candidates = await buildable();
    assert.deepEqual(candidates.map((c) => Number(c.run_id)), [first, second], 'oldest first, only where the bot acts');
    assert.ok(!candidates.some((c) => Number(c.run_id) === quietRun));
    assert.deepEqual(rules.pickLiveBuilds(candidates, { slots: 6, perPerson: 2, perProject: 2 }).map((p) => Number(p.run_id)), [first, second],
      'two builds on one project at once, under its builds-per-project number');
    const building = [0, 1].map((i) => ({ kind: 'build', appId: recipebot.id, person: `u${900 + i}` }));
    assert.deepEqual(rules.pickLiveBuilds(candidates, { slots: 6, perPerson: 2, perProject: 3, inUse: building }).map((p) => Number(p.run_id)), [first],
      'and only up to it, counting the builds already under way');
    assert.deepEqual(await buildable(['quiet-app', 'recipebot']), [], 'a paused project builds nothing');
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
  });

  // Plant Pal #1 and #3 (2026-10-03): while a request's build ran, its spec
  // comment moved the issue's updated_at past what the run had recorded as
  // seen. The refresh queued it, the read lane read it again and found it
  // ready, and that second verdict was built and proposed too.
  await t.test('a request is not read again while its build waits or runs, and is never built twice', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
    // The spec comment, after the run's seen marker (SEEN).
    const spec = (numbers) => ({
      async fetchPublicIssues() {
        return { issues: numbers.map((n) => ({ number: n, state: 'open', createdAt: SEEN, updatedAt: '2026-10-03T16:46:40Z' })) };
      },
    });
    const capRoom = { proposals_per_app: 5, proposals_total: 5 };

    // Waiting its turn.
    const run = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, thread_seen_at, live_build_waiting_at)
       VALUES ($1, 90, 'live', 'ready', 'build it', $2, NOW()) RETURNING id, created_at`,
      [recipebot.id, SEEN],
    )).rows[0];
    // Its request owes the build (its look's end said so).
    await tell(recipebot.id, 90, 'BuildOwed', { runId: run.id });
    let out = await refresh(recipebot, { github: spec([90]), bot: botUser, capRoom });
    assert.equal(out.queued, 0, 'its own build is the bot\'s work in progress');
    // Whatever else queues it (Run now, an answer in the DM) waits for the build.
    await bot.enqueueFront(pool, { appId: recipebot.id, issueNumber: 90, reason: 'dm_answer', db: pool });
    await rt.drain();
    assert.deepEqual(await readable(), []);

    // Under way: its session linked, the wait cleared in the same update.
    const building = await session(recipebot);
    await pool.query('UPDATE homeroom_bot_runs SET build_session_id = $2, live_build_waiting_at = NULL WHERE id = $1', [run.id, building]);
    out = await refresh(recipebot, { github: spec([90]), bot: botUser, capRoom });
    assert.equal(out.queued, 0);
    assert.deepEqual(await readable(), []);
    assert.deepEqual(await queueRows(), [{ issue_number: 90, reason: 'dm_answer' }], 'the answer waits for the build');

    // A second verdict that waited anyway (one recorded before this fix) is
    // not built once the first is up for a vote ...
    const second = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, live_build_waiting_at)
       VALUES ($1, 90, 'live', 'ready', 'build it', NOW()) RETURNING id, issue_number, build_note, created_at`,
      [recipebot.id],
    )).rows[0];
    await pool.query(
      `UPDATE chat_sessions SET status = 'promoted', promoted_at = NOW(), linked_issues = '{90}' WHERE id = $1`, [building],
    );
    await pool.query('UPDATE homeroom_bot_runs SET build_ok = TRUE, proposal_session_id = $2 WHERE id = $1', [run.id, building]);
    const github = { isEnabled: () => true, async fetchPublicIssue() { return { issue: { number: 90, state: 'open' } }; } };
    const skipped = await bot.buildOne(pool, {}, { bot: botUser, app: recipebot, run: second, settings: {}, deps: { github } });
    assert.deepEqual(skipped, { ran: false, reason: 'has_proposal' });
    const recorded = await runRow(second.id);
    assert.equal(recorded.build_ok, false);
    assert.equal(recorded.build_error, `skipped: the request already has a proposal (${building})`);

    // ... nor once that proposal merged after it.
    await pool.query(`UPDATE chat_sessions SET status = 'merged', merged_at = NOW(), live_at = NOW() WHERE id = $1`, [building]);
    const third = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, live_build_waiting_at, created_at)
       VALUES ($1, 90, 'live', 'ready', 'build it', NOW(), NOW() - INTERVAL '5 minutes') RETURNING id`,
      [recipebot.id],
    )).rows[0];
    // As its build's start reads it (startBuild): with when its verdict was recorded.
    const pick = await runOf(third.id);
    assert.ok(pick.created_at instanceof Date);
    assert.deepEqual(await bot.buildOne(pool, {}, { bot: botUser, app: recipebot, run: pick, settings: {}, deps: { github } }),
      { ran: false, reason: 'has_proposal' });

    // Once nothing of it is waiting or building (bot-build told its request
    // its build ended), it is read again as usual: the answer that waited
    // first.
    await pool.query('DELETE FROM homeroom_bot_runs WHERE id = ANY($1::int[])', [[second.id, third.id]]);
    await tell(recipebot.id, 90, 'BuildEnded', { id: run.id, outcome: 'done' },
      { kind: 'message', from: { machine: 'bot-build', key: `run:${run.id}`, eventId: 1 } });
    out = await refresh(recipebot, { github: spec([90]), bot: botUser, capRoom });
    assert.equal(out.queued, 1);
    assert.deepEqual(await readable(), [90]);
    assert.deepEqual(await queueRows(), [{ issue_number: 90, reason: 'dm_answer' }]);

    // A build nothing finished, past the window the abandoned-build sweep
    // reads, holds nothing.
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
    await liveRun(recipebot, 91, await session(recipebot), { ago: 8 * 24 * 3600 });
    out = await refresh(recipebot, { github: spec([91]), bot: botUser, capRoom });
    assert.equal(out.queued, 1);
    assert.deepEqual(await readable(), [91]);
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
  });

  // WP1 (#2): both of Plant Pal's duplicates were built while the first
  // proposal went up for a vote (3 s and 28 s after it), and proposed after
  // the request's issue had closed. A build is checked again once its plan
  // is written and just before it is proposed (whyNotBuild).
  const proposalOn = async (issue, status, { user = botUser.id, mergedAgo = null } = {}) => (await pool.query(
    `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, is_headless, linked_issues, promoted_at, merged_at)
     VALUES ($1, $2, $3, $4, FALSE, $5, NOW(),
             CASE WHEN $6::int IS NULL THEN NULL ELSE NOW() - make_interval(secs => $6::int) END)
     RETURNING id`,
    [recipebot.id, user, `dev/homeroom_bot-${crypto.randomBytes(3).toString('hex')}`, status, [issue], mergedAgo],
  )).rows[0].id;
  const repo = { owner: 'usernode-bot', repo: 'recipebot' };
  const state = (s) => ({ async fetchPublicIssue(_o, _r, n) { return { issue: { number: n, state: s } }; } });

  await t.test('WP1 (#2): a build is not proposed once its request has another proposal of the bot\'s, or its issue closed', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    const building = await session(recipebot);
    const runB = await liveRun(recipebot, 95, building, { ago: 600 });
    const why = (github = state('open')) => bot.whyNotBuild(pool, {
      runId: runB, botId: botUser.id, appId: recipebot.id, issueNumber: 95, github, repo,
    });
    assert.equal(await why(), null, 'nothing answers the request yet: the build goes on');

    // Run A's proposal goes up for a vote while B builds.
    const first = await proposalOn(95, 'active');
    assert.equal(await why(), null, 'a session still being built is no answer');
    await pool.query(`UPDATE chat_sessions SET status = 'promoted' WHERE id = $1`, [first]);
    assert.equal(await why(), `skipped: the request already has a proposal (${first})`);
    await pool.query(`UPDATE chat_sessions SET status = 'merging' WHERE id = $1`, [first]);
    assert.equal(await why(), `skipped: the request already has a proposal (${first})`);
    // Merged before this verdict: an earlier change on the same issue.
    await pool.query(`UPDATE chat_sessions SET status = 'merged', merged_at = NOW() - INTERVAL '1 hour', live_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [first]);
    assert.equal(await why(), null);
    // Merged since it: the request is answered.
    await pool.query(`UPDATE chat_sessions SET merged_at = NOW() WHERE id = $1`, [first]);
    assert.equal(await why(), `skipped: the request already has a proposal (${first})`);
    // A person's proposal is not the bot's to answer for.
    await pool.query(`UPDATE chat_sessions SET status = 'archived', archived_at = NOW(), merged_at = NULL WHERE id = $1`, [first]);
    const { rows: [ada] } = await pool.query(`INSERT INTO users (username, password) VALUES ('ada95', 'x') RETURNING id`);
    await proposalOn(95, 'promoted', { user: ada.id });
    assert.equal(await why(), null);

    // The request's issue closed while it was built.
    assert.equal(await why(state('closed')), bot.CLOSED_WHILE_BUILDING);
    assert.equal(bot.CLOSED_WHILE_BUILDING, 'skipped: the request was closed before it was proposed');
    // What cannot be read never stops a build.
    assert.equal(await why({ async fetchPublicIssue() { throw new Error('rate limited'); } }), null);
    const broken = { query: () => Promise.reject(new Error('connection lost')) };
    assert.equal(await bot.whyNotBuild(broken, { runId: runB, botId: botUser.id, appId: recipebot.id, issueNumber: 95 }), null);
    // A run stopped by its request's merge says so (noteRequestMerged).
    await pool.query(`UPDATE homeroom_bot_runs SET build_ok = FALSE, build_error = 'skipped: the request already has a proposal (1)' WHERE id = $1`, [runB]);
    assert.equal(await why(), 'skipped: the request already has a proposal (1)');
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  // WP1 (#2): the safety net. Once the bot's proposal for a request merges,
  // nothing else of the bot's on that request goes on.
  await t.test('WP1 (#2): a merge stops the request\'s other builds, withdraws a duplicate proposal and empties its queue', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
    // Run A's proposal, merged; it answered #96 and #98 (and #99).
    const merged = await proposalOn(96, 'merged', { mergedAgo: 0 });
    await pool.query(`UPDATE chat_sessions SET linked_issues = '{96,98,99}' WHERE id = $1`, [merged]);
    const ranA = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_ok, proposal_session_id, build_session_id)
       VALUES ($1, 96, 'live', 'ready', TRUE, $2, $2) RETURNING id`, [recipebot.id, merged],
    )).rows[0].id;
    // A second build waiting its turn, and a third under way.
    const waiting = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, live_build_waiting_at)
       VALUES ($1, 96, 'live', 'ready', 'x', NOW()) RETURNING id`, [recipebot.id],
    )).rows[0].id;
    const runningSession = await session(recipebot);
    const running = await liveRun(recipebot, 96, runningSession, { ago: 60 });
    // A duplicate already up for a vote, a person's proposal on the same
    // request, and the bot's proposal on another request.
    const duplicate = await proposalOn(96, 'promoted');
    const { rows: [lee] } = await pool.query(`INSERT INTO users (username, password) VALUES ('lee96', 'x') RETURNING id`);
    const persons = await proposalOn(96, 'promoted', { user: lee.id });
    const elsewhere = await proposalOn(97, 'promoted');
    // Its queue: a refresh's row goes, and a look begun before the merge
    // stops with it; a person waiting on the bot (Run now, an answer) stays;
    // another request's stays.
    await put([[96, 2, 'changed'], [98, 0, 'dm_answer'], [99, 1, 'new', true], [97, 2, 'changed']]);

    const stopped = [];
    const archived = [];
    const deps = {
      // Each build under way is stopped by its machine (bot-build); each
      // request it was for hears it merged (bot-request).
      platform: {
        async stopBuilds(target, ids) { stopped.push(target, ...ids.map(Number)); return ids.length; },
        botRequestMerged: platform.botRequestMerged,
        async botRefresh() {},
      },
      sessionLifecycle: {
        async archiveSession(args) {
          archived.push(args);
          await pool.query(`UPDATE chat_sessions SET status = 'archived', archived_at = NOW() WHERE id = $1`, [args.sessionId]);
          return { archived: true };
        },
      },
    };
    const out = await bot.noteRequestMerged(pool, { id: merged }, deps);
    await rt.drain();
    assert.deepEqual(out, { skipped: 1, stopped: 1, withdrawn: 1, dequeued: 3 }, 'its three requests are told it merged');
    const skip = `skipped: the request already has a proposal (${merged})`;
    const w = await runRow(waiting);
    assert.deepEqual([w.build_ok, w.build_error], [false, skip], 'the waiting build is never started');
    const { rows: [waitRow] } = await pool.query('SELECT live_build_waiting_at FROM homeroom_bot_runs WHERE id = $1', [waiting]);
    assert.equal(waitRow.live_build_waiting_at, null);
    const r = await runRow(running);
    assert.deepEqual([r.build_ok, r.build_error], [false, skip], 'the build under way is recorded stopped first ...');
    assert.deepEqual(stopped, ['live', running], '... then its build is stopped, which frees its build slot');
    void runningSession;
    assert.equal(await bot.whyNotBuild(pool, { runId: running, botId: botUser.id, appId: recipebot.id, issueNumber: 96 }), skip,
      'and whatever that turn comes to reads as the skip, never a failure');
    // `from`: the status it was read in, so a close a newer move overtook is
    // refused (the proposal machine).
    assert.deepEqual(archived, [{ pool, sessionId: duplicate, reason: 'superseded', from: 'promoted' }],
      'the duplicate is withdrawn as the platform withdraws one: no person did it');
    assert.equal(await statusOf(persons), 'promoted', 'a person\'s proposal is theirs');
    assert.equal(await statusOf(elsewhere), 'promoted', 'another request\'s is untouched');
    assert.deepEqual((await runRow(ranA)).build_ok, true, 'the merged proposal\'s own run is as it was');
    const { rows: queue } = await pool.query(
      'SELECT issue_number, reason FROM homeroom_bot_queue WHERE app_id = $1 ORDER BY issue_number', [recipebot.id],
    );
    assert.deepEqual(queue.map((q) => [q.issue_number, q.reason]), [[97, 'changed'], [98, 'dm_answer']]);

    // Once: a second call (another Pod) finds nothing left to do; what it
    // tells the requests again is the same message, applied once.
    const again = await bot.noteRequestMerged(pool, { id: merged }, deps);
    await rt.drain();
    assert.deepEqual([again.skipped, again.stopped, again.withdrawn], [0, 0, 0]);
    const { rows: told } = await pool.query(
      `SELECT key, COUNT(*)::int AS n FROM wf_receipts WHERE machine = $1 AND request_key LIKE $2 GROUP BY key ORDER BY key`,
      [requestMachine.MACHINE, `merged:${merged}:%`]);
    assert.deepEqual(told.map((r) => r.n), [1, 1, 1], 'each request applied it once');
    // Only the bot's own merged proposals.
    await pool.query(`UPDATE chat_sessions SET status = 'merged', merged_at = NOW(), live_at = NOW() WHERE id = $1`, [persons]);
    assert.equal(await bot.noteRequestMerged(pool, { id: persons }, deps), null);
    assert.equal(await bot.noteRequestMerged(pool, { id: elsewhere }, deps), null, 'nor one not merged');
    assert.equal(await bot.noteRequestMerged({ query: () => Promise.reject(new Error('down')) }, { id: merged }, deps), null, 'never throws');
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
  });

  // The merge-followups workflow machine can run this long after the merge
  // (a crash, a retry): only what started before the merge was made
  // unneeded by it. Plans, waiting builds, duplicate proposals and queue rows
  // made since are new work, and stay.
  await t.test('a late run, bounded by the merge time, leaves work started after the merge alone', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
    const merged = await proposalOn(96, 'merged', { mergedAgo: 0 });
    await pool.query(`UPDATE chat_sessions SET linked_issues = '{96}' WHERE id = $1`, [merged]);
    const before = new Date(Date.now() - 60 * 60 * 1000);
    const old = `NOW() - interval '2 hours'`;
    const plan = async (when) => (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, awaiting_go_at, created_at)
       VALUES ($1, 96, 'live', 'ready', NOW(), ${when}) RETURNING id`, [recipebot.id])).rows[0].id;
    const waitingBuild = async (when) => (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, live_build_waiting_at, created_at)
       VALUES ($1, 96, 'live', 'ready', 'x', NOW(), ${when}) RETURNING id`, [recipebot.id])).rows[0].id;
    const oldPlan = await plan(old);
    const newPlan = await plan('NOW()');
    const oldBuild = await waitingBuild(old);
    const newBuild = await waitingBuild('NOW()');
    const oldDuplicate = await proposalOn(96, 'promoted');
    await pool.query(`UPDATE chat_sessions SET created_at = ${old} WHERE id = $1`, [oldDuplicate]);
    const newDuplicate = await proposalOn(96, 'promoted');
    await pool.query(
      `INSERT INTO homeroom_bot_queue (app_id, issue_number, priority, reason, enqueued_at)
       VALUES ($1, 96, 2, 'changed', ${old})`, [recipebot.id]);
    await require('./lib/bot-request-fixture').seedRequests(pool, { appId: recipebot.id });

    const archived = [];
    const deps = {
      before,
      dm: { async closePlanCards() {} },
      worker: { async stopTurn() {} },
      sessionLifecycle: {
        async archiveSession(args) {
          archived.push(args.sessionId);
          await pool.query(`UPDATE chat_sessions SET status = 'archived', archived_at = NOW() WHERE id = $1`, [args.sessionId]);
          return { archived: true };
        },
      },
    };
    const out = await bot.noteRequestMerged(pool, { id: merged }, deps);
    await rt.drain();
    assert.deepEqual(out, { skipped: 2, stopped: 0, withdrawn: 1, dequeued: 1 }, 'the old plan and the old waiting build');
    assert.deepEqual(await queueRows(), [], 'the row from before the merge went');
    assert.equal((await runRow(oldPlan)).build_ok, false);
    assert.equal((await runRow(newPlan)).build_ok, null, 'a plan made after the merge still waits for Build it');
    assert.equal((await runRow(oldBuild)).build_ok, false);
    assert.equal((await runRow(newBuild)).build_ok, null, 'a build queued after the merge still runs');
    assert.deepEqual(archived, [oldDuplicate]);
    assert.equal(await statusOf(newDuplicate), 'promoted', 'a proposal made after the merge is not a duplicate of it');
    // A debt owed after the merge stays (the old one went).
    await tell(recipebot.id, 96, 'Owed', { reason: 'changed', priority: 2 });
    await bot.noteRequestMerged(pool, { id: merged }, deps);
    await rt.drain();
    assert.deepEqual(await queueRows(), [{ issue_number: 96, reason: 'changed' }]);
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
  });

  // WP1 (#9): a build that carries on from its plan is not planned again
  // (#4210). A run that kept its plan (build_spec_md) is built from it.
  await t.test('a live build that kept its plan is built from it, and not planned again', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    await resetQueue();
    const PLAN = '# Undo a deleted recipe\n\n## User-facing changes\n\nAn Undo button.\n\n## Technical implementation\n\nKeep it a minute.';
    const sessionId = await session(recipebot);
    const runId = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, thread_seen_at,
                                      build_spec_md, build_cost_usd, live_build_waiting_at, created_at)
       VALUES ($1, 48, 'live', 'ready', 'build it', $2, $3, 0.42, NOW(), NOW() - INTERVAL '10 minutes') RETURNING id`,
      [recipebot.id, SEEN, PLAN],
    )).rows[0].id;
    // What the plan cost is on the run beside it. Its build's start reads
    // the run with its plan, and the build is made from it.
    const pick = await runOf(runId);
    assert.equal(pick.build_spec_md, PLAN);
    let passed;
    live.botUsernameOf = async () => 'usernode-bot';
    live.advanceSeen = async () => {};
    live.buildAndPropose = async (args) => {
      passed = args;
      await args.onSession({ id: sessionId });
      return { ok: false, skipped: 'skipped: stopped by the test', sessionId, costUsd: 0.05 };
    };
    const github = {
      isEnabled: () => true,
      async fetchPublicIssue() { return { issue: { number: 48, title: 'Undo', state: 'open' } }; },
      async fetchIssueComments() { return { comments: [] }; },
    };
    const out = await bot.buildOne(pool, {}, {
      bot: botUser, app: recipebot, run: pick, settings: {},
      deps: {
        github, dm: { async requesterOf() { return null; } }, ...noSpend, sessions: { buildHeadlessSeed: () => 'seed' },
        threadContext: { async loadIssueThread() { return { messages: [] }; } },
        worker: {}, agentTurn: {}, activeWorkers: new Set(), sessionLifecycle: {}, ws: {}, domain: 'app.test',
      },
    });
    assert.equal(out.ran, true);
    assert.equal(passed.presetSpec, PLAN, 'built from the kept plan, with no second spec turn');
    const { rows: [cost] } = await pool.query('SELECT build_cost_usd::float8 AS c FROM homeroom_bot_runs WHERE id = $1', [runId]);
    assert.ok(Math.abs(cost.c - 0.47) < 1e-9, 'the build records the plan\'s cost beside its own');
    Object.assign(live, real);
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  // One ready run is built once. Since #4544 two or three builds started
  // from one run (homestead #31 and #32, ~300 ms apart; kasirku #7), and the
  // loser paid for a plan and a build before it stopped. Linking a build's
  // session to its run is its claim on the run: the first build to link has
  // it, and any other stops before its plan, with nothing recorded.
  await t.test('one ready run, two builds at once: the first to link its session builds it, the other stops before its plan', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    const runId = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_note, thread_seen_at, live_build_waiting_at)
       VALUES ($1, 31, 'live', 'ready', 'build it', $2, NOW()) RETURNING id`, [recipebot.id, SEEN],
    )).rows[0].id;
    const pick = await runOf(runId);
    let release;
    const gate = new Promise((r) => { release = r; });
    const planned = [];
    const refused = [];
    live.botUsernameOf = async () => 'usernode-bot';
    live.advanceSeen = async () => {};
    // As buildAndPropose does: open a session, link it (the claim), and on
    // a refusal stop there (homeroom-bot-live.test.js pins that half).
    live.buildAndPropose = async (args) => {
      const sessionId = await session(recipebot);
      const why = await args.onSession({ id: sessionId });
      if (why) {
        refused.push(why);
        return { ok: false, sessionId, branchName: null, error: why, skipped: why, lostClaim: true, costUsd: null };
      }
      planned.push(sessionId);
      await gate;
      const stopped = 'skipped: stopped by the test';
      return { ok: false, skipped: stopped, error: stopped, sessionId, branchName: 'dev/homeroom_bot-first', costUsd: 0.3 };
    };
    const github = {
      isEnabled: () => true,
      async fetchPublicIssue() { return { issue: { number: 31, title: 'Chores', state: 'open' } }; },
      async fetchIssueComments() { return { comments: [] }; },
    };
    const deps = {
      github, dm: { async requesterOf() { return null; } }, ...noSpend, sessions: { buildHeadlessSeed: () => 'seed' },
      threadContext: { async loadIssueThread() { return { messages: [] }; } },
      worker: {}, agentTurn: {}, activeWorkers: new Set(), sessionLifecycle: {}, ws: {}, domain: 'app.test',
    };
    // Two passes took the same run.
    const builds = [0, 1].map(() => bot.buildOne(pool, {}, { bot: botUser, app: recipebot, run: pick, settings: {}, deps }));
    for (let i = 0; i < 200 && planned.length + refused.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(planned.length, 1, 'one plan and one build');
    assert.deepEqual(refused, [bot.LOST_CLAIM], 'the other build stopped at its link');
    release();
    const outs = await Promise.all(builds);
    assert.deepEqual(outs.map((o) => o.acted).sort(), ['lost_claim', 'skipped']);
    const { rows: [run] } = await pool.query(
      `SELECT build_session_id, build_ok, build_error, build_branch, build_cost_usd::float8 AS cost
         FROM homeroom_bot_runs WHERE id = $1`, [runId],
    );
    assert.equal(Number(run.build_session_id), planned[0], 'the run is the first build\'s');
    assert.deepEqual([run.build_ok, run.build_error, run.build_branch, run.cost],
      [false, 'skipped: stopped by the test', 'dev/homeroom_bot-first', 0.3], 'with its record, and nothing of the other\'s');
    assert.equal((await runOf(runId)).live_build_waiting_at, null, 'and it waits for no other');
    Object.assign(live, real);
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  // Run 1267: a second build of a run, which stopped once the first's
  // proposal was up for a vote, wrote "failed" and its own branch over it.
  await t.test('a build that ends after its run has another build\'s proposal leaves the run\'s record alone', async () => {
    await pool.query('DELETE FROM homeroom_bot_runs');
    const first = await proposalOn(67, 'promoted');
    const runId = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_ok, build_branch, build_session_id, proposal_session_id)
       VALUES ($1, 67, 'live', 'ready', TRUE, 'dev/first', $2, $2) RETURNING id`, [recipebot.id, first],
    )).rows[0].id;
    const record = async () => (await pool.query(
      `SELECT build_ok, build_error, build_branch, build_session_id, proposal_session_id, build_sha
         FROM homeroom_bot_runs WHERE id = $1`, [runId],
    )).rows[0];
    const before = await record();
    const second = await session(recipebot);
    await bot.recordLiveBuild(pool, runId, {
      ok: false, sessionId: second, branchName: 'dev/second', error: bot.hasProposalSkip(first), costUsd: 0.9,
    });
    assert.deepEqual(await record(), before, 'not "failed", not its branch');
    // Nor does a second proposal take the run's place.
    await bot.announceBuilt({
      pool, ws: {}, app: recipebot, bot: botUser, issueNumber: 67, runId, domain: 'app.test', say: async () => ({}),
      built: { ok: true, sessionId: second, prNumber: 9, branchName: 'dev/second' },
    });
    assert.deepEqual(await record(), before, 'its proposal is still the first');
    // The build the proposal is from still records on it.
    await bot.recordLiveBuild(pool, runId, { ok: true, sessionId: first, sha: 'b'.repeat(40) });
    assert.equal((await record()).build_sha, 'b'.repeat(40));
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  // A build under way is no proposal, but two of them are two proposals of
  // one request: of two builds of one request (two runs of it), the first
  // goes on and the second stops; never both.
  await t.test('of two builds of one request under way, the first goes on and the second stops', async () => {
    await pool.query('DELETE FROM homeroom_bot_runs');
    const first = await session(recipebot);
    const runA = await liveRun(recipebot, 32, first, { ago: 120 });
    const second = await session(recipebot, { status: 'paused' });
    const runB = await liveRun(recipebot, 32, second, { ago: 60 });
    const why = (runId) => bot.whyNotBuild(pool, { runId, botId: botUser.id, appId: recipebot.id, issueNumber: 32 });
    assert.equal(await why(runA), null, 'the first goes on');
    assert.equal(await why(runB), `skipped: the request is already being built (${first})`, 'the second stops');
    // A plan links no session of its own: it gives way to a build under way.
    const plan = (await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, live_build_waiting_at)
       VALUES ($1, 32, 'live', 'ready', NOW()) RETURNING id`, [recipebot.id],
    )).rows[0].id;
    assert.equal(await why(plan), bot.beingBuiltSkip(first));
    // Paused between its turns, it is still under way.
    await pool.query(`UPDATE chat_sessions SET status = 'paused' WHERE id = $1`, [first]);
    assert.equal(await why(runB), bot.beingBuiltSkip(first));
    // Not once it ended: put away, its outcome recorded, or older than any
    // build (BUILD_UNDER_WAY_HOURS: not a build under way).
    await pool.query(`UPDATE chat_sessions SET status = 'archived' WHERE id = $1`, [first]);
    assert.equal(await why(runB), null);
    await pool.query(`UPDATE chat_sessions SET status = 'active' WHERE id = $1`, [first]);
    await pool.query(`UPDATE homeroom_bot_runs SET build_ok = FALSE, build_error = 'x' WHERE id = $1`, [runA]);
    assert.equal(await why(runB), null);
    await pool.query('UPDATE homeroom_bot_runs SET build_ok = NULL, build_error = NULL WHERE id = $1', [runA]);
    await pool.query(`UPDATE chat_sessions SET created_at = NOW() - INTERVAL '5 hours' WHERE id = $1`, [first]);
    assert.equal(await why(runB), null);
    // Another request's build is no business of this one's.
    assert.equal(await bot.requestBuilding(pool, { appId: recipebot.id, issueNumber: 33, runId: runB }), null);
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  // #6267: a build whose upload GitHub refused for a temporary reason is
  // kept, not thrown away. Its run waits to push; the sweep or a person's
  // reply sends that same commit and proposes it, with no second build.
  await t.test('#6267: a refused upload is kept, and a reply pushes the same commit without building again', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    const salt = crypto.randomBytes(3).toString('hex');
    const sha = 'c'.repeat(40);
    const sessionId = await session(recipebot, { status: 'paused' });
    const { rows: [{ branch_name: branch }] } = await pool.query('SELECT branch_name FROM chat_sessions WHERE id = $1', [sessionId]);
    const issue = 97;
    const runId = await liveRun(recipebot, issue, sessionId, { ago: 600 });
    const waiting = `waiting to push: couldn't push the build's commit (push_failed, temporary)`;
    await bot.recordLiveBuild(pool, runId, {
      ok: false, waitingToPush: true, sessionId, branchName: branch, sha, error: waiting,
    });
    await require('../src/services/worker-unpushed-commit').record(pool, sessionId, { sha, branchName: branch }, null);
    const recorded = await runOf(runId);
    assert.deepEqual(
      [recorded.build_ok, recorded.build_session_id, recorded.build_sha, String(recorded.build_error).slice(0, 15)],
      [null, sessionId, sha, 'waiting to push'],
      'the run waits, and keeps the session and the commit',
    );
    assert.equal(await statusOf(sessionId), 'paused', 'its worker is not archived');

    const pushes = [];
    const deps = {
      worker: { async rescueUnpushedCommit(id) { pushes.push(id); return { attempted: true, pushed: true }; } },
      github: { isEnabled: () => true }, ws: {},
    };
    t.mock.method(live, 'buildAndPropose', async () => { throw new Error('the build must not run again'); });
    t.mock.method(live, 'proposedAlready', async () => null);
    t.mock.method(live, 'botUsernameOf', async () => null);
    t.mock.method(live, 'promoteOwnBuild', async () => ({ status: 200, body: { ok: true, prNumber: 71 } }));
    t.mock.method(live, 'post', async () => ({ postId: 1 }));
    t.mock.method(live, 'advanceSeen', async () => {});

    assert.equal(await bot.resumeWaitingPush(pool, {}, { bot: botUser, app: recipebot, issueNumber: issue, deps }), true);
    assert.deepEqual(pushes, [sessionId], 'the saved commit is sent from its own session');
    const after = await runOf(runId);
    assert.ok(after.build_ok === true, 'the run is built');
    assert.equal(after.proposal_session_id, sessionId, 'and it is its proposal');
    assert.equal(after.build_sha, sha, 'the same commit, not a new one');
    // Neither the sweep nor a second reply pushes or proposes it again.
    assert.equal(await bot.resumeWaitingPush(pool, {}, { bot: botUser, app: recipebot, issueNumber: issue, deps }), false);
    assert.deepEqual(pushes, [sessionId]);
    assert.ok(salt);
    Object.assign(live, real);
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  await t.test('upload recovery writes shared access before proposing, once across restarts', async () => {
    bot._resetForTests();
    const project = await app('recovered-members');
    await pool.query("UPDATE apps SET framework = 2, tables_starter = 'react-vite' WHERE id = $1", [project.id]);
    await pool.query(`INSERT INTO homeroom_bot_first_versions
      (app_id, user_id, brief, bot_builds, status, issue_number, creation_contract_version)
      VALUES ($1, $2, 'Track runs', TRUE, 'filed', 97, 2)`, [project.id, botUser.id]);
    const sessionId = await session(project, { status: 'paused' });
    const { rows: [{ branch_name: branch }] } = await pool.query('SELECT branch_name FROM chat_sessions WHERE id = $1', [sessionId]);
    const runId = await liveRun(project, 97, sessionId, { ago: 600 });
    const sha = 'c'.repeat(40);
    await bot.recordLiveBuild(pool, runId, {
      ok: false, waitingToPush: true, sessionId, branchName: branch, sha,
      error: "waiting to push: couldn't push the build's commit (push_failed, temporary)",
    });
    await require('../src/services/worker-unpushed-commit').record(pool, sessionId, { sha, branchName: branch }, null);
    const uploads = require('../src/services/worker-unpushed-commit');
    const rescue = t.mock.fn(async () => {
      await uploads.clear(pool, sessionId, sha, branch);
      return { attempted: true, pushed: true };
    });
    const deps = { worker: { rescueUnpushedCommit: rescue }, github: { isEnabled: () => true }, ws: {} };
    const summaries = async () => (await pool.query(
      "SELECT metadata FROM chat_session_messages WHERE session_id = $1 AND metadata ? 'membersDisclosure'", [sessionId])).rows;
    t.mock.method(live, 'proposedAlready', async () => null);
    t.mock.method(live, 'botUsernameOf', async () => null);
    t.mock.method(live, 'post', async () => ({ postId: 1 }));
    t.mock.method(live, 'advanceSeen', async () => {});
    t.mock.method(live, 'promoteOwnBuild', async () => {
      const rows = await summaries();
      assert.equal(rows.length, 1);
      assert.ok(rows[0].metadata.proposalDescription.includes(require('../src/framework2-creation/spec-contract').paragraph));
      return { status: 200, body: { ok: true, prNumber: 71 } };
    });
    const resume = () => bot.resumeWaitingPush(pool, {}, { bot: botUser, app: project, issueNumber: 97, deps });
    const failed = t.mock.method(live, 'prepareProposal', async () => { throw new Error('metadata unavailable'); });
    await resume();
    assert.equal(failed.mock.callCount(), 1);
    assert.equal(rescue.mock.callCount(), 0);
    assert.equal((await uploads.read(pool, sessionId)).sha, sha);
    assert.equal((await runOf(runId)).proposal_session_id, null);
    failed.mock.restore();
    await pool.query("UPDATE homeroom_bot_runs SET build_finish = build_finish - 'claimed_at' WHERE id = $1", [runId]);
    assert.equal(await resume(), true);
    assert.equal(rescue.mock.callCount(), 1);
    assert.equal((await runOf(runId)).proposal_session_id, sessionId);
    await live.prepareProposal({ pool, sessionId, bot: botUser, structuredAccess: true });
    assert.equal((await summaries()).length, 1);
    Object.assign(live, real);
    await pool.query('DELETE FROM homeroom_bot_runs');
  });

  // #6267: after six hours the bot stops trying, says so, and keeps the
  // saved commit so a reply can still send it.
  await t.test('#6267: a build still waiting after six hours stops trying and keeps the commit', async () => {
    bot._resetForTests();
    await pool.query('DELETE FROM homeroom_bot_runs');
    const sha = 'd'.repeat(40);
    const sessionId = await session(recipebot, { status: 'paused' });
    const { rows: [{ branch_name: branch }] } = await pool.query('SELECT branch_name FROM chat_sessions WHERE id = $1', [sessionId]);
    const issue = 98;
    const runId = await liveRun(recipebot, issue, sessionId, { ago: 600 });
    await bot.recordLiveBuild(pool, runId, {
      ok: false, waitingToPush: true, sessionId, branchName: branch, sha,
      error: `waiting to push: couldn't push the build's commit (push_failed, temporary)`,
    });
    await pool.query(
      `UPDATE homeroom_bot_runs SET build_finish = jsonb_build_object('waiting_at', NOW() - INTERVAL '7 hours') WHERE id = $1`,
      [runId],
    );
    await require('../src/services/worker-unpushed-commit').record(pool, sessionId, { sha, branchName: branch }, null);
    let pushes = 0;
    const posted = [];
    t.mock.method(live, 'post', async (args) => { posted.push(args); return { postId: 1 }; });
    t.mock.method(live, 'botUsernameOf', async () => null);
    const out = await bot.sweepWaitingPushes(pool, {}, {
      worker: { async rescueUnpushedCommit() { pushes += 1; return { attempted: true, pushed: true }; } },
      github: { isEnabled: () => true }, ws: {},
    });
    assert.deepEqual(out, { pushed: 0, gaveUp: 1 });
    assert.equal(pushes, 0, 'it does not try again');
    const run = await runOf(runId);
    assert.equal(run.build_ok, false);
    assert.match(run.build_error, /gave up after 6 hours/);
    assert.equal(await statusOf(sessionId), 'paused', 'the session is kept');
    assert.equal((await pool.query('SELECT unpushed_sha FROM session_workers WHERE session_id = $1', [sessionId])).rows[0].unpushed_sha,
      sha, 'and the commit record with it');
    assert.ok(posted.length >= 1, 'it says it stopped');
    Object.assign(live, real);
    await pool.query('DELETE FROM homeroom_bot_runs');
  });
});
