'use strict';

// Back and Forward walk the tabs, sections and sub-pages opened in Homeroom:
// a project page's tabs and Communities' Needs you page keep their address
// and carry their tab in history.state; hash-routed tabs push on a user
// change and replace on arrival; in-page back controls consume a matching
// previous entry instead of stacking a duplicate.
//
// Run with: node --test tests/back-navigation-pages.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function cloneState(state) {
  return state && typeof state === 'object' ? JSON.parse(JSON.stringify(state)) : state;
}

/** A browser history stack with push/replace/back/forward and popstate. */
function makeHistory(entries = ['https://homeroom.test/']) {
  const items = entries.map((url) => ({ url: String(url), state: null }));
  let at = items.length - 1;
  const listeners = [];
  const location = {
    origin: 'https://homeroom.test',
    get href() { return items[at].url; },
    get hash() {
      try { return new URL(items[at].url).hash; } catch { return ''; }
    },
    get search() {
      try { return new URL(items[at].url).search; } catch { return ''; }
    },
    get pathname() {
      try { return new URL(items[at].url).pathname; } catch { return '/'; }
    },
    set hash(value) {
      const url = new URL(items[at].url);
      const raw = String(value || '');
      url.hash = raw.startsWith('#') ? raw.slice(1) : raw;
      items[at].url = url.href;
    },
    set search(value) {
      const url = new URL(items[at].url);
      url.search = String(value || '');
      items[at].url = url.href;
    },
  };
  const go = (index) => {
    if (index < 0 || index >= items.length || index === at) return;
    at = index;
    for (const listener of [...listeners]) listener({ type: 'popstate', state: cloneState(items[at].state) });
  };
  const history = {
    get state() { return cloneState(items[at].state); },
    get length() { return items.length; },
    pushState(state, _title, url) {
      const target = url == null ? items[at].url : new URL(String(url), items[at].url).href;
      items.splice(at + 1);
      items.push({ url: target, state: cloneState(state) });
      at = items.length - 1;
    },
    replaceState(state, _title, url) {
      const target = url == null ? items[at].url : new URL(String(url), items[at].url).href;
      items[at] = { url: target, state: cloneState(state) };
    },
    back() { go(at - 1); },
    forward() { go(at + 1); },
    go(delta) { go(at + delta); },
  };
  const win = {
    history,
    location,
    addEventListener(type, fn) { if (type === 'popstate') listeners.push(fn); },
    removeEventListener(type, fn) {
      if (type !== 'popstate') return;
      const i = listeners.indexOf(fn);
      if (i !== -1) listeners.splice(i, 1);
    },
    dispatchEvent(event) {
      if (event && event.type === 'popstate') {
        for (const listener of [...listeners]) listener(event);
      }
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  win.window = win;
  return { win, history, location, entries: items, index: () => at, listeners: () => listeners.length };
}

function withGlobals(overrides, fn) {
  const prior = new Map();
  for (const key of Object.keys(overrides)) {
    prior.set(key, Object.prototype.hasOwnProperty.call(globalThis, key) ? globalThis[key] : undefined);
    globalThis[key] = overrides[key];
  }
  try { return fn(); } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
}

test('the same-URL page-history record keeps the back-stack markers and leaves the address alone', () => {
  const stack = makeHistory(['https://homeroom.test/#app/garden/workshop']);
  const mod = withGlobals({ window: stack.win, location: stack.location }, () => (
    loadTsx('frontend/src/lib/page-history.ts')
  ));
  assert.equal(mod.PAGE_HISTORY_KEY, '__unPage');

  // A dialog record written before the tab change must survive the tab push.
  stack.history.replaceState({ __unDismissDepth: 2, __unDismissId: 'dialog-1' }, '');
  withGlobals({ window: stack.win, location: stack.location }, () => {
    mod.replacePageHistory({ screen: 'project', slug: 'garden', tab: 'status', from: null });
  });
  assert.equal(stack.location.href, 'https://homeroom.test/#app/garden/workshop');
  assert.deepEqual(stack.history.state.__unPage, {
    screen: 'project', slug: 'garden', tab: 'status', from: null,
  });
  assert.equal(stack.history.state.__unDismissDepth, 2);
  assert.equal(stack.history.state.__unDismissId, 'dialog-1');

  const before = stack.location.href;
  const seen = [];
  withGlobals({ window: stack.win, location: stack.location }, () => {
    mod.pushPageHistory({ screen: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
    const off = mod.subscribePageHistory((record) => seen.push(record));
    assert.equal(stack.history.length, 2, 'the tab change added one entry');
    assert.equal(stack.location.href, before, 'at the same address');
    assert.deepEqual(mod.readPageHistory(), {
      screen: 'project', slug: 'garden', tab: 'workshop', from: 'status',
    });
    stack.history.back();
    stack.history.forward();
    off();
    stack.history.back();
  });
  assert.equal(seen.length, 2, 'popstate reaches the subscriber; unsubscribed after off()');
  assert.equal(seen[0].tab, 'status');
  assert.equal(seen[1].tab, 'workshop');
});

test('the __unPage key matches in page-history.ts and the classic app-view.js', () => {
  assert.match(read('frontend/src/lib/page-history.ts'), /PAGE_HISTORY_KEY = '__unPage'/);
  assert.match(read('public/js/app-view.js'), /state\.__unPage/);
});

test('the project example: Hub -> Workshop -> Back shows Hub, not Home', () => {
  // Home is the entry below the project page. Entering the project pushes it
  // and stamps its entry as the Hub tab; pressing Workshop pushes a same-URL
  // entry carrying the new tab.
  const stack = makeHistory(['https://homeroom.test/']);
  const pageHistory = withGlobals({ window: stack.win, location: stack.location }, () => (
    loadTsx('frontend/src/lib/page-history.ts')
  ));

  // Enter the project page (the route itself pushed a new entry).
  stack.history.pushState(null, '', 'https://homeroom.test/#app/garden/workshop');
  const AppView = require('../public/js/app-view.js');
  AppView.appData = { slug: 'garden' };
  withGlobals({ window: stack.win, location: stack.location, App: { currentApp: 'garden' } }, () => {
    pageHistory.replacePageHistory({ screen: 'project', slug: 'garden', tab: 'status', from: null });
    assert.equal(AppView._workshopTab(), 'status', 'the project opens on Hub');

    // Pressing Workshop on the project band.
    pageHistory.pushPageHistory({ screen: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
    assert.equal(AppView._workshopTab(), 'workshop');
    assert.equal(stack.location.hash, '#app/garden/workshop', 'the address is unchanged');

    // Browser Back.
    stack.history.back();
    assert.equal(stack.location.hash, '#app/garden/workshop', 'still on the project page');
    assert.notEqual(stack.location.pathname + stack.location.hash, '/', 'not Home');
    assert.equal(pageHistory.readPageHistory().tab, 'status');
    assert.equal(AppView._workshopTab(), 'status', 'Hub is the tab shown again');
  });

  // And the project component pushes the same record and restores it.
  const workshop = read('frontend/src/features/dev-board/workshop/workshop.tsx');
  assert.match(workshop, /pushPageHistory\(\{ screen: 'project', slug: v\.slug \|\| null, tab: next, from: tab \}\);/);
  assert.match(workshop, /subscribePageHistory\(\(record\) => \{[\s\S]{0,300}?setTab\(next\);/);
});

test('Communities Needs you: pressing Back returns to the list, not Home', async () => {
  const stack = makeHistory(['https://homeroom.test/#communities']);
  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;
  const originalHistory = globalThis.history;
  const originalFetch = globalThis.fetch;
  const answers = new Map([
    ['/api/apps', { ok: true, json: async () => ({ apps: [] }) }],
    ['/api/workshop/counts', { ok: true, json: async () => ({ counts: {} }) }],
    ['/api/workshop/needs-feed', { ok: true, json: async () => ({ items: [], max: 60 }) }],
  ]);
  globalThis.window = stack.win;
  globalThis.location = stack.location;
  globalThis.history = stack.history;
  globalThis.fetch = async (url) => answers.get(String(url)) || { ok: false, json: async () => ({}) };
  try {
    const mod = loadTsx('frontend/src/features/workshop/index.tsx');
    const { workshopController: c, workshopStore: store } = mod;
    await c.open();
    assert.equal(store.get().tab, 'status');
    assert.equal(stack.location.hash, '#communities');

    c.setTab('needs');
    assert.equal(store.get().tab, 'needs');
    assert.equal(stack.history.length, 2, 'opening Needs you adds a history step');
    assert.equal(stack.location.hash, '#communities', 'at the same address');
    assert.deepEqual(stack.history.state.__unPage, {
      screen: 'communities', slug: null, tab: 'needs', from: 'status',
    });

    c.backToStatus();
    assert.equal(stack.history.length, 2, 'consumes the entry instead of pushing another');
    assert.equal(stack.index(), 0, 'the previous entry is the list');
    assert.equal(store.get().tab, 'status', 'the list is showing again');
    assert.equal(stack.location.hash, '#communities');
    assert.notEqual(stack.location.pathname + stack.location.hash, '/', 'not Home');
  } finally {
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    if (originalLocation === undefined) delete globalThis.location; else globalThis.location = originalLocation;
    if (originalHistory === undefined) delete globalThis.history; else globalThis.history = originalHistory;
    globalThis.fetch = originalFetch;
  }
});

test('a cold Communities Needs you link replaces its own entry with the list on Back', async () => {
  const stack = makeHistory(['https://homeroom.test/?ws=needs#communities']);
  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;
  const originalHistory = globalThis.history;
  const originalFetch = globalThis.fetch;
  const answers = new Map([
    ['/api/apps?demo=0', { ok: true, json: async () => ({ apps: [] }) }],
    ['/api/apps', { ok: true, json: async () => ({ apps: [] }) }],
    ['/api/workshop/counts', { ok: true, json: async () => ({ counts: {} }) }],
    ['/api/workshop/needs-feed', { ok: true, json: async () => ({ items: [], max: 60 }) }],
  ]);
  globalThis.window = stack.win;
  globalThis.location = stack.location;
  globalThis.history = stack.history;
  globalThis.fetch = async (url) => answers.get(String(url)) || { ok: false, json: async () => ({}) };
  try {
    const mod = loadTsx('frontend/src/features/workshop/index.tsx');
    const { workshopController: c, workshopStore: store } = mod;
    await c.open();
    assert.equal(store.get().tab, 'needs', 'the deep link still opens Needs you');
    assert.deepEqual(stack.history.state.__unPage, {
      screen: 'communities', slug: null, tab: 'needs', from: null,
    });
    c.backToStatus();
    assert.equal(stack.history.length, 1, 'no duplicate entry was stacked');
    assert.equal(store.get().tab, 'status');
    assert.deepEqual(stack.history.state.__unPage, {
      screen: 'communities', slug: null, tab: 'status', from: null,
    });
  } finally {
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    if (originalLocation === undefined) delete globalThis.location; else globalThis.location = originalLocation;
    if (originalHistory === undefined) delete globalThis.history; else globalThis.history = originalHistory;
    globalThis.fetch = originalFetch;
  }
});

test('Leaderboard pushes on user tab changes, replaces on arrival, and display toggles add no entry', () => {
  const calls = { push: [], replace: [] };
  const location = { hash: '#leaderboard/challenges' };
  const history = {
    pushState(_s, _t, url) { calls.push.push(url); location.hash = String(url); },
    replaceState(_s, _t, url) { calls.replace.push(url); location.hash = String(url); },
  };
  const el = () => ({ classList: { toggle() {}, contains: () => false } });
  const ctx = {
    App: { setHeaderTitle() {} },
    TopochainChallenges: { open() {}, close() {} },
    TopochainLeaderboard: { open() {}, close() {} },
    TopochainEventContext: { open() {}, close() {} },
    LeaderboardHistory: { open() {}, close() {} },
    location,
    history,
    document: { getElementById: el },
    console,
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  const code = read('frontend/src/features/leaderboard/leaderboard.js').replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = Leaderboard;`, ctx);
  const lb = ctx.__lb;
  lb._open = true;

  lb._setSection('seasons', { push: true });
  assert.equal(calls.push.length, 1, 'a user section tap pushes');
  assert.equal(calls.replace.length, 0);
  assert.equal(location.hash, '#leaderboard/seasons');

  // Route arrival (no push option) replaces, including alias/canonical healing.
  lb._setSection('topochain');
  assert.equal(calls.push.length, 1);
  assert.equal(calls.replace.length, 1);
  assert.equal(location.hash, '#leaderboard/topochain');

  lb._setSub('prs', { push: true });
  assert.equal(calls.push.length, 2, 'a Kudos sub-tab tap pushes');
  lb._setSub('users');
  assert.equal(calls.replace.length, 2, 'arrival replaces');
  lb.openProfile('dana', { push: true });
  assert.equal(calls.push.length, 3, 'opening a profile pushes when asked');
  assert.equal(location.hash, '#leaderboard/users/dana');

  const pushesBefore = calls.push.length;
  const replacesBefore = calls.replace.length;
  lb._setWindow('week');
  lb._toggleHistoryFilter('kudos');
  assert.equal(calls.push.length, pushesBefore, 'display preferences add no history');
  assert.equal(calls.replace.length, replacesBefore, 'and rewrite no address');
});

test('Settings and Admin push on desktop sidebar clicks and replace on arrival', () => {
  const settings = read('frontend/src/features/settings/settings.js');
  const admin = read('frontend/src/features/admin/admin-console.js');
  const topo = read('frontend/src/features/admin/admin-topochain.js');
  assert.match(settings, /_navClick\(key\) \{[\s\S]{0,160}?Settings\.setSection\(key, \{ push: true \}\);/);
  assert.match(settings, /if \(opts && opts\.push\) history\.pushState\(null, '', target\);\s*\n\s*else history\.replaceState\(null, '', target\);/);
  assert.match(admin, /AdminConsole\.setSection\(key, \{ push: true \}\)/);
  assert.match(admin, /if \(opts && opts\.push\) history\.pushState\(null, '', target\);\s*\n\s*else history\.replaceState\(null, '', target\);/);
  // Topochain nested screens push on user opens and replace on healing.
  assert.match(topo, /_syncHash\(opts\) \{/);
  assert.match(topo, /if \(opts && opts\.push\) history\.pushState\(null, '', target\);\s*\n\s*else history\.replaceState\(null, '', target\);/);
  const challenges = read('frontend/src/features/admin/topochain/challenges.tsx');
  assert.match(challenges, /t\._syncHash\(\{ push: !!push \}\);/);
  assert.match(challenges, /onClick=\{\(\) => \{ setForm\('new'\); publishRoute\(\{ open: true, templateId: '', push: true \}\);/);

  // Sort, filter and grouping controls on the project page remain local state.
  const workshop = read('frontend/src/features/dev-board/workshop/workshop.tsx');
  const sortBlock = workshop.slice(workshop.indexOf("onClick={() => { if (s.key !== sortKey) captureThemeTops(); setSortKey(s.key); }}"));
  assert.ok(sortBlock.length > 0);
  assert.doesNotMatch(sortBlock.slice(0, 160), /pushPageHistory|setTab|openTab/);
  const browse = read('frontend/src/features/apps/browse.js');
  const setSort = browse.slice(browse.indexOf('  setSort(key) {'), browse.indexOf('  FILTERS:'));
  assert.doesNotMatch(setSort, /pushState|replaceState|pushPageHistory/, 'Browse sort adds no history');
});

test('internal back controls consume a matching previous route and replace on cold links', () => {
  // Browse detail back: `#apps` is the previous route -> history.back().
  const bsrc = read('frontend/src/features/apps/browse.js');
  const handleBack = bsrc.slice(bsrc.indexOf('  handleBack() {'), bsrc.indexOf('  // Container + chrome'));
  assert.match(handleBack, /if \(App\.goBackTo\?\.\('#apps'\)\) return true;/);
  assert.match(handleBack, /history\.replaceState\(null, '', `\$\{location\.search \|\| ''\}#apps`\)/);
  assert.match(handleBack, /if \(App\.goBackTo\?\.\(''\)\) return true;/);

  // Messages reply thread close/back use the same helper, else replace.
  const store = read('frontend/src/features/messages/store.ts');
  assert.match(store, /const app = typeof window !== 'undefined' \? window\.App : null;\s*\n\s*if \(app\?\.goBackTo\?\.\(parent\)\) return true;/);
  assert.match(store, /if \(app\?\.goBackTo\?\.\('#messages'\)\)/);
  assert.match(store, /if \(window\.App\?\.goBackTo\?\.\(target\)\) return;/);
  assert.match(store, /history\.replaceState\(null, '', parent\)/);

  // Leaderboard profile's "Top users" link consumes the profile entry or replaces.
  const kudos = read('frontend/src/features/leaderboard/kudos-pane.tsx');
  assert.match(kudos, /if \(app\?\.goBackTo\?\.\('#leaderboard\/users'\)\) return;/);
  assert.match(kudos, /lb\._setSub\('users'\)/);
});

test('App.goBackTo consumes only the matching previous route; updateHash preserves same-screen state', () => {
  const appJs = read('public/js/app.js');
  assert.match(appJs, /goBackTo\(target\) \{\s*if \(typeof target !== 'string'\) return false;[\s\S]{0,260}?if \(App\.previousRoute\(\) !== target\) return false;\s*history\.back\(\);/);
  assert.match(appJs, /const carried = sameScreen && history\.state && typeof history\.state === 'object'\s*\n\s*\? history\.state\s*\n\s*: null;\s*\n\s*history\.replaceState\(carried, '', newUrl\);/);
});
