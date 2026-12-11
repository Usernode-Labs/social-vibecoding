// test:changed: when src/workflow/ (tsc type-checks the whole tree; scripts/test-changed.js)
// test:changed: when src/framework2/dev-host/ (the same Node type-stripping contract)
'use strict';

// The workflow foundation is plain TypeScript loaded through Node's type
// stripping (src/workflow/**/*.ts). Nothing compiles it, so this is where
// its types are checked: tsc --noEmit over tsconfig.server.json, which also
// holds the erasable-syntax rules that keep type stripping sufficient.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

test('the workflow and framework v2 dev host type-check under tsconfig.server.json', () => {
  const tsc = require.resolve('typescript/bin/tsc');
  try {
    execFileSync(process.execPath, [tsc, '-p', path.join(ROOT, 'tsconfig.server.json')], { cwd: ROOT, stdio: 'pipe' });
  } catch (err) {
    assert.fail(`tsc reported errors:\n${err.stdout || ''}${err.stderr || ''}`);
  }
});

test('src/workflow modules are ESM loaded by type stripping, with erasable syntax only', () => {
  const config = require(path.join(ROOT, 'tsconfig.server.json'));
  const o = config.compilerOptions;
  assert.equal(o.noEmit, true, 'no generated .js twins');
  assert.equal(o.erasableSyntaxOnly, true);
  assert.equal(o.verbatimModuleSyntax, true);
  assert.equal(o.allowImportingTsExtensions, true);
  assert.equal(require(path.join(ROOT, 'src/workflow/package.json')).type, 'module');
  assert.ok(config.include.includes('src/framework2/dev-host/**/*.ts'));
  assert.equal(require(path.join(ROOT, 'src/framework2/dev-host/package.json')).type, 'module');
  assert.equal(typeof require(path.join(ROOT, 'src/framework2/dev-host/index.ts')).startDevHost, 'function');
  const kernel = require(path.join(ROOT, 'src/workflow/kernel/index.ts'));
  assert.equal(typeof kernel.createRuntime, 'function');
});

// The images run src/workflow/**/*.ts as-is, which needs type stripping on by
// default: Node 22.18+ or 24+. Both floating majors are past that, so every
// Node stage must name one of them (a pinned older line would boot-fail).
test('every Node image stage can strip types', () => {
  const fs = require('node:fs');
  for (const file of ['Dockerfile', 'Dockerfile.kubernetes']) {
    const froms = fs.readFileSync(path.join(ROOT, file), 'utf8').match(/^FROM node:\S+/gm) || [];
    assert.ok(froms.length, `${file} has Node stages`);
    for (const from of froms) {
      const tag = from.slice('FROM node:'.length);
      const [major, minor] = tag.split(/[.-]/).map(Number);
      const ok = major >= 24 || (major === 22 && (Number.isNaN(minor) || minor >= 18));
      assert.ok(ok, `${file}: ${from} cannot run .ts without a build step`);
    }
  }
});

// Platform convention: a variable the platform reads is declared in
// dapp.json's platform_env, or nobody can set it (the flag could never be
// turned on).
test('every WF_* variable config.js reads is declared in platform_env', () => {
  const fs = require('node:fs');
  const read = new Set(fs.readFileSync(path.join(ROOT, 'src/config.js'), 'utf8').match(/process\.env\.WF_\w+/g)
    .map((m) => m.slice('process.env.'.length)));
  assert.ok(!read.has('WF_GOVERNANCE_ENABLED'), 'governance has no flag: its old paths are deleted');
  const declared = new Map(require(path.join(ROOT, 'dapp.json')).platform_env.map((e) => [e.key, e]));
  for (const key of read) {
    const entry = declared.get(key);
    assert.ok(entry, `${key} is declared`);
    assert.ok(!entry.required, `${key} must not block merges`);
  }
  assert.equal(declared.get('WF_GOVERNANCE_ENABLED'), undefined);
  // No machine has a flag: each is the only path for what it decides, and
  // every guard refuses a write from outside its machine.
  for (const gone of ['WF_MERGE_FOLLOWUPS_ENABLED', 'WF_APP_DELIVERY_ENABLED', 'WF_PREVIEWS_ENABLED', 'WF_OWNERSHIP_MODE']) {
    assert.ok(!read.has(gone), `${gone} is not read`);
    assert.equal(declared.get(gone), undefined, `${gone} is not declared`);
  }
});
