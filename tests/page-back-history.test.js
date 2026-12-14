'use strict';

// A page change inside a project or in Communities is a step the browser's
// Back can undo (frontend/src/lib/tab-history.ts): the two surfaces' wiring,
// and the paths where the history write stands down.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const WORKSHOP = read('frontend/src/features/dev-board/workshop/workshop.tsx');
const INDEX = read('frontend/src/features/workshop/index.tsx');
const APP = read('public/js/app.js');
const { TAB_STATE_KEY } = loadTsx('frontend/src/lib/tab-history.ts');

/** A window whose history can be written and traversed. */
function fakeWindow({ app = { currentApp: null, currentTab: null, chromeless: false, _inWorkshop: true } } = {}) {
  const entries = [{ state: null }];
  let at = 0;
  const win = {
    App: app,
    history: {
      get state() { return entries[at].state; },
      pushState(next) { entries.splice(at + 1); entries.push({ state: next }); at += 1; },
      replaceState(next) { entries[at].state = next; },
      back() { if (at > 0) at -= 1; },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  return { win, entries, at: () => at, count: () => entries.length, state: () => entries[at].state };
}

function withWindow(win, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const was = globalThis.window;
  globalThis.window = win;
  try { return fn(); } finally {
    if (had) globalThis.window = was;
    else delete globalThis.window;
  }
}

test('a project tab press pushes a step naming the tab it came from', () => {
  const openTab = /const openTab = \(next: TabKey, options\?: \{ up\?: boolean \}\) => \{([\s\S]*?)\n  \};/.exec(WORKSHOP);
  assert.ok(openTab, 'openTab takes the up option');
  const body = openTab[1];
  assert.match(body, /const shown = tabNow\.current;\s*if \(next === shown\) \{\s*scrollToHead\(hostRef\.current\);\s*return;/, 'the lit tab writes nothing');
  assert.match(body, /tabHistory\(\)\.push\(\{ \.\.\.write, from: shown \}\)/, 'a press pushes with the tab it came from');
  assert.match(body, /if \(options\?\.up\) tabHistory\(\)\.up\(write\);/, 'and an up control goes a step up');
  assert.match(body, /setTab\(next\);/, 'the pane still changes');
  assert.match(body, /callAppView\('_setWorkshopTab', next\);/, 'and the tab is still remembered');
  assert.match(body, /callAppView\('_saveFeedScroll', v\.slug, 0\);/, 'the old tab\'s offset is forgotten');
  assert.match(body, /scrollToHead\(hostRef\.current\);/, 'and the page opens at its head');
});

test('a door on the page is a step, and the shell keeps the record on a replace', () => {
  const door = WORKSHOP.slice(WORKSHOP.indexOf('const onDoor = (event: Event) => {'));
  const doorBody = door.slice(0, door.indexOf('\n    };'));
  assert.match(doorBody, /openTab\(door\.tab\);/, 'the door goes through the pushing openTab');

  assert.match(APP, /history\.replaceState\(history\.state, '', newUrl\);/, 'an in-place rewrite keeps the tab record');
  assert.match(APP, /history\.pushState\(null, '', newUrl\);/);
});

test('the mark names the entry, and the listener restores only this project\'s tab', () => {
  assert.match(WORKSHOP, /if \(!onProjectPage\(v\.slug\)\) return;\s*tabHistory\(\)\.mark\(\{ surface: 'project', slug: v\.slug, tab \}\);/);
  assert.match(WORKSHOP, /tabHistory\(\)\.listen\('project', \(record\) => \{\s*if \(record\.slug !== slug \|\| !onProjectPage\(slug\)\) return;/);
  assert.match(WORKSHOP, /setTab\(next\);\s*callAppView\('_setWorkshopTab', next\);\s*callAppView\('_saveFeedScroll', slug, 0\);\s*scrollToHead\(hostRef\.current\);/);
  assert.match(WORKSHOP, /onBack=\{\(\) => openTab\(pageParent\(tab\), \{ up: true \}\)\}/, 'All items\' back goes a step up');
  assert.match(WORKSHOP, /onDone=\{\(\) => openTab\('status', \{ up: true \}\)\}/, 'and the Needs feed\'s finish button too');
});

test('Communities\' setTab writes a step only while the screen is open and on its route', () => {
  const { workshopController, workshopStore } = loadTsx('frontend/src/features/workshop/index.tsx');

  // The store first, then the step: Needs you from the list.
  const a = fakeWindow();
  withWindow(a.win, () => {
    workshopStore.set({ open: true, rows: [], tab: 'status' });
    workshopController.setTab('needs');
  });
  assert.equal(workshopStore.get().tab, 'needs');
  assert.equal(a.count(), 2, 'one step added');
  assert.deepEqual(a.state()[TAB_STATE_KEY], {
    surface: 'communities', slug: null, tab: 'needs', from: 'status', pushed: true,
  });

  // The page's own back control walks that step up.
  const b = fakeWindow();
  withWindow(b.win, () => {
    workshopStore.set({ open: true, tab: 'status' });
    workshopController.setTab('needs');
    workshopController.setTab('status', { up: true });
  });
  assert.equal(b.count(), 2, 'up spent the step rather than adding one');
  assert.equal(b.at(), 0);

  // The lit tab, another route and a closed screen write nothing.
  const c = fakeWindow();
  withWindow(c.win, () => {
    workshopStore.set({ open: true, tab: 'needs' });
    workshopController.setTab('needs');
  });
  assert.equal(c.count(), 1, 'the tab already shown is not a step');

  const d = fakeWindow({ app: { currentApp: 'garden', currentTab: 'dev', _inWorkshop: false } });
  withWindow(d.win, () => {
    workshopStore.set({ open: true, tab: 'status' });
    workshopController.setTab('needs');
  });
  assert.equal(d.count(), 1, 'another screen\'s route writes nothing');
  assert.equal(workshopStore.get().tab, 'needs', 'but the pane still changed');

  const e = fakeWindow();
  withWindow(e.win, () => {
    workshopStore.set({ open: false, tab: 'status' });
    workshopController.setTab('needs');
  });
  assert.equal(e.count(), 1, 'a closed screen writes nothing');

  // An unknown tab is still Current status, as it always was.
  const f = fakeWindow();
  withWindow(f.win, () => {
    workshopStore.set({ open: true, tab: 'needs' });
    workshopController.setTab('nonsense');
  });
  assert.equal(workshopStore.get().tab, 'status');
  assert.equal(f.state()[TAB_STATE_KEY].tab, 'status');
});

test('no window is safe: the store changes and no history is written', () => {
  const { workshopController, workshopStore } = loadTsx('frontend/src/features/workshop/index.tsx');
  workshopStore.set({ open: true, tab: 'status' });
  workshopController.setTab('needs');
  assert.equal(workshopStore.get().tab, 'needs');
  workshopStore.set({ tab: 'status' });
  workshopController.setTab('bogus');
  assert.equal(workshopStore.get().tab, 'status', 'and an unknown tab is rejected');
});

test('the Communities screen marks its entry and restores through the store', () => {
  assert.match(INDEX, /if \(!state\.open \|\| !onCommunitiesRoute\(\)\) return;\s*tabHistory\(\)\.mark\(\{\s*surface: 'communities', slug: null, tab: state\.tab === 'needs' \? 'needs' : 'status',\s*\}\);/);
  const listener = /tabHistory\(\)\.listen\('communities', \(record\) => \{([\s\S]*?)\n  \}\), \[\]\);/.exec(INDEX);
  assert.ok(listener, 'the listener is subscribed once');
  assert.match(listener[1], /if \(!onCommunitiesRoute\(\)\) return;/);
  assert.match(listener[1], /workshopStore\.set\(\{ tab: record\.tab === 'needs' \? 'needs' : 'status' \}\)/);
  assert.doesNotMatch(listener[1], /setTab\(/, 'a traversal never adds an entry');
  assert.match(INDEX, /onClick=\{\(\) => workshopController\.setTab\('status', \{ up: true \}\)\}/);
  assert.match(INDEX, /onDone=\{\(\) => workshopController\.setTab\('status', \{ up: true \}\)\}/);
  assert.match(INDEX, /onClick=\{\(\) => workshopController\.setTab\('needs'\)\}/, 'the Needs you row pushes');
});
