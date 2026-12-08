'use strict';

// The crash suite is the slowest file in the unit suite, and `npm test` kills
// a file at --test-timeout=180000. A file cut off there reports "test timed
// out", reddens every change whose checks ran it, and tells nobody anything
// about the change. So the suite's own budget, the grace it gives a stuck
// build, and its teardown must together end well inside that limit.
//
// Run with: node --test tests/bot-build-crash-budget.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const budget = require('./lib/bot-build-crash-budget');

const root = path.join(__dirname, '..');

test('the crash suite ends with real room under the runner\'s per-file timeout', () => {
  const total = budget.BUDGET_MS + budget.GRACE_MS + budget.TEARDOWN_MS;
  assert.ok(
    total <= budget.RUNNER_LIMIT_MS - budget.MIN_MARGIN_MS,
    `budget ${budget.BUDGET_MS} + grace ${budget.GRACE_MS} + teardown ${budget.TEARDOWN_MS} = ${total} ms, `
      + `which must leave ${budget.MIN_MARGIN_MS} ms under the runner's ${budget.RUNNER_LIMIT_MS} ms`,
  );
  assert.ok(budget.BUDGET_MS > 0 && budget.GRACE_MS > 0 && budget.TEARDOWN_MS > 0);
});

test('the arithmetic is against the runner limit the test script really uses', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const script = String(pkg.scripts && pkg.scripts.test || '');
  assert.match(script, new RegExp(`--test-timeout=${budget.RUNNER_LIMIT_MS}\\b`),
    `package.json's test script must run with --test-timeout=${budget.RUNNER_LIMIT_MS}`);
});

test('the crash suite itself spends its budget and grace, never bigger numbers of its own', () => {
  const src = fs.readFileSync(path.join(root, 'tests', 'bot-build-crash-postgres.test.js'), 'utf8');
  assert.match(src, /require\('\.\/lib\/bot-build-crash-budget'\)/);
  assert.match(src, /Number\(process\.env\.BOT_BUILD_CRASH_BUDGET_MS\) \|\| BUDGET_MS_DEFAULT/);
  assert.match(src, /started \+ BUDGET_MS \+ GRACE_MS/);
});

test('the crash suite\'s parts deal out every kill point once, and each part has its file', () => {
  const parts = require('./lib/bot-build-crash-parts');
  for (const file of parts.partFiles()) assert.ok(fs.existsSync(path.join(root, file)), `${file} is missing`);
  const seen = new Map();
  for (let i = 0; i < 400; i += 1) {
    const k = parts.partOf(`point ${i}`, parts.PARTS);
    assert.ok(k >= 1 && k <= parts.PARTS);
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  assert.equal(seen.size, parts.PARTS, 'every part gets kill points');
  assert.equal(parts.partOf('same name', 4), parts.partOf('same name', 4));
  const main = path.join(root, 'tests', 'bot-build-crash-postgres.test.js');
  assert.deepEqual(parts.currentPart({}, main), { k: 1, n: parts.PARTS });
  assert.deepEqual(parts.currentPart({}, path.join(root, 'tests', 'bot-build-crash-postgres-part3.test.js')), { k: 3, n: parts.PARTS });
  assert.equal(parts.currentPart({ BOT_BUILD_CRASH_PART: 'all' }, main), null);
  assert.deepEqual(parts.currentPart({ BOT_BUILD_CRASH_PART: '2/3' }, main), { k: 2, n: 3 });
  assert.throws(() => parts.currentPart({ BOT_BUILD_CRASH_PART: '4/3' }, main));
  for (const file of parts.partFiles().slice(1)) {
    assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /require\('\.\/bot-build-crash-postgres\.test\.js'\)/);
  }
});
