'use strict';

// The community switcher claims the device Back button while it is open:
// Back closes the switcher and leaves the page where it is, instead of
// moving the page underneath it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsx } = require('./lib/render-tsx');

test('Back closes the community switcher before moving the page', () => {
  const listeners = { popstate: [] };
  const state = { current: null };
  const history = {
    get state() { return state.current; },
    set state(v) { state.current = v; },
    pushState(next, _t, url) { state.current = next; if (url) location.href = new URL(url, location.href).href; },
    replaceState(next) { state.current = next; },
    back() {},
  };
  const location = { href: 'https://homeroom.test/app/garden/workshop', search: '', hash: '', pathname: '/app/garden/workshop', origin: 'https://homeroom.test' };
  const win = {
    history, location,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    setTimeout: (fn) => { fn(); return 0; },
    matchMedia: () => ({ matches: false }),
  };
  const prevWindow = global.window;
  const prevFetch = global.fetch;
  const prevDoc = global.document;
  global.window = win;
  global.document = { documentElement: { classList: { contains: () => false } }, querySelectorAll: () => [] };
  global.fetch = async () => ({ ok: true, json: async () => ({ apps: [] }) });
  try {
    const scope = loadTsx('frontend/src/features/workshop/community-scope.ts');
    scope.communityScopeStore.set({ slug: null, info: {}, list: [], totalNeeds: 0, switcher: null, anchor: null });
    scope.openSwitcher('tab');
    assert.equal(scope.communityScopeStore.get().switcher, 'tab', 'the switcher opens');
    assert.equal(win.UsernodeBackStack.size, 1, 'and claims one Back record');
    // A back press: popstate at the same address closes only the switcher.
    for (const fn of listeners.popstate.slice()) fn({ stopImmediatePropagation() {}, });
    assert.equal(scope.communityScopeStore.get().switcher, null, 'Back closes it');
    assert.equal(win.UsernodeBackStack.size, 0, 'the claim is released');
    assert.equal(location.href, 'https://homeroom.test/app/garden/workshop', 'the page stays where it was');
  } finally {
    global.window = prevWindow;
    global.fetch = prevFetch;
    global.document = prevDoc;
  }
});
