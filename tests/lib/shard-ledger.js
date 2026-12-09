'use strict';

// Preloaded into every test process of a shard by scripts/test-shard.js:
// the test file this process runs is written down as it starts, so the
// shard can check it ran exactly the files it was given. Only processes
// node's test runner started for a file (NODE_TEST_CONTEXT) and only when
// the shard asked (TEST_SHARD_LEDGER); anything else is left alone.
//
// A batch process (TEST_SHARD_BATCH=1, scripts/test-batch.js) runs several
// files in itself, with node's test isolation off: each is written down as
// node loads it, when its source is compiled. A batch never starts another
// node process (its files may not), so the variable reaches nothing else.

const fs = require('node:fs');
const path = require('node:path');

const ledger = process.env.TEST_SHARD_LEDGER;
const entry = process.argv[1] || '';
const ROOT = path.join(__dirname, '..', '..');
const TEST_FILE = /^tests\/[^/]+\.test\.js$/;
if (ledger && process.env.TEST_SHARD_BATCH === '1' && !process.env.NODE_TEST_CONTEXT) {
  const Module = require('node:module');
  const compile = Module.prototype._compile;
  Module.prototype._compile = function recordTestFile(content, filename) {
    const file = path.relative(ROOT, String(filename)).split(path.sep).join('/');
    if (TEST_FILE.test(file)) {
      fs.appendFileSync(ledger, `${JSON.stringify({ file, pid: process.pid, ppid: process.ppid, batch: true })}\n`);
    }
    return compile.call(this, content, filename);
  };
} else if (ledger && process.env.NODE_TEST_CONTEXT && /\.test\.js$/.test(entry)) {
  const file = path.relative(ROOT, entry).split(path.sep).join('/');
  // One short line, appended in one write: lines from processes starting at
  // once do not mix.
  fs.appendFileSync(ledger, `${JSON.stringify({ file, pid: process.pid, ppid: process.ppid })}\n`);
}
