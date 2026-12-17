// The one-shot Suggest link (#7881):
//
//   /?do=suggest&path=<inner path, URL-encoded>#app/<slug>
//
// opens the app inside Homeroom, under the header, on that page of its own,
// with the app's menu up so "Suggest an improvement" is the person's next
// tap. It is modelled on `?report=app` (tests/app-footer-links.test.js), and
// it only OPENS things: nothing is sent, filed or captured by the link.
//
// Three files hold it, and this suite runs each:
//   * the router (public/js/app.js `_takeDoLink`, restoreFromHash) reads `do`
//     and `path`, takes both off the address at once, and starts the App tab
//     on the inner path;
//   * the menu's controller (frontend/src/features/app-context/
//     app-context-controller.js `openFromLink`) opens the menu marked
//     `byLink`, for the app in context only;
//   * the menu (app-context-sheet.tsx) does not draw comment mode's picture
//     of the page for a menu a link opened, until the person presses
//     something in it.
// Waiting for the app to be on screen is the launch's own lifecycle, so that
// half is in tests/app-launch.test.js.
//
// Run with: node --test tests/suggest-link.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { legacyScript } = require('./lib/legacy-script');
const { runModules, makeStoreStub } = require('./helpers/bundle-module');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const APP_SRC = read('public/js/app.js');
const APP_VIEW_SRC = read('public/js/app-view.js');
const CONTROLLER = read('frontend/src/features/app-context/app-context-controller.js');
const SHEET = read('frontend/src/features/app-context/app-context-sheet.tsx');

// ── the router ───────────────────────────────────────────────────────────

/**
 * The real public/js/app.js over a fake address bar, as
 * tests/clean-app-paths.test.js loads it. `AppView` records what the router
 * hands it: the inner path as the launch reads it (beginLaunch), and the
 * link it holds for the open.
 */
function loadApp({ pathname = '/', search = '', hash = '', user = { id: 7, username: 'evan' }, authScreens = null } = {}) {
  const origin = 'https://homeroom.test';
  const location = { origin, pathname, search, hash };
  const applyUrl = (value) => {
    const next = new URL(value, `${origin}${location.pathname}${location.search}${location.hash}`);
    location.pathname = next.pathname;
    location.search = next.search;
    location.hash = next.hash;
  };
  Object.defineProperty(location, 'href', {
    get() { return `${origin}${location.pathname}${location.search}${location.hash}`; },
    set(value) { applyUrl(value); },
  });
  const calls = [];
  const history = {
    state: { kept: true },
    pushState(_state, _title, value) { calls.push(['push', value]); applyUrl(value); },
    replaceState(state, _title, value) { calls.push(['replace', value, state]); applyUrl(value); },
  };
  const element = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {}, removeAttribute() {}, appendChild() {},
  };
  const document = {
    visibilityState: 'visible',
    title: '',
    addEventListener() {},
    getElementById() { return element; },
    querySelector() { return null; },
    createElement() { return { ...element }; },
    head: element,
  };
  const AppView = {
    appData: null,
    pendingInnerPath: null,
    _suggestLink: null,
    launchRecordFor() { return null; },
    beginLaunch() { calls.push(['launch', AppView.pendingInnerPath]); return true; },
    open() { calls.push(['open']); return new Promise(() => {}); },
    // What the real close() drops (asserted against the source below).
    close() { AppView.pendingInnerPath = null; AppView._suggestLink = null; },
    _getViewMode() { return 'kanban'; },
  };
  const window = { location, history, addEventListener() {}, AppView };
  if (authScreens) window.AuthScreens = authScreens;
  const context = vm.createContext({
    window, document, location, history, AppView,
    ...(authScreens ? { AuthScreens: authScreens } : {}),
    Home: { load() { calls.push(['home']); } },
    PlatformUI: { transition(fn) { fn(); }, pullToRefresh() {} },
    URL, URLSearchParams, AbortController,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: {}, console, setTimeout, clearTimeout, fetch: async () => ({ ok: false }),
  });
  legacyScript(APP_SRC).runInContext(context);
  const App = window.App;
  App._departingScreen = () => element;
  App._setScreenVisible = () => {};
  App._showOnlyScreen = () => {};
  App._ensureHomeVisible = () => {};
  App.setHeaderTitle = () => {};
  App.ImproveStatus = { setAppOpen() {}, setPendingApp() {} };
  App.user = user;
  const address = () => `${location.pathname}${location.search}${location.hash}`;
  const held = () => (AppView._suggestLink ? { ...AppView._suggestLink } : null);
  return { App, AppView, calls, location, address, held };
}

const launches = (calls) => calls.filter(([kind]) => kind === 'launch').map(([, innerPath]) => innerPath);

test('the link opens the app under the header, on its inner page, and leaves a clean address', () => {
  const r = loadApp({ search: '?do=suggest&path=%2Frecipes%2F12%3Ftab%3Dnotes', hash: '#app/notes-ab12' });
  r.App.restoreFromHash();

  assert.equal(r.address(), '/app/notes-ab12',
    'the ordinary app address: no /full, and neither parameter');
  assert.equal(r.App.chromeless, false, 'Homeroom\'s header stays');
  assert.equal(r.App.currentApp, 'notes-ab12');
  assert.equal(r.App.currentTab, 'app');
  assert.deepEqual(launches(r.calls), ['/recipes/12?tab=notes'],
    'the frame is launched on the inner page, the first time');
  assert.equal(r.AppView.pendingInnerPath, '/recipes/12?tab=notes',
    'and the render that follows the open builds the same address');
  assert.deepEqual(r.held(), { slug: 'notes-ab12', innerPath: '/recipes/12?tab=notes' },
    'the menu is held for that open');
});

test('`do` and `path` come off as they are read, before the route does anything else', () => {
  const r = loadApp({ search: '?token=a%20b&do=suggest&path=%2Fweek%2F3&lang=fr', hash: '#app/notes-ab12' });
  r.App.restoreFromHash();
  const replaces = r.calls.filter(([kind]) => kind === 'replace');
  assert.deepEqual(replaces[0], ['replace', '/?token=a%20b&lang=fr#app/notes-ab12', { kept: true }],
    'first, in place, with the entry\'s own state and every other parameter byte for byte');
  assert.ok(r.calls.indexOf(replaces[0]) < r.calls.findIndex(([kind]) => kind === 'open'),
    'before the app is opened');
  assert.equal(r.address(), '/app/notes-ab12?token=a%20b&lang=fr');
  // A reload, or Back onto this entry, is the plain app.
  const again = loadApp({ pathname: '/app/notes-ab12', search: '?token=a%20b&lang=fr' });
  again.App.restoreFromHash();
  assert.equal(again.held(), null);
  assert.equal(again.AppView.pendingInnerPath, null);
});

test('`do` is an allowlist of one: any other value is taken off and ignored', () => {
  for (const value of ['report', 'vote', 'Suggest', 'suggest%20', '']) {
    const r = loadApp({ search: `?do=${value}&path=%2Fweek%2F3`, hash: '#app/notes-ab12' });
    r.App.restoreFromHash();
    assert.equal(r.address(), '/app/notes-ab12', `do=${value}: both parameters are gone`);
    assert.equal(r.held(), null, `do=${value}: no menu`);
    assert.deepEqual(launches(r.calls), [null], `do=${value}: the app opens at its root, as any app link does`);
    assert.equal(r.AppView.pendingInnerPath, null);
  }
});

test('a path that is not a safe inner path falls back to the app\'s root', () => {
  const bad = [
    'https%3A%2F%2Fevil.example%2F', '%2F%2Fevil.example%2Fx', 'recipes', '%2Fa%20b', '%2Fa%5Cb',
    '%2F%3Cscript%3E', `%2F${'a'.repeat(600)}`, '',
  ];
  for (const value of bad) {
    const r = loadApp({ search: `?do=suggest&path=${value}`, hash: '#app/notes-ab12' });
    r.App.restoreFromHash();
    assert.equal(r.address(), '/app/notes-ab12');
    assert.deepEqual(launches(r.calls), [null], `path=${value.slice(0, 30)}: the root`);
    assert.deepEqual(r.held(), { slug: 'notes-ab12', innerPath: null }, 'the menu still opens');
  }
  // No `path` at all is the root too.
  const none = loadApp({ search: '?do=suggest', hash: '#app/notes-ab12' });
  none.App.restoreFromHash();
  assert.deepEqual(none.held(), { slug: 'notes-ab12', innerPath: null });
  // The validator is the chromeless route's own (#743).
  assert.match(APP_SRC, /return \{ innerPath: App\._validateInnerPath\(params\.get\('path'\) \|\| ''\) \};/);
});

test('the clean form of the address is read the same way', () => {
  const r = loadApp({ pathname: '/app/notes-ab12', search: '?do=suggest&path=%2Fweek%2F3' });
  r.App.restoreFromHash();
  assert.equal(r.address(), '/app/notes-ab12');
  assert.deepEqual(r.held(), { slug: 'notes-ab12', innerPath: '/week/3' });
  assert.deepEqual(launches(r.calls), ['/week/3']);
});

test('an ordinary app address is unchanged: `path` alone starts nothing', () => {
  const plain = loadApp({ search: '?path=%2Fweek%2F3', hash: '#app/notes-ab12' });
  plain.App.restoreFromHash();
  assert.deepEqual(launches(plain.calls), [null], 'the inner path is the chromeless route\'s, as before');
  assert.equal(plain.held(), null);
  assert.equal(plain.address(), '/app/notes-ab12');

  const full = loadApp({ pathname: '/app/notes-ab12/full', search: '?path=%2Fweek%2F3' });
  full.App.restoreFromHash();
  assert.equal(full.App.chromeless, true);
  assert.equal(full.AppView.pendingInnerPath, '/week/3', 'and the chromeless route still honours its own');
  assert.equal(full.address(), '/app/notes-ab12/full?path=%2Fweek%2F3');
  assert.equal(full.held(), null);
});

test('only an app\'s App tab uses the link; every other route still takes it off', () => {
  // The chromeless route: no header there for the menu to hang from.
  const full = loadApp({ search: '?do=suggest&path=%2Fweek%2F3', hash: '#app/notes-ab12/full' });
  full.App.restoreFromHash();
  assert.equal(full.held(), null);
  assert.equal(full.AppView.pendingInnerPath, null);
  assert.doesNotMatch(full.address(), /[?&](?:do|path)=/);

  // …and its clean form, whose own `path` goes with the `do` beside it.
  const fullPath = loadApp({ pathname: '/app/notes-ab12/full', search: '?do=suggest&path=%2Fweek%2F3' });
  fullPath.App.restoreFromHash();
  assert.equal(fullPath.address(), '/app/notes-ab12/full');
  assert.equal(fullPath.held(), null);
  assert.equal(fullPath.AppView.pendingInnerPath, null, 'the app\'s root');

  // The project's Workshop.
  const workshop = loadApp({ search: '?do=suggest&path=%2Fweek%2F3', hash: '#app/notes-ab12/workshop' });
  workshop.App.restoreFromHash();
  assert.equal(workshop.held(), null);
  assert.equal(workshop.AppView.pendingInnerPath, null);
  assert.equal(workshop.address(), '/app/notes-ab12/workshop');

  // Home: nothing to open, and nothing left for a later address write to carry
  // (App._routeSearch keeps the query).
  const home = loadApp({ search: '?do=suggest&path=%2Fweek%2F3&lang=fr' });
  home.App.restoreFromHash();
  assert.equal(home.address(), '/?lang=fr');
  assert.equal(home.held(), null);
  assert.equal(home.App._appUrl('notes-ab12', 'app'), '/app/notes-ab12?lang=fr');
});

test('an app already on screen stays where the person has it', () => {
  const r = loadApp({ search: '?do=suggest&path=%2Fweek%2F3', hash: '#app/notes-ab12' });
  r.App.currentApp = 'notes-ab12';
  r.App.currentTab = 'app';
  r.App.switchTab = () => { r.calls.push(['switch']); };
  r.App.restoreFromHash();
  assert.equal(r.address(), '/app/notes-ab12', 'the parameters still go');
  assert.equal(r.held(), null);
  assert.equal(r.AppView.pendingInnerPath, null, 'no inner path is left for a later render to send its frame to');
  assert.deepEqual(r.calls.filter(([kind]) => kind === 'open' || kind === 'switch'), []);
});

test('opened from another app, the link is held for the app it names', () => {
  const r = loadApp({ search: '?do=suggest&path=%2Fweek%2F3', hash: '#app/notes-ab12' });
  r.App.currentApp = 'other-cd34';
  r.App.currentTab = 'app';
  r.AppView._suggestLink = { slug: 'other-cd34', innerPath: null };
  r.App.restoreFromHash();
  assert.deepEqual(r.held(), { slug: 'notes-ab12', innerPath: '/week/3' },
    'written after navigateToApp, whose close() drops the one for the app being left');
  assert.equal(r.AppView.pendingInnerPath, '/week/3');
});

test('signed out, the link is not read: the normal sign-in comes first', () => {
  const asked = [];
  const r = loadApp({
    search: '?do=suggest&path=%2Fweek%2F3',
    hash: '#app/notes-ab12',
    user: null,
    authScreens: {
      routeFromHash: () => null,
      hideAll() {},
      showSignInFor: (target) => asked.push(target),
    },
  });
  r.App.restoreFromHash();
  assert.deepEqual(asked, ['#app/notes-ab12'], 'the sign-in sheet, for the app');
  assert.equal(r.address(), '/?do=suggest&path=%2Fweek%2F3#app/notes-ab12', 'the address is as it came');
  assert.equal(r.held(), null);
  assert.deepEqual(r.calls, [], 'nothing is opened or rewritten');
  assert.match(APP_SRC, /const doLink = App\.user \? App\._takeDoLink\(\) : null;/);
});

test('the router reads the link once, on every signed-in route, before any route branch', () => {
  const body = APP_SRC.slice(APP_SRC.indexOf('  restoreFromHash() {'), APP_SRC.indexOf('  _takeDoLink() {'));
  const take = body.indexOf('const doLink = App.user ? App._takeDoLink() : null;');
  assert.ok(take > 0);
  assert.equal(body.split('App._takeDoLink()').length - 1, 1, 'one read');
  assert.ok(take < body.indexOf('      if (!hash) {'), 'before Home\'s branch, the first');
  assert.ok(take > body.indexOf('AuthScreens.showSignInFor(App._deepLinkTarget());'), 'after the sign-in gate');
  // The inner path is set for the pass before the stash and the launch read it.
  const use = body.indexOf('if (suggestLink) innerPath = doLink.innerPath;');
  assert.ok(use > 0 && use < body.indexOf("if (typeof AppView !== 'undefined') AppView.pendingInnerPath = innerPath;"));
  assert.match(body, /const suggestLink = !!doLink && tab === 'app' && !fullRoute\s+&& App\.currentApp !== slug && !App\.embeddedPanel;/);
  // close() is what drops a link held for an app that is left.
  const close = APP_VIEW_SRC.slice(APP_VIEW_SRC.indexOf('\n  close() {'), APP_VIEW_SRC.indexOf('  // Iframe tokens are APP-SCOPED'));
  assert.match(close, /AppView\.pendingInnerPath = null;\s+AppView\._suggestLink = null;\s+AppView\._afterAppShown = null;/);
});

// ── the menu's controller ────────────────────────────────────────────────

const { createStandingSheet } = loadTsx('frontend/src/lib/sheet.ts', {
  stubs: {
    react: {},
    './back-stack': { pushDismissible: () => () => {} },
    './open-surfaces': { claimSurface: () => () => {}, isTopSurface: () => true },
  },
  cache: false,
});

/**
 * The REAL controller over the REAL standing sheet and the REAL menu store
 * (so closing resets what it resets), in a vm, as
 * tests/invite-sheet-once.test.js loads it.
 */
function loadMenu({ panel = true, target = 'app', slug = 'notes-ab12' } = {}) {
  const sandbox = {
    console,
    Promise,
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { search: '', href: 'https://homeroom.test/app/notes-ab12' },
    URLSearchParams,
    addEventListener: () => {},
    document: {
      getElementById: (id) => (panel && id === 'apps-switcher-sheet' ? { id } : null),
      addEventListener: () => {},
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // The standing sheet looks its root up in the document it runs against.
  globalThis.document = sandbox.document;

  const { appContextStore } = loadTsx('frontend/src/features/app-context/app-context-store.js');
  const improve = makeStoreStub({ target, slug });
  runModules(sandbox, [['app-context-controller.js', CONTROLLER]], {
    imports: {
      '../../lib/sheet': { createStandingSheet },
      '../improve/improve-store.js': { improveStore: improve },
      './app-context-store.js': { appContextStore },
      './invite-data': { prepareInvite: () => Promise.resolve() },
    },
  });
  const state = () => {
    const { open, view, byLink } = appContextStore.get();
    return { open, view, byLink };
  };
  return { AppContext: sandbox.AppContext, store: appContextStore, improve, state };
}

test('the link opens the menu on its first pane, marked as a link\'s', () => {
  const m = loadMenu();
  assert.equal(m.store.get().byLink, false, 'never, until a link says so');
  m.AppContext.openFromLink('notes-ab12');
  assert.deepEqual(m.state(), { open: true, view: 'menu', byLink: true });
});

test('only for the app the menu is about, and never over a menu the person opened', () => {
  const other = loadMenu({ slug: 'other-cd34' });
  other.AppContext.openFromLink('notes-ab12');
  assert.deepEqual(other.state(), { open: false, view: 'menu', byLink: false }, 'another app is in context by now');

  const platform = loadMenu({ target: 'platform', slug: 'notes-ab12' });
  platform.AppContext.openFromLink('notes-ab12');
  assert.equal(platform.state().open, false, 'Homeroom\'s own row is not an app\'s menu');

  const none = loadMenu();
  none.AppContext.openFromLink('');
  assert.equal(none.state().open, false);

  const theirs = loadMenu();
  theirs.AppContext.open();
  theirs.AppContext.openFromLink('notes-ab12');
  assert.deepEqual(theirs.state(), { open: true, view: 'menu', byLink: false },
    'already up: it stays the person\'s own, and prepares as theirs does');
});

test('the mark is the opening\'s only: a close, or an open the sheet refused, clears it', async () => {
  const m = loadMenu();
  m.AppContext.openFromLink('notes-ab12');
  void m.AppContext.close();
  assert.deepEqual(m.state(), { open: false, view: 'menu', byLink: false });
  m.AppContext.open();
  assert.deepEqual(m.state(), { open: true, view: 'menu', byLink: false },
    'the person\'s own next open is an ordinary one');

  const refused = loadMenu({ panel: false });
  refused.AppContext.openFromLink('notes-ab12');
  assert.deepEqual(refused.state(), { open: false, view: 'menu', byLink: false });
});

// ── the menu: nothing is captured for a link ─────────────────────────────

/**
 * The menu drawn once, with the effect that gets comment mode's picture
 * ready run in render (renderToStaticMarkup runs none), against a counting
 * `prepareComment`. Answers how many times it was asked for, and the press
 * handler the sheet's root carries, if any.
 */
function menuHarness() {
  const frontendRequire = (spec) => require(require.resolve(spec, { paths: [path.join(ROOT, 'frontend')] }));
  const React = frontendRequire('react');
  const runtime = frontendRequire('react/jsx-runtime');
  let prepared = 0;
  let root = null;
  const watch = (make) => (type, props, ...rest) => {
    if (props && props.id === 'apps-switcher-sheet') root = props;
    return make(type, props, ...rest);
  };
  const ui = loadTsx('tests/fixtures/app-context-sheet-api.ts', {
    stubs: {
      react: {
        ...React,
        useEffect(fn) { if (/prepareComment/.test(String(fn))) fn(); },
        useLayoutEffect() {},
      },
      'react/jsx-runtime': { ...runtime, jsx: watch(runtime.jsx), jsxs: watch(runtime.jsxs) },
      '../improve/suggest-shortcut': { prepareComment: () => { prepared += 1; } },
    },
  });
  ui.improveStore.set({ ...ui.improveStore.get(), target: 'app', slug: 'notes-ab12', name: 'Notes' });
  return {
    store: ui.appContextStore,
    draw(patch) {
      ui.appContextStore.set(patch);
      prepared = 0;
      root = null;
      const html = renderToHtml(createElement(ui.AppsSwitcherSheet));
      assert.match(html, /id="improve-row-feedback"/, 'the menu\'s Suggest button is in it');
      return { prepared, press: root && root.onPointerDownCapture };
    },
  };
}

test('a menu the person opens gets the picture ready as it opens, as before', () => {
  const menu = menuHarness();
  const closed = menu.draw({ open: false, byLink: false });
  assert.equal(closed.prepared, 0, 'a closed menu draws nothing');
  const opened = menu.draw({ open: true, byLink: false });
  assert.equal(opened.prepared, 1);
  assert.equal(opened.press, undefined, 'and carries no press handler');
});

test('a menu the link opened gets nothing ready until the person presses something in it', () => {
  const menu = menuHarness();
  const byLink = menu.draw({ open: true, byLink: true });
  assert.equal(byLink.prepared, 0, 'no picture of the page is drawn for the link');
  assert.equal(typeof byLink.press, 'function', 'the sheet waits for the person\'s own press');

  byLink.press();
  assert.equal(menu.store.get().byLink, false, 'the press makes the menu theirs');
  const after = menu.draw({});
  assert.equal(after.prepared, 1, 'and then it is drawn, as for a menu they opened');
  assert.equal(after.press, undefined);
});

test('the menu holds the picture back in one place, and the link reaches the menu through its controller', () => {
  assert.match(SHEET, /useEffect\(\(\) => \{\s*if \(open && !byLink\) prepareComment\(\);\s*\}, \[open, byLink\]\);/);
  assert.match(SHEET, /const ownPress = useCallback\(\(\) => appContextStore\.set\(\{ byLink: false \}\), \[\]\);/);
  assert.match(SHEET, /id="apps-switcher-sheet"[\s\S]{0,400}onPointerDownCapture=\{byLink \? ownPress : undefined\}/);
  assert.equal(SHEET.split('prepareComment()').length - 1, 1, 'the menu asks for the picture nowhere else');
  // The legacy side opens it by name, and writes no node of the sheet's.
  const link = APP_VIEW_SRC.slice(
    APP_VIEW_SRC.indexOf('  _openSuggestFromLink(slug, appData) {'),
    APP_VIEW_SRC.indexOf('  // #5116: the `?report=app` link (see the call in open())'),
  );
  assert.match(link, /window\.AppContext\?\.openFromLink\?\.\(slug\);/);
  assert.doesNotMatch(link, /getElementById|classList|fetch\(|prepare|openComment|openFeedbackModal|giveFeedback/,
    'it opens the menu and does nothing else');
});
