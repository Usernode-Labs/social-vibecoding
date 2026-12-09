#!/usr/bin/env node
'use strict';

// Run the suites that pin the files you changed, and only those.
//
//   npm run test:changed -- --base <commit>      diff against that commit
//   npm run test:changed -- --files a.js,b.tsx   name the changed files yourself
//   npm run test:changed -- --list               print the mapping, run nothing
//   node scripts/test-changed.js --scoped --files a,b   the platform's scoped unit check
//
// ── Why this exists ─────────────────────────────────────────────────────
//
// Homeroom runs the whole unit suite and every declared check against a
// commit when it is submitted, in a clean container. A local run of all
// 19,000+ tests duplicates that, minutes at a time, and it is not what a
// change needs before submission: that is to know, quickly, whether the
// files it touched still satisfy the suites that read them. AGENTS.md
// carries the rule; this is the mechanism.
//
// ── How a change maps to suites ─────────────────────────────────────────
//
// The suites in tests/ read the sources they pin BY PATH, in four spellings:
//
//   read('public/js/app.js')                        the whole path
//   require('../src/services/github')               the path, no extension
//   path.join(root, 'src/services/github.js')       the whole path again
//   path.join(__dirname, '..', 'src', 'services', 'github.js')   as segments
//
// So a changed file selects every suite whose text names it in any of those
// spellings: the whole path with and without its extension, every suffix of
// two or more segments (`services/github`, for a suite that reaches it from
// another root), and last the bare file name with its extension. A changed
// suite selects itself. For a module under frontend/ or src/, the files that
// IMPORT it (one level, by relative or `@/` specifier) are mapped too, so a
// primitive's change runs the suites of the screens drawn with it. Modules
// under public/js/ talk through globals, not imports, so a change there runs
// the suites naming the module and nothing more — when one of those is
// shared, run `npm test`.
//
// ── The guards that no change names ─────────────────────────────────────
//
// A few suites are rules over a whole tree rather than pins on a file: no
// raw <svg> in a feature file, no unpaired zinc-400 ink, no em dash in copy,
// the admin console's registry, and the like. They walk a directory, so
// they name no file and the mapping above never selects them, and a change
// that breaks one found out only when Homeroom ran everything. Such a suite
// opts in with a line of its own, at the start of a line:
//
//   // test:changed: always (<what it walks>)
//
// and every run with a change adds it. Keep it to fast guards: the ones
// marked today take about five seconds together.
//
// ── The files a suite reaches only through a chain ──────────────────────
//
// A suite can depend on a file it never names and that nothing it requires
// imports directly. The Mayor turn golden pins, by sha, the Mayor's system
// prompt and the coding agent's, and both are built from the markdown in
// src/prompts/: the suite requires routes/sessions.js, which requires
// services/mayor/prompt.js, which requires services/prompts.js, which reads
// the file. The importer mapping stops one level up and a .md file imports
// nothing, so a paragraph added to app-conventions.md ran fifteen suites and
// not the golden it broke (#4267). Such a suite names what it depends on in
// a line of its own, at the start of a line:
//
//   // test:changed: when <path> [<path> ...] (<why>)
//
// A path covers that file, or every file under that directory, and a change
// to any of them selects the suite. Declare the directory a module reads
// from rather than today's files in it, so a new file is covered too.
//
// ── A suite that loads another ──────────────────────────────────────────
//
// A suite split into files (the crash suite's parts) is one file that holds
// the tests and siblings that `require('./<that suite>.test.js')` it. Each
// sibling is mapped as if it were the suite it loads: it is selected by
// what that suite names or declares, and by a change to that suite itself.
// Likewise a helper under tests/lib/ may declare what its users depend on
// with its own `test:changed: when` line (tests/lib/schema-db.js: the
// schema a suite no longer reads itself): every suite that requires
// `./lib/<helper>` carries that declaration.
//
// The command is the `test` script from package.json with the selected
// files in place of its glob, so the two cannot drift: same preload, same
// flags, same timeout.
//
// ── A new test file brings its baseline entry ──────────────────────────
//
// Every test file should appear in tests/baselines/test-durations.json. The
// unit suite never fails over a missing entry (tests/test-shard-plan.test.js
// prints a diagnostic: a file the baseline does not know is planned at the
// default), but this local run does report it, with the one command that
// adds it, and ends with a failure so the change that adds a test file adds
// its entry too: `npm run test:durations -- --add <files>`. A deleted or
// renamed test file is the other way round: its old entry must go
// (`npm run test:durations -- --prune`), and there the unit suite DOES fail
// (tests/test-shard-plan.test.js, staleEntries), so this run says so first.

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const shardPlan = require('./test-shard-plan');

const ROOT = path.resolve(__dirname, '..');
const TESTS_DIR = 'tests';
const SUITE_GLOB = 'tests/*.test.js';
// Where importers are looked for. Bare specifiers (packages) never resolve
// here, and public/js/ is excluded on purpose (see the header).
const IMPORT_ROOTS = ['frontend/src', 'frontend/@', 'src'];
const SOURCE_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx'];
// The remotes a checkout tends to have, most authoritative first. The work
// order's base commit beats every one of them — pass it as --base.
const DEFAULT_BASES = ['canonical/main', 'upstream/main', 'origin/main'];

// --scoped: the platform's scoped unit check (src/services/unit-suite-scope.js)
// runs the mapped suites only when the mapping is whole. Its first line says
// which kind it is; when the mapping cannot stand in for the suite (a file
// no suite names, a baseline the full suite would fail, nothing selected)
// it runs nothing and exits SCOPE_FULL_EXIT, and the platform runs the full
// suite instead.
const SCOPE_SENTINEL = 'UNIT_SUITE_SCOPE';
const SCOPE_FULL_EXIT = 78;

function parseArgs(argv) {
  const opts = { base: null, files: null, list: false, help: false, scoped: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--scoped') opts.scoped = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--base') opts.base = argv[++i] || null;
    else if (arg.startsWith('--base=')) opts.base = arg.slice('--base='.length);
    else if (arg === '--files') opts.files = splitList(argv[++i]);
    else if (arg.startsWith('--files=')) opts.files = splitList(arg.slice('--files='.length));
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function splitList(value) {
  return String(value || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function refExists(ref) {
  try { git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return true; } catch { return false; }
}

// Which commit the diff is against: --base, else TEST_CHANGED_BASE, else the
// first remote main this checkout has. The merge-base with HEAD is what is
// diffed, so a base that has moved on (a fork's stale main, a commit main has
// since passed) does not turn the rest of the world into "your change".
function resolveBase(requested) {
  const wanted = requested || process.env.TEST_CHANGED_BASE || null;
  if (wanted) {
    if (!refExists(wanted)) throw new Error(`--base ${wanted} is not a commit in this checkout; fetch it first`);
    return { ref: wanted, source: requested ? '--base' : 'TEST_CHANGED_BASE' };
  }
  const found = DEFAULT_BASES.find(refExists);
  if (!found) throw new Error('no --base given and no canonical/upstream/origin main to diff against');
  return { ref: found, source: 'default' };
}

// Every path the working tree differs in from the merge-base: committed on
// this branch, staged, unstaged, and untracked alike. Deleted files stay in
// the list — a suite that still reads one is exactly a suite to run.
function changedFiles(baseRef) {
  let mergeBase = baseRef;
  try { mergeBase = git(['merge-base', baseRef, 'HEAD']).trim() || baseRef; } catch { /* keep the ref */ }
  const diffed = git(['diff', '--name-only', mergeBase, '--']).split('\n');
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n');
  const files = [...new Set([...diffed, ...untracked].map((f) => f.trim()).filter(Boolean))].sort();
  return { mergeBase, files };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The regexes that recognise `file` in a suite's text, most specific first.
// A path is bounded by anything that cannot be part of one, so `foo.js`
// never matches `foo.json` or `my-foo.js`, and the extensionless spelling is
// not followed by more path (`services/foo` is not `services/foo-bar` or
// `services/foo/index`).
function namePatterns(file) {
  const ext = path.posix.extname(file);
  const bare = ext ? file.slice(0, -ext.length) : file;
  const segments = file.split('/');
  const out = [];
  const left = '(?<![\\w.@-])';
  const rightExt = '(?![\\w.-])';
  const rightBare = '(?![\\w.\\-/])';
  for (let k = segments.length; k >= 2; k -= 1) {
    const suffix = segments.slice(segments.length - k);
    const suffixBare = bare.split('/').slice(segments.length - k);
    out.push(new RegExp(left + escapeRe(suffix.join('/')) + rightExt));
    if (ext) out.push(new RegExp(left + escapeRe(suffixBare.join('/')) + rightBare));
    // path.join(__dirname, '..', 'src', 'services', 'github.js')
    for (const q of ["'", '"']) {
      out.push(new RegExp(escapeRe(suffix.map((s) => q + s + q).join(', '))));
      if (ext) out.push(new RegExp(escapeRe(suffixBare.map((s) => q + s + q).join(', ')) + '(?!\\.)'));
    }
  }
  out.push(new RegExp(left + escapeRe(segments[segments.length - 1]) + rightExt));
  return out;
}

function isSuite(file) {
  return /^tests\/[^/]+\.test\.js$/.test(file);
}

function listSuites() {
  return fs.readdirSync(path.join(ROOT, TESTS_DIR))
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => `${TESTS_DIR}/${f}`);
}

function readSuites(suites) {
  const texts = new Map();
  for (const suite of suites) {
    try { texts.set(suite, fs.readFileSync(path.join(ROOT, suite), 'utf8')); } catch { texts.set(suite, ''); }
  }
  return texts;
}

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, out);
    else if (SOURCE_EXTS.includes(path.posix.extname(entry.name))) out.push(rel);
  }
  return out;
}

function stripExt(file) {
  const ext = path.posix.extname(file);
  return SOURCE_EXTS.includes(ext) ? file.slice(0, -ext.length) : file;
}

// The specifiers a source file imports, resolved to repo-relative paths
// without extension: `@/x` is frontend/@/x (frontend/tsconfig.json's alias),
// `./x` and `../x` resolve against the importer, bare names are packages.
function importedPaths(importer, text) {
  const out = new Set();
  const re = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(text))) {
    const spec = m[1];
    let resolved = null;
    if (spec.startsWith('@/')) resolved = `frontend/@/${spec.slice(2)}`;
    else if (spec.startsWith('./') || spec.startsWith('../')) resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importer), spec));
    if (resolved && !resolved.startsWith('../')) out.add(stripExt(resolved));
  }
  return out;
}

// One level of importers for each changed module under IMPORT_ROOTS: the
// screens a primitive is drawn with, the routes a service is wired into.
function importersOf(changed, sourceFiles, readSource) {
  const targets = new Map();
  for (const file of changed) {
    if (!IMPORT_ROOTS.some((root) => file.startsWith(`${root}/`))) continue;
    const bare = stripExt(file);
    targets.set(bare, file);
    if (path.posix.basename(bare) === 'index') targets.set(path.posix.dirname(bare), file);
  }
  const result = new Map();
  if (!targets.size) return result;
  for (const source of sourceFiles) {
    if (changed.includes(source)) continue;
    const imports = importedPaths(source, readSource(source));
    for (const [bare, file] of targets) {
      if (imports.has(bare)) {
        if (!result.has(source)) result.set(source, []);
        result.get(source).push(file);
      }
    }
  }
  return result;
}

// The paths a suite declares it depends on (see the header), repo-relative
// and without a trailing slash: `// test:changed: when src/prompts/ (why)`.
const WHEN_MARKER = /^\/\/ test:changed: when ([^(\n]*)/gm;
function declaredPaths(text) {
  const out = [];
  for (const m of String(text).matchAll(WHEN_MARKER)) {
    for (const p of splitList(m[1])) out.push(path.posix.normalize(p).replace(/\/+$/, ''));
  }
  return out;
}

// A declared path covers that file and everything under it.
function covers(declared, file) {
  return file === declared || file.startsWith(`${declared}/`);
}

// The suites a suite loads with `require('./<name>.test.js')`, as
// `tests/<name>.test.js` (see "A suite that loads another" above).
const SUITE_REQUIRE = /require\(\s*['"]\.\/([^'"/]+\.test\.js)['"]\s*\)/g;
function loadedSuites(text) {
  return [...String(text).matchAll(SUITE_REQUIRE)].map((m) => `${TESTS_DIR}/${m[1]}`);
}

// The `test:changed: when` lines of the tests/lib/ helpers a text requires.
const LIB_REQUIRE = /require\(\s*['"]\.\/lib\/([^'"]+?)(?:\.js)?['"]\s*\)/g;
const libMarkerCache = new Map();
const readRepoLib = (name) => fs.readFileSync(path.join(ROOT, TESTS_DIR, 'lib', `${name}.js`), 'utf8');
function libMarkers(text, readLib = readRepoLib) {
  // Only the repository's own files are cached: a caller's reader is asked each time.
  const cache = readLib === readRepoLib ? libMarkerCache : new Map();
  const out = [];
  for (const m of String(text).matchAll(LIB_REQUIRE)) {
    const name = m[1];
    if (!cache.has(name)) {
      let lib = '';
      try { lib = readLib(name); } catch { /* not a file: nothing declared */ }
      cache.set(name, String(lib).split('\n').filter((l) => l.startsWith('// test:changed: when ')).join('\n'));
    }
    if (cache.get(name)) out.push(cache.get(name));
  }
  return out;
}

// Each suite's text with the text of the suites it loads after it, so a
// suite that only loads another is mapped by what that one names, and with
// the declarations of the helpers it requires.
function withLoaded(suiteTexts, readLib) {
  const out = new Map();
  for (const [suite, text] of suiteTexts) {
    const loaded = loadedSuites(text).filter((s) => s !== suite && suiteTexts.has(s));
    const parts = [text, ...loaded.map((s) => suiteTexts.get(s))];
    out.set(suite, [...parts, ...libMarkers(parts.join('\n'), readLib)].join('\n'));
  }
  return out;
}

// The mapping: which suites each changed file (and each importer) selects,
// by name or by a suite's declaration; `declared` lists the latter.
function selectSuites(changed, rawSuiteTexts, importers = new Map(), { readLib } = {}) {
  const suiteTexts = withLoaded(rawSuiteTexts, readLib);
  // schema.sql is ignored/generated, but hundreds of structural guards read
  // it by path. Source changes must still select those consumers.
  const schemaInputs = changed.filter(file => file.startsWith('src/db/migrations/')
    || ['src/db/reference-data.js', 'src/db/schema-source.js',
      'scripts/build-schema.js', 'scripts/record-schema-migration.js'].includes(file));
  const dependencies = new Map(importers);
  if (schemaInputs.length && !changed.includes('src/db/schema.sql')) {
    dependencies.set('src/db/schema.sql', schemaInputs);
  }
  const bySuite = new Map();
  const byFile = new Map();
  const declarations = new Map([...suiteTexts].map(([suite, text]) => [suite, declaredPaths(text)]));
  const consider = [...changed.map((f) => [f, null]), ...[...dependencies].map(([f, via]) => [f, via])];
  for (const [file, via] of consider) {
    const hits = [];
    const declared = [];
    if (isSuite(file) && suiteTexts.has(file)) {
      hits.push(file);
      for (const [suite, text] of rawSuiteTexts) {
        if (suite !== file && loadedSuites(text).includes(file)) hits.push(suite);
      }
    } else {
      const patterns = namePatterns(file);
      for (const [suite, text] of suiteTexts) {
        if (patterns.some((re) => re.test(text))) hits.push(suite);
        else if (declarations.get(suite).some((p) => covers(p, file))) { hits.push(suite); declared.push(suite); }
      }
    }
    byFile.set(file, { suites: hits, via, declared });
    for (const suite of hits) {
      if (!bySuite.has(suite)) bySuite.set(suite, []);
      bySuite.get(suite).push(file);
    }
  }
  const unmatched = changed.filter((f) => !byFile.get(f).suites.length);
  return { suites: [...bySuite.keys()].sort(), byFile, unmatched };
}

// The suites that run on every change, whatever it touched (see the header).
const ALWAYS_MARKER = /^\/\/ test:changed: always\b/m;
function alwaysSuites(suiteTexts) {
  return [...suiteTexts].filter(([, text]) => ALWAYS_MARKER.test(text)).map(([suite]) => suite).sort();
}

// The `test` script with the selected suites in place of its glob.
function testCommand(packageJson, suites) {
  const script = packageJson && packageJson.scripts && packageJson.scripts.test;
  if (typeof script !== 'string' || !script.endsWith(` ${SUITE_GLOB}`)) {
    throw new Error(`package.json's test script must end with " ${SUITE_GLOB}" for test:changed to reuse it`);
  }
  return [...script.slice(0, -SUITE_GLOB.length).trim().split(/\s+/), ...suites];
}

// The new test files this change adds that have no entry in the baseline:
// every test file must be named there, so the unit suite stays green on main
// (tests/test-shard-plan.test.js). An unreadable baseline (null) counts as
// missing every one. `exists` ignores a deleted file still in the diff.
function missingBaselineEntries(changed, baselineFiles = readBaselineFiles(), exists = (file) => fs.existsSync(path.join(ROOT, file))) {
  return changed.filter((file) => isSuite(file) && exists(file)
    && (baselineFiles === null || !Object.prototype.hasOwnProperty.call(baselineFiles, file)));
}

/**
 * Every entry or override of the baseline that names no test file in this
 * tree, whatever changed: a deleted test, a renamed one (git names only its
 * new path), an override left behind. The same rule the unit suite fails on
 * (shardPlan.staleEntries). `[]` when the baseline cannot be read.
 */
function staleBaselineEntries(current = shardPlan.listTestFiles(ROOT), raw = readBaselineRaw()) {
  if (!raw) return [];
  return shardPlan.staleEntries(current, raw).stale;
}

function readBaselineRaw() {
  try { return JSON.parse(fs.readFileSync(shardPlan.DURATIONS_FILE, 'utf8')); } catch { return null; }
}

function readBaselineFiles() {
  try { return JSON.parse(fs.readFileSync(shardPlan.DURATIONS_FILE, 'utf8')).files || {}; } catch { return null; }
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 9).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
    return 0;
  }
  let changed;
  let heading;
  if (opts.files) {
    changed = [...new Set(opts.files.map((f) => path.posix.normalize(f)))].sort();
    heading = `test:changed: ${changed.length} file(s) named with --files`;
  } else {
    const base = resolveBase(opts.base);
    const found = changedFiles(base.ref);
    changed = found.files;
    heading = `test:changed: ${changed.length} file(s) differ from ${base.ref}`
      + (base.source === 'default' ? ' (no --base given: pass the work order\'s base commit for an exact answer)' : '')
      + ` at ${found.mergeBase.slice(0, 12)}`;
  }
  process.stdout.write(`${heading}\n`);
  if (!changed.length) return 0;

  const suites = listSuites();
  const suiteTexts = readSuites(suites);
  const sourceFiles = IMPORT_ROOTS.flatMap((root) => walk(root, []));
  const importers = importersOf(changed, sourceFiles, (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } });
  const selection = selectSuites(changed, suiteTexts, importers);

  const count = ({ suites: hits, declared }) => `${hits.length} suite${hits.length === 1 ? '' : 's'}`
    + (declared.length ? ` (incl. ${declared.join(', ')}, which declare${declared.length === 1 ? 's' : ''} it)` : '');
  for (const file of changed) {
    process.stdout.write(`  ${file} → ${count(selection.byFile.get(file))}\n`);
  }
  for (const [file, entry] of selection.byFile) {
    if (!entry.via) continue;
    process.stdout.write(`  ${file} → ${count(entry)} (imports ${entry.via.join(', ')})\n`);
  }
  if (selection.unmatched.length) {
    process.stdout.write('  No suite names these files. If one of them is shared code, run `npm test`;\n'
      + '  if it is a screen, the test that should pin it does not exist yet:\n');
    for (const file of selection.unmatched) process.stdout.write(`    ${file}\n`);
  }
  const guards = alwaysSuites(suiteTexts).filter((suite) => !selection.suites.includes(suite));
  if (guards.length) {
    process.stdout.write(`  + ${guards.length} tree-wide guard suite${guards.length === 1 ? '' : 's'}, run on every change:\n`);
    for (const suite of guards) process.stdout.write(`    ${suite}\n`);
  }
  const missingDurations = missingBaselineEntries(changed);
  if (missingDurations.length) {
    process.stdout.write('These new test files have no entry in tests/baselines/test-durations.json; add them with:\n'
      + `  npm run test:durations -- --add ${missingDurations.join(',')}\n`);
    for (const file of missingDurations) process.stdout.write(`    ${file}\n`);
  }
  const staleDurations = staleBaselineEntries();
  if (staleDurations.length) {
    process.stdout.write('tests/baselines/test-durations.json names files that are not test files (deleted or renamed); drop them with:\n'
      + '  npm run test:durations -- --prune\n');
    for (const file of staleDurations) process.stdout.write(`    ${file}\n`);
  }
  const baselineFailed = missingDurations.length > 0 || staleDurations.length > 0;
  const selected = [...selection.suites, ...guards].sort();
  if (opts.scoped) {
    const why = selection.unmatched.length ? 'unnamed_file'
      : baselineFailed ? 'durations_baseline'
      : !selection.suites.length ? 'nothing_selected' : null;
    if (why) {
      process.stdout.write(`${SCOPE_SENTINEL}=full reason=${why}\n`);
      return SCOPE_FULL_EXIT;
    }
    process.stdout.write(`${SCOPE_SENTINEL}=scoped suites=${selected.length} of=${suites.length}\n`);
  }
  if (!selected.length) {
    process.stdout.write('test:changed: nothing to run — no suite reads any of the changed files.\n');
    return baselineFailed ? 1 : 0;
  }
  const command = testCommand(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')), selected);
  process.stdout.write(`Running ${selected.length} of ${suites.length} suites:\n  ${command.join(' ')}\n`);
  if (opts.list) return baselineFailed ? 1 : 0;
  const [bin, ...args] = command;
  const run = spawnSync(bin === 'node' ? process.execPath : bin, args, { cwd: ROOT, stdio: 'inherit' });
  return baselineFailed ? 1 : (run.status == null ? 1 : run.status);
}

module.exports = {
  parseArgs, namePatterns, selectSuites, loadedSuites, libMarkers, alwaysSuites, declaredPaths, importersOf, importedPaths, testCommand, changedFiles, resolveBase, missingBaselineEntries, staleBaselineEntries, main,
  SUITE_GLOB, IMPORT_ROOTS, DEFAULT_BASES, SCOPE_SENTINEL, SCOPE_FULL_EXIT,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`test:changed: ${err.message}\n`);
    process.exitCode = 1;
  }
}
