'use strict';

// What USERNODE_TEST_SCHEMA_ENSURED holds once src/db/schema.sql has been
// rendered and checked in this run (tests/lib/test-net.js,
// scripts/test-shard.js): the file's path and when it and the migrations'
// manifest were last written. Two stats, against ~40 ms to render it again.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const TARGET = path.join(ROOT, 'src', 'db', 'schema.sql');
const MANIFEST = path.join(ROOT, 'src', 'db', 'migrations', 'manifest.json');

function current() {
  try {
    return `${TARGET}|${fs.statSync(TARGET).mtimeMs}|${fs.statSync(MANIFEST).mtimeMs}`;
  } catch {
    return null; // missing: never matches, so it is rendered
  }
}

module.exports = { current };
