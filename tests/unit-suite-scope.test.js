'use strict';

// services/unit-suite-scope.js — the scoped unit check (self-edit checks plan,
// step 2). Pinned here:
//
//   * a change whose every file is in a safe area is scoped; a file outside,
//     a deleted or renamed one, a list cut short or unreadable is full;
//   * only the platform's own app, and only a new head's first check
//     (commit-push, pr-import), may be scoped;
//   * main-check never asks for a scope, a scoped pass is never recorded for
//     reuse and never counts as the head's full pass;
//   * a scoped Job that asks for the full suite is followed by the full
//     suite, and the row says which kind ran;
//   * test:changed --scoped asks for the full suite when a file is unnamed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const scope = require('../src/services/unit-suite-scope');
const unitSuite = require('../src/services/unit-suite');
const kubernetes = require('../src/services/kubernetes');
const github = require('../src/services/github');
const history = require('../src/services/check-history');
const reuse = require('../src/services/unit-suite-reuse');
const testChanged = require('../scripts/test-changed');

const SHA = 'a'.repeat(40);
const CONFIG = { workerRuntime: 'kubernetes', selfAppSlug: 'usernode-2d5619' };
const PLATFORM = { appSlug: 'usernode-2d5619', repoOwner: 'Usernode-Labs', repoName: 'social-vibecoding' };
const mod = (p) => ({ path: p, status: 'modified', previous: null });
const changes = (...files) => ({ files, complete: true });

test('every file in a safe area is scoped; anything else is the full suite', () => {
  assert.deepEqual(scope.decide(changes(mod('runtime/wasm/src/lib.rs'), mod('runtime/wasm/tests/a.rs'),
    { path: 'src/framework2/x.js', status: 'added', previous: null })),
  { kind: 'scoped', files: ['runtime/wasm/src/lib.rs', 'runtime/wasm/tests/a.rs', 'src/framework2/x.js'] });
  const full = (c) => scope.decide(c).reason;
  assert.equal(full(changes(mod('runtime/wasm/src/lib.rs'), mod('public/js/app.js'))), 'outside_safe_areas');
  assert.equal(full(changes(mod('frontend/src/lib/x.ts'))), 'outside_safe_areas');
  assert.equal(full(changes(mod('frontend/src/features/home/a.tsx'))), 'outside_safe_areas', 'feature folders are not safe');
  assert.equal(full(changes(mod('runtime/wasm/'))), 'outside_safe_areas');
  assert.equal(full(changes(mod('runtime/wasm/../../src/db/x.js'))), 'outside_safe_areas');
  assert.equal(full(changes({ path: 'runtime/wasm/a.rs', status: 'removed', previous: null })), 'deleted_or_renamed');
  assert.equal(full(changes({ path: 'runtime/wasm/b.rs', status: 'renamed', previous: 'runtime/wasm/a.rs' })), 'deleted_or_renamed');
  assert.equal(full(changes(mod('runtime/wasm/a b.rs'))), 'unlistable_path');
  assert.equal(full({ files: [mod('runtime/wasm/a.rs')], complete: false }), 'changes_incomplete');
  assert.equal(full(changes()), 'no_changes');
  assert.equal(full(null), 'changes_unreadable');
});

test('only the platform\'s own app, on a new head\'s first check, may be scoped', async () => {
  const read = async (owner, repo, basehead) => {
    assert.equal(basehead, `main...${SHA}`, 'diffed against the proposal\'s base');
    return changes(mod('runtime/wasm/src/lib.rs'));
  };
  const at = (over) => scope.plan(CONFIG, { ...PLATFORM, commitSha: SHA, readChanges: read, ...over });
  assert.equal((await at({ mayScope: true })).kind, 'scoped');
  assert.equal((await at({ mayScope: false })).reason, 'not_first_check');
  assert.equal((await at({ mayScope: true, appSlug: 'someone-else' })).reason, 'not_platform');
  assert.equal((await at({ mayScope: true, repoName: 'fork' })).reason, 'not_platform');
  assert.equal((await at({ mayScope: true, readChanges: async () => { throw new Error('down'); } })).reason, 'changes_unreadable');
  assert.equal(scope.triggerMayScope('commit-push'), true);
  assert.equal(scope.triggerMayScope('pr-import'), true);
  for (const t of ['promote-kick', 'sync-main', 'manual-recheck', 'stuck-sweep', 'admin', null]) {
    assert.equal(scope.triggerMayScope(t), false, `${t} runs everything`);
  }
});

test('the merge path always runs the full suite: main-check asks for no scope', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/services/main-watch.js'), 'utf8');
  const call = src.slice(src.indexOf('unitSuite.maybeRunUnitSuite({'));
  const args = call.slice(0, call.indexOf('});'));
  assert.ok(args.length > 0);
  assert.doesNotMatch(args, /mayScope|appSlug/, 'main-check never passes a scope');
  // And promotion's re-run before merging is not a first check.
  assert.equal(scope.triggerMayScope('promote-kick'), false);
});

const TAP_PASS = (n) => ['TAP version 13', ...Array.from({ length: n }, (_, i) => `ok ${i + 1} - t${i}`),
  `# tests ${n}`, `# pass ${n}`, '# fail 0'].join('\n');

function runSetup(t, jobs) {
  t.mock.method(github, 'isEnabled', () => true);
  t.mock.method(github, 'getCloneUrl', async () => 'https://example.test/repo');
  t.mock.method(github, 'getFileContent', async () => JSON.stringify({ scripts: { test: 'node --test', 'test:shard': 'x' } }));
  t.mock.method(history, 'loadGraduated', async () => new Set());
  const recorded = [];
  t.mock.method(reuse, 'recordPass', async (...a) => { recorded.push(a); return true; });
  const calls = [];
  t.mock.method(kubernetes, 'runUnitSuiteJob', async (config, opts) => {
    calls.push(opts);
    return jobs(opts, calls.length);
  });
  return { calls, recorded };
}

const args = (over = {}) => ({
  config: CONFIG, pool: { query: async () => ({ rows: [] }) }, appId: 1, sessionId: 9,
  repoOwner: PLATFORM.repoOwner, repoName: PLATFORM.repoName, ref: SHA, commitSha: SHA, appSlug: PLATFORM.appSlug,
  readChanges: async () => changes(mod('runtime/wasm/src/lib.rs')), ...over,
});

test('a scoped run is one Job with the files named; its row says so, and it is never reused or a full pass', async (t) => {
  const { calls, recorded } = runSetup(t, () => ({ stdout: `UNIT_SUITE_SCOPE=scoped suites=4 of=2000\n${TAP_PASS(4)}` }));
  const out = await unitSuite.maybeRunUnitSuite(args({ mayScope: true }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].env.UNIT_SCOPE_FILES, 'runtime/wasm/src/lib.rs');
  assert.equal(calls[0].env.TEST_SHARD, undefined);
  assert.equal(out.row.status, 'pass');
  assert.deepEqual(out.row.scope, { kind: 'scoped', suites: 4, label: 'Scoped: 4 suites for the files changed (of 2000)' });
  assert.equal(recorded.length, 0, 'a scoped pass is not recorded for reuse');
  assert.equal(unitSuite.passedIn([out.row]), false, 'and never counts as the head\'s full pass');
});

test('a scoped Job that asks for the full suite is followed by the sharded full suite', async (t) => {
  const { calls } = runSetup(t, (opts) => {
    if (opts.env.UNIT_SCOPE_FILES) {
      throw Object.assign(new Error('exit 78'), { code: 78, stdout: 'UNIT_SUITE_SCOPE=full reason=unnamed_file\n' });
    }
    return { stdout: TAP_PASS(2) };
  });
  const out = await unitSuite.maybeRunUnitSuite(args({ mayScope: true }));
  assert.equal(calls.length, 1 + 5, 'the scoped Job, then the five shards');
  assert.ok(calls.slice(1).every((c) => !c.env.UNIT_SCOPE_FILES && c.env.TEST_SHARD));
  assert.deepEqual(out.row.scope, { kind: 'full', label: 'Full suite' });
});

test('a red scoped run is red, and its reason says it was scoped', async (t) => {
  runSetup(t, () => {
    throw Object.assign(new Error('exit 1'), { code: 1,
      stdout: 'UNIT_SUITE_SCOPE=scoped suites=1 of=9\nnot ok 1 - broken\n# tests 1\n# pass 0\n# fail 1\n' });
  });
  const out = await unitSuite.maybeRunUnitSuite(args({ mayScope: true }));
  assert.equal(out.row.status, 'fail');
  assert.match(out.row.failureReason, /^Scoped: 1 suite for the files changed \(of 9\)\. /);
});

test('outside the safe areas, or not a first check, the full suite runs; other apps\' rows are unchanged', async (t) => {
  const { calls } = runSetup(t, () => ({ stdout: TAP_PASS(2) }));
  let out = await unitSuite.maybeRunUnitSuite(args({ mayScope: true, readChanges: async () => changes(mod('src/db/x.js')) }));
  assert.equal(calls.length, 5);
  assert.equal(out.row.scope.kind, 'full');
  assert.equal(unitSuite.passedIn([out.row]), true, 'a full pass is a full pass');
  calls.length = 0;
  out = await unitSuite.maybeRunUnitSuite(args({ mayScope: false }));
  assert.equal(calls.length, 5);
  assert.equal(out.row.scope.kind, 'full');
  calls.length = 0;
  out = await unitSuite.maybeRunUnitSuite(args({ mayScope: true, appSlug: 'other-app', repoOwner: 'o', repoName: 'r' }));
  assert.equal(calls.length, 5);
  assert.equal('scope' in out.row, false, 'another app\'s row carries nothing new');
});

test('a collected scoped Job that asked for the full suite is no verdict', async () => {
  assert.deepEqual(scope.readSentinel('x\nUNIT_SUITE_SCOPE=full reason=unnamed_file\n'), { kind: 'full', reason: 'unnamed_file' });
  assert.equal(scope.readSentinel('ok 1 - x'), null);
  const out = await unitSuite.outcomeFromLog({
    pool: { query: async () => ({ rows: [] }) }, appId: 1, sessionId: 9, succeeded: false,
    stdout: 'UNIT_SUITE_SCOPE=full reason=unnamed_file\n', exitCode: 78,
  });
  assert.equal(out.row.couldNotRun, true, 'could not run, never red');
});

test('test:changed --scoped asks for the full suite when no suite names a changed file', (t) => {
  const out = [];
  t.mock.method(process.stdout, 'write', (s) => { out.push(String(s)); return true; });
  // Built here, so this suite does not name it itself.
  const unnamed = ['runtime', 'wasm', `zz-${process.pid}-unnamed.rs`].join('/');
  const code = testChanged.main(['--scoped', '--list', '--files', unnamed]);
  t.mock.restoreAll();
  assert.equal(code, testChanged.SCOPE_FULL_EXIT);
  assert.ok(out.join('').includes('UNIT_SUITE_SCOPE=full reason=unnamed_file'));
  assert.equal(testChanged.SCOPE_SENTINEL, scope.SENTINEL);
  assert.equal(testChanged.SCOPE_FULL_EXIT, scope.FULL_EXIT);
});

test('test:changed --scoped names the scoped kind and its count for a mapped file', (t) => {
  const out = [];
  t.mock.method(process.stdout, 'write', (s) => { out.push(String(s)); return true; });
  const code = testChanged.main(['--scoped', '--list', '--files', 'src/services/unit-suite-scope.js']);
  t.mock.restoreAll();
  assert.equal(code, 0);
  assert.match(out.join(''), /UNIT_SUITE_SCOPE=scoped suites=\d+ of=\d+/);
});
