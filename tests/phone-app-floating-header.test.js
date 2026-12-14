'use strict';

// A phone inside a running app has no top bar: only the bell and the
// Homeroom mark float over the app, in one pill at the top-trailing corner
// (14 Dec 2026).
//
// What this file pins, in public/css/app.css ("ON A PHONE, A RUNNING APP'S
// BAR IS THE BELL AND THE H"):
//   - the state is a phone window AND a project's running app
//     (`#app-view:not(.hidden)[data-app-surface="app"]`), so a project's
//     page, the Workshop and every other phone route keep their bar;
//   - the bar leaves the flow and shrink-wraps into the corner, its own
//     surface, radius and the phone bar's padding gone;
//   - the back/close group, the title and the admin note are hidden — the ✕
//     is hidden by CSS only, so the edge swipe and #back-icon-close still
//     work;
//   - the right group is the one tinted pill, with the brand fill and
//     hairline, and the badge is never clipped;
//   - the app starts under the status bar and its raised top edge goes;
//   - it is EXPERIMENTAL MODE ONLY: every selector also names
//     `html[data-interface-mode="advanced"]`, the existing Settings ›
//     Experimental › Advanced mode device flag, so Basic keeps today's bar.
//
// Run with: node --test tests/phone-app-floating-header.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CSS = fs.readFileSync(path.join(__dirname, '..', 'public/css/app.css'), 'utf8');
const START = '/* ── ON A PHONE, A RUNNING APP\'S BAR IS THE BELL AND THE H';
const RUNNING = 'body:has(#app-view:not(.hidden)[data-app-surface="app"])';

function block() {
  const at = CSS.indexOf(START);
  assert.ok(at > 0, 'the rule is found by its heading');
  return CSS.slice(at);
}

test('it is a phone rule, keyed on the running app and nothing else', () => {
  const b = block();
  assert.ok(b.startsWith(START));
  const media = b.indexOf('@media (max-width: 767.98px) {');
  assert.ok(media > 0, 'it lives under the phone query, so 768px and up are untouched');
  const rules = b.slice(media);
  assert.ok(rules.includes(RUNNING), 'it keys on a mounted app frame');
  assert.doesNotMatch(rules, /data-app-surface="platform"/,
    'a project page or the Workshop the platform draws keeps its bar');
  // The phone top-bar block is above it, so equal weight goes this way; the
  // doubled id covers the rules that out-weigh one id (some !important).
  assert.ok(CSS.indexOf('THE TOP BAR, ONE STYLE ON EVERY PAGE') < CSS.indexOf(START));
  assert.ok(rules.includes('#platform-header#platform-header#platform-header'),
    'the bar rules and the tint are out-weighted, not left to source order');
});

test('it is Experimental mode only, and Basic keeps today\'s bar', () => {
  const b = block();
  const media = b.slice(b.indexOf('@media (max-width: 767.98px) {'), b.indexOf('/* ══ THE WORKSHOP'));
  // Every selector the block declares is gated on the device flag Settings ›
  // Experimental › Advanced mode writes. A rule that lost it would restyle a
  // phone on Basic, where the bar and its ✕ must be exactly as they are.
  const selectors = media.split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('html:root'));
  assert.ok(selectors.length >= 8, 'the block states its rules');
  for (const selector of selectors) {
    assert.ok(selector.includes('[data-interface-mode="advanced"]'),
      `gated on Advanced mode: ${selector}`);
  }
  // The same flag the Settings switch and head.html already use; no second
  // experimental setting is introduced.
  assert.match(media, /\[data-interface-mode="advanced"\][^\n]*#header-title/,
    'the flag gates the hidden title with the rest');
  assert.doesNotMatch(media, /data-experimental|homeroom:experimental/,
    'no new experimental flag is invented');
});

test('the bar leaves the flow and shrink-wraps into the corner', () => {
  const b = block();
  const head = b.slice(b.indexOf(`#platform-header#platform-header#platform-header {`));
  const body = head.slice(0, head.indexOf('}'));
  for (const decl of [
    'position: fixed;',
    'inset-inline-start: auto;',
    'inset-inline-end: 0;',
    'width: auto;',
    'min-height: 0;',
    'padding: calc(var(--platform-safe-top, 0px) + 8px) 12px 0 0 !important;',
    'border-radius: 0;',
    'background: transparent;',
    'box-shadow: none;',
    'clip-path: none;',
  ]) assert.ok(body.includes(decl), decl);
  // The notification badge hangs above the pill by design; a clip would
  // decapitate it (tests/header-height-parity.test.js bans one for the same
  // reason).
  assert.doesNotMatch(body, /overflow\s*:\s*hidden/);
});

test('what is left of the bar is one tinted pill with the bell and the H', () => {
  const b = block();
  const at = b.indexOf('#platform-header > .ms-auto');
  assert.ok(at > 0, 'the right group is the pill');
  const body = b.slice(at, b.indexOf('}', at));
  for (const decl of [
    'gap: 10px;',
    'padding: 4px 8px;',
    'border-radius: 999px;',
    'background: var(--brand-tint);',
    'inset 0 0 0 1px var(--brand-line)',
  ]) assert.ok(body.includes(decl), decl);
  // A tinted bar re-inks the brand tokens white; the pill is over the app,
  // so it re-points them at ONE set of tokens that follows the look (review
  // round 1: the pill must follow the dark theme, not stay light lavender).
  for (const decl of [
    '--brand-ink: var(--pill-brand-ink);',
    '--brand-tint: var(--pill-brand-tint);',
    '--brand-line: var(--pill-brand-line);',
  ]) assert.ok(body.includes(decl), decl);
  // The light pair is the theme's own, stated once on the bar (never on
  // <html>: the shell's theme stays its own, tests/app-tone.test.js).
  assert.match(b, /#platform-header \{\s*--pill-brand-ink: #37477b;\s*--pill-brand-tint: #e4e9f7;\s*--pill-brand-line: #c9d2f2;/,
    'the light pair');
  // The dark theme and a dark app under the light shell share the dark pair.
  assert.match(b, /html:root\.dark\[data-interface-mode="advanced"\][^{]*#platform-header,\s*html:root\[data-app-tone="dark"\]:not\(\.dark\)\[data-interface-mode="advanced"\][^{]*\{[^}]*--pill-brand-tint: #262b45;/,
    'the dark theme and a dark app');
  assert.match(b, /html:root\.dark\[data-app-tone="light"\]\[data-interface-mode="advanced"\][^{]*\{[^}]*--pill-brand-tint: #e4e9f7;/,
    'a light app under the dark shell stays light');
});

test('the bar\'s own controls go, but the swipe back and its ids stay', () => {
  const b = block();
  const at = b.indexOf('#platform-header .platform-header-left,');
  assert.ok(at > 0, 'the left group is named');
  const hide = b.slice(at, b.indexOf('}', at) + 1);
  for (const id of ['.platform-header-left', '#header-title', '.admin-header-note']) {
    assert.ok(hide.includes(id), `${id} is hidden by CSS only`);
  }
  assert.match(hide, /display: none;/, 'and hidden, not unmounted');
  // #back-btn keeps its mode: the CSS hides the group, so the native swipe
  // (useNativeBackNavigation, which reads the store) and dapp.json's
  // #back-icon-close selectors are untouched.
  assert.doesNotMatch(b, /#platform-header #back-btn\s*\{[^}]*display:\s*none/);
});

test('the app runs under the status bar, without the sheet\'s raised top edge', () => {
  const b = block();
  const view = b.slice(b.indexOf(`#app-view {`), b.indexOf('}', b.indexOf(`#app-view {`)));
  assert.match(view, /padding-top: var\(--platform-safe-top, 0px\);/);
  const frame = b.slice(b.indexOf('#app-frame-host {'), b.indexOf('}', b.indexOf('#app-frame-host {')));
  for (const decl of ['border-top: 0;', 'border-radius: 0;', 'box-shadow: none;']) {
    assert.ok(frame.includes(decl), decl);
  }
});
