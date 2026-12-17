// The one-shot "Suggest an improvement" link from an app's own address:
// /?do=suggest&path=<inner path>#app/<slug>.
//
// It only OPENS things: the app on the named page, then its menu with Suggest
// focused. Nothing is captured, sent, filed, voted or uploaded until the
// person taps; unknown `do` values, bad paths, demos and viewers who may not
// suggest open the app normally. `do` and `path` are stripped as soon as they
// are read, so a reload or Back does not repeat the link.
//
// Run with: node --test tests/suggest-from-link.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyFile } = require('./lib/legacy-script');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const APP_JS = read('public/js/app.js');
const APP_VIEW = read('public/js/app-view.js');
const CONTROLLER = read('frontend/src/features/app-context/app-context-controller.js');
const STORE = read('frontend/src/features/app-context/app-context-store.js');
const SHEET = read('frontend/src/features/app-context/app-context-sheet.tsx');

// ── app.js: the serializer and the router ───────────────────────────────

function loadApp(initial = {}) {
  const origin = 'https://social-vibecoding.test';
  const location = {
    origin,
    pathname: initial.pathname || '/',
    search: initial.search || '',
    hash: initial.hash || '',
  };
  const calls = [];
  const applyUrl = (value) => {
    const next = new URL(value, `${origin}${location.pathname}${location.search}${location.hash}`);
    location.pathname = next.pathname;
    location.search = next.search;
    location.hash = next.hash;
  };
  const history = {
    state: null,
    pushState(_s, _t, value) { calls.push(['push', value]); applyUrl(value); },
    replaceState(_s, _t, value) { calls.push(['replace', value]); applyUrl(value); },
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
  const AppView = {
    appData: null, pendingInnerPath: null,
    launchRecordFor() { return null; }, beginLaunch() { return true; },
    open() { return new Promise(() => {}); }, close() {},
    _getViewMode() { return 'workshop'; },
  };
  const window = { location, history, addEventListener() {}, AppView };
  const context = vm.createContext({
    window, document, location, history, AppView,
    PlatformUI: { transition(fn) { fn(); }, pullToRefresh() {} },
    URL, URLSearchParams, AbortController,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: {}, console, setTimeout, clearTimeout, fetch: async () => ({ ok: false }),
  });
  legacyFile('public/js/app.js').runInContext(context);
  return { App: window.App, AppView, calls, location };
}

test('_routeSearch keeps path beside do=suggest and drops it otherwise', () => {
  const suggest = loadApp({ search: '?do=suggest&path=%2Frecipes%2F42&demo=1' });
  assert.equal(suggest.App._rootUrl('#app/recipes'),
    '/?do=suggest&path=%2Frecipes%2F42&demo=1#app/recipes',
    'the do/path pair survives the canonical rewrite and sign-in return');
  assert.equal(suggest.App._routeSearch(null), '?do=suggest&path=%2Frecipes%2F42&demo=1');

  const other = loadApp({ search: '?path=%2Finner&demo=1' });
  assert.equal(other.App._routeSearch(null), '?demo=1',
    'a path without do=suggest still belongs to the chromeless route only');

  const unknown = loadApp({ search: '?do=other&path=%2Finner' });
  assert.equal(unknown.App._routeSearch(null), '?do=other',
    'an unknown do value drops path as before (AppView strips do itself)');
});

test('restoreFromHash puts a valid suggest path into pendingInnerPath', () => {
  for (const pathValue of ['%2Frecipes%2F42', '/recipes/42']) {
    const { App, AppView, location } = loadApp({
      search: `?do=suggest&path=${pathValue}`, hash: '#app/recipes',
    });
    App.user = { id: 1 };
    const opened = [];
    App.navigateToApp = (...args) => { opened.push(args); };
    App.restoreFromHash();
    assert.equal(AppView.pendingInnerPath, '/recipes/42');
    assert.deepEqual(opened[0].slice(0, 4), ['recipes', 'app', null, null]);
    assert.equal(location.search, `?do=suggest&path=${pathValue}`,
      'do and path stay on the address until AppView reads and strips them');
  }

  for (const bad of ['//evil.example/x', 'javascript:alert(1)', '/has space', '']) {
    const { App, AppView } = loadApp({
      search: `?do=suggest&path=${encodeURIComponent(bad)}`, hash: '#app/recipes',
    });
    App.user = { id: 1 };
    App.navigateToApp = () => {};
    App.restoreFromHash();
    assert.equal(AppView.pendingInnerPath, null, `${JSON.stringify(bad)} opens the app root`);
  }
});

test('restoreFromHash ignores the suggest path when signed out or chromeless', () => {
  const signedOut = loadApp({ search: '?do=suggest&path=%2Frecipes%2F42', hash: '#app/recipes' });
  signedOut.App.restoreFromHash();
  assert.equal(signedOut.AppView.pendingInnerPath, null);

  const full = loadApp({ search: '?do=suggest&path=%2Frecipes%2F42', hash: '#app/recipes/full' });
  full.App.user = { id: 1 };
  full.App.navigateToApp = () => {};
  full.App.restoreFromHash();
  assert.equal(full.AppView.pendingInnerPath, null, 'the chromeless route ignores the link');
});

// ── app-view.js: reading the link and waiting for the reveal ────────────

function linkMethods() {
  const start = APP_VIEW.indexOf('  _openSuggestFromLink(slug, appData) {');
  const end = APP_VIEW.indexOf('\n  // #816: paint one staging-preview loader state');
  assert.ok(start > 0 && end > start, 'the helpers are in app-view.js');
  return APP_VIEW.slice(start, end);
}

function runLink({
  search = '?do=suggest&path=%2Frecipes%2F42', hash = '#app/bread-bot',
  slug = 'bread-bot', appData, app: appPatch, windowPatch, frame,
} = {}) {
  const opened = [];
  const replaced = [];
  const timers = [];
  const raf = [];
  const location = { pathname: '/', search, hash };
  const history = {
    state: { s: 1 },
    replaceState(state, _title, url) { replaced.push({ state, url }); },
  };
  const App = {
    currentApp: 'bread-bot', currentTab: 'app', chromeless: false, embeddedPanel: false,
    user: { id: 1, hasPlatformAccess: true }, ...appPatch,
  };
  const window = {
    AppContext: { openForSuggest: () => opened.push('openForSuggest') },
    ...windowPatch,
  };
  window.top = windowPatch && 'top' in windowPatch ? windowPatch.top : window;
  const sandbox = {
    URLSearchParams, location, history, window, App,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    requestAnimationFrame: (fn) => { raf.push(fn); return raf.length; },
  };
  vm.createContext(sandbox);
  vm.runInContext(`var AppView = {\n${linkMethods()}\n};`, sandbox);
  sandbox.AppView.appData = appData === undefined
    ? { slug: 'bread-bot', can_collaborate: true } : appData;
  sandbox.AppView._launchId = 7;
  sandbox.AppView._appFrame = () => frame || {
    hasFrame: () => false, slug: () => '', hasCover: () => true,
  };
  const scheduled = sandbox.AppView._openSuggestFromLink(slug, sandbox.AppView.appData);
  return {
    AppView: sandbox.AppView, scheduled, opened, replaced, timers, raf,
    fireReveal() { sandbox.AppView._fireSuggestReveal(); },
    flushRaf() { for (const fn of raf.splice(0)) fn(); },
  };
}

const APP = { slug: 'bread-bot', can_collaborate: true };

test('the link takes do and path off the address and keeps the rest', () => {
  const r = runLink({ search: '?do=suggest&path=%2Frecipes%2F42&lang=fr', appData: APP });
  assert.equal(r.scheduled, true);
  assert.deepEqual(r.replaced, [{ state: { s: 1 }, url: '/?lang=fr#app/bread-bot' }]);
  assert.equal(r.opened.length, 0, 'opening the link sends nothing yet');
  assert.equal(r.timers.length, 0, 'no timer opens the menu');
});

test('an unknown do value is stripped together with path and opens nothing', () => {
  for (const search of ['?do=delete&path=%2Frecipes', '?do=vote&path=%2Frecipes&x=1']) {
    const r = runLink({ search, appData: APP });
    assert.equal(r.scheduled, false);
    assert.equal(r.replaced.length, 1, 'do and path are removed either way');
    assert.doesNotMatch(r.replaced[0].url, /[?&](?:do|path)=/);
    assert.equal(r.opened.length, 0);
  }
  assert.deepEqual(runLink({ search: '?path=%2Frecipes', appData: APP }).replaced, [],
    'a path with no do is left to the chromeless route');
});

test('demos, waitlisted viewers, read-only, suspended, self-hosted and non-App views open nothing', () => {
  const cases = [
    { name: 'demo param', search: '?do=suggest&path=%2F&demo=1', appData: APP },
    { name: 'demo app', appData: { ...APP, demo: true } },
    { name: 'waitlisted', app: { user: { id: 1, hasPlatformAccess: false } }, appData: APP },
    { name: 'signed out', app: { user: null }, appData: APP },
    { name: 'cannot collaborate', appData: { ...APP, can_collaborate: false } },
    { name: 'suspended', appData: { ...APP, moderation_suspended_at: '2026-01-01' } },
    { name: 'self-hosted', appData: { ...APP, self_hosted: true } },
    { name: 'chromeless', app: { chromeless: true }, appData: APP },
    { name: 'non-app tab', app: { currentTab: 'dev' }, appData: APP },
    { name: 'embedded panel', app: { embeddedPanel: true }, appData: APP },
    { name: 'framed', windowPatch: { top: {} }, appData: APP },
    { name: 'another app record', appData: { ...APP, slug: 'other' } },
  ];
  for (const c of cases) {
    const r = runLink(c);
    assert.equal(r.scheduled, false, c.name);
    assert.equal(r.opened.length, 0, c.name);
    assert.equal(r.replaced.length, 1, `${c.name}: the parameters are still taken off`);
  }
});

test('the menu opens only when the app has revealed, for the launch that asked', () => {
  const r = runLink({ appData: APP });
  assert.equal(r.scheduled, true);
  assert.deepEqual(r.opened, [], 'nothing opens before the app reveals');

  r.fireReveal();
  assert.deepEqual(r.opened, ['openForSuggest'], 'the reveal opens the menu once');
  r.fireReveal();
  assert.deepEqual(r.opened, ['openForSuggest'], 'one-shot: a second reveal does nothing');
});

test('a superseded launch or a navigation away drops the pending menu', () => {
  const superseded = runLink({ appData: APP });
  superseded.AppView._launchId += 1;
  superseded.fireReveal();
  assert.deepEqual(superseded.opened, [], 'a newer launch owns the screen');

  const away = runLink({ appData: APP });
  away.AppView.appData = { slug: 'elsewhere' };
  away.fireReveal();
  assert.deepEqual(away.opened, [], 'another app on screen gets no menu');

  const closed = runLink({ appData: APP });
  closed.AppView._teardownLaunch?.();
  // _teardownLaunch is not part of this slice; a generation bump is what it does.
  closed.AppView._launchId += 1;
  closed.fireReveal();
  assert.deepEqual(closed.opened, []);
});

test('a frame already on screen with no cover fires the menu on the next frame', () => {
  const r = runLink({
    appData: APP,
    frame: { hasFrame: () => true, slug: () => 'bread-bot', hasCover: () => false },
  });
  assert.equal(r.scheduled, true);
  assert.deepEqual(r.opened, []);
  r.flushRaf();
  assert.deepEqual(r.opened, ['openForSuggest']);
});

test('source: the reveal rung fires it and every generation bump drops it', () => {
  assert.match(APP_VIEW, /AppView\._openReportFromLink\(slug, appData\);\s*\n\s*\/\/ One-shot "Suggest an improvement"[\s\S]*?AppView\._openSuggestFromLink\(slug, appData\);/);
  assert.match(APP_VIEW, /if \(iframeId === 'app-iframe'\) AppView\._fireSuggestReveal\(\);/);
  assert.match(APP_VIEW, /_failLaunch\(\) \{\s*AppView\._pendingSuggestReveal = null;/);
  assert.match(APP_VIEW, /_teardownLaunch\(\) \{[\s\S]{0,200}_pendingSuggestReveal = null;/);
});

// ── The menu: nothing is prepared until the person taps ──────────────────

test('the store carries fromLink and the controller opens the menu without preparing', () => {
  assert.match(STORE, /\bfromLink: false,/);
  assert.match(CONTROLLER, /openForSuggest\(\) \{\s*appContextStore\.set\(\{ view: 'menu', back: 'menu', fromLink: true \}\);/);
  assert.match(CONTROLLER, /if \(!AppContext\.isOpen\(\)\) \{\s*appContextStore\.set\(\{ fromLink: false \}\);/);
  assert.match(CONTROLLER, /getElementById\('improve-row-feedback'\)/);
  assert.match(CONTROLLER, /if \(wasOpen && !open\) appContextStore\.set\(\{ view: 'menu', back: 'menu', fromLink: false \}\);/);

  assert.match(SHEET, /const \{ open, view, back, fromLink \} = useStoreState\(appContextStore\);/);
  assert.match(SHEET, /useEffect\(\(\) => \{\s*if \(open && !fromLink\) prepareComment\(\);\s*\}, \[open, fromLink\]\);/);
  assert.match(SHEET, /if \(open && !fromLink\) prepareComment\(\);/,
    'the sheet does not draw the page picture when the link opened the menu');
});
