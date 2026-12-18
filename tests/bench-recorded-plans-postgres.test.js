'use strict';

// A core benchmark run launched to build from RECORDED plans
// (services/bench/lane.js validateLaunch `recordedPlans`), against the FULL
// PostgreSQL schema: a configuration arm whose recipe plans as a task's
// recorded build did builds from the plan that build built from (the first
// spec version on its build session), with no spec turn of its own, and
// says so; an arm that plans differently, a model arm, and a task whose
// build kept no plan plan as they would have; a build from before runs named
// a configuration is read from its build snapshot; and the report counts
// what the recorded build paid for the plan.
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

test('a core run that builds from recorded plans, against the full PostgreSQL schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `bench_recorded_plans_${crypto.randomBytes(6).toString('hex')}`;
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });

  const lane = require('../src/services/bench/lane');
  const runner = require('../src/services/bench/runner');
  const report = require('../src/services/bench/report');
  const suites = require('../src/services/bench/suites');
  const snapshots = require('../src/services/homeroom-bot-snapshots');
  const bot = require('../src/services/homeroom-bot');
  const botConfigs = require('../src/services/bot-configs');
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
  const priced = (id, prompt, completion, read) => ({ id, name: id, context_length: 400000, pricing: { prompt: String(prompt / 1e6), completion: String(completion / 1e6), input_cache_read: String(read / 1e6) } });
  await pool.query(
    `INSERT INTO openrouter_model_catalog (id, models, fetched_at) VALUES (TRUE, $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET models = EXCLUDED.models, fetched_at = NOW()`,
    [JSON.stringify([priced(OPUS, 4, 20, 0.2), priced(BUILDER_A, 0.15, 0.6, 0.003), priced(BUILDER_B, 0.026, 0.26, 0.001), priced(HELPER, 0.074, 0.24, 0.02)])],
  );
  const config = async (key, models, extra = {}) => {
    const { rows: [row] } = await pool.query(
      `INSERT INTO bot_config_versions (key, label, version, recipe, role, scope)
       VALUES ($1, $1, 1, $2, $3, 'later') RETURNING id`,
      [key, JSON.stringify({ models, reviewer: null, pack: null, ...(extra.effort ? { effort: extra.effort } : {}) }), extra.role || 'retired'],
    );
    return row.id;
  };
  // The configuration the recorded builds ran: Opus plans, the old builder builds.
  const liveId = await config('live', { triage: HELPER, spec: OPUS, build: BUILDER_B }, { role: 'current' });
  // The arms: Opus plans and another model builds; the builder plans for
  // itself; Opus plans at another effort.
  const opusA = `config:${await config('opus-a', { triage: HELPER, spec: OPUS, build: BUILDER_A })}`;
  const self = `config:${await config('self', { triage: HELPER, spec: BUILDER_A, build: BUILDER_A })}`;
  const opusLow = `config:${await config('opus-low', { triage: HELPER, spec: OPUS, build: BUILDER_A }, { effort: { spec: 'low' } })}`;

  const { suite } = await suites.createSuite(pool, { name: 'recorded plans' });
  // Three recorded builds. The first built from a plan it wrote (and wrote a
  // second version after); the second kept none; the third is from before
  // runs named a configuration, and its snapshot says what planned it.
  const recorded = [];
  const specOf = (i) => `# The plan build ${i} built from`;
  for (let i = 1; i <= 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { rows: [session] } = await pool.query(
      "INSERT INTO chat_sessions (app_id, user_id, status) VALUES ($1, $2, 'merged') RETURNING id", [app.id, user.id],
    );
    // eslint-disable-next-line no-await-in-loop
    const { rows: [r] } = await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, build_session_id, bot_config_version_id)
       VALUES ($1, $2, 'live', 'ready', $3, $4) RETURNING id`,
      [app.id, i, session.id, i === 3 ? null : liveId],
    );
    if (i !== 2) {
      // eslint-disable-next-line no-await-in-loop
      await pool.query(
        `INSERT INTO chat_session_specs (session_id, version, content, content_html)
         VALUES ($1, 1, $2, '<main>Recorded</main>'), ($1, 2, '# A later version', NULL)`,
        [session.id, specOf(i)],
      );
    }
    for (const stage of ['triage', 'build']) {
      // eslint-disable-next-line no-await-in-loop
      await snapshots.recordSnapshot(pool, {
        runId: r.id, stage, appId: app.id, issueNumber: i, baseSha: 'a'.repeat(40),
        texts: { seed: `s${i}`, prompt: `p${i}`, build_note: `n${i}` },
        extra: stage === 'build' ? { model: BUILDER_B, specModel: OPUS } : {},
      });
      // eslint-disable-next-line no-await-in-loop
      await suites.addTaskFromRun(pool, { suiteId: suite.id, runId: r.id, stage });
    }
    recorded.push({ runId: r.id, sessionId: session.id });
  }
  // What the first build's plan cost it, and took (four minutes), on its
  // session's ledger.
  const planTurn = crypto.randomUUID();
  await pool.query(
    `INSERT INTO agent_turns (id, session_id, user_id, backend, status, requested_model, estimated_cost_usd, logical_turn_id, attempt_number, metadata, started_at, completed_at)
     VALUES ($1, $3, $4, 'codex_openrouter', 'completed', $5, 0.7, $1, 1, '{"telemetry_component":"homeroom_bot_spec"}'::jsonb,
             NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '6 minutes'),
            ($2, $3, $4, 'codex_openrouter', 'completed', $6, 0.2, $2, 1, '{"telemetry_component":"homeroom_bot_build"}'::jsonb,
             NOW() - INTERVAL '6 minutes', NOW())`,
    [planTurn, crypto.randomUUID(), recorded[0].sessionId, user.id, OPUS, BUILDER_B],
  );

  const settings = await bot.readSettings(pool);
  const contextOf = async (trialId, over = {}) => lane.studioContext(pool, {}, { ...(await lane.loadTrialContext(pool, trialId)), ...over }, settings);
  let run;
  let trials;
  const trialOf = (model, stage, n = 0) => trials.filter((x) => x.model === model && x.stage === stage)[n];

  await t.test('the lookup: a recipe that plans as the recorded build did takes its first spec version, and any other says why not', async () => {
    const idOf = (arm) => botConfigs.configIdOfModel(arm);
    assert.deepEqual(await botConfigs.recordedPlanState(pool, { botRunId: recorded[0].runId, versionId: idOf(opusA) }),
      { spec: { sessionId: recorded[0].sessionId, version: 1 } }, 'the plan it built from, not the version written after');
    assert.match((await botConfigs.recordedPlanState(pool, { botRunId: recorded[0].runId, versionId: idOf(self) })).why, /plans differently/);
    assert.match((await botConfigs.recordedPlanState(pool, { botRunId: recorded[0].runId, versionId: idOf(opusLow) })).why, /plans differently/, 'another effort is another plan');
    assert.match((await botConfigs.recordedPlanState(pool, { botRunId: recorded[1].runId, versionId: idOf(opusA) })).why, /kept no plan/);
    assert.deepEqual(await botConfigs.recordedPlanState(pool, { botRunId: recorded[2].runId, versionId: idOf(opusA) }),
      { spec: { sessionId: recorded[2].sessionId, version: 1 } }, 'a run that names no configuration: its build snapshot says Opus planned it');
    assert.match((await botConfigs.recordedPlanState(pool, { botRunId: recorded[2].runId, versionId: idOf(self) })).why, /plans differently/);
    assert.match((await botConfigs.recordedPlanState(pool, { botRunId: 999999, versionId: idOf(opusA) })).why, /is gone/);
    assert.deepEqual(await botConfigs.recordedPlanCost(pool, recorded[0].sessionId), { usd: 0.7, model: OPUS, inputTokens: 0, outputTokens: 0, turnIds: [planTurn] },
      'its turns too, so the report can time the plan');
    assert.equal(await botConfigs.recordedPlanCost(pool, recorded[2].sessionId), null, 'no spec turn on record');
  });

  await t.test('a launch keeps the choice on its run, off unless asked, and the lane names the recorded build only for a configuration\'s build trial', async () => {
    assert.equal(lane.validateLaunch({ suiteId: 1, models: ['a/b'], stages: ['build'], recordedPlans: 'yes' }).error, 'recordedPlans is true or false');
    const off = await lane.launchRun(pool, { suiteId: suite.id, models: [opusA], stages: ['build'], capUsd: 10 });
    assert.equal(off.ok, true, off.error);
    assert.equal(off.run.recorded_plans, false, 'off by default');
    const { rows: [plain] } = await pool.query('SELECT id FROM bench_trials WHERE run_id = $1 ORDER BY id LIMIT 1', [off.run.id]);
    assert.equal((await contextOf(plain.id)).recordedPlan, undefined);
    await pool.query("UPDATE bench_runs SET status = 'cancelled' WHERE id = $1", [off.run.id]);

    const launched = await lane.launchRun(pool, {
      suiteId: suite.id, models: [opusA, self, BUILDER_A], stages: ['triage', 'build'], repeats: 1, capUsd: 40, recordedPlans: true,
    });
    assert.equal(launched.ok, true, launched.error);
    run = launched.run;
    assert.deepEqual([run.recorded_plans, run.shared_plans], [true, true]);
    ({ rows: trials } = await pool.query(
      `SELECT tr.id, tr.task_id, tr.model, t.stage FROM bench_trials tr JOIN bench_tasks t ON t.id = tr.task_id
        WHERE tr.run_id = $1 ORDER BY tr.id`, [run.id],
    ));
    const a = await contextOf(trialOf(opusA, 'build').id);
    assert.deepEqual(a.recordedPlan, { botRunId: recorded[0].runId, versionId: botConfigs.configIdOfModel(opusA) });
    assert.ok(a.sharedPlan.key, 'and the plan it would share, should the recorded one not do');
    assert.equal((await contextOf(trialOf(BUILDER_A, 'build').id)).recordedPlan, undefined, 'a model arm has no recipe to compare');
    assert.equal((await contextOf(trialOf(opusA, 'triage').id)).recordedPlan, undefined, 'only a build has a plan');
    assert.equal((await contextOf(trialOf(opusA, 'build').id, { run_kind: 'studio' })).recordedPlan, undefined, 'a core run\'s only');
    assert.equal((await contextOf(trialOf(opusA, 'build').id, { task_source_run: null })).recordedPlan, undefined, 'a task not made from a run has none');
  });

  // A build trial's stage as the lane runs it, its turns stubbed (as
  // tests/bench-plan-arms-postgres.test.js): a build writes its own spec
  // unless it is given one, and says what each part cost.
  const seen = [];
  live.buildSeesImages = async () => false;
  live.buildAndPropose = async (a) => {
    seen.push({ trialId: a.origin.trialId, model: a.model, specModel: a.specModel || null, presetSpec: a.presetSpec || null, presetSpecHtml: a.presetSpecHtml || null });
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
  const runBuild = async (trial) => {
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
      budgets: { turnMs: 60000, buildMs: 60000, specMs: 60000 }, title: 'bench', ...studio,
    });
  };
  // Each trial is recorded as having taken five minutes.
  const record = async (trial, out) => asTransition(pool,
    "UPDATE bench_trials SET status = $2, cost_usd = $3, parsed = $4::jsonb, duration_ms = 300000, finished_at = NOW() WHERE id = $1",
    [trial.id, out.status, out.cost_usd ?? null, JSON.stringify(out.parsed || {})]);

  await t.test('an arm that plans as the recorded build did builds from that build\'s plan, with no spec turn; the others plan as they would have', async () => {
    const a = trialOf(opusA, 'build');
    const built = await runBuild(a);
    assert.equal(built.status, 'ok', built.error);
    assert.deepEqual(seen[0], { trialId: a.id, model: BUILDER_A, specModel: OPUS, presetSpec: specOf(1), presetSpecHtml: '<main>Recorded</main>' });
    assert.deepEqual(built.parsed.recordedPlan, {
      used: true, botRunId: recorded[0].runId, sessionId: recorded[0].sessionId, version: 1,
      cost: { usd: 0.7, model: OPUS, inputTokens: 0, outputTokens: 0, turnIds: [planTurn] },
    });
    assert.equal(built.parsed.sharedPlan, undefined, 'no shared plan was claimed for it');
    assert.equal(built.parsed.costParts.spec, undefined, 'it paid for no plan');
    assert.equal(built.cost_usd, 0.1);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bench_shared_plans WHERE run_id = $1', [run.id])).rows[0].n, 0);
    await record(a, built);

    // The arm that plans for itself writes its own, and says why.
    const s = trialOf(self, 'build');
    const own = await runBuild(s);
    assert.equal(seen[1].presetSpec, null);
    assert.equal(own.parsed.recordedPlan.used, false);
    assert.match(own.parsed.recordedPlan.why, /plans differently/);
    assert.equal(own.parsed.sharedPlan.made, true);
    assert.equal(own.parsed.costParts.spec.usd, 0.5);
    await record(s, own);

    // A model arm is as it was: nothing about a recorded plan.
    const m = trialOf(BUILDER_A, 'build');
    const model = await runBuild(m);
    assert.equal(model.parsed.recordedPlan, undefined);
    assert.equal(seen[2].presetSpec, `# Plan by ${BUILDER_A}`, 'it plans as the configuration that plans and builds on that model does: that arm\'s plan');
    await record(m, model);
  });

  await t.test('a task whose build kept no plan gets one written; a build from before configurations is read from its snapshot', async () => {
    const none = trialOf(opusA, 'build', 1);
    const wrote = await runBuild(none);
    assert.equal(wrote.status, 'ok', wrote.error);
    assert.equal(seen[seen.length - 1].presetSpec, null);
    assert.deepEqual(wrote.parsed.recordedPlan, { used: false, why: 'its recorded build kept no plan' });
    assert.equal(wrote.parsed.sharedPlan.made, true, 'the plan the other arms that plan alike would build from');
    await record(none, wrote);

    const old = trialOf(opusA, 'build', 2);
    const built = await runBuild(old);
    assert.equal(seen[seen.length - 1].presetSpec, specOf(3));
    assert.deepEqual(built.parsed.recordedPlan, { used: true, botRunId: recorded[2].runId, sessionId: recorded[2].sessionId, version: 1 },
      'no cost: its session ran no spec turn on record');
    await record(old, built);
  });

  await t.test('the report counts what the recorded build paid for the plan, and says how many trials built from one', async () => {
    const out = await report.runReport(pool, run.id);
    const row = (model) => out.rows.find((r) => r.stage === 'build' && r.model === model);
    const a = row(opusA).stageParts;
    assert.deepEqual(a.recordedPlans, { trials: 2, priced: 1 });
    assert.deepEqual([a.parts.spec.trials, a.parts.spec.usd, a.parts.spec.shared, a.parts.spec.models], [2, 1.2, 0, [OPUS]],
      'the recorded plan at $0.70 and the one written at $0.50');
    assert.equal(a.parts.spec.avgMs, 240000, 'the recorded plan timed off the live build\'s session; the written one ran no turn on record');
    assert.deepEqual(a.withPlan, { trials: 3, usd: 1.5, avgUsd: 0.5, timed: 2, p50Ms: 420000, p95Ms: 528000 },
      '$0.10 + $0.70, $0.60, and $0.10 with nothing on record; five minutes and four for its plan, five that planned itself, and one whose plan has no time on record');

    // A trial from before a recorded plan's turns were kept: read off the session.
    const kept = await pool.query("SELECT id, parsed FROM bench_trials WHERE run_id = $1 AND parsed->'recordedPlan'->'cost' IS NOT NULL", [run.id]);
    assert.equal(kept.rows.length, 1);
    const parsed = kept.rows[0].parsed;
    delete parsed.recordedPlan.cost.turnIds;
    await pool.query('UPDATE bench_trials SET parsed = $2::jsonb WHERE id = $1', [kept.rows[0].id, JSON.stringify(parsed)]);
    const before = (await report.runReport(pool, run.id)).rows.find((r) => r.stage === 'build' && r.model === opusA).stageParts;
    assert.deepEqual([before.parts.spec.avgMs, before.withPlan.p50Ms], [240000, 420000], 'the same, from the session\'s own spec turns');
    assert.ok(Math.abs(row(opusA).costPerAttempt - 0.8 / 3) < 1e-9, 'the trials\' own charge is untouched: this run paid for no recorded plan');
    assert.equal(row(self).stageParts.recordedPlans, undefined, 'only where a trial built from one');

    const agg = await report.runAggregates(pool, run.id, {});
    assert.deepEqual(agg.cells.find((c) => c.stage === 'build' && c.model === opusA).stageParts, before);
  });
});
