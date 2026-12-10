'use strict';

// A project directory on the new framework, read as the platform's build
// reads a commit (build contract sections 3 and 9, frontend design A5): its
// declarations from dapp.json (declarations.js), its functions, its data
// migrations and its frontend's files. What the build would refuse is a
// problem here too, worded as the build words it, so an agent sees it
// before it pushes.

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const D = require('../declarations');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.homeroom']);
const FRONTEND_FILES = new Set(['styles/tailwind-input.css', 'tailwind.config.js', 'words.json']);
const { refusedImport } = require('./imports');
// The runner's rule (runtime/wasm/runner/src/bundle.rs uses_intl): one of
// these as a whole word anywhere in the functions' files, comments and
// strings included.
const INTL_RE = /(?<![A-Za-z0-9_$])(Intl|toLocaleString|toLocaleDateString|toLocaleTimeString)(?![A-Za-z0-9_$])/;
const MAX_FILES = 5000;
const ANALYZER = path.join(__dirname, '..', '..', '..', 'runtime', 'wasm', 'runner', 'analyzer', 'analyze.js');

function walk(root, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, p, out);
    } else if (e.isFile()) {
      out.push(p);
      if (out.length > MAX_FILES) throw new Error(`The project has more than ${MAX_FILES} files outside node_modules: is ${root} the project's directory?`);
    }
  }
  return out;
}

function importsIn(source) {
  const out = [];
  const re = /(?:\bimport\s+(?:[^'"()]*?\s+from\s+)?|\bimport\s*\(\s*|\brequire\s*\(\s*|\bexport\s+[^'"]*?\s+from\s+)(['"])([^'"\n]+)\1/g;
  for (let m; (m = re.exec(source)) !== null;) out.push(m[2]);
  return out;
}

/** A name for the project when nothing gives one: its directory's, in words. */
function nameFromDir(dir) {
  const base = path.basename(path.resolve(dir)).replace(/[-_]+/g, ' ').trim() || 'App';
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * Reads `dir`. Answers { dir, appName, manifest, declarations, declHash,
 * functions: Map name → { name, file, call, input }, migrations: [{ name,
 * sql }], frontend: [{ path, content }], usesIntl, problems: [string],
 * warnings: [string] }. `problems` is what the build would refuse,
 * `warnings` what it would warn about; `declarations` is null when
 * dapp.json's are refused.
 */
function readProject(dir, { appName = null } = {}) {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`${dir} is not a directory`);
  const files = walk(root);
  const problems = [];
  const read = (p) => fs.readFileSync(path.join(root, p));

  if (files.includes('server.js')) {
    problems.push('server.js is not used here: this project\'s backend is its functions (functions/*.js, each declared in dapp.json\'s functions). Remove server.js; code the functions share goes in functions/_lib/');
  }

  let manifest = null;
  if (!files.includes('dapp.json')) problems.push('dapp.json: missing');
  else {
    try { manifest = JSON.parse(read('dapp.json').toString('utf8')); } catch (err) { problems.push(`dapp.json: not JSON (${err.message})`); }
  }
  let declarations = null;
  if (manifest) {
    const got = D.checkDeclarations(manifest);
    if (got.ok) declarations = got.declarations;
    else for (const e of got.errors) problems.push(`dapp.json ${e.path}: ${e.message}`);
  }

  // functions/<name>.js, one per declared function; functions/_lib/ and
  // other directories hold helpers, which are not callable. The words are
  // the runner's build's (bundle.rs).
  const functions = new Map();
  const functionFiles = [];
  for (const p of files.filter((f) => /^functions\/[^/]+$/.test(f))) {
    const file = p.slice('functions/'.length);
    const dot = file.lastIndexOf('.');
    const ext = dot > 0 ? file.slice(dot + 1) : '';
    if (ext === 'js') {
      if (/^[a-z][A-Za-z0-9]{0,63}\.js$/.test(file)) functionFiles.push(p);
      else problems.push(`functions/${file} is not a function's file: it is named as its function, a lowercase letter then letters and digits (helpers go in functions/_lib/)`);
    } else if (['mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx'].includes(ext)) {
      problems.push(`functions/${file}: a function is a .js file`);
    }
  }
  for (const p of functionFiles) {
    const name = p.slice('functions/'.length, -3);
    const decl = declarations && declarations.functions[name];
    if (declarations && !decl) problems.push(`functions/${name}.js has no declaration in dapp.json's functions`);
    if (decl) functions.set(name, { name, file: path.join(root, p), call: decl.call, input: decl.input });
  }
  if (declarations) {
    for (const name of Object.keys(declarations.functions)) {
      if (!functionFiles.includes(`functions/${name}.js`)) problems.push(`dapp.json declares the function ${name}, which has no file functions/${name}.js`);
    }
  }
  let usesIntl = false;
  const warnings = [];
  const sources = {};
  for (const p of files.filter((f) => /^functions\/.*\.(c|m)?js$/.test(f))) {
    const source = read(p).toString('utf8');
    sources[p] = source;
    if (INTL_RE.test(source)) usesIntl = true;
    for (const spec of importsIn(source)) {
      const why = refusedImport(p, spec);
      if (why && !problems.includes(why)) problems.push(why);
    }
  }
  // The build's warning (runtime/wasm/runner/analyzer, read here as the
  // runner reads it): two or more writes outside db.tx in one file.
  try {
    warnings.push(...require(ANALYZER).analyze({ files: sources }).warnings);
  } catch { /* the analyzer did not load: no warnings, as when the runner cannot read */ }

  const migrations = files.filter((p) => D.isMigrationPath(p)).sort()
    .map((p) => ({ name: p.slice('migrations/'.length), sql: read(p).toString('utf8') }));

  const frontend = files.filter((p) => p.startsWith('public/') || FRONTEND_FILES.has(p)).map((p) => ({ path: p, content: read(p) }));

  const name = appName || (manifest && typeof manifest.name === 'string' && manifest.name.trim()) || nameFromDir(root);
  return {
    dir: root,
    appName: name,
    manifest,
    declarations,
    declHash: declarations ? D.declarationsHash(declarations) : null,
    functions,
    moduleHash: crypto.createHash('sha256').update(D.canonicalJson(sources)).digest('hex'),
    migrations,
    frontend,
    usesIntl,
    problems,
    warnings,
  };
}

module.exports = { readProject, importsIn, nameFromDir };
