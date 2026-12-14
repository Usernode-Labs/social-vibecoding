'use strict';

// Standalone integration test with the real dev host, table service and Chromium.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const { starterFiles } = require('../../../src/framework2/starter');
const cli = require.resolve('../../../scripts/verify-lending-shelf');

test('replay a committed draft, lost write and broken return', { timeout: 240000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const file of starterFiles()) {
    const dest = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content);
  }
  const source = fs.readFileSync(path.join(__dirname, 'shelf-fixture.tsx'), 'utf8');
  const route = path.join(dir, 'src/routes/index.tsx');
  for (const [fault, step] of [['none', null], ['lost', 'persisted'], ['duplicate', 'removed_from_outstanding']]) {
    await t.test(fault, async () => {
      fs.writeFileSync(route, source.replace("'none'", "'" + fault + "'"));
      git('add', '-f', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-qm', fault);
      const revision = git('rev-parse', 'HEAD');
      fs.writeFileSync(route, 'uncommitted edits must never reach the browser');
      const ready = { kind: 'preview_ready', runId: 1, sessionId: 2, release: 3, revision, at: '2026-12-01T00:00:00.000Z' };
      const report = {
        app: { id: 4 }, firstVersion: { issueNumber: 5, botBuilds: true },
        journey: { id: crypto.randomUUID(), appId: 4, issueNumber: 5, events: [ready] },
      };
      const input = path.join(dir, 'report.json');
      fs.writeFileSync(input, JSON.stringify(report));
      const output = path.join(dir, 'verification.json');
      const child = spawnSync(process.execPath, [cli, input, dir, '2', revision, output], {
        encoding: 'utf8', timeout: 120000,
      });
      fs.unlinkSync(input);
      assert.equal(child.status, step ? 1 : 0, child.stderr);
      const { independentVerification: result } = JSON.parse(fs.readFileSync(output));
      fs.unlinkSync(output);
      assert.equal(result.firstFailedStep, step);
      assert.equal(result.functionalReadyAt, step ? null : ready.at);
      assert.equal(result.revision, revision);
      assert.equal(result.observer, 'scripted_member');
      assert.equal(result.result, step ? 'failed' : 'passed');
      assert.doesNotMatch(JSON.stringify(result), /Test book|Test Reader|127\.0\.0\.1/);
    });
  }
});
