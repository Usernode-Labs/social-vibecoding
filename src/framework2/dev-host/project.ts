// A project directory on the new framework, read as the platform's build
// reads a commit (build contract sections 3 and 9, frontend design A5): its
// table declarations from dapp.json and its frontend files. What the build would refuse is a
// problem here too, worded as the build words it, so an agent sees it
// before it pushes.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const D = require('../declarations');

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

/** The declarations main had when this work began, or null when git cannot say. */
function publishedDeclarations(root: string): Declarations | null {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const base = git('merge-base', 'HEAD', 'origin/main').trim();
    const got = D.checkDeclarations(JSON.parse(git('show', `${base}:./dapp.json`)));
    return got.ok ? got.declarations : null;
  } catch { return null; }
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
  if (manifest) {
    const got = D.checkDeclarations(manifest);
    if (got.ok) declarations = got.declarations;
    else for (const e of got.errors) problems.push(`dapp.json ${e.path}: ${e.message}`);
  }

  if (declarations) problems.push(...require('../tables-only').sourceProblems(files, declarations, { read: (p: string) => read(p).toString('utf8') }));

  const frontend: ProjectFile[] = files.filter((p) => p.startsWith('public/') || FRONTEND_FILES.has(p)).map((p) => ({ path: p, content: read(p) }));

  const name = appName || (manifest && typeof manifest.name === 'string' && manifest.name.trim()) || nameFromDir(root);
  return {
    dir: root,
    appName: name,
    manifest,
    declarations,
    declHash: declarations ? String(D.declarationsHash(declarations)) : null,
    frontend,
    problems,
  };
}

export { readProject, nameFromDir, publishedDeclarations };
