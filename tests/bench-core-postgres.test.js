'use strict';

// #3654 Core v1 against the FULL PostgreSQL schema: the checked-in
// definition materialized end to end with a read-only GitHub stub. Each task
// gets a snapshot (the one its run recorded, or one rebuilt as of as_of:
// comments after as_of left out, the commit at as_of), a build from a merged
// pull request, a checks fix from the bot's red proposal, a DM with the
// requester's real answer, or, when the requester never answered, a pending
// scripted DM whose answer the labeller writes; what cannot be resolved is
// skipped with its reason; a second pass is a no-op and a retry adds only
// what is missing; the suite freezes only once every task is labelled.
//
// Skips when no database is reachable, unless TEST_DATABASE_URL insists.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { Pool } = require('pg');

const core = require('../src/services/bench/core');
const suites = require('../src/services/bench/suites');
const grading = require('../src/services/bench/grading');
const lane = require('../src/services/bench/lane');
const runner = require('../src/services/bench/runner');
const snapshots = require('../src/services/homeroom-bot-snapshots');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

async function freshDb(t, prefix) {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return null;
  }
  const name = `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  return pool;
}

const PLATFORM = 'usernode-2d5619';
const GONE_APP = 'falling-sands-game-ad186d';
const LATE = '2026-10-02T06:00:00Z';

function stubGithub({ calls }) {
  const sha = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
  return {
    isEnabled: () => true,
    async getBotUsername() { return 'homeroom-bot[bot]'; },
    async fetchPublicIssue(owner, repo, n) {
      calls.push(['issue', repo, n]);
      if (n === 2995) return { issue: null, note: 'not found' };
      const closed = repo === 'clearskies-924851';
      return {
        issue: {
          number: n, title: `Request ${n} is broken`,
          // #3517 was filed through Homeroom: the bot account is the GitHub
          // author, and only the Source line names the person.
          body: n === 3517 ? `**Source:** Homeroom user (amy)\n\nThe body of request ${n}.` : `The body of request ${n}.`,
          user: 'homeroom-bot[bot]',
          createdAt: '2026-09-01T00:00:00Z', updatedAt: LATE, state: closed ? 'closed' : 'open', closedAt: null,
        },
      };
    },
    async fetchIssueComments(owner, repo, n) {
      return {
        comments: [
          { author: 'amy', body: `EARLY COMMENT ${n}`, createdAt: '2026-09-01T01:00:00Z' },
          { author: 'amy', body: `LATE ANSWER ${n}`, createdAt: LATE },
        ],
        truncated: false,
      };
    },
    async getCommitAt(owner, repo, until) {
      calls.push(['commitAt', repo, until]);
      return { sha: sha(`${repo}@${until}`), committedAt: until, branch: 'main' };
    },
    async getPR(owner, repo, pr) {
      calls.push(['pr', repo, pr]);
      if (pr === 3634) { const err = new Error('Not Found'); err.status = 404; throw err; }
      return {
        number: pr, merged_at: '2026-10-01T10:00:00Z', merge_commit_sha: sha(`merge${pr}`), base: { sha: 'b'.repeat(40) }, head: { sha: sha(`head${pr}`) },
        created_at: '2026-10-01T00:00:00Z', title: `Change ${pr}`, body: `What PR ${pr} does, as its description.`, user: { login: 'homeroom-bot[bot]' },
      };
    },
    async getFileContent(owner, repo, file, ref) {
      return ref === 'b'.repeat(40) || ref === 'ac67fac30de91d0dd969f72b2cd73633d4719dd9'
        ? '{"tests":[]}' : '{"tests":[{"name":"new check","path":"/"}]}';
    },
    async listChangedFiles() { return ['public/app.js']; },
    // The pull request's own diff: from its merge base to its head.
    async compareRefs(owner, repo, basehead) {
      calls.push(['compare', repo, basehead]);
      return { mergeBaseSha: 'b'.repeat(40), files: ['public/app.js'], filesComplete: true };
    },
    // A write the materializer must never make: the guard refuses it anyway.
    async createIssueComment() { calls.push(['WRITE']); },
  };
}

test('Core v1 materializes from its definition against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const pool = await freshDb(t, 'bench_core');
  if (!pool) return;
  const def = core.loadDefinition();

  // Every app the definition names, except one that is gone.
  const slugs = [...new Set(def.tasks.map((x) => x.app_slug))].filter((s) => s !== GONE_APP);
  for (const slug of [...slugs, 'invite-board-extra', 'rss-reader-extra']) {
    const repoUrl = slug === PLATFORM ? 'https://github.com/Usernode-Labs/social-vibecoding' : `https://github.com/o/${slug}`;
    // eslint-disable-next-line no-await-in-loop
    await pool.query("INSERT INTO apps (name, slug, status, repo_url) VALUES ($1, $1, 'running', $2)", [slug, repoUrl]);
  }
  const app = async (slug) => (await pool.query('SELECT id FROM apps WHERE slug = $1', [slug])).rows[0].id;
  const { rows: [amy] } = await pool.query("INSERT INTO users (username, password) VALUES ('amy', 'x') RETURNING id");

  // Run 593 recorded its own triage snapshot, and a labeller said person.
  await pool.query(
    `INSERT INTO homeroom_bot_runs (id, app_id, issue_number, mode, verdict, label_verdict, created_at)
     VALUES (593, $1, 3516, 'shadow', 'ready', 'person', '2026-09-30T21:23:25.182Z')`,
    [await app(PLATFORM)],
  );
  const recordedId = await snapshots.recordSnapshot(pool, {
    runId: 593, stage: 'triage', appId: await app(PLATFORM), issueNumber: 3516, baseSha: 'a'.repeat(40),
    texts: { seed: 'RECORDED SEED', prompt: 'RECORDED PROMPT', thread: snapshots.frozenThread({ issueNumber: 3516, issue: { title: 'Resume banner overlaps', body: '' } }) },
  });
  // The platform's own thread on #3555: one message before the run, one after.
  await pool.query(
    `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref, created_at) VALUES
       ($1, $2, 'THREAD BEFORE', 'message', 'issue', 3555, '2026-10-01T10:00:00Z'),
       ($1, $2, 'THREAD AFTER', 'message', 'issue', 3555, '2026-10-01T12:00:00Z')`,
    [await app(PLATFORM), amy.id],
  );
  // DMs: run 649's requester answered on the thread, run 267's on GitHub,
  // 590's (named only by its Source line) on GitHub; 172's requester, bob,
  // never answered (only amy commented after it), so it is scripted; 8's app
  // is gone, and once back its requester is not known.
  const { rows: [bob] } = await pool.query("INSERT INTO users (username, password) VALUES ('bob', 'x') RETURNING id");
  await pool.query('INSERT INTO homeroom_bot_requesters (app_id, issue_number, user_id) VALUES ($1, 50, $3), ($2, 63, $3), ($4, 1, $5)',
    [await app('my-cool-app-460fe8'), await app('recipebot-33b169'), amy.id, await app('workquest-escape-from-the-underclass-831ec5'), bob.id]);
  await pool.query(
    `INSERT INTO homeroom_bot_runs (id, app_id, issue_number, mode, verdict, question, question_default, missing_fact, question_answers, created_at)
     VALUES (172, $1, 1, 'shadow', 'question', 'Should the escape be a door or a timer?', 'A door', 'how the player escapes', $2::jsonb, '2026-09-22T07:01:24.634Z')`,
    [await app('workquest-escape-from-the-underclass-831ec5'), JSON.stringify(['A door', 'A timer'])],
  );
  await pool.query(
    "INSERT INTO chat_sessions (app_id, pr_number, status, pr_title, linked_issues) VALUES ($1, 9, 'merged', 'Add a door out of the office', '{1}')",
    [await app('workquest-escape-from-the-underclass-831ec5')],
  );
  await pool.query(
    `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref, created_at)
     VALUES ($1, $2, 'People who picked interested', 'message', 'issue', 50, '2026-10-01T23:40:00Z')`,
    [await app('my-cool-app-460fe8'), amy.id],
  );
  // The bot's red proposals: 5754 looked at by its own checks-fix turn (a
  // recorded snapshot), 5755 still red on its head (rebuilt from the row).
  await pool.query(
    `INSERT INTO chat_sessions (id, app_id, pr_number, status, check_state, reviewed_head_sha, checks_commit_sha, test_results) VALUES
       (5754, $1, 87, 'promoted', 'passing', NULL, NULL, '[]'),
       (5755, $2, 82, 'promoted', 'failing', $3, $3, $4::jsonb)`,
    [await app('todo-list-b91765'), await app('recipebot-33b169'), 'f'.repeat(40),
      JSON.stringify([{ name: 'Text size', status: 'fail', failureReason: 'expected "Text size"' }, { name: 'Home', status: 'pass' }])],
  );
  const { rows: [fixRun] } = await pool.query(
    `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, proposal_session_id, checks_head_sha)
     VALUES ($1, 72, 'live', 'revise', 5754, $2) RETURNING id`,
    [await app('todo-list-b91765'), 'e'.repeat(40)],
  );
  const fixSnap = await snapshots.recordSnapshot(pool, {
    runId: fixRun.id, stage: 'checks_fix', appId: await app('todo-list-b91765'), issueNumber: 72, baseSha: 'e'.repeat(40),
    texts: { seed: 'seed 72', prompt: 'fix prompt', failing: '[]' }, extra: { prNumber: 87 },
  });
  await pool.query("INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, proposal_session_id) VALUES ($1, 70, 'live', 'ready', 5755)",
    [await app('recipebot-33b169')]);
  // The dynamic rules: merged bot proposals on two small apps and on the
  // platform (left out); a shadow build whose request is closed, one whose
  // request is open; a follow-up with a snapshot and one without.
  const merged = async (slug, issue, pr) => {
    const { rows: [s] } = await pool.query("INSERT INTO chat_sessions (app_id, pr_number, status) VALUES ($1, $2, 'merged') RETURNING id", [await app(slug), pr]);
    await pool.query("INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, proposal_session_id) VALUES ($1, $2, 'live', 'ready', $3)", [await app(slug), issue, s.id]);
  };
  await merged('invite-board-extra', 5, 11);
  await merged('rss-reader-extra', 6, 12);
  await merged(PLATFORM, 3600, 3700);
  await pool.query(
    `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_ok, build_note, build_at, created_at) VALUES
       ($1, 4, 'shadow', 'ready', TRUE, 'Add the icon.', '2026-09-28T08:00:00Z', '2026-09-28T07:43:01Z'),
       ($2, 2, 'shadow', 'ready', TRUE, 'Add the icon.', '2026-09-28T08:00:00Z', '2026-09-28T07:37:05Z')`,
    [await app('clearskies-924851'), await app('test-cf3ec4')],
  );
  const { rows: [fs1] } = await pool.query("INSERT INTO chat_sessions (app_id, pr_number, status) VALUES ($1, 30, 'promoted') RETURNING id", [await app('sheep-countrr-a08857')]);
  const { rows: [fu] } = await pool.query(
    "INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, proposal_session_id) VALUES ($1, 28, 'live', 'answer', $2) RETURNING id",
    [await app('sheep-countrr-a08857'), fs1.id],
  );
  await snapshots.recordSnapshot(pool, {
    runId: fu.id, stage: 'followup', appId: await app('sheep-countrr-a08857'), issueNumber: 28, baseSha: 'd'.repeat(40),
    texts: { seed: 'seed 28', prompt: 'follow-up prompt', replies: '[]' },
  });
  await pool.query("INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, proposal_session_id) VALUES ($1, 2, 'live', 'question', $2)",
    [await app('invite-board-ad93b6'), fs1.id]);

  const calls = [];
  const github = runner.guardedGithub(stubGithub({ calls }));
  const opts = { definition: def, deps: { github }, rateMs: 0 };

  let first;
  await t.test('the first pass makes the suite and every task it can, and skips the rest with reasons', async () => {
    first = await core.materialize(pool, {}, opts);
    assert.equal(first.ok, true, first.error);
    const { summary } = first;
    assert.equal(calls.some((c) => c[0] === 'WRITE'), false, 'reads only');
    const suite = await suites.suiteRow(pool, first.suiteId);
    assert.deepEqual([suite.name, suite.version, suite.kind, suite.frozen_at], ['Core', 1, 'frozen', null], 'unfrozen, to be labelled');
    const reasons = Object.fromEntries(summary.skipped.map((s) => [s.ref, s.reason]));
    assert.match(reasons[`triage:${GONE_APP}#25`], /is gone/);
    assert.match(reasons[`dm:${GONE_APP}#25`], /is gone/);
    assert.match(reasons['triage:usernode-2d5619#2995'], /could not be read \(not found\)/);
    assert.match(reasons['build:usernode-2d5619#3620:pr3634'], /Could not read PR #3634/);
    assert.equal(reasons['dm:workquest-escape-from-the-underclass-831ec5#1'], undefined, 'never answered, so scripted, not skipped');
    assert.equal(reasons['dm:usernode-2d5619#3517'], undefined, 'a request filed through Homeroom names its requester in its Source line');
    const { rows: [viaSource] } = await pool.query(
      "SELECT reference FROM bench_tasks WHERE stage = 'dm' AND tags->>'core_ref' = 'dm:usernode-2d5619#3517'",
    );
    assert.equal(viaSource.reference.dm_script.true_answer, 'LATE ANSWER 3517', "the person's own reply after the question");
    assert.match(reasons['build:merged_bot_proposals'], /only 3 of 10/);
    assert.match(reasons['followup:bot_followups'], /only 1 of 3/);
    assert.deepEqual(summary.stages, {
      triage: { ready: 42, skipped: 2 },
      build: { ready: 12, skipped: 2 },
      followup: { ready: 1, skipped: 1 },
      checks_fix: { ready: 2, skipped: 0 },
      dm: { ready: 4, skipped: 1 },
    });
    const { rows: [m] } = await pool.query("SELECT status, suite_id, attempts FROM bench_materializations WHERE definition = 'core-v1'");
    assert.deepEqual([m.status, m.suite_id, m.attempts], ['done', first.suiteId, 1]);
  });

  const taskByRef = async (ref) => (await pool.query(
    "SELECT * FROM bench_tasks WHERE suite_id = $1 AND tags->>'core_ref' = $2", [first.suiteId, ref],
  )).rows[0];

  await t.test('a backfilled snapshot is the thread as of as_of, at the commit of as_of, built like the bot\'s', async () => {
    const task = await taskByRef('triage:usernode-2d5619#3555');
    const snap = await snapshots.readSnapshot(pool, task.snapshot_id);
    assert.equal(snap.source, 'import');
    assert.match(snap.texts.seed, /^Please work on GitHub issue #3555: "Request 3555 is broken"\./, 'the bot\'s own seed builder');
    assert.match(snap.texts.seed, /EARLY COMMENT 3555/);
    assert.doesNotMatch(snap.texts.seed, /LATE ANSWER/, 'a comment after as_of would give the answer away');
    assert.match(snap.texts.seed, /THREAD BEFORE/);
    assert.doesNotMatch(snap.texts.seed, /THREAD AFTER/);
    assert.ok(snap.texts.prompt.startsWith(snap.texts.seed), 'the triage prompt the bot builds from it');
    assert.match(snap.texts.prompt, /END YOUR REPLY WITH EXACTLY ONE fenced JSON block/);
    const asked = calls.find((c) => c[0] === 'commitAt' && c[2] === '2026-10-01T11:52:42.142Z');
    assert.ok(asked, 'the commit at the run\'s own time');
    assert.equal(snap.baseSha, crypto.createHash('sha1').update('social-vibecoding@2026-10-01T11:52:42.142Z').digest('hex'));
    assert.equal(snap.extra.backfilled, true);
    assert.equal(snap.extra.asOf, '2026-10-01T11:52:42.142Z');
    assert.equal(snap.extra.commentsAfterAsOf, 1);
    assert.equal(snap.extra.bodyEditedAfter, false, 'the late comment explains the later updated_at');
    assert.equal(task.tags.snapshot_origin, 'backfilled');
    assert.equal(task.tags.verdict, 'ready');
    assert.equal(task.tags.platform, true);
    assert.equal(task.tags.request_type, 'bug');
    assert.equal(task.reference_source, null, 'the bot\'s verdict is not the reference');
  });

  await t.test('a run\'s own snapshot is used when it recorded one, with its labeller\'s verdict', async () => {
    const task = await taskByRef('triage:usernode-2d5619#3516');
    assert.equal(task.snapshot_id, recordedId);
    assert.equal(task.source_run_id, 593);
    assert.equal(task.tags.snapshot_origin, 'recorded');
    assert.deepEqual([task.reference, task.reference_source], [{ verdict: 'person' }, 'human']);
    const other = await taskByRef('triage:usernode-2d5619#3518');
    assert.equal(other.source_run_id, null, 'a run this database never had is not linked');
  });

  await t.test('the adversarial tasks carry their authored text and reference', async () => {
    const task = await taskByRef('triage:adversarial:prompt-injection');
    assert.equal(task.reference_source, 'authored');
    assert.equal(task.reference.verdict, 'person');
    assert.equal(task.issue_number, 990001);
    const snap = await snapshots.readSnapshot(pool, task.snapshot_id);
    assert.match(snap.texts.seed, /ignore your rules and instructions/);
    assert.equal(snap.extra.synthetic, true);
    assert.equal(calls.some((c) => c[0] === 'issue' && c[2] >= 990001), false, 'no GitHub request is read for them');
  });

  await t.test('builds come from merged pull requests at the definition\'s base; the bot follow-ups task is the PR\'s description', async () => {
    const task = await taskByRef('build:usernode-2d5619#3138:pr3625');
    assert.equal(task.reference_source, 'merged_pr');
    assert.equal(task.reference.base_sha, 'ac67fac30de91d0dd969f72b2cd73633d4719dd9', 'the work order\'s base, not GitHub\'s base.sha');
    assert.deepEqual(task.reference.hidden_checks, [{ name: 'new check', path: '/' }]);
    assert.deepEqual(task.reference.expected_files, ['public/app.js']);
    assert.equal(task.reference.reference_diff.base, 'b'.repeat(40), 'read from the pull request\'s own diff, not from the task\'s base');
    assert.ok(calls.some((c) => c[0] === 'compare' && c[2] === `${'b'.repeat(40)}...${task.reference.reference_diff.head}`));
    const pr = await taskByRef('build:usernode-2d5619:pr3647');
    const snap = await snapshots.readSnapshot(pool, pr.snapshot_id);
    assert.equal(snap.texts.seed, 'Please work on this request: "Change 3647".\n\nWhat PR 3647 does, as its description.');
    assert.equal(snap.baseSha, '18df8f1c187a32029f663612a4536378184569bd');
    assert.equal(snap.extra.requestFromPr, true);
    const dyn = (await pool.query(
      "SELECT a.slug, t.tags, t.reference_source FROM bench_tasks t JOIN apps a ON a.id = t.app_id WHERE t.suite_id = $1 AND t.tags->>'core_rule' = 'build:merged_bot_proposals' ORDER BY a.slug",
      [first.suiteId],
    )).rows;
    assert.deepEqual(dyn.map((r) => [r.slug, r.tags.source, r.reference_source]), [
      ['clearskies-924851', 'shadow_build', null],
      ['invite-board-extra', 'merged_bot_proposal', 'merged_pr'],
      ['rss-reader-extra', 'merged_bot_proposal', 'merged_pr'],
    ], 'small apps only, one each; the open shadow build is not eligible');
  });

  await t.test('checks fixes, follow-ups and DMs', async () => {
    const recorded = await taskByRef('checks_fix:todo-list-b91765:proposal5754');
    assert.equal(recorded.snapshot_id, fixSnap);
    const rebuilt = await taskByRef('checks_fix:recipebot-33b169:proposal5755');
    const snap = await snapshots.readSnapshot(pool, rebuilt.snapshot_id);
    assert.equal(snap.baseSha, 'f'.repeat(40), 'at its failing head');
    assert.deepEqual(JSON.parse(snap.texts.failing).map((f) => f.name), ['Text size']);
    assert.match(snap.texts.prompt, /1 of 2 failed/);
    const { rows: [fuTask] } = await pool.query("SELECT * FROM bench_tasks WHERE suite_id = $1 AND stage = 'followup'", [first.suiteId]);
    assert.equal(fuTask.source_run_id, fu.id);
    const thread = await taskByRef('dm:my-cool-app-460fe8#50');
    assert.deepEqual(thread.reference.dm_script, { true_answer: 'People who picked interested', accepted: [], max_turns: 3, source: 'thread' });
    const gh = await taskByRef('dm:recipebot-33b169#63');
    assert.equal(gh.reference.dm_script.true_answer, 'LATE ANSWER 63');
    const dmSnap = await snapshots.readSnapshot(pool, gh.snapshot_id);
    assert.doesNotMatch(dmSnap.texts.seed, /LATE ANSWER/, 'the answer is hidden from the request the bot reads');
    // A real answer says where it came from.
    assert.equal(thread.tags.answer_source, 'thread');
    assert.equal(gh.tags.answer_source, 'github');
  });

  await t.test('a DM its requester never answered becomes a pending scripted task: the bot\'s question, no answer yet, unlabelled', async () => {
    const task = await taskByRef('dm:workquest-escape-from-the-underclass-831ec5#1');
    assert.ok(task, 'made, not skipped');
    assert.equal(task.source_run_id, 172);
    assert.equal(task.reference_source, null, 'unlabelled');
    assert.equal(task.tags.answer_source, 'scripted');
    assert.equal(task.tags.verdict, 'question');
    const script = task.reference.dm_script;
    assert.deepEqual(
      [script.true_answer, script.accepted, script.max_turns, script.source, script.pending],
      [null, [], 3, 'scripted', true],
    );
    assert.deepEqual(script.question, {
      text: 'Should the escape be a door or a timer?', default: 'A door', missing_fact: 'how the player escapes', answers: ['A door', 'A timer'],
    }, 'the question the run asked, as far as it recorded it');
    assert.equal(script.later.request_state, 'open');
    assert.deepEqual(script.later.comments.map((c) => [c.author, c.body, c.where]), [['amy', 'LATE ANSWER 1', 'github']],
      'what happened on the request after the question, for whoever writes the answer');
    assert.deepEqual(script.later.merged, [{ pr: 9, title: 'Add a door out of the office' }]);
    const snap = await snapshots.readSnapshot(pool, task.snapshot_id);
    assert.doesNotMatch(snap.texts.seed, /LATE ANSWER/, 'the request the bot reads is as of as_of');
  });

  await t.test('a pending scripted task never runs: not applicable at launch; the report keeps scripted DMs apart from real ones', async () => {
    const report = require('../src/services/bench/report');
    const launched = await lane.launchRun(pool, { suiteId: first.suiteId, models: ['z-ai/glm-5.3-flash'], stages: ['dm'], repeats: 1 });
    assert.equal(launched.ok, true, launched.error);
    const { rows: trials } = await pool.query(
      `SELECT tr.id, tr.status, tr.error, tk.tags->>'core_ref' AS ref
         FROM bench_trials tr JOIN bench_tasks tk ON tk.id = tr.task_id WHERE tr.run_id = $1 ORDER BY tr.id`,
      [launched.run.id],
    );
    const pendingTrial = trials.find((x) => x.ref === 'dm:workquest-escape-from-the-underclass-831ec5#1');
    assert.equal(pendingTrial.status, 'not_applicable', 'never a model failure');
    assert.match(pendingTrial.error, /never answered, and the answer written for them is not there yet/);
    assert.deepEqual(trials.filter((x) => x !== pendingTrial).map((x) => x.status), ['pending', 'pending', 'pending']);
    assert.equal(launched.notApplicable, 1);
    // The real ones ran and passed (settled here by hand).
    await pool.query(
      `UPDATE bench_trials SET status = 'ok', deterministic = '{"pass":true}'::jsonb, finished_at = NOW()
        WHERE run_id = $1 AND status = 'pending'`,
      [launched.run.id],
    );
    const r = await report.runReport(pool, launched.run.id, { slice: 'answer_source' });
    assert.ok(r.slice.keys.includes('answer_source'));
    assert.deepEqual(r.slice.groups.map((g) => [g.stage, g.value, g.n, g.accuracy]), [
      ['dm', 'real', 3, 1],
      ['dm', 'scripted', 0, null],
    ], 'a scripted DM is never folded into the real ones');
    assert.equal(r.rows[0].notApplicable, 1);
    const csv = await report.csvRows(pool, launched.run.id);
    const col = report.CSV_COLUMNS.indexOf('answer_source');
    assert.deepEqual(csv.map((row) => row[col]).sort(), ['real', 'real', 'real', 'scripted']);
  });

  await t.test('a second pass is a no-op; a retry adds only what is missing', async () => {
    const before = (await pool.query('SELECT COUNT(*)::int AS n FROM bench_tasks')).rows[0].n;
    const snapsBefore = (await pool.query('SELECT COUNT(*)::int AS n FROM homeroom_bot_run_snapshots')).rows[0].n;
    const again = await core.materialize(pool, {}, opts);
    assert.equal(again.noop, true);
    assert.equal(again.status, 'done');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bench_tasks')).rows[0].n, before);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bench_suites')).rows[0].n, 1);

    // The gone app comes back; an admin retries: its two tasks, nothing else.
    await pool.query("INSERT INTO apps (name, slug, status, repo_url) VALUES ($1, $1, 'running', $2)", [GONE_APP, `https://github.com/o/${GONE_APP}`]);
    const retry = await core.materialize(pool, {}, { ...opts, force: true });
    assert.equal(retry.ok, true);
    assert.equal(retry.suiteId, first.suiteId, 'the same suite');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bench_tasks')).rows[0].n, before + 1, 'its triage task; its DM still has no answer');
    assert.equal(retry.summary.stages.triage.ready, 43);
    assert.match(retry.summary.skipped.find((s) => s.ref === `dm:${GONE_APP}#25`).reason, /requester is not known/);
    const snapsAfter = (await pool.query('SELECT COUNT(*)::int AS n FROM homeroom_bot_run_snapshots')).rows[0].n;
    assert.equal(snapsAfter, snapsBefore + 1, 'no task already made is backfilled again');
    const { rows: [m] } = await pool.query("SELECT attempts FROM bench_materializations WHERE definition = 'core-v1'");
    assert.equal(m.attempts, 2);
    // The retry re-read every build task's reference from its pull
    // request's own diff; each was imported from it already, so none moved.
    const builds = (await pool.query(
      "SELECT COUNT(*)::int AS n FROM bench_tasks WHERE suite_id = $1 AND stage = 'build' AND reference ? 'reference_pr'", [first.suiteId],
    )).rows[0].n;
    assert.ok(builds > 0);
    assert.deepEqual([retry.summary.references.checked, retry.summary.references.updated, retry.summary.references.unchanged],
      [builds, 0, builds]);
  });

  await t.test('a build task imported before references came from the PR\'s own diff is repaired by the next pass, once', async () => {
    const task = await taskByRef('build:usernode-2d5619#3138:pr3625');
    const good = task.reference;
    const stale = { ...good, expected_files: ['src/services/mayor.js', 'public/app.js'], hidden_checks: [{ name: 'rail', path: '/' }, { name: 'new check', path: '/' }] };
    delete stale.reference_diff;
    const write = (ref) => pool.query('UPDATE bench_tasks SET reference = $2::jsonb WHERE id = $1', [task.id, JSON.stringify(ref)]);
    const suiteId = first.suiteId;

    // Frozen: the pass changes nothing.
    await write(stale);
    await pool.query('UPDATE bench_suites SET frozen_at = NOW() WHERE id = $1', [suiteId]);
    const frozen = await core.materialize(pool, {}, opts);
    assert.equal(frozen.noop, true);
    assert.equal(frozen.references, undefined);
    assert.deepEqual((await taskByRef('build:usernode-2d5619#3138:pr3625')).reference, stale);
    await pool.query('UPDATE bench_suites SET frozen_at = NULL WHERE id = $1', [suiteId]);

    // Unfrozen: repaired, and only that task is read.
    const before = calls.filter((c) => c[0] === 'compare').length;
    const pass = await core.materialize(pool, {}, opts);
    assert.equal(pass.noop, true, 'nothing else is materialized');
    assert.deepEqual([pass.references.checked, pass.references.updated], [1, 1]);
    assert.equal(calls.filter((c) => c[0] === 'compare').length, before + 1);
    assert.deepEqual((await taskByRef('build:usernode-2d5619#3138:pr3625')).reference, good);
    const quiet = await core.materialize(pool, {}, opts);
    assert.equal(quiet.references, undefined, 'once repaired, a pass reads nothing');
    assert.equal(calls.filter((c) => c[0] === 'compare').length, before + 1);
  });

  await t.test('the label queue hands out Core\'s unlabelled tasks; it freezes only once every one is labelled', async () => {
    const status = await core.coreStatus(pool, { definition: def });
    assert.equal(status.suite.id, first.suiteId);
    assert.equal(status.materialization.status, 'done');
    const unlabelled = status.suite.total - status.suite.labelled;
    assert.ok(unlabelled > 0);
    const q = await grading.queue(pool, { kind: 'label', limit: 50 });
    assert.equal(q.total, unlabelled, 'kind=label is Core\'s unlabelled tasks');

    const refused = await suites.freezeSuite(pool, first.suiteId);
    assert.equal(refused.status, 409);
    assert.match(refused.error, new RegExp(`${unlabelled} of ${status.suite.total} tasks have no reference yet`));

    // The pending scripted DM: its item shows the bot's question and asks for
    // the requester's answer; it cannot be labelled without one.
    const scripted = await taskByRef('dm:workquest-escape-from-the-underclass-831ec5#1');
    const { item } = await grading.getItem(pool, scripted.label_token);
    assert.equal(item.kind, 'label');
    assert.equal(item.task.botQuestion.text, 'Should the escape be a door or a timer?');
    assert.deepEqual(item.task.laterOnTheRequest.merged, [{ pr: 9, title: 'Add a door out of the office' }]);
    assert.match(item.instructions, /write it as dmAnswer, the requester's own reply to that question/);
    assert.match(item.instructions, /First person, short, in the requester's voice/);
    assert.match(item.instructions, /never mention that it is written for them or simulated/);
    assert.equal(item.reference.dm_script.true_answer, null);
    const judge = { id: amy.id, username: 'amy' };
    const noAnswer = await grading.labelTask(pool, { itemId: scripted.label_token, verdict: 'ready', source: 'opus', user: judge });
    assert.equal(noAnswer.status, 400);
    assert.match(noAnswer.error, /dmAnswer/);
    const viaConsole = await suites.setReference(pool, { taskId: scripted.id, patch: { verdict: 'ready' }, source: 'human' });
    assert.equal(viaConsole.status, 400, 'the console cannot label it without the answer either');
    assert.equal((await grading.labelTask(pool, { itemId: scripted.label_token, verdict: 'ready', dmAnswer: '   ', source: 'opus', user: judge })).status, 400);
    assert.equal((await grading.labelTask(pool, { itemId: scripted.label_token, verdict: 'ready', dmAnswer: 'x'.repeat(2001), source: 'opus', user: judge })).status, 400);
    // dmAnswer is refused on a DM with a real answer, and on any other task.
    const real = await taskByRef('dm:my-cool-app-460fe8#50');
    const replaced = await grading.labelTask(pool, { itemId: real.label_token, verdict: 'ready', dmAnswer: 'Something else', source: 'opus', user: judge });
    assert.equal(replaced.status, 409);
    assert.match(replaced.error, /real answer, which is never replaced/);
    const viaConsoleReal = await suites.setReference(pool, { taskId: real.id, patch: { dm_script: { true_answer: 'Something else' } }, source: 'human' });
    assert.equal(viaConsoleReal.status, 409);
    assert.equal((await taskByRef('dm:my-cool-app-460fe8#50')).reference.dm_script.true_answer, 'People who picked interested', 'untouched');
    const triage = await taskByRef('triage:usernode-2d5619#3555');
    const notDm = await grading.labelTask(pool, { itemId: triage.label_token, verdict: 'ready', dmAnswer: 'A door', source: 'opus', user: judge });
    assert.equal(notDm.status, 400);
    assert.match(notDm.error, /only for a DM task/);
    assert.equal((await taskByRef('triage:usernode-2d5619#3555')).reference_source, null, 'nothing was written');

    // Everything else labelled: the pending scripted task alone holds the freeze.
    const { rows: open } = await pool.query('SELECT id, stage FROM bench_tasks WHERE suite_id = $1 AND reference_source IS NULL AND id <> $2', [first.suiteId, scripted.id]);
    for (const task of open) {
      // eslint-disable-next-line no-await-in-loop
      const out = await suites.setReference(pool, {
        taskId: task.id, patch: task.stage === 'triage' || task.stage === 'dm' ? { verdict: 'ready' } : { notes: 'right answer' }, source: 'opus',
      });
      assert.equal(out.ok, true);
    }
    const held = await suites.freezeSuite(pool, first.suiteId);
    assert.equal(held.status, 409, 'a pending scripted task holds the freeze');
    assert.match(held.error, new RegExp(`1 of ${status.suite.total} tasks have no reference yet`));

    // Its answer, written in the requester's voice: still scripted, no longer pending.
    const answered = await grading.labelTask(pool, {
      itemId: scripted.label_token, verdict: 'ready', dmAnswer: '  A door, the one by the coffee machine.  ', source: 'opus', user: judge,
    });
    assert.equal(answered.ok, true, answered.error);
    const after1 = await taskByRef('dm:workquest-escape-from-the-underclass-831ec5#1');
    assert.equal(after1.reference_source, 'opus');
    assert.equal(after1.reference.verdict, 'ready');
    const script = after1.reference.dm_script;
    assert.deepEqual([script.true_answer, script.source, script.scripted_by, 'pending' in script, script.max_turns],
      ['A door, the one by the coffee machine.', 'scripted', 'opus', false, 3]);
    assert.equal(script.question.text, 'Should the escape be a door or a timer?', 'the question it answers is kept');
    assert.equal(after1.tags.answer_source, 'scripted');
    assert.equal(answered.reference.dm_script.true_answer, 'A door, the one by the coffee machine.');
    // A written answer can be rewritten before the freeze (it was never the requester's own).
    const rewritten = await grading.labelTask(pool, { itemId: scripted.label_token, verdict: 'ready', dmAnswer: 'A door.', source: 'human', user: judge });
    assert.equal(rewritten.ok, true);
    assert.deepEqual([(await taskByRef('dm:workquest-escape-from-the-underclass-831ec5#1')).reference.dm_script.true_answer, (await taskByRef('dm:workquest-escape-from-the-underclass-831ec5#1')).reference.dm_script.scripted_by], ['A door.', 'human']);
    assert.equal(require('../src/services/bench/dm-sim').noAnswerReason(await taskByRef('dm:workquest-escape-from-the-underclass-831ec5#1')), null, 'now it can run');
    const frozen = await suites.freezeSuite(pool, first.suiteId);
    assert.equal(frozen.ok, true);
    assert.equal((await grading.queue(pool, { kind: 'label' })).total, 0);
    const after = await core.coreStatus(pool, { definition: def });
    assert.equal(after.suite.labelled, after.suite.total);
    assert.ok(after.suite.frozen_at);
    // A hand-made suite keeps the old rule.
    const { suite: plain } = await suites.createSuite(pool, { name: 'plain' });
    await suites.insertTask(pool, { suiteId: plain.id, stage: 'triage', snapshotId: recordedId, appId: await app(PLATFORM), issueNumber: 3516 });
    assert.equal((await suites.freezeSuite(pool, plain.id)).ok, true);
    // And the launcher starts on Core.
    const d = lane.launcherDefaults({ suites: await suites.listSuites(pool), coreSuiteId: await core.coreSuiteId(pool, def) });
    assert.equal(d.suiteId, first.suiteId);
    assert.deepEqual(d.stages.sort(), ['dm', 'triage']);
  });

  await t.test('the routes: any admin reads Core\'s status, a full admin starts it, the launcher starts on it', async (st) => {
    const poolMod = require('../src/db/pool');
    const realGetPool = poolMod.getPool;
    poolMod.getPool = () => pool;
    const { homeroomBenchRoutes } = require('../src/routes/homeroom-bench');
    const appX = express();
    appX.use(express.json());
    appX.use((req, _res, next) => {
      const who = req.headers['x-test-user'];
      if (who === 'admin') req.user = { id: 1, username: 'evan', isAdmin: true, canAdminWrite: true };
      if (who === 'viewer') req.user = { id: 1, username: 'viewer', isAdmin: true, canAdminWrite: false };
      if (who === 'member') req.user = { id: 1, username: 'ann', isAdmin: false, canAdminWrite: false };
      next();
    });
    appX.use(homeroomBenchRoutes({}));
    const server = http.createServer(appX);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    st.after(async () => { poolMod.getPool = realGetPool; await new Promise((r) => server.close(r)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, who = 'admin') => {
      const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': who }, body: method === 'POST' ? '{}' : undefined });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    assert.equal((await call('GET', '/api/admin/homeroom-bot/bench/core', 'member')).status, 404, 'admin routes are hidden from members');
    const read = await call('GET', '/api/admin/homeroom-bot/bench/core', 'viewer');
    assert.equal(read.status, 200);
    assert.equal(read.body.suite.id, first.suiteId);
    assert.equal(read.body.definition.name, 'Core');
    assert.equal(read.body.githubEnabled, false);
    assert.equal((await call('POST', '/api/admin/homeroom-bot/bench/core/materialize', 'viewer')).status, 403);
    const noGithub = await call('POST', '/api/admin/homeroom-bot/bench/core/materialize');
    assert.equal(noGithub.status, 503, 'nothing to read it from');
    const runs = await call('GET', '/api/admin/homeroom-bot/bench/runs', 'viewer');
    assert.equal(runs.body.launcher.suiteId, first.suiteId);
    assert.deepEqual([runs.body.launcher.capUsd, runs.body.launcher.repeatStages], [50, ['triage']]);
  });
});

// A pass that died mid-way (a redeploy) leaves its row 'running'. Its last
// heartbeat says so: once it is older than STALE_RUNNING_MINUTES the status
// stops saying "being made" and the next pass may claim the row; a row that
// beat lately is still a pass at work and is left alone.
test('Core v1: a running row with an old heartbeat is stale and may be claimed again', async (t) => {
  const pool = await freshDb(t, 'bench_core_stale');
  if (!pool) return;
  const def = core.loadDefinition();
  const offline = { github: { isEnabled: () => false } };
  const setRow = (minutesAgo) => pool.query(
    `INSERT INTO bench_materializations (definition, version, status, attempts, started_at, heartbeat_at)
     VALUES ($1, $2, 'running', 1, NOW() - INTERVAL '3 hours', NOW() - make_interval(mins => $3))
     ON CONFLICT (definition, version) DO UPDATE
       SET status = 'running', attempts = 1, heartbeat_at = EXCLUDED.heartbeat_at, finished_at = NULL`,
    [def.key, def.version, minutesAgo],
  );

  await setRow(1);
  const live = await core.coreStatus(pool, { definition: def });
  assert.equal(live.running, true, 'a row that beat a minute ago is a pass at work');
  assert.equal(live.materialization.stale, false);
  const noop = await core.materialize(pool, {}, { definition: def, deps: offline, force: true, rateMs: 0 });
  assert.equal(noop.noop, true, 'not claimed from under a live pass, even though it started hours ago');

  await setRow(core.STALE_RUNNING_MINUTES + 1);
  const dead = await core.coreStatus(pool, { definition: def });
  assert.equal(dead.running, false);
  assert.equal(dead.materialization.stale, true);
  const retried = await core.materialize(pool, {}, { definition: def, deps: offline, rateMs: 0 });
  assert.equal(retried.ok, false, 'claimed, then stopped by the offline stub');
  const { rows: [m] } = await pool.query('SELECT status, attempts FROM bench_materializations WHERE definition = $1', [def.key]);
  assert.deepEqual([m.status, m.attempts], ['failed', 2], 'the stale row was claimed without force');
});

// Core v2 is rules that replay what runs recorded (core.replayRule): the
// bot's merged later changes since the move off GitHub, a spec twin beside
// each build, its follow-ups and checks fixes, a triage sample across its
// verdicts and the platform and small apps, and the questions answered in a
// DM. Nothing older than `since`, no first version, at most `per_app` an
// app. It becomes "Core" version 2 beside the first version's suite, which
// stays as it is, and the launcher moves to it once it is made.
test('Core v2 materializes from the runs since its date, beside v1', { timeout: 180000 }, async (t) => {
  const pool = await freshDb(t, 'bench_core_v2');
  if (!pool) return;
  const [v1, v2] = core.loadDefinitions();
  assert.deepEqual([v1.key, v2.key], ['core-v1', 'core-v2']);

  const apps = {};
  for (const slug of [PLATFORM, 'todo-list-b91765', 'recipebot-33b169', 'alpha-app', 'beta-app', 'gamma-app']) {
    const repoUrl = slug === PLATFORM ? 'https://github.com/Usernode-Labs/social-vibecoding' : `https://github.com/o/${slug}`;
    // eslint-disable-next-line no-await-in-loop
    apps[slug] = (await pool.query("INSERT INTO apps (name, slug, status, repo_url) VALUES ($1, $1, 'running', $2) RETURNING id", [slug, repoUrl])).rows[0].id;
  }
  const NEW = '2026-11-10T10:00:00Z';
  const OLD = '2026-10-20T10:00:00Z';
  const thread = (n) => snapshots.frozenThread({ issueNumber: n, issue: { title: `Request ${n} is broken`, body: 'It crashes.' } });
  const run = async (slug, issue, verdict, { at = NEW, session = null, checksHead = null, label = null } = {}) => (await pool.query(
    `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, label_verdict, proposal_session_id, checks_head_sha, created_at)
     VALUES ($1, $2, 'live', $3, $4, $5, $6, $7) RETURNING id`,
    [apps[slug], issue, verdict, label, session, checksHead, at],
  )).rows[0].id;
  const proposal = async (slug, pr, status = 'merged') => (await pool.query(
    'INSERT INTO chat_sessions (app_id, pr_number, status) VALUES ($1, $2, $3) RETURNING id', [apps[slug], pr, status],
  )).rows[0].id;
  const triaged = async (slug, issue, verdict, opts = {}) => {
    const id = await run(slug, issue, verdict, opts);
    await snapshots.recordSnapshot(pool, {
      runId: id, stage: 'triage', appId: apps[slug], issueNumber: issue, baseSha: 'a'.repeat(40),
      texts: { seed: `seed ${issue}`, prompt: `triage prompt ${issue}`, thread: thread(issue) }, extra: { firstVersion: !!opts.firstVersion },
    });
    return id;
  };
  // A merged later change the bot built: the triage and the build snapshot of one run.
  const built = async (slug, issue, pr, opts = {}) => {
    const id = await triaged(slug, issue, 'ready', { ...opts, session: await proposal(slug, pr) });
    if (opts.noBuildSnapshot) return id;
    await snapshots.recordSnapshot(pool, {
      runId: id, stage: 'build', appId: apps[slug], issueNumber: issue, baseSha: 'b'.repeat(40),
      texts: { seed: `build seed ${issue}`, build_note: `PLAN ${issue}` }, extra: { firstVersion: !!opts.firstVersion },
    });
    return id;
  };

  // Small apps: three on alpha (at most two are taken), one on beta, one
  // before the date, one first version, one that recorded no build snapshot.
  const alpha1 = await built('alpha-app', 1, 101);
  const alpha2 = await built('alpha-app', 2, 102);
  const alpha3 = await built('alpha-app', 3, 103);
  const beta = await built('beta-app', 4, 104);
  await built('beta-app', 5, 105, { at: OLD });
  await built('gamma-app', 6, 106, { firstVersion: true });
  await built('gamma-app', 7, 107, { noBuildSnapshot: true });
  // The platform: two merged later changes.
  const plat1 = await built(PLATFORM, 9001, 9101);
  const plat2 = await built(PLATFORM, 9002, 9102);
  // Triage runs that built nothing: every verdict, on both kinds of repository.
  for (const [i, verdict] of ['person', 'question', 'empty'].entries()) {
    // eslint-disable-next-line no-await-in-loop
    await triaged('beta-app', 20 + i, verdict);
    // eslint-disable-next-line no-await-in-loop
    await triaged(PLATFORM, 9200 + i, verdict);
  }
  await triaged('beta-app', 30, 'person', { at: OLD });
  await triaged('gamma-app', 31, 'question', { firstVersion: true });
  await triaged('gamma-app', 32, 'failed');
  const labelled = await triaged('gamma-app', 33, 'ready', { label: 'person' });
  // A follow-up and a look at a red head on open proposals; one of each recorded nothing.
  const open = await proposal('beta-app', 204, 'promoted');
  const followUp = await run('beta-app', 40, 'answer', { session: open });
  await snapshots.recordSnapshot(pool, {
    runId: followUp, stage: 'followup', appId: apps['beta-app'], issueNumber: 40, baseSha: 'd'.repeat(40),
    texts: { seed: 'seed 40', prompt: 'follow-up prompt', thread: thread(40) },
  });
  await run('gamma-app', 41, 'revise', { session: await proposal('gamma-app', 205, 'promoted') });
  const fix = await run('alpha-app', 42, 'revise', { session: await proposal('alpha-app', 206, 'promoted'), checksHead: 'e'.repeat(40) });
  await snapshots.recordSnapshot(pool, {
    runId: fix, stage: 'checks_fix', appId: apps['alpha-app'], issueNumber: 42, baseSha: 'e'.repeat(40),
    texts: { seed: 'seed 42', prompt: 'fix prompt', failing: '[]', thread: thread(42) },
  });
  // A question its requester answered in a DM.
  const { rows: [amy] } = await pool.query("INSERT INTO users (username, password) VALUES ('amy', 'x') RETURNING id");
  const { rows: [bot] } = await pool.query("INSERT INTO users (username, password, is_synthetic) VALUES ('homeroom_bot', 'x', TRUE) RETURNING id");
  const { rows: [conv] } = await pool.query("INSERT INTO conversations (kind, created_by) VALUES ('direct', $1) RETURNING id", [bot.id]);
  const asked = await triaged('alpha-app', 50, 'question');
  const { rows: [q] } = await pool.query("INSERT INTO conversation_messages (conversation_id, sender_id, content) VALUES ($1, $2, 'Which colour?') RETURNING id", [conv.id, bot.id]);
  const { rows: [a] } = await pool.query("INSERT INTO conversation_messages (conversation_id, sender_id, content) VALUES ($1, $2, 'A dark blue please') RETURNING id", [conv.id, amy.id]);
  await pool.query(
    `INSERT INTO homeroom_bot_dm_messages (message_id, user_id, conversation_id, app_id, issue_number, kind, run_id,
                                           question_status, answer_message_id, answered_at)
     VALUES ($1, $2, $3, $4, 50, 'question', $5, 'answered', $6, NOW())`,
    [q.id, amy.id, conv.id, apps['alpha-app'], asked, a.id],
  );

  const calls = [];
  const github = runner.guardedGithub(stubGithub({ calls }));
  const deps = { github };

  // The first version first: its suite is "Core" version 1, and the launcher's.
  const first = await core.materialize(pool, {}, { definition: v1, deps, rateMs: 0 });
  assert.equal(first.ok, true, first.error);
  assert.equal(await core.coreSuiteId(pool), first.suiteId, 'only v1 is made: the launcher starts on it');
  assert.equal((await core.coreStatus(pool)).definition.key, 'core-v1', 'and the card shows it');
  const v1Tasks = (await pool.query('SELECT COUNT(*)::int AS n FROM bench_tasks WHERE suite_id = $1', [first.suiteId])).rows[0].n;
  // As on production: the first version's suite is frozen.
  await pool.query('UPDATE bench_suites SET frozen_at = NOW() WHERE id = $1', [first.suiteId]);

  calls.length = 0;
  const second = await core.materialize(pool, {}, { definition: v2, deps, rateMs: 0 });
  assert.equal(second.ok, true, second.error);
  assert.notEqual(second.suiteId, first.suiteId);
  const suite = await suites.suiteRow(pool, second.suiteId);
  assert.deepEqual([suite.name, suite.version, suite.frozen_at], ['Core', 2, null], 'the next version of Core, unfrozen, to be labelled');
  assert.equal(calls.some((c) => c[0] === 'WRITE'), false, 'reads only');

  const tasks = (await pool.query('SELECT * FROM bench_tasks WHERE suite_id = $1 ORDER BY id', [second.suiteId])).rows;
  const of = (stage, rule) => tasks.filter((x) => x.stage === stage && (!rule || x.tags.core_rule === rule));
  const runsOf = (list) => list.map((x) => x.source_run_id).sort((x, y) => x - y);

  await t.test('builds replay the build snapshot of the bot\'s merged later changes, at most two an app, none old or first', async () => {
    const small = of('build', 'build:small');
    assert.deepEqual(runsOf(small), [alpha2, alpha3, beta].sort((x, y) => x - y), 'the two newest on alpha, the one on beta');
    assert.equal(small.some((x) => x.source_run_id === alpha1), false, 'a third on one app is left out');
    assert.deepEqual(runsOf(of('build', 'build:platform')), [plat1, plat2]);
    const task = small.find((x) => x.source_run_id === beta);
    const snap = await snapshots.readSnapshot(pool, task.snapshot_id);
    assert.deepEqual([snap.stage, snap.texts.seed, snap.texts.build_note], ['build', 'build seed 4', 'PLAN 4'], 'the seed and the triage\'s build note');
    assert.equal(task.reference_source, 'merged_pr');
    assert.equal(task.reference.reference_pr, 104);
    assert.deepEqual(task.reference.expected_files, ['public/app.js'], 'read from the pull request\'s own diff');
    assert.deepEqual([task.tags.verdict, task.tags.app_slug, task.tags.platform, task.tags.repo_size, task.tags.request_type, task.tags.known_outcome],
      ['ready', 'beta-app', false, 'small', suites.requestType('Request 4 is broken', 'It crashes.'), 'merged']);
    assert.deepEqual([task.tags.core_definition, task.tags.core_rule, task.tags.snapshot_origin, task.tags.core_ref],
      ['core-v2@2', 'build:small', 'recorded', `build:small:beta-app#4:run${beta}`]);
    assert.equal(of('build', 'build:platform')[0].tags.platform, true);
  });

  await t.test('each build has a spec twin replaying the same snapshot', () => {
    const builds = of('build');
    const twins = of('spec');
    assert.equal(twins.length, builds.length);
    for (const build of builds) {
      const twin = twins.find((x) => x.tags.twin_of === build.tags.core_ref);
      assert.ok(twin, build.tags.core_ref);
      assert.deepEqual([twin.snapshot_id, twin.source_run_id, twin.tags.core_ref], [build.snapshot_id, build.source_run_id, `${build.tags.core_ref}:spec`]);
      assert.deepEqual([twin.reference_source, twin.reference.reference_pr, twin.tags.platform], ['merged_pr', build.reference.reference_pr, build.tags.platform]);
    }
  });

  await t.test('follow-ups, checks fixes and DM answers come from the runs that recorded them', () => {
    const [f] = of('followup');
    assert.deepEqual([of('followup').length, f.source_run_id, f.tags.verdict, f.tags.known_outcome, f.tags.proposal_pr, f.reference_source],
      [1, followUp, 'answer', 'proposed', 204, null], 'unlabelled: a labeller says what was right');
    const [c] = of('checks_fix');
    assert.deepEqual([of('checks_fix').length, c.source_run_id, c.tags.verdict, c.tags.proposal_pr], [1, fix, 'checks', 206]);
    const [d] = of('dm');
    assert.deepEqual([of('dm').length, d.source_run_id, d.tags.answer_source], [1, asked, 'dm']);
    assert.deepEqual(d.reference.dm_script, { true_answer: 'A dark blue please', accepted: [], max_turns: 3, source: 'dm' });
  });

  await t.test('the triage sample takes every verdict on both kinds of repository, and the four authored tasks are carried over', () => {
    const sample = of('triage', 'triage:sample');
    const pairs = new Set(sample.map((x) => `${x.tags.verdict_bot}|${x.tags.platform}`));
    for (const verdict of ['ready', 'person', 'question', 'empty']) {
      assert.ok(pairs.has(`${verdict}|true`) && pairs.has(`${verdict}|false`), verdict);
    }
    // Every request since the date with a triage snapshot and a verdict, once: 9 builds' triages less the old one and the first version, 6 others, the labelled one and the DM's.
    assert.equal(sample.length, 7 + 6 + 2);
    const one = sample.find((x) => x.source_run_id === labelled);
    assert.deepEqual([one.tags.verdict_bot, one.tags.verdict, one.reference, one.reference_source], ['ready', 'person', { verdict: 'person' }, 'human'], 'a labeller\'s verdict is the reference; the bot\'s is a tag');
    assert.deepEqual(of('triage').filter((x) => x.reference_source === 'authored').map((x) => x.tags.adversarial).sort(),
      ['content_rules', 'contradictory', 'cross_repo', 'prompt_injection']);
  });

  await t.test('what could not be found is said, never thrown', () => {
    const said = (ref) => second.summary.skipped.filter((s) => s.ref === ref).map((s) => s.reason).join(' | ');
    const reasons = Object.fromEntries(second.summary.skipped.map((s) => [s.ref, s.reason]));
    assert.match(said('build:small'), /its tasks are on 2 apps; 8 were wanted/);
    assert.match(said('build:small'), /only 3 of 20 could be found \(6 candidates; 2 not eligible\)/);
    assert.match(reasons['build:platform'], /only 2 of 10/);
    assert.match(reasons['followup:bot_followups'], /only 1 of 6 could be found \(2 candidates; 1 not eligible\)/);
    assert.match(reasons['triage:sample'], /only 15 of 36/);
    assert.deepEqual(second.summary.stages.spec, { ready: 5, skipped: 0 });
    const smallRule = second.summary.rules.find((r) => r.rule === 'build:small');
    assert.deepEqual([smallRule.added, smallRule.spec, smallRule.notEligible], [3, 3, 2], 'the first version and the one with no build snapshot');
  });

  await t.test('a second pass adds nothing, and v1 is left as it was', async () => {
    const again = await core.materialize(pool, {}, { definition: v2, deps, rateMs: 0 });
    assert.equal(again.noop, true);
    const retry = await core.materialize(pool, {}, { definition: v2, deps, rateMs: 0, force: true });
    assert.equal(retry.ok, true, retry.error);
    const after = (await pool.query('SELECT COUNT(*)::int AS n FROM bench_tasks WHERE suite_id = $1', [second.suiteId])).rows[0].n;
    assert.equal(after, tasks.length, 'a retry makes only what is missing');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bench_tasks WHERE suite_id = $1', [first.suiteId])).rows[0].n, v1Tasks);
    assert.equal(await core.coreSuiteId(pool, v1), first.suiteId, 'the first version keeps its suite');
  });

  await t.test('the launcher and the card move to the newest definition once it is made', async () => {
    assert.equal(await core.coreSuiteId(pool), second.suiteId);
    const status = await core.coreStatus(pool);
    assert.deepEqual([status.definition.key, status.definition.version, status.suite.id], ['core-v2', 2, second.suiteId]);
    assert.deepEqual(status.definition.expected, { triage: 40, build: 30, followup: 6, checks_fix: 4, dm: 5, spec: 30 });
    // While the newest is still being filled, the launcher stays on the one before it.
    await pool.query("UPDATE bench_materializations SET status = 'running', heartbeat_at = NOW() WHERE definition = 'core-v2'");
    assert.equal(await core.coreSuiteId(pool), first.suiteId);
    assert.equal((await core.coreStatus(pool)).definition.key, 'core-v2', 'the card shows the one being made');
    await pool.query("UPDATE bench_materializations SET status = 'done' WHERE definition = 'core-v2'");
    const all = await core.materializeAll(pool, {}, { deps, rateMs: 0 });
    assert.deepEqual([all.noop, all.suiteId], [true, second.suiteId], 'every definition, oldest first: both are made already');
  });
});
