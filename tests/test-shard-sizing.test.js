'use strict';

// scripts/test-shard.js: how many test files a shard runs at once and how
// much heap each may grow to, from the pod's memory limit and its cores.
// Shards were OOMKilled with no test failing (#7322, #7350, #7353).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const shard = require('../scripts/test-shard');

const { shardSizing, shardPasses, memoryLimit, HEAP_OVERRIDES, RESERVE_MIB, PROCESS_OVERHEAD_MIB, MIN_HEAP_MIB } = shard;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

// The shard Job's limits, read from where the platform sets them.
function podLimits() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'services', 'unit-suite.js'), 'utf8');
  const memory = src.match(/const UNIT_SUITE_SHARD_MEMORY = process\.env\.UNIT_SUITE_SHARD_MEMORY \|\| '(\d+)g';/);
  const cpus = src.match(/const UNIT_SUITE_CPUS = process\.env\.UNIT_SUITE_CPUS \|\| '(\d+)';/);
  assert.ok(memory && cpus, 'unit-suite.js still names the shard memory and CPU limits');
  // runCheckJob writes '3g' as 3Gi.
  return { memoryLimitBytes: Number(memory[1]) * GIB, cores: Number(cpus[1]) };
}

test('with no memory limit nothing changes: cores - 1 at once, V8 sizes the heap', () => {
  assert.deepEqual(shardSizing({ memoryLimitBytes: null, cores: 8 }), { concurrency: 7, heapMiB: null });
  assert.deepEqual(shardSizing({ memoryLimitBytes: 2 ** 63, cores: 8 }), { concurrency: 7, heapMiB: null }, 'an unlimited v1 cgroup');
  assert.deepEqual(shardSizing({ memoryLimitBytes: null, cores: 1 }), { concurrency: 1, heapMiB: null });
});

test('the shard pod (3Gi, 8 CPUs): seven files at once, each capped so all seven fit', () => {
  const pod = podLimits();
  assert.deepEqual(pod, { memoryLimitBytes: 3 * GIB, cores: 8 });
  const s = shardSizing(pod);
  assert.deepEqual(s, { concurrency: 7, heapMiB: 201 });
  assert.ok(RESERVE_MIB + s.concurrency * (s.heapMiB + PROCESS_OVERHEAD_MIB) <= 3 * 1024);
});

test('a smaller limit runs fewer files rather than squeezing each below the floor', () => {
  assert.deepEqual(shardSizing({ memoryLimitBytes: 2 * GIB, cores: 8 }), { concurrency: 4, heapMiB: 192 });
  assert.deepEqual(shardSizing({ memoryLimitBytes: 1 * GIB, cores: 8 }), { concurrency: 1, heapMiB: MIN_HEAP_MIB }, 'never fewer than one');
  assert.deepEqual(shardSizing({ memoryLimitBytes: 3 * GIB, cores: 2 }), { concurrency: 1, heapMiB: 2176 }, 'few cores: the memory goes to heap');
});

test('everywhere on the grid: within the CPUs, at least the floor, and inside the limit whenever one file fits', () => {
  for (let gib = 1; gib <= 32; gib += 1) {
    for (const cores of [1, 2, 4, 8, 16, 96]) {
      const limit = gib * GIB;
      const { concurrency, heapMiB } = shardSizing({ memoryLimitBytes: limit, cores });
      const at = `${gib} GiB, ${cores} cores`;
      assert.ok(concurrency >= 1 && concurrency <= Math.max(cores - 1, 1), at);
      assert.ok(heapMiB >= MIN_HEAP_MIB, at);
      const usable = limit / MIB - RESERVE_MIB;
      if (usable >= MIN_HEAP_MIB + PROCESS_OVERHEAD_MIB) assert.ok(concurrency * (heapMiB + PROCESS_OVERHEAD_MIB) <= usable, at);
    }
  }
});

test('the limit is the cgroup\'s: memory.max, else memory.limit_in_bytes; "max" or a huge number is none', () => {
  const files = (map) => (f) => { if (f in map) return map[f]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  const v2 = '/sys/fs/cgroup/memory.max';
  const v1 = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
  assert.equal(memoryLimit({ env: {}, read: files({ [v2]: '3221225472\n' }) }), 3 * GIB);
  assert.equal(memoryLimit({ env: {}, read: files({ [v2]: 'max\n', [v1]: '1073741824' }) }), null, 'v2 unlimited wins over a stale v1 file');
  assert.equal(memoryLimit({ env: {}, read: files({ [v1]: '1073741824\n' }) }), GIB);
  assert.equal(memoryLimit({ env: {}, read: files({ [v1]: '9223372036854771712' }) }), null);
  assert.equal(memoryLimit({ env: {}, read: files({}) }), null, 'no cgroup at all');
  assert.equal(memoryLimit({ env: { TEST_SHARD_MEMORY_MB: '3072' }, read: files({}) }), 3 * GIB, 'said outright, to try a pod locally');
  assert.equal(memoryLimit({ env: { TEST_SHARD_MEMORY_MB: 'lots' }, read: files({}) }), null);
});

test('passes: one pass as before without a limit; under one, the heavy files first on their own, every file once', () => {
  const files = ['tests/a.test.js', 'tests/sql-validation.test.js', 'tests/b.test.js', 'tests/frontend-unresolved-names.test.js'];
  const free = shardSizing({ memoryLimitBytes: null, cores: 8 });
  assert.deepEqual(shardPasses(files, free), [{ files, concurrency: 7, heapMiB: null }]);

  const pod = podLimits();
  const passes = shardPasses(files, shardSizing(pod), pod);
  assert.deepEqual(passes, [
    { files: ['tests/sql-validation.test.js'], concurrency: 1, heapMiB: 1280 },
    { files: ['tests/frontend-unresolved-names.test.js'], concurrency: 1, heapMiB: 512 },
    { files: ['tests/a.test.js', 'tests/b.test.js'], concurrency: 7, heapMiB: 201 },
  ]);
  assert.deepEqual(passes.flatMap((p) => p.files).sort(), [...files].sort());

  // An override no bigger than the shared heap is not a pass of its own, and
  // two files with the same override share one, as many at once as fit.
  const big = shardSizing({ memoryLimitBytes: 16 * GIB, cores: 8 });
  assert.equal(big.heapMiB, 2102);
  assert.equal(shardPasses(files, big, { memoryLimitBytes: 16 * GIB }).length, 1, 'at 16 GiB every file fits the shared heap: one pass');
  const two = shardPasses(['tests/x.test.js', 'tests/y.test.js'], shardSizing(pod),
    { memoryLimitBytes: pod.memoryLimitBytes, overrides: { 'tests/x.test.js': { heapMiB: 600 }, 'tests/y.test.js': { heapMiB: 600 } } });
  assert.deepEqual(two, [{ files: ['tests/x.test.js', 'tests/y.test.js'], concurrency: 2, heapMiB: 600 }]);
});

test('each heap override names a test file that exists, says why, and fits the pod on its own', () => {
  const pod = podLimits();
  const usable = pod.memoryLimitBytes / MIB - RESERVE_MIB;
  const shared = shardSizing(pod).heapMiB;
  for (const [file, o] of Object.entries(HEAP_OVERRIDES)) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} exists`);
    assert.ok(typeof o.why === 'string' && o.why.length > 40, `${file} says why it needs ${o.heapMiB} MiB`);
    assert.ok(o.heapMiB > shared, `${file} needs more than every file gets (${shared} MiB), or it does not belong here`);
    assert.ok(o.heapMiB + PROCESS_OVERHEAD_MIB <= usable, `${file} fits the pod`);
  }
});
