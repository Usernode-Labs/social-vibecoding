'use strict';

// Small test files sharing a process (scripts/test-batch.js, the batch pass
// of scripts/test-shard.js, the batch mode of tests/lib/shard-ledger.js).
//
// The first test keeps tests/baselines/test-batchable.json honest: a file
// on it that no longer passes the source rules fails here, whatever the
// runner would do with it (it re-checks, and runs such a file alone).
//
// test:changed: when tests/ (an edit to any test file may take it past the rules while it is on tests/baselines/test-batchable.json)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const testBatch = require('../scripts/test-batch');
const testShard = require('../scripts/test-shard');
const unitSuite = require('../src/services/unit-suite');

test('every file on the batch list exists and passes the source rules today', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, testBatch.LIST_FILE), 'utf8'));
  assert.equal(raw.version, 1);
  assert.ok(Array.isArray(raw.files));
  assert.deepEqual(raw.files, [...new Set(raw.files)].sort(), 'sorted, each once');
  const bad = raw.files
    .map((file) => [file, /^tests\/[^/]+\.test\.js$/.test(file) ? testBatch.fileProblems(file, ROOT) : ['is not a test file']])
    .filter(([, problems]) => problems.length)
    .map(([file, problems]) => `${file}: ${problems.join('; ')}`);
  assert.deepEqual(bad, [], 'take these off the list with `node scripts/test-batch.js --write`, or make them pass the rules');
});

test('the source rules pass a file that only reads and asserts, and refuse each way one file can reach the next', () => {
  const clean = [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const src = fs.readFileSync(path.join(__dirname, '..', 'x.js'), 'utf8');",
    "test('x', () => { assert.match(src, /x/); assert.ok(process.platform); assert.ok(process.cwd()); });",
  ].join('\n');
  assert.deepEqual(testBatch.problemsOf(clean), []);
  const refused = {
    "require('../src/services/x')": /requires \.\.\/src\/services\/x/,
    "require('pg')": /requires pg/,
    "require('node:child_process')": /requires node:child_process/,
    "require('node:http')": /requires node:http/,
    "require('./lib/render-tsx')": /requires \.\/lib\/render-tsx/,
    'process.env.X = 1': /process state/,
    'const { env } = process; env.TZ = "UTC";': /process state/,
    'const p = process;': /process state/,
    "process.on('exit', () => {})": /process state/,
    'process.exitCode = 1': /process state/,
    "process.chdir('/')": /process state/,
    'globalThis.x = 1': /globalThis/,
    'global.fetch = null': /global object/,
    "test.mock.method(fs, 'readFileSync')": /mocks/,
    "mock.module('x')": /mocks/,
    "test.only('x', () => {})": /\.only/,
    'beforeEach(() => {})': /test hook/,
    'test.after(() => {})': /test hook/,
    'after(async () => {})': /test hook/,
    'before(setup)': /test hook/,
    'afterEach(function () {})': /test hook/,
    'setInterval(() => {}, 10)': /interval/,
    "fs.watch('.')": /watches/,
    'delete require.cache[x]': /module cache/,
    "vm.runInThisContext('1')": /shared context/,
    'Error.prepareStackTrace = null': /errors are stacked/,
    'Array.prototype.x = 1': /prototype/,
    "await import('./x.mjs')": /dynamically/,
    'require(name)': /cannot read/,
    "require('./helper',)": /cannot read/,
    'const r = require;': /passes require around/,
    "test.beforeEach(setup, { timeout: 500 })": /test hook/,
    "Object.defineProperty(globalThis, 'x', {})": /globalThis/,
    'console.log = () => {}': /console/,
    "import test from 'node:test';": /ES module/,
  };
  for (const [line, why] of Object.entries(refused)) {
    const problems = testBatch.problemsOf(`${clean}\n${line}\n`);
    assert.ok(problems.some((p) => why.test(p)), `${line}: ${problems.join('; ') || 'passed'}`);
  }
  // Reading what a file says about such things is not doing them.
  assert.deepEqual(testBatch.problemsOf(`${clean}\nassert.ok(!src.includes('afterEach'));\nconst before = 1;\n// works as before (#4513), the only: case\n`), []);
  assert.deepEqual(testBatch.problemsOf(`${clean}\nconst p = Foo.prototype.x === 1;\n`), []);
});

test('only a listed, measured, small file with no heap of its own, passing the rules now, is batched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-batch-'));
  try {
    fs.mkdirSync(path.join(dir, 'tests', 'baselines'), { recursive: true });
    const ok = "const test = require('node:test');\ntest('x', () => {});\n";
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) fs.writeFileSync(path.join(dir, 'tests', `${n}.test.js`), ok);
    fs.writeFileSync(path.join(dir, 'tests', 'e.test.js'), `${ok}process.env.X = '1';\n`);
    const raw = {
      version: 1, defaultSeconds: 1,
      files: { 'tests/a.test.js': [0.2, 1], 'tests/b.test.js': [2, 1], 'tests/c.test.js': [0.1, 1], 'tests/d.test.js': [0.3, 1], 'tests/e.test.js': [0.1, 1], 'tests/f.test.js': [0.1, 1] },
      unmeasured: ['tests/c.test.js'],
      overrides: { 'tests/f.test.js': { cores: 3, why: 'x' } },
    };
    const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js', 'tests/e.test.js', 'tests/f.test.js'];
    const got = testBatch.batchable(files, {
      root: dir, raw, list: [...files, 'tests/gone.test.js'], heapOverrides: { 'tests/d.test.js': { heapMiB: 999 } },
    });
    // b is slow, c a placeholder, d needs its own heap, e touches the
    // environment, f's cores are set by hand: only a is left.
    assert.deepEqual(got, ['tests/a.test.js']);
    assert.deepEqual(testBatch.batchable(['tests/a.test.js'], { root: dir, raw, list: [] }), [], 'off the list, alone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('batchesOf deals files into balanced batches, deterministically, and leaves too few alone', () => {
  const files = Array.from({ length: 20 }, (_, i) => `tests/f${String(i).padStart(2, '0')}.test.js`);
  const raw = { files: Object.fromEntries(files.map((f, i) => [f, [0.05 + (i % 5) * 0.1, 1]])) };
  const { batches, alone } = testBatch.batchesOf(files, raw, 3);
  assert.equal(batches.length, 3);
  assert.deepEqual(alone, []);
  assert.deepEqual(batches.flat().sort(), files, 'every file once');
  const totals = batches.map((b) => b.reduce((s, f) => s + raw.files[f][0], 0));
  assert.ok(Math.max(...totals) - Math.min(...totals) <= 0.45 + 1e-9, `balanced: ${totals}`);
  assert.deepEqual(testBatch.batchesOf([...files].reverse(), raw, 3), { batches, alone }, 'the same batches in any order');
  // Twenty files cannot make seven batches of four.
  assert.equal(testBatch.batchesOf(files, raw, 7).batches.length, 5);
  assert.deepEqual(testBatch.batchesOf(files.slice(0, 3), raw, 7), { batches: [], alone: files.slice(0, 3) });
  // One slow file beside seven quick ones: balanced by time it would be a
  // batch of one, so it runs alone and the rest are one batch.
  const skew = { files: { 'tests/slow.test.js': [0.5, 1], ...Object.fromEntries(files.slice(0, 7).map((f) => [f, [0.01, 1]])) } };
  const uneven = testBatch.batchesOf(['tests/slow.test.js', ...files.slice(0, 7)], skew, 7);
  assert.deepEqual(uneven.alone, ['tests/slow.test.js']);
  assert.deepEqual(uneven.batches, [files.slice(0, 7)]);
});

test('the batch pass runs after any file with a heap of its own and before the rest', () => {
  const sizing = { concurrency: 7, heapMiB: 201 };
  const passes = [
    { files: ['tests/big.test.js'], concurrency: 1, heapMiB: 1280 },
    { files: ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'], concurrency: 7, heapMiB: 201 },
  ];
  const out = testShard.withBatchPass(passes, [['tests/a.test.js', 'tests/b.test.js']], sizing);
  assert.deepEqual(out.map((p) => p.files), [['tests/big.test.js'], ['tests/a.test.js', 'tests/b.test.js'], ['tests/c.test.js']]);
  assert.equal(out[1].concurrency, 1, 'one batch, one process');
  assert.deepEqual(testShard.withBatchPass(passes, [], sizing), passes);
  // No memory limit: one pass of every file, and the batches before it.
  const free = testShard.withBatchPass([{ files: ['tests/a.test.js', 'tests/c.test.js'], concurrency: 7, heapMiB: null }], [['tests/a.test.js']], { concurrency: 7, heapMiB: null });
  assert.deepEqual(free.map((p) => p.files), [['tests/a.test.js'], ['tests/c.test.js']]);
});

test('a batch runs node with the test script\'s preloads, the ledger, isolation off and TAP', () => {
  const args = testShard.batchArgs(['tests/a.test.js', 'tests/b.test.js'],
    { requires: ['./tests/lib/test-net.js'], timeout: 180000, childForceExit: true }, { heapMiB: 201 });
  assert.deepEqual(args, [
    '--require', './tests/lib/test-net.js', '--require', './tests/lib/shard-ledger.js', '--max-old-space-size=201',
    '--test', '--experimental-test-isolation=none', '--test-reporter=tap', '--test-force-exit', '--test-timeout=180000',
    'tests/a.test.js', 'tests/b.test.js',
  ]);
});

test('the shard\'s summary adds every pass\'s counts and prints them once; other lines pass through whole', () => {
  const counts = testShard.makeSummary();
  const out = [];
  const sink = testShard.summaryFilter(counts, (t) => out.push(t));
  sink.push('ok 1 - a\n# tests 2\n# pa');
  sink.push('ss 2\n# fail 0\n# duration_ms 12.5\n#  tests in a comment\n');
  sink.push('ok 1 - b\n# tests 3\n# pass 2\n# fail 1');
  sink.end();
  assert.equal(out.join(''), 'ok 1 - a\n#  tests in a comment\nok 1 - b\n');
  assert.deepEqual(counts.lines(40), ['# tests 5', '# pass 4', '# fail 1', '# duration_ms 40']);
  assert.deepEqual(testShard.makeSummary().lines(1), [], 'nothing counted, nothing printed');
});

// ── End to end: a shard that batches, on a repository of small files ──

function miniRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-shard-batch-'));
  fs.mkdirSync(path.join(dir, 'tests', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests', 'baselines'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'tests', 'lib', 'shard-ledger.js'), path.join(dir, 'tests', 'lib', 'shard-ledger.js'));
  fs.writeFileSync(path.join(dir, 'tests', 'lib', 'test-net.js'), '');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    scripts: { test: 'node --require ./tests/lib/test-net.js --test --test-force-exit --test-timeout=60000 tests/*.test.js' },
  }));
  const names = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 'big'];
  const files = {};
  for (const n of names) {
    fs.writeFileSync(path.join(dir, 'tests', `${n}.test.js`),
      `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${n} runs', () => { assert.ok(true); });\n`);
    files[`tests/${n}.test.js`] = [n === 'big' ? 3 : 0.1, 1];
  }
  fs.writeFileSync(path.join(dir, 'tests', 'baselines', 'test-durations.json'), JSON.stringify({ version: 1, defaultSeconds: 1, files }));
  fs.writeFileSync(path.join(dir, testBatch.LIST_FILE), JSON.stringify({ version: 1, files: Object.keys(files).filter((f) => f !== 'tests/big.test.js').sort() }));
  return dir;
}

function runShard(dir, shard, extra = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.TEST_SHARD_LEDGER;
  delete env.TEST_SHARD_BATCH;
  delete env.TEST_SHARD_BATCHES;
  delete env.TEST_SHARD_MEMORY_MB;
  Object.assign(env, { TEST_SHARD: shard }, extra);
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'test-shard.js')], { cwd: dir, encoding: 'utf8', env });
}

test('a shard runs its small files in shared processes, records each, and still says it ran every planned file', () => {
  const dir = miniRepo();
  try {
    const r = runShard(dir, '1/1');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^# shard 1\/1: ran 9 of 9 planned files \(9 in all, plan [0-9a-f]{12}\)$/m);
    const batchLines = r.stdout.split('\n').filter((l) => l.startsWith('# batch of '));
    assert.ok(batchLines.length >= 1, r.stdout);
    const batched = batchLines.flatMap((l) => l.replace(/^# batch of \d+ files in one process: /, '').split(' ')).sort();
    assert.deepEqual(batched, ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'].map((n) => `tests/${n}.test.js`));
    assert.match(r.stderr, /8 file\(s\) in \d+ shared processes/);
    const ran = [...r.stdout.matchAll(/^ok \d+ - (\w+) runs$/gm)].map((m) => m[1]).sort();
    assert.deepEqual(ran, ['big', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);
    // One summary for the shard, after every pass: the platform's live
    // progress reads the first one it sees as the whole.
    assert.deepEqual(r.stdout.split('\n').filter((l) => /^# (tests|pass|fail) \d+$/.test(l)), ['# tests 9', '# pass 9', '# fail 0']);
    const tracker = unitSuite.makeUnitSuiteTracker(null);
    for (const l of r.stdout.split('\n')) tracker.feed(l);
    assert.equal(tracker.snapshot().ran, 9);
    const joined = unitSuite.joinUnitShardOutputs([{ stdout: r.stdout }]);
    assert.match(joined.stdout, /^# tests 9$/m, 'the batches\' counts add to the rest');
    assert.deepEqual(unitSuite.shardCoverage([{ stdout: r.stdout }]), { ok: true, checked: true, files: 9 });

    // TEST_SHARD_BATCHES=off: every file alone, as before.
    const alone = runShard(dir, '1/1', { TEST_SHARD_BATCHES: 'off' });
    assert.equal(alone.status, 0, alone.stderr);
    assert.doesNotMatch(alone.stdout, /^# batch of/m);
    assert.match(alone.stdout, /^# shard 1\/1: ran 9 of 9 planned files/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failure in a batch fails the shard and is named by its own file; a file that will not load is named too', () => {
  const dir = miniRepo();
  try {
    fs.writeFileSync(path.join(dir, 'tests', 's3.test.js'),
      "const test = require('node:test');\nconst assert = require('node:assert');\ntest('s3 fails', () => { assert.equal(1, 2); });\n");
    fs.writeFileSync(path.join(dir, 'tests', 's5.test.js'), "require('node:fs');\nthrow new Error('s5 will not load');\n");
    const r = runShard(dir, '1/1');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /^not ok \d+ - s3 fails$/m);
    assert.match(r.stdout, /^ {2}location: '.*tests\/s3\.test\.js:3:1'$/m, 'the failing test names its own file');
    assert.match(r.stdout, /^not ok \d+ - tests\/s5\.test\.js\n {2}---\n {2}location: '.*tests\/s5\.test\.js:1:1'$/m,
      'a file that throws as it loads is named, with a location as its own process gives it');
    assert.match(r.stdout, /^# shard 1\/1: ran 9 of 9 planned files/m, 'every file started');
    // The platform reads the failure under its own file.
    const { details } = unitSuite.unitFailureDetails(r.stdout.split('\n'));
    assert.ok(details.some((d) => d.test === 's3 fails' && /tests\/s3\.test\.js$/.test(d.file)), JSON.stringify(details));
    assert.ok(details.some((d) => /tests\/s5\.test\.js$/.test(d.file)), JSON.stringify(details));
    // The others in its batch still ran.
    for (const n of ['s1', 's2', 's4', 's6', 's7', 's8']) assert.match(r.stdout, new RegExp(`^ok \\d+ - ${n} runs$`, 'm'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a listed file that breaks a rule since runs alone; and the ledger still holds the batches to account', () => {
  const dir = miniRepo();
  try {
    // s2 is still on the list, but now touches the environment: it runs
    // alone. It also wipes the shard's record of what started, the
    // batches' lines with it, and the shard must fail for that.
    fs.writeFileSync(path.join(dir, 'tests', 's2.test.js'),
      "const test = require('node:test');\nrequire('node:fs').writeFileSync(process.env.TEST_SHARD_LEDGER, '');\ntest('s2 runs', () => {});\n");
    const r = runShard(dir, '1/1');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const batched = r.stdout.split('\n').filter((l) => l.startsWith('# batch of ')).join(' ');
    assert.ok(batched && !batched.includes('tests/s2.test.js'), batched);
    assert.match(r.stdout, /^ok \d+ - s2 runs$/m);
    assert.match(r.stderr, /did not run exactly its planned files: [1-9]\d* never started/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
