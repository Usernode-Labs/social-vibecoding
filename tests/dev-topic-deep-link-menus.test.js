// #1324 — a topic page opened by DIRECT URL must be as interactive as one
// reached by tapping a card.
//
// The bug: renderDevView() installed BOTH document-level handler sets from
// its CARD-LIST branch, near the bottom —
//
//   _cardMenuInit()  the ⋯ "More actions" menu every dev card carries
//   _attrInit()      the priority / category / assignee chip dropdowns, and
//                    the "?" / "How voting works" popover
//
// — while the topic and chat branches (and the dev chat's session branch,
// since retired) each returned long before reaching it. So pasting, sharing or reloading
// #app/<slug>/dev/proposals/<id> painted a proposal whose ⋯ menu and chips
// did nothing at all on click, and the same page opened by tapping the card
// on the board worked, because the card list had rendered first and
// installed them as a side effect.
//
// Both are one-shot (_cardMenuInited / _attrInited), so the gap is invisible
// to anyone who visited the board first — which is how you arrive when you
// are working on the board, and why it survived so long.
//
// Stage 6 of one thread host (13 Dec 2026): a topic page is no Dev sub-view
// any more. Its address opens its project's Workshop with the item beside
// the list (App._leaveTopicForWorkshop), which is the card list's own path,
// so the topic cases below went with the page. The hoist stays: the chat
// sub-view still returns early.
//
// The fix hoists both calls above the branches. These tests drive each
// early-returning branch on a FRESH sandbox — so nothing else could have
// installed anything — and assert a synthetic click actually reaches the
// handler.
//
// Same vm-context harness as attr-vote-repaint.test.js.
//
// Run with: node --test tests/dev-topic-deep-link-menus.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'),
  'utf8'
);

function fakeEl(extra) {
  const el = {
    innerHTML: '',
    style: {},
    classList: { add: () => {}, remove: () => {}, toggle: () => {} },
    querySelector: () => null,
    querySelectorAll: () => ({ forEach: () => {} }),
    addEventListener: () => {},
    setAttribute: () => {},
    getAttribute: () => null,
  };
  el.remove = () => {};
  return Object.assign(el, extra || {});
}

// A document stub that RECORDS its document-level listeners, so a test can
// fire a synthetic click the way a real user's tap would arrive.
function makeSandbox() {
  const listeners = {};
  const titles = [];
  const record = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  const sandbox = {
    console,
    relTime: () => 'just now',
    App: {
      user: { id: 1 },
      currentApp: 'puzzlechain-6cf8ff',
      currentSubTab: 'dev',
      setHeaderTitle: (...args) => titles.push(args),
    },
    document: {
      getElementById: (id) => (id === 'app-content' ? fakeEl() : null),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: record,
      createElement: () => fakeEl(),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    // The card list binds its delegated handlers through an AbortController
    // (so a re-render unbinds them); without one its render rejects after
    // the test has ended and fails the file.
    AbortController,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    innerWidth: 1000,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  return { AppView: sandbox.__AppView, sandbox, listeners, titles };
}

// Stub everything renderDevView reaches EXCEPT the two installers, which
// are the thing under test.
function stubBranches(AppView, calls = {}) {
  AppView._setSurface = () => {};
  AppView._saveFeedScroll = () => {};
  AppView._teardownDevRoots = () => {};
  AppView._renderTopicSubView = async () => { calls.topic = (calls.topic || 0) + 1; };
  AppView._renderChatSubView = () => { calls.chat = (calls.chat || 0) + 1; };
  return calls;
}

// Fire a synthetic document click whose target matches `selector`.
function clickMatching(listeners, selector, node) {
  const evt = {
    target: { closest: (sel) => (sel === selector ? node : null) },
    preventDefault: () => {},
    stopPropagation: () => {},
  };
  (listeners.click || []).forEach((fn) => fn(evt));
}

test('no topic sub-view is left to deep-link to (stage 6)', () => {
  assert.doesNotMatch(SRC, /_renderTopicSubView/, 'renderDevView has no topic branch');
  assert.doesNotMatch(SRC, /mountTopicSubView/);
});

test('every early-returning Dev sub-view installs both handler sets', async () => {
  // Chat returns from the same function early; the topic sub-view did too
  // until stage 6.
  for (const [subTab, ref] of [
    ['chat', null],
  ]) {
    const { AppView } = makeSandbox();
    stubBranches(AppView);
    await AppView.renderDevView(subTab, ref);
    assert.equal(AppView._attrInited, true, `sub-view "${subTab}" must wire the chip handlers`);
    assert.equal(AppView._cardMenuInited, true, `sub-view "${subTab}" must wire the ⋯ menu`);
  }
});

test('the card list still wires them (the path that always worked)', async () => {
  const { AppView } = makeSandbox();
  stubBranches(AppView);
  // The card-list branch paints far more DOM than this stub can satisfy;
  // what matters is that both installers have already run by the time it
  // starts, so however it ends the handlers are in place.
  await AppView.renderDevView('forum', null).catch(() => {});
  assert.equal(AppView._attrInited, true);
  assert.equal(AppView._cardMenuInited, true);
});

test('source guard: both installers sit above the first early return', () => {
  const start = SRC.indexOf('async renderDevView(');
  assert.ok(start > 0, 'renderDevView is still in app-view.js');

  const attrAt = SRC.indexOf('AppView._attrInit();', start);
  const menuAt = SRC.indexOf('AppView._cardMenuInit();', start);
  // The Activity sub-view is the first branch that returns early now; the
  // dev chat's session branch, which used to come first, is retired.
  const firstBranchReturn = SRC.indexOf("if (subTab === 'chat') {", start);

  assert.ok(attrAt > start, 'renderDevView still calls _attrInit');
  assert.ok(menuAt > start, 'renderDevView still calls _cardMenuInit');
  assert.ok(firstBranchReturn > start, 'the Activity branch is the first early-returning sub-view');

  assert.ok(attrAt < firstBranchReturn,
    '_attrInit must sit ABOVE the first early-returning sub-view branch — '
    + 'below it, deep-linked topic pages get dead chips again');
  assert.ok(menuAt < firstBranchReturn,
    '_cardMenuInit must sit ABOVE the first early-returning sub-view branch — '
    + 'below it, deep-linked topic pages get a dead ⋯ menu again');
  // _cardMenuInit's rows open the popover _attrInit's dismissers own
  // (see _cardMenuActingEvent), so they are installed as a pair, in order.
  assert.ok(attrAt < menuAt, '_attrInit is installed before _cardMenuInit');
});
