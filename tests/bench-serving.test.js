'use strict';

// Who served a benchmark run (Dec 2026). routedModel was null everywhere:
// neither OpenRouter listener read the model a reply named, so the ledger's
// routed_model was never written and a run could not say what it measured.
// The listeners now read it (tests/claude-openrouter-request.test.js,
// tests/codex-openrouter-request.test.js); here the results say, per stage
// and model, which hosts and which model ids served the turns, with turn
// counts and a flag when a reply named a model other than the one asked for
// (services/bench/report.js servingOf), from the pure arithmetic up to the
// full PostgreSQL schema. And what every dollar is: an estimate at the
// requested model's catalog price (report.js COST_BASIS), with what
// OpenRouter's replies said they billed kept beside it per model
// (serving.billed), never over it.
//
// The PostgreSQL part skips when no database is reachable, unless
// TEST_DATABASE_URL insists.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const report = require('../src/services/bench/report');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const GLM = 'z-ai/glm-5.3-flash';

test('a model is its own under a :variant or its canonical date; any other id is another model', () => {
  assert.equal(report.sameModel(GLM, GLM), true);
  assert.equal(report.sameModel(`${GLM}:nitro`, GLM), true);
  assert.equal(report.sameModel(GLM, `${GLM}-20261001`), true);
  assert.equal(report.sameModel(GLM, `${GLM}-2026-10-01`), true);
  assert.equal(report.sameModel('Z-AI/GLM-5.3-Flash', GLM), true, 'case aside');
  assert.equal(report.sameModel(GLM, 'z-ai/glm-5.2'), false);
  assert.equal(report.sameModel(GLM, 'z-ai/glm-5.3'), false, 'a sibling model is another model');
  // A snapshot asked for by month and day, named back with the year: the
  // catalog's canonical id for deepseek-v4.1-flash-1017 ends in 20261017.
  const FLASH = 'deepseek/deepseek-v4.1-flash';
  assert.equal(report.sameModel(`${FLASH}-1017`, `${FLASH}-20261017`), true);
  assert.equal(report.sameModel(`${FLASH}-1214`, `${FLASH}-2026-12-14`), true);
  assert.equal(report.sameModel(`${FLASH}-1017`, `${FLASH}-20261214`), false, 'another snapshot is another model');
  assert.equal(report.sameModel(`${FLASH}-1017`, `${FLASH}-1214`), false);
  assert.equal(report.sameModel(`${FLASH}-1017`, FLASH), false, 'the undated id is not a snapshot of it');
});

test('a cell\'s serving counts hosts and model ids per turn, and flags a turn another model answered', () => {
  const turn = (over) => ({ requested_model: GLM, routed_model: null, routed_provider: null, routed_providers: null, routed_models: null, ...over });
  const s = report.servingOf([
    // A turn on two hosts, answered by its own model under its dated id.
    turn({ routed_provider: 'Parasail', routed_providers: ['Fireworks', 'Parasail'], routed_model: `${GLM}-20261001`, routed_models: [`${GLM}-20261001`] }),
    // One that kept only its last host and model (before the metadata lists).
    turn({ routed_provider: 'Fireworks', routed_model: GLM }),
    // One a fallback model answered.
    turn({ routed_provider: 'Fireworks', routed_models: [GLM, 'z-ai/glm-5.2'] }),
    // One that named nothing (a run from before Dec 2026), and names in no safe shape.
    turn({}),
    turn({ routed_provider: '<b>x</b>', routed_model: 'not a model' }),
  ]);
  assert.equal(s.billed, null, 'no turn said what it billed');
  assert.deepEqual(s, {
    turns: 5,
    hosts: [{ name: 'Fireworks', turns: 3 }, { name: 'Parasail', turns: 1 }],
    hostUnknownTurns: 2,
    routedModels: [{ id: GLM, turns: 2 }, { id: 'z-ai/glm-5.2', turns: 1 }, { id: `${GLM}-20261001`, turns: 1 }],
    routedModelUnknownTurns: 2,
    routedDiffers: true,
    routedDiffersTurns: 1,
    billed: null,
  });
  assert.equal(report.servingOf([turn({ routed_model: GLM })]).routedDiffers, false, 'every turn that named one named its own');
  assert.equal(report.servingOf([turn({ routed_provider: 'Fireworks' })]).routedDiffers, null, 'none named one: not known');
  assert.deepEqual(report.servingOf([]), {
    turns: 0, hosts: [], hostUnknownTurns: 0, routedModels: [], routedModelUnknownTurns: 0, routedDiffers: null, routedDiffersTurns: 0, billed: null,
  });
  assert.equal(report.servingOf(null), null, 'a ledger that could not be read');
  // What the replies said they billed, on the turns that said, beside the
  // estimate for those same turns; a turn that said nothing is in neither.
  const paid = report.servingOf([
    turn({ billed_cost_usd: 0.012, estimated_cost_usd: 0.02 }),
    turn({ billed_cost_usd: 0.003, estimated_cost_usd: 0.004 }),
    turn({ estimated_cost_usd: 0.5 }),
  ]);
  assert.deepEqual(paid.billed, { usd: 0.015, turns: 2, estimateUsd: 0.024 });
  assert.equal(report.servingOf([turn({ billed_cost_usd: 0.01, estimated_cost_usd: null })]).billed.estimateUsd, null,
    'an estimate missing on a turn that said: none, rather than a short sum');
  assert.match(report.COST_BASIS, /^Dollars are estimates: an agent turn's tokens at the requested model's catalog price, not what the host that served it billed/);
  assert.match(report.SERVING_NOTE, /Quantization is not recorded/);
});

test('the console says who served a cell in words, and flags another model', () => {
  globalThis.window = globalThis.window || globalThis;
  const { loadTsx } = require('./lib/render-tsx');
  const { servingWords } = loadTsx('frontend/src/features/admin/admin-homeroom-bench.tsx', {
    stubs: { './admin-console.js': { AdminUI: new Proxy({}, { get: (_t, key) => (['btn', 'badge'].includes(key) ? new Proxy({}, { get: () => '' }) : '') }) } },
  });
  assert.deepEqual(servingWords({
    turns: 6, hosts: [{ name: 'Fireworks', turns: 4 }, { name: 'Parasail', turns: 2 }], hostUnknownTurns: 1,
    routedModels: [{ id: GLM, turns: 4 }, { id: 'z-ai/glm-5.2', turns: 2 }], routedModelUnknownTurns: 0,
    routedDiffers: true, routedDiffersTurns: 2,
  }), {
    hosts: 'Fireworks (4), Parasail (2), 1 not named',
    models: `answered by ${GLM} (4), z-ai/glm-5.2 (2)`,
    flag: '2 of 6 turns answered by a model other than the one asked for',
  });
  assert.deepEqual(servingWords(null), { hosts: 'not read', models: '', flag: null });
  assert.deepEqual(servingWords({
    turns: 2, hosts: [], hostUnknownTurns: 2, routedModels: [], routedModelUnknownTurns: 2, routedDiffers: null, routedDiffersTurns: 0,
  }), { hosts: 'no host named', models: 'no answering model named', flag: null });
});

test('the console says a run\'s dollars are estimates, names the hosts, and puts what was billed beside them', () => {
  globalThis.window = globalThis.window || globalThis;
  const { loadTsx } = require('./lib/render-tsx');
  const { costBasisWords } = loadTsx('frontend/src/features/admin/admin-homeroom-bench.tsx', {
    stubs: { './admin-console.js': { AdminUI: new Proxy({}, { get: (_t, key) => (['btn', 'badge'].includes(key) ? new Proxy({}, { get: () => '' }) : '') }) } },
  });
  const serving = (hosts, billed = null) => ({
    serving: { turns: 4, hosts, hostUnknownTurns: 0, routedModels: [], routedModelUnknownTurns: 0, routedDiffers: null, routedDiffersTurns: 0, billed },
  });
  assert.equal(costBasisWords([
    serving([{ name: 'Fireworks', turns: 3 }, { name: 'Parasail', turns: 1 }], { usd: 0.5, turns: 3, estimateUsd: 0.75 }),
    serving([{ name: 'Parasail', turns: 4 }], { usd: 0.25, turns: 1, estimateUsd: 0.25 }),
  ]), "Estimated at each model's catalog price, not what the hosts billed. Served by Parasail and Fireworks."
    + ' OpenRouter said it billed $0.75 for the 4 turns whose replies said, estimated at $1.00.');
  assert.equal(costBasisWords([{ serving: null }, {}]), "Estimated at each model's catalog price, not what the hosts billed.");
});

test('who served a run, against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `bench_serving_${crypto.randomBytes(6).toString('hex')}`;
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
  const { rows: [app] } = await pool.query("INSERT INTO apps (name, slug, status) VALUES ('Sands', 'falling-sands', 'running') RETURNING id");
  const { rows: [user] } = await pool.query("INSERT INTO users (username, password) VALUES ('homeroom-bench', 'x') RETURNING id");
  const { suite } = await suites.createSuite(pool, { name: 'serving' });
  const { rows: [botRun] } = await pool.query(
    "INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict) VALUES ($1, 7, 'shadow', 'ready') RETURNING id", [app.id],
  );
  await snapshots.recordSnapshot(pool, {
    runId: botRun.id, stage: 'triage', appId: app.id, issueNumber: 7, baseSha: 'a'.repeat(40), texts: { seed: 'Issue #7', prompt: 'p' },
  });
  const added = await suites.addTaskFromRun(pool, { suiteId: suite.id, runId: botRun.id, stage: 'triage' });
  assert.ok(added.ok, JSON.stringify(added));
  const { rows: [run] } = await pool.query(
    `INSERT INTO bench_runs (suite_id, models, baseline_model, stages, repeats, cap_usd, spent_usd, status)
     VALUES ($1, ARRAY[$2], $2, ARRAY['triage'], 2, 5, 0.2, 'done') RETURNING id`,
    [suite.id, GLM],
  );
  const session = async () => (await pool.query('INSERT INTO chat_sessions (app_id, user_id) VALUES ($1, $2) RETURNING id', [app.id, user.id])).rows[0].id;
  const turnRow = (sessionId, { routedModel = null, routedProvider = null, metadata = {}, estimate = null } = {}) => pool.query(
    `INSERT INTO agent_turns (id, session_id, user_id, backend, requested_model, routed_model, routed_provider, status, metadata, estimated_cost_usd)
     VALUES ($1, $2, $3, 'codex_openrouter', $4, $5, $6, 'completed', $7::jsonb, $8)`,
    [crypto.randomUUID(), sessionId, user.id, GLM, routedModel, routedProvider, JSON.stringify(metadata), estimate],
  );
  const trial = async (attempt, sessionIds) => pool.query(
    `INSERT INTO bench_trials (run_id, task_id, model, attempt, status, item_token, cost_usd, duration_ms, finished_at, session_id, session_ids)
     VALUES ($1, $2, $3, $4, 'ok', $5, 0.1, 1000, NOW(), $6, $7::int[])`,
    [run.id, added.task.id, GLM, attempt, crypto.randomBytes(12).toString('base64url'), sessionIds[0], sessionIds],
  );
  // Attempt 1: two sessions, its first turn on two hosts answered by its own
  // model; its second answered by another. Attempt 2: a turn from before
  // Dec 2026, which named a host and no model.
  const first = await session();
  const second = await session();
  await turnRow(first, {
    routedModel: GLM, routedProvider: 'Parasail', estimate: 0.05,
    metadata: { routed_providers: ['Fireworks', 'Parasail'], routed_models: [GLM], billed_cost_usd: 0.0375, billed_cost_requests: 12 },
  });
  await turnRow(second, { routedModel: 'z-ai/glm-5.2', routedProvider: 'Fireworks', estimate: 0.02, metadata: { billed_cost_usd: 'odd' } });
  await trial(1, [first, second]);
  const old = await session();
  await turnRow(old, { routedProvider: 'Fireworks' });
  await trial(2, [old]);
  // A session no trial of this run holds: not counted.
  await turnRow(await session(), { routedModel: 'other/model', routedProvider: 'Elsewhere' });

  const full = await report.runReport(pool, run.id);
  assert.deepEqual(full.rows[0].serving, {
    turns: 3,
    hosts: [{ name: 'Fireworks', turns: 3 }, { name: 'Parasail', turns: 1 }],
    hostUnknownTurns: 0,
    routedModels: [{ id: 'z-ai/glm-5.2', turns: 1 }, { id: GLM, turns: 1 }],
    routedModelUnknownTurns: 1,
    routedDiffers: true,
    routedDiffersTurns: 1,
    billed: { usd: 0.0375, turns: 1, estimateUsd: 0.05 },
  });
  assert.equal(full.servingNote, report.SERVING_NOTE);
  assert.equal(full.costBasis, report.COST_BASIS);
  const b = await report.runAggregates(pool, run.id, {});
  assert.deepEqual(b.cells[0].serving, full.rows[0].serving, 'the connector\'s cell says the same');
  assert.equal(b.servingNote, report.SERVING_NOTE);
  assert.equal(b.costBasis, report.COST_BASIS);
  assert.equal(b.cells[0].costUsd, 0.2, 'the trials\' cost is the estimate, as before: the billed figure changes nothing');
  assert.doesNotMatch(JSON.stringify(b.cells[0].serving), /falling-sands|Elsewhere/);
});
