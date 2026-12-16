'use strict';

// services/unit-suite.js — one repo unit suite split across Jobs.
//
// Once the browser checks were split across pods, every checks run on the
// platform's own app ended when its unit suite did: about 190s for ~23,000
// tests on 8 CPUs, 131s of it `npm test`. A repo that declares a
// `test:shard` script (its test command, taking TEST_SHARD=k/n) now runs as
// UNIT_SUITE_SHARDS Jobs at once. Pinned here:
//
//   * only on Kubernetes, only for a repo with `test:shard`, and never more
//     than one Job when UNIT_SUITE_SHARDS=1;
//   * each Job is told its shard, named and labelled as one, and asks the
//     scheduler for a shard's share of CPU;
//   * the shards' outputs are joined into what one Job would have printed:
//     one workspace, one summary that adds up, one recap of every failure,
//     so the reason, the named failures, main-watch and the harvest read
//     one suite;
//   * a shard that could not run makes the suite one that could not run;
//   * the platform's own `test:shard` is its `test` script, sharded.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const unitSuite = require('../src/services/unit-suite');
const kubernetes = require('../src/services/kubernetes');
const checkHarvest = require('../src/services/check-harvest');

const { ROOT_SENTINEL, RECAP_SENTINEL, SETUP_DONE_SENTINEL } = unitSuite;

const tapFail = (n, name, root, file) => [
  `not ok ${n} - ${name}`, '  ---', '  duration_ms: 1.5', "  type: 'test'",
  `  location: '${root}/${file}:10:1'`, `  error: 'boom in ${name}'`, '  ...',
];
const summary = (tests, pass, fail, ms) => [`# tests ${tests}`, '# suites 0', `# pass ${pass}`, `# fail ${fail}`,
  '# cancelled 0', '# skipped 0', '# todo 0', `# duration_ms ${ms}`];
// One shard's output, as the run script prints it: workspace, setup, TAP,
// summary, and on a red shard the workspace again and its recap.
function shardOutput(root, { ok = 3, failures = [] } = {}) {
  const lines = [`${ROOT_SENTINEL}=${root}`, SETUP_DONE_SENTINEL];
  for (let i = 1; i <= ok; i += 1) lines.push(`ok ${i} - fine ${i}`);
  failures.forEach(([name, file], i) => lines.push(...tapFail(ok + i + 1, name, root, file)));
  lines.push(...summary(ok + failures.length, ok, failures.length, 40000 + ok * 1000));
  if (failures.length) {
    lines.push(`${ROOT_SENTINEL}=${root}`, `${RECAP_SENTINEL}=${failures.length}`);
    failures.forEach(([name, file], i) => lines.push(...tapFail(ok + i + 1, name, root, file)));
  }
  return lines.join('\n');
}

test('three passing shards read as one passing suite: one summary that adds up', () => {
  const joined = unitSuite.joinUnitShardOutputs([
    { stdout: shardOutput('/tmp/tmp.A', { ok: 3 }) },
    { stdout: shardOutput('/tmp/tmp.B', { ok: 4 }) },
    { stdout: shardOutput('/tmp/tmp.C', { ok: 5 }) },
  ]);
  const lines = joined.stdout.split('\n');
  assert.deepEqual(lines.filter((l) => /^# (tests|pass|fail|duration_ms) /.test(l)),
    ['# tests 12', '# pass 12', '# fail 0', '# duration_ms 45000'], 'added up; the duration is the longest shard\'s');
  assert.equal(lines.filter((l) => l.startsWith(RECAP_SENTINEL)).length, 0, 'no recap when nothing failed');
  assert.ok(lines.every((l) => !l.includes('/tmp/tmp.B') && !l.includes('/tmp/tmp.C')), 'one workspace');
});

test('failures from several shards read as one red suite: named once each, files relative, complete', () => {
  const joined = unitSuite.joinUnitShardOutputs([
    { stdout: shardOutput('/tmp/tmp.A', { failures: [['first breaks', 'tests/a.test.js']] }) },
    { stdout: shardOutput('/tmp/tmp.B') },
    { stdout: shardOutput('/tmp/tmp.C', { failures: [['second breaks', 'tests/c.test.js'], ['third breaks', 'tests/c2.test.js']] }) },
  ]);
  const parts = unitSuite.failureOutcomeParts(joined.stdout, joined.stderr);
  assert.equal(parts.reason,
    'tests/a.test.js (1): first breaks | tests/c.test.js (1): second breaks | tests/c2.test.js (1): third breaks'
    + ' | # tests 12 | # pass 9 | # fail 3 | # cancelled 0');
  assert.deepEqual(parts.named.tests, [
    { file: 'tests/a.test.js', test: 'first breaks' },
    { file: 'tests/c.test.js', test: 'second breaks' },
    { file: 'tests/c2.test.js', test: 'third breaks' },
  ]);
  assert.equal(parts.named.complete, true, 'the joined recap counts three and all three were read');
  assert.match(joined.stdout, new RegExp(`${RECAP_SENTINEL}=3`));
});

test('a shard whose log lost its start still has its failures named, through the joined recap', () => {
  const full = shardOutput('/tmp/tmp.B', { failures: [['lost line', 'tests/b.test.js']] }).split('\n');
  const lostStart = full.slice(full.findIndex((l) => l.startsWith('# tests'))).join('\n');
  const joined = unitSuite.joinUnitShardOutputs([{ stdout: shardOutput('/tmp/tmp.A') }, { stdout: lostStart }]);
  const parts = unitSuite.failureOutcomeParts(joined.stdout, '');
  assert.deepEqual(parts.named.tests, [{ file: 'tests/b.test.js', test: 'lost line' }]);
});

test('progress: the shards\' counts add up, and the suite is done when every shard is', () => {
  const snap = unitSuite.combineUnitSnapshots([
    { phase: 'running', ran: 100, passed: 99, failed: 1, skipped: 0 },
    { phase: 'installing', ran: 0, passed: 0, failed: 0, skipped: 0 },
    { phase: 'done', ran: 300, passed: 300, failed: 0, skipped: 2 },
  ], 23000);
  assert.equal(snap.phase, 'installing', 'the furthest-behind shard');
  assert.deepEqual([snap.ran, snap.passed, snap.failed, snap.skipped, snap.expected, snap.shards], [400, 399, 1, 2, 23000, 3]);
  assert.equal(snap.done, false);
  assert.equal(unitSuite.combineUnitSnapshots([{ phase: 'done' }, { phase: 'done' }]).done, true);
});

test('how many shards, and who has them', () => {
  assert.equal(unitSuite.unitSuiteShardCount(undefined), 5);
  assert.equal(unitSuite.unitSuiteShardCount('1'), 1);
  assert.equal(unitSuite.unitSuiteShardCount('3'), 3);
  assert.equal(unitSuite.unitSuiteShardCount('99'), 8);
  assert.equal(unitSuite.unitSuiteShardCount('x'), 5);
  assert.equal(unitSuite.hasShardScript('{"scripts":{"test":"node --test","test:shard":"node --test --test-shard=$TEST_SHARD"}}'), true);
  assert.equal(unitSuite.hasShardScript('{"scripts":{"test":"node --test"}}'), false);
  assert.equal(unitSuite.hasShardScript('{"scripts":{"test:shard":"  "}}'), false);
  assert.equal(unitSuite.hasShardScript('{not json'), false);
});

// ── Running the shards ───────────────────────────────────────────────────

function shardRunner(answer = {}) {
  const calls = [];
  const runJob = async (opts) => {
    calls.push(opts);
    const shard = Number(opts.env.TEST_SHARD.split('/')[0]);
    const a = answer[shard];
    if (a instanceof Error) throw a;
    return { stdout: a || shardOutput(`/tmp/tmp.${shard}`) };
  };
  return { calls, runJob };
}
const options = { previewRunId: 'run-1', namePrefix: 'sv-unit-early', env: { REPO_URL: 'u', GIT_REF: 'r' }, signal: null };

test('each Job is told its shard, named and labelled as one, and asks for a shard\'s CPU', async () => {
  const { calls, runJob } = shardRunner();
  const tracker = unitSuite.makeUnitSuiteTracker(null);
  const out = await unitSuite.runUnitSuiteShards({}, { sessionId: 7, options, shards: 3, tracker, runJob });
  assert.deepEqual(calls.map((c) => c.env.TEST_SHARD), ['1/3', '2/3', '3/3']);
  assert.deepEqual(calls.map((c) => c.nameSuffix), [null, 'u2', 'u3']);
  assert.deepEqual(calls.map((c) => c.unitShard), ['1-of-3', '2-of-3', '3-of-3']);
  assert.ok(calls.every((c) => c.cpuRequest === '900m' && c.memory === '3g'), 'a shard\'s share of the quota');
  assert.ok(calls.every((c) => c.previewRunId === 'run-1' && c.namePrefix === 'sv-unit-early'));
  assert.ok(calls.every((c) => c.env.REPO_URL === 'u' && c.env.GIT_REF === 'r'), 'the same checkout everywhere');
  assert.match(out.stdout, /^# tests 9$/m);
});

test('a shard that failed makes a failed suite carrying every shard\'s output; one that could not run, a suite that could not run', async () => {
  const red = Object.assign(new Error('exit 1'), { code: 1,
    stdout: shardOutput('/tmp/tmp.2', { failures: [['broken', 'tests/x.test.js']] }) });
  const failing = shardRunner({ 2: red });
  const err = await unitSuite.runUnitSuiteShards({}, {
    sessionId: 7, options, shards: 3, tracker: unitSuite.makeUnitSuiteTracker(null), runJob: failing.runJob,
  }).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.shardNotRun, undefined);
  assert.match(err.stdout, /^# tests 10$/m, 'all three shards\' tests');
  assert.match(unitSuite.failureOutcomeParts(err.stdout, err.stderr).reason, /^tests\/x\.test\.js \(1\): broken \| /);

  const refused = Object.assign(new Error('exceeded quota'), { checkJobNotCreated: true, stdout: '', stderr: '' });
  const blocked = shardRunner({ 3: refused });
  const err2 = await unitSuite.runUnitSuiteShards({}, {
    sessionId: 7, options, shards: 3, tracker: unitSuite.makeUnitSuiteTracker(null), runJob: blocked.runJob,
  }).catch((e) => e);
  assert.equal(err2, refused);
  assert.equal(err2.shardNotRun, true);
});

test('maybeRunUnitSuite splits a repo with test:shard on Kubernetes, and reads it as one suite', async (t) => {
  const github = require('../src/services/github');
  const history = require('../src/services/check-history');
  t.mock.method(github, 'isEnabled', () => true);
  t.mock.method(github, 'getCloneUrl', async () => 'https://example.test/repo');
  t.mock.method(history, 'loadGraduated', async () => new Set());
  const pool = { query: async () => ({ rows: [] }) };
  const pkg = { scripts: { test: 'node --test', 'test:shard': 'node --test --test-shard=$TEST_SHARD' } };
  const calls = [];
  t.mock.method(kubernetes, 'runUnitSuiteJob', async (config, opts) => {
    calls.push(opts);
    const shard = opts.env.TEST_SHARD ? Number(opts.env.TEST_SHARD.split('/')[0]) : 1;
    if (shard === 2) {
      throw Object.assign(new Error('exit 1'), { code: 1,
        stdout: shardOutput('/tmp/tmp.2', { failures: [['broken', 'tests/x.test.js']] }) });
    }
    return { stdout: shardOutput(`/tmp/tmp.${shard}`) };
  });
  const args = { config: { workerRuntime: 'kubernetes' }, pool, appId: 1, sessionId: 9, repoOwner: 'o', repoName: 'r', ref: 'a'.repeat(40) };

  t.mock.method(github, 'getFileContent', async () => JSON.stringify(pkg));
  const red = await unitSuite.maybeRunUnitSuite(args);
  assert.equal(calls.length, 5);
  assert.equal(red.row.status, 'fail');
  assert.match(red.row.failureReason, /^tests\/x\.test\.js \(1\): broken \| # tests 16 \| # pass 15 \| # fail 1/);
  assert.equal(red.row.summary.tests, 16, 'the summary adds the shards up');
  assert.deepEqual(red.failingTests, { tests: [{ file: 'tests/x.test.js', test: 'broken' }], complete: true });

  calls.length = 0;
  process.env.UNIT_SUITE_SHARDS = '1';
  try {
    await unitSuite.maybeRunUnitSuite(args).catch(() => {});
    assert.equal(calls.length, 1, 'UNIT_SUITE_SHARDS=1: one Job');
    assert.equal(calls[0].env.TEST_SHARD, undefined);
  } finally { delete process.env.UNIT_SUITE_SHARDS; }

  calls.length = 0;
  t.mock.method(github, 'getFileContent', async () => JSON.stringify({ scripts: { test: 'node --test' } }));
  await unitSuite.maybeRunUnitSuite(args).catch(() => {});
  assert.equal(calls.length, 1, 'no test:shard, no split');
});

// ── The run script ───────────────────────────────────────────────────────

const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
// The script's clock, for a snippet of it run here, and its output without
// the phase-time line it ends with (pinned on its own below).
const FAKE_CLOCK = 'now_ms() { echo 1796813376000; }';
const withoutTiming = (stdout) => stdout.trim().split('\n').filter((l) => !l.startsWith(`${unitSuite.TIMING_SENTINEL}=`));

test('a shard runs the pretest, then test:shard; without TEST_SHARD, npm test as always', { skip: !hasBash && 'no bash' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-shard-script-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'x', 'test:shard': 'y' } }));
    const tail = unitSuite.RUN_SCRIPT.slice(unitSuite.RUN_SCRIPT.indexOf('TEST_CMD='));
    // The environment this test runs in may be a shard's own: a split suite
    // sets TEST_SHARD on every Job, and the "whole suite" case below must
    // not inherit it (10 Oct 2026: main went red on exactly that).
    const run = (shard) => {
      const env = { ...process.env };
      delete env.TEST_SHARD;
      if (shard) env.TEST_SHARD = shard;
      return spawnSync('bash', ['-c',
        `set -eu\nWS="${dir}"\ncd "${dir}"\n${FAKE_CLOCK}\nnpm() { echo "npm $*"; }\n${tail}`],
      { encoding: 'utf8', env });
    };
    const sharded = run('2/3');
    assert.equal(sharded.status, 0);
    assert.deepEqual(withoutTiming(sharded.stdout), ['npm run pretest --if-present', 'npm run test:shard']);
    assert.match(sharded.stdout, /^__UNIT_SUITE_TIMING__=shard=2\/3 .*pretest0=1796813376000 pretest1=1796813376000 tests0=1796813376000 tests1=1796813376000 end=1796813376000$/m);
    const whole = run(null);
    assert.deepEqual(withoutTiming(whole.stdout), ['npm test']);
    assert.match(whole.stdout, /^__UNIT_SUITE_TIMING__=shard=1\/1 .*pretest0= pretest1= tests0=1796813376000/m, 'no pretest of its own');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the SQL is validated once, in the first shard, beside its tests; either failing fails the suite', { skip: !hasBash && 'no bash' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-shard-lint-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'x', 'test:shard': 'y' } }));
    const script = unitSuite.RUN_SCRIPT;
    const from = script.indexOf('  if [ -z "${TEST_SHARD:-}" ] || [ "${TEST_SHARD%%/*}" = "1" ]; then');
    assert.ok(from > 0, 'the first shard\'s lint block');
    const lint = script.slice(from, script.indexOf('\n  fi\n', from) + '\n  fi\n'.length);
    const tail = script.slice(script.indexOf('TEST_CMD='));
    const run = (shard, lintRc, testRc) => {
      const env = { ...process.env, LINT_RC: String(lintRc), TEST_RC: String(testRc) };
      delete env.TEST_SHARD;
      if (shard) env.TEST_SHARD = shard;
      return spawnSync('bash', ['-c', `set -eu
WS="${dir}"
cd "${dir}"
${FAKE_CLOCK}
npm() {
  case "$*" in
    "run lint:sql") sleep 0.2; echo "lint ran"; return "$LINT_RC" ;;
    "run pretest --if-present") return 0 ;;
    *) echo "tests ran"; return "$TEST_RC" ;;
  esac
}
${lint}
${tail}`], { encoding: 'utf8', env });
    };
    const ok = run('1/3', 0, 0);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(withoutTiming(ok.stdout), ['tests ran', 'lint ran'], 'the tests do not wait for the lint; its output follows theirs');
    assert.match(ok.stdout, /^__UNIT_SUITE_TIMING__=shard=1\/3 .*lint0=1796813376000 lint1=1796813376000 /m, 'the lint\'s start and end');
    const lintRed = run('1/3', 3, 0);
    assert.equal(lintRed.status, 3, 'a failed lint fails a shard whose tests passed');
    assert.match(lintRed.stderr, /unit-suite: npm run lint:sql failed \(exit 3\)/);
    assert.equal(run('1/3', 0, 1).status, 1, 'failed tests fail it as before');
    assert.equal(run('1/3', 3, 1).status, 1, 'the tests\' own status is kept when both fail');
    const second = run('2/3', 3, 0);
    assert.equal(second.status, 0, 'only the first shard lints');
    assert.deepEqual(withoutTiming(second.stdout), ['tests ran']);
    assert.match(second.stdout, /^__UNIT_SUITE_TIMING__=shard=2\/3 .*lint0= lint1= /m, 'no lint, no lint times');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the platform\'s own test:shard is its time-balanced runner, which runs the test script\'s command', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).scripts;
  assert.equal(scripts['test:shard'], 'node scripts/test-shard.js');
  const runner = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'test-shard.js'), 'utf8');
  assert.match(runner, /opts = runOptionsOf\(pkg\)/, 'the planned files, with the test script\'s own preloads and timeout');
  assert.match(runner, /testCommand\(pkg, \[`--test-shard=\$\{shard\.k\}\/\$\{shard\.n\}`, \.\.\.files\]\)/, 'and node\'s --test-shard when there is no plan');
});

// ── Jobs and harvest ─────────────────────────────────────────────────────

test('a unit shard\'s Job: suffixed name, shard label, its requests', async (t) => {
  const created = [];
  kubernetes._setClientsForTest({
    batch: {
      createNamespacedJob: async ({ body }) => { created.push(body); return { metadata: { uid: 'u' } }; },
      readNamespacedJob: async () => ({ status: { succeeded: 1 } }),
      deleteNamespacedJob: async () => {},
    },
    core: {
      createNamespacedSecret: async ({ body }) => body,
      readNamespacedSecret: async () => ({ metadata: {} }),
      replaceNamespacedSecret: async () => ({}),
      deleteNamespacedSecret: async () => {},
      listNamespacedPod: async () => ({ items: [{ metadata: { name: 'p' }, status: {} }] }),
      readNamespacedPodLog: async () => '',
    },
  });
  t.after(() => kubernetes._setClientsForTest(null));
  const config = { kubernetes: { captureImage: 'c@sha256:a', workerImage: 'w@sha256:b', workerNamespace: 'w', workerServiceAccount: 's' } };
  await kubernetes.runUnitSuiteJob(config, { sessionId: 7, env: { TEST_SHARD: '2/3' }, cmd: ['true'], previewRunId: 'r1',
    nameSuffix: 'u2', unitShard: '2-of-3', cpuRequest: '1500m', memory: '3g', cpus: '8' });
  const [job] = created;
  assert.equal(job.metadata.name, 'sv-unit-suite-s7-r1-u2');
  assert.equal(job.metadata.labels['social.usernode.io/unit-shard'], '2-of-3');
  const { resources } = job.spec.template.spec.containers[0];
  assert.equal(resources.requests.cpu, '1500m');
  assert.equal(resources.limits.cpu, '8');
  assert.equal(resources.limits.memory, '3Gi');
});

test('the shards of a run with a UUID id each get an input Secret of their own (10 Oct 2026)', async (t) => {
  // Cut from the Job's name, `-input` pushed the shard's suffix off the end
  // of the 63-character limit, every shard asked for the same Secret, and
  // only the first could start: every proposal's split unit suite was a
  // suite that could not run.
  const secrets = [];
  const jobs = [];
  kubernetes._setClientsForTest({
    batch: {
      createNamespacedJob: async ({ body }) => { jobs.push(body); return { metadata: { uid: `u${jobs.length}` } }; },
      readNamespacedJob: async () => ({ status: { succeeded: 1 } }),
      deleteNamespacedJob: async () => {},
    },
    core: {
      createNamespacedSecret: async ({ body }) => {
        if (secrets.includes(body.metadata.name)) throw Object.assign(new Error('already exists'), { code: 409 });
        secrets.push(body.metadata.name);
        return body;
      },
      readNamespacedSecret: async () => ({ metadata: {} }),
      replaceNamespacedSecret: async () => ({}),
      deleteNamespacedSecret: async () => {},
      listNamespacedPod: async () => ({ items: [{ metadata: { name: 'p' }, status: {} }] }),
      readNamespacedPodLog: async () => '',
    },
  });
  t.after(() => kubernetes._setClientsForTest(null));
  const config = { kubernetes: { captureImage: 'c@sha256:a', workerImage: 'w@sha256:b', workerNamespace: 'w', workerServiceAccount: 's' } };
  const runId = '3e9bc660-fd0a-4ed4-9bb0-a07942694a33';
  for (const namePrefix of [null, 'sv-unit-early']) {
    secrets.length = 0;
    jobs.length = 0;
    await Promise.all([1, 2, 3].map((k) => kubernetes.runUnitSuiteJob(config, {
      sessionId: 7736, env: { TEST_SHARD: `${k}/3` }, cmd: ['true'], previewRunId: runId,
      ...(namePrefix ? { namePrefix } : {}), nameSuffix: k === 1 ? null : `u${k}`, unitShard: `${k}-of-3`,
    })));
    assert.equal(new Set(secrets).size, 3, `${namePrefix || 'sv-unit-suite'}: ${secrets.join(', ')}`);
    assert.ok(secrets.every((n) => n.length <= 63 && n.endsWith('-input')));
    const shardSecret = (job) => job.spec.template.spec.containers[0].env[0].valueFrom.secretKeyRef.name;
    assert.equal(new Set(jobs.map(shardSecret)).size, 3, 'each Job reads its own');
  }
});

test('findCheckJobs: every unit shard, and how many the run had', async (t) => {
  const job = (name, shard) => ({ metadata: { name, labels: shard ? { 'social.usernode.io/unit-shard': shard } : {} }, status: {} });
  kubernetes._setClientsForTest({ batch: { listNamespacedJob: async () => ({ items: [
    job('sv-unit-suite-s7-r1-u3', '3-of-3'), job('sv-unit-suite-s7-r1', '1-of-3'), job('sv-unit-suite-s7-r1-u2', '2-of-3'),
  ] }) }, core: {} });
  t.after(() => kubernetes._setClientsForTest(null));
  const found = await kubernetes.findCheckJobs({ kubernetes: { workerNamespace: 'w' } }, { sessionId: 7, previewRunId: 'r1' });
  assert.deepEqual(found.unitSuites.map((j) => j.name), ['sv-unit-suite-s7-r1', 'sv-unit-suite-s7-r1-u2', 'sv-unit-suite-s7-r1-u3']);
  assert.equal(found.unitSuite.name, 'sv-unit-suite-s7-r1');
  assert.equal(found.unitShards, 3);
});

test('a split suite counts once among running unit suites', async (t) => {
  const job = (name, run) => ({ metadata: { name, labels: { 'social.usernode.io/preview-run-id': run } }, status: {} });
  kubernetes._setClientsForTest({ batch: { listNamespacedJob: async () => ({ items: [
    job('sv-unit-early-s7-a', 'a'), job('sv-unit-early-s7-a-u2', 'a'), job('sv-unit-early-s7-a-u3', 'a'),
    job('sv-unit-suite-s8-b', 'b'), job('sv-capture-s8-b', 'b'),
  ] }) }, core: {} });
  t.after(() => kubernetes._setClientsForTest(null));
  assert.equal(await kubernetes.countRunningUnitSuiteJobs({ kubernetes: { workerNamespace: 'w' } }), 2);
});

test('the harvest joins a run\'s unit shards, and a missing shard is no suite at all', () => {
  const ok = (root) => ({ state: 'succeeded', stdout: shardOutput(root), stderr: '', exitCode: 0, timedOut: false });
  const one = ok('/tmp/tmp.A');
  assert.equal(checkHarvest.joinUnitResults([one]), one, 'one Job reads as it always has');
  const joined = checkHarvest.joinUnitResults([ok('/tmp/tmp.A'), ok('/tmp/tmp.B'), ok('/tmp/tmp.C')], 3);
  assert.equal(joined.state, 'succeeded');
  assert.match(joined.stdout, /^# tests 9$/m);
  const red = checkHarvest.joinUnitResults([ok('/tmp/tmp.A'),
    { state: 'failed', stdout: shardOutput('/tmp/tmp.B', { failures: [['x', 'tests/x.test.js']] }), exitCode: 1 }], 2);
  assert.equal(red.state, 'failed');
  assert.equal(red.exitCode, 1);
  assert.equal(checkHarvest.joinUnitResults([ok('/tmp/tmp.A'), ok('/tmp/tmp.B')], 3), null, 'part of a suite is not the suite');
  assert.equal(checkHarvest.joinUnitResults([ok('/tmp/tmp.A'), { state: 'gone', stdout: '' }], 2).state, 'gone');
  // A red shard is a red suite: a missing or vanished one cannot make it pass.
  const redShard = { state: 'failed', stdout: shardOutput('/tmp/tmp.B', { failures: [['x', 'tests/x.test.js']] }), stderr: '', exitCode: 1 };
  assert.equal(checkHarvest.joinUnitResults([ok('/tmp/tmp.A'), redShard], 3).state, 'failed', 'a shard missing beside a red one');
  assert.equal(checkHarvest.joinUnitResults([redShard, { state: 'gone', stdout: '' }], 2).state, 'failed', 'a shard gone beside a red one');
});

// ── Where each shard's time goes ─────────────────────────────────────────
//
// The run waits for its slowest shard, so to choose between more shards and
// less setup per shard the platform records, per shard: the Job's wait for
// the pool and a node, the image pull, the script's phases (fetch, install,
// PostgreSQL, pretest, tests, the SQL lint beside them), the plan's estimate
// for its tests against what they took, and the suite's slowest shard and
// spread. It is a record only: nothing about the verdict reads it.

const T0 = 1796813376000;
function timingLine(k, n, at, { lint = false } = {}) {
  const v = (ms) => String(T0 + ms);
  return `${unitSuite.TIMING_SENTINEL}=shard=${k}/${n} start=${v(0)} cloned=${v(3000)} installed=${v(23000)}`
    + ` pg0=${v(23100)} pg1=${v(25000)} lint0=${lint ? v(25100) : ''} lint1=${lint ? v(70000) : ''}`
    + ` pretest0=${v(25200)} pretest1=${v(33000)} tests0=${v(33000)} tests1=${v(at)} end=${v(at + 100)}`;
}
const timedOutput = (k, n, at, opts) => [shardOutput(`/tmp/tmp.${k}`),
  `# shard-time ${k}/${n}: planned 26000 ms, took ${at - 33500} ms`, timingLine(k, n, at, opts)].join('\n');

test('a shard\'s phase times: its Pod\'s start, the script\'s phases, its tests against the plan', () => {
  const pod = { requestedAt: T0 - 9000, createdAt: T0 - 8000, podCreatedAt: T0 - 8000, scheduledAt: T0 - 7000, startedAt: T0 - 1000 };
  assert.deepEqual(unitSuite.shardTiming(timedOutput(1, 5, 80000, { lint: true }), pod), {
    shard: 1, of: 5,
    poolWaitMs: 1000, scheduleMs: 1000, podStartMs: 6000,
    fetchMs: 3000, installMs: 20000, postgresMs: 1900, pretestMs: 7800, testsMs: 47000,
    plannedTestsMs: 26000, runnerTestsMs: 46500,
    lintMs: 44900, lintTailMs: 0,
    scriptMs: 80100, totalMs: 89100,
  });
  // An app's own suite: no PostgreSQL, no pretest, no plan, no Pod read.
  const app = `${unitSuite.TIMING_SENTINEL}=shard=1/1 start=${T0} cloned=${T0 + 1000} installed=${T0 + 9000}`
    + ` pg0= pg1= lint0= lint1= pretest0= pretest1= tests0=${T0 + 9000} tests1=${T0 + 19000} end=${T0 + 19050}`;
  assert.deepEqual(unitSuite.shardTiming(app), {
    shard: 1, of: 1, fetchMs: 1000, installMs: 8000, testsMs: 10000, scriptMs: 19050,
  });
  assert.equal(unitSuite.shardTiming(shardOutput('/tmp/tmp.1')), null, 'no timing line (setup failed, or the log lost its end)');
});

test('the suite\'s timings: every shard in order, the slowest and the spread, on one basis', () => {
  const pod = () => ({ requestedAt: T0 - 2000, createdAt: T0 - 1000, scheduledAt: T0 - 1000, startedAt: T0 });
  const all = unitSuite.suiteTimings([
    { stdout: timedOutput(2, 3, 90000), podTimes: pod() },
    { stdout: timedOutput(1, 3, 70000, { lint: true }), podTimes: pod() },
    { stdout: timedOutput(3, 3, 60000), podTimes: pod() },
  ]);
  assert.deepEqual(all.shards.map((s) => s.shard), [1, 2, 3]);
  assert.equal(all.slowestBy, 'totalMs');
  assert.equal(all.slowestShard, 2);
  assert.equal(all.slowestMs, 92100);
  assert.equal(all.spreadMs, 30000);
  // A shard whose Pod was not read is compared with the others by its
  // script's time alone; one that printed nothing is counted as untimed.
  const mixed = unitSuite.suiteTimings([
    { stdout: timedOutput(1, 3, 70000), podTimes: pod() },
    { stdout: timedOutput(2, 3, 90000) },
    { stdout: shardOutput('/tmp/tmp.3') },
  ]);
  assert.equal(mixed.slowestBy, 'scriptMs');
  assert.equal(mixed.slowestShard, 2);
  assert.equal(mixed.spreadMs, 20000);
  assert.equal(mixed.untimedShards, 1);
  assert.equal(unitSuite.suiteTimings([{ stdout: '' }]), null);
  const forLog = unitSuite.timingsForLog(all);
  assert.equal(forLog.slowestShard, 2);
  assert.equal(forLog.shards[0], '1/3 pool=1000 sched=0 pull=1000 fetch=3000 install=20000 pg=1900 pretest=7800 '
    + 'tests=37000 planned=26000 runner=36500 lint=44900 lintTail=0 script=70100 total=72100');
  // A shard that waited for the pool is slower by its wait: the run waited too.
  const waited = unitSuite.suiteTimings([
    { stdout: timedOutput(1, 2, 40000), podTimes: { requestedAt: T0 - 60000, createdAt: T0 - 1000 } },
    { stdout: timedOutput(2, 2, 60000), podTimes: { requestedAt: T0 - 1000, createdAt: T0 - 1000 } },
  ]);
  assert.equal(waited.slowestShard, 1);
});

test('the timings ride on what the shards return and throw, into the row and the log line', async (t) => {
  const answers = {};
  const runJob = async (opts) => {
    const k = Number(opts.env.TEST_SHARD.split('/')[0]);
    const podTimes = { requestedAt: T0 - 2000, createdAt: T0 - 1000, scheduledAt: T0, startedAt: T0 };
    if (answers[k]) throw Object.assign(answers[k], { podTimes });
    return { stdout: timedOutput(k, 3, 50000 + k * 10000), podTimes };
  };
  const out = await unitSuite.runUnitSuiteShards({}, {
    sessionId: 7, options, shards: 3, tracker: unitSuite.makeUnitSuiteTracker(null), runJob,
  });
  assert.equal(out.timings.slowestShard, 3);
  assert.equal(out.timings.shards.length, 3);
  answers[2] = Object.assign(new Error('exit 1'), { code: 1,
    stdout: `${shardOutput('/tmp/tmp.2', { failures: [['broken', 'tests/x.test.js']] })}\n${timingLine(2, 3, 99000)}` });
  const err = await unitSuite.runUnitSuiteShards({}, {
    sessionId: 7, options, shards: 3, tracker: unitSuite.makeUnitSuiteTracker(null), runJob,
  }).catch((e) => e);
  assert.equal(err.timings.slowestShard, 2, 'a failed shard\'s times are kept too');
  assert.equal(err.timings.shards[1].podStartMs, 0);
  // The timing lines are sentinels: a red suite's reason never shows one.
  assert.doesNotMatch(unitSuite.failureOutcomeParts(err.stdout, err.stderr).reason, /__UNIT_SUITE_TIMING__/);

  const github = require('../src/services/github');
  const history = require('../src/services/check-history');
  const logger = require('../src/services/logger');
  t.mock.method(github, 'isEnabled', () => true);
  t.mock.method(github, 'getCloneUrl', async () => 'https://example.test/repo');
  t.mock.method(history, 'loadGraduated', async () => new Set());
  t.mock.method(github, 'getFileContent', async () => JSON.stringify({ scripts: { test: 'node --test', 'test:shard': 'x' } }));
  t.mock.method(kubernetes, 'runUnitSuiteJob', async (config, opts) => {
    const k = Number(opts.env.TEST_SHARD.split('/')[0]);
    return {
      stdout: timedOutput(k, 5, 40000 + k * 1000),
      podTimes: { requestedAt: T0 - 1000, createdAt: T0 - 500, scheduledAt: T0, startedAt: T0 },
    };
  });
  const logged = [];
  t.mock.method(logger, 'info', (...args) => { logged.push(args); });
  const outcome = await unitSuite.maybeRunUnitSuite({
    config: { workerRuntime: 'kubernetes' }, pool: { query: async () => ({ rows: [] }) },
    appId: 1, sessionId: 9, repoOwner: 'o', repoName: 'r', ref: 'a'.repeat(40),
  });
  assert.equal(outcome.row.status, 'pass');
  assert.equal(outcome.row.timings.shards.length, 5);
  assert.equal(outcome.row.timings.slowestShard, 5);
  assert.equal(outcome.row.timings.spreadMs, 4000);
  const finished = logged.find(([, msg]) => msg === 'Unit suite finished');
  assert.ok(finished, 'the suite\'s log line');
  assert.equal(finished[2].timings.slowestShard, 5);
  assert.equal(finished[2].timings.shards.length, 5);
});

// ── A shard killed for time or memory ────────────────────────────────────
//
// A shard killed after tests started never prints its `# shard k/n:` line and
// has no summary of its own. The suite could not complete: report that rather
// than failing the change, and do not blame the missing file-count line.

const SHARD_PLAN = 'abc123';
const shardFilesLine = (k, n, total) => `# shard ${k}/${n}: ran 2 of 2 planned files (${total} in all, plan ${SHARD_PLAN})`;
const passingShardWithFiles = (k, n, total = n * 2) => `${shardOutput(`/tmp/tmp.${k}`)}\n${shardFilesLine(k, n, total)}`;
const killedStdout = (root) => [`${ROOT_SENTINEL}=${root}`, SETUP_DONE_SENTINEL, 'ok 1 - started', 'ok 2 - still going'].join('\n');
const killedError = (root, { stderr, code = 1 }) => Object.assign(new Error(stderr || 'shard failed'), {
  code, killed: true, stderr, stdout: killedStdout(root), captureJobTerminated: true,
});

function liveKilledRunner(t, errors, { graduated = true } = {}) {
  const github = require('../src/services/github');
  const history = require('../src/services/check-history');
  const appManifest = require('../src/services/app-manifest');
  t.mock.method(github, 'isEnabled', () => true);
  t.mock.method(github, 'getCloneUrl', async () => 'https://example.test/repo');
  t.mock.method(github, 'getFileContent', async () => JSON.stringify({ scripts: { test: 'node --test', 'test:shard': 'x' } }));
  t.mock.method(history, 'loadGraduated', async () => new Set(
    graduated ? [appManifest.checkKey(unitSuite.UNIT_CHECK_NAME, unitSuite.UNIT_CHECK_PATH)] : []));
  t.mock.method(kubernetes, 'runUnitSuiteJob', async (config, opts) => {
    const k = Number(opts.env.TEST_SHARD.split('/')[0]);
    if (errors[k]) throw errors[k];
    return { stdout: passingShardWithFiles(k, 5) };
  });
  return () => unitSuite.maybeRunUnitSuite({
    config: { workerRuntime: 'kubernetes' }, pool: { query: async () => ({ rows: [] }) },
    appId: 1, sessionId: 9, repoOwner: 'o', repoName: 'r', ref: 'a'.repeat(40),
  });
}

test('a shard OOM-killed among passing shards: the suite could not complete, not a failure', async (t) => {
  const killed = killedError('/tmp/tmp.5', { stderr: 'BackoffLimitExceeded: OOMKilled', code: 137 });
  const runJob = async (opts) => {
    const k = Number(opts.env.TEST_SHARD.split('/')[0]);
    if (k === 5) throw killed;
    return { stdout: passingShardWithFiles(k, 5) };
  };
  const err = await unitSuite.runUnitSuiteShards({}, {
    sessionId: 7, options, shards: 5, tracker: unitSuite.makeUnitSuiteTracker(null), runJob,
  }).catch((e) => e);
  assert.equal(err.shardNotRun, true);
  assert.equal(err.killed, true);
  assert.equal(err.notRun.detail, 'The unit suite could not complete: a shard ran out of memory.');
  assert.match(err.notRun.reason, /^The unit suite could not complete: a shard ran out of memory\. \| BackoffLimitExceeded: OOMKilled$/);
  assert.doesNotMatch(err.notRun.reason, /600s|did not run every test file/);
  assert.doesNotMatch(err.stdout, /# tests 12|# shard [1-4]\/5/, 'only the killed shard\'s partial output is carried');

  const visuals = require('../src/services/visuals');
  const out = await liveKilledRunner(t, { 5: killedError('/tmp/tmp.5', { stderr: 'BackoffLimitExceeded: OOMKilled', code: 137 }) })();
  assert.equal(out.row.status, 'fail');
  assert.equal(out.row.couldNotRun, true);
  assert.equal(out.row.advisory, false);
  assert.equal(out.row.failureReason.split(' | ')[0], 'The unit suite could not complete: a shard ran out of memory.');
  assert.equal(out.row.summary, undefined, 'a partial shard count never becomes the expected total');
  assert.equal(out.history, null);
  assert.equal(out.notRun, 'The unit suite could not complete: a shard ran out of memory.');
  const frame = { index: 0, status: 'pass', name: 'Loads /', path: '/', consoleErrors: [], failureReason: '' };
  const dispatched = [{ index: 0, checkKey: 'k0', name: 'Loads /', path: '/', graduated: true }];
  const verdict = visuals.classifyTests([frame], 1, { dispatched, sentinel: null, extraRows: [out.row] });
  assert.equal(verdict.state, 'error');
  assert.equal(verdict.platformFault, false);
  assert.equal(verdict.errorDetail, 'The unit suite could not complete: a shard ran out of memory.');
});

test('a shard killed at the 600s deadline among passing shards names time', async (t) => {
  const out = await liveKilledRunner(t, { 5: killedError('/tmp/tmp.5', { stderr: 'DeadlineExceeded' }) })();
  assert.equal(out.row.couldNotRun, true);
  assert.equal(out.row.failureReason.split(' | ')[0], 'The unit suite could not complete: a shard did not finish in 600s.');
  assert.equal(out.notRun, 'The unit suite could not complete: a shard did not finish in 600s.');
  assert.equal(out.history, null);
});

test('a shard out of memory and another out of time name both', async (t) => {
  const out = await liveKilledRunner(t, {
    4: killedError('/tmp/tmp.4', { stderr: 'BackoffLimitExceeded: OOMKilled', code: 137 }),
    5: killedError('/tmp/tmp.5', { stderr: 'DeadlineExceeded' }),
  })();
  assert.equal(out.row.couldNotRun, true);
  assert.equal(out.notRun, 'The unit suite could not complete: shards ran out of memory and time.');
  assert.equal(out.history, null);
});

test('collected shards: a killed shard reads as not run, with no coverage error', async () => {
  const ok = (k) => ({ state: 'succeeded', stdout: passingShardWithFiles(k, 5), stderr: '', exitCode: 0, timedOut: false });
  const passing = [1, 2, 3, 4].map(ok);
  const oom = { state: 'failed', stdout: killedStdout('/tmp/tmp.5'), stderr: 'BackoffLimitExceeded: OOMKilled', exitCode: 137, timedOut: true };
  const joined = checkHarvest.joinUnitResults([...passing, oom], 5);
  assert.equal(joined.shardNotRun, true);
  assert.equal(joined.state, 'failed');
  assert.equal(joined.notRun.detail, 'The unit suite could not complete: a shard ran out of memory.');
  assert.doesNotMatch(joined.stdout, /did not run every test file/);
  const out = await unitSuite.outcomeFromLog({
    pool: null, appId: 9, sessionId: 42, succeeded: false, stdout: joined.stdout, stderr: joined.stderr,
    timedOut: joined.timedOut, exitCode: joined.exitCode, graduated: true,
    podStart: joined.podStart || null, shardNotRun: !!joined.shardNotRun, notRun: joined.notRun || null,
  });
  assert.equal(out.row.couldNotRun, true);
  assert.equal(out.row.failureReason.split(' | ')[0], 'The unit suite could not complete: a shard ran out of memory.');
  assert.doesNotMatch(out.row.failureReason, /did not run every test file/);
  assert.equal(out.history, null);

  const timedOut = { state: 'timeout', stdout: killedStdout('/tmp/tmp.5'), stderr: '', exitCode: null, timedOut: true };
  const timed = checkHarvest.joinUnitResults([...passing, timedOut], 5);
  assert.equal(timed.shardNotRun, true);
  assert.equal(timed.notRun.detail, 'The unit suite could not complete: a shard did not finish in 600s.');
  const timedOutcome = await unitSuite.outcomeFromLog({
    pool: null, appId: 9, sessionId: 42, succeeded: false, stdout: timed.stdout, stderr: timed.stderr,
    timedOut: timed.timedOut, exitCode: timed.exitCode, graduated: true,
    shardNotRun: !!timed.shardNotRun, notRun: timed.notRun || null,
  });
  assert.equal(timedOutcome.row.couldNotRun, true);
  assert.equal(timedOutcome.history, null);
  assert.equal(timedOutcome.notRun, 'The unit suite could not complete: a shard did not finish in 600s.');
});

test('a non-killed shard missing its file-count line is still a coverage failure', async () => {
  const runJob = async (opts) => {
    const k = Number(opts.env.TEST_SHARD.split('/')[0]);
    return { stdout: k === 1 ? passingShardWithFiles(1, 2, 4) : shardOutput(`/tmp/tmp.${k}`) };
  };
  const err = await unitSuite.runUnitSuiteShards({}, {
    sessionId: 7, options, shards: 2, tracker: unitSuite.makeUnitSuiteTracker(null), runJob,
  }).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.code, 1);
  assert.equal(err.shardNotRun, undefined);
  assert.match(err.message, /1 of 2 shards did not say which files they ran/);
  assert.match(err.stdout, /unit-suite: The unit suite's shards did not run every test file: 1 of 2 shards did not say which files they ran\./);

  const joined = checkHarvest.joinUnitResults([
    { state: 'succeeded', stdout: passingShardWithFiles(1, 2, 4), stderr: '', exitCode: 0, timedOut: false },
    { state: 'succeeded', stdout: shardOutput('/tmp/tmp.2'), stderr: '', exitCode: 0, timedOut: false },
  ], 2);
  assert.equal(joined.state, 'failed');
  assert.equal(joined.exitCode, 1);
  assert.match(joined.stdout, /1 of 2 shards did not say which files they ran/);
});

test('a suite that printed no timing line keeps its row as it was', async (t) => {
  const github = require('../src/services/github');
  const history = require('../src/services/check-history');
  t.mock.method(github, 'isEnabled', () => true);
  t.mock.method(github, 'getCloneUrl', async () => 'https://example.test/repo');
  t.mock.method(history, 'loadGraduated', async () => new Set());
  t.mock.method(github, 'getFileContent', async () => JSON.stringify({ scripts: { test: 'node --test' } }));
  t.mock.method(kubernetes, 'runUnitSuiteJob', async () => ({ stdout: shardOutput('/tmp/tmp.1') }));
  const outcome = await unitSuite.maybeRunUnitSuite({
    config: { workerRuntime: 'kubernetes' }, pool: { query: async () => ({ rows: [] }) },
    appId: 1, sessionId: 9, repoOwner: 'o', repoName: 'r', ref: 'a'.repeat(40),
  });
  assert.equal(outcome.row.status, 'pass');
  assert.equal('timings' in outcome.row, false);
});
