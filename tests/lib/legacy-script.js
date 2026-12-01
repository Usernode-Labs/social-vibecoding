'use strict';

// A big legacy script (public/js/app-view.js is 1.7 MB, app.js half a
// megabyte), compiled ONCE per test process and run in each fresh context a
// test builds:
//
//   const { legacyScript } = require('./lib/legacy-script');
//   legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
//
// Every test still gets its own context, so its globals, stubs and module
// state stay its own; only V8's compiled code is shared.
//
// What it saves is mostly not the compile. V8 already reuses the compiled code
// of a source text it has seen in this process, so `vm.runInContext(text, ctx)`
// with the same text again is close to a cache hit. What it saved was the TEXT:
// a suite that wrote `vm.runInContext(\`${SRC}\n;globalThis.__AppView =
// AppView;\`, sandbox)` in its loader built a fresh 3.5 MB string (app-view.js
// holds non-Latin-1 characters, so two bytes a character) on every test, and a
// suite that read the file inside the loader built two. Those are large-object
// garbage the collector reclaims late, and a test process's peak memory is
// mostly that lag. Shards running these suites side by side were OOMKilled
// with no test failing (#7322, #7350, #7353).
//
// So the parts are joined once, on the first call, and the cache is keyed by
// the parts themselves: the same string objects (a module-level SRC, a
// literal suffix) are found again without hashing anything new. Different
// parts make a different script, so a suite that patches the source caches
// its own variant. A text that fails to compile throws and is never cached.
//
// `legacyFile(relPath, ...suffix)` is the same for a suite that read the file
// on every call: it is read once per process, relative to the repository root.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const LEAF = Symbol('script');

const scripts = new Map();
const files = new Map();

function legacyScript(...parts) {
  let node = scripts;
  for (const part of parts) {
    if (typeof part !== 'string') throw new TypeError('legacyScript takes strings');
    let next = node.get(part);
    if (!next) node.set(part, (next = new Map()));
    node = next;
  }
  let script = node.get(LEAF);
  if (!script) {
    script = new vm.Script(parts.join(''));
    node.set(LEAF, script);
  }
  return script;
}

function legacySource(relPath) {
  let source = files.get(relPath);
  if (source === undefined) {
    source = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    files.set(relPath, source);
  }
  return source;
}

function legacyFile(relPath, ...suffix) {
  return legacyScript(legacySource(relPath), ...suffix);
}

module.exports = { legacyScript, legacyFile, legacySource };
