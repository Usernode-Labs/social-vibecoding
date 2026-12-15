'use strict';

// A configuration as an arm of a core benchmark run (`config:<version id>`,
// services/bench/arms.js), against the FULL PostgreSQL schema: a launch
// takes configurations beside models and prices each turn of a trial at its
// own model; the lane hands every trial its recipe's model for the trial's
// stage; the build trials of the arms that plan alike build from one plan,
// written once by the first to need it (runner.sharedLaterBuild), and arms
// that plan differently never meet on one; a maker that writes no spec
// leaves the plan to the next trial; and the run's report says what the
// plan and the build each cost, counting a shared plan for every arm that
// built from it (report.stageParts).
//
// Skips when no database is reachable, unless TEST_DATABASE_URL insists.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { asTransition } = require('./lib/as-transition');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const HELPER = 'z-ai/glm-5.3-flash';
const OPUS = 'anthropic/claude-opus-5.5';
const BUILDER_A = 'deepseek/deepseek-v4.1-flash-1214';
const BUILDER_B = 'deepseek/deepseek-v4.1-flash-1017';

test('configurations as arms of a core run, against the full PostgreSQL schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `bench_plan_arms_${crypto.randomBytes(6).toString('hex')}`;
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });

  const lane = require('../src/services/bench/lane');
  const runner = require('../src/services/bench/runner');
  const report = require('../src/services/bench/report');
  const suites = require('../src/services/bench/suites');
  const sharedPlans = require('../src/services/bench/shared-plans');
  const snapshots = require('../src/services/homeroom-bot-snapshots');
  const bot = require('../src/services/homeroom-bot');
  const live = require('../src/services/homeroom-bot-live');

  const realBuild = live.buildAndPropose;
  const realSees = live.buildSeesImages;
  t.after(async () => {
    live.buildAndPropose = realBuild;
    live.buildSeesImages = realSees;
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const { rows: [app] } = await pool.query(
    "INSERT INTO apps (name, slug, status, repo_url) VALUES ('Todo', 'todo', 'running', 'https://github.com/o/todo') RETURNING id",
  );
  const { rows: [user] } = await pool.query(
    "INSERT INTO users (username, password, is_synthetic) VALUES ('homeroom_bench', 'x', TRUE) RETURNING id, username",
  );
  // The catalog's prices, as agent-models.js keeps them: per token.
  const priced = (id, prompt, completion, read) => ({ id, name: id, context_length: 400000, pricing: { prompt: String(prompt / 1e6), completion: String(completion / 1e6), input_cache_read: String(read / 1e6) } });
  await pool.query(
    `INSERT INTO openrouter_model_catalog (id, models, fetched_at) VALUES (TRUE, $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET models = EXCLUDED.models, fetched_at = NOW()`,
    [JSON.stringify([priced(OPUS, 4, 20, 0.2), priced(BUILDER_A, 0.15, 0.6, 0.003), priced(BUILDER_B, 0.026, 0.26, 0.001), priced(HELPER, 0.074, 0.24, 0.02)])],
  );
  const { suite } = await suites.createSuite(pool, { name: 'plan arms' });
  for (let i = 1; i <= 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { rows: [r] } = await pool.query(
      "INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict) VALUES ($1, $2, 'shadow', 'ready') RETURNING id", [app.id, i],
    );
    for (const stage of ['triage', 'build']) {
      // eslint-disable-next-line no-await-in-loop
      await snapshots.recordSnapshot(pool, { runId: r.id, stage, appId: app.id, issueNumber: i, baseSha: 'a'.repeat(40), texts: { seed: `s${i}`, prompt: `p${i}`, build_note: `n${i}` } });
      // eslint-disable-next-line no-await-in-loop
      await suites.addTaskFromRun(pool, { suiteId: suite.id, runId: r.id, stage });
    }
  }
  const config = async (key, models, extra = {}) => {
    const { rows: [row] } = await pool.query(
      `INSERT INTO bot_config_versions (key, label, version, recipe, role, scope)
       VALUES ($1, $2, 1, $3, $4, 'later') RETURNING id`,
      [key, extra.label || key, JSON.stringify({ models, reviewer: extra.reviewer || null, pack: null, ...(extra.effort ? { effort: extra.effort } : {}) }), extra.role || 'side'],
    );
    return `config:${row.id}`;
  };
  // Two that plan alike (Opus) and build differently; one that plans for
  // itself; one that plans on Opus at another effort.
  const opusA = await config('opus-a', { triage: HELPER, spec: OPUS, build: BUILDER_A, followup: HELPER }, { label: 'Opus plans, 1214 builds', reviewer: { model: OPUS, maxRounds: 2, budgetMinutes: 20 } });
  const opusB = await config('opus-b', { triage: HELPER, spec: OPUS, build: BUILDER_B });
  const self = await config('self', { triage: HELPER, spec: BUILDER_A, build: BUILDER_A });
  const opusLow = await config('opus-low', { triage: HELPER, spec: OPUS, build: BUILDER_A }, { effort: { spec: 'low' } });
  const retired = await config('old', { triage: HELPER, spec: OPUS, build: HELPER }, { role: 'retired' });

  let run;
  let trials;
  const settings = await bot.readSettings(pool);
  const contextOf = async (trialId, over = {}) => lane.studioContext(pool, {}, { ...(await lane.loadTrialContext(pool, trialId)), ...over }, settings);

  await t.test('the configurations a run can take are listed by name, with their recipe in a line', async () => {
    const list = await lane.configArms(pool, [retired, 'a/b', 'config:999999']);
    const byId = new Map(list.map((c) => [c.id, c]));
    assert.ok([opusA, opusB, self, opusLow].every((id) => byId.has(id)), 'every side version');
    assert.ok(byId.has(retired), 'and a retired one a past run names');
    assert.equal((await lane.configArms(pool, [])).some((c) => c.id === retired), false, 'never a retired one otherwise');
    assert.equal(byId.has('config:999999'), false);
    const a = byId.get(opusA);
    assert.equal(a.label, 'Opus plans, 1214 builds v1');
    assert.deepEqual([a.scope, a.scopeLabel, a.role], ['later', 'Later changes', 'side']);
    assert.match(a.recipeLine, /spec claude-opus-5\.5 · build deepseek-v4\.1-flash-1214/);
  });

  await t.test('a launch takes configurations beside models, prices a build as its plan and its build, and shares plans unless told not to', async () => {
    const gone = await lane.estimateRun(pool, { suiteId: suite.id, models: ['config:999999'], stages: ['build'] });
    assert.equal(gone.status, 404);
    assert.match(gone.error, /No configuration version 999999/);

    const est = await lane.estimateRun(pool, { suiteId: suite.id, models: [opusA, self], stages: ['build'] });
    assert.equal(est.ok, true, est.error);
    assert.equal(est.trials, 4);

    const launched = await lane.launchRun(pool, {
      suiteId: suite.id, models: [opusA, opusB, self, opusLow, BUILDER_A], stages: ['triage', 'build'], repeats: 1, capUsd: 40,
    });
    assert.equal(launched.ok, true, launched.error);
    run = launched.run;
    assert.equal(run.shared_plans, true, 'on by default');
    assert.equal(run.baseline_model, opusA);
    ({ rows: trials } = await pool.query(
      `SELECT tr.id, tr.task_id, tr.model, tr.status, tr.est_cost_usd::float8 AS est, t.stage
         FROM bench_trials tr JOIN bench_tasks t ON t.id = tr.task_id WHERE tr.run_id = $1 ORDER BY tr.id`, [run.id],
    ));
    assert.equal(trials.length, 2 * 2 * 5);
    assert.ok(trials.every((x) => x.status === 'pending'), 'every stage applies to a configuration');
    const estOf = (model, stage) => trials.find((x) => x.model === model && x.stage === stage).est;
    assert.ok(estOf(opusA, 'build') > estOf(self, 'build'), 'an Opus plan costs more than the builder\'s own');
    assert.ok(estOf(opusA, 'build') > estOf(BUILDER_A, 'build'), 'and more than the builder alone, which a model arm is priced as');
    assert.equal(estOf(opusA, 'triage'), estOf(self, 'triage'), 'a triage is its triage model\'s, whatever plans');

    const off = await lane.launchRun(pool, { suiteId: suite.id, models: [opusA, opusB], stages: ['build'], capUsd: 10, sharedPlans: false });
    assert.equal(off.run.shared_plans, false);
    const { rows: [one] } = await pool.query('SELECT id FROM bench_trials WHERE run_id = $1 LIMIT 1', [off.run.id]);
    assert.equal((await contextOf(one.id)).sharedPlan, undefined, 'every trial writes its own');
    await pool.query("UPDATE bench_runs SET status = 'cancelled' WHERE id = $1", [off.run.id]);
  });

  const trialOf = (model, stage, n = 0) => trials.filter((x) => x.model === model && x.stage === stage)[n];

  await t.test('the lane hands a trial its recipe\'s models, and a build the plan it shares: one key for the arms that plan alike', async () => {
    const a = await contextOf(trialOf(opusA, 'build').id);
    assert.deepEqual(a.stageModels, { triage: HELPER, spec: OPUS, build: BUILDER_A, followup: HELPER });
    // The recipe's own rule for each stage's CLI: with none named, the
    // model's (live.recipeHarness), as a live build of it runs.
    assert.equal(a.harnessOf(OPUS, null, 'spec'), live.recipeHarness(OPUS, null));
    assert.equal(a.harnessOf(BUILDER_A, null, 'build'), live.recipeHarness(BUILDER_A, null));
    assert.equal(a.harnessOf.named('build'), null);
    assert.deepEqual(a.sharedPlan.planning, { model: OPUS, effort: 'medium', clockMs: null, pack: null, tweaks: [], harness: 'claude' },
      'in Claude Code at medium effort, as a live build\'s Opus plan');
    const b = await contextOf(trialOf(opusB, 'build').id);
    assert.equal(b.sharedPlan.key, a.sharedPlan.key, 'Opus plans both: one plan');
    const keys = [];
    for (const model of [self, opusLow, BUILDER_A]) {
      // eslint-disable-next-line no-await-in-loop
      keys.push((await contextOf(trialOf(model, 'build').id)).sharedPlan.key);
    }
    assert.equal(new Set([a.sharedPlan.key, keys[0], keys[1]]).size, 3, 'another planner, another effort: each its own');
    assert.equal(keys[2], keys[0], 'a model arm plans as the configuration that plans and builds on that model does');
    const model = await contextOf(trialOf(BUILDER_A, 'build').id);
    assert.equal(model.stageModels, undefined, 'a model arm has no recipe');
    assert.deepEqual(model.sharedPlan.planning, { model: BUILDER_A, effort: null, clockMs: null, pack: null, tweaks: [], harness: 'auto' });
    assert.equal((await contextOf(trialOf(opusA, 'triage').id)).sharedPlan, undefined, 'only a build has a plan');
    assert.equal((await contextOf(trialOf(opusA, 'build').id, { run_kind: 'studio' })).sharedPlan, undefined, 'a studio run shares its first versions\' plans its own way');
  });

  // A build trial's stage as the lane runs it, its turns stubbed: a build
  // writes its own spec (handing it over the moment it exists) unless it is
  // given one, and says what each part cost.
  const seen = [];
  const noSpec = new Set();
  live.buildSeesImages = async () => false;
  live.buildAndPropose = async (a) => {
    seen.push({ trialId: a.origin.trialId, model: a.model, specModel: a.specModel || null, presetSpec: a.presetSpec || null, review: !!a.review });
    if (!a.presetSpec && noSpec.has(a.origin.trialId)) return { ok: false, error: 'the spec turn ran past its time limit' };
    const stageCosts = {};
    let specMd = a.presetSpec || null;
    if (!specMd) {
      specMd = `# Plan by ${a.specModel || a.model}`;
      await a.onSpec?.({ specMd, specHtml: '<main>Plan</main>' });
      stageCosts.spec = { usd: 0.5, model: a.specModel || a.model, inputTokens: 1000, outputTokens: 100 };
    }
    stageCosts.build = { usd: 0.1, model: a.model, inputTokens: 400, outputTokens: 40 };
    return { ok: true, sessionId: null, costUsd: specMd === a.presetSpec ? 0.1 : 0.6, specMd, stageCosts };
  };
  const github = runner.guardedGithub({
    isEnabled: () => true,
    async getBranchSha() { return 'f'.repeat(40); },
    async ensureBranchAtSha() {},
    async deleteBenchBranch() { return true; },
    async compareFiles() { return { files: [{ filename: 'app.js', status: 'modified' }], diff: 'diff --git a/app.js b/app.js\n+x', complete: true, truncated: false }; },
  });
  const runBuild = async (trial, over = {}) => {
    const row = await lane.loadTrialContext(pool, trial.id);
    const studio = await lane.studioContext(pool, {}, row, settings);
    return runner.runStage({
      pool, config: {}, stage: 'build', task: { id: row.task_id, stage: 'build', reference: {}, tags: {} },
      snapshot: await snapshots.readSnapshot(pool, row.snapshot_id),
      model: studio.stageModels ? runner.stageModelOf(studio.stageModels, 'build') : row.model,
      user, app: { id: app.id, slug: 'todo', name: 'Todo', repo_url: 'https://github.com/o/todo' }, repo: { owner: 'o', repo: 'todo' },
      trial: { id: row.id, run_id: row.run_id, attempt: row.attempt },
      deps: {
        github, worker: {}, sessions: {}, activeWorkers: new Set(), sharedPlanWait: { waitMs: 5000, pollMs: 10 },
        agentTurn: { async resolveCodexRuntimeContext() { return {}; } },
      },
      budgets: { turnMs: 60000, buildMs: 60000, specMs: 60000 }, title: 'bench', ...studio, ...over,
    });
  };
  const record = async (trial, out) => asTransition(pool,
    "UPDATE bench_trials SET status = $2, cost_usd = $3, parsed = $4::jsonb, finished_at = NOW() WHERE id = $1",
    [trial.id, out.status, out.cost_usd ?? null, JSON.stringify(out.parsed || {})]);

  await t.test('the first build to need a plan writes it and builds; the arm that plans alike builds from that spec, with no spec turn of its own', async () => {
    const a = trialOf(opusA, 'build');
    const b = trialOf(opusB, 'build');
    const made = await runBuild(a);
    assert.equal(made.status, 'ok', made.error);
    assert.deepEqual(seen[0], { trialId: a.id, model: BUILDER_A, specModel: OPUS, presetSpec: null, review: false },
      'Opus plans, the builder builds, and a later change has no review whatever the recipe\'s reviewer');
    const plan = made.parsed.sharedPlan;
    assert.deepEqual(plan, { id: plan.id, key: (await contextOf(a.id)).sharedPlan.key, made: true, makerTrialId: a.id });
    const row = await sharedPlans.readById(pool, plan.id);
    assert.deepEqual([row.status, row.specMd, row.specHtml, row.makerTrialId], ['ready', `# Plan by ${OPUS}`, '<main>Plan</main>', a.id]);
    assert.equal(made.parsed.costParts.spec.usd, 0.5);

    const shared = await runBuild(b);
    assert.equal(shared.status, 'ok', shared.error);
    assert.deepEqual(seen[1], { trialId: b.id, model: BUILDER_B, specModel: OPUS, presetSpec: `# Plan by ${OPUS}`, review: false });
    assert.deepEqual(shared.parsed.sharedPlan, { id: plan.id, key: plan.key, made: false, makerTrialId: a.id });
    assert.equal(shared.parsed.costParts.spec, undefined, 'it paid for no plan');
    assert.equal(shared.cost_usd, 0.1);
    await record(a, made);
    await record(b, shared);

    // The arm that plans for itself never meets them.
    const own = await runBuild(trialOf(self, 'build'));
    assert.equal(seen[2].presetSpec, null);
    assert.equal(seen[2].specModel, null, 'one model plans and builds');
    assert.notEqual(own.parsed.sharedPlan.id, plan.id);
    assert.equal(own.parsed.sharedPlan.made, true);
    await record(trialOf(self, 'build'), own);
  });

  await t.test('a waiter builds from the plan the moment its maker hands it over; a maker that writes no spec leaves the plan to the next trial', async () => {
    const a = trialOf(opusA, 'build', 1);
    const b = trialOf(opusB, 'build', 1);
    // The maker's spec turn times out: the plan is failed, not left waiting.
    noSpec.add(a.id);
    const failed = await runBuild(a);
    assert.equal(failed.status, 'timeout');
    assert.equal(failed.parsed.sharedPlan.made, true);
    assert.deepEqual([(await sharedPlans.readById(pool, failed.parsed.sharedPlan.id)).status], ['failed']);
    // The next trial that needs it writes its own, and its plan is the one shared.
    const took = await runBuild(b);
    assert.equal(took.status, 'ok', took.error);
    assert.deepEqual(took.parsed.sharedPlan, { id: failed.parsed.sharedPlan.id, key: failed.parsed.sharedPlan.key, made: true, makerTrialId: b.id });
    assert.equal(seen[seen.length - 1].presetSpec, null);
    assert.equal((await sharedPlans.readById(pool, took.parsed.sharedPlan.id)).status, 'ready');
    await record(a, failed);
    await record(b, took);

    // A trial that waits and is cancelled stops, and says why.
    const low = trialOf(opusLow, 'build');
    const key = (await contextOf(low.id)).sharedPlan.key;
    await sharedPlans.claim(pool, { runId: run.id, taskId: low.task_id, key, trialId: a.id });
    const stopped = await runBuild(low, { skipCheck: async () => 'cancelled by an admin' });
    assert.equal(stopped.status, 'cancelled');
    assert.match(stopped.error, /^shared plan: cancelled by an admin/);
    assert.deepEqual([stopped.parsed.built, stopped.parsed.sharedPlan.made], [false, false]);
  });

  await t.test('the report says what the plan and the build each cost, and counts a shared plan for every arm that built from it', async () => {
    const out = await report.runReport(pool, run.id);
    const row = (model) => out.rows.find((r) => r.stage === 'build' && r.model === model);
    const a = row(opusA).stageParts;
    assert.deepEqual([a.parts.spec.trials, a.parts.spec.usd, a.parts.spec.shared, a.parts.spec.models], [1, 0.5, 0, [OPUS]]);
    assert.deepEqual([a.parts.build.trials, a.parts.build.models], [1, [BUILDER_A]]);
    const b = row(opusB).stageParts;
    assert.deepEqual([b.parts.spec.trials, b.parts.spec.usd, b.parts.spec.shared], [2, 1, 1], 'the plan it wrote, and the one it built from');
    assert.deepEqual(b.parts.build.models, [BUILDER_B]);
    assert.deepEqual(b.withPlan, { trials: 2, usd: 1.2, avgUsd: 0.6 }, '$0.10 + the shared $0.50, and the $0.60 it paid whole');
    assert.equal(row(opusB).costPerAttempt, 0.35, 'the trials\' own charge is untouched: the run paid for that plan once');
    assert.deepEqual(row(self).stageParts.parts.spec.models, [BUILDER_A]);
    assert.equal(out.rows.find((r) => r.stage === 'triage' && r.model === opusA).stageParts, null, 'a triage keeps no parts');

    // The connector's aggregates carry the same, and no trial's id.
    const agg = await report.runAggregates(pool, run.id, {});
    const cell = agg.cells.find((c) => c.stage === 'build' && c.model === opusB);
    assert.deepEqual(cell.stageParts, b);
    assert.equal(JSON.stringify(cell.stageParts).includes('makerTrialId'), false);
  });
});
