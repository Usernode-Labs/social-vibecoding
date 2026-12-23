'use strict';

// Copied into the sealed build worker. The local check nominates a revision.
// It never authorizes a preview or proves that a release was served.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

// `notices` are the first lines the sharing notice may have: one of them shows.
async function exercise(browser, url, action, notices) {
  const marker = 'Check ' + randomUUID().slice(0, 8);
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const row = page => page.getByRole('listitem').or(page.getByRole('row')).or(page.getByRole('article'))
    .filter({ hasText: marker });
  async function write(page, control, create) {
    const [response] = await Promise.all([
      page.waitForResponse(r => {
        const target = new URL(r.url());
        const request = r.request();
        // A table's row, or a server function that writes it.
        return target.origin === new URL(url).origin && /^\/_homeroom\/v1\/[tf]\//.test(target.pathname)
          && (create ? request.method() === 'POST' && request.postData()?.includes(marker)
            : ['POST', 'PATCH', 'PUT'].includes(request.method()));
      }),
      control.click(),
    ]);
    if (!response.ok()) throw new Error('The write failed');
  }
  // New contexts rule out memory, local storage and optimistic-only updates.
  const visit = async fn => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      if (!(await page.goto(url, { waitUntil: 'domcontentloaded' }))?.ok()) throw new Error('Page failed');
      await fn(page);
    } finally { await context.close(); }
  };
  await visit(async page => {
    if (notices) {
      try {
        await notices.map(text => page.getByText(text, { exact: true })).reduce((a, b) => a.or(b)).waitFor({ state: 'visible' });
      } catch {
        throw new Error('Keep the starter sharing notice visible exactly once on the home page.');
      }
    }
    if (action.open) await button(page, action.open).click();
    for (const [i, field] of action.fields.entries()) {
      const value = field.type === 'date' ? '2030-01-01' : field.type === 'number' ? '2' : i ? 'Example' : marker;
      await page.getByLabel(field.label, { exact: true }).fill(value);
    }
    await write(page, button(page, action.submit), true);
  });
  await visit(async page => {
    await row(page).waitFor();
    if (action.transition) {
      if (await row(page).getByText(action.result, { exact: true }).isVisible()) throw new Error('Already complete');
      await write(page, button(row(page), action.transition), false);
    }
  });
  if (action.transition) await visit(page => row(page).getByText(action.result, { exact: true }).waitFor());
}

async function check(dir, action, notices) {
  const maintenance = new URL(process.env.INLOOP_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres');
  maintenance.pathname = '/postgres';
  const env = { ...process.env, INLOOP_DATABASE_URL: maintenance.href };
  execFileSync('social-vibecoding', ['app', 'test'], { cwd: dir, env, timeout: 60000, stdio: 'inherit' });
  const { chromium } = require('/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright');
  const { spawn } = require('node:child_process');
  const host = spawn('social-vibecoding', ['app', 'dev', '--temporary', '--port', '0', '--role', 'member'], {
    cwd: dir, env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let browser;
  try {
    const url = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Host timed out')), 30000);
      host.once('error', reject);
      host.once('exit', () => { clearTimeout(timeout); reject(new Error('Host stopped')); });
      let output = '';
      host.stdout.on('data', chunk => {
        output = (output + chunk).slice(-4096);
        const m = output.match(/^Serving .* at (http:\/\/(?:localhost|127\.0\.0\.1):\d+)\/?\r?$/m);
        if (m) { clearTimeout(timeout); resolve(m[1]); }
      });
    });
    browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--no-sandbox'] });
    await exercise(browser, url, action, notices);
  } finally {
    host.kill('SIGTERM');
    if (browser) await browser.close();
  }
}

async function nominate({ branch, receipt, action, notices }, validate = check) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 15000 }).trim();
  if (fs.existsSync(receipt)) return;
  if (git('branch', '--show-current') !== branch) throw new Error('Wrong build branch');
  const tree = git('write-tree');
  if (tree === git('rev-parse', 'HEAD^{tree}')) throw new Error('Stage the main action files first');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'first-action-'));
  try {
    git('checkout-index', '--all', '--prefix=' + dir + '/');
    await validate(dir, action, notices);
    if (git('write-tree') !== tree || git('branch', '--show-current') !== branch) throw new Error('Staged files changed');
    git('commit', '-m', 'Implement the first working action');
    const sha = git('rev-parse', 'HEAD');
    if (git('rev-parse', sha + '^{tree}') !== tree) throw new Error('Commit changed');
    // The runner must still collect new files at the end of this turn.
    git('update-ref', 'refs/usernode/first-action', sha);
    fs.writeFileSync(receipt, sha, { flag: 'wx' });
    // Give the observer a chance to read the candidate before the turn
    // finishes. Never wait for the push or depend on an observer surviving.
    for (let i = 0; i < 12 && !fs.existsSync(receipt + '.seen'); i++) {
      await require('node:timers/promises').setTimeout(250);
    }
    console.log('Main action passed. Continue with the rest of the plan and stage any new files.');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { nominate, exercise };
