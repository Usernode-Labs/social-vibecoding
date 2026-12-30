// A project directory on the new framework, read as the platform's build
// reads a commit (build contract sections 3 and 9, frontend design A5): its
// declarations, from dapp.json and its .server.ts files, and its frontend
// files. What the build would refuse is a problem here too, worded as the
// build words it, so an agent sees it before it pushes.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = require('../declarations');
const F = require('../server-functions');
const { CODE_RE } = require('../functions-module');

interface ProjectManifest {
  name?: string;
  frontend?: { starter?: string; spa?: boolean };
  apiVersion?: number;
}
type Declarations = Record<string, unknown>;
export type Project = ReturnType<typeof readProject>;
export interface ProjectFile { path: string; content: Buffer }

const SKIP_DIRS = new Set(['.git', 'node_modules', '.homeroom', '.tanstack']);
const FRONTEND_FILES = new Set(['styles/tailwind-input.css', 'tailwind.config.js', 'words.json']);
const MAX_FILES = 5000;

function walk(root: string, rel = '', out: string[] = []) {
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
function nameFromDir(dir: string) {
  const base = path.basename(path.resolve(dir)).replace(/[-_]+/g, ' ').trim() || 'App';
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function readProject(dir: string, { appName = null }: { appName?: string | null } = {}) {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`${dir} is not a directory`);
  const files = walk(root);
  const problems: string[] = [];
  const read = (p: string) => fs.readFileSync(path.join(root, p));

  let manifest: ProjectManifest | null = null;
  if (!files.includes('dapp.json')) problems.push('dapp.json: missing');
  else {
    try { manifest = JSON.parse(read('dapp.json').toString('utf8')); } catch (err) { problems.push(`dapp.json: not JSON (${err instanceof Error ? err.message : String(err)})`); }
  }
  let declarations: Declarations | null = null;
  let functions: Record<string, string> = {};
  const text = (p: string) => read(p).toString('utf8');
  if (manifest) {
    const got = F.readDeclarations(manifest, files, text);
    if (got.ok) ({ declarations, files: functions } = got);
    else problems.push(...got.problems);
  }

  if (declarations) problems.push(...require('../tables-only').sourceProblems(files, declarations, { read: text }));

  const frontend: ProjectFile[] = files.filter((p) => p.startsWith('public/') || FRONTEND_FILES.has(p)).map((p) => ({ path: p, content: read(p) }));

  const name = appName || (manifest && typeof manifest.name === 'string' && manifest.name.trim()) || nameFromDir(root);
  return {
    dir: root,
    appName: name,
    manifest,
    declarations,
    /** Each server function's and room's file, by name. */
    functions,
    /** What the functions' module is built from; none without a function. */
    code: Object.keys(functions).length ? files.filter((p) => CODE_RE.test(p)).map((p): ProjectFile => ({ path: p, content: read(p) })) : [],
    declHash: declarations ? String(D.declarationsHash(declarations)) : null,
    frontend,
    problems,
  };
}

export { readProject, nameFromDir };
