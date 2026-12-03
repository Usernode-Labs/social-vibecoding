'use strict';

// #7399: what a person is shown when something failed. A server's own
// sentence survives; the browser's technical words, status numbers, bare
// codes and web pages become one of two plain lines.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');

// The real runtime needs catalogs and a session; the helper only asks it for
// two ids, so the test gives it exactly those.
const texts = {
  'core:error.unreachable': "Couldn't reach Homeroom. Check your connection and try again.",
  'core:error.generic': 'Something went wrong on our side. Try again in a moment.',
};
const { plainErrorText } = loadTsx('frontend/src/lib/error-text.ts', {
  stubs: { './i18n/runtime': { t: (id) => texts[id] } },
});

test('the browser failing to reach the server says so in plain words', () => {
  assert.equal(plainErrorText(new TypeError('Failed to fetch')), texts['core:error.unreachable']);
  assert.equal(plainErrorText(new Error('Load failed')), texts['core:error.unreachable']);
  assert.equal(plainErrorText(new Error('NetworkError when attempting to fetch')), texts['core:error.unreachable']);
  const abort = new Error('The operation was aborted');
  abort.name = 'AbortError';
  assert.equal(plainErrorText(abort), texts['core:error.unreachable']);
});

test('status numbers, bare codes and web pages are never shown', () => {
  assert.equal(plainErrorText(new Error('HTTP 500')), texts['core:error.generic']);
  assert.equal(plainErrorText(new Error('Request failed (502)')), texts['core:error.generic']);
  assert.equal(plainErrorText(new Error('Upload failed (413)')), texts['core:error.generic']);
  assert.equal(plainErrorText(new Error('not_found')), texts['core:error.generic']);
  assert.equal(plainErrorText(new Error('<!DOCTYPE html><html><body>Bad gateway</body></html>')), texts['core:error.generic']);
  assert.equal(plainErrorText(new SyntaxError('Unexpected token < in JSON')), texts['core:error.generic']);
  assert.equal(plainErrorText(new Error('')), texts['core:error.generic']);
  assert.equal(plainErrorText(null), texts['core:error.generic']);
});

test("a sentence Homeroom's server wrote is shown as written", () => {
  assert.equal(plainErrorText(new Error('Only members can vote on this.')), 'Only members can vote on this.');
});

test('a fallback says what the screen was trying to do', () => {
  assert.equal(plainErrorText(new Error('HTTP 503'), 'Could not save that.'), 'Could not save that.');
  assert.equal(plainErrorText(new TypeError('Failed to fetch'), 'Could not save that.'), texts['core:error.unreachable']);
});

test('PlatformUI.errorText uses the bundle helper, and falls back without it', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public/js/platform-ui.js'), 'utf8');
  const window = {
    PlatformI18n: { t: (id) => texts[id] || id },
    PlatformErrorText: (err, fallback) => plainErrorText(err, fallback),
    unNative: null,
  };
  const sandbox = { window, PlatformI18n: window.PlatformI18n, console, document: {}, navigator: { onLine: true }, globalThis: null };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  const platformUI = window.PlatformUI;
  assert.equal(platformUI.errorText(new Error('HTTP 500')), texts['core:error.generic']);
  assert.equal(platformUI.errorText(null, 'Could not do that.'), 'Could not do that.');

  // The bundle has not loaded: the caller's fallback, else the generic line.
  const bare = { PlatformI18n: { t: (id) => texts[id] || id }, unNative: null };
  const bareSandbox = { window: bare, PlatformI18n: bare.PlatformI18n, console, document: {}, navigator: { onLine: true }, globalThis: null };
  bareSandbox.globalThis = bareSandbox;
  vm.runInNewContext(source, bareSandbox);
  assert.equal(bare.PlatformUI.errorText(new Error('HTTP 500')), texts['core:error.generic']);
  assert.equal(bare.PlatformUI.errorText(new Error('HTTP 500'), 'Could not do that.'), 'Could not do that.');
});

test('the warning block and its legacy markup share one class string', () => {
  const tsx = fs.readFileSync(path.join(ROOT, 'frontend/src/features/apps/load-error.tsx'), 'utf8');
  const legacy = fs.readFileSync(path.join(ROOT, 'public/js/platform-ui.js'), 'utf8');
  const shared = 'apps-load-error flex flex-col items-center gap-2 px-6 py-8 text-center';
  assert.ok(tsx.includes(shared), 'AppsLoadError writes the shared block classes');
  assert.ok(legacy.includes(shared), 'loadErrorHtml writes the same classes');
});
