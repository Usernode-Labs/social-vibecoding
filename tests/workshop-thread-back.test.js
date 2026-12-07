'use strict';

// 7 Dec 2026: a Workshop thread's address, and Back.
//
// What this pins:
//   1. `threadRefused`: only 401, 403 and 404 (or a conversation-level
//      `threadGone: 'missing'`) mean a thread will never open. A 5xx, a 429,
//      a timeout or being offline keeps it open with Try again.
//   2. The history the fixes build, on a fake window and the real
//      `createBackStack`:
//      - a phone arrival that is refused: one press of Back leaves the page;
//      - a phone arrival that opens and is closed: Back leaves, the thread
//        does not reopen;
//      - a wide window: Back closes the thread and leaves /workshop, and
//        Back again leaves the page;
//      - a New chat whose first message wrote the address first: the claim
//        still sits at /workshop and spends cleanly.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadTsx } = require('./lib/render-tsx');

const helpers = loadTsx('frontend/src/features/dev-board/workshop/thread-address.ts');
const { createBackStack } = loadTsx('frontend/src/lib/back-stack.ts');
const { threadRefused } = loadTsx('frontend/src/features/dev-board/list/beside-chat.tsx');

// ── 1. What counts as a refusal ─────────────────────────────────────────

test('only a refusal means a thread cannot open', () => {
  for (const status of [401, 403, 404]) {
    assert.equal(threadRefused({ errorStatus: status }, {}), true, `${status} is a refusal`);
  }
  for (const status of [500, 502, 429, 0, null, undefined]) {
    assert.equal(threadRefused({ errorStatus: status }, {}), false, `${String(status)} is passing`);
  }
  // No reply-thread state of its own: the conversation-level read decides.
  assert.equal(threadRefused(null, { threadGone: 'missing' }), true);
  assert.equal(threadRefused(undefined, { threadErrorStatus: 403 }), true);
  assert.equal(threadRefused(null, { threadErrorStatus: 401 }), true);
  assert.equal(threadRefused(null, { threadErrorStatus: 404 }), true);
  assert.equal(threadRefused(null, { threadErrorStatus: 500 }), false);
  assert.equal(threadRefused(null, { threadGone: null, threadError: 'Couldn’t load' }), false,
    'an error with no status (offline, a timeout) is passing');
  assert.equal(threadRefused(null, {}), false);
});

// ── 2. The messages store keeps why a read failed ───────────────────────

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Load the messages store against a stub API, with the DOM seams it registers on. */
function loadStore(listThread) {
  const handlers = new Map();
  const docHandlers = new Map();
  const conversation = {
    id: 77, kind: 'direct', homeroomBot: true, membershipStatus: 'member',
    members: [], unreadCount: 0, title: 'Homeroom bot',
  };
  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; this.name = 'MessagesApiError'; }
  }
  const api = new Proxy({
    strictId: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null),
    async listConversations() { return { conversations: [conversation] }; },
    async getConversation() { return conversation; },
    listThread,
    keptConversations: () => null,
    keptConversation: () => null,
    forgetKeptConversation: () => {},
    MessagesApiError: ApiError,
  }, { get: (t, k) => (k in t ? t[k] : () => { throw new Error(`api.${String(k)} not stubbed`); }) });
  const win = {
    location: { hash: '', pathname: '/app/garden/workshop/thread/5', search: '' },
    history: { replaceState: () => {}, state: null },
    addEventListener: (type, fn) => handlers.set(type, fn),
    removeEventListener: () => {},
  };
  const document = {
    addEventListener: (type, fn) => docHandlers.set(type, fn),
    removeEventListener: () => {},
    visibilityState: 'visible',
  };
  const install = (name, value) => {
    const had = Object.prototype.hasOwnProperty.call(globalThis, name);
    const was = globalThis[name];
    globalThis[name] = value;
    return () => { if (had) globalThis[name] = was; else delete globalThis[name]; };
  };
  const restoreWindow = install('window', win);
  const restoreDocument = install('document', document);
  const store = loadTsx('frontend/src/features/messages/store.ts', { stubs: { './api': api } });
  const cleanup = store.initializeMessagesStore();
  return {
    store, api, ApiError, handlers,
    restore: () => { cleanup(); restoreDocument(); restoreWindow(); },
  };
}

test('a thread read keeps the status that failed it, so a refusal differs from a 5xx', async () => {
  let fail = null;
  let ApiError = null;
  const loaded = loadStore(async (_id, rootId) => {
    if (fail) throw new ApiError(fail, 'no');
    return { root: { id: rootId, sender: { id: 2, bot: true }, content: 'Hello', createdAt: 'now' }, messages: [], nextBefore: null, discussion: null, firstUnreadId: null };
  });
  ApiError = loaded.ApiError;
  const { store, restore } = loaded;
  try {
    store.embed(77, { threadRootId: 5, focusMessageId: null }, { threadsOnly: true, host: 'workshop' });
    await settle(); await settle();
    fail = 500;
    await store.loadReplyThread(77, 5, true);
    assert.equal(store.messagesSnapshot().thread.errorStatus, 500);
    fail = 404;
    await store.loadReplyThread(77, 5, true);
    assert.equal(store.messagesSnapshot().thread.errorStatus, 404);
    fail = null;
    await store.loadReplyThread(77, 5, true);
    assert.equal(store.messagesSnapshot().thread.errorStatus, null, 'a good read clears it');
  } finally {
    restore();
  }
});

test('the online event re-reads a thread whose read failed', async () => {
  let calls = 0;
  const { store, handlers, restore } = loadStore(async () => {
    calls += 1;
    const err = new Error('down');
    err.status = 503;
    throw err;
  });
  try {
    store.embed(77, { threadRootId: 5, focusMessageId: null }, { threadsOnly: true, host: 'workshop' });
    await settle(); await settle();
    assert.ok(store.messagesSnapshot().thread?.error, 'the read failed');
    const before = calls;
    handlers.get('online')();
    await settle(); await settle();
    assert.ok(calls > before, 'and is asked for again when the connection comes back');
  } finally {
    restore();
  }
});

// ── 3. History ──────────────────────────────────────────────────────────

const ORIGIN = 'https://homeroom.test';

function fakeWindow(start) {
  const entries = [{ url: new URL(start, ORIGIN), state: null }];
  let at = 0;
  const here = () => entries[at].url;
  return {
    entries,
    get at() { return at; },
    location: {
      get href() { return here().href; },
      get pathname() { return here().pathname; },
      get search() { return here().search; },
      get hash() { return here().hash; },
    },
    history: {
      get state() { return entries[at].state; },
      pushState(state, _title, url) {
        entries.splice(at + 1);
        entries.push({
          url: url == null ? here() : new URL(url, here()),
          state: state == null ? null : structuredClone(state),
        });
        at += 1;
      },
      replaceState(state, _title, url) {
        entries[at] = {
          url: url == null ? here() : new URL(url, here()),
          state: state == null ? null : structuredClone(state),
        };
      },
      back() { if (at > 0) at -= 1; },
      forward() { if (at < entries.length - 1) at += 1; },
    },
  };
}

function withWindow(win, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const was = globalThis.window;
  globalThis.window = win;
  try { return fn(); } finally {
    if (had) globalThis.window = was; else delete globalThis.window;
  }
}

/** The browser's own popstate after a traversal that moved back one entry. */
function pressBack(win, stack) {
  win.history.back();
  return stack.handlePopstate();
}

/** Deliver the popstate of a traversal the stack spent itself (history.back()). */
function settleSpent(stack) {
  return stack.handlePopstate();
}

const path = (win) => win.entries[win.at].url.pathname;

/** The address N a router arrival leaves, then the over-chat claim and follow. */
function arriveOver(win, stack, slug, rootId) {
  helpers.restoreThreadAddress(slug);
  const release = stack.push(() => true);
  assert.ok(helpers.followThreadAddress(slug, rootId), 'the claim follows the thread');
  return release;
}

test('phone, an address that cannot open: one Back leaves the page', () => {
  const win = fakeWindow('/app/garden/workshop');
  win.history.pushState(null, '', '/app/garden/workshop/thread/5'); // the router's entry N
  const stack = createBackStack(win);
  withWindow(win, () => {
    const release = arriveOver(win, stack, 'garden', 5);
    assert.equal(path(win), '/app/garden/workshop/thread/5');
    assert.equal(win.at, 2, 'N + the Back record');
    // The thread is refused: closeThread puts /workshop back and the surface leaves.
    helpers.restoreThreadAddress('garden');
    release();
    settleSpent(stack);
    assert.equal(stack.size, 0);
    assert.equal(win.at, 1, 'the claim was spent, not left behind');
    assert.equal(path(win), '/app/garden/workshop', 'N now reads the Workshop');
    // One press of Back leaves the page; the router notes no arrival.
    assert.equal(pressBack(win, stack), false);
    assert.equal(win.at, 0);
  });
});

test('phone, an address that opens and is closed: Back leaves, the thread does not reopen', () => {
  const win = fakeWindow('/app/garden/workshop');
  win.history.pushState(null, '', '/app/garden/workshop/thread/5');
  const stack = createBackStack(win);
  withWindow(win, () => {
    const release = arriveOver(win, stack, 'garden', 5);
    // The thread loads; the person closes it with its ✕ (or the list button).
    helpers.restoreThreadAddress('garden');
    release();
    settleSpent(stack);
    assert.equal(stack.size, 0);
    assert.equal(win.at, 1);
    assert.equal(path(win), '/app/garden/workshop');
    // Back leaves rather than reopening the thread.
    assert.equal(pressBack(win, stack), false);
    assert.equal(win.at, 0);
  });
});

test('wide window, a thread opened from a row: Back closes it and Back again leaves', () => {
  const win = fakeWindow('/app/home');
  win.history.pushState(null, '', '/app/garden/workshop'); // the row's page
  const stack = createBackStack(win);
  withWindow(win, () => {
    let rootClosed = false;
    // The wide claim: restore (a no-op here), push at /workshop, follow.
    assert.equal(helpers.restoreThreadAddress('garden'), false);
    const release = stack.push(() => { rootClosed = true; helpers.restoreThreadAddress('garden'); return true; });
    assert.ok(helpers.followThreadAddress('garden', 5));
    assert.equal(win.at, 2);
    assert.equal(path(win), '/app/garden/workshop/thread/5');
    // Back closes the thread and leaves /workshop; the page does not move.
    assert.equal(pressBack(win, stack), true);
    assert.equal(rootClosed, true);
    assert.equal(win.at, 1);
    assert.equal(path(win), '/app/garden/workshop');
    assert.equal(stack.size, 0);
    release(); // the surface's own cleanup finds the entry already spent
    assert.equal(win.at, 1, 'no second traversal');
    // Back again leaves the page.
    assert.equal(pressBack(win, stack), false);
    assert.equal(win.at, 0);
  });
});

test('wide window, a New chat that wrote the address first: the claim still spends cleanly', () => {
  const win = fakeWindow('/app/home');
  win.history.pushState(null, '', '/app/garden/workshop');
  const stack = createBackStack(win);
  withWindow(win, () => {
    // The first message made a thread and its follow wrote the address in place.
    assert.ok(helpers.followThreadAddress('garden', 9));
    assert.equal(path(win), '/app/garden/workshop/thread/9');
    // The claim puts the record at /workshop before following the thread.
    assert.equal(helpers.restoreThreadAddress('garden'), true);
    const release = stack.push(() => { helpers.restoreThreadAddress('garden'); return true; });
    assert.ok(helpers.followThreadAddress('garden', 9));
    assert.equal(win.at, 2);
    assert.equal(win.entries[2].url.pathname, '/app/garden/workshop/thread/9');
    assert.equal(win.entries[1].url.pathname, '/app/garden/workshop', 'the record itself sits at /workshop');
    assert.equal(pressBack(win, stack), true);
    assert.equal(win.at, 1);
    assert.equal(path(win), '/app/garden/workshop');
    assert.equal(stack.size, 0);
    release();
    assert.equal(pressBack(win, stack), false);
    assert.equal(win.at, 0);
  });
});
