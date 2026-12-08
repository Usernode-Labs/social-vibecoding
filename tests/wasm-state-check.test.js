// The proposal row "Nothing kept in memory between requests"
// (src/services/wasm-state-check.js): which apps get it, what it says, that a
// head is read once, and that it fails open.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const check = require('../src/services/wasm-state-check');

const APP = { id: 7, slug: 'notes-9206f8', repo_url: 'https://github.com/x/notes' };
const SHA = 'A'.repeat(40);

// A pool that answers the list read and the stored-verdict read.
function pool({ listed = true, stored = [], fail = false } = {}) {
  const queries = [];
  return {
    queries,
    query: async (sql, params) => {
      queries.push(sql);
      if (fail) throw new Error('down');
      if (/FROM wasm_production/.test(sql)) return { rows: listed && params[0] === APP.id ? [{ '?column?': 1 }] : [] };
      if (/FROM chat_sessions/.test(sql)) return { rows: [{ test_results: stored }] };
      throw new Error(`unexpected ${sql}`);
    },
  };
}

function deps({ reason = null, checkoutFails = false } = {}) {
  const calls = { checkout: 0, verdict: 0, dirs: [] };
  return {
    calls,
    checkout: async (app, sha, dir) => {
      calls.checkout++;
      calls.dirs.push(dir);
      assert.equal(sha, SHA.toLowerCase());
      if (checkoutFails) throw new Error('fetch failed');
    },
    verdict: (dir) => { calls.verdict++; assert.ok(fs.existsSync(dir)); return reason; },
  };
}

test('the row: a fail with the guard\'s words, always blocking; a plain pass otherwise', () => {
  const fail = check.shapeRow({ reason: 'Its server code keeps values …', checkedSha: SHA });
  assert.equal(fail.index, -10);
  assert.equal(fail.name, 'Nothing kept in memory between requests');
  assert.equal(fail.path, 'server code');
  assert.equal(fail.status, 'fail');
  assert.equal(fail.advisory, false);
  assert.equal(fail.failureReason, 'Its server code keeps values …');
  assert.equal(fail.checkedSha, SHA.toLowerCase());
  const pass = check.shapeRow({ checkedSha: SHA });
  assert.equal(pass.status, 'pass');
  assert.equal(pass.summary, 'Passes');
  assert.equal(pass.failureReason, '');
  assert.ok(check.shapeRow({ reason: 'x'.repeat(2000) }).failureReason.length <= 900);
});

test('an app not on the Wasm production list, the platform itself, or a head with no repository gets no row', async () => {
  check._resetCache();
  const d = deps({ reason: 'flagged' });
  assert.equal(await check.maybeRunWasmStateCheck({ pool: pool({ listed: false }), sessionId: 1, app: APP, commitHash: SHA, deps: d }), null);
  assert.equal(await check.maybeRunWasmStateCheck({ config: { selfAppSlug: APP.slug }, pool: pool(), sessionId: 1, app: APP, commitHash: SHA, deps: d }), null);
  assert.equal(await check.maybeRunWasmStateCheck({ pool: pool(), sessionId: 1, app: { ...APP, repo_url: null }, commitHash: SHA, deps: d }), null);
  assert.equal(await check.maybeRunWasmStateCheck({ pool: pool({ fail: true }), sessionId: 1, app: APP, commitHash: SHA, deps: d }), null);
  assert.equal(d.calls.checkout, 0);
});

test('an app on the list: its head is checked out, read, the folder removed, and the verdict kept for that head', async () => {
  check._resetCache();
  const d = deps({ reason: 'Its server code keeps values in memory between requests …' });
  const p = pool();
  const { row } = await check.maybeRunWasmStateCheck({ pool: p, sessionId: 3, app: APP, commitHash: SHA, deps: d });
  assert.equal(row.status, 'fail');
  assert.equal(row.checkedSha, SHA.toLowerCase());
  assert.equal(fs.existsSync(d.calls.dirs[0]), false, 'the checkout is removed');
  assert.match(path.basename(d.calls.dirs[0]), /^usernode-wasm-state-7-/);
  // The same head again is not read again.
  const again = await check.maybeRunWasmStateCheck({ pool: p, sessionId: 3, app: APP, commitHash: SHA.toLowerCase(), deps: d });
  assert.deepEqual(again.row, row);
  assert.equal(d.calls.checkout, 1);
});

test('a verdict stored on the session for this head is used after a restart', async () => {
  check._resetCache();
  const stored = check.shapeRow({ checkedSha: SHA });
  const d = deps({ reason: 'flagged' });
  const { row } = await check.maybeRunWasmStateCheck({ pool: pool({ stored: [{ name: 'Other', checkedSha: SHA }, stored] }), sessionId: 4, app: APP, commitHash: SHA, deps: d });
  assert.deepEqual(row, stored);
  assert.equal(d.calls.checkout, 0);
  // One stored for another head is not.
  check._resetCache();
  const other = await check.maybeRunWasmStateCheck({ pool: pool({ stored: [check.shapeRow({ checkedSha: 'b'.repeat(40) })] }), sessionId: 4, app: APP, commitHash: SHA, deps: d });
  assert.equal(other.row.status, 'fail');
});

test('it fails open: a checkout that fails is a pass that says it was not checked, and is not kept', async () => {
  check._resetCache();
  const d = deps({ checkoutFails: true });
  const { row } = await check.maybeRunWasmStateCheck({ pool: pool(), sessionId: 5, app: APP, commitHash: SHA, deps: d });
  assert.equal(row.status, 'pass');
  assert.equal(row.summary, 'Passes (not checked: the change could not be read)');
  assert.equal(row.checkedSha, undefined);
  assert.equal(d.calls.verdict, 0);
  await check.maybeRunWasmStateCheck({ pool: pool(), sessionId: 5, app: APP, commitHash: SHA, deps: d });
  assert.equal(d.calls.checkout, 2, 'the next run tries again');
  // A guard that throws is no row at all, never a red one.
  const throwing = { checkout: async () => {}, verdict: () => { throw new Error('boom'); } };
  check._resetCache();
  assert.equal(await check.maybeRunWasmStateCheck({ pool: pool(), sessionId: 6, app: APP, commitHash: SHA, deps: throwing }), null);
});

test('the checks run adds the row for every head but a shots-only run (visuals.js)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'visuals.js'), 'utf8');
  assert.match(src, /const wasmStateOutcome = shotsOnly \? null : await wasmStateCheck\.maybeRunWasmStateCheck\(\{\s+config, pool, sessionId: session\.id, app, commitHash,\s+\}\)\.catch\(\(\) => null\);\s+if \(wasmStateOutcome\) extraRows\.push\(wasmStateOutcome\.row\);/);
});
