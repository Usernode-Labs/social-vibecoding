'use strict';

// The tab record a page change carries (frontend/src/lib/tab-history.ts):
// one same-address history entry per page change, so the browser's Back
// returns to the tab you came from instead of leaving the screen.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const SOURCE = 'frontend/src/lib/tab-history.ts';
const { createTabHistory, TAB_STATE_KEY, SURFACE_TABS } = loadTsx(SOURCE);

/** A stand-in for a window's history: state, pushes and replaces, traversals. */
function fakeWindow(state = null) {
  const entries = [{ state }];
  let at = 0;
  const listeners = new Set();
  const win = {
    history: {
      get state() { return entries[at].state; },
      pushState(next) { entries.splice(at + 1); entries.push({ state: next }); at += 1; },
      replaceState(next) { entries[at].state = next; },
      back() { if (at > 0) { at -= 1; for (const fn of listeners) fn(); } },
    },
    addEventListener(type, fn) { if (type === 'popstate') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'popstate') listeners.delete(fn); },
  };
  return {
    win,
    entries,
    get at() { return at; },
    state() { return entries[at].state; },
    count() { return entries.length; },
    traverse(to) { at = to; for (const fn of listeners) fn(); },
    listeners,
  };
}

test('mark names the entry the page opened on, keeping other state and its own step', () => {
  const f = fakeWindow({ __unDismissDepth: 2, somethingElse: 'kept' });
  const h = createTabHistory(f.win);
  h.mark({ surface: 'project', slug: 'garden', tab: 'status' });
  assert.equal(f.count(), 1, 'never adds an entry');
  assert.deepEqual(f.state()[TAB_STATE_KEY], {
    surface: 'project', slug: 'garden', tab: 'status', from: null, pushed: false,
  });
  assert.equal(f.state().__unDismissDepth, 2, 'the back stack\'s marker survives');
  assert.equal(f.state().somethingElse, 'kept');

  h.push({ surface: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
  assert.equal(f.count(), 2, 'a push adds one');
  // Marking the pushed entry again (the page re-rendered) keeps it a push.
  h.mark({ surface: 'project', slug: 'garden', tab: 'workshop' });
  assert.deepEqual(f.state()[TAB_STATE_KEY], {
    surface: 'project', slug: 'garden', tab: 'workshop', from: 'status', pushed: true,
  });
  assert.equal(f.count(), 2);
});

test('a record for another surface or project starts a fresh step when marked', () => {
  const f = fakeWindow();
  const h = createTabHistory(f.win);
  h.push({ surface: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
  h.mark({ surface: 'project', slug: 'orchard', tab: 'status' });
  assert.deepEqual(f.state()[TAB_STATE_KEY], {
    surface: 'project', slug: 'orchard', tab: 'status', from: null, pushed: false,
  });
});

test('read returns the record, and Back and Forward restore each entry\'s tab', () => {
  const f = fakeWindow();
  const h = createTabHistory(f.win);
  h.mark({ surface: 'project', slug: 'garden', tab: 'status' });
  h.push({ surface: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
  h.push({ surface: 'project', slug: 'garden', tab: 'all', from: 'workshop' });
  assert.equal(h.read().tab, 'all');
  f.traverse(1);
  assert.equal(h.read().tab, 'workshop', 'Back lands on the tab before');
  f.traverse(0);
  assert.equal(h.read().tab, 'status', 'and the one before that');
  f.traverse(2);
  assert.equal(h.read().tab, 'all', 'Forward returns to All items');
});

test('up spends the step below when it is the parent, and replaces otherwise', () => {
  const f = fakeWindow();
  const h = createTabHistory(f.win);
  h.push({ surface: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
  h.push({ surface: 'project', slug: 'garden', tab: 'all', from: 'workshop' });
  h.up({ surface: 'project', slug: 'garden', tab: 'workshop' });
  assert.equal(f.at, 1, 'back() spent the All items step');
  assert.equal(f.count(), 3, 'and left no duplicate entry');
  assert.equal(h.read().tab, 'workshop');

  // No step below (a cold deep link): the current entry is rewritten.
  h.replace({ surface: 'project', slug: 'garden', tab: 'all' });
  h.up({ surface: 'project', slug: 'garden', tab: 'workshop' });
  assert.equal(f.count(), 3, 'replaced, not pushed');
  assert.equal(h.read().tab, 'workshop');
  assert.equal(h.read().pushed, false, 'so the next Back continues outward');
});

test('a dismiss id, another surface or an unknown tab is ignored', () => {
  const f = fakeWindow();
  const h = createTabHistory(f.win);
  h.mark({ surface: 'project', slug: 'garden', tab: 'status' });
  f.state().__unDismissId = 'dialog-1';
  assert.equal(h.read(), null, 'a dialog owns that record');
  delete f.state().__unDismissId;

  h.mark({ surface: 'project', slug: 'garden', tab: 'not-a-tab' });
  assert.equal(h.read().tab, 'status', 'an unknown tab is never written or restored');
  assert.equal(f.state()[TAB_STATE_KEY].tab, 'status');

  f.state()[TAB_STATE_KEY] = { surface: 'communities', slug: null, tab: 'needs', pushed: true };
  const project = h.read();
  assert.equal(project.surface, 'communities');
  assert.deepEqual(SURFACE_TABS.communities, ['status', 'needs']);

  f.state()[TAB_STATE_KEY] = { surface: 'elsewhere', tab: 'status' };
  assert.equal(h.read(), null, 'an unknown surface is ignored');
  f.state()[TAB_STATE_KEY] = { surface: 'communities', tab: 'all' };
  assert.equal(h.read(), null, 'and a tab another surface alone knows');
});

test('listen passes each record for its surface, and not the other surface\'s', () => {
  const f = fakeWindow();
  const h = createTabHistory(f.win);
  const seen = [];
  const off = h.listen('communities', (rec) => seen.push(rec.tab));
  h.mark({ surface: 'communities', slug: null, tab: 'status' });
  h.push({ surface: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
  f.traverse(0);
  assert.deepEqual(seen, ['status'], 'the project record is not the Communities screen\'s');
  h.push({ surface: 'communities', slug: null, tab: 'needs', from: 'status' });
  f.traverse(0);
  f.traverse(1);
  assert.deepEqual(seen, ['status', 'status', 'needs']);
  off();
  f.traverse(0);
  assert.equal(seen.length, 3, 'stopped after its teardown');
});

test('no window and the side panel write nothing', () => {
  const h = createTabHistory(null);
  h.mark({ surface: 'project', slug: 'garden', tab: 'status' });
  h.push({ surface: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
  h.up({ surface: 'project', slug: 'garden', tab: 'status' });
  assert.equal(h.read(), null);
  assert.equal(typeof h.listen('project', () => {}), 'function');

  const f = fakeWindow();
  const wasDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document') ? globalThis.document : null;
  globalThis.document = { documentElement: { classList: { contains: (c) => c === 'in-side-panel' } } };
  try {
    const panel = createTabHistory(f.win);
    panel.mark({ surface: 'project', slug: 'garden', tab: 'status' });
    panel.push({ surface: 'project', slug: 'garden', tab: 'workshop', from: 'status' });
    assert.equal(f.count(), 1, 'the side panel adds no step');
    assert.equal(f.listeners.size, 0, 'and listens to nothing');
  } finally {
    if (wasDoc) globalThis.document = wasDoc;
    else delete globalThis.document;
  }
});
