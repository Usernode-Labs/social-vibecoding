// The board's "+" menu is shaped like the app chip's menu (#1615).
//
// Two lists of destinations hang off the same header, and they were drawn as
// two different kinds of object: the chip's menu is a leading glyph, `gap-3`,
// `px-5` and a 44px row; the "+" menu was a bare title-over-subtitle block
// with `px-3` and no glyph at all.
//
// One line per row, as the chip's menu has (16 Dec 2026): the second lines
// explained settings, and the settings moved onto the hub
// (workshop/hub-settings.tsx, tests/hub-settings.test.js).
//
// The load-bearing detail is the touch path. `AppView._wirePlusMenu` builds a
// native action sheet from these rows and used to read
// `node.querySelector('span')` for each label — the title only by accident of
// source order. This layout needs a wrapper around the text column, so the
// title is marked `data-plus-title` and the sheet reads that.
//
// Run with: node --test tests/board-plus-menu-rows.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const FRAME = fs.readFileSync(
  path.join(ROOT, 'frontend/src/features/dev-board/actions-row.tsx'), 'utf8');
const APP_VIEW = fs.readFileSync(path.join(ROOT, 'public/js/app-view.js'), 'utf8');
const CHIP_SHEET = fs.readFileSync(
  path.join(ROOT, 'frontend/src/features/app-context/app-context-sheet.tsx'), 'utf8');

test('the row shell borrows the chip menu’s geometry', () => {
  const shell = FRAME.match(/const PLUS_ROW_CLS =[\s\S]*?';/)[0];
  for (const cls of ['flex items-center gap-3', 'px-5', 'min-h-[44px]', 'hover:bg-zinc-50']) {
    assert.ok(shell.includes(cls), `row shell carries ${cls}`);
  }
  // The chip's menu is where those values come from, so they must still be
  // there to have been copied FROM.
  const chipRow = CHIP_SHEET.match(/const ROW = [\s\S]*?';/)[0];
  assert.ok(chipRow.includes('gap-3'));
  assert.ok(chipRow.includes('px-5'));
  assert.ok(chipRow.includes('min-h-[44px]'));
});

test('every action row has a glyph, and every glyph is decoration', () => {
  const menu = FRAME.slice(FRAME.indexOf('id="dev-plus-menu"'));
  const rows = [...menu.matchAll(/<PlusRow\s+data-plus="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rows, ['invite', 'share', 'join', 'add-app', 'issue', 'visitor-view', 'pin-to', 'home-app', 'home-community', 'pin', 'fork', 'settings', 'leave']);
  assert.equal((menu.match(/<PlusRow\b/g) || []).length, rows.length);
  const icons = menu.match(/icon=\{<([A-Za-z]+Icon) className=\{PLUS_ICON_CLS\} aria-hidden="true" \/>\}/g) || [];
  assert.equal(icons.length, rows.length, 'one glyph per row, all aria-hidden');
  // No <button data-plus> survives outside the shared shell — a hand-written
  // row would miss both the glyph column and the title marker.
  assert.doesNotMatch(menu, /<button\s+data-plus=/);
});

test('one line per row: no row of the menu has a second line', () => {
  assert.doesNotMatch(FRAME, /\bsub=|PLUS_SUB_CLS/);
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/locales/en/project.json'), 'utf8'));
  for (const id of ['menu.share.sub', 'menu.suggest.sub', 'menu.visitorView.sub', 'menu.pin.sub', 'menu.remix.sub']) {
    assert.equal(catalog[id], undefined, `${id} went with it`);
  }
  assert.equal(message('project:menu.pinTo'), 'Pin to…');
});


test('the touch action sheet reads the title by name, not by position', () => {
  // The regression this prevents: a glyph or a wrapper arriving before the
  // title would have labelled every sheet row with the wrong text, or ''.
  assert.match(FRAME, /data-plus-title/);
  assert.match(APP_VIEW, /node\.querySelector\('\[data-plus-title\]'\)/);
  // The old positional lookup stays as a fallback, so a row that has not been
  // marked yet still gets a label rather than none.
  const sheet = APP_VIEW.slice(APP_VIEW.indexOf("querySelector('[data-plus-title]')"));
  assert.match(sheet.slice(0, 400), /\|\|\s*node\.querySelector\('span'\)/);
});

test('the touch action sheet carries each row\u2019s glyph, as the desktop menu does (#1930)', () => {
  const fn = APP_VIEW.slice(APP_VIEW.indexOf('  _wirePlusMenu(content) {'));
  const touch = fn.slice(0, fn.indexOf('PlatformUI.actionSheet(') + 3000);
  // Every action row in the frame leads with an icon; the sheet takes it.
  assert.match(FRAME, /icon=\{<[A-Za-z]+Icon className=\{PLUS_ICON_CLS\}/);
  // A clone, because the kit adopts iconEl into the sheet and the original
  // lives in the hidden desktop menu — stripped of its Tailwind sizing, which
  // would otherwise outrank the kit's own row-icon size.
  assert.match(touch, /const glyph = node\.querySelector\('svg'\)\?\.cloneNode\(true\);/);
  assert.match(touch, /if \(glyph\) glyph\.removeAttribute\('class'\);/);
  assert.match(touch, /iconEl: glyph \|\| undefined,/);
});

test('Pin to… opens the three pins under itself, and Settings leaves the menu for the hub', () => {
  const pins = FRAME.slice(FRAME.indexOf('id="dev-plus-pins"'), FRAME.indexOf('data-plus="fork"'));
  for (const row of ['home-app', 'home-community', 'pin']) assert.ok(pins.includes(`data-plus="${row}"`), row);
  assert.match(FRAME, /data-plus="pin-to"\s+group="pins"/);
  assert.match(FRAME, /aria-expanded=\{group \? 'false' : undefined\}/);
  assert.match(APP_VIEW, /showPins\(menu\.getAttribute\('data-plus-view'\) !== 'pins'\);/);
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  assert.match(css, /#dev-plus-menu \.dev-plus-pins \{ display: none; \}/);
  assert.match(css, /#dev-plus-menu\[data-plus-view="pins"\] \.dev-plus-pins \{ display: block;/);
  assert.match(FRAME, /const openSettings = \(\) => \{\s*callAppView\('_closePlusMenu'\);\s*if \(onSettings\) onSettings\(\);/);
  assert.doesNotMatch(FRAME, /dev-plus-settings|data-plus-back/, 'no second menu');
});

// ── See what visitors see (the hand-off of 11 Nov 2026) ──────────────────

test('See what visitors see is a row on a member\'s public project, plain, and opens the visitor\'s page over the hub', () => {
  const menu = FRAME.slice(FRAME.indexOf('id="dev-plus-menu"'));
  const row = menu.slice(menu.indexOf('{visitorView ? ('), menu.indexOf('{hasPins ? ('));
  assert.match(row, /<PlusRow\s+data-plus="visitor-view"\s+icon=\{<EyeIcon className=\{PLUS_ICON_CLS\} aria-hidden="true" \/>\}/);
  assert.doesNotMatch(row, /^\s+lit$/m, 'plain, as every row is (phone review #129)');
  assert.match(row, /onClick=\{act\(\(\) => setVisiting\(true\)\)\}/);
  // The page, portalled like the menu's other sheets.
  assert.match(FRAME, /\{visiting && visitorView \? createPortal\(<VisitorView key=\{visitorView\.slug\} slug=\{visitorView\.slug\} onClose=\{\(\) => setVisiting\(false\)\} \/>, document\.body\) : null\}/);
  // A member's, on a public project: a private one has no page for
  // visitors, and the platform's own is not in the public directory.
  const workshop = fs.readFileSync(path.join(ROOT, 'frontend/src/features/dev-board/workshop/workshop.tsx'), 'utf8');
  assert.match(workshop, /visitorView=\{!actions\.selfHosted && community\?\.is_member && community\.audience === 'open' \? \{ slug \} : null\}/);
  assert.equal(message('project:menu.visitorView.title'), 'See what visitors see');
});

// ── The banner's own acts (Round 2 of the app pages, 15 Dec 2026) ─────────

test('Invite people, Share and a template\'s Join lead the hub\'s menu, each only when the banner hands it one', () => {
  const menu = FRAME.slice(FRAME.indexOf('id="dev-plus-menu"'));
  const at = (name) => menu.indexOf(`data-plus="${name}"`);
  assert.ok(at('invite') > 0 && at('invite') < at('share') && at('share') < at('join') && at('join') < at('issue') && at('issue') < at('visitor-view'));
  for (const [name, icon] of [['invite', 'UserPlusIcon'], ['share', 'ShareIcon'], ['join', 'UserGroupIcon']]) {
    assert.match(menu, new RegExp(`\\{hubActs\\?\\.${name} \\? \\(\\s*<PlusRow\\s+data-plus="${name}"\\s+icon=\\{<${icon} className=\\{PLUS_ICON_CLS\\} aria-hidden="true" \\/>\\}[\\s\\S]{0,120}?onClick=\\{act\\(hubActs\\.${name}\\)\\}`),
      `${name} is drawn only with its act, closes the menu and runs it`);
  }
  assert.match(FRAME, /const act = \(run: \(\) => void\) => \(\) => \{ callAppView\('_closePlusMenu'\); run\(\); \};/);
  const workshop = fs.readFileSync(path.join(ROOT, 'frontend/src/features/dev-board/workshop/workshop.tsx'), 'utf8');
  assert.match(workshop, /menu=\{\(hubActs\) => \(\s*<DevPlusMenu/);
  assert.equal(message('project:menu.invite.title'), 'Invite people');
  assert.equal(message('project:menu.share.title'), 'Share');
  assert.equal(message('project:menu.join.title'), 'Join');
});
