'use strict';

// A project directory on the new framework, read as the platform's build
// reads a commit (build contract sections 3 and 9, frontend design A5): its
// declarations from dapp.json (declarations.js), its functions, its data
// migrations and its frontend's files. What the build would refuse is a
// problem here too, worded as the build words it, so an agent sees it
// before it pushes.

const fs = require('node:fs');
const path = require('node:path');
const D = require('../declarations');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.homeroom']);
const FRONTEND_FILES = new Set(['styles/tailwind-input.css', 'tailwind.config.js', 'words.json']);
const MAX_FILES = 5000;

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

/** A name for the project when nothing gives one: its directory's, in words. */
function nameFromDir(dir) {
  const base = path.basename(path.resolve(dir)).replace(/[-_]+/g, ' ').trim() || 'App';
  return base.charAt(0).toUpperCase() + base.slice(1);
}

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

  // The runner validates files, imports and declarations together, including
  // a declaration whose file is missing and a file without a declaration.
  const hasFunctions = files.some(f => f.startsWith('functions/')) || Object.keys(declarations?.functions || {}).length > 0;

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
    hasFunctions,
    migrations,
    frontend,
    problems,
  };
}

module.exports = { readProject, nameFromDir };
