// #687 — frontend tests for the way in to importing a pull request: a start
// of the Workshop's New chat, offered to whoever may build the open project. Loads the real public/js/app-view.js into a vm context (so
// the tests can't drift from shipped code) for that derivation, and asserts
// the markup against the component source.
//
// The picker dialog this item opens is tests/dialog-import-pr.test.js — see
// the note at the bottom of this file.
//
// Run with: node --test tests/pr-import-menu.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { message } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const VIEW_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'),
  'utf8'
);

// ── shared element stub ──────────────────────────────────────────────────
function makeEl() {
  const el = {
    dataset: {},
    style: {},
    textContent: '',
    className: '',
    disabled: false,
    _html: '',
    _classes: new Set(['hidden']),
    querySelector: () => null,
    querySelectorAll: () => ({ forEach: () => {} }),
    addEventListener: () => {},
    setAttribute: () => {},
    scrollTop: 0,
  };
  el.classList = {
    // Varargs like the real DOM API — _setImportPrBusy adds/removes two
    // classes in one call (#846).
    add: (...cs) => cs.forEach((c) => el._classes.add(c)),
    remove: (...cs) => cs.forEach((c) => el._classes.delete(c)),
    contains: (c) => el._classes.has(c),
    toggle: () => false,
  };
  Object.defineProperty(el, 'innerHTML', {
    get: () => el._html,
    set: (v) => { el._html = v; },
  });
  return el;
}

// ── the menu-item render gate ────────────────────────────────────────────

// Minimal render harness reused from the dev "+" menu tests: capture the
// HTML renderDevView writes into #app-content.
function makeRenderHarness() {
  const content = makeEl();
  const captured = { get html() { return content.innerHTML; } };
  const sandbox = {
    console: { ...console, warn: () => {}, debug: () => {} },
    Date,
    relTime: () => 'just now',
    escapeHtml: (s) => String(s),
    escapeAttr: (s) => String(s),
    resolveDevHost: (u) => u,
    App: { user: { id: 1 }, currentApp: 'x', switchTab: () => {} },
    Kudos: { renderButton: () => '' },
    ConfirmModal: { show: async () => true },
    document: {
      getElementById: (id) => (id === 'app-content' ? content : null),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      createElement: () => makeEl(),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(VIEW_SRC, sandbox);
  return { AppView: sandbox.window.AppView, captured };
}

const BASE_APP = {
  slug: 'x', name: 'X', status: 'running', self_hosted: false,
  collab_visibility: 'public', view_visibility: 'public',
  can_manage: false, can_collaborate: true,
};

// #1084 chunk G: the "+" menu is a React component now
// (frontend/src/features/dev-board/actions-row.tsx), so there is no innerHTML
// string on #app-content to capture. These tests run with no
// frontend/node_modules — the root install never touches that workspace — so
// the markup is asserted against the component source and the GATE is asserted
// against the module that still evaluates it, the same split
// tests/dev-plus-menu.test.js and tests/standings-screen.test.js use.
const FRAME_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'frontend', 'src', 'features', 'dev-board', 'actions-row.tsx'),
  'utf8'
);

test('Import a PR is a start of the Workshop\'s New chat, for whoever may build the open project', () => {
  // 16 Dec 2026: it was a row of the hub's ⋯.
  assert.doesNotMatch(FRAME_SRC, /import-pr/);
  const { canImportPr } = loadTsx('frontend/src/features/messages/new-thread.tsx');
  const saved = globalThis.window;
  try {
    globalThis.window = { AppView: { appData: { slug: 'x', can_collaborate: true } } };
    assert.equal(canImportPr('x'), true);
    assert.equal(canImportPr('y'), false, 'the dialog reads the open project, so no other');
    assert.equal(canImportPr(null), false);
    globalThis.window = { AppView: { appData: { slug: 'x', can_collaborate: false } } };
    assert.equal(canImportPr('x'), false);
  } finally {
    if (saved === undefined) delete globalThis.window; else globalThis.window = saved;
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'frontend/src/features/messages/new-thread.tsx'), 'utf8');
  assert.match(src, /\{canImportPr\(project\) \? \([\s\S]{0,400}?data-bot-new-thread-import-pr=""[\s\S]{0,300}?AppView\?\.openImportPrModal\?\.\(\)/);
  assert.equal(message('messages:newThread.workshop.starts.importPr'), 'Import a PR');
});


test('a viewer who may not collaborate is read-only', () => {
  const { AppView } = makeRenderHarness();
  AppView.appData = { ...BASE_APP, can_collaborate: false };
  assert.equal(AppView.readOnly, true, 'viewer is read-only');
});

// ── the dialog itself ────────────────────────────────────────────────────
//
// openImportPrModal / _loadImportPrCandidates / submitImportPr and their
// error, freeze and navigation behaviour moved into
// frontend/src/features/dialogs/import-pr.tsx in #1078 chunk I, when the
// dialog became a stateful island. They are covered by
// tests/dialog-import-pr.test.js, which is written against that component the
// way the other converted-screen tests are. What stays here is the '+' menu
// entry that OPENS it, which is still the dev board's and the module's.
