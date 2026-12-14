'use strict';

// Local only. See docs/verify-lending-shelf.md. No production URL or
// credentials are accepted. Run reviewed draft code in a disposable environment.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { target, verify } = require('../src/framework2-creation/lending-verification');

function snapshot(repo, revision, root) {
  const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', repo, ...args],
    { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  if (git('cat-file', '-t', revision).toString().trim() !== 'commit') throw new Error('Expected a commit');
  // Read only regular blobs from the named commit. No working tree,
  // ignored build output, submodules or symlinks from the draft.
  for (const row of git('ls-tree', '-rz', revision).toString().split('\0').filter(Boolean)) {
    const m = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
    if (!m || m[2].split('/').some(p => ['', '.', '..', 'node_modules', '.homeroom'].includes(p))) {
      throw new Error('Unexpected draft entry');
    }
    const file = path.join(root, m[2]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, git('cat-file', 'blob', m[1]), { flag: 'wx' });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dapp.json')));
  if (manifest.frontend?.starter !== 'react-vite' || !manifest.tables || manifest.functions) {
    throw new Error('Expected a tables draft');
  }
  const toolchain = process.env.HOMEROOM_REACT_TOOLCHAIN || repo;
  const lock = dir => fs.readFileSync(path.join(dir, 'package-lock.json'));
  if (!lock(root).equals(lock(toolchain))) throw new Error('Install the matching locked dependencies');
  fs.symlinkSync(fs.realpathSync(path.join(toolchain, 'node_modules')), path.join(root, 'node_modules'), 'dir');
}

async function run(report, repo, sessionId, revision) {
  const ref = target(report, sessionId, revision);
  const { startDevHost } = await import('../src/framework2/dev-host/index.ts');
  const { chromium } = require('playwright-core');
  const databaseUrl = process.env.INLOOP_DATABASE_URL || null;
  if (databaseUrl) {
    const url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || url.search) {
      throw new Error('Expected local PostgreSQL');
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lending-'));
  try {
    snapshot(repo, revision, dir);
    const persona = { name: 'test-reader', role: 'member' };
    const host = await startDevHost({ dir, persona, databaseUrl, strict: true, allowReset: true,
      db: 'app_test_lending_' + randomBytes(12).toString('hex') });
    try {
      const browser = await chromium.launch();
      try {
        let previous;
        const open = async () => {
          await previous?.close();
          const context = await browser.newContext({ serviceWorkers: 'block' });
          previous = context;
          context.setDefaultTimeout(5000);
          await context.routeWebSocket('**/*', ws => ws.close());
          await context.route('**/*', route => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.origin !== host.url || url.pathname.startsWith('/__homeroom_dev/')) return route.abort();
            // Override both dev identity headers even if the page set its own.
            return route.continue({ headers: { ...request.headers(),
              'x-homeroom-dev-as': persona.name, 'x-homeroom-dev-role': persona.role } });
          });
          const page = await context.newPage();
          const response = await page.goto(host.url, { waitUntil: 'domcontentloaded' });
          if (!response?.ok()) throw new Error('Draft did not open');
          return page;
        };
        return await verify(ref, open);
      } finally { await browser.close(); }
    } finally { await host.close({ drop: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

if (require.main === module) {
  const [file, repo, session, revision, output] = process.argv.slice(2);
  if (!output || fs.existsSync(output)) {
    console.error('Expected report.json, draft directory, session ID, commit SHA and a new output file.');
    process.exit(2);
  }
  Promise.resolve().then(() => run(JSON.parse(fs.readFileSync(file)), repo, Number(session), revision))
    .then(result => {
      // Build logs stay on the console and never enter the JSON report.
      fs.writeFileSync(output, JSON.stringify({ independentVerification: result }, null, 2) + '\n',
        { flag: 'wx', mode: 0o600 });
      if (result.result !== 'passed') process.exitCode = 1;
    }).catch(() => {
      console.error('Cannot verify draft. Check report, commit, local toolchain, browser and database.');
      process.exitCode = 2;
    });
}

module.exports = { run };
