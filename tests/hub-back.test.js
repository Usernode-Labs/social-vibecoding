'use strict';

// A community's Hub goes back where the community was opened from (18 Dec
// 2026): All communities when it was opened from All communities, Home
// otherwise. Until then the phone header's disc on the Hub and the computer's
// chip over its banner both went Home whatever the community had been opened
// from (One Home, #6361).
//
// The rule lives in frontend/src/features/dev-board/workshop/hub-back.ts;
// App.navigateToApp tells it what each visit is opened from. Pinned below:
//
//   1. the rule, as a pure function, over the visits people actually make;
//   2. the store both controls read, and the bridge app.js writes through;
//   3. the press: a step Back when the origin is the entry below, else open it;
//   4. the router: what it reports, read BEFORE `currentApp` is reassigned.
//
// The two controls' own markup is pinned by tests/nav-drawer.test.js and
// tests/hub-home-chip.test.js.
//
// Run with: node --test tests/hub-back.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const BACK = 'frontend/src/features/dev-board/workshop/hub-back.ts';
const APP_JS = read('public/js/app.js');

/** The module, fresh, with `window` as given while it loads (its bridge is published then). */
function loadBack(win) {
  const saved = globalThis.window;
  globalThis.window = win;
  try {
    return loadTsx(BACK, { cache: false });
  } finally {
    if (saved === undefined) delete globalThis.window; else globalThis.window = saved;
  }
}

/** Run `fn` with `window` set to `win`. */
function withWindow(win, fn) {
  const saved = globalThis.window;
  globalThis.window = win;
  try { return fn(); } finally {
    if (saved === undefined) delete globalThis.window; else globalThis.window = saved;
  }
}

test('the rule: All communities when opened from it, Home from anywhere else', () => {
  const { originFor } = loadBack(undefined);
  assert.equal(originFor({}, 'notes', { from: 'communities' }), 'communities');
  assert.equal(originFor({}, 'notes', { from: 'other' }), 'home', 'Home, Messages, a notification, a cold link');
  assert.equal(originFor({ notes: 'communities' }, 'notes', { from: 'other' }), 'home',
    'a fresh visit from elsewhere starts again: the old way back is not this visit\'s');
  assert.equal(originFor({ notes: 'home' }, 'notes', { from: 'communities' }), 'communities');
});

test('the rule: inside a community, or across to another, the way back stays the visit\'s', () => {
  const { originFor } = loadBack(undefined);
  // The running app and its Workshop, a card opened through the router.
  assert.equal(originFor({ notes: 'communities' }, 'notes', { from: 'community', prev: 'notes' }), 'communities');
  assert.equal(originFor({ notes: 'home' }, 'notes', { from: 'community', prev: 'notes' }), 'home');
  // The switcher, or a link in a channel to another community: the same level.
  assert.equal(originFor({ notes: 'communities' }, 'chess', { from: 'community', prev: 'notes' }), 'communities');
  assert.equal(originFor({ notes: 'home', chess: 'communities' }, 'chess', { from: 'community', prev: 'notes' }), 'home',
    'the visit being left decides, not an older one');
  assert.equal(originFor({ chess: 'communities' }, 'chess', { from: 'community', prev: 'notes' }), 'communities',
    'a community left with none keeps the one it had');
  assert.equal(originFor({}, 'chess', { from: 'community', prev: 'notes' }), 'home');
});

test('the rule: Back or Forward onto a community keeps the way back it had', () => {
  const { originFor } = loadBack(undefined);
  // Home → a community → the Communities tab → Back: the page Back left was
  // All communities, but the community was opened from Home.
  assert.equal(originFor({ notes: 'home' }, 'notes', { from: 'communities', restoring: true }), 'home');
  assert.equal(originFor({ notes: 'communities' }, 'notes', { from: 'other', restoring: true }), 'communities');
  // With none yet (the bridge was not there for the first visit), what it is opened from decides.
  assert.equal(originFor({}, 'notes', { from: 'communities', restoring: true }), 'communities');
  assert.equal(originFor({}, 'notes', { from: 'other', restoring: true }), 'home');
});

test('the store: each community keeps its own, Home when it has none, and the bridge writes it', () => {
  const win = { location: { hash: '' } };
  const back = loadBack(win);
  assert.equal(back.hubOrigin('notes'), 'home', 'nothing noted: Home, as before');
  assert.equal(back.hubOrigin(null), 'home');
  assert.equal(typeof win.UsernodeReact.hubBack.enter, 'function', 'published for app.js');
  win.UsernodeReact.hubBack.enter('notes', { from: 'communities', prev: null, restoring: false });
  win.UsernodeReact.hubBack.enter('chess', { from: 'other', prev: null, restoring: false });
  assert.equal(back.hubOrigin('notes'), 'communities');
  assert.equal(back.hubOrigin('chess'), 'home');
  assert.equal(win.UsernodeReact.hubBack.origin('notes'), 'communities');
  let told = 0;
  const stop = back.hubOriginStore.subscribe(() => { told += 1; });
  back.enterCommunity('notes', { from: 'community', prev: 'notes' });
  assert.equal(told, 0, 'the same way back again changes nothing');
  back.enterCommunity('notes', { from: 'other' });
  assert.equal(told, 1);
  stop();
  back.enterCommunity('', { from: 'communities' });
  back.enterCommunity(null, { from: 'communities' });
  assert.deepEqual(Object.keys(back.hubOriginStore.get().origins).sort(), ['chess', 'notes'], 'no slug, nothing noted');
});

test('the press: a step Back when the origin is the entry below, else it is opened', () => {
  const calls = [];
  const win = {
    location: { hash: '#app/notes/workshop' },
    App: {
      _stepBackTo: (href) => { calls.push(['back', href]); return true; },
      navigateHome: () => calls.push(['home']),
      _forgetWorkshopView: () => calls.push(['forget']),
    },
  };
  const back = loadBack(win);
  withWindow(win, () => {
    back.backFromHub('notes');
    assert.deepEqual(calls, [['back', '/']], 'opened from Home, Home is the entry below: a step Back keeps its scroll');
    calls.length = 0;
    back.enterCommunity('notes', { from: 'communities' });
    back.backFromHub('notes');
    assert.deepEqual(calls, [['back', '#communities']], 'opened from All communities: a step Back to it');

    calls.length = 0;
    win.App._stepBackTo = (href) => { calls.push(['back', href]); return false; };
    back.backFromHub('notes');
    assert.deepEqual(calls, [['back', '#communities'], ['forget']], 'not below: All communities opens');
    assert.equal(win.location.hash, '#communities');
    calls.length = 0;
    back.backFromHub('chess');
    assert.deepEqual(calls, [['back', '/'], ['home']], 'a community with none: Home opens, as it always did');

    calls.length = 0;
    win.App._stepBackTo = () => { throw new Error('no Navigation API'); };
    win.location.hash = '#app/notes/workshop';
    back.backFromHub('notes');
    assert.deepEqual(calls, [['forget']]);
    assert.equal(win.location.hash, '#communities');
  });
  assert.deepEqual(back.ORIGIN_HREF, { home: '/', communities: '#communities' });
});

// ── The router ─────────────────────────────────────────────────────────

/** App._noteHubOrigin, from the real source, over a model of the router's state. */
function noteHubOrigin(state) {
  const m = /\n  (_noteHubOrigin\(slug\) \{[\s\S]*?\n  \}),\n/.exec(APP_JS);
  assert.ok(m, 'App._noteHubOrigin is defined');
  const told = [];
  const ctx = {
    App: { ...state },
    window: { UsernodeReact: { hubBack: { enter: (slug, at) => told.push([slug, at]) } } },
  };
  vm.runInNewContext(`App._noteHubOrigin = function ${m[1].replace(/^_noteHubOrigin/, '')};`, ctx);
  // Out of the vm's realm, so deepEqual compares values, not prototypes.
  return (slug) => { ctx.App._noteHubOrigin(slug); return JSON.parse(JSON.stringify(told.pop())); };
}

test('the router reports what a community is opened from', () => {
  const fromCommunities = noteHubOrigin({ currentApp: null, _revealedScreen: 'communities-screen', _inCommunities: true, _isRestoring: false });
  assert.deepEqual(fromCommunities('notes'), ['notes', { from: 'communities', prev: null, restoring: false }]);
  // The Communities page's reveal is recorded a transition after its flag is set.
  const justEntered = noteHubOrigin({ currentApp: null, _revealedScreen: 'home-screen', _inCommunities: true, _isRestoring: false });
  assert.equal(justEntered('notes')[1].from, 'communities');
  const fromHome = noteHubOrigin({ currentApp: null, _revealedScreen: 'home-screen', _inCommunities: false, _isRestoring: false });
  assert.deepEqual(fromHome('notes'), ['notes', { from: 'other', prev: null, restoring: false }]);
  const cold = noteHubOrigin({ currentApp: null, _revealedScreen: null, _inCommunities: false, _isRestoring: true });
  assert.deepEqual(cold('notes'), ['notes', { from: 'other', prev: null, restoring: true }]);
  const inside = noteHubOrigin({ currentApp: 'notes', _revealedScreen: 'app-view', _inCommunities: false, _isRestoring: false });
  assert.deepEqual(inside('chess'), ['chess', { from: 'community', prev: 'notes', restoring: false }]);
  // No bridge yet (before the bundle has run): nothing throws, and the Hub goes Home.
  const m = /\n  (_noteHubOrigin\(slug\) \{[\s\S]*?\n  \}),\n/.exec(APP_JS);
  const ctx = { App: { currentApp: null, _revealedScreen: null }, window: {} };
  vm.runInNewContext(`App._noteHubOrigin = function ${m[1].replace(/^_noteHubOrigin/, '')}; App._noteHubOrigin('notes');`, ctx);
});

test('navigateToApp tells it before `currentApp` names the app being opened', () => {
  const start = APP_JS.indexOf('  async navigateToApp(slug, tab, ref, subTab, opts) {');
  assert.ok(start > 0);
  const body = APP_JS.slice(start, start + 6000);
  const note = body.indexOf('App._noteHubOrigin(slug);');
  const named = body.indexOf('App.currentApp = slug;');
  const closed = body.indexOf('AppView.close();');
  assert.ok(note > 0, 'navigateToApp reports every visit');
  assert.ok(named > note, 'while currentApp is still the community being left');
  assert.ok(closed > note, 'and before the last app is closed');
  assert.ok(note > body.indexOf('return App._navigateAfterUsername('), 'after the username detour, which comes back through here');
});
