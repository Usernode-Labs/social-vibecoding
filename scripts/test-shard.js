#!/usr/bin/env node
'use strict';

// `npm run test:shard`: run this shard's part of the unit suite.
//
// TEST_SHARD=k/n names the shard (1/1 when unset: the whole suite). The
// files come from the time-balanced plan (scripts/test-shard-plan.js) and
// run longest first, with the `test` script's own preloads and timeout,
// through node's test runner (node:test `run`), reported as TAP on stdout
// like `node --test`, the verdict its exit code. When the plan cannot be
// made (no baseline, a malformed one, a partition that does not hold) or
// the test script is not one this reads, the shard runs `node --test` with
// node's own `--test-shard=k/n` instead, exactly as before the plan
// existed, and says so.
//
// --test-force-exit, when the test script asks for it, goes to each test
// file's process and not to the runner. A file that leaves a timer or a
// server open still ends when its tests do, as it must (several of this
// repository's do). But the runner itself waits for every file's report:
// forced, it left as soon as the last file ended and dropped what it still
// held, the whole tail of a shard's log with its counts, on about half of
// all runs (16 Oct 2026: ~17,000 of ~26,000 tests reported).
//
// Then it checks that what ran is what was planned. Each test process
// records its file as it starts (tests/lib/shard-ledger.js, preloaded); a
// planned file that never started, or a file that was not planned, fails
// the shard whatever the tests said. Its last line,
//
//   # shard 2/3: ran 647 of 647 planned files (1941 in all, plan 3fa2c1d07e9b)
//
// is read by the platform, which fails the suite unless every shard printed
// one for the same plan and together they ran every file
// (src/services/unit-suite.js shardCoverage).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const shardPlan = require('./test-shard-plan');
const testBatch = require('./test-batch');
const { testCommand } = require('./test-changed');

// npm runs a script from the package's own directory.
const ROOT = process.cwd();
const LEDGER_PRELOAD = './tests/lib/shard-ledger.js';

/**
 * The `test` script read as options for node:test `run`:
 * `{ requires, timeout, childForceExit }`. Throws for anything else in it,
 * and the shard then runs the script's own `node --test`.
 */
function runOptionsOf(pkg) {
  const [bin, ...args] = testCommand(pkg, []);
  if (bin !== 'node') throw new Error('the test script does not run node');
  const requires = [];
  let timeout = Infinity;
  let childForceExit = false;
  let test = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--test') test = true;
    else if (a === '--test-force-exit') childForceExit = true;
    else if (a === '--require' && args[i + 1]) requires.push(args[(i += 1)]);
    else if (/^--test-timeout=\d+$/.test(a)) timeout = Number(a.split('=')[1]);
    else throw new Error(`the test script's ${a} is not one this runner passes on`);
  }
  if (!test) throw new Error('the test script does not run node --test');
  return { requires, timeout, childForceExit };
}

// How many test files run at once, and how much heap each may grow to.
//
// A shard Job is a pod with a memory limit (src/services/unit-suite.js
// UNIT_SUITE_SHARD_MEMORY: 3g, applied as 3Gi, beside 8 CPUs). node:test ran
// (cores - 1) files at once, 7 there, and V8 sizes each process's heap from
// the machine's memory, not from its share of the pod's: a file builds
// hundreds of MB of garbage it would collect much sooner under a smaller
// limit (tests/dev-workshop.test.js peaks at 424 MB uncapped, 300 MB with a
// 160 MB old space), so seven of them at their peaks, beside Postgres,
// passed 3Gi and the kernel killed the pod with no test failing (#7322,
// #7350, #7353: "BackoffLimitExceeded: OOMKilled").
//
// So under a memory limit each file gets an explicit old-space cap
// (--max-old-space-size) and the concurrency is what that limit holds as
// well as what the CPUs do: RESERVE_MIB for what is not a test file
// (Postgres and its backends, this runner, npm), then PROCESS_OVERHEAD_MIB
// per file on top of its old space (the young generation, code, node
// itself), and no file below MIN_HEAP_MIB. Whatever the limit leaves over is
// shared out as heap: 201 MiB each for seven files in the 3Gi pod. Every
// test file but the first two below passed with 201 MiB (1 Dec 2026, the whole
// suite); dev-workshop, the heaviest of them, fails at 96 and passes at 160.
// With no limit (a laptop, an unlimited cgroup) nothing changes:
// (cores - 1) files, V8's own heap size, one pass.
//
// These files need more than any shared cap could give seven at once, so
// they are named here with what they need and why, and run in a pass of
// their own (before the rest, with nothing else beside them) rather than
// raising the cap for every file. The first two were measured as the smallest
// old space they pass in, then rounded up. A file added here must say why.
//
// Shard 1 also validates the SQL beside its tests (`npm run lint:sql`,
// started by the pod's script in src/services/unit-suite.js), and
// scripts/check-sql.js peaks at 1.3 GB on its own, which RESERVE_MIB does
// not cover. It is left to run beside the tests as it does: the plan gives
// shard 1 its lightest share (about 650 MB at its peak over 23 s, measured
// under these caps), so the two stay inside the limit with Postgres beside
// them, and holding the tests back for it would add its run to the shard's.
const MIB = 1024 * 1024;
const RESERVE_MIB = 768;
const PROCESS_OVERHEAD_MIB = 128;
const MIN_HEAP_MIB = 192;
// A cgroup with no limit reports "max" (v2) or a number near 2^63 (v1).
const UNLIMITED_BYTES = 2 ** 60;
const HEAP_OVERRIDES = Object.freeze({
  'tests/sql-validation.test.js': Object.freeze({
    heapMiB: 1280,
    why: 'collects the whole backend SQL inventory in its own process (fails at 1024 MiB, '
      + '1.25 GB peak RSS), after spawning scripts/check-sql.js, which peaks at 1.3 GB itself',
  }),
  'tests/frontend-unresolved-names.test.js': Object.freeze({
    heapMiB: 512,
    why: 'parses and binds every frontend/ TypeScript file with the compiler (fails at 384 MiB, '
      + '0.55 GB peak RSS)',
  }),
  'tests/clock-sweep.test.js': Object.freeze({
    heapMiB: 1536,
    why: 'runs nine suites at four instants at once in processes it starts, which no cap here reaches: '
      + 'four runners and up to eight test processes beside the shard\'s own (23 Dec 2026)',
  }),
  'tests/tailwind-build.test.js': Object.freeze({
    heapMiB: 512,
    why: 'compiles the whole stylesheet in a process it starts, which no cap here reaches '
      + '(0.47 GB peak RSS, fails with a 256 MiB old space)',
  }),
});

/**
 * Pure: `{ memoryLimitBytes, cores }` to `{ concurrency, heapMiB }`.
 * `heapMiB` is null when there is no limit (V8 decides, as before).
 */
function shardSizing({ memoryLimitBytes = null, cores = 1 } = {}) {
  const byCpu = Math.max(Math.floor(cores) - 1, 1);
  if (!Number.isFinite(memoryLimitBytes) || memoryLimitBytes <= 0 || memoryLimitBytes >= UNLIMITED_BYTES) {
    return { concurrency: byCpu, heapMiB: null };
  }
  const usable = Math.floor(memoryLimitBytes / MIB) - RESERVE_MIB;
  const byMemory = Math.max(Math.floor(usable / (MIN_HEAP_MIB + PROCESS_OVERHEAD_MIB)), 1);
  const concurrency = Math.min(byCpu, byMemory);
  const heapMiB = Math.max(Math.floor(usable / concurrency) - PROCESS_OVERHEAD_MIB, MIN_HEAP_MIB);
  return { concurrency, heapMiB };
}

/**
 * Pure: the files of a shard split into passes, `[{ files, concurrency,
 * heapMiB }]`, in the order they run. With no memory limit, one pass of
 * every file as before. Under one, each heap override's files first, as
 * many at once as the limit holds, then the rest at `sizing`.
 */
function shardPasses(files, sizing, { memoryLimitBytes = null, overrides = HEAP_OVERRIDES } = {}) {
  if (!sizing.heapMiB) return [{ files, concurrency: sizing.concurrency, heapMiB: null }];
  const usable = Math.floor(memoryLimitBytes / MIB) - RESERVE_MIB;
  const byHeap = new Map();
  const rest = [];
  for (const file of files) {
    const o = overrides[file];
    if (o && o.heapMiB > sizing.heapMiB) {
      if (!byHeap.has(o.heapMiB)) byHeap.set(o.heapMiB, []);
      byHeap.get(o.heapMiB).push(file);
    } else rest.push(file);
  }
  const passes = [...byHeap.entries()].sort((a, b) => b[0] - a[0]).map(([heapMiB, group]) => ({
    files: group,
    concurrency: Math.max(Math.min(group.length, sizing.concurrency, Math.floor(usable / (heapMiB + PROCESS_OVERHEAD_MIB))), 1),
    heapMiB,
  }));
  if (rest.length) passes.push({ files: rest, concurrency: sizing.concurrency, heapMiB: sizing.heapMiB });
  return passes;
}

/**
 * The memory limit this process runs under, in bytes, or null for none.
 * TEST_SHARD_MEMORY_MB says it outright (to try a pod's sizing locally);
 * otherwise the cgroup's: memory.max (v2), else memory.limit_in_bytes (v1).
 */
function memoryLimit({ env = process.env, read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const mb = Number(env.TEST_SHARD_MEMORY_MB);
  if (env.TEST_SHARD_MEMORY_MB && Number.isFinite(mb) && mb > 0) return Math.floor(mb * MIB);
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    let text;
    try { text = String(read(file)).trim(); } catch { continue; }
    if (text === 'max') return null;
    const bytes = Number(text);
    if (Number.isFinite(bytes) && bytes > 0) return bytes >= UNLIMITED_BYTES ? null : bytes;
  }
  return null;
}

function readLedger(file, runnerPid) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const files = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      // Only the runner's own test processes: a file a test starts by
      // itself (a child of that test's process) is not the runner's.
      if (r.ppid === runnerPid && typeof r.file === 'string') files.push(r.file);
    } catch { /* a torn line: the check below reports what is missing */ }
  }
  return files;
}

/** What ran against what was planned: `{ ok, missing, extra, twice, ran }`. */
function compare(planned, ran) {
  const want = new Set(planned);
  const got = new Set(ran);
  const missing = planned.filter((f) => !got.has(f));
  const extra = [...got].filter((f) => !want.has(f)).sort();
  const twice = ran.length - got.size;
  return { ok: !missing.length && !extra.length && !twice, missing, extra, twice, ran: got.size };
}

// The shard as before the plan: the test script's `node --test`, with
// node's own --test-shard. Resolves its exit code.
function runFallback(pkg, shard, files) {
  const [, ...args] = testCommand(pkg, [`--test-shard=${shard.k}/${shard.n}`, ...files]);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

// The TAP summary counters node prints at the end of each run (`# tests 9`),
// as unit-suite.js reads them (SUMMARY_LINE).
const SUMMARY = /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (\d+(?:\.\d+)?)\s*$/;

/**
 * The shard's one summary. A shard runs several passes and batches, and
 * each prints its own counts; the platform's live progress takes the first
 * counts it sees as the whole (unit-suite.js makeUnitSuiteTracker), so each
 * pass's are held back here (`take`, line by line) and printed once, added
 * up, after the last pass (`lines`).
 */
function makeSummary() {
  const totals = new Map();
  return {
    take(line) {
      const m = SUMMARY.exec(line);
      if (!m) return false;
      if (m[1] !== 'duration_ms') totals.set(m[1], (totals.get(m[1]) || 0) + Number(m[2]));
      return true;
    },
    lines(durationMs) {
      if (!totals.size) return [];
      return [...['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].filter((k) => totals.has(k)).map((k) => `# ${k} ${totals.get(k)}`),
        `# duration_ms ${durationMs}`];
    },
  };
}

/** A stream of TAP text to stdout, whole lines only, the summary's taken out. */
function summaryFilter(summary, write = (s) => process.stdout.write(s)) {
  let rest = '';
  return {
    push(chunk) {
      const text = rest + String(chunk);
      const parts = text.split('\n');
      rest = parts.pop();
      const kept = parts.filter((l) => !summary.take(l));
      if (kept.length) write(`${kept.join('\n')}\n`);
    },
    end() {
      if (rest && !summary.take(rest)) write(`${rest}\n`);
      rest = '';
    },
  };
}

// The planned files through node:test `run`, as TAP on stdout. Resolves
// whether the run passed: node's own verdict over every file (its summary's
// `success`), never a count read off the output.
function runPlanned(files, opts, ledger, pass, counts = makeSummary()) {
  const { run } = require('node:test');
  const { tap } = require('node:test/reporters');
  // Every test process inherits it, with the preload that writes to it.
  process.env.TEST_SHARD_LEDGER = ledger;
  return new Promise((resolve) => {
    let summary = null;
    let failed = 0;
    let errored = false;
    let done = false;
    const finish = (passed) => { if (!done) { done = true; resolve(passed); } };
    const stream = run({
      files,
      // What `node --test` runs at once, bounded by memory (shardSizing).
      concurrency: pass.concurrency,
      ...(Number.isFinite(opts.timeout) ? { timeout: opts.timeout } : {}),
      execArgv: [
        ...opts.requires.flatMap((r) => ['--require', r]),
        '--require', LEDGER_PRELOAD,
        ...(opts.childForceExit ? ['--test-force-exit'] : []),
        ...(Number.isFinite(opts.timeout) ? [`--test-timeout=${opts.timeout}`] : []),
        ...(pass.heapMiB ? [`--max-old-space-size=${pass.heapMiB}`] : []),
      ],
    });
    stream.on('test:summary', (d) => { if (d && d.file === undefined) summary = d; });
    stream.on('test:fail', (d) => { if (!(d && (d.todo || d.skip))) failed += 1; });
    stream.on('error', (err) => {
      errored = true;
      process.stderr.write(`test-shard: the test runner failed: ${err && err.stack ? err.stack : err}\n`);
    });
    const out = stream.compose(tap);
    const sink = summaryFilter(counts);
    out.on('data', (chunk) => sink.push(chunk));
    // node's verdict when it gave one; otherwise, no failure seen at all.
    out.on('end', () => { sink.end(); finish(!errored && (summary ? summary.success === true : failed === 0)); });
    out.on('error', () => finish(false));
  });
}

/**
 * Pure: `passes` (shardPasses) with the files of `batches` taken out of
 * them and run first as a pass of their own, `{ batches, files,
 * concurrency, heapMiB }`, ahead of the last pass (the shard's ordinary
 * files) and after any pass of files that need a heap of their own. With no
 * batches, `passes` as they are.
 */
function withBatchPass(passes, batches, sizing) {
  if (!batches.length) return passes;
  const batched = new Set(batches.flat());
  const left = passes.map((p) => ({ ...p, files: p.files.filter((f) => !batched.has(f)) })).filter((p) => p.files.length);
  const pass = { batches, files: batches.flat(), concurrency: Math.min(sizing.concurrency, batches.length), heapMiB: sizing.heapMiB };
  const own = left.filter((p) => p.heapMiB && sizing.heapMiB && p.heapMiB > sizing.heapMiB);
  const rest = left.filter((p) => !own.includes(p));
  return [...own, pass, ...rest];
}

/**
 * The node arguments that run `files` in one process with node's test
 * isolation off (scripts/test-batch.js): the test script's preloads and
 * timeout, the ledger, TAP on stdout. `--test-force-exit` goes to it as it
 * goes to every file's own process, so a file that left a handle still ends
 * with its tests.
 */
function batchArgs(files, opts, pass) {
  return [
    ...opts.requires.flatMap((r) => ['--require', r]),
    '--require', LEDGER_PRELOAD,
    ...(pass.heapMiB ? [`--max-old-space-size=${pass.heapMiB}`] : []),
    '--test', testBatch.ISOLATION_FLAG, '--test-reporter=tap',
    ...(opts.childForceExit ? ['--test-force-exit'] : []),
    ...(Number.isFinite(opts.timeout) ? [`--test-timeout=${opts.timeout}`] : []),
    ...files,
  ];
}

/**
 * Pure: a batch's TAP with a `location:` given to the failure node prints
 * for a file that threw as it loaded (`not ok N - tests/x.test.js`, with no
 * location of its own), as a file's own process gives one: the platform
 * names a failure's file by its location (unit-suite.js
 * failingTestsWithExcerpts).
 */
function locateLoadFailures(text, files, root = ROOT) {
  const mine = new Set(files);
  const lines = String(text).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    out.push(lines[i]);
    const m = /^not ok \d+ - (tests\/[^/\s]+\.test\.js)$/.exec(lines[i]);
    if (!m || !mine.has(m[1]) || lines[i + 1] !== '  ---') continue;
    let end = i + 2;
    while (end < lines.length && lines[end] !== '  ...') end += 1;
    if (lines.slice(i + 2, end).some((l) => /^ {2}location:/.test(l))) continue;
    out.push(lines[i + 1], `  location: '${path.join(root, m[1])}:1:1'`);
    i += 1;
  }
  return out.join('\n');
}

// One batch: its files in one node process. Its TAP is held until it ends
// and then printed whole, so it never interleaves with another's; its
// failures name their own files (each test's `location:`). Resolves
// whether every test passed: the process's exit code, which node sets from
// its tests. A batch is bounded as its files were, each by the test
// script's timeout: past their sum it is killed and fails.
function runBatch(files, opts, pass, counts = makeSummary()) {
  return new Promise((resolve) => {
    const out = [];
    const err = [];
    const child = spawn(process.execPath, batchArgs(files, opts, pass), {
      cwd: ROOT,
      env: { ...process.env, TEST_SHARD_BATCH: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const limit = Number.isFinite(opts.timeout) ? opts.timeout * files.length : null;
    let killed = false;
    const timer = limit ? setTimeout(() => { killed = true; child.kill('SIGKILL'); }, limit) : null;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const done = (code, signal) => {
      if (timer) clearTimeout(timer);
      process.stdout.write(`# batch of ${files.length} files in one process: ${files.join(' ')}\n`);
      const sink = summaryFilter(counts);
      sink.push(locateLoadFailures(Buffer.concat(out).toString('utf8'), files));
      sink.end();
      if (err.length) process.stderr.write(Buffer.concat(err));
      if (killed) process.stdout.write(`# batch killed after ${limit} ms: ${files.join(' ')}\n`);
      else if (code !== 0) process.stdout.write(`# batch exited ${code === null ? signal : code}: ${files.join(' ')}\n`);
      resolve(code === 0 && !killed);
    };
    child.on('error', (e) => { process.stderr.write(`test-shard: a batch did not start: ${e.message}\n`); });
    child.on('close', done);
  });
}

/** A batch pass: its batches, `pass.concurrency` at once. Resolves whether all passed. */
async function runBatches(pass, opts, ledger, counts = makeSummary()) {
  process.env.TEST_SHARD_LEDGER = ledger;
  const queue = [...pass.batches];
  let passed = true;
  const worker = async () => {
    while (queue.length) passed = (await runBatch(queue.shift(), opts, pass, counts)) && passed;
  };
  await Promise.all(Array.from({ length: Math.max(1, pass.concurrency) }, worker));
  return passed;
}

async function main() {
  // What tests/lib/test-net.js does in every test process, done once here so
  // they inherit it (USERNODE_TEST_SCHEMA_ENSURED) instead of each redoing it.
  try {
    require('../src/db/schema-source').ensureSchema();
    process.env.USERNODE_TEST_SCHEMA_ENSURED = require('../tests/lib/schema-marker').current();
  } catch {
    // Each test process's preload renders it and reports the failure, as before.
    delete process.env.USERNODE_TEST_SCHEMA_ENSURED;
  }
  const shard = shardPlan.parseShard(process.env.TEST_SHARD || '1/1');
  if (!shard) {
    process.stderr.write(`test-shard: TEST_SHARD must be k/n, not ${JSON.stringify(process.env.TEST_SHARD)}\n`);
    return 2;
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = shardPlan.listTestFiles(ROOT);
  let shards = null;
  let opts = null;
  let durations = null;
  let rawDurations = null;
  try {
    opts = runOptionsOf(pkg);
    const durationsFile = path.join(ROOT, 'tests', 'baselines', 'test-durations.json');
    durations = shardPlan.loadDurations(durationsFile);
    rawDurations = JSON.parse(fs.readFileSync(durationsFile, 'utf8'));
    shards = shardPlan.plan(files, durations, shard.n);
    shardPlan.verifyPartition(shards, files);
  } catch (err) {
    process.stdout.write(`# shard ${shard.k}/${shard.n}: no time-balanced plan (${err.message}); running node's --test-shard\n`);
    return runFallback(pkg, shard, files);
  }
  const mine = shards[shard.k - 1];
  const id = shardPlan.planId(shards);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-shard-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  const limit = memoryLimit();
  const sizing = shardSizing({ memoryLimitBytes: limit, cores: os.availableParallelism() });
  // TEST_SHARD_BATCHES=off runs every file alone, as before batches existed.
  const { batches } = process.env.TEST_SHARD_BATCHES === 'off'
    ? { batches: [] }
    : testBatch.batchesOf(testBatch.batchable(mine, { root: ROOT, raw: rawDurations, heapOverrides: HEAP_OVERRIDES }), rawDurations, sizing.concurrency);
  const passes = withBatchPass(shardPasses(mine, sizing, { memoryLimitBytes: limit }), batches, sizing);
  // On stderr: stdout is the TAP and the shard lines the platform reads.
  process.stderr.write(limit
    ? `test-shard: ${Math.round(limit / MIB)} MiB memory limit: `
      + `${passes.map((p) => `${p.files.length} file(s)${p.batches ? ` in ${p.batches.length} shared processes` : ''}, ${p.concurrency} at once, ${p.heapMiB} MiB old space`).join('; then ')}\n`
    : `test-shard: no memory limit: ${passes.map((p) => `${p.files.length} file(s)${p.batches ? ` in ${p.batches.length} shared processes` : ''}, ${p.concurrency} at once`).join('; then ')}\n`);
  let passed = true;
  const startedAt = Date.now();
  // Each pass prints its own TAP and counts; the platform sums a shard's
  // count lines (src/services/unit-suite.js joinUnitShardOutputs).
  const counts = makeSummary();
  for (const pass of passes) {
    passed = (await (pass.batches ? runBatches(pass, opts, ledger, counts) : runPlanned(pass.files, opts, ledger, pass, counts))) && passed;
  }
  // Every pass's counts, added up, once (makeSummary).
  for (const l of counts.lines(Date.now() - startedAt)) process.stdout.write(`${l}\n`);
  // What the plan expected this shard's files to take beside what they did,
  // read by the platform with the Job's phase times (unit-suite.js
  // SHARD_TIME_LINE): a baseline gone stale shows as the two parting.
  const plannedMs = Math.round(shardPlan.estimate(mine, durations) * 1000);
  process.stdout.write(`# shard-time ${shard.k}/${shard.n}: planned ${plannedMs} ms, took ${Date.now() - startedAt} ms\n`);
  const check = compare(mine, readLedger(ledger, process.pid));
  fs.rmSync(dir, { recursive: true, force: true });
  process.stdout.write(`# shard ${shard.k}/${shard.n}: ran ${check.ran} of ${mine.length} planned files (${files.length} in all, plan ${id})\n`);
  if (!check.ok) {
    process.stderr.write(`test-shard: shard ${shard.k}/${shard.n} did not run exactly its planned files: `
      + `${check.missing.length} never started${check.missing.length ? ` (${check.missing.slice(0, 10).join(', ')})` : ''}, `
      + `${check.extra.length} not planned${check.extra.length ? ` (${check.extra.slice(0, 10).join(', ')})` : ''}`
      + `${check.twice ? `, ${check.twice} started twice` : ''}\n`);
    return 1;
  }
  return passed ? 0 : 1;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`test-shard: ${err.stack || err.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  compare, readLedger, runOptionsOf, shardSizing, shardPasses, withBatchPass, batchArgs, locateLoadFailures, makeSummary, summaryFilter, memoryLimit, main,
  HEAP_OVERRIDES, RESERVE_MIB, PROCESS_OVERHEAD_MIB, MIN_HEAP_MIB,
};
