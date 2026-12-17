// The head's cog (1 Dec 2026, a pencil then): a door to one project's
// settings from the first line of the Homeroom bot tab's head, while exactly
// one project is picked. The settings are the hub's own page
// (workshop/hub-settings.tsx), so the cog opens them there.
//
// Run with: node --test tests/settings-pencil.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { message } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const PENCIL = read('frontend/src/features/dev-board/settings-pencil.tsx');
const ROW = read('frontend/src/features/dev-board/actions-row.tsx');
const WORKSHOP = read('frontend/src/features/dev-board/workshop/workshop.tsx');
const LISTS = read('frontend/src/features/ai/lists.tsx');
const CSS = read('public/css/app.css');

test('one catalog entry names the cog, with the project as a named parameter', () => {
  assert.equal(message('project:menu.settings.pencil', { project: 'Homeroom' }), 'Settings for Homeroom');
  assert.match(PENCIL, /const label = t\('project:menu\.settings\.pencil', \{ project: name \|\| app\.name \|\| slug \}\);/);
  assert.match(PENCIL, /aria-label=\{label\}\s+title=\{label\}/);
});

test('it opens the project\'s settings on its hub, and draws no panel of its own', () => {
  const calls = [];
  const { openProjectSettings } = loadTsx('frontend/src/features/dev-board/settings-pencil.tsx');
  const saved = globalThis.window;
  globalThis.window = { location: { hash: '' }, AppView: { _landOnTab: (...args) => calls.push(args) } };
  try {
    openProjectSettings('garden');
    assert.deepEqual(calls, [['garden', 'settings']]);
    assert.equal(globalThis.window.location.hash, '#app/garden/workshop');
  } finally {
    if (saved === undefined) delete globalThis.window; else globalThis.window = saved;
  }
  assert.doesNotMatch(PENCIL, /DevPlusMenu/);
  assert.doesNotMatch(ROW, /\bdirect\b/);
  assert.doesNotMatch(CSS, /dev-ws-pencil-menu|data-plus-direct/);
});


test('it sits on the controls\' line of the bot tab’s head with one project picked, and not on the Workshop’s List', () => {
  // 15 Dec 2026 (request 7809): the Workshop's List no longer draws it;
  // Settings & rules stays on the project hub's ⋯ menu.
  assert.ok(!WORKSHOP.includes('<SettingsPencil'));
  assert.ok(!/import \{ SettingsPencil \}/.test(WORKSHOP));
  // 10 Dec 2026 (one Workshop shell): on the controls' line, a cog (app.css places it).
  const head = LISTS.slice(LISTS.indexOf('<AllProjectsSwitch face={face} />'));
  assert.ok(head.indexOf('{newChat}') < head.indexOf('<SettingsPencil'));
  assert.match(LISTS, /\{onlyPicked \? <SettingsPencil slug=\{onlyPicked\.slug\} name=\{onlyPicked\.name \|\| onlyPicked\.slug\} \/> : null\}/);
});

test('whoever can open Settings & rules from the ⋯ sees it; signed out or read-only, nobody', () => {
  assert.match(PENCIL, /if \(!slug \|\| !win\(\)\?\.App\?\.user \|\| !app \|\| app\.can_collaborate === false\) return null;/);
});


test('a 38px circle with the head’s hairline, the quiet fill under a pointer', () => {
  assert.match(CSS, /width: 38px; height: 38px; min-width: 38px;[^}]*border-radius: 9999px;[^}]*box-shadow: inset 0 0 0 1px var\(--app-sheet-line\)/);
  assert.match(CSS, /html:root \.dev-ws-pencil:hover \{ background-color: var\(--one-quiet\); \}/);
});

test('beside the pencil the switch hugs its content and only shrinks, never stretches', () => {
  // An intrinsic keyword is not allowed inside min(): `min(14rem, max-content)`
  // was dropped, and flex-grow stretched the chip past its ⌄.
  const rule = CSS.match(/\.dev-ws-allbar:has\(> \[data-ws-settings-pencil\]\) > \.dev-ws-switch \{([^}]*)\}/);
  assert.ok(rule, 'the switch has its rule beside the pencil');
  assert.match(rule[1], /flex: 1 1 0; min-width: 72px;/);
  assert.match(rule[1], /max-width: fit-content;/);
  assert.doesNotMatch(rule[1], /min\([^)]*max-content/);
  assert.match(CSS, /\.dev-ws-allbar:has\(> \[data-ws-settings-pencil\]\) > \.dev-ws-switch \.dev-ws-switch-name \{\s*max-width: 12rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/);
});
