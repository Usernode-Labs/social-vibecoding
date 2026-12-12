'use strict';

// THE COLUMN DRAWS A THREAD ITSELF, BEHIND A FLAG (12 Dec 2026; stage 4a of
// one thread host).
//
// The column beside All workshop threads' list frames a second copy of the
// platform for every page (`/?panel=1#<route>`). With `?thread-host=native`
// on the top window's address, a request's, a change's or a decision's page
// is drawn in the column itself instead, in the shared thread host
// (frontend/src/features/side-panel/native-thread.ts, column-thread.tsx).
// Without the flag nothing changes: tests/side-panel.test.js still runs the
// framed column, and the first test here pins it.
//
// tests/side-panel-native-browser.test.js compares the two in Chromium.
//
// Run with: node --test tests/side-panel-native-thread.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const api = loadTsx('tests/fixtures/side-panel-native-api.ts');

/** The top document beside All workshop threads' list, 1280 wide, at `search`. */
function topWindow(search = '?demo=1') {
  const timers = [];
  const win = {
    location: new URL(`https://homeroom.test/${search}#workshop`),
    history: {
      state: null,
      pushState: () => {},
      replaceState: (s, t, url) => { win.location = new URL(url, win.location.href); },
    },
    matchMedia: (q) => ({ matches: /min-width/.test(q) }),
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    App: {
      user: { id: 1 }, chromeless: false, currentApp: null, currentTab: 'ai',
      _isScreenVisible: (id) => id === 'ai-screen',
    },
  };
  globalThis.window = win;
  globalThis.document = { documentElement: { classList: { contains: () => false } } };
  return win;
}

function cleanup() {
  api._resetForTests();
  delete globalThis.window;
  delete globalThis.document;
}

const REQUEST = 'app/notes-ab12/dev/issues/7';
const CHANGE = 'app/notes-ab12/dev/proposals/55';
const CHANGE_BY_NUMBER = 'app/notes-ab12/dev/changes/12';
const DECISION = 'app/notes-ab12/dev/governance/9';
const CONVERSATION = 'messages/4242';

test('without the flag, the column frames every page as it always has', () => {
  topWindow('?demo=1');
  for (const route of [REQUEST, CHANGE, CHANGE_BY_NUMBER, DECISION]) {
    assert.equal(api.native.nativeThreadOf(route), null, route);
  }
  assert.equal(api.take(REQUEST), true);
  const s = api.sidePanelStore.get();
  assert.equal(s.native, null);
  assert.equal(s.frameSrc, '/?demo=1&panel=1#app/notes-ab12/dev/issues/7');
  assert.equal(api.INITIAL.native, null, 'the prerender has no native thread');
  cleanup();
  assert.equal(api.native.nativeThreadsOn('?thread-host=framed'), false, 'only `native` turns it on');
  assert.equal(api.native.nativeThreadsOn(''), false);
});

test('with the flag, a request, a change and a decision are drawn in the column itself; a conversation is still framed', () => {
  const on = '?demo=1&thread-host=native';
  assert.deepEqual({ ...api.native.nativeThreadOf(REQUEST, on) }, { slug: 'notes-ab12', kind: 'issue', id: 7, pr: null });
  assert.deepEqual({ ...api.native.nativeThreadOf(CHANGE, on) }, { slug: 'notes-ab12', kind: 'proposal', id: 55, pr: null });
  assert.deepEqual({ ...api.native.nativeThreadOf(DECISION, on) }, { slug: 'notes-ab12', kind: 'gov', id: 9, pr: null });
  assert.deepEqual({ ...api.native.nativeThreadOf(CHANGE_BY_NUMBER, on) }, { slug: 'notes-ab12', kind: 'proposal', id: null, pr: 12 },
    'a change by its number: the column reads its session');
  assert.deepEqual({ ...api.native.nativeThreadOf(`${CHANGE_BY_NUMBER}/55`, on) }, { slug: 'notes-ab12', kind: 'proposal', id: 55, pr: 12 },
    'with its session after it, as All workshop threads\' rows name it');
  assert.equal(api.native.nativeThreadOf(CONVERSATION, on), null);
  assert.equal(api.native.nativeThreadOf('app/notes-ab12/workshop', on), null);

  topWindow(on);
  assert.equal(api.take(REQUEST), true);
  let s = api.sidePanelStore.get();
  assert.equal(s.open, true);
  assert.equal(s.frameSrc, null, 'no second copy of the platform');
  assert.deepEqual({ ...s.native }, { slug: 'notes-ab12', kind: 'issue', id: 7, pr: null });
  assert.equal(s.route, REQUEST);
  assert.equal(api.isOpen(), true);
  assert.match(globalThis.window.location.search, /side=app\/notes-ab12\/dev\/issues\/7/, 'a reload brings it back');

  // Another item: the same column, the new thread; Back comes back to the first.
  api.open(CHANGE, null);
  s = api.sidePanelStore.get();
  assert.deepEqual({ ...s.native }, { slug: 'notes-ab12', kind: 'proposal', id: 55, pr: null });
  assert.equal(s.canBack, true);

  // A conversation is framed: a document is booted for it, and the thread goes.
  api.open(CONVERSATION, null);
  s = api.sidePanelStore.get();
  assert.equal(s.native, null);
  assert.equal(s.frameSrc, '/?demo=1&thread-host=native&panel=1#messages/4242');
  assert.equal(api.isOpen(), true);

  // Back from it: the change, drawn in the column again, the frame gone.
  api.back();
  s = api.sidePanelStore.get();
  assert.equal(s.route, CHANGE);
  assert.deepEqual({ ...s.native }, { slug: 'notes-ab12', kind: 'proposal', id: 55, pr: null });
  assert.equal(s.frameSrc, null);

  // Close: the thread goes with the column (its host lets it go).
  api.close();
  s = api.sidePanelStore.get();
  assert.equal(s.open, false);
  assert.equal(s.native, null);
  assert.equal(api.isOpen(), false);
  assert.doesNotMatch(globalThis.window.location.search, /side=/);
  cleanup();
});

test('a thread the column cannot draw itself is framed instead', () => {
  topWindow('?demo=1&thread-host=native');
  api.take(CHANGE_BY_NUMBER);
  assert.ok(api.sidePanelStore.get().native);
  api.frameInstead();
  const s = api.sidePanelStore.get();
  assert.equal(s.native, null);
  assert.equal(s.frameSrc, '/?demo=1&thread-host=native&panel=1#app/notes-ab12/dev/changes/12');
  assert.equal(s.loading, true);
  cleanup();
});

test('the column draws the thread in the shared host, with its own project, keyed by both', () => {
  const panel = read('frontend/src/features/side-panel/side-panel.tsx');
  assert.match(panel, /\{s\.native \? \(\s*<ColumnThread thread=\{s\.native\} \/>\s*\) : s\.frameSrc \? \(\s*<iframe/);
  const column = read('frontend/src/features/side-panel/column-thread.tsx');
  assert.match(column, /<ThreadHost\s+key=\{`\$\{ready\.project\.slug\}:\$\{ready\.item\.kind\}:\$\{ready\.item\.id\}`\}\s+item=\{ready\.item\}\s+project=\{ready\.project\}/,
    'another project\'s #7 is a fresh host');
  assert.match(column, /readOnly: app\.can_collaborate === false/, 'read-only as AppView.readOnly decides it');
  assert.match(column, /const answer = await prefetchChangePage\(thread\.slug, thread\.pr\);/, 'a change by its number: the page\'s own read');
  assert.match(column, /if \(!project \|\| !item\) \{\s*frameInstead\(\);/);
  // AppView answers the host's project from the moment it opens.
  const view = read('public/js/app-view.js');
  assert.match(view, /const own = \(AppView\._devTopic \|\| AppView\._hostProject\) \? AppView\._topicProject : null;/);
  const css = read('public/css/app.css');
  assert.match(css, /\.side-panel-body > \.side-panel-thread \{\s*position: absolute;\s*inset: 0;\s*\}/);
});
