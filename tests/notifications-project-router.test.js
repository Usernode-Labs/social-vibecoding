'use strict';

// #notifications?app=<slug>: the router passes the slug to the sheet's store
// before presenting it; a malformed slug opens the ordinary sheet.
//
// Run with: node --test tests/notifications-project-router.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyFile } = require('./lib/legacy-script');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

function loadApp(hash) {
  const origin = 'https://social-vibecoding.test';
  const location = { origin, pathname: '/', search: '', hash };
  const applyUrl = (value) => {
    const next = new URL(value, `${origin}${location.pathname}${location.search}${location.hash}`);
    location.pathname = next.pathname;
    location.search = next.search;
    location.hash = next.hash;
  };
  const history = {
    state: null,
    pushState(_s, _t, value) { applyUrl(value); },
    replaceState(_s, _t, value) { applyUrl(value); },
  };
  const element = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {}, removeAttribute() {}, appendChild() {},
  };
  const document = {
    visibilityState: 'visible', title: '', addEventListener() {},
    getElementById() { return element; }, querySelector() { return null; },
    createElement() { return { ...element }; }, head: element,
  };
  const sets = [];
  const notificationsSheetStore = {
    get: () => ({ open: false, project: null }),
    set: (patch) => sets.push(patch),
  };
  const opened = [];
  const window = {
    location, history, addEventListener() {}, notificationsSheetStore,
    NotificationsSheet: { open() { opened.push(true); } },
  };
  const context = vm.createContext({
    window, document, location, history,
    PlatformUI: { transition(fn) { fn(); }, pullToRefresh() {} },
    URL, URLSearchParams, AbortController,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: {}, console, setTimeout, clearTimeout, fetch: async () => ({ ok: false }),
  });
  legacyFile('public/js/app.js').runInContext(context);
  const App = window.App;
  App.user = { id: 5, username: 'alice' };
  App.setChromeless = () => {};
  App.navigateHome = () => {};
  App.updateHash = () => {};
  App._restoreAddressUnderSheet = (present) => { if (present) present(); };
  return { App, sets, opened };
}

test('#notifications?app=<slug> passes the slug to the sheet store', () => {
  const { App, sets, opened } = loadApp('#notifications?app=plant-pal');
  App.restoreFromHash();
  assert.deepEqual(JSON.parse(JSON.stringify(sets)), [{ project: 'plant-pal' }]);
  assert.ok(opened.length >= 1, 'the sheet is presented');
});

test('a malformed app slug opens the ordinary sheet', () => {
  const { App, sets } = loadApp('#notifications?app=Bad_Slug!');
  App.restoreFromHash();
  assert.deepEqual(JSON.parse(JSON.stringify(sets)), [{ project: null }]);
});

test('the bell toggle opens with no project', () => {
  const { App, sets } = loadApp('');
  App.openNotificationsSheet();
  assert.deepEqual(JSON.parse(JSON.stringify(sets)), [{ project: null }]);
});

test('the router source keeps the slug guard', () => {
  assert.match(SRC, /App.openNotificationsSheet\(\{ app: wantedApp && \/\^\[a-z0-9\]\[a-z0-9-\]\{0,62\}\$\/\.test\(wantedApp\) \? wantedApp : null \}\);/);
});
