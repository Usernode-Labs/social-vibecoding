'use strict';

// Live, honest proposal status (#1715): the parts that can be pinned without
// a browser.
//
//   1. The capture container's per-check frames are observed AS THEY STREAM
//      (docker: the child's stdout; kubernetes: periodic pod-log reads), on
//      top of the buffered result the verdict is still read from.
//   2. A tracker turns those lines into { ran, passed, failed, expected },
//      deduped by index exactly as parseTests dedupes, and the snapshot is
//      persisted only while THIS run is the pending one.
//   3. The topic page patches its cached row from checks_ready / behind_main
//      / freshness / sync_status instead of refetching five endpoints, and
//      keeps the vote roster on screen for every refresh that is not a vote.
//   4. The connector says how current each field is, and when a submit's
//      vote-clearing actually happens.
//   5. Skipped checks say why in one sentence, the same on the status pill
//      and the change page (#3180).

// The verdict's writers: the preview machine's own (its transitions run them).
const rowStore = require('../src/workflow/preview/check-store.ts');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { PassThrough } = require('node:stream');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const visuals = require('../src/services/visuals');
const docker = require('../src/services/docker');
const kubernetes = require('../src/services/kubernetes');
const tools = require('../src/services/mcp-tools');

const frame = (index, status) =>
  `__USERNODE_TEST__ index=${index} status=${status} loadStatus=200\n${Buffer.from('{}').toString('base64')}\n__USERNODE_TEST_END__\n`;

// ── 1. streaming observers ──────────────────────────────────────────────

test('docker: attachLineObserver re-assembles lines across chunk boundaries and flushes the tail', () => {
  const seen = [];
  const src = new PassThrough();
  docker.attachLineObserver(src, (l) => seen.push(l));
  src.write('__USERNODE_TEST__ index=0 sta');
  src.write('tus=pass loadStatus=200\ne30=\n__USERNODE_TEST_E');
  src.write('ND__\npartial-tail');
  src.end();
  return new Promise((resolve) => setImmediate(() => {
    assert.deepEqual(seen, [
      '__USERNODE_TEST__ index=0 status=pass loadStatus=200',
      'e30=',
      '__USERNODE_TEST_END__',
      'partial-tail',
    ]);
    resolve();
  }));
});

test('docker: an observer that throws cannot break the run', () => {
  const src = new PassThrough();
  docker.attachLineObserver(src, () => { throw new Error('observer bug'); });
  src.write('a\nb\n');
  src.end();
  return new Promise((resolve) => setImmediate(resolve)); // no unhandled throw
});

test('kubernetes: the observer gets only NEW complete lines from successive pod-log reads', async () => {
  const seen = [];
  let reads = 0;
  let jobReads = 0;
  // The log is cumulative; each read returns everything so far. The observer
  // must be handed each line exactly once, and never a trailing partial.
  const logs = [
    '',
    frame(0, 'pass'),                                   // 3 lines
    frame(0, 'pass') + frame(1, 'fail') + '__USERNODE_TESTS_DONE__ ran=2 expected=2 deadline=0\n' + 'part',
  ];
  kubernetes._setClientsForTest({
    batch: {
      async createNamespacedJob() {},
      async readNamespacedJob() {
        jobReads += 1;
        // Succeed after enough ticks for two observations (every 3rd tick).
        return { status: jobReads >= 7 ? { succeeded: 1 } : {} };
      },
    },
    core: {
      async createNamespacedSecret() {},
      async deleteNamespacedSecret() {},
      async listNamespacedPod() { return { items: [{ metadata: { name: 'capture-pod' } }] }; },
      async readNamespacedPodLog() { reads += 1; return logs[Math.min(reads, logs.length - 1)]; },
    },
  });
  const cfg = { kubernetes: { captureImage: 'img@sha256:abc', workerNamespace: 'ns', workerServiceAccount: 'sa' } };
  // Speed the 2s tick up by stubbing setTimeout inside the module's scope is
  // not possible without a seam; run for real but the loop only needs ~7
  // ticks. Keep the test bounded by a generous timeout on the runner.
  const started = Date.now();
  const result = await kubernetes.runCaptureJob(cfg, {
    sessionId: 7, env: {}, timeoutMs: 60000, onStdoutLine: (l) => seen.push(l),
  });
  assert.ok(Date.now() - started < 30000, 'finished inside the job poll budget');
  assert.equal(typeof result.stdout, 'string', 'the final verdict read is unchanged');
  const headers = seen.filter((l) => l.startsWith('__USERNODE_TEST__ '));
  assert.deepEqual(headers.map((l) => /index=(\d+)/.exec(l)[1]), ['0', '1'],
    'each frame header observed exactly once, in order');
  assert.ok(seen.some((l) => l.startsWith('__USERNODE_TESTS_DONE__')), 'the done sentinel is observed');
  assert.ok(!seen.includes('part'), 'a trailing partial line is not handed over');
});

// ── 2. the tracker and its persistence guard ────────────────────────────

test('the tracker dedupes by index, counts pass/fail, and reads the done sentinel', () => {
  const t = visuals.makeChecksProgressTracker(3);
  assert.equal(t.feed('noise'), false);
  assert.equal(t.feed('__USERNODE_TEST__ index=0 status=pass loadStatus=200'), true);
  assert.equal(t.feed('__USERNODE_TEST__ index=0 status=pass loadStatus=200'), false, 'same frame twice is not progress');
  assert.equal(t.feed('__USERNODE_TEST__ index=1 status=fail loadStatus=500'), true);
  let s = t.snapshot();
  assert.deepEqual([s.ran, s.passed, s.failed, s.expected, s.done], [2, 1, 1, 3, false]);
  assert.equal(t.feed('__USERNODE_TEST__ index=1 status=pass loadStatus=200'), true, 'a retried index counts once, latest wins');
  assert.equal(t.feed('__USERNODE_TESTS_DONE__ ran=2 expected=3 deadline=1'), true);
  s = t.snapshot();
  assert.deepEqual([s.ran, s.passed, s.failed, s.done], [2, 2, 0, true]);
  assert.ok(typeof s.updatedAt === 'string');
});

test('#4287: a retry-pass frame is a second opinion, not another check, so ran never passes expected', () => {
  // The issue's shape: every declared check ran, four failed, and the
  // capture asked each of them three more times. Counting those twelve
  // retry frames read "744 of 732".
  const t = visuals.makeChecksProgressTracker(732);
  for (let i = 0; i < 732; i += 1) t.feed(`__USERNODE_TEST__ index=${i} status=${i < 4 ? 'fail' : 'pass'} loadStatus=200`);
  const base = visuals.CAPTURE_RETRY_INDEX_BASE;
  for (let i = 0; i < 12; i += 1) {
    assert.equal(t.feed(`__USERNODE_TEST__ index=${base + i} status=pass loadStatus=200`), false,
      'a retry frame does not move the bar');
  }
  t.feed('__USERNODE_TESTS_DONE__ ran=732 expected=732 deadline=0');
  const s = t.snapshot();
  assert.deepEqual([s.ran, s.passed, s.failed, s.expected, s.done], [732, 728, 4, 732, true]);
  assert.equal(s.reportedRan, undefined, 'the container\'s own count agrees with the bar');
  // The base is the container's: a retry index starts there and nowhere else.
  assert.match(read('capture/capture.js'), new RegExp(`const RETRY_INDEX_BASE = ${base};`));
});

test('setChecksProgress writes only while this run is the pending one', async () => {
  const queries = [];
  const pool = { query: async (sql, params) => { queries.push({ sql, params }); return { rows: [], rowCount: 1 }; } };
  const ok = await visuals.setChecksProgress(pool, 42, 'abc123', { ran: 1, passed: 1, failed: 0, expected: 5 });
  assert.equal(ok, true);
  assert.equal(queries.length, 1);
  const { sql, params } = queries[0];
  assert.match(sql, /SET checks_progress = \$2::jsonb/);
  assert.match(sql, /check_state = 'pending'/, 'a landed verdict is never overwritten by a late frame');
  assert.match(sql, /checks_commit_sha IS NOT DISTINCT FROM \$3::text/, 'nor is a newer run by an older container');
  assert.equal(params[0], 42);
  assert.deepEqual(JSON.parse(params[1]), { ran: 1, passed: 1, failed: 0, expected: 5 });
  assert.equal(params[2], 'abc123');
});

test('setChecksPending resets progress and every verdict write clears it', () => {
  // The statements are the preview machine's own.
  const src = read('src/workflow/preview/check-store.ts');
  const pendingSql = /async function setChecksPending[\s\S]*?UPDATE chat_sessions[\s\S]*?checks_progress = NULL/;
  assert.match(src, pendingSql, 'a new run starts with no stale progress');
  // Three verdict writes: error/partial, the normal result, and skipped.
  const clears = (src.match(/checks_progress = NULL/g) || []).length;
  assert.ok(clears >= 4, `pending reset + three verdict writes clear it (found ${clears})`);
});

test('notifyChecksProgress rides the existing checks_ready event with checkState pending', () => {
  const src = read('src/services/visuals.js');
  const fn = src.slice(src.indexOf('function notifyChecksProgress('), src.indexOf('const CHECKS_PROGRESS_MIN_GAP_MS'));
  assert.match(fn, /type: 'checks_ready'/, 'no second event type for clients to learn');
  assert.match(fn, /checkState: 'pending'/);
  assert.match(fn, /progress: progress \|\| null/);
  assert.match(fn, /broadcastGlobal\(sessionEventEnvelope\(sessionId, 'checks_ready', event\)\)/);
});

// The shell's socket router has ONE case for these frames, 'session_event'.
// Every notifier used to build the frame as `{ type: 'session_event', ...,
// ...event }`, so the event's own `type: 'checks_ready'` overwrote it and the
// router dropped every tick, verdict and before/after frame. Pages learned a
// verdict only from their own polls.
test('every checks and visuals frame on the global socket keeps type session_event', () => {
  const ws = require('../src/services/ws');
  const saved = ws.broadcastGlobal;
  const seen = [];
  ws.broadcastGlobal = (e) => seen.push(e);
  try {
    visuals.notifyChecksProgress(7, 'abc', { ran: 1, passed: 1, failed: 0 }, 'testing', 'manual-recheck');
    visuals.notifyChecksPending(7, 'abc', 'building', 'manual-recheck');
    visuals.notifyChecks(7, { state: 'passing', results: [] }, 'abc', null);
    assert.deepEqual(seen.map((e) => [e.type, e.event, e.sessionId]), [
      ['session_event', 'checks_ready', 7],
      ['session_event', 'checks_ready', 7],
      ['session_event', 'checks_ready', 7],
    ]);
    assert.deepEqual(
      visuals.sessionEventEnvelope(7, 'visuals_ready', { type: 'visuals_ready', beforeUrl: 'b' }),
      { type: 'session_event', sessionId: 7, event: 'visuals_ready', beforeUrl: 'b' },
    );
    assert.match(read('src/services/visuals.js'), /broadcastGlobal\(sessionEventEnvelope\(sessionId, 'visuals_ready', event\)\)/);
    assert.equal(seen[2].checkState, 'passing', 'the verdict itself rides the frame');
    assert.match(seen[2]._seq, /^chk/);
  } finally { ws.broadcastGlobal = saved; }
});

// A live turn's `send` fans out to the bus and the socket itself, so the
// notifiers hand the event to it alone. A caller with no turn passed a no-op
// `send: () => {}` and the verdict reached nobody: the manual re-check, the
// preview rebuild, a new head's re-run and a resumed run's capture.
test('no caller without a turn passes a no-op send to the capture', () => {
  for (const f of ['src/routes/sessions.js', 'src/services/staging-recovery.js', 'src/services/pr-import-sync.js', 'src/services/check-harvest.js']) {
    assert.doesNotMatch(read(f), /send: \(\) => \{\s*\}/, `${f} swallows the verdict with a no-op send`);
  }
  for (const f of ['src/services/sync-main.js', 'src/services/staging-recovery.js']) {
    assert.doesNotMatch(read(f), /broadcastGlobal\(\{ type: 'session_event',[^}]*\.\.\./, `${f} spreads an event over its envelope`);
  }
});

test('the capture run feeds one observer to BOTH transports, throttled, with the done sentinel always flushed', () => {
  const src = read('src/services/visuals.js');
  assert.match(src, /runCaptureJob\(config, \{\n\s+onStdoutLine: progressObserver,/);
  assert.match(src, /runCaptureJob\(config, \{\s+onStdoutLine: progressObserver,\s+memory: CAPTURE_MEMORY,\s+cpus: CAPTURE_CPUS,/);
  assert.match(src, /runOneShot\(`usernode-capture-\$\{session\.id\}`, \{\n\s+onStdoutLine: progressObserver,/);
  assert.match(src, /if \(urgent \|\| gap >= minGapMs\)/, 'done always flushes; otherwise one snapshot per gap');
  assert.match(src, /onProgress: progress\.observeUnit,/, 'the unit suite reports into the same state');
  assert.match(src, /const unitOutcome = await unitSuitePromise;\n\s+closeProgress\(\);/, 'closed before the verdict is written');
  assert.match(src, /\} catch \(err\) \{\n\s+closeProgress\(\);/, 'and on the error path');
});

// ── 2b. the unit suite (npm test) reports the same way ──────────────────

const unitSuite = require('../src/services/unit-suite');

test('the unit-suite tracker walks cloning → installing → running → done and reads TAP', () => {
  const t = unitSuite.makeUnitSuiteTracker(6);
  assert.equal(t.snapshot().phase, 'cloning');
  assert.equal(t.feed('Cloning into ...'), false, 'noise does not advance');
  assert.equal(t.feed(unitSuite.CLONED_SENTINEL), true);
  assert.equal(t.snapshot().phase, 'installing');
  assert.equal(t.feed(unitSuite.SETUP_DONE_SENTINEL), true);
  assert.equal(t.snapshot().phase, 'running');
  t.feed('TAP version 13');
  t.feed('# Subtest: top');
  t.feed('    ok 1 - sub1');
  t.feed('    not ok 2 - sub2');
  t.feed('not ok 1 - top');
  t.feed('ok 2 - skipped one # SKIP');
  let snap = t.snapshot();
  assert.deepEqual(
    { ran: snap.ran, passed: snap.passed, failed: snap.failed, skipped: snap.skipped, expected: snap.expected, done: snap.done },
    { ran: 4, passed: 1, failed: 2, skipped: 1, expected: 6, done: false },
    'nested and parent lines both count until the summary corrects them'
  );
  // The summary block replaces the running approximation.
  for (const l of ['# tests 6', '# suites 1', '# pass 4', '# fail 1', '# cancelled 1', '# skipped 0', '# todo 0']) t.feed(l);
  snap = t.snapshot();
  assert.deepEqual({ ran: snap.ran, passed: snap.passed, failed: snap.failed, expected: snap.expected }, { ran: 6, passed: 4, failed: 2, expected: 6 });
  assert.deepEqual(snap.summary, { tests: 6, pass: 4, fail: 1, cancelled: 1, skipped: 0, todo: 0 });
  const fin = t.finish(false);
  assert.equal(fin.phase, 'done');
  assert.equal(fin.done, true);
  assert.equal(fin.exitOk, false);
  // No denominator when the app has never completed a run.
  assert.equal(unitSuite.makeUnitSuiteTracker(null).snapshot().expected, null);
});

test('a TAP line before the setup sentinel still means the suite is running', () => {
  const t = unitSuite.makeUnitSuiteTracker();
  t.feed('ok 1 - early');
  assert.equal(t.snapshot().phase, 'running');
});

// #4701: node:test gives a describe() suite an `ok`/`not ok` line of its own,
// with `type: 'suite'` in the YAML block right under it, while the final
// `# tests` leaves suites out. Counting every result line read 23,293 tests
// against a ~15,009 total. The tracker now takes each suite's own line back
// off the count, so the running number is the same population as `# tests`.
test('#4701: describe() suites leave the running count, so it matches the population of # tests', () => {
  // Two describe() suites, one plain test and one `t.test` parent with a
  // child: 7 result lines, 2 of them suites, `# tests 5`.
  const t = unitSuite.makeUnitSuiteTracker(5);
  for (const l of [
    'TAP version 13',
    '# Subtest: suite a',
    '    ok 1 - a test',
    '      ---',
    '      duration_ms: 0.1',
    "      type: 'test'",
    '      ...',
    'ok 1 - suite a',
    '  ---',
    '  duration_ms: 0.2',
    "  type: 'suite'",
    '  ...',
    '# Subtest: suite b',
    '    ok 1 - b test',
    '      ---',
    "      type: 'test'",
    '      ...',
    'ok 2 - suite b',
    '  ---',
    "  type: 'suite'",
    '  ...',
    '# Subtest: plain',
    'ok 3 - plain',
    '  ---',
    "  type: 'test'",
    '  ...',
    '# Subtest: parent',
    '    # Subtest: child',
    '    ok 1 - child',
    '      ---',
    "      type: 'test'",
    '      ...',
    'ok 4 - parent',
    '  ---',
    "  type: 'test'",
    '  ...',
    '1..4',
  ]) t.feed(l);
  let snap = t.snapshot();
  assert.deepEqual(
    { ran: snap.ran, passed: snap.passed, failed: snap.failed, skipped: snap.skipped, expected: snap.expected },
    { ran: 5, passed: 5, failed: 0, skipped: 0, expected: 5 },
    'the two suite lines were taken back; the parent test stays counted'
  );
  for (const l of ['# tests 5', '# suites 2', '# pass 5', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0']) t.feed(l);
  snap = t.snapshot();
  assert.deepEqual({ ran: snap.ran, expected: snap.expected }, { ran: 5, expected: 5 }, 'the summary agrees with the running count');

  // A failing suite takes its own line back off `failed`; its children stay.
  const red = unitSuite.makeUnitSuiteTracker(null);
  red.feed('    not ok 1 - child fails');
  red.feed('not ok 2 - the suite');
  red.feed("  type: 'suite'");
  let s = red.snapshot();
  assert.deepEqual({ ran: s.ran, failed: s.failed }, { ran: 1, failed: 1 });

  // A skipped suite comes off `skipped` the same way.
  const skip = unitSuite.makeUnitSuiteTracker(null);
  skip.feed('ok 1 - the suite # SKIP');
  skip.feed("  type: 'suite'");
  s = skip.snapshot();
  assert.deepEqual({ ran: s.ran, skipped: s.skipped }, { ran: 0, skipped: 0 });

  // A `type: 'suite'` with no result line before it has nothing to take back.
  const lone = unitSuite.makeUnitSuiteTracker(null);
  assert.equal(lone.feed("type: 'suite'"), false);
  assert.equal(lone.snapshot().ran, 0);
});

test('#4701: the expected total is a floor that grows with the running count', () => {
  const t = unitSuite.makeUnitSuiteTracker(3);
  for (let i = 0; i < 5; i += 1) t.feed(`ok ${i + 1} - extra test`);
  let s = t.snapshot();
  assert.deepEqual({ ran: s.ran, expected: s.expected }, { ran: 5, expected: 5 },
    'a suite bigger than the last run raises the "~" total instead of reading past 100%');
  t.feed('# tests 5');
  s = t.snapshot();
  assert.deepEqual({ ran: s.ran, expected: s.expected }, { ran: 5, expected: 5 }, 'the summary replaces both');
  const noTotal = unitSuite.makeUnitSuiteTracker(null);
  noTotal.feed('ok 1 - something');
  assert.equal(noTotal.snapshot().expected, null, 'no stored figure stays "unknown"');
});

test('the suite size is remembered on the apps row and read back as the next denominator', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push([sql, params]); return { rows: [{ unit_suite_last_tests: 10863 }] }; } };
  assert.equal(await unitSuite.loadExpectedTests(pool, 7), 10863);
  assert.match(calls[0][0], /SELECT unit_suite_last_tests FROM apps WHERE id = \$1/);
  assert.equal(await unitSuite.storeExpectedTests(pool, 7, 10870), true);
  assert.match(calls[1][0], /UPDATE apps SET unit_suite_last_tests = \$2 WHERE id = \$1/);
  assert.deepEqual(calls[1][1], [7, 10870]);
  assert.equal(await unitSuite.storeExpectedTests(pool, 7, 0), false, 'never stores an empty suite');
  const broken = { query: async () => { throw new Error('down'); } };
  assert.equal(await unitSuite.loadExpectedTests(broken, 7), null, 'a lookup failure is "unknown", never a throw');
  assert.match(read('src/db/schema.sql'), /ALTER TABLE apps\s+ADD COLUMN IF NOT EXISTS unit_suite_last_tests INTEGER;/);
});

test('maybeRunUnitSuite observes its container and reports once more at the end', () => {
  const src = read('src/services/unit-suite.js');
  assert.match(src, /const options = \{\n\s+onStdoutLine: observe,/);
  assert.match(src, /kubernetes\.runUnitSuiteJob\(config, \{ sessionId, \.\.\.options \}\)/);
  assert.match(src, /docker\.runOneShot\(`usernode-unit-suite-\$\{sessionId\}`, options\)/);
  // The last report also says when the suite never reached `npm test`, so
  // the card does not call a refused Job "finished with failures".
  assert.match(src, /const finalSnap = tracker\.finish\(passed, \{ notRun: !!\(notRun \|\| setupFailed\) \}\);\n\s+report\(finalSnap\);/);
  assert.match(require('../src/services/unit-suite').RUN_SCRIPT, /echo "__UNIT_SUITE_CLONED__"\nif \[ -f package-lock\.json \]/, 'the cloned marker precedes npm ci');
  assert.match(src, /\.\.\.\(summary \? \{ summary \} : \{\}\),/, 'the TAP summary rides the row');
});

test('the run state merges both containers into one snapshot, throttles, and is silent once closed', (t) => {
  // The injected clock and the mocked setTimeout together make the throttle
  // deterministic: the test moves the clock and fires the timer instead of
  // racing real time.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 1000; // well past lastFlushAt's initial 0
  const flushed = [];
  const state = visuals.makeChecksProgressState({ expected: 3, flush: (s) => flushed.push(s), minGapMs: 30, now: () => clock });
  state.observeUnit({ phase: 'installing', ran: 0, passed: 0, failed: 0, expected: null, done: false });
  assert.equal(flushed.length, 1, 'the first observation flushes at once');
  assert.equal(flushed[0].unit.phase, 'installing');
  assert.deepEqual([flushed[0].ran, flushed[0].expected], [0, 3]);
  state.observeCapture(`__USERNODE_TEST__ index=0 status=pass loadStatus=200`);
  state.observeUnit({ phase: 'running', ran: 40, passed: 40, failed: 0, expected: 100, done: false });
  assert.equal(flushed.length, 1, 'inside the gap: coalesced');
  clock += 30;
  t.mock.timers.tick(30);
  assert.equal(flushed.length, 2, 'one timer flush carries both');
  assert.equal(flushed[1].ran, 1);
  assert.equal(flushed[1].unit.ran, 40);
  state.observeUnit({ phase: 'done', ran: 100, passed: 100, failed: 0, expected: 100, done: true, exitOk: true });
  assert.equal(flushed.length, 3, 'a done from either side flushes immediately');
  state.observeCapture(`__USERNODE_TEST__ index=1 status=fail loadStatus=200`);
  state.close();
  clock += 60;
  t.mock.timers.tick(60);
  assert.equal(flushed.length, 3, 'close drops the pending timer');
  state.observeCapture(`__USERNODE_TESTS_DONE__ ran=2 expected=3 deadline=0`);
  state.observeUnit({ phase: 'running', ran: 1, passed: 1, failed: 0, expected: null, done: false });
  assert.equal(flushed.length, 3, 'nothing after close, even a done sentinel');
});

// ── 3. the topic page: patch, don't refetch; keep the roster ────────────

const APP_VIEW_SRC = read('public/js/app-view.js');
const MERGE_STATUS_SRC = read('public/js/merge-status.js');

function makeAppView() {
  const sandbox = {
    console,
    relTime: () => 'just now',
    App: { user: { id: 1 }, currentTab: 'dev', currentSubTab: 'topic' },
    Kudos: { renderButton: () => '' },
    DOMPurify: { sanitize: (s) => s },
    document: {
      getElementById: () => null,
      querySelector: () => ({ innerHTML: '' }),
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
      body: { appendChild: () => {} },
      hidden: false,
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    location: { search: '', hash: '' },
    URLSearchParams,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyScript(MERGE_STATUS_SRC, '\n', APP_VIEW_SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView._proposalsCtx = { majority: 3, activeUsers: 5, locked: false };
  AppView.appData = { slug: 'app' };
  return AppView;
}

test('refreshDevData keeps the vote roster for every kind except a vote', () => {
  const AppView = makeAppView();
  AppView._devTopic = { kind: 'proposal', id: 9 };
  AppView._proposals = [{ id: 9, status: 'promoted' }];
  let loads = 0;
  let reads = 0;
  AppView._loadDevData = async () => { loads += 1; };
  AppView._readTopicRow = async () => { reads += 1; return { id: 9, status: 'promoted' }; };
  AppView._tellChangePage = () => {};
  AppView._refreshTopicOnDemandRow = async () => {};
  AppView._renderTopicHead = () => {};
  for (const kind of ['session', 'checks', 'checks-poll']) {
    AppView._voteRoster[9] = { phase: 'ready', yes: { label: 'Yes', names: 'a' }, no: { label: 'No', names: '—' }, needs: '' };
    AppView.refreshDevData(kind);
    assert.ok(AppView._voteRoster[9], `'${kind}' must not blank the tally to "Loading votes…"`);
  }
  // A vote is the one refresh that revalidates the roster — but revalidating
  // no longer means blanking it. #1715 narrowed WHICH refreshes invalidate;
  // this keeps the roster visible through the one that still does.
  const ready = { phase: 'ready' };
  AppView._voteRoster[9] = ready;
  AppView.refreshDevData('vote');
  assert.equal(AppView._voteRoster[9], ready, 'the tally stays on screen while it is re-read');
  assert.equal(AppView._voteRosterStale.has(9), true, 'and is marked for a re-read');
  // #6604: the page's own row is re-read on every kind, and the board is not.
  assert.equal(reads, 4, 'the change row is re-read on every kind');
  assert.equal(loads, 0, 'and the board is not loaded behind one thread');
});

test('a pending checks_ready patches the cached row and repaints WITHOUT refetching', () => {
  const AppView = makeAppView();
  AppView._devTopic = { kind: 'proposal', id: 9 };
  AppView._proposals = [{ id: 9, status: 'promoted', check_state: null }];
  let loads = 0; let paints = 0;
  AppView._loadDevData = async () => { loads += 1; };
  AppView._renderTopicHead = () => { paints += 1; };
  AppView.applyChecksEvent({
    sessionId: 9, checkState: 'pending', checkPhase: 'testing', checkTrigger: 'commit-push',
    commitSha: 'deadbeef', progress: { ran: 12, passed: 11, failed: 1, expected: 523, done: false },
  });
  const row = AppView._proposals[0];
  assert.equal(row.check_state, 'pending');
  assert.equal(row.check_phase, 'testing');
  assert.equal(row.check_trigger, 'commit-push');
  assert.equal(row.checks_commit_sha, 'deadbeef');
  assert.deepEqual(row.checks_progress, { ran: 12, passed: 11, failed: 1, expected: 523, done: false });
  assert.equal(paints, 1, 'repainted from the cache');
  assert.equal(loads, 0, 'and did not refetch five endpoints to learn what it was just told');
});

test('a checks event for a row the page does not hold fetches and repaints nothing', () => {
  // Every page hears every run on the platform: the event names no app. A
  // tick, a run starting and a verdict for someone else's row cost nothing.
  const AppView = makeAppView();
  AppView._proposals = [];
  AppView._merged = [];
  AppView._topicProposal = null;
  let refetched = 0; let paints = 0;
  AppView.refreshDevData = () => { refetched += 1; };
  AppView._renderTopicHead = () => { paints += 1; };
  AppView._repaintDevBodyKeepingPosition = () => { paints += 1; };
  AppView.applyChecksEvent({ sessionId: 424242, checkState: 'pending', checkPhase: 'testing', progress: { ran: 3, passed: 3, failed: 0, expected: 9 } });
  AppView.applyChecksEvent({ sessionId: 424242, checkState: 'pending', checkPhase: 'building' });
  AppView.applyChecksEvent({ sessionId: 424242, checkState: 'passing' });
  assert.equal(refetched, 0);
  assert.equal(paints, 0);
  // And the burst's refresh asks the board for no part of it.
  AppView._devDataReady = true;
  const parts = AppView._partsForLive({ kinds: new Set(['checks']), ids: new Set([424242]), merged: false });
  assert.equal(parts.size, 0);
});

test('a checks tick patches a DRAFT the page holds, and tells the change page', () => {
  // Drafts are where checks are watched most, and they live in the session
  // caches, not the proposal lists the patch used to search.
  const AppView = makeAppView();
  AppView._devTopic = { kind: 'proposal', id: 12 };
  AppView._mySessions = [{ id: 12, status: 'active', check_state: null }];
  const told = [];
  AppView._forwardChangePatch = (id, patch) => told.push([id, patch.check_state, patch.checks_progress && patch.checks_progress.ran]);
  AppView._renderTopicHead = () => {};
  AppView.applyChecksEvent({ sessionId: 12, checkState: 'pending', checkPhase: 'testing', progress: { ran: 4, passed: 4, failed: 0, expected: 9 } });
  assert.equal(AppView._mySessions[0].check_state, 'pending');
  assert.equal(AppView._mySessions[0].checks_progress.ran, 4);
  assert.deepEqual(told, [[12, 'pending', 4]]);
});

test('a verdict is one targeted read of the open proposal, and keeps the roster', async () => {
  const AppView = makeAppView();
  AppView._devTopic = { kind: 'proposal', id: 9 };
  const row = { id: 9, status: 'promoted', check_state: 'pending' };
  // #4524: the lists answer only for the app they were loaded for; this one
  // is loaded for the open app.
  AppView._devDataSlug = 'app';
  AppView._proposals = [row];
  const ready = { phase: 'ready' };
  AppView._voteRoster[9] = ready;
  const reads = [];
  AppView._loadDevData = async () => { throw new Error('the whole board must not reload'); };
  AppView._renderTopicHead = () => {};
  AppView._readTopicRow = async (id, review) => { reads.push([id, review]); return { id: 9, status: 'promoted', check_state: 'passing', test_results: [] }; };
  await AppView.refreshDevData('checks', { kinds: new Set(['checks']), ids: new Set([9]), merged: false });
  assert.deepEqual(reads, [[9, true]]);
  assert.equal(row.check_state, 'passing', 'the cached row takes the verdict too');
  assert.equal(AppView._voteRoster[9], ready, 'a verdict does not touch the tally');
  // A burst about another row reads nothing on this page.
  reads.length = 0;
  await AppView.refreshDevData('vote', { kinds: new Set(['vote']), ids: new Set([10]), merged: false });
  assert.deepEqual(reads, []);
});

test('behind_main / freshness / sync_status patch the topic row in place', () => {
  const AppView = makeAppView();
  AppView._devTopic = { kind: 'proposal', id: 9 };
  AppView._proposals = [{ id: 9, status: 'promoted', behind_main: 0 }];
  let paints = 0;
  AppView._renderTopicHead = () => { paints += 1; };
  AppView.applyBehindMainEvent(9, 3);
  assert.equal(AppView._proposals[0].behind_main, 3);
  AppView.applyFreshnessEvent({ sessionId: 9, behindMain: 4, freshness: { behindBy: 4, checkedAt: 't1', mergeability: 'conflict' } });
  const row = AppView._proposals[0];
  assert.equal(row.behind_main, 4);
  assert.equal(row.freshness_behind_by, 4);
  assert.equal(row.freshness_checked_at, 't1');
  assert.equal(row.mergeability, 'conflict');
  assert.equal(AppView._freshnessOf(row).behindBy, 4, 'the pill reads the patched value');
  AppView.applySyncStatusEvent({ sessionId: 9, state: 'running' });
  assert.equal(row.resolving, true);
  AppView.applySyncStatusEvent({ sessionId: 9, state: 'done' });
  assert.equal(row.resolving, false);
  assert.equal(paints, 4);
});

test('the checks ledger row carries progress and a sub line while pending', () => {
  const AppView = makeAppView();
  // Objects built inside the vm carry that realm's Object.prototype, which
  // strict deepEqual treats as a mismatch; compare the plain data.
  const plain = (o) => JSON.parse(JSON.stringify(o));
  const view = AppView._checksProgressView({ checks_progress: { ran: 12, passed: 11, failed: 1, expected: 523 } });
  assert.deepEqual(plain(view.bar), { ran: 12, passed: 11, failed: 1, expected: 523, done: false, unit: null, build: null });
  assert.equal(view.sub, '12 of 523 run · 11 passed · 1 failed');
  assert.match(view.sentence, /12 of 523 checks have run so far: 11 passed, 1 failed\./);
  assert.equal(AppView._checksProgressView({ checks_progress: null }), null, 'nothing before the first frame');
  assert.equal(AppView._checksProgressView({ checks_progress: { ran: 0, passed: 0, failed: 0, expected: null } }), null);
  const notes = AppView._checksStatusNotes({
    check_state: 'pending', check_phase: 'testing', checks_checked_at: new Date().toISOString(),
    checks_progress: { ran: 2, passed: 2, failed: 0, expected: 10 },
  });
  assert.equal(notes.length, 1);
  assert.deepEqual(plain(notes[0].progress), { ran: 2, passed: 2, failed: 0, expected: 10, done: false, unit: null, build: null });
  assert.equal(notes[0].sub, '2 of 10 run · 2 passed');
});

test('the unit suite (npm test) gets its own line, bar and phase copy', () => {
  const AppView = makeAppView();
  const plain = (o) => JSON.parse(JSON.stringify(o));
  // Build phase for the browser checks, but the suite is already cloning:
  // the row has something to say, and the sub line is the suite's.
  const early = AppView._checksProgressView({ checks_progress: { ran: 0, passed: 0, failed: 0, expected: 0, unit: { phase: 'installing', ran: 0, passed: 0, failed: 0, expected: null } } });
  assert.equal(early.sentence, '');
  assert.equal(early.sub, 'npm test: installing dependencies');
  assert.equal(early.unit.sentence, 'The repo unit suite (npm test) is installing dependencies.');
  assert.equal(early.bar.unit.phase, 'installing');
  const mid = AppView._checksProgressView({ checks_progress: { ran: 12, passed: 12, failed: 0, expected: 523, unit: { phase: 'running', ran: 4120, passed: 4118, failed: 2, expected: 10863 } } });
  assert.equal(mid.sub, '12 of 523 run · 12 passed', 'the checks own the sub line when they have run');
  assert.equal(mid.unit.sub, 'npm test: 4120 of ~10863 run · 4118 passed · 2 failed');
  assert.match(mid.unit.sentence, /has run 4120 of ~10863 tests so far: 4118 passed, 2 failed\./);
  assert.deepEqual(plain(mid.bar.unit), { phase: 'running', ran: 4120, passed: 4118, failed: 2, skipped: 0, expected: 10863, done: false });
  const done = AppView._unitSuiteProgressView({ phase: 'done', done: true, exitOk: false, ran: 10863, passed: 10861, failed: 2, expected: 10863 });
  assert.equal(done.sub, 'npm test finished: 2 failed');
  assert.match(done.sentence, /finished with failures: 2 failed, 10861 passed\./);
  const ok = AppView._unitSuiteProgressView({ phase: 'done', done: true, exitOk: true, ran: 10, passed: 9, skipped: 1, failed: 0, expected: 10 });
  assert.equal(ok.sentence, 'The repo unit suite (npm test) finished: 9 passed, 1 skipped.');
  // A suite that never reached `npm test` (its Job refused, its setup
  // stopped) is not one that finished with 0 failures.
  const notRun = AppView._unitSuiteProgressView({ phase: 'done', done: true, exitOk: false, notRun: true, ran: 0, passed: 0, failed: 0, expected: null });
  assert.equal(notRun.sub, 'npm test could not run');
  assert.equal(notRun.sentence, 'The repo unit suite (npm test) could not run, so no test result came back.');
  assert.equal(notRun.bar.done, true);
  const notes = AppView._checksStatusNotes({
    check_state: 'pending', check_phase: 'testing', checks_checked_at: new Date().toISOString(),
    checks_progress: { ran: 2, passed: 2, failed: 0, expected: 10, unit: { phase: 'running', ran: 5, passed: 5, failed: 0, expected: null } },
  });
  const lines = notes[0].rows.map((r) => r.parts[0]);
  assert.equal(lines[1], '2 of 10 checks have run so far: 2 passed.');
  assert.equal(lines[2], 'The repo unit suite (npm test) has run 5 tests so far: 5 passed.');
  assert.equal(notes[0].progress.unit.ran, 5);
});

// ── 2c. the build half reports its steps ────────────────────────────────

test('setChecksBuildProgress merges into the row while pending; the build event omits what it does not know', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return { rowCount: 1 }; } };
  const ok = await visuals.setChecksBuildProgress(pool, 7, { step: 'clone', startedAt: 'x', steps: [{ key: 'image_build', ms: 4200 }] });
  assert.equal(ok, true);
  assert.match(calls[0].sql, /COALESCE\(checks_progress, '\{\}'::jsonb\)\s+\|\| jsonb_build_object\('build', \$2::jsonb, 'updatedAt', \$3::text\)/);
  assert.match(calls[0].sql, /AND check_state = 'pending'/);
  assert.equal(JSON.parse(calls[0].params[1]).step, 'clone');
  assert.equal(await visuals.setChecksBuildProgress(pool, 7, null), false);
  const ws = require('../src/services/ws');
  const saved = ws.broadcastGlobal;
  const seen = [];
  ws.broadcastGlobal = (e) => seen.push(e);
  try {
    visuals.notifyChecksBuildProgress(7, { step: 'image_build', startedAt: 'x', steps: [] });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].checkPhase, 'building');
    assert.equal('commitSha' in seen[0], false, 'a build tick must not null the client\'s commit pin');
    assert.equal('checkTrigger' in seen[0], false, 'nor its trigger');
    assert.equal(seen[0].progress.build.step, 'image_build');
    visuals.notifyChecksProgress(7, 'abc', { ran: 1, passed: 1, failed: 0 }, 'testing', 'manual-recheck');
    assert.equal(seen[1].commitSha, 'abc');
    assert.equal(seen[1].checkTrigger, 'manual-recheck');
  } finally { ws.broadcastGlobal = saved; }
});

test('the finished build rides every testing-half snapshot, from the timings staging threads out', () => {
  const build = visuals.buildProgressFromTimings({ sourceFetchMs: 2100.4, imageBuildMs: 48000, cloneMs: 3900, cloneVia: 'template', healthMs: 6000, totalMs: 60000 });
  assert.deepEqual(build, { step: 'done', steps: [
    { key: 'source_fetch', ms: 2100 }, { key: 'image_build', ms: 48000 }, { key: 'clone', ms: 3900, via: 'template' }, { key: 'health', ms: 6000 },
  ], totalMs: 60000 });
  assert.equal(visuals.buildProgressFromTimings({}), null);
  assert.equal(visuals.buildProgressFromTimings(null), null);
  const state = visuals.makeChecksProgressState({ expected: 2, flush: () => {}, build });
  assert.deepEqual(state.snapshot().build, build);
  const src = read('src/services/visuals.js');
  assert.match(src, /build: buildProgressFromTimings\(stagingResult && stagingResult\.timings\),/);
  const staging = read('src/services/staging.js');
  for (const step of ['source_fetch', 'image_build', 'clone', 'health', 'prepare_checks']) {
    assert.match(staging, new RegExp(`reportBuildStep\\(config, session, '${step}', timings,`), `the build reports ${step}`);
  }
  assert.doesNotMatch(staging, /reportBuildStep\(config, session, 'done'/, 'the build no longer closes itself: captureForSession closes the fifth step');
});

// ── 2d. the fifth step: the hand-off to the checks ──────────────────────
//
// The container answering its healthcheck is not the checks starting. The
// preview machine still verifies the edge and announces the preview, and
// the checks run may wait for a checks slot — minutes, under load. The bar used to read 4/4 under a
// title still saying "Preparing the staging preview…" for all of it.

test('the build opens prepare_checks when the container is up, and the capture closes it at the testing flip', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return { rowCount: 1 }; } };
  const ws = require('../src/services/ws');
  const saved = ws.broadcastGlobal;
  const seen = [];
  ws.broadcastGlobal = (e) => seen.push(e);
  try {
    const deployedAt = Date.now() - 5000;
    const timings = { sourceFetchMs: 2000, imageBuildMs: 5000, cloneMs: 2000, cloneVia: 'template', healthMs: 9000, totalMs: 18000, deployedAt };
    const stagingResult = { timings };
    // The flip to testing closes it, with its time, under the testing phase.
    await visuals.finishPrepareChecks(pool, { id: 7 }, 'abc', stagingResult, 'pr-import');
    assert.ok(Number.isFinite(timings.prepareChecksMs) && timings.prepareChecksMs >= 5000, 'measured from deployedAt');
    const closing = seen[0];
    assert.equal(closing.checkPhase, 'testing');
    assert.equal(closing.commitSha, 'abc');
    assert.equal(closing.checkTrigger, 'pr-import');
    assert.equal(closing.progress.build.step, 'done');
    assert.deepEqual(closing.progress.build.steps.map((s) => s.key), ['source_fetch', 'image_build', 'clone', 'health', 'prepare_checks']);
    assert.equal(closing.progress.build.steps[4].ms, timings.prepareChecksMs);
    assert.equal(closing.progress.build.totalMs, 18000, 'the build total is the four steps; the hand-off is not in it');
    assert.match(calls[calls.length - 1].sql, /jsonb_build_object\('build', \$2::jsonb/);
    // Idempotent: a second close keeps the first measurement.
    const first = timings.prepareChecksMs;
    await visuals.finishPrepareChecks(pool, { id: 7 }, 'abc', stagingResult, 'pr-import');
    assert.equal(timings.prepareChecksMs, first);
    // A run that waits for a checks slot closes it under 'queued' instead.
    await visuals.finishPrepareChecks(pool, { id: 7 }, 'abc', { timings: { ...timings } }, 'pr-import', 'queued');
    assert.equal(seen[seen.length - 1].checkPhase, 'queued');
    // And the finished build rides the testing-half snapshots with all five.
    const state = visuals.makeChecksProgressState({ expected: 2, flush: () => {}, build: visuals.buildProgressFromTimings(timings) });
    assert.equal(state.snapshot().build.steps.length, 5);
    // A run with no build (a re-check against a live preview) reports nothing:
    // a lone fifth step over four "todo" ones would claim a build that never ran.
    seen.length = 0;
    await visuals.finishPrepareChecks(pool, { id: 7 }, 'abc', null, 'manual-recheck');
    assert.equal(seen.length, 0);
  } finally {
    ws.broadcastGlobal = saved;
  }
  const src = read('src/services/visuals.js');
  // Closed right after the phase flips, before anything slow (the compare, the capture image).
  assert.match(src, /notifyChecksPending\(session\.id, commitHash, 'testing', trigger\);[\s\S]{0,800}await finishPrepareChecks\(pool, session, commitHash, stagingResult, trigger\);/);
  // Or when the run starts waiting for a checks slot.
  assert.match(src, /notifyChecksPending\(session\.id, commitHash, 'queued', trigger\);\n\s+await finishPrepareChecks\(pool, session, commitHash, stagingResult, trigger, 'queued'\);/);
  // Opened by the build itself, once the container is up.
  assert.match(read('src/services/staging.js'), /timings\.deployedAt = deployedAt;\n\s+reportBuildStep\(config, session, 'prepare_checks', timings, deployedAt\);/);
});

test('the fifth step reads "prepare checks", names the queued wait, and keeps the build total to the build', () => {
  const AppView = makeAppView();
  const plain = (o) => JSON.parse(JSON.stringify(o));
  const four = [{ key: 'source_fetch', ms: 2000 }, { key: 'image_build', ms: 5000 }, { key: 'clone', ms: 2000, via: 'template' }, { key: 'health', ms: 9000 }];
  // Live, not queued.
  const live = AppView._checksProgressView({ checks_progress: { build: { step: 'prepare_checks', startedAt: 'x', steps: four, totalMs: 18000 } } });
  assert.equal(live.build.sentence, 'Preview build: branch fetched (2s), image built (5s), database cloned from template (2s), preview started (9s), now preparing the checks.');
  assert.equal(live.sub, 'build: preparing the checks');
  assert.deepEqual(plain(live.bar.build).map((s) => [s.key, s.state, s.label]).slice(3), [['health', 'done', 'start preview'], ['prepare_checks', 'now', 'prepare checks']]);
  // Live, queued behind an earlier run: the step says why it is waiting.
  const queued = AppView._checksProgressView({ checks_progress: { build: { step: 'prepare_checks', startedAt: 'x', steps: four, totalMs: 18000, queued: true } } });
  assert.equal(queued.build.sentence, 'Preview build: branch fetched (2s), image built (5s), database cloned from template (2s), preview started (9s), now waiting for an earlier run on this proposal to finish.');
  assert.equal(queued.sub, 'build: waiting for an earlier run on this proposal to finish');
  assert.equal(plain(queued.bar.build)[4].label, 'prepare checks (waiting for an earlier run)');
  // Finished: the wait is its own clause, outside the build's total.
  const done = AppView._checksProgressView({ checks_progress: { ran: 1, passed: 1, failed: 0, expected: 5,
    build: { step: 'done', steps: [...four, { key: 'prepare_checks', ms: 580000, via: 'queued' }], totalMs: 18000 } } });
  assert.equal(done.build.sentence, 'Preview built in 18s, checks prepared in 9m 40s after waiting for an earlier run: branch fetched (2s), image built (5s), database cloned from template (2s), preview started (9s).');
  assert.equal(done.sub, '1 of 5 run · 1 passed');
  assert.equal(plain(done.bar.build)[4].label, 'prepare checks (waited for an earlier run)');
  assert.equal(plain(done.bar.build)[4].ms, 580000);
  const quick = AppView._checksProgressView({ checks_progress: { build: { step: 'done', steps: [...four, { key: 'prepare_checks', ms: 3000 }], totalMs: 18000 } } });
  assert.equal(quick.build.sentence, 'Preview built in 18s, checks prepared in 3s: branch fetched (2s), image built (5s), database cloned from template (2s), preview started (9s).');
  assert.equal(quick.build.sub, 'built in 18s');
  // A row written before the step existed reads exactly as it did.
  const legacy = AppView._checksProgressView({ checks_progress: { build: { step: 'done', steps: four, totalMs: 18000 } } });
  assert.equal(legacy.build.sentence, 'Preview built in 18s: branch fetched (2s), image built (5s), database cloned from template (2s), preview started (9s).');
  assert.equal(plain(legacy.bar.build).length, 5, 'the bar always draws the whole pipeline');
  assert.match(read('frontend/src/features/dev-board/topic/model.ts'), /fetch, image, database, start, prepare checks/);
});

test('the build steps render as a line and a step row, live and finished', () => {
  const AppView = makeAppView();
  const plain = (o) => JSON.parse(JSON.stringify(o));
  const live = AppView._checksProgressView({ checks_progress: { build: { step: 'clone', startedAt: 'x', steps: [{ key: 'source_fetch', ms: 2000 }, { key: 'image_build', ms: 48000 }] } } });
  assert.equal(live.build.sentence, 'Preview build: branch fetched (2s), image built (48s), now cloning the database.');
  assert.equal(live.sub, 'build: cloning the database', 'the build owns the sub line while nothing else has reported');
  assert.deepEqual(plain(live.bar.build).map((s) => [s.key, s.state, s.ms]), [
    ['source_fetch', 'done', 2000], ['image_build', 'done', 48000], ['clone', 'now', null], ['health', 'todo', null], ['prepare_checks', 'todo', null],
  ]);
  const done = AppView._checksProgressView({ checks_progress: { ran: 3, passed: 3, failed: 0, expected: 10,
    build: { step: 'done', steps: [{ key: 'source_fetch', ms: 2000 }, { key: 'image_build', ms: 48000 }, { key: 'clone', ms: 3900, via: 'template' }, { key: 'health', ms: 6000 }], totalMs: 60000 } } });
  assert.equal(done.build.sentence, 'Preview built in 1m 0s: branch fetched (2s), image built (48s), database cloned from template (4s), preview started (6s).');
  assert.equal(done.sub, '3 of 10 run · 3 passed', 'the checks own the sub line once they run');
  assert.equal(done.bar.build[2].label, 'clone database (from template)');
  const notes = AppView._checksStatusNotes({ check_state: 'pending', check_phase: 'building', checks_checked_at: new Date().toISOString(),
    checks_progress: { build: { step: 'image_build', startedAt: 'x', steps: [{ key: 'source_fetch', ms: 1000 }] } } });
  assert.equal(notes[0].rows[1].parts[0], 'Preview build: branch fetched (1s), now building the preview image.');
  assert.equal(notes[0].rows[1].weight, undefined, 'the live line is primary ink');
  const after = AppView._checksStatusNotes({ check_state: 'pending', check_phase: 'testing', checks_checked_at: new Date().toISOString(),
    checks_progress: { ran: 1, passed: 1, failed: 0, expected: 5, build: { step: 'done', steps: [{ key: 'image_build', ms: 5000 }], totalMs: 5000 } } });
  assert.equal(after[0].rows[1].weight, 'foot', 'the finished build is a footnote under the live checks line');
  assert.match(after[0].rows[2].parts[0], /1 of 5 checks have run so far/);
  const tsx = read('frontend/src/features/dev-board/topic/topic-head.tsx');
  assert.match(tsx, /\{p\.build && p\.build\.length \? <BuildSteps steps=\{p\.build\} \/> : null\}/);
  assert.match(tsx, /className="dev-ledger-progress-build" data-build-step=\{now \? now\.key : 'done'\}/);
  assert.match(read('frontend/src/features/dev-board/topic/model.ts'), /build\?: LedgerBuildStep\[\] \| null;/);
  assert.match(read('public/css/app.css'), /\.dev-ledger-build-step\.is-now \{/);
});

// ── 2d. the run's cost survives the verdict (#2170) ─────────────────────
//
// "built in 20s" and the checks' own time used to vanish the moment the
// verdict landed: storeChecks nulled checks_progress. A reviewer opening a
// passed card an hour later had no way to see how long the preview and the
// checks had taken. The snapshot is reduced now, not dropped.

test('#2170: the verdict keeps the finished build and the checking time on the row instead of dropping them', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return { rowCount: 1 }; } };
  assert.equal(await rowStore.storeChecks(pool, 7, 'abc', { state: 'passing', results: [] }), true);
  const sql = calls[0].sql;
  assert.match(sql, /SET check_state = \$1/);
  assert.doesNotMatch(sql, /checks_progress = NULL,/, 'the live snapshot is reduced, not dropped');
  assert.match(sql, /checks_progress = NULLIF\(jsonb_strip_nulls\(jsonb_build_object\(/);
  // Only a FINISHED build is kept: a step still 'now' on the row would draw
  // a live pipeline under a verdict.
  assert.match(sql, /'build', CASE WHEN checks_progress #>> '\{build,step\}' = 'done'\s+THEN checks_progress -> 'build' END/);
  // The checking time is NOW() minus the stamp the testing half opened
  // with — the row's OLD checks_checked_at, read by the same statement
  // that overwrites it — so no column had to be added for it.
  assert.match(sql, /'checksMs', ROUND\(EXTRACT\(EPOCH FROM \(NOW\(\) - checks_checked_at\)\) \* 1000\)::bigint/);
  assert.match(sql, /checks_checked_at = NOW\(\)/);
  // A row with neither (no build steps, no stamp) goes back to NULL rather
  // than carrying an empty object the card would have to learn to ignore.
  assert.match(sql, /\)\), '\{\}'::jsonb\)/);
  // The stamp the subtraction reads is the one captureForSession writes as
  // the testing half opens, and every run that reaches a verdict opens so.
  const src = read('src/services/visuals.js');
  assert.match(src, /await setChecksPhase\(pool, session\.id, commitHash, 'testing'\)/);
  assert.match(src, /function setChecksPhase[\s\S]*?checks_checked_at = CASE WHEN \$3::text = 'testing' THEN NOW\(\) ELSE checks_checked_at END/);
  // An error verdict has no run to cost — it still clears the snapshot, and
  // so does the next run's start (tests/set-checks-pending.test.js).
  await rowStore.storeChecks(pool, 7, 'abc', { state: 'error', results: [] }, 'boom');
  assert.match(calls[1].sql, /checks_progress = NULL,/);
});

test('a verdict row says when it last ran under its label; a building one keeps its live step', () => {
  const AppView = makeAppView();
  const plain = (o) => JSON.parse(JSON.stringify(o));
  const four = [{ key: 'source_fetch', ms: 2000 }, { key: 'image_build', ms: 5000 }, { key: 'clone', ms: 2000, via: 'template' }, { key: 'health', ms: 9000 }];
  const kept = { build: { step: 'done', steps: [...four, { key: 'prepare_checks', ms: 3000 }], totalMs: 18000 }, checksMs: 580000 };
  const base = {
    id: 21, status: 'promoted', username: 'maya', source: 'native',
    yes_count: 1, no_count: 0, votes_required: 1,
    checks_checked_at: new Date().toISOString(),
    test_results: [{ name: 'Home loads', path: '/', status: 'pass' }],
    freshness: { mergeability: 'clean', behindBy: 0, checkedAt: '2026-09-07T09:00:00Z' },
  };
  const rowOf = (pr) => plain(AppView._proposalDetailsView(pr).ledger).find((r) => r.key === 'checks');
  // A verdict row's sub is WHEN the run happened. The counts moved into the
  // row's sentence, and the run's cost (#2170's "built in · checked in")
  // went with the caption it narrated: a reviewer reads the verdict here,
  // not the timings. One `sub` string still, so dapp.json's
  // `.dev-ledger-k small` finds one node.
  const passed = rowOf({ ...base, check_state: 'passing', checks_progress: kept });
  assert.equal(passed.sub, 'Last run just now');
  assert.equal(passed.tone, 'ok');
  assert.equal(passed.progress, undefined, 'no live bar under a verdict');
  assert.deepEqual(passed.text, [{ b: 'Passing.', tone: 'ok' }, ' The one check passed on this build.']);
  // Failed: the count is the sentence, and it names who has to act.
  const failed = rowOf({ ...base, check_state: 'failing', checks_progress: kept,
    test_results: [{ name: 'Home loads', path: '/', status: 'fail' }, { name: 'Board renders', path: '/b', status: 'pass' }] });
  assert.equal(failed.sub, 'Last run just now');
  assert.deepEqual(failed.text, [{ b: 'Failing.', tone: 'bad' },
    ' 1 of 2 checks failed on this build. maya must fix it before this proposal can land.']);
  // With or without a kept shape the row reads the same; with no stamp at
  // all there is nothing under the label.
  assert.equal(rowOf({ ...base, check_state: 'passing' }).sub, 'Last run just now');
  assert.equal(rowOf({ ...base, check_state: 'passing', checks_progress: null }).sub, 'Last run just now');
  assert.equal(rowOf({ ...base, check_state: 'passing', checks_progress: {} }).sub, 'Last run just now');
  assert.equal(rowOf({ ...base, check_state: 'passing', checks_checked_at: null }).sub, null);
  // A building card is unchanged: its sub line is the live step, and the
  // ledger row still carries the bar.
  const building = rowOf({ ...base, check_state: 'pending', check_phase: 'building', test_results: [],
    checks_progress: { build: { step: 'clone', startedAt: 'x', steps: [{ key: 'source_fetch', ms: 2000 }] } } });
  assert.equal(building.sub, 'build: cloning the database');
  assert.equal(building.progress.build.length, 5);
  // And a testing card keeps the finished build as its footnote, as before.
  const testing = rowOf({ ...base, check_state: 'pending', check_phase: 'testing', test_results: [],
    checks_progress: { ran: 1, passed: 1, failed: 0, expected: 5, build: kept.build } });
  assert.equal(testing.sub, '1 of 5 run · 1 passed');
  assert.match(testing.foot.map((f) => f[0]).join(' '), /Preview built in 18s, checks prepared in 3s/);
});

test('#2170: every ?demo=1 mock with a verdict carries the kept shape; a run in flight keeps its live one', () => {
  // The rows stagingMockProposals actually serves, not a hand-made copy —
  // the topic route's screenshot is taken of these.
  const src = read('src/routes/votes.js');
  const start = src.indexOf('function stagingMockProposals(viewer)');
  let depth = 0; let end = -1;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') { depth -= 1; if (depth === 0) { end = j + 1; break; } }
  }
  const ctx = { module: {}, console, connectionExhaustionMessage: () => '', ROLLOUT_RETRY_DETAIL: '' };
  ctx.globalThis = ctx;
  ctx.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(ctx);
  vm.runInContext(`${src.slice(start, end)}\n;globalThis.__rows = stagingMockProposals;`, ctx);
  const rows = JSON.parse(JSON.stringify(ctx.__rows('me')));
  const byId = (id) => rows.find((r) => r.id === id);
  const AppView = makeAppView();
  for (const row of rows) {
    const verdict = row.check_state === 'passing' || row.check_state === 'failing';
    if (verdict) {
      assert.equal(row.checks_progress.build.step, 'done', `${row.id}: the build is finished`);
      assert.equal(row.checks_progress.build.totalMs, 19964, `${row.id}: and costed`);
      assert.equal(row.checks_progress.checksMs, 252000, `${row.id}: so are the checks`);
    } else if (row.id === 9000028) {
      assert.equal(row.checks_progress.build.step, 'prepare_checks', 'the live fifth-step row is left alone');
      assert.equal('checksMs' in row.checks_progress, false);
    } else if (row.id === 9000054) {
      // Waiting for a checks slot (services/checks-queue.js): the preview is
      // built and the run says its place in line; no check has run, so no cost.
      assert.equal(row.checks_progress.build.step, 'done');
      assert.equal(row.checks_progress.queue.ahead, 2);
      assert.equal('checksMs' in row.checks_progress, false);
    } else if (row.id === 9000055) {
      // #4502: deferred behind a conflict. The preview was built, but no
      // tests ran; it carries build time, no checks cost or queue position.
      assert.equal(row.check_phase, 'deferred');
      assert.equal(row.checks_progress.build.step, 'done');
      assert.equal('checksMs' in row.checks_progress, false);
      assert.equal('queue' in row.checks_progress, false);
    } else if (row.id === 9000026) {
      // #4452: part way through its checks, for the change page's one
      // testing bar: the build done, the checks and the unit suite running.
      assert.equal(row.checks_progress.build.step, 'done');
      assert.deepEqual([row.checks_progress.ran, row.checks_progress.expected], [284, 840]);
      assert.deepEqual([row.checks_progress.unit.ran, row.checks_progress.unit.expected], [6900, 19240]);
      assert.equal('checksMs' in row.checks_progress, false);
    } else {
      assert.equal(row.checks_progress, undefined, `${row.id}: a run in flight (or none) carries no cost`);
    }
  }
  // The shared steps still draw the queued row exactly as they did.
  assert.deepEqual(byId(9000028).checks_progress.build.steps.map((s) => [s.key, s.ms]),
    [['source_fetch', 2555], ['image_build', 5372], ['clone', 2426], ['health', 9585]]);
  assert.equal(byId(9000001).check_state, 'passing');
  assert.equal(byId(9000093).check_state, 'failing');
});

test('a roster already on screen is never replaced by a loading line', async () => {
  // vote_update is broadcast for about two dozen things that are not a vote
  // — a rename, a title heal, a sync, a conflict resolution, a merge, fleet
  // maintenance — and every one of them used to DELETE the cached roster, so
  // the row painted "Loading votes…" and then the roster a fetch later. The
  // entry is marked stale and left on screen now; the re-read swaps it in.
  const AppView = makeAppView();
  AppView._renderTopicHead = () => {};
  const loaded = { phase: 'ready', headline: '1 of 3', yes: '@ana', no: '—' };
  AppView._voteRoster[42] = loaded;

  AppView._invalidateVoteRoster(42);
  assert.equal(AppView._voteRoster[42], loaded, 'the roster stays on screen while it is re-read');
  assert.equal(AppView._voteRosterStale.has(42), true);
  // Which is what the row reads: the cached view, never the loading shape.
  assert.equal((AppView._voteRoster[42] || { phase: 'loading' }).phase, 'ready');

  // Stale means the loader does NOT take its cache-hit early return.
  await AppView._loadVoteRoster(42);
  assert.notEqual(AppView._voteRoster[42], loaded, 're-read, and swapped in when it landed');
  assert.equal(AppView._voteRosterStale.has(42), false, 'the mark is cleared by the re-read');
  assert.equal(AppView._voteRosterInFlight.has(42), false);

  // A second load with nothing stale is the early return, so a repaint loop
  // cannot turn into a fetch loop (which is why the cache exists at all).
  const afterFirst = AppView._voteRoster[42];
  await AppView._loadVoteRoster(42);
  assert.equal(AppView._voteRoster[42], afterFirst, 'a fresh entry is not re-fetched');

  // A roster that has NEVER loaded has nothing to keep: it still shows the
  // loading line, and is not marked stale.
  AppView._invalidateVoteRoster(99);
  assert.equal(AppView._voteRoster[99], undefined);
  assert.equal(AppView._voteRosterStale.has(99), false);
  assert.equal((AppView._voteRoster[99] || { phase: 'loading' }).phase, 'loading');
  AppView._invalidateVoteRoster(null);

  const src = APP_VIEW_SRC;
  // #6604: the rule lives where the read is now — a direct vote invalidates
  // the roster for the change on screen, and _refreshTopicLive does the same
  // for a live vote burst.
  assert.match(src, /if \(kind === 'vote'\) AppView\._invalidateVoteRoster\(shown\.id\);/);
  assert.match(src, /if \(voted && review\) AppView\._invalidateVoteRoster\(id\);/);
  // Arriving at a topic re-reads rather than blanking: the panel's open
  // (openTopicInPanel) does it since the full-page view went (stage 6).
  assert.match(src, /AppView\._followPanelAddress\(kind, id\);[\s\S]{0,200}AppView\._invalidateVoteRoster\(id\);/, 'arriving at a topic re-reads rather than blanking');
  // The only remaining delete is inside the helper, for an entry that was
  // never loaded and so has nothing worth keeping.
  assert.equal((src.match(/delete AppView\._voteRoster\[/g) || []).length, 1);
  assert.match(src, /else delete AppView\._voteRoster\[sessionId\];/);
});

test('a pending run says what main moving means for it', () => {
  const AppView = makeAppView();
  const base = { check_state: 'pending', check_phase: 'testing', checks_checked_at: new Date().toISOString() };
  const lines = (pr) => AppView._checksStatusNotes(pr)[0].rows.map((r) => r.parts[0]);
  // A head that still merges cleanly is never synced: it merges as it
  // stands, so the run in flight is left to finish. Saying a sync was coming
  // here was the promise that the direct merge lane retired.
  const behind = lines({ ...base, behind_main: 3 });
  assert.ok(behind.some((l) => /Main has moved 3 commits ahead\. That does not restart this run: a proposal that still merges cleanly merges as it stands\./.test(l)),
    'the checks row says the drift leaves this run alone');
  assert.ok(!behind.some((l) => /syncs this proposal/.test(l)));
  // A CONFLICTING head is the one the platform brings up to date, and that
  // does restart the run — on the resolved commit.
  const conflict = lines({ ...base, behind_main: 3, freshness: { mergeability: 'conflict', behindBy: 3 } });
  assert.ok(conflict.some((l) => /Main has moved 3 commits ahead and this proposal conflicts with it\. .*when the platform resolves the conflict the run starts again on the resolved commit\./.test(l)),
    'the checks row says the resolution ends this run');
  assert.ok(lines({ ...base, behind_main: 1 }).some((l) => /Main has moved 1 commit ahead/.test(l)), 'singular');
  assert.ok(!lines({ ...base, behind_main: 0 }).some((l) => /Main has moved/.test(l)), 'nothing to say when it is level with main');
  assert.ok(!lines(base).some((l) => /Main has moved/.test(l)));
  // A verdict is not a run in flight: no forecast on a finished one.
  const done = AppView._checksStatusNotes({ check_state: 'passing', behind_main: 3, test_results: [] });
  assert.ok(!JSON.stringify(done).includes('Main has moved'));
});

test('a deferred run is a note about a decision, not a spinner about a run', () => {
  const AppView = makeAppView();
  const notes = AppView._checksStatusNotes({
    id: 7, user_id: 1, status: 'promoted',
    check_state: 'pending', check_phase: 'deferred', checks_checked_at: new Date().toISOString(),
    freshness: { mergeability: 'conflict', behindBy: 2 },
  });
  assert.equal(notes.length, 1);
  const note = notes[0];
  assert.equal(note.spinner, false, 'nothing is running');
  assert.match(note.heading, /Checks deferred until this merges cleanly/);
  const text = note.rows.map((r) => r.parts[0]).join(' ');
  assert.match(text, /preview was built but the automated tests were not run/);
  assert.match(text, /run automatically once it merges cleanly/);
  assert.match(text, /Preview built /);
  assert.ok(!/Main has moved/.test(text), 'the in-flight forecast belongs to a run that is going');
  assert.ok(note.action, 'the re-run button is how to insist on a verdict for this head as it stands');
  // The phase copy the Underway card reads names the same decision.
  assert.equal(AppView._checksPhaseCopy('deferred').title, 'Checks deferred');
  assert.match(AppView._checksPhaseCopy('deferred').detail, /conflicts with main/);
});

test('an integration supersedes a check run rather than queueing behind it', () => {
  // #1728: a sync that left a run in flight cost two abandoned runs (one of
  // them 490 checks in), two ten-minute dead waits and three full runs for a
  // single proposal. The run that is going tested the PRE-merge commit and
  // its verdict is keyed to the commit it started on, so letting it finish
  // writes a verdict nowhere.
  //
  // The head the repair pushes reaches the preview machine as a new
  // revision, which cancels the run of the old one: the queue has nothing
  // of its own to stop before it moves the branch.
  const queue = read('src/workflow/merge-queue/machine.ts') + read('src/services/sync-main.js');
  assert.doesNotMatch(queue, /preview-lifecycle|\.supersede\(/, 'no second owner stops the run');
  const machine = read('src/workflow/preview/machine.ts');
  const obsolete = machine.slice(machine.indexOf('function obsolete('), machine.indexOf('function obsolete(') + 1200);
  assert.match(obsolete, /if \(d\.run\) \{\n\s+cancel\.push\(\{ kind: WORK\.run, key: d\.run\.key \}\);/,
    'a newer revision cancels the run in flight');
  assert.doesNotMatch(read('src/services/sync-main.js'), /carryChecks/,
    'the carry-or-not workaround belongs to the deleted vote-carry path');
});

test('the board card and the running badge carry the live count', () => {
  const AppView = makeAppView();
  const badge = AppView.checksBadgeHtml({ status: 'promoted', check_state: 'pending', checks_progress: { ran: 12, passed: 12, failed: 0, expected: 523 } });
  // #4499: the count is a bar inside the chip, with the exact count as the
  // tooltip and the bar's accessible name; the x/y text is gone.
  assert.doesNotMatch(badge, /12\/523/);
  assert.match(badge, />Checks<span class="checks-chip-bar" role="progressbar" aria-valuemin="0" aria-valuemax="523" aria-valuenow="12" aria-label="12 of 523 checks done"><span class="checks-chip-bar-fill" style="width:2%"><\/span><\/span><\/span>$/);
  assert.match(badge, /title="12 of 523 checks done\. Automated tests/);
  // #4628: while the run is in flight but does not know its total yet — the
  // build and prepare phase — the bar is there from the start, pulsing, in
  // the ARIA indeterminate form: no valuenow, no valuemax, no fill. The
  // build phase keeps its words ("Checks starting…", which a declared check
  // reads on the board) beside its bar.
  const startingBadge = AppView.checksBadgeHtml({ status: 'promoted' });
  assert.match(startingBadge, />Checks starting…<span class="checks-chip-bar checks-chip-bar-busy" role="progressbar" aria-valuemin="0" aria-label="Checks starting"><\/span><\/span>$/, 'the build phase: words and the busy bar');
  const quiet = AppView.checksBadgeHtml({ status: 'promoted', check_state: 'pending', checks_progress: null });
  assert.match(quiet, />Checks<span class="checks-chip-bar checks-chip-bar-busy" role="progressbar" aria-valuemin="0" aria-label="Checks starting"><\/span><\/span>$/, 'the bar shows from the start');
  assert.doesNotMatch(quiet, /aria-valuenow/, 'indeterminate: no valuenow');
  assert.doesNotMatch(quiet, /aria-valuemax/, 'indeterminate: no valuemax');
  assert.match(quiet, /title="Checks starting\. Automated tests/);
  const noTotal = AppView.checksBadgeHtml({ status: 'promoted', check_state: 'pending', checks_progress: { ran: 7, passed: 7, failed: 0 } });
  assert.match(noTotal, /checks-chip-bar-busy" role="progressbar" aria-valuemin="0" aria-label="7 checks done so far"/, 'the words carry the count while there is no total');
  assert.match(noTotal, /title="7 checks done so far\. Automated tests/);
  // A deferred run is nothing in flight: today's words, no bar.
  const deferred = AppView.checksBadgeHtml({ status: 'promoted', check_state: 'pending', check_phase: 'deferred' });
  assert.match(deferred, /Checks running…</);
  assert.doesNotMatch(deferred, /checks-chip-bar/, 'no bar over nothing running');

  // The status-band chip the cards, the Workshop's rows and All items share.
  const tag = (pr) => AppView.statusTagSpecs(pr, {}).find((t) => t.key === 'tag-checks-running');
  const running = tag({ status: 'promoted', check_state: 'pending', checks_progress: { ran: 619, passed: 619, failed: 0, expected: 732 } });
  assert.equal(running.label, 'Checks');
  // #4727: the fill follows the run's real position — with no unit block
  // running behind, that is the declared checks' own 85%, so this chip
  // renders exactly as it did before the change.
  assert.deepEqual({ ...running.progress }, { done: 619, total: 732, pct: 85, text: '619 of 732 checks done' });
  assert.match(running.title, /^619 of 732 checks done\. /);
  assert.equal(running.spinner, true);
  const starting = tag({ status: 'promoted', check_state: null, console_check_state: null });
  assert.equal(starting.label, 'Checks starting…');
  assert.deepEqual({ ...starting.progress }, { done: 0, total: 0, indeterminate: true, text: 'Checks starting' });
  const early = tag({ status: 'promoted', check_state: 'pending', checks_progress: null });
  assert.equal(early.label, 'Checks');
  assert.deepEqual({ ...early.progress }, { done: 0, total: 0, indeterminate: true, text: 'Checks starting' });
  const earlyRan = tag({ status: 'promoted', check_state: 'pending', checks_progress: { ran: 7, passed: 7, failed: 0 } });
  assert.deepEqual({ ...earlyRan.progress }, { done: 0, total: 0, indeterminate: true, text: '7 checks done so far' });
  // #4727: a unit suite running behind holds the chip's fill at the run's
  // real position — the slower half — while the count stays the declared
  // checks' ("840 of 840 checks done"): declared 840/840 with the unit suite
  // at half fills the bar 50%, not 100%, the same as the Testing card.
  const lagging = { ran: 840, passed: 840, failed: 0, expected: 840, unit: { ran: 9600, passed: 9600, failed: 0, expected: 19240, done: false } };
  const behind = tag({ status: 'promoted', check_state: 'pending', checks_progress: lagging });
  assert.deepEqual({ ...behind.progress }, { done: 840, total: 840, pct: 50, text: '840 of 840 checks done' });
  const behindBadge = AppView.checksBadgeHtml({ status: 'promoted', check_state: 'pending', checks_progress: lagging });
  assert.match(behindBadge, /aria-valuemax="840" aria-valuenow="840" aria-label="840 of 840 checks done"><span class="checks-chip-bar-fill" style="width:50%"><\/span><\/span><\/span>$/, 'the fill follows the slower half, the aria count the declared checks');

  // Both React renderers draw the bar from the spec, the busy one included.
  const card = read('frontend/src/features/dev-board/card/dev-card.tsx');
  assert.match(card, /\{b\.progress \? <ChecksBar progress=\{b\.progress\} \/> : null\}/);
  assert.match(card, /role="progressbar"[\s\S]*aria-label=\{progress\.text\}/);
  assert.match(card, /checks-chip-bar checks-chip-bar-busy/);
  const row = read('frontend/src/features/dev-board/workshop/work-row.tsx');
  assert.match(row, /\{t\.progress \? <ChecksBar progress=\{t\.progress\} \/> : null\}/);
  const css = read('public/css/app.css');
  assert.match(css, /\.checks-chip-bar-busy \{[\s\S]*?dev-ledger-progress-pulse/, 'the pulse is the ledger bar\'s own');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.checks-chip-bar-busy \{ animation: none; \}/, 'still under reduced motion');
  // Every word on the chip and its bar is read from the catalog: the label,
  // and the count and tooltip, a whole message for each of the bar's cases.
  const src = APP_VIEW_SRC;
  assert.match(src, /label: fresh \? PlatformI18n\.t\('changes:badge\.tag\.checksStarting'\) : PlatformI18n\.t\('changes:badge\.tag\.checks'\),/);
  assert.match(src, /text: PlatformI18n\.t\('changes:chips\.checks\.progress\.of', \{ done, count: bar\.expected \}\)/);
  assert.match(src, /\? PlatformI18n\.t\('changes:chips\.checks\.progress\.soFar', \{ count: live\.bar\.ran \}\)\s*: PlatformI18n\.t\('changes:chips\.checks\.progress\.starting'\);/);
  assert.match(src, /title: AppView\._checksChipTitle\(live, progress\),/);
  const { message } = require('./lib/platform-i18n');
  assert.equal(message('changes:badge.tag.checks'), 'Checks');
  assert.equal(message('changes:badge.tag.checksStarting'), 'Checks starting…');
  assert.equal(message('changes:chips.checks.label'), 'Checks');
  assert.equal(message('changes:chips.checks.running'), 'Checks running…');
  assert.equal(message('changes:chips.checks.runningRan', { ran: 7 }), 'Checks running… 7');
  assert.equal(message('changes:chips.checks.progress.of', { done: 12, count: 523 }), '12 of 523 checks done');
  assert.equal(message('changes:chips.checks.progress.soFar', { count: 7 }), '7 checks done so far');
  assert.equal(message('changes:chips.checks.progress.starting'), 'Checks starting');
  assert.equal(message('changes:chips.checks.progressTitle.of', { done: 12, count: 523 }),
    '12 of 523 checks done. Automated tests are still running on the staging build. Merge is blocked until they pass.');
  assert.equal(message('changes:chips.checks.progressTitle.soFar', { count: 7 }),
    '7 checks done so far. Automated tests are still running on the staging build. Merge is blocked until they pass.');
  assert.equal(message('changes:chips.checks.progressTitle.starting'),
    'Checks starting. Automated tests are still running on the staging build. Merge is blocked until they pass.');
  assert.equal(message('changes:chips.checks.runningTitle'),
    'Automated tests are still running on the staging build. Merge is blocked until they pass.');
});

test('app.js hands the checks and freshness events to the topic page', () => {
  const src = read('public/js/app.js');
  const block = src.slice(src.indexOf("if (data.event === 'checks_ready') {"), src.indexOf("if (data.event === 'staging_ready')"));
  assert.match(block, /AppView\.applyChecksEvent\(data\)/);
  // A progress tick (once a second, to every client, for the run's length)
  // must not fan out into fetches: only the start and verdict events do.
  assert.match(block, /const progressTick = data\.checkState === 'pending' && data\.progress && typeof data\.progress === 'object';/);
  // Only the start and the verdict reach anything else: the verdict one
  // coalesced refresh, whose home half runs only for the viewer's own work.
  assert.match(block, /if \(!progressTick\) \{\s+if \(data\.checkState !== 'pending'\) \{\n\s+App\._liveRefresh\('checks', data\.sessionId, \{ home: App\._sessionIsMine\(data\.sessionId\) \}\);/);
  assert.doesNotMatch(block, /refreshHomeProposals\(\)/, 'a verdict anywhere on the platform no longer reloads Home');
  assert.doesNotMatch(block, /currentSubTab !== 'sessions'/, 'the page, not the tab, decides whether a row is its');
  const upd = src.slice(src.indexOf('handleSessionUpdate(data) {'), src.indexOf("if (data.action === 'sync_status')") + 400);
  assert.match(upd, /AppView\.applyBehindMainEvent\(data\.sessionId, data\.behindMain\)/);
  assert.match(upd, /AppView\.applyFreshnessEvent\(data\)/);
  assert.match(upd, /AppView\.applySyncStatusEvent\(data\)/);
});

test('the ledger island draws the bar and the row model declares it', () => {
  const tsx = read('frontend/src/features/dev-board/topic/topic-head.tsx');
  const model = read('frontend/src/features/dev-board/topic/model.ts');
  assert.match(model, /progress\?: LedgerProgress \| null;/);
  assert.match(tsx, /className=\{cls\} aria-hidden="true"/, 'decorative: the numbers live in the sub text');
  assert.match(tsx, /const cls = `dev-ledger-progress\$\{indeterminate \? ' dev-ledger-progress-busy' : ''\}`;/);
  assert.match(tsx, /\{r\.progress \? <Progress p=\{r\.progress\} \/> : null\}/);
  assert.match(read('public/css/app.css'), /\.dev-ledger-progress-pass/);
  // The unit suite's own track, labelled, pulsing before its first test.
  assert.match(model, /unit\?: LedgerUnitProgress \| null;/);
  assert.match(tsx, /className="dev-ledger-progress-unit" data-unit-phase=\{u\.phase\}/);
  assert.match(tsx, /attr="data-unit-progress" value=\{`\$\{u\.ran\}\/\$\{u\.expected \?\? '\?'\}`\}/);
  assert.match(tsx, /indeterminate=\{!u\.done && u\.ran === 0\}/);
  assert.match(read('public/css/app.css'), /\.dev-ledger-progress-busy \{[^}]*animation:/);
  assert.match(read('public/css/app.css'), /prefers-reduced-motion: reduce\) \{\n\s+\.dev-ledger-progress-busy \{ animation: none; \}/);
});

// ── 4. the connector says how current it is ────────────────────────────

test('get_proposal exposes progress, asOf and pendingWrite', () => {
  const now = new Date('2026-09-07T08:00:00Z').toISOString();
  const session = {
    id: 5, status: 'promoted', source: 'imported', imported_pr_head_sha: 'ABC',
    check_state: 'pending', check_phase: 'testing', checks_checked_at: now,
    checks_progress: { ran: 3, passed: 3, failed: 0, expected: 9 },
    freshness_checked_at: now, yes_count: 1, no_count: 0, votes_required: 1,
  };
  const checks = tools.shapeChecks(session);
  assert.deepEqual(checks.progress, { ran: 3, passed: 3, failed: 0, expected: 9 });
  const p = tools.shapeProposal(session, 'https://x.test');
  assert.equal(typeof p.asOf.readAt, 'string');
  assert.equal(p.asOf.checks, now);
  assert.equal(p.asOf.freshness, now);
  assert.ok('buildInFlight' in p.pendingWrite);
  assert.equal(p.checks.progress.ran, 3);
});

test('a submit says WHEN its vote-clearing happens, not just a count', () => {
  const pu = read('src/services/proposal-update.js');
  // The imported tail: 'on_sync' until something re-pinned the head, then
  // 'now', or 'none' when the re-pin kept the votes (a mechanical move).
  assert.match(pu, /let votesClearing = votesCleared > 0 \? 'on_sync' : 'none';\s*\n\s*if \(applied\) votesClearing = cleared \? 'now' : 'none';/);
  // The native tail: the same three answers, read off the reconcile, which
  // also says when a mechanical or resolved move kept the votes.
  assert.match(pu, /let votesClearing = votesCleared > 0 \? 'on_sync' : 'none';\s*\n\s*if \(settled\) votesClearing = cleared \? 'now' : 'none';/);
  const eat = read('src/services/external-agent-tasks.js');
  assert.match(eat, /votesClearing: result\.votesClearing \|\|/);
  assert.match(eat, /votesAtRisk: Number\.isInteger\(result\.votesAtRisk\)/);
  assert.match(eat, /votesKept: result\.votesKept === true/);
});

// ── 5. skipped checks, in words ─────────────────────────────────────────

test('why checks were skipped is one sentence, the same fallback the pill and the change page use (#3180)', () => {
  const { message } = require('./lib/platform-i18n');
  const fallback = 'Checks were skipped: there was nothing to test. It can still go live.';
  // The status pill's tooltip carries the fallback.
  assert.ok(MERGE_STATUS_SRC.includes("t('session:merge.title.checksSkipped')"), 'merge-status.js 6b');
  assert.equal(message('session:merge.title.checksSkipped'), fallback, 'merge-status.js 6b, in the catalog');
  // AppView._checksStatusNotes reads both sentences from the catalog: the
  // recorded reason in one, the fallback whole in the other.
  assert.ok(APP_VIEW_SRC.includes("parts: [reason ? PlatformI18n.t('changes:checks.skipped.withReason', { reason }) : PlatformI18n.t('changes:checks.skipped.nothingToTest')]"),
    'AppView._checksStatusNotes');
  assert.equal(message('changes:checks.skipped.nothingToTest'), fallback);
  assert.equal(message('changes:checks.skipped.withReason', { reason: 'nothing to test' }), 'Checks were skipped: nothing to test. It can still go live.');
});

// #7683: a paused change whose latest version was never built. The note has
// one job — say that version has no preview or checks — and its one action
// builds it, in the same accent pill as "Re-run checks".
test('#7683: an unbuilt version says so in the checks note, with Build it for its owner', () => {
  const { message } = require('./lib/platform-i18n');
  const AppView = makeAppView();
  const owner = { id: 42, status: 'paused', unbuilt_version: true, user_id: 1 };
  const [note] = AppView._checksStatusNotes(owner);
  assert.equal(note.heading, message('changes:checks.unbuilt.heading'));
  assert.equal(note.heading, 'This version hasn\'t been built yet');
  assert.equal(note.rows[0].parts[0], message('changes:checks.unbuilt.body'));
  assert.ok(note.action, 'the owner can build it');
  assert.equal(note.action.label, message('changes:checks.unbuilt.build'));
  assert.equal(note.action.cls, 'gc-vote-btn gc-vote-btn-accent', 'the existing accent button, nothing new drawn');
  assert.deepEqual(JSON.parse(JSON.stringify(note.action.act)), { fn: 'buildUnbuiltVersion', args: [42] });

  // Somebody who cannot move it sees the words, and no inert button.
  const other = AppView._checksStatusNotes({ ...owner, user_id: 9 });
  assert.equal(other[0].heading, message('changes:checks.unbuilt.heading'));
  assert.equal(other[0].action, null);
});
