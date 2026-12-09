#!/usr/bin/env node
'use strict';

// Which small test files a shard may run several to a process.
//
// Why. scripts/test-shard.js runs each test file in a process of its own,
// and starting one (node, the preloads, node:test) costs about 75 ms of CPU
// before the file's first test: 120 small source-reading files took 15.4
// CPU-s one process each and 6.3 CPU-s in one process with node's
// `--experimental-test-isolation=none`, with the same verdicts (9 Dec 2026).
// Nearly a thousand files take under half a second, so their start is a
// large share of what they cost.
//
// The price of a shared process is that one file can reach the next: a
// global it sets, a hook it registers (a top-level `beforeEach` in one file
// runs before the NEXT file's tests too: node:test hangs every file's
// top-level tests off one root), a mock it leaves, a handle it holds open.
// So only files that cannot do any of that share one, and that is decided
// from their source, conservatively, by the rules below (`problemsOf`):
//
//   - it requires node built-ins only, and only these: node:test,
//     node:assert, fs, path, url, util, crypto, os, vm (no project module,
//     no package, no child_process, net, http, worker_threads, …), each by
//     a literal name, and imports nothing dynamically;
//   - it names `process` only to read process.cwd(), .platform, .arch,
//     .version or .pid: never process.env, process.on, process.exit,
//     process.exitCode, process.chdir, process.stdout, nor `process` itself
//     (destructured, passed on);
//   - it names no `globalThis`, `global.`, `mock`, `.only`, test hooks
//     (before, after, beforeEach, afterEach), `setInterval`, `fs.watch`,
//     `require.cache`, `runInThisContext`, `Error.prepareStackTrace`, or an
//     assignment to a `.prototype.` member;
//   - its baseline time (tests/baselines/test-durations.json) is measured,
//     not a placeholder, and at most MAX_SECONDS.
//
// Those files are written down in tests/baselines/test-batchable.json by
// `node scripts/test-batch.js --write`. The list is the explicit opt-in: a
// file that is not on it always runs alone. tests/test-batch.test.js keeps
// the list honest (every file on it exists and passes the source rules
// today), and the runner checks the rules again for each file before it
// batches it, so a file edited past a rule since the list was written runs
// alone rather than in company.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LIST_FILE = path.join('tests', 'baselines', 'test-batchable.json');
// A file this long or shorter, by the baseline, may share a process.
const MAX_SECONDS = 0.5;
// The fewest files worth a process of their own: fewer, and they run alone.
const MIN_BATCH = 4;
// The node flag that runs every file given in the one process. Node 22
// (the worker image's) names it `--experimental-test-isolation`; 23 and
// later accept that name too.
const ISOLATION_FLAG = '--experimental-test-isolation=none';

const BUILTINS = new Set([
  'test', 'assert', 'assert/strict', 'fs', 'fs/promises', 'path', 'url', 'util', 'crypto', 'os', 'vm',
].flatMap((name) => [name, `node:${name}`]));

// [pattern, why]: each a reason the file may not share a process. Matched
// against the whole source, comments included: a false refusal costs a
// little time, a false pass could cost a wrong verdict.
const FORBIDDEN = [
  // Any mention of `process` but these reads: destructuring it (`const {
  // env } = process`) or handing it on is refused with the rest.
  [/\bprocess\b(?!\s*\.\s*(?:cwd\s*\(\s*\)|(?:platform|arch|version|pid)\b))/, 'uses process state other than a read-only fact'],
  [/\bglobalThis\b/, 'names globalThis'],
  [/(?<![\w$.])global\s*\./, 'names the global object'],
  [/\bmock\b/, 'mocks'],
  [/\b(?:test|it|describe|suite)\s*\.\s*only\b|\bonly\s*:\s*true\b/, 'uses .only'],
  [/(?<![\w$])(?:before|after|beforeEach|afterEach)\s*\(\s*[\w$(]/, 'registers a test hook, which a shared process would run for other files'],
  [/\bsetInterval\b/, 'starts an interval'],
  [/\b(?:watch|watchFile)\s*\(/, 'watches a file'],
  [/\brequire\s*\.\s*(?:cache|main|extensions)\b/, 'reaches the module cache'],
  [/\brunInThisContext\b/, 'runs code in the shared context'],
  [/\bError\s*\.\s*(?:prepareStackTrace|stackTraceLimit)\b/, 'changes how errors are stacked'],
  [/\.prototype\s*\.\s*[\w$]+\s*=(?!=)/, 'assigns to a prototype'],
  [/\bimport\s*\(/, 'imports dynamically'],
  [/\brequire\b(?!\s*\()/, 'passes require around'],
  [/\bdefineProperty\s*\(\s*(?:globalThis|global|process|Object|Array|Function|Promise|console)\b/, 'redefines a shared object'],
  [/\bconsole\s*\.\s*[\w$]+\s*=(?!=)/, 'replaces a console method'],
];

/** Every reason `source` may not share a process, `[]` when it may. */
function problemsOf(source) {
  const text = String(source);
  const problems = [];
  // Every require call must be the plain literal form, `require('name')`:
  // one the scanner cannot read (a computed name, a trailing comma, a
  // template) is refused rather than guessed at.
  const calls = [...text.matchAll(/\brequire\s*\(/g)].length;
  const literal = [...text.matchAll(/\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g)];
  for (const m of literal) if (!BUILTINS.has(m[2])) problems.push(`requires ${m[2]}`);
  if (literal.length !== calls) problems.push('requires in a form the scanner cannot read');
  if (/^\s*import\s/m.test(text)) problems.push('is an ES module');
  for (const [re, why] of FORBIDDEN) if (re.test(text)) problems.push(why);
  return [...new Set(problems)];
}

/** The reasons a test file may not share a process, by its source on disk. */
function fileProblems(file, root = ROOT) {
  let source;
  try { source = fs.readFileSync(path.join(root, file), 'utf8'); } catch { return ['does not exist']; }
  return problemsOf(source);
}

/** Whether the baseline measured `file` at MAX_SECONDS or less. */
function isSmall(file, raw, maxSeconds = MAX_SECONDS) {
  const entry = raw && raw.files && raw.files[file];
  if (!Array.isArray(entry) || !(Number(entry[0]) >= 0)) return false;
  if (Array.isArray(raw.unmeasured) && raw.unmeasured.includes(file)) return false;
  if (raw.overrides && raw.overrides[file]) return false;
  return Number(entry[0]) <= maxSeconds;
}

/** The list as written, or `[]` when there is none (every file runs alone). */
function readList(root = ROOT) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, LIST_FILE), 'utf8'));
    return raw && raw.version === 1 && Array.isArray(raw.files) ? raw.files.filter((f) => typeof f === 'string') : [];
  } catch { return []; }
}

/**
 * Of `files` (one shard's), those that run in a shared process: on the list,
 * small by the baseline, not given a heap of their own, and passing the
 * source rules as they are now. In `files`' order.
 */
function batchable(files, { root = ROOT, list = readList(root), raw = null, heapOverrides = {}, maxSeconds = MAX_SECONDS } = {}) {
  const listed = new Set(list);
  return files.filter((file) => listed.has(file)
    && !heapOverrides[file]
    && isSmall(file, raw, maxSeconds)
    && fileProblems(file, root).length === 0);
}

/**
 * `files` dealt into at most `count` batches of about equal baseline time,
 * longest first onto the lightest batch; deterministic. Batches of fewer
 * than MIN_BATCH files are not worth a process: `{ batches, alone }`, the
 * files of such a batch returned in `alone`.
 */
function batchesOf(files, raw, count, { minBatch = MIN_BATCH } = {}) {
  const seconds = (f) => Number(((raw && raw.files) || {})[f]?.[0]) || 0;
  const n = Math.max(1, Math.min(count, Math.floor(files.length / minBatch)));
  if (files.length < minBatch) return { batches: [], alone: [...files] };
  const order = [...files].sort((a, b) => (seconds(b) - seconds(a)) || (a < b ? -1 : a > b ? 1 : 0));
  const groups = Array.from({ length: n }, () => ({ files: [], total: 0 }));
  for (const f of order) {
    let best = 0;
    for (let i = 1; i < n; i += 1) {
      if (groups[i].total < groups[best].total - 1e-9
        || (Math.abs(groups[i].total - groups[best].total) <= 1e-9 && groups[i].files.length < groups[best].files.length)) best = i;
    }
    groups[best].files.push(f);
    groups[best].total += seconds(f);
  }
  // Balanced by time, a group can still be short of files (one slow file
  // beside many quick ones): such a group's files run alone.
  const batches = groups.map((g) => g.files).filter((g) => g.length >= minBatch);
  const alone = groups.map((g) => g.files).filter((g) => g.length && g.length < minBatch).flat();
  return { batches, alone };
}

/** The list for this tree: every test file the rules and the baseline allow, sorted. */
function computeList(root = ROOT, raw = null) {
  const durations = raw || JSON.parse(fs.readFileSync(path.join(root, 'tests', 'baselines', 'test-durations.json'), 'utf8'));
  return fs.readdirSync(path.join(root, 'tests'))
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => `tests/${name}`)
    .filter((file) => isSmall(file, durations) && fileProblems(file, root).length === 0)
    .sort();
}

function writeList(files, root = ROOT) {
  const out = {
    version: 1,
    about: 'Test files a shard may run several to a process (scripts/test-batch.js). Written by `node scripts/test-batch.js --write`.',
    maxSeconds: MAX_SECONDS,
    files,
  };
  const text = JSON.stringify(out, null, 0).replace(/"files":\[/, '"files":[\n').replace(/","/g, '",\n"');
  fs.writeFileSync(path.join(root, LIST_FILE), `${text}\n`);
}

function main(argv = process.argv.slice(2)) {
  if (argv[0] === '--write') {
    const files = computeList();
    writeList(files);
    process.stdout.write(`test-batch: ${files.length} files may share a process; written to ${LIST_FILE}\n`);
    return 0;
  }
  if (argv[0] === '--why') {
    for (const file of argv.slice(1)) process.stdout.write(`${file}: ${fileProblems(file).join('; ') || 'passes the source rules'}\n`);
    return 0;
  }
  process.stderr.write('usage: node scripts/test-batch.js --write | --why <file>...\n');
  return 2;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  problemsOf, fileProblems, isSmall, readList, batchable, batchesOf, computeList, writeList,
  LIST_FILE, MAX_SECONDS, MIN_BATCH, ISOLATION_FLAG, BUILTINS,
};
