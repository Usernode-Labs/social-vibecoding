'use strict';

// Tab changes are history steps: Back returns to the tab you were on rather
// than leaving the page, and in-page back controls step back instead of
// stacking a duplicate parent entry.
//
// Run with: node --test tests/tab-history-navigation.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const APP_JS = read('public/js/app.js');
const APP_VIEW_JS = read('public/js/app-view.js');
const ORIGIN = 'https://homeroom.test';

function fakeElement() {
  const classes = new Set();
  const attrs = new Map();
  return {
    classList: {
      add: (...n) => n.forEach((c) => classes.add(c)),
      remove: (...n) => n.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    style: {}, innerHTML: '', textContent: '',
    querySelector: () => null, querySelectorAll: () => [],
    appendChild() {},
    addEventListener() {},
  };
}

function router(start = '/') {
  const location = new URL(start, ORIGIN);
  const entries = [{ url: location.href, state: null }];
  let at = 0;
  let App = null;
  const events = [];
  const calls = { push: 0, replace: 0, back: 0 };
  const move = (i) => {
    at = i;
    location.href = entries[at].url;
    if (App) App._routeFromHash();
  };
  const history = {
    get state() { return entries[at].state; },
    set state(v) { entries[at].state = v; },
    get length() { return entries.length; },
    pushState(state, _t, url) {
      calls.push += 1;
      entries.splice(at + 1);
      entries.push({ url: new URL(url, location.href).href, state: state ?? null });
      at = entries.length - 1;
      location.href = entries[at].url;
    },
    replaceState(state, _t, url) {
      calls.replace += 1;
      entries[at] = { url: new URL(url, location.href).href, state: state ?? null };
      location.href = entries[at].url;
    },
    back() {
      calls.back += 1;
      if (at > 0) move(at - 1);
    },
    forward() {
      if (at < entries.length - 1) move(at + 1);
    },
  };
  const noop = () => undefined;
  const elements = new Map();
  const context = vm.createContext({
    location, history, URL, URLSearchParams, console, setTimeout, clearTimeout,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: {
      title: '',
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, fakeElement());
        return elements.get(id);
      },
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, dispatchEvent() {},
    },
    addEventListener() {},
    dispatchEvent(event) { events.push(event); },
    localStorage: (() => {
      const store = new Map();
      return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
      };
    })(),
    PlatformUI: new Proxy({ transition(fn, o) { fn(); o?.after?.(); } }, { get: (t, k) => (k in t ? t[k] : noop) }),
  });
  context.window = context;
  vm.runInContext(APP_JS, context);
  vm.runInContext(APP_VIEW_JS, context);
  App = context.App;
  const appView = context.AppView;
  context.UsernodeReact = {
    nav: { setScreen() {}, setViewer() {}, park() {} },
    backButton: { set() {} },
    sidePanel: { appPresence() {} },
    workshop: {
      open() {},
      close() {},
      routeSync() { events.push({ routeSync: true, search: location.search }); },
    },
  };
  appView.appData = null;
  appView.close = () => { appView.appData = null; };
  appView.launchRecordFor = (slug) => ({ slug, name: slug, self_hosted: true });
  appView.open = (slug) => { appView.appData = { slug, name: slug }; return Promise.resolve(true); };
  appView.renderDevView = async () => {};
  context.Home = new Proxy({ _apps: [{ slug: 'garden', is_member: true }], _appsLoaded: true }, {
    get: (t, k) => (k in t ? t[k] : noop),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    App, AppView: appView, context, events, calls, entries,
    route: () => `${location.pathname}${location.search}${location.hash}`,
    setLocation(url) {
      location.href = new URL(url, location.href).href;
      entries[at] = { url: location.href, state: entries[at].state };
    },
    back() { history.back(); },
    forward() { history.forward(); },
    settle,
  };
}

test('a project tab choice stamps the old entry and pushes one new entry', () => {
  const r = router('/app/garden/workshop?demo=1');
  r.App.currentApp = 'garden';
  r.App.currentTab = 'dev';
  r.App.currentSubTab = 'forum';
  r.App.restoreFromHash();
  // First tab switch away from the un-addressed hub stamps its tab, then pushes.
  r.App.pushTabHistory('workshop', 'status');
  assert.equal(r.calls.replace, 1, 'the entry being left is stamped with its tab');
  assert.equal(r.calls.push, 1, 'exactly one history entry is added');
  assert.equal(r.route(), '/app/garden/workshop?demo=1&ws=workshop', 'other query params survive');
  assert.ok(r.entries[0].url.endsWith('/app/garden/workshop?demo=1&ws=status'));
  assert.ok(r.entries[1].url.endsWith('/app/garden/workshop?demo=1&ws=workshop'));
  assert.equal(r.AppView._workshopTab(), 'workshop', 'the address is read fresh');
});

test('Back and Forward select the tab the address names without rewriting memory', () => {
  const r = router('/app/garden/workshop?ws=status');
  r.App.currentApp = 'garden';
  r.App.currentTab = 'dev';
  r.App.currentSubTab = 'forum';
  r.App.pushTabHistory('workshop', 'status');
  r.App.pushTabHistory('all', 'workshop');
  r.events.length = 0;
  r.back();
  const back = r.events.find((e) => e.type === 'usernode:workshop-tab');
  assert.equal(back.detail.slug, 'garden');
  assert.equal(back.detail.tab, 'workshop');
  assert.equal(back.detail.route, true, 'route-driven sync never rewrites memory');
  assert.equal(r.AppView._workshopTab(), 'workshop');
  r.back();
  const back2 = r.events.filter((e) => e.type === 'usernode:workshop-tab').at(-1);
  assert.equal(back2.detail.tab, 'status');
  r.forward();
  const fwd = r.events.filter((e) => e.type === 'usernode:workshop-tab').at(-1);
  assert.equal(fwd.detail.tab, 'workshop');
  assert.equal(r.AppView._workshopTab(), 'workshop');
});

test('Communities Needs you pushes ws and Back returns to the list', () => {
  const r = router('/?demo=1#communities');
  r.setLocation('/?demo=1#communities');
  r.entries[0].url = `${ORIGIN}/?demo=1#communities`;
  r.App.restoreFromHash();
  r.App.pushTabHistory('needs', 'status');
  assert.equal(r.route(), '/?demo=1&ws=needs#communities', 'the hash and other params survive');
  assert.equal(r.entries[0].url, `${ORIGIN}/?demo=1&ws=status#communities`);
  r.events.length = 0;
  r.back();
  assert.equal(r.route(), '/?demo=1&ws=status#communities');
  assert.ok(r.events.some((e) => e.routeSync && e.search === '?demo=1&ws=status'), 'route sync applies the address tab');
});

test('a stale ws is cleared when leaving Communities for a project hub', async () => {
  const r = router('/?ws=needs#communities');
  r.entries[0].url = `${ORIGIN}/?ws=needs#communities`;
  r.App.restoreFromHash();
  r.AppView._landOnHub('garden');
  await r.App.navigateToApp('garden', 'dev');
  await r.settle();
  assert.ok(!/[?&]ws=needs(&|#|$)/.test(r.route()), 'Communities\' Needs you tab does not pick the project tab');
  assert.match(r.route(), /\/app\/garden\/workshop\?ws=status$/, 'the hub door opens Hub');
});

test('route aliases and filters replace, never push', () => {
  const r = router('/#challenges');
  r.entries[0].url = `${ORIGIN}/#challenges`;
  r.setLocation('/#challenges');
  r.App.restoreFromHash();
  assert.equal(r.calls.push, 0, 'an alias rewrite never adds a Back entry');
  assert.ok(r.calls.replace >= 1);
  r.App.updateHash({ replace: true });
  assert.equal(r.calls.push, 0, 'a filter/query replacement never pushes');
});

test('in-page back steps back when owned and replaces on a cold entry', () => {
  const owned = router('/app/garden/workshop?ws=all');
  owned.App.currentApp = 'garden';
  owned.App.currentTab = 'dev';
  owned.App.currentSubTab = 'forum';
  owned.entries[0].state = { __unFrom: `${ORIGIN}/app/garden/workshop?ws=workshop` };
  owned.back();
  // back() moved to the parent entry; set up the child again with the marker.
  owned.entries.length = 1;
  owned.entries[0] = { url: `${ORIGIN}/app/garden/workshop?ws=all`, state: { __unFrom: `${ORIGIN}/app/garden/workshop?ws=workshop` } };
  owned.context.location.href = owned.entries[0].url;
  const target = owned.App._tabUrl('workshop');
  assert.equal(owned.App.backToAddress(target), 'back', 'owned entry steps back');
  assert.equal(owned.calls.back, 2);

  const cold = router('/app/garden/workshop?ws=all');
  cold.App.currentApp = 'garden';
  cold.App.currentTab = 'dev';
  cold.App.currentSubTab = 'forum';
  const replaced = cold.App.backToAddress(cold.App._tabUrl('workshop'));
  assert.equal(replaced, 'replace', 'a cold deep link replaces');
  assert.equal(cold.calls.back, 0);
  assert.ok(cold.calls.replace >= 1);
  assert.equal(cold.route(), '/app/garden/workshop?ws=workshop');
});

test('hash-spelled app tab addresses keep demo and token params', () => {
  const r = router('/?demo=1&token=abc&ws=status#app/garden/workshop');
  r.entries[0].url = `${ORIGIN}/?demo=1&token=abc&ws=status#app/garden/workshop`;
  assert.equal(r.App._tabUrl('all'), '/?demo=1&token=abc&ws=all#app/garden/workshop');
  assert.equal(r.App._tabUrl(null), '/?demo=1&token=abc#app/garden/workshop');
});

test('the Communities controller writes history on setTab, syncs routes and backs to the list', () => {
  const { loadTsx } = require('./lib/render-tsx');
  const mod = loadTsx('frontend/src/features/workshop/index.tsx');
  const priorWindow = global.window;
  const priorLocation = global.location;
  const writes = [];
  const backs = [];
  try {
    global.window = { App: { pushTabHistory: (ws, cur) => writes.push([ws, cur]) } };
    global.location = { search: '' };
    mod.workshopStore.set({ tab: 'status' });
    mod.workshopController.setTab('needs');
    assert.deepEqual(writes, [['needs', 'status']], 'a tab choice stamps the old tab and pushes the new');
    assert.equal(mod.workshopStore.get().tab, 'needs');
    mod.workshopController.setTab('needs');
    assert.equal(writes.length, 1, 'choosing the same tab adds no entry');
    global.location = { search: '?demo=1&ws=needs' };
    mod.workshopStore.set({ tab: 'status' });
    mod.workshopController.routeSync();
    assert.equal(mod.workshopStore.get().tab, 'needs', 'route sync applies ws without pushing');
    assert.equal(writes.length, 1);
    global.window = {
      App: {
        _tabUrl: (ws) => `/?ws=${ws}#communities`,
        backToAddress: (target, opts) => {
          backs.push(target);
          if (opts?.after) opts.after();
          return 'replace';
        },
      },
    };
    mod.workshopController.backToStatus();
    assert.deepEqual(backs, ['/?ws=status#communities']);
    assert.equal(mod.workshopStore.get().tab, 'status', 'the back disc returns to the list');
  } finally {
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
    if (priorLocation === undefined) delete global.location; else global.location = priorLocation;
    mod.workshopStore.set({ tab: 'status' });
  }
});
