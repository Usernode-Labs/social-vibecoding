'use strict';

// The scoped unit check (app-reviews' self-edit checks plan, step 2).
//
// A proposal to the platform's own app whose every changed file is in a safe
// area runs, on its first check of a new head, the suites `test:changed`
// maps for the change plus the whole-tree guards, instead of all of
// `npm test`. The mapping is the proposal's own scripts/test-changed.js, run
// in the Job with `--scoped`: when it cannot stand in for the suite (a file
// no suite names, a durations baseline the full suite would fail) it runs
// nothing and the platform runs the full suite instead
// (services/unit-suite.js maybeRunUnitSuite).
//
// What reaches main is unchanged: main-check (services/main-watch.js) asks
// for no scope and runs the full suite on every merge, a scoped pass is never
// recorded for reuse (so main-check cannot copy it by tree), and it never
// counts as the head's own full pass (unit-suite.js passedIn). Every other
// trigger (a recheck, a sync with main, promotion's re-run) runs everything.
//
// A safe area is code no global and no undeclared chain reaches, so the
// mapping is trusted to find every suite that reads it. Keep the list short.

// Not frontend/src/features/: some suites claim whole feature folders
// (`test:changed: when`), so a feature file with no test of its own would
// still get a short run instead of the full suite.
const SAFE_AREAS = Object.freeze(['runtime/wasm/', 'src/framework2/']);

// The checks of a new head on the branch. Not 'promote-kick' (the re-run
// before merging), 'sync-main', 'manual-recheck' or any other.
const SCOPED_TRIGGERS = Object.freeze(new Set(['commit-push', 'pr-import']));

// Statuses of a file that stays where it was (GitHub's compare words).
const KEPT_STATUSES = Object.freeze(new Set(['added', 'modified', 'changed']));

const SENTINEL = 'UNIT_SUITE_SCOPE';
const FULL_EXIT = 78;

function inSafeArea(file) {
  const p = String(file || '');
  if (!p || p.includes('..') || p.startsWith('/')) return false;
  return SAFE_AREAS.some((area) => p.startsWith(area) && p.length > area.length);
}

/**
 * Scoped or full, from a compare's changes (`{ files: [{ path, status,
 * previous }], complete }`, or null when it could not be read). Pure.
 * `{ kind: 'scoped', files }` or `{ kind: 'full', reason }`.
 */
function decide(changes) {
  if (!changes || !Array.isArray(changes.files)) return { kind: 'full', reason: 'changes_unreadable' };
  if (changes.complete !== true) return { kind: 'full', reason: 'changes_incomplete' };
  if (!changes.files.length) return { kind: 'full', reason: 'no_changes' };
  for (const f of changes.files) {
    if (!f || !KEPT_STATUSES.has(f.status) || f.previous) return { kind: 'full', reason: 'deleted_or_renamed' };
    if (!inSafeArea(f.path)) return { kind: 'full', reason: 'outside_safe_areas' };
    // The files go to the Job as one comma list.
    if (/[\s,]/.test(f.path)) return { kind: 'full', reason: 'unlistable_path' };
  }
  return { kind: 'scoped', files: changes.files.map((f) => f.path).sort() };
}

/**
 * The scope a run may take. Full unless the run asks for it (`mayScope`,
 * from triggerMayScope), the app is the platform's own on its audited
 * repository, and every change since main is in a safe area. Never throws:
 * any doubt is the full suite.
 */
async function plan(config, { mayScope = false, appSlug = null, repoOwner, repoName, commitSha, readChanges = null }) {
  try {
    if (!require('./unit-suite-reuse').treeReuseAudited(config, { appSlug, repoOwner, repoName })) {
      return { kind: 'full', reason: 'not_platform' };
    }
    if (!mayScope) return { kind: 'full', reason: 'not_first_check' };
    if (!/^[0-9a-f]{40}$/.test(String(commitSha || ''))) return { kind: 'full', reason: 'no_commit' };
    const read = readChanges || ((owner, repo, basehead) => require('./github').compareChanges(owner, repo, basehead));
    return decide(await read(repoOwner, repoName, `main...${commitSha}`));
  } catch {
    return { kind: 'full', reason: 'changes_unreadable' };
  }
}

function triggerMayScope(trigger) {
  return SCOPED_TRIGGERS.has(String(trigger || ''));
}

/**
 * What the Job's output says about its scope: `{ kind: 'scoped', suites,
 * of }`, `{ kind: 'full', reason }` when a scoped Job asked for the full
 * suite, or null when the output says neither (a full run).
 */
function readSentinel(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = /^UNIT_SUITE_SCOPE=(scoped|full)(?: (.*))?$/.exec(lines[i].trim());
    if (!m) continue;
    const fields = Object.fromEntries(String(m[2] || '').split(/\s+/).filter(Boolean).map((kv) => kv.split('=')));
    return m[1] === 'scoped'
      ? { kind: 'scoped', suites: Number(fields.suites) || 0, of: Number(fields.of) || null }
      : { kind: 'full', reason: fields.reason || 'mapping' };
  }
  return null;
}

/** The row's `scope`: which kind of suite ran, in words a reviewer reads. */
function rowScope(scope) {
  if (scope && scope.kind === 'scoped') {
    return {
      kind: 'scoped',
      suites: scope.suites,
      label: `Scoped: ${scope.suites} suite${scope.suites === 1 ? '' : 's'} for the files changed`
        + (scope.of ? ` (of ${scope.of})` : ''),
    };
  }
  return { kind: 'full', label: 'Full suite' };
}

module.exports = {
  SAFE_AREAS, SCOPED_TRIGGERS, SENTINEL, FULL_EXIT,
  inSafeArea, decide, plan, triggerMayScope, readSentinel, rowScope,
};
