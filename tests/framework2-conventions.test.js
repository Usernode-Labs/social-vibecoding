'use strict';

// The conventions an agent reads for an app made on the new framework (app
// framework v2, step 2): src/framework2/conventions.md, handed over by
// services/prompts.js when the app's framework is 2. Every app made before
// it keeps reading exactly what it read: the loaders answer the same text,
// excerpt and sections with no app, with a framework-1 app, and with no
// framework at all.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const prompts = require('../src/services/prompts');
const fw2 = require('../src/framework2/conventions');
const svc = require('../src/services/external-agent-tasks');
const { checkDeclarations } = require('../src/framework2/declarations');

const OLD_RAW = fs.readFileSync(path.join(__dirname, '../src/prompts/app-conventions.md'), 'utf8');
const NEW_RAW = fs.readFileSync(fw2.PATH, 'utf8');

test('an app made before the new framework reads exactly what it read', () => {
  const doc = prompts.getAppConventions();
  assert.equal(doc, OLD_RAW.split('{{PLATFORM_ORIGIN}}').join(require('../src/services/app-identity-env').platformOrigin() || ''));
  for (const app of [undefined, null, {}, { framework: 1 }, { framework: '1' }, { slug: 'x' }]) {
    assert.equal(prompts.getAppConventions(app), doc);
    assert.equal(prompts.getWorkOrderEssentials(app), prompts.getWorkOrderEssentials());
    assert.deepEqual(prompts.getConventionSections(app), prompts.getConventionSections());
    assert.deepEqual(prompts.getConventionSlugs(app), prompts.getConventionSlugs());
    assert.equal(prompts.getConventionSection('stack', app), prompts.getConventionSection('stack'));
  }
  const begin = OLD_RAW.indexOf(prompts.WORK_ORDER_BEGIN) + prompts.WORK_ORDER_BEGIN.length;
  assert.equal(prompts.getWorkOrderEssentials(), OLD_RAW.slice(begin, OLD_RAW.indexOf(prompts.WORK_ORDER_END)).trim()
    .split('{{PLATFORM_ORIGIN}}').join(require('../src/services/app-identity-env').platformOrigin() || ''));
  assert.ok(prompts.getConventionSlugs().includes('stack'));
  assert.ok(!prompts.getConventionSlugs().includes('functions'), 'the new sections stay out of the general index');
});

test('an app made on the new framework reads its own conventions', () => {
  const app = { framework: 2 };
  const doc = prompts.getAppConventions(app);
  assert.equal(doc, NEW_RAW.split('{{PLATFORM_ORIGIN}}').join(require('../src/services/app-identity-env').platformOrigin() || ''));
  assert.doesNotMatch(doc, /\{\{PLATFORM_ORIGIN\}\}/);
  const essentials = prompts.getWorkOrderEssentials(app);
  assert.match(essentials, /^## Essentials/);
  assert.match(essentials, /\*\*No server\.\*\*/);
  assert.doesNotMatch(essentials, /git push/, 'nothing addressed to Homeroom\'s own worker');
  const slugs = prompts.getConventionSlugs(app);
  for (const s of ['essentials', 'project-files', 'tables', 'reading-and-writing-from-the-page', 'functions',
    'dates-numbers-and-text', 'changing-tables-later', 'previews-and-private-tables', 'a-persons-data',
    'working-locally-app-dev-and-app-test', 'what-the-build-refuses-and-why']) {
    assert.ok(slugs.includes(s), `${s} in ${slugs.join(', ')}`);
  }
  assert.equal(new Set(slugs).size, slugs.length, 'slugs are unique');
  // The general sections every app follows answer the same text for both.
  for (const s of fw2.SHARED_SLUGS) {
    assert.ok(slugs.includes(s), `shared ${s}`);
    assert.deepEqual(prompts.getConventionSection(s, app), prompts.getConventionSection(s), s);
  }
  assert.equal(prompts.getConventionSection('stack', app), null, 'the old stack does not apply');
  assert.match(prompts.getConventionSection('functions', app).content, /^## Functions/);
});

test('every slug the new document names for the general rules exists there', () => {
  const named = [...NEW_RAW.slice(NEW_RAW.indexOf('## Platform-wide rules')).matchAll(/`([a-z0-9]+(?:-[a-z0-9]+)+)`/g)].map((m) => m[1]);
  assert.ok(named.length >= 8);
  const general = new Set(prompts.getConventionSlugs());
  for (const s of named) assert.ok(general.has(s), `${s} is a section of app-conventions.md`);
  for (const s of named) assert.ok(fw2.SHARED_SLUGS.includes(s), `${s} is served with the new framework's sections`);
});

test('the document\'s declarations are ones the build accepts', () => {
  const blocks = [...NEW_RAW.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 2);
  for (const b of blocks) {
    const manifest = JSON.parse(`{${b.trim()}}`);
    const tables = manifest.tables || {};
    const functions = manifest.functions || {};
    // The functions' example names tables of the B6 example; give them any.
    const got = checkDeclarations({ tables: { ...tables, shifts: { preset: 'members', columns: {} }, claims: { preset: 'owner', columns: {} } }, functions });
    assert.ok(got.ok, `${b}\n${JSON.stringify(got.errors)}`);
  }
});

test('a work order for a new-framework app carries its conventions and their address', () => {
  const base = {
    appName: 'Todo', appSlug: 'todo', upstreamUrl: 'u', upstreamSlug: 'o/todo', forkUrl: 'f', forkCloneUrl: 'f.git',
    forkRepo: 'todo', forkPageUrl: 'p', forkStatus: 'ready', branch: 'b', baseSha: 's', brief: 'x',
    webPath: 'https://usernode.example/#app/todo', taskId: 1,
  };
  const old = svc.buildWorkOrder({ ...base, platformRules: prompts.getWorkOrderEssentials() });
  assert.equal(svc.buildWorkOrder({ ...base, platformRules: prompts.getWorkOrderEssentials(), framework: 1 }), old);
  assert.match(old, /https:\/\/usernode\.example\/claude\.md if/);
  const order = svc.buildWorkOrder({ ...base, platformRules: prompts.getWorkOrderEssentials({ framework: 2 }), framework: 2 });
  assert.match(order, /https:\/\/usernode\.example\/claude\.md\?framework=2 if/);
  assert.match(order, /PLATFORM RULES\n## Essentials/);
});
