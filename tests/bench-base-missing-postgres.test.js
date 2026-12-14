'use strict';

// A benchmark task whose commit is not in its app's repository, against the
// FULL PostgreSQL schema: the migration bench-trial-base-missing.sql says
// the trials recorded as platform faults for it again as `base_missing`
// (only those whose error is the git host's answer for the task's own
// commit), the connector's results count them apart and name no app, and a
// launch reports the tasks that will not start until a later trial of one
// starts. The runner's side and the arithmetic are in
// tests/bench-base-missing.test.js.
//
// Skips when no database is reachable, unless TEST_DATABASE_URL insists.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const MIGRATION = path.join(__dirname, '..', 'src', 'db', 'migrations', 'bench-trial-base-missing.sql');

const A = 'z-ai/glm-5.3-flash';
const B = 'anthropic/claude-sonnet-5.5';

test('a task that cannot start, against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `bench_base_missing_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const suites = require('../src/services/bench/suites');
  const snapshots = require('../src/services/homeroom-bot-snapshots');
  const report = require('../src/services/bench/report');
  const lane = require('../src/services/bench/lane');

  // Two apps: one rebuilt on the git host with no history, one that never moved.
  const { rows: [gym] } = await pool.query(
    "INSERT INTO apps (name, slug, status, repo_url) VALUES ('Gym', 'gym-tracker-9de81f', 'running', 'https://git.onhomeroom.com/apps/gym-tracker-9de81f') RETURNING id",
  );
  const { rows: [sands] } = await pool.query(
    "INSERT INTO apps (name, slug, status, repo_url) VALUES ('Sands', 'falling-sands', 'running', 'https://github.com/o/falling-sands') RETURNING id",
  );
  await pool.query(
    `INSERT INTO git_host_moves (app_id, repo_url, main_sha, outcome, applied_at)
     VALUES ($1, 'https://git.onhomeroom.com/apps/gym-tracker-9de81f', $2, 'recovered', NOW() - INTERVAL '40 days')`,
    [gym.id, '9'.repeat(40)],
  );
  const { suite } = await suites.createSuite(pool, { name: 'base missing' });
  const shaOf = (issue) => crypto.createHash('sha1').update(String(issue)).digest('hex');
  const task = async (app, stage, issue) => {
    const { rows: [r] } = await pool.query(
      "INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict) VALUES ($1, $2, 'shadow', 'ready') RETURNING id", [app.id, issue],
    );
    await snapshots.recordSnapshot(pool, {
      runId: r.id, stage, appId: app.id, issueNumber: issue, baseSha: shaOf(issue), texts: { seed: `Issue #${issue}`, prompt: 'p' },
    });
    const out = await suites.addTaskFromRun(pool, { suiteId: suite.id, runId: r.id, stage });
    assert.ok(out.ok, JSON.stringify(out));
    return out.task.id;
  };
  const gymTriage = await task(gym, 'triage', 101);
  const gymBuild = await task(gym, 'build', 102);
  const sandsTriage = await task(sands, 'triage', 103);
  const other = await task(sands, 'triage', 104);

  const { rows: [run] } = await pool.query(
    `INSERT INTO bench_runs (suite_id, models, baseline_model, stages, repeats, cap_usd, spent_usd, status)
     VALUES ($1, ARRAY[$2, $3], $2, ARRAY['triage','build'], 1, 5, 0.6, 'done') RETURNING id`,
    [suite.id, A, B],
  );
  const trial = async (taskId, model, status, { cost = null, error = null, deterministic = null, finished = 'NOW()', attempt = 1 } = {}) => {
    const { rows: [tr] } = await pool.query(
      `INSERT INTO bench_trials (run_id, task_id, model, attempt, status, item_token, cost_usd, error, deterministic, duration_ms, finished_at)
       VALUES ($1, $2, $3, $9, $4, $5, $6, $7, $8::jsonb, 1000, ${finished}) RETURNING id`,
      [run.id, taskId, model, status, crypto.randomBytes(12).toString('base64url'), cost, error, deterministic ? JSON.stringify(deterministic) : null, attempt],
    );
    return tr.id;
  };
  // As runs 346 and 347 recorded them: platform faults, in a triage's words and a build's.
  const legacyTriage = await trial(gymTriage, A, 'infra_fail', { error: `branch: Commit ${shaOf(101)} not found`, finished: "NOW() - INTERVAL '2 hours'" });
  await trial(gymTriage, B, 'infra_fail', { error: `branch: Commit ${shaOf(101)} not found`, finished: "NOW() - INTERVAL '2 hours'" });
  const legacyBuild = await trial(gymBuild, A, 'infra_fail', { error: `could not create its branch: Commit ${shaOf(102)} not found`, finished: "NOW() - INTERVAL '2 hours'" });
  await trial(gymBuild, B, 'infra_fail', { error: `could not create its branch: Commit ${shaOf(102)} not found`, finished: "NOW() - INTERVAL '2 hours'" });
  const neverMoved = await trial(sandsTriage, A, 'infra_fail', { error: `branch: Commit ${shaOf(103)} not found`, finished: "NOW() - INTERVAL '2 hours'" });
  // Left as faults: another commit than the task's, and another failure.
  const otherCommit = await trial(sandsTriage, B, 'infra_fail', { error: `branch: Commit ${shaOf(999)} not found` });
  const worker = await trial(other, A, 'infra_fail', { error: 'worker: the worker would not start' });
  // The two that ran.
  await trial(other, B, 'ok', { cost: 0.3, deterministic: { pass: true } });

  await t.test('the migration says the trials recorded as faults for this again, and leaves every other fault alone', async () => {
    // Its file, as a deployment applies it (the constraint and index are already in the template).
    await pool.query(fs.readFileSync(MIGRATION, 'utf8'));
    const { rows } = await pool.query('SELECT id, status, error FROM bench_trials WHERE run_id = $1 ORDER BY id', [run.id]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.equal(byId.get(legacyTriage).status, 'base_missing');
    assert.equal(byId.get(legacyTriage).error,
      `Could not start: the commit this task is pinned to (${shaOf(101).slice(0, 12)}) is not in gym-tracker-9de81f's repository on Homeroom's git host. `
      + 'gym-tracker-9de81f moved off GitHub, and this commit did not come across.');
    assert.equal(byId.get(legacyBuild).status, 'base_missing');
    assert.match(byId.get(legacyBuild).error, /^Could not start: .*gym-tracker-9de81f/);
    assert.equal(byId.get(neverMoved).error, `Could not start: the commit this task is pinned to (${shaOf(103).slice(0, 12)}) is not in falling-sands's repository.`);
    assert.equal(byId.get(otherCommit).status, 'infra_fail', 'not the task\'s commit');
    assert.equal(byId.get(worker).status, 'infra_fail');
    // The same sentences as the runner's.
    const runner = require('../src/services/bench/runner');
    assert.equal(byId.get(legacyTriage).error, runner.baseMissingReason({ slug: 'gym-tracker-9de81f', sha: shaOf(101), moved: true }));
    assert.equal(byId.get(neverMoved).error, runner.baseMissingReason({ slug: 'falling-sands', sha: shaOf(103), moved: false }));
    // Applied again it changes nothing.
    await pool.query(fs.readFileSync(MIGRATION, 'utf8'));
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM bench_trials WHERE status = 'base_missing'")).rows[0].n, 5);
    // The status is allowed, and nothing else new is.
    await assert.rejects(pool.query("UPDATE bench_trials SET status = 'gone' WHERE id = $1", [worker]), /bench_trials_status_check/);
  });

  await t.test('the connector\'s results count the tasks that could not start apart, name no app, and keep them out of every rate', async () => {
    const b = await report.runAggregates(pool, run.id, {});
    assert.deepEqual(b.couldNotStart, {
      trials: 5, tasks: 3, apps: 2, startedTasks: 2,
      note: "3 tasks on 2 apps could not start (5 trials): the commit each is pinned to is not in its app's repository on Homeroom's git host. "
        + 'They are no attempts: accuracy, pass^k, the paired differences and cost per attempt rest on the 2 tasks that started.',
    });
    const cell = (stage, model) => b.cells.find((c) => c.stage === stage && c.model === model);
    assert.deepEqual(cell('build', A).couldNotStart, { trials: 1, tasks: 1 });
    assert.equal(cell('build', A).infraRate, null, 'no attempt at all, so no fault rate');
    assert.equal(cell('build', A).costPerAttempt, null);
    const triageB = cell('triage', B);
    assert.deepEqual(triageB.couldNotStart, { trials: 1, tasks: 1 });
    assert.equal(triageB.infraRate, 0.5, 'one fault in the two attempts that started');
    assert.ok(triageB.failureReasons.some((r) => r.status === 'base_missing' && r.reason === report.BASE_MISSING_REASON));
    assert.doesNotMatch(JSON.stringify(b), /gym-tracker|falling-sands/);
    // The console's report names the apps.
    const full = await report.runReport(pool, run.id);
    assert.deepEqual(full.couldNotStart, { trials: 5, tasks: 3, apps: ['falling-sands', 'gym-tracker-9de81f'], startedTasks: 2 });
  });

  await t.test('a launch reports the tasks that will not start, until a later trial of one starts', async () => {
    const body = { suiteId: suite.id, models: [A, B], stages: ['triage', 'build'], repeats: 1, capUsd: 20 };
    const est = await lane.estimateRun(pool, body);
    assert.equal(est.ok, true, JSON.stringify(est));
    assert.equal(est.cannotStart.tasks, 3);
    assert.equal(est.cannotStart.trials, 6, 'three tasks on two models');
    assert.deepEqual(est.cannotStart.apps, [{ slug: 'gym-tracker-9de81f', tasks: 2 }, { slug: 'falling-sands', tasks: 1 }]);
    assert.equal(est.cannotStart.reason, lane.CANNOT_START_REASON);
    assert.equal(est.trials, 8, 'still planned: each stops in seconds and costs nothing');
    // The commit came back: a trial of the task started since.
    await trial(sandsTriage, A, 'model_fail', { cost: 0.01, error: 'unparseable: no verdict block', attempt: 2 });
    const after = await lane.estimateRun(pool, body);
    assert.equal(after.cannotStart.tasks, 2);
    assert.deepEqual(after.cannotStart.apps, [{ slug: 'gym-tracker-9de81f', tasks: 2 }]);
    // The launch says the same, before any trial is claimed.
    const launched = await lane.launchRun(pool, body);
    assert.equal(launched.ok, true);
    assert.equal(launched.cannotStart.tasks, 2);
    const { rows } = await pool.query('SELECT status FROM bench_trials WHERE run_id = $1', [launched.run.id]);
    assert.ok(rows.every((r) => r.status === 'pending'), 'nothing is marked or skipped up front');
  });
});
