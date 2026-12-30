// `social-vibecoding app test`: a project's tests/*.test.js run with Node's
// test runner against a dev host of their own (a fresh database, dropped
// after), one file at a time, with `homeroom/test` (test-module.ts)
// resolvable. Answers the runner's exit code.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { startDevHost } from './index.ts';

const PRELOAD = path.join(import.meta.dirname, 'test-preload.ts');
const TEST_RE = /\.test\.(c|m)?js$/;

function testFiles(root: string) {
  const dir = path.join(root, 'tests');
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); } else if (TEST_RE.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Runs the tests. `files` narrows them (paths relative to the project or
 * absolute); `out(text)` and `err(text)` carry the dev host's lines; the
 * test runner's own output goes to this process's stdout and stderr.
 */
async function runProjectTests({
  dir, files = [], databaseUrl = null, postgresVersion = '17', out = () => {}, err = () => {}, extraArgs = [],
}: {
  dir: string; files?: string[]; databaseUrl?: string | null; postgresVersion?: string;
  out?: (text: string) => void; err?: (text: string) => void; extraArgs?: string[];
}) {
  const root = path.resolve(dir);
  const tests = files.length ? files.map((f) => path.resolve(root, f)) : testFiles(root);
  if (!tests.length) {
    err('No tests found: write tests/<something>.test.js (see tests/project.test.js in the starter).\n');
    return 1;
  }
  for (const f of tests) if (!fs.existsSync(f)) { err(`No such test file: ${f}\n`); return 1; }
  const slug = path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) || 'app';
  const db = `app_test_${slug}_${crypto.randomBytes(3).toString('hex')}`;
  let host;
  try {
    host = await startDevHost({
      dir: root, databaseUrl, postgresVersion, db, strict: true, allowReset: true, roomsByHand: true,
      log: (level, text) => (level === 'info' ? out : err)(`${text}\n`),
    });
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  try {
    out(`Testing against ${host.url} (database ${db}).\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, HOMEROOM_DEV_URL: host.url, HOMEROOM_DEV_PROJECT: root, NODE_OPTIONS: '' };
    // Project tests are a separate suite even when the CLI is invoked from node:test.
    delete env.NODE_TEST_CONTEXT;
    const code = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, [
        '--test', '--test-concurrency=1', '--import', pathToFileURL(PRELOAD).href, ...extraArgs, ...tests,
      ], {
        cwd: root,
        stdio: 'inherit',
        env,
      });
      child.on('exit', (c, signal) => resolve(signal ? 1 : c ?? 1));
      child.on('error', () => resolve(1));
    });
    return code;
  } finally {
    await host.close({ drop: true }).catch((e) => err(`Could not drop ${db}: ${e.message}\n`));
  }
}

export { runProjectTests, testFiles };
