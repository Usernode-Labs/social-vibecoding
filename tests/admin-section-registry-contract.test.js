'use strict';

// Every admin console section is registered everywhere the console reads.
//
// One test over the console's own SECTIONS registry
// (frontend/src/features/admin/admin-console.js) instead of a copy of the same
// test in each section's file. For EVERY section it holds:
//
//   - SECTIONS has its { key, label, group } entry (that is the menu);
//   - SECTION_MODULES names the module _renderSection dispatches to;
//   - NAV_ICONS has its `<svg class="w-5 h-5 shrink-0"` icon;
//   - a file under frontend/src/features/admin/ publishes that module on
//     window, and the lazily imported barrel
//     (frontend/src/features/admin/sections.ts) imports that file;
//   - that file never reaches for the shell primitives (@/components/ui);
//   - the ownership audit (scripts/audit-react-ownership.mjs) scopes the
//     section's host to its route and visits the route: #admin-section-content
//     for a section of its own, #admin-topo-content for a programme screen
//     admin-topochain.js renders. UNAUDITED lists the sections the audit does
//     not visit yet, and the test fails when one of them starts being visited,
//     so the list cannot outlive its reason.
//
// PINNED carries what the sections' own files used to assert in their copies
// of this test (admin-email-templates-section, admin-homeroom-bot,
// admin-small-changes, admin-test-accounts and welcome-dm), as the union of
// what any of those copies checked: the exact label and group, the module and
// its file, render(host) mounting the React section into the host it is
// handed and destroy() unmounting it, no getElementById of the shared host,
// and nothing that opens a new tab. Each section's own source pins (its
// controls, its routes, its declared check) stay in its own file.
//
// It finds each section's file by listing the directory, so it names the
// directory for scripts/test-changed.js:
// test:changed: when frontend/src/features/admin (every section file is read)
//
// Run with: node --test tests/admin-section-registry-contract.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const ADMIN_DIR = 'frontend/src/features/admin';
const CONSOLE = read('frontend/src/features/admin/admin-console.js');
const BARREL = read('frontend/src/features/admin/sections.ts');
const AUDIT = read('scripts/audit-react-ownership.mjs');
// The routes the audit opens, read apart from OWNED: a section kept in OWNED
// but dropped from ROUTES is scoped and never visited, and must fail.
const AUDIT_ROUTES = AUDIT.slice(AUDIT.indexOf('\nconst ROUTES = ['), AUDIT.indexOf('\n];', AUDIT.indexOf('\nconst ROUTES = [')));


const sectionBlock = CONSOLE.slice(CONSOLE.indexOf('SECTIONS: ['), CONSOLE.indexOf('isOpen()'));
const SECTIONS = [...sectionBlock.matchAll(/\{ key: '([a-z0-9-]+)', label: '([^']+)', group: '([^']+)'[^}]*\}/g)]
  .map((m) => ({ key: m[1], label: m[2], group: m[3], entry: m[0] }));
const modulesStart = CONSOLE.indexOf('SECTION_MODULES: {');
const MODULES = CONSOLE.slice(modulesStart, CONSOLE.indexOf('\n  },', modulesStart));
const iconsStart = CONSOLE.indexOf('NAV_ICONS: Object.freeze({');
const ICONS = CONSOLE.slice(iconsStart, CONSOLE.indexOf('}),', iconsStart));
const ADMIN_FILES = fs.readdirSync(path.join(ROOT, ADMIN_DIR)).filter((f) => /\.(tsx|js)$/.test(f));

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The two sections the ownership audit does not visit yet.
const UNAUDITED = new Set(['storage', 'text-translations']);

// What each section's own copy of this test pinned, merged.
const PINNED = {
  'email-templates': {
    label: 'Email templates', group: 'Content & apps', module: 'AdminEmailTemplates',
    file: 'admin-email-templates.tsx', component: 'EmailTemplatesSection', after: 'mail',
  },
  'homeroom-bot': {
    label: 'Homeroom bot', group: 'Delivery & sign-in', module: 'AdminHomeroomBot',
    file: 'admin-homeroom-bot.tsx', component: 'HomeroomBotSection',
  },
  'small-changes': {
    label: 'Small changes', group: 'Content & apps', module: 'AdminSmallChanges',
    file: 'admin-small-changes.tsx', component: 'SmallChangesSection',
  },
  'test-accounts': {
    label: 'Test accounts', group: 'People', module: 'AdminTestAccounts',
    file: 'admin-test-accounts.tsx', component: 'TestAccountsSection',
  },
  'welcome-dm': {
    label: 'Welcome messages', group: 'People', module: 'AdminWelcomeDm',
    file: 'admin-welcome-dm.tsx', component: 'WelcomeDmSection',
  },
};

function moduleOf(key) {
  const m = MODULES.match(new RegExp(`^\\s*'?${esc(key)}'?: '([A-Za-z]+)',`, 'm'));
  return m && m[1];
}

function fileOf(mod) {
  const publishes = new RegExp(`\\(window as any\\)\\.${mod} = |window\\.${mod} = `);
  return ADMIN_FILES.find((f) => publishes.test(read(`${ADMIN_DIR}/${f}`)));
}

test('every section is registered everywhere the console reads, inside the registry rules', () => {
  assert.ok(SECTIONS.length >= 40, `the registry was read (${SECTIONS.length} sections)`);
  // Every entry of SECTIONS is read, whatever its group is called.
  assert.equal(SECTIONS.length, (sectionBlock.match(/^\s*\{ key: '[a-z0-9-]+', label: /gm) || []).length);
  for (const key of Object.keys(PINNED)) {
    assert.ok(SECTIONS.some((s) => s.key === key), `${key} is a section`);
  }

  for (const { key, label, group, entry } of SECTIONS) {
    const mod = moduleOf(key);
    assert.ok(mod, `${key}: SECTION_MODULES dispatches to a module`);
    assert.match(ICONS, new RegExp(`^\\s*'?${esc(key)}'?: '<svg class="w-5 h-5 shrink-0"`, 'm'), `${key}: it has a nav icon`);
    const file = fileOf(mod);
    assert.ok(file, `${key}: a file publishes ${mod} for _renderModule`);
    assert.ok(BARREL.includes(`import './${file}';`), `${key}: the lazily imported barrel loads ${file}`);
    const src = read(`${ADMIN_DIR}/${file}`);
    assert.ok(!/from '@\/components\/ui\//.test(src) && !/@\/components\/ui/.test(src),
      `${key}: the console never reaches for the shell primitives`);

    const host = mod === 'AdminTopochain' ? '#admin-topo-content' : '#admin-section-content';
    const scoped = AUDIT.includes(`{ sel: '${host}', when: '#admin/${key}' }`);
    const visited = AUDIT_ROUTES.includes(`'#admin/${key}'`);
    if (UNAUDITED.has(key)) {
      assert.ok(!scoped && !visited, `${key} is audited now: take it out of UNAUDITED`);
    } else {
      assert.ok(scoped, `${key}: the ownership audit scopes ${host} to #admin/${key}`);
      assert.ok(visited, `${key}: and the audit visits the route`);
    }

    const pin = PINNED[key];
    if (!pin) continue;
    assert.equal(entry, `{ key: '${key}', label: '${pin.label}', group: '${pin.group}' }`, `${key}: its menu entry`);
    assert.equal(label, pin.label);
    assert.equal(group, pin.group);
    assert.equal(mod, pin.module, `${key}: SECTION_MODULES dispatches to ${pin.module}`);
    assert.match(CONSOLE, new RegExp(`'${esc(key)}': '${pin.module}',`));
    assert.equal(file, pin.file);
    assert.match(src, new RegExp(`\\(window as any\\)\\.${pin.module} = ${pin.module};`), `${key}: it publishes itself`);
    assert.match(src, new RegExp(`render\\(el: Element\\) \\{\\n\\s+host = el;\\n\\s+mountLegacyPortal\\(el, <${pin.component} \\/>\\);`),
      `${key}: render(host) mounts the React section into the host it is handed`);
    assert.match(src, /destroy\(\) \{\n\s+unmountLegacyPortal\(host\);\n\s+host = null;/,
      `${key}: destroy() unmounts it, which drops the section's state`);
    assert.ok(!src.includes("getElementById('admin-section-content')"), `${key}: it uses the host it is given`);
    assert.ok(!/target="_blank"/.test(src), `${key}: nothing in the console opens a new tab`);
    if (pin.after) {
      assert.ok(sectionBlock.indexOf(`key: '${key}'`) > sectionBlock.indexOf(`key: '${pin.after}'`), `${key}: beside ${pin.after}`);
    }
  }
});
