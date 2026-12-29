'use strict';

// Homeroom's own buttons over a change's preview (29 Dec 2026).
//
// The black H tab at an app's own address, and the bell and the H over it on
// a phone, could lie on an app's controls, and no preview showed them: a fix
// for that was only seen once it was live. The preview's header has a disc
// that picks which of them to show (features/staging/homeroom-buttons.tsx).
//
// The bridge's half (drawing the tab in the preview's page when asked) is in
// tests/bridge-platform-mark.test.js.
//
// Run with: node --test tests/staging-homeroom-buttons.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const storeMod = loadTsx('frontend/src/features/staging/staging-store.js');
const bridgeMod = loadTsx('frontend/src/features/staging/staging-bridge.js', { stubs: { './staging-store.js': storeMod } });
const buttons = loadTsx('frontend/src/features/staging/homeroom-buttons.tsx', { stubs: { './staging-store.js': storeMod } });
const html = (s) => s.replace(/'/g, '&#x27;');

test('a preview opens with none of them, and the pick outlives the preview', () => {
  assert.equal(storeMod.stagingStore.get().buttons, 'none');
  storeMod.stagingStore.set({ open: true, buttons: 'link' });
  bridgeMod.stagingBridge.close();
  assert.equal(storeMod.stagingStore.get().buttons, 'link', 'the next version is looked at the same way');
  storeMod.stagingStore.set({ buttons: 'none' });
});

test('the disc says what it is, and what is shown while something is', () => {
  const draw = (pick) => renderToHtml(createElement(buttons.HomeButtonsControl, { pick, hidden: false }));
  const off = draw('none');
  assert.ok(off.includes(`aria-label="${html(message('devchat:staging.buttons.label'))}"`));
  assert.ok(!/data-on/.test(off));
  assert.ok(!off.includes('data-staging-buttons-menu'), 'the menu is drawn only while open');
  const on = draw('link');
  assert.match(on, /data-on=""/);
  assert.ok(on.includes(html(`Homeroom's buttons: ${message('devchat:staging.buttons.link')}`)));
});

test('the header carries the disc, the frame the picture, and Homeroom\'s own previews neither', () => {
  const src = read('frontend/src/features/staging/staging-overlay.tsx');
  assert.match(src, /const buttons = state\.selfHosted \? 'none' : state\.buttons;/);
  assert.match(src, /useHomeButtonsFrame\(buttons === 'link'\);/);
  assert.match(src, /hidden=\{!state\.open \|\| state\.selfHosted \|\| showingShots\}/);
  assert.match(src, /<\/iframe>\s*<HomePhonePill shown=\{buttons === 'phone'\} \/>/);
});

test('nothing of it is in the page until a preview needs it', () => {
  assert.equal(renderToHtml(createElement(buttons.HomeButtonsControl, { pick: 'none', hidden: true })), '');
  assert.equal(renderToHtml(createElement(buttons.HomePhonePill, { shown: false })), '');
  assert.match(renderToHtml(createElement(buttons.HomePhonePill, { shown: true })), /id="staging-home-pill"/);
  assert.doesNotMatch(read('public/index.html'), /staging-buttons-btn|staging-home-pill/, 'every page load would carry it');
});

test('the picture stands where the real pill does, at its size', () => {
  const css = read('public/css/app.css');
  const real = css.slice(css.indexOf('#platform-header#platform-header#platform-header {'));
  assert.match(real, /padding: calc\(var\(--platform-safe-top, 0px\) \+ 8px\) 12px 0 0 !important;/);
  assert.match(real, /#platform-header > \.ms-auto \{\s*gap: 10px;\s*padding: 4px 8px;\s*border-radius: 999px;/);
  const at = css.indexOf('.staging-home-pill {');
  const mine = css.slice(at, css.indexOf('}', at));
  assert.match(mine, /top: 8px;\s*inset-inline-end: 12px;/);
  assert.match(mine, /gap: 10px;\s*padding: 4px 8px;\s*border-radius: 999px;/);
  assert.doesNotMatch(mine, /pointer-events/, 'it takes the taps that land on it, as the real one does');
});

test('the two halves speak the same messages', () => {
  const shell = read('frontend/src/features/staging/homeroom-buttons.tsx');
  const bridge = read('public/usernode-bridge/v1/bridge.js');
  for (const kind of ['get', 'response', 'changed']) {
    assert.match(shell, new RegExp(`__usernode_home_buttons(: | !== )'${kind}'`), `the shell: ${kind}`);
    assert.match(bridge, new RegExp(`__usernode_home_buttons: "${kind}"|kind [!=]== "${kind}"`), `the bridge: ${kind}`);
  }
});
