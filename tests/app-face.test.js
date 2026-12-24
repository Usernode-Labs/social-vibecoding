'use strict';

// An app's face changed: every place that keeps it hears once (10 Dec 2026).
//
// An owner had a project's hub open on an iPhone when a change that gave the
// project a real icon went live. The hub kept its letter tile "T" and its
// purple bar; after leaving and coming back the hero and the bar turned
// green, but the Resume strip above the tab bar (#platform-parked) still
// showed "T". The server pushes `app_update` / `icon_changed` at once; its
// one listener patched Home's tile alone.
//
// What is pinned (frontend/src/lib/app-face.ts and its subscribers):
//   1. THE PUSH REACHES THE RESUME STRIP, in storage too, and the apps you
//      left and your pins, as the account signed in now.
//   2. THE OPEN PROJECT PAGE takes it in place: the header's record, which the
//      header tile, the hub's hero tile and the project's colour read, and
//      the app view's own record (AppView.appData).
//   3. LEAVING AFTER THE PUSH parks the new face, not the one the router
//      captured on the way in (App._runningApp).
//   4. A rename reaches the same places; another app's face, and a field the
//      push does not carry, are left alone.
//   5. A MISSED PUSH: an app's record the server answered reaches every copy,
//      and the worker's saved copy never does. A push marks the app until
//      then, and the app view asks for a marked record past every saved copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const APP_JS = read('public/js/app.js');
const APP_VIEW_JS = read('public/js/app-view.js');

const SLUG = 'tide-tracker-4b2e1a';
const NAME = 'Tide Tracker';
const ICON = `/app-icons/${'c'.repeat(32)}`;
const GREEN = '#2f9e44';
// The push a deploy that gave the project its icon sends
// (src/services/app-manifest.js reconcileAppIcon).
const ICON_PUSH = {
  type: 'app_update', action: 'icon_changed', appId: 7, slug: SLUG,
  iconEmoji: null, iconUrl: ICON, iconColor: GREEN,
};
// The letter tile the project had before it.
const LETTER = { slug: SLUG, name: NAME, iconUrl: null, iconEmoji: null };
const OTHER = { slug: 'notes-ab12cd', name: 'Notes', iconUrl: null, iconEmoji: '📝' };

// The bundle's stores and bridges over a fake window with working storage, as
// the browser has them once a viewer is named. `fetch` is left out, so reading
// the pins from the account is a no-op.
function world() {
  const storage = new Map();
  const prev = global.window;
  global.window = {
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
  };
  const api = loadTsx('tests/fixtures/app-face-api.ts');
  const react = global.window.UsernodeReact;
  const restore = () => {
    if (prev === undefined) delete global.window;
    else global.window = prev;
  };
  const stored = (key) => JSON.parse(storage.get(key) || 'null');
  return { api, react, storage, stored, restore };
}

// The project's page open in the header's record, as the app view publishes it.
function openProject(api) {
  api.improveStore.set({ target: 'app', slug: SLUG, name: NAME, iconUrl: null, iconEmoji: null, iconColor: null });
}

// public/js/app.js in a vm, sharing the bundle's bridges, with AppView reduced
// to the record it loaded and the rename it is told about.
function router(react, record) {
  const noop = () => undefined;
  const elements = new Map();
  const context = vm.createContext({
    PlatformI18n: require('./lib/platform-i18n').englishPlatformI18n(),
    location: new URL('https://homeroom.test/'),
    history: { pushState() {}, replaceState() {}, state: null },
    URL, URLSearchParams, console, setTimeout, clearTimeout,
    document: {
      title: '',
      getElementById: (id) => {
        if (!elements.has(id)) {
          elements.set(id, {
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            setAttribute() {}, getAttribute: () => null, removeAttribute() {},
            style: {}, querySelector: () => null, querySelectorAll: () => [],
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
          });
        }
        return elements.get(id);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      dispatchEvent() {},
    },
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  context.window = context;
  legacyScript(APP_JS).runInContext(context);
  context.UsernodeReact = react;
  const renamed = [];
  const appView = {
    appData: record,
    applyRename(name) { renamed.push(name); this.appData.name = name; },
    launchRecordFor: () => null,
  };
  context.AppView = new Proxy(appView, { get: (t, k) => (k in t ? t[k] : noop) });
  context.Home = new Proxy({}, { get: () => noop });
  const App = context.App;
  App.setHeaderTitle = (text) => { App.__title = text; };
  return { App, appView, renamed };
}

test('THE REGRESSION: the push reaches the Resume strip, and storage keeps it', () => {
  const { api, react, stored, restore } = world();
  try {
    react.nav.setViewer('ana');
    react.nav.park(LETTER);
    react.nav.pinApp(LETTER);
    assert.equal(api.parkedStore.get().app.iconUrl, null, 'the strip shows the letter tile');

    react.appFace.applyUpdate(ICON_PUSH);

    assert.equal(api.parkedStore.get().app.iconUrl, ICON, 'the strip shows the new icon at once');
    assert.equal(stored(api.PARKED_KEY).iconUrl, ICON, 'and the next reload reads it');
    assert.equal(api.recentAppsStore.get().apps[0].iconUrl, ICON, 'the apps you left say so');
    assert.equal(stored(api.RECENT_APPS_KEY).apps[0].iconUrl, ICON);
    assert.equal(api.pinnedAppsStore.get().apps[0].iconUrl, ICON, 'and so does the pin');
    assert.equal(stored(api.PINNED_APPS_KEY).apps[0].iconUrl, ICON);

    const html = renderToHtml(createElement(api.ParkedStrip, {}));
    assert.ok(html.includes(ICON), 'the strip draws the image, not the letter');
  } finally {
    restore();
  }
});

test('a strip not drawn yet still reads the new face from storage', () => {
  // The strip reads storage once it mounts (parked-strip.tsx), so an entry
  // patched only in memory would come back old.
  const { api, react, storage, stored, restore } = world();
  try {
    storage.set(api.PARKED_KEY, JSON.stringify(LETTER));
    react.appFace.applyUpdate(ICON_PUSH);
    assert.equal(api.parkedStore.get().app, null, 'nothing drawn, nothing invented');
    assert.equal(stored(api.PARKED_KEY).iconUrl, ICON);
    assert.equal(react.nav.parked().iconUrl, ICON, "the router's re-read finds it too");
  } finally {
    restore();
  }
});

test('the open project page takes the new icon and colour in place', () => {
  const { api, react, restore } = world();
  try {
    openProject(api);
    const before = api.communityColorNow(api.barColorSource(api.improveStore.get()));
    react.appFace.applyUpdate(ICON_PUSH);
    const now = api.improveStore.get();
    assert.equal(now.iconUrl, ICON, "the header tile and the hub's hero tile read this record");
    assert.equal(now.iconColor, GREEN);
    assert.equal(now.name, NAME, 'the name was not in the push and stays');
    const after = api.communityColorNow(api.barColorSource(now));
    assert.notEqual(after, before, "the project's colour (the bar, the hero's tint) follows the icon");
  } finally {
    restore();
  }
});

test('the router: AppView.appData takes it, and leaving parks the NEW face', () => {
  const { api, react, restore } = world();
  try {
    react.nav.setViewer('ana');
    openProject(api);
    const record = { slug: SLUG, name: NAME, icon_url: null, icon_image_id: null, icon_emoji: null, icon_color: null };
    const { App } = router(react, record);
    App.currentApp = SLUG;
    // In the app: the router captures its face to park on the way out.
    App._syncParkedApp(true);
    assert.equal(App._runningApp.iconUrl, null);

    App.handleAppUpdate(ICON_PUSH);

    assert.equal(record.icon_url, ICON, "the app view's record, which later reads draw from");
    assert.equal(record.icon_image_id, 'c'.repeat(32));
    assert.equal(record.icon_color, GREEN);
    assert.equal(api.runningAppStore.get().app.iconUrl, ICON, 'the app on screen, in the side strip');
    // …and out: the strip shows what the app looks like now.
    App.currentApp = null;
    App._syncParkedApp(false);
    assert.equal(api.parkedStore.get().app.iconUrl, ICON, 'the Resume strip, the bug as reported');
    assert.equal(api.parkedStore.get().app.name, NAME);
  } finally {
    restore();
  }
});

test('a rename reaches the same places, and the header says it', () => {
  const { api, react, restore } = world();
  try {
    react.nav.setViewer('ana');
    react.nav.park(LETTER);
    openProject(api);
    const record = { slug: SLUG, name: NAME, icon_url: null, icon_emoji: null };
    const { App, renamed } = router(react, record);
    App.currentApp = SLUG;
    App.handleAppUpdate({ type: 'app_update', action: 'renamed', appId: 7, slug: SLUG, oldName: NAME, newName: 'Tides' });
    assert.equal(api.parkedStore.get().app.name, 'Tides');
    assert.equal(api.improveStore.get().name, 'Tides');
    assert.equal(App.__title, 'Tides');
    assert.deepEqual(renamed, ['Tides'], 'the board re-reads what names it');
  } finally {
    restore();
  }
});

test('a community given a name of its own: what stands for it says so, and its app keeps the app\'s', () => {
  const { api, react, stored, restore } = world();
  const NAMED = { type: 'app_update', action: 'community_named', appId: 7, slug: SLUG, communityName: 'Riverside Runners', appName: NAME };
  try {
    react.nav.setViewer('ana');
    react.nav.park(LETTER);
    openProject(api);
    const record = { slug: SLUG, name: NAME, icon_url: null, icon_emoji: null };
    const { App } = router(react, record);
    api.communityScopeStore.set({ info: { [SLUG]: { ...LETTER, iconColor: null } }, list: [SLUG] });
    api.homePinsStore.set({ ready: true, owed: {}, pins: [{ ...LETTER, iconColor: null, member: true }], joined: [{ slug: SLUG, name: NAME }] });
    api.pinnedAppsStore.set({ apps: [LETTER] });
    const seen = () => {
      const row = api.communityScopeStore.get().info[SLUG];
      return { app: row.name, community: row.communityName ?? null, pin: api.homePinsStore.get().pins[0].name,
        joined: api.homePinsStore.get().joined[0].community_name ?? null, parked: api.parkedStore.get().app.name,
        page: api.improveStore.get().communityName, record: record.community_name };
    };
    App.handleAppUpdate(NAMED);
    assert.deepEqual(seen(), { app: NAME, community: 'Riverside Runners', pin: 'Riverside Runners', joined: 'Riverside Runners',
      parked: NAME, page: 'Riverside Runners', record: 'Riverside Runners' });
    assert.equal(stored('communityScopeList:v1').info[SLUG].communityName, 'Riverside Runners', 'and at the next cold paint');
    // Its first app renamed: the pin stands for the community, and keeps its name.
    react.appFace.applyUpdate({ action: 'renamed', slug: SLUG, newName: 'Tides' });
    assert.deepEqual([seen().app, seen().pin, seen().parked], ['Tides', 'Riverside Runners', 'Tides']);
    assert.equal(api.pinnedAppsStore.get().apps[0].name, 'Riverside Runners', 'the sidebar\'s pin too');
    // Back to its first app's name.
    react.appFace.applyUpdate({ ...NAMED, communityName: null, appName: 'Tides' });
    assert.deepEqual([seen().community, seen().pin, seen().joined, seen().page], [null, 'Tides', null, null]);
  } finally {
    restore();
  }
});

test("another app's face, and what a push does not carry, are left alone", () => {
  const { api, react, stored, restore } = world();
  try {
    react.nav.setViewer('ana');
    react.nav.park(OTHER);
    react.appFace.applyUpdate(ICON_PUSH);
    assert.equal(api.parkedStore.get().app.iconEmoji, '📝');
    assert.equal(api.parkedStore.get().app.iconUrl, null);
    assert.equal(stored(api.PARKED_KEY).iconEmoji, '📝');

    // A push with no colour in it (app-sketch.js's older shape) keeps the colour.
    openProject(api);
    api.improveStore.set({ iconColor: GREEN });
    const { iconColor: _drop, ...noColour } = ICON_PUSH;
    react.appFace.applyUpdate({ ...noColour, iconUrl: null, iconEmoji: '🌊' });
    assert.equal(api.improveStore.get().iconColor, GREEN);
    assert.equal(api.improveStore.get().iconEmoji, '🌊');

    // A slug is never taken for a name, and an action about something else
    // is not a face.
    assert.equal(api.faceFromAppUpdate({ action: 'renamed', slug: SLUG, newName: SLUG }), null);
    assert.equal(react.appFace.applyUpdate({ action: 'lock_changed', slug: SLUG, locked: true }), false);
  } finally {
    restore();
  }
});

test('your communities: the sidebar row and the list kept for a cold paint', () => {
  const { api, react, stored, restore } = world();
  try {
    react.nav.setViewer('ana');
    const info = { [SLUG]: { ...LETTER, iconColor: null } };
    api.communityScopeStore.set({ info, list: [SLUG] });
    react.appFace.applyUpdate(ICON_PUSH);
    const row = api.communityScopeStore.get().info[SLUG];
    assert.equal(row.iconUrl, ICON);
    assert.equal(row.iconColor, GREEN);
    assert.equal(stored('communityScopeList:v1').info[SLUG].iconUrl, ICON);
  } finally {
    restore();
  }
});

test("Home's pinned communities and joined list take it", () => {
  const { api, react, restore } = world();
  try {
    api.homePinsStore.set({
      ready: true,
      pins: [{ ...LETTER, iconColor: null, member: true }],
      joined: [{ slug: SLUG, name: NAME, icon_url: null, icon_emoji: null, icon_color: null }],
      owed: {},
    });
    react.appFace.applyUpdate(ICON_PUSH);
    assert.equal(api.homePinsStore.get().pins[0].iconUrl, ICON);
    assert.equal(api.homePinsStore.get().joined[0].icon_url, ICON);
    assert.equal(api.homePinsStore.get().joined[0].icon_color, GREEN);
  } finally {
    restore();
  }
});

test('a missed push: a record the server answered catches every copy up, and unmarks it', () => {
  const { api, react, restore } = world();
  try {
    react.nav.setViewer('ana');
    react.nav.park(LETTER);
    react.appFace.applyUpdate({ ...ICON_PUSH, slug: 'other-app' });
    assert.equal(react.appFace.changed('other-app'), true, 'a push marks the app until the server answers');
    // The device slept through this app's push; the router reads the record.
    const answered = react.appFace.applyRecord({
      slug: SLUG, name: NAME, icon_url: null, icon_image_id: 'c'.repeat(32), icon_emoji: null, icon_color: GREEN,
    });
    assert.equal(answered, true);
    assert.equal(api.parkedStore.get().app.iconUrl, ICON, 'the raw image id names the icon');
    react.appFace.applyRecord({ slug: 'other-app', name: 'Other' });
    assert.equal(react.appFace.changed('other-app'), false);
  } finally {
    restore();
  }
});

test('the app view hands on the server answers only, and asks past a saved copy for a marked app', () => {
  // _noteAppRecordRead knows whether the worker answered from its saved copy
  // (`sw-cached-at`): that copy is the old face, so only the server's own
  // answer is handed on.
  const note = APP_VIEW_JS.slice(APP_VIEW_JS.indexOf('  _noteAppRecordRead(record'), APP_VIEW_JS.indexOf('  _publishAppFace(record)'));
  assert.match(note, /if \(!cached\) AppView\._publishAppFace\(record\);/);
  const open = APP_VIEW_JS.slice(APP_VIEW_JS.indexOf('  async open(slug'), APP_VIEW_JS.indexOf('  async open(slug') + 4000);
  assert.match(open, /const init = AppView\._recordReadInit\(slug\);/);
  const ask = APP_VIEW_JS.slice(APP_VIEW_JS.indexOf('  _recordReadInit(slug)'), APP_VIEW_JS.indexOf('  _recordReadInit(slug)') + 600);
  assert.match(ask, /face\.changed\(slug\) \? \{ cache: 'no-store' \} : null/,
    "public/sw.js's no-store branch retires the saved copy and asks the server");
});

test('one call in handleAppUpdate, and no write into a React-owned tile', () => {
  const handler = APP_JS.slice(APP_JS.indexOf('  handleAppUpdate(data) {'), APP_JS.indexOf("    } else if (data.action === 'lock_changed') {"));
  assert.match(handler, /data\.action === 'renamed' \|\| data\.action === 'icon_changed' \|\| data\.action === 'illustration_changed'/);
  assert.match(handler, /App\._applyAppFaceUpdate\(data\);/);
  assert.doesNotMatch(handler, /textContent\s*=|querySelector\(/,
    "Home's tiles are React-owned: the face reaches them through Home._apps and a render");
  // A reconnect and a return to the tab read the faces on screen again.
  const sweep = APP_JS.slice(APP_JS.indexOf('  resyncCurrentView() {'), APP_JS.indexOf('  resyncCurrentView() {') + 6000);
  assert.match(sweep, /App\._refreshAppFaces\?\.\(\);/);
  const back = APP_JS.slice(APP_JS.indexOf('App._foregroundResync = () => {'), APP_JS.indexOf('App._foregroundResync = () => {') + 4000);
  assert.match(back, /App\._refreshAppFaces\?\.\(\);/);
});
