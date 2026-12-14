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
