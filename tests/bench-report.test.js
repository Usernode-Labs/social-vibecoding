'use strict';

// #3654: the benchmark's statistics and its chart. pass^k counts a task only
// when every attempt is graded; the paired interval is reproducible from its
// seed and resamples apps, not tasks, with five apps or more (else tasks,
// with five tasks or more, else none, and it says which); the Pareto
// frontier keeps what nothing beats on both cost and accuracy; a run's row
// keeps platform faults out of accuracy and counts every attempt's cost; and
// the chart marks the frontier and names each model in words beside its
// point.

const test = require('node:test');
const assert = require('node:assert/strict');

const stats = require('../src/services/bench/stats');
const report = require('../src/services/bench/report');

test('percentiles, and pass^k over tasks with all k attempts graded', () => {
  assert.equal(stats.percentile([10, 20, 30, 40], 50), 25);
  assert.equal(stats.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95).toFixed(2), '9.55');
  assert.equal(stats.percentile([], 50), null);
  const attempts = new Map([
    [1, ['pass', 'pass', 'pass']],
    [2, ['pass', 'fail', 'pass']],
    [3, ['pass', 'pass', 'pending']],
    [4, ['pass', 'pass']],
  ]);
  assert.deepEqual(stats.passHatK(attempts, 3), { k: 3, tasks: 2, passAll: 1, value: 0.5 },
    'a task waiting for a grade, or short of attempts, is not counted');
});

test('the paired difference: its mean, and an interval that is the same for the same seed', () => {
  const pairs = [];
  const rand = stats.mulberry32(42);
  for (let i = 0; i < 30; i += 1) pairs.push({ task: i, app: `app${i % 5}`, a: rand() < 0.7 ? 1 : 0, b: rand() < 0.5 ? 1 : 0 });
  const one = stats.pairedDiff(pairs, { seed: 7 });
  const two = stats.pairedDiff(pairs, { seed: 7 });
  assert.deepEqual(one, two, 'deterministic for a seed');
  assert.equal(one.n, 30);
  assert.equal(one.apps, 5);
  assert.ok(one.low <= one.diff && one.diff <= one.high, `${one.low} <= ${one.diff} <= ${one.high}`);
  assert.equal(one.method, 'apps', 'five apps: resampled by app, as always');
  assert.equal(one.methodWhy, 'Resamples the 5 apps, so tasks of one app move together.');
  // Two tasks on one app: an app-resampled interval would be that app's mean
  // and nothing else, and two tasks are too few to resample: none.
  const lone = stats.pairedDiff([{ task: 1, app: 'a', a: 1, b: 0 }, { task: 2, app: 'a', a: 0, b: 0 }], { seed: 1 });
  assert.deepEqual([lone.diff, lone.low, lone.high, lone.method], [0.5, null, null, 'none']);
  assert.equal(lone.methodWhy, 'No interval: 2 tasks on 1 app, under the 5 needed to resample either.');
  assert.deepEqual(stats.pairedDiff([]), {
    n: 0, apps: 0, diff: null, low: null, high: null, method: 'none', methodWhy: 'No task is graded on both models yet.',
  });
});

test('the interval\'s threshold: five clusters, the first count at which a lone one cannot set an end of a 95% interval', () => {
  // A resample of G clusters is one cluster drawn G times with chance G^(1-G);
  // each tail of a 95% interval holds 2.5% of the resamples.
  const tail = 0.025;
  assert.equal(stats.MIN_CLUSTERS, 5);
  assert.equal(stats.loneClusterChance(1), 1);
  assert.equal(stats.loneClusterChance(2), 0.5);
  assert.ok(stats.loneClusterChance(3) > tail, 'three: 11%, more than a tail');
  assert.ok(stats.loneClusterChance(4) > tail / 2, 'four: 1.6%, most of a tail');
  assert.ok(stats.loneClusterChance(5) < tail / 10, 'five: 0.16%, under a tenth of one');
  // Run 346's builds, in shape: ten tasks on one app. By app, every resample
  // is that app (an interval of no width); by task, a real interval.
  const runBuild = Array.from({ length: 10 }, (_, i) => ({ task: i, app: 'homeroom', a: i < 4 ? 1 : 0, b: i < 2 ? 1 : 0 }));
  const one = stats.pairedDiff(runBuild, { seed: 3654 + 346 });
  assert.equal(one.method, 'tasks');
  assert.ok(Math.abs(one.diff - 0.2) < 1e-12);
  assert.ok(one.low < 0.2 && one.high > 0.2, `${one.low} to ${one.high} has a width`);
  assert.equal(one.methodWhy, 'Resamples the 10 tasks, not apps: every task is on one app, under the 5 an interval by app needs. '
    + 'Tasks of one app are taken as independent, so it may look surer than it is.');
  // Four apps is still too few; five is enough, and from there it is by app with the interval it always had.
  const spread = (apps) => Array.from({ length: 20 }, (_, i) => ({ task: i, app: `app${i % apps}`, a: i % 3 ? 1 : 0, b: i % 4 ? 1 : 0 }));
  assert.equal(stats.pairedDiff(spread(4)).method, 'tasks');
  assert.match(stats.pairedDiff(spread(4)).methodWhy, /the tasks are on 4 apps, under the 5/);
  const five = stats.pairedDiff(spread(5), { seed: 9 });
  assert.equal(five.method, 'apps');
  // The same arithmetic as the interval before the threshold (a cluster
  // bootstrap by app, 2000 resamples, this seed): unchanged with enough apps.
  const byApp = new Map();
  for (const p of spread(5)) { if (!byApp.has(p.app)) byApp.set(p.app, []); byApp.get(p.app).push(p.a - p.b); }
  const names = [...byApp.keys()].sort();
  const rand = stats.mulberry32(9);
  const samples = [];
  for (let i = 0; i < 2000; i += 1) {
    let sum = 0; let count = 0;
    for (let j = 0; j < names.length; j += 1) { for (const x of byApp.get(names[Math.floor(rand() * names.length)])) { sum += x; count += 1; } }
    samples.push(sum / count);
  }
  assert.deepEqual([five.low, five.high], [stats.percentile(samples, 2.5), stats.percentile(samples, 97.5)]);
  // Fewer than five tasks on fewer than five apps: none.
  assert.equal(stats.pairedDiff(spread(4).slice(0, 4)).method, 'none');
});

test('the Pareto frontier keeps what nothing beats on both cost and accuracy', () => {
  const frontier = stats.paretoFrontier([
    { key: 'cheap', cost: 0.01, accuracy: 0.6 },
    { key: 'mid', cost: 0.05, accuracy: 0.8 },
    { key: 'dominated', cost: 0.06, accuracy: 0.7 },
    { key: 'best', cost: 0.5, accuracy: 0.95 },
    { key: 'pricey-worse', cost: 0.6, accuracy: 0.9 },
    { key: 'ungraded', cost: 0.01, accuracy: null },
  ]);
  assert.deepEqual([...frontier].sort(), ['best', 'cheap', 'mid']);
});

test('a row: platform faults out of accuracy, timeouts in it, every attempt\'s cost counted', () => {
  const t = (task, status, final, cost, ms = 1000) => ({ task_id: task, status, final, cost_usd: cost, duration_ms: ms });
  const row = report.summarize([
    t(1, 'ok', 'pass', 0.1), t(1, 'ok', 'pass', 0.1), t(1, 'ok', 'pass', 0.1),
    t(2, 'ok', 'fail', 0.2), t(2, 'timeout', 'fail', 0.3, 9000), t(2, 'infra_fail', 'excluded', 0),
    t(3, 'not_applicable', 'excluded', null, null),
  ], { stage: 'triage', k: 3 });
  assert.equal(row.accuracy, 3 / 5);
  assert.equal(row.timeoutRate, 1 / 6);
  assert.equal(row.infraRate, 1 / 6);
  assert.equal(row.notApplicable, 1);
  assert.equal(Math.round(row.costUsd * 100) / 100, 0.8);
  assert.equal(Math.round(row.costPerTask * 100) / 100, 0.4, 'two tasks attempted');
  assert.equal(Math.round(row.costPerAttempt * 1000) / 1000, 0.133, 'six attempts, the platform fault included');
  assert.equal(Math.round(row.costPerSuccess * 1000) / 1000, 0.267, 'failed attempts included in the cost of a success');
  assert.ok(row.costPerSuccess >= row.costPerAttempt, 'a success never costs less than an attempt');
  assert.deepEqual(row.passK, { k: 3, tasks: 1, passAll: 1, value: 1 });
});

test('slicing by answer source keeps scripted DM answers apart from real ones', () => {
  const t = (task, stage, final, extra = {}) => ({ task_id: task, stage, model: 'a/m', final, tags: {}, appSlug: 'x', ...extra });
  const rows = [
    t(1, 'dm', 'pass', { dm_answer_source: 'dm' }),
    t(2, 'dm', 'fail', { dm_answer_source: 'thread', tags: { answer_source: 'thread' } }),
    t(3, 'dm', 'pass', { dm_answer_source: 'scripted', tags: { answer_source: 'scripted' } }),
    t(4, 'dm', 'excluded', { dm_answer_source: 'scripted' }),
    t(5, 'dm', 'pass', { dm_answer_source: null }),
    t(6, 'triage', 'pass'),
  ].map((r) => ({ ...r, answerSource: report.answerSource(r) }));
  assert.deepEqual(rows.map((r) => r.answerSource), ['real', 'real', 'scripted', 'scripted', 'real', null],
    'a DM made from a run before the tag existed is the requester\'s own answer');
  assert.ok(report.SLICE_KEYS.includes('answer_source'));
  assert.deepEqual(report.sliceGroups(rows, 'answer_source').map((g) => [g.stage, g.value, g.n, g.accuracy]), [
    ['dm', 'real', 3, 2 / 3],
    ['dm', 'scripted', 1, 1],
    ['triage', 'none', 1, 1],
  ]);
  assert.deepEqual(report.sliceGroups(rows, 'app_slug').map((g) => g.value), ['x', 'x'], 'the other keys as before');
  assert.ok(report.CSV_COLUMNS.includes('answer_source'));
});

test('the chart: the frontier filled and joined, each point named in words, a title for each', () => {
  globalThis.window = globalThis.window || globalThis;
  const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
  const { ParetoChart, BenchmarkArea } = loadTsx('frontend/src/features/admin/admin-homeroom-bench.tsx', {
    stubs: {
      './admin-console.js': {
        AdminUI: new Proxy({}, { get: (_t, key) => (['btn', 'badge'].includes(key) ? new Proxy({}, { get: (_u, k) => `${key}-${String(k)}` }) : String(key)) }),
      },
    },
  });
  const models = [{ id: 'a/cheap', label: 'Cheap' }, { id: 'b/best', label: 'Best' }, { id: 'c/meh', label: 'Meh' }];
  const html = renderToHtml(createElement(ParetoChart, {
    models,
    points: [
      { key: 't|a/cheap', stage: 'triage', model: 'a/cheap', cost: 0.01, accuracy: 0.6, frontier: true },
      { key: 't|b/best', stage: 'triage', model: 'b/best', cost: 0.3, accuracy: 0.9, frontier: true },
      { key: 't|c/meh', stage: 'triage', model: 'c/meh', cost: 0.4, accuracy: 0.5, frontier: false },
    ],
  }));
  assert.match(html, /id="admin-homeroom-bench-pareto"/);
  assert.equal((html.match(/data-frontier="true"/g) || []).length, 2);
  assert.match(html, /<polyline/);
  for (const name of ['Cheap', 'Best', 'Meh']) assert.match(html, new RegExp(`>${name}</text>`), `${name} is labelled in words`);
  assert.match(html, /<title>Best: 90% at \$0\.300 an attempt, on the frontier<\/title>/);
  assert.match(renderToHtml(createElement(ParetoChart, { models, points: [] })), /No graded results at this stage yet/);
  // Its first render, before any data: the shared header and the Overview's
  // hosts, and nothing else (the chart is on a run's own page).
  const area = renderToHtml(createElement(BenchmarkArea, { canWrite: true }));
  for (const id of ['admin-homeroom-bench', 'admin-homeroom-bench-header', 'admin-homeroom-bench-intro', 'admin-homeroom-bench-best']) {
    assert.match(area, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(area, /id="admin-homeroom-bench-pareto"/);
});

// #3654: the connector's view of a run (report.runAggregates) groups failure
// reasons, and a reason must not point back at one trial: numbers, bench
// branches and SHAs are taken out, so reasons that differ only in those group.
test('failure reasons group without naming a trial', () => {
  const { reasonText, statusAndReasons, CONNECTOR_SLICE_KEYS, SLICE_KEYS } = require('../src/services/bench/report');
  assert.equal(reasonText('branch: could not push bench/r12-t345-x at 4f2c9e1d (HTTP 502) for issue #4242'),
    'branch: could not push bench/… at <sha> (HTTP N) for issue #N');
  assert.equal(reasonText('unparseable: no verdict block'), 'unparseable: no verdict block', 'a plain reason is kept as it is');
  assert.equal(reasonText(null), '(no reason recorded)');
  assert.equal(reasonText('x'.repeat(500)).length, 200);
  const out = statusAndReasons([
    { status: 'ok', error: null },
    { status: 'infra_fail', error: 'worker: timed out after 30000ms' },
    { status: 'infra_fail', error: 'worker:  timed out after 45000ms' },
    { status: 'model_fail', error: 'unparseable: no verdict block' },
    { status: 'pending', error: null },
  ]);
  assert.deepEqual(out.statuses, { ok: 1, infra_fail: 2, model_fail: 1, pending: 1 });
  assert.deepEqual(out.failureReasons, [
    { status: 'infra_fail', reason: 'worker: timed out after Nms', count: 2 },
    { status: 'model_fail', reason: 'unparseable: no verdict block', count: 1 },
  ]);
  assert.equal(out.moreReasons, 0);
  assert.deepEqual(CONNECTOR_SLICE_KEYS, SLICE_KEYS.filter((k) => k !== 'app_slug'));
});

// Dec 2026: what each part of a build cost and took, per stage and arm.
test('a cell\'s parts: what the plan, the build and a review each cost and took, and a shared plan counted for every arm that built from it', () => {
  const part = (usd, model, turnId, tokens = {}) => ({ usd, model, turnIds: [turnId], ...tokens });
  // Trial 1 wrote the plan and built; trials 2 and 3 built from its plan.
  const maker = {
    id: 1, cost_usd: 0.6,
    cost_parts: { spec: part(0.5, 'a/planner', 'AAA1', { inputTokens: 1000, outputTokens: 100 }), build: part(0.1, 'a/builder', 'bbb1', { inputTokens: 400, outputTokens: 40 }) },
    shared_plan: { id: 9, key: 77, made: true, makerTrialId: 1 },
  };
  const waiter = (id, usd, turn) => ({
    id, cost_usd: usd, cost_parts: { build: part(usd, 'b/builder', turn) },
    shared_plan: { id: 9, key: 77, made: false, makerTrialId: 1 },
  });
  const all = [maker, waiter(2, 0.2, 'ccc2'), waiter(3, 0.3, 'ddd3')];
  const byId = new Map(all.map((t) => [t.id, t]));
  const turnMs = new Map([['aaa1', 300000], ['bbb1', 60000], ['ccc2', 90000]]);

  const makers = report.stageParts([maker], byId, turnMs);
  assert.deepEqual(makers.parts.spec, { trials: 1, usd: 0.5, avgUsd: 0.5, avgMs: 300000, inputTokens: 1000, outputTokens: 100, models: ['a/planner'], shared: 0 });
  assert.deepEqual(makers.parts.build, { trials: 1, usd: 0.1, avgUsd: 0.1, avgMs: 60000, inputTokens: 400, outputTokens: 40, models: ['a/builder'], shared: 0 });
  assert.deepEqual(makers.withPlan, { trials: 1, usd: 0.6, avgUsd: 0.6 }, 'its own cost holds its plan already');

  const waiters = report.stageParts([all[1], all[2]], byId, turnMs);
  assert.deepEqual(waiters.parts.spec, { trials: 2, usd: 1, avgUsd: 0.5, avgMs: 300000, inputTokens: 2000, outputTokens: 200, models: ['a/planner'], shared: 2 },
    'the plan each built from, at what its maker paid and took');
  assert.equal(waiters.parts.build.avgUsd, 0.25);
  assert.equal(waiters.parts.build.avgMs, 90000, 'averaged over the trials whose turns\' times are known');
  assert.deepEqual(waiters.withPlan, { trials: 2, usd: 1.5, avgUsd: 0.75 }, 'what one build of the arm costs, plan included');

  // A review's reviewer calls and its fixes are parts of their own.
  const reviewed = report.stageParts([{ id: 5, cost_usd: 1, cost_parts: { spec: part(0.6, 'a/planner', 'e'), build: part(0.2, 'a/builder', 'f'), review_reviewer: { usd: 0.15, model: 'a/planner' }, review_fixes: part(0.05, 'a/builder', 'g') } }]);
  assert.deepEqual(Object.keys(reviewed.parts), ['spec', 'build', 'review_reviewer', 'review_fixes']);
  assert.equal(reviewed.parts.review_reviewer.avgMs, null, 'a reviewer\'s calls are no agent turn: no time');

  // Nothing kept: a triage, or a trial from before parts were kept.
  assert.equal(report.stageParts([{ id: 6, cost_usd: 0.01, cost_parts: null, shared_plan: null }]), null);
  // A waiter whose maker kept no parts counts only what it paid itself.
  const lone = report.stageParts([waiter(7, 0.2, 'x')], new Map(), new Map());
  assert.equal(lone.parts.spec, undefined);
  assert.deepEqual(lone.withPlan, { trials: 1, usd: 0.2, avgUsd: 0.2 });
  // Built from the plan its task's recorded build built from (a run
  // launched with recordedPlans): that plan at what the recorded build paid
  // for it, where its ledger said, and how many trials built from one.
  const kept = (id, cost) => ({
    id, cost_usd: 0.1, cost_parts: { build: part(0.1, 'b/builder', `r${id}`) }, shared_plan: null,
    recorded_plan: { used: true, botRunId: 40 + id, sessionId: 900 + id, version: 1, ...(cost ? { cost } : {}) },
  });
  const wroteItsOwn = { id: 12, cost_usd: 0.6, cost_parts: { spec: part(0.5, 'a/planner', 'r12s'), build: part(0.1, 'b/builder', 'r12') }, recorded_plan: { used: false, why: 'its recorded build kept no plan' } };
  const replayed = report.stageParts([kept(10, { usd: 0.7, model: 'a/planner', inputTokens: 2000, outputTokens: 200 }), kept(11, null), wroteItsOwn]);
  assert.deepEqual(replayed.recordedPlans, { trials: 2, priced: 1 });
  assert.deepEqual(replayed.parts.spec, { trials: 2, usd: 1.2, avgUsd: 0.6, avgMs: null, inputTokens: 2000, outputTokens: 200, models: ['a/planner'], shared: 0 },
    'the recorded plan and the one a trial wrote; a plan with no cost on record is not counted');
  assert.deepEqual(replayed.withPlan, { trials: 3, usd: 1.5, avgUsd: 0.5 });
  assert.equal(Object.hasOwn(makers, 'recordedPlans'), false, 'said only where a trial built from one');
  // A part name the report does not know is dropped, never passed on.
  assert.deepEqual(Object.keys(report.stageParts([{ id: 8, cost_usd: 0.1, cost_parts: { build: part(0.1, 'a/b', 'y'), trial_secret: part(9, 'z', 'q') } }]).parts), ['build']);
});

// Dec 2026: a recorded plan's time was never counted, so an arm built from
// recorded Opus plans read minutes faster than one that planned for itself.
test('a recorded plan is timed by its turns on the live build\'s session, and an attempt\'s time with its plan is said beside its cost', () => {
  const part = (usd, model, turnId) => ({ usd, model, turnIds: [turnId] });
  const min = 60000;
  const turnMs = new Map([['plan1', 4 * min], ['plan2', 2 * min], ['plan3', 3 * min], ['own4', 3 * min]]);
  // Built from a recorded plan whose record names its turns, or names none
  // (from before they were kept: recordedPlanTurns reads them off the
  // session), or whose time is not known; and one that wrote its own.
  const kept = (id, cost, duration) => ({
    id, status: 'ok', duration_ms: duration, cost_usd: 0.1, cost_parts: { build: part(0.1, 'b/builder', `b${id}`) },
    recorded_plan: { used: true, botRunId: 40 + id, sessionId: 900 + id, version: 1, cost },
  });
  const trials = [
    kept(1, { usd: 0.7, model: 'a/planner', turnIds: ['PLAN1'] }, 5 * min),
    kept(2, { usd: 0.7, model: 'a/planner' }, 6 * min),
    kept(3, { usd: 0.7, model: 'a/planner' }, 7 * min),
    { id: 4, status: 'ok', duration_ms: 9 * min, cost_usd: 0.2, cost_parts: { spec: part(0.1, 'a/planner', 'own4'), build: part(0.1, 'b/builder', 'b4') } },
  ];
  const recordedTurns = new Map([['902', ['plan2']]]);
  const out = report.stageParts(trials, new Map(), turnMs, recordedTurns);
  assert.equal(out.parts.spec.avgMs, 3 * min, 'plans 1 and 2 timed off their sessions, and the one trial 4 wrote: (4 + 2 + 3) / 3');
  assert.deepEqual(out.withPlan, { trials: 4, usd: 2.6, avgUsd: 0.65, timed: 3, p50Ms: 9 * min, p95Ms: 9 * min },
    '5 + 4 and 6 + 2 minutes with their plans, 9 that planned itself; trial 3\'s plan has no known time and is left out');
  // A trial that has not run says nothing of time, and nothing timed leaves the fields out.
  const pending = report.stageParts([{ ...trials[0], status: 'pending', duration_ms: null }], new Map(), turnMs);
  assert.deepEqual(pending.withPlan, { trials: 1, usd: 0.8, avgUsd: 0.8 });
  // A trial built from another trial's plan adds that plan's time.
  const maker = { id: 5, status: 'ok', duration_ms: 8 * min, cost_usd: 0.2, cost_parts: { spec: part(0.1, 'a/planner', 'plan3'), build: part(0.1, 'b/builder', 'b5') }, shared_plan: { made: true, makerTrialId: 5 } };
  const waiter = { id: 6, status: 'ok', duration_ms: 4 * min, cost_usd: 0.1, cost_parts: { build: part(0.1, 'b/builder', 'b6') }, shared_plan: { made: false, makerTrialId: 5 } };
  const shared = report.stageParts([waiter], new Map([[5, maker]]), turnMs);
  assert.equal(shared.withPlan.p50Ms, 7 * min, 'its own 4 minutes and the 3 its plan took');
  const orphan = report.stageParts([{ ...waiter, cost_parts: { build: part(0.1, 'b/builder', 'b6') } }], new Map(), turnMs);
  assert.equal(orphan.withPlan.p50Ms, undefined, 'a plan it did not write and whose time is not known is not counted as no time');
});
