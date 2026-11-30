'use strict';

// #7294: reading a notification keeps the bell clear.
//
// The bell's count is painted from this module. Opening a row already clears
// the unread count in memory and repaints the badge, but the sheet refreshes
// on open (notifications-sheet-controller.js `onOpen`). When that refresh's
// GET was answered before the read's POST committed, its reply landed after
// the optimistic clear carrying the older account-wide `unread` and an
// unread row, so the bell went back to 1 and sat there until a full reload.
//
// The fix marks a local-read sequence and an in-flight count. `refresh()`
// captures both before its fetch and sets the whole reply aside when a read
// began after it started (or was running when it did), then asks once more:
// immediately when no read is running, otherwise from `_endLocalRead` when
// the last read settles. A `_refreshAfterRead` flag holds the queued read.
//
// Harness shape mirrors tests/notifications-unread-paging.test.js: the REAL
// shipped methods are extracted by regex and rebuilt as callables over stubs.
//
// Run with: node --test tests/notifications-refresh-after-read.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const FE_SRC = read('frontend/src/features/notifications/notifications.js');

// Pull a 2-space-indented object method's body out of the source so it can
// be rebuilt as a standalone callable closing over injected stubs.
function methodBody(name) {
  const re = new RegExp(name + '\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n  \\},');
  const m = FE_SRC.match(re);
  assert.ok(m, name + '() definition found in notifications.js');
  return m[1];
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// A fetch whose replies the test hands back by resolving the call it wants,
// so a refresh's reply can be made to land before or after a read's POST.
function makeDeferredFetch() {
  const calls = [];
  const fetch = (url, init) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    calls.push({ url: String(url), init, promise, resolve });
    return promise;
  };
  return { calls, fetch };
}

const reply = (payload, ok = true) => ({
  ok,
  json: async () => payload,
});

// Settle the event loop a few times so a rebuilt async method can run to
// its next await without the test having to await a floating promise.
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

function buildController(state) {
  const N = {
    items: state.items.map((n) => ({ ...n })),
    invites: [],
    saved: [],
    savedNotifications: [],
    unread: state.unread,
    messageUnread: state.messageUnread || 0,
    hasMore: false,
    nextBefore: null,
    unreadHasMore: false,
    unreadNextBefore: null,
    refreshTick: 0,
    _refreshGeneration: 0,
    _localReadSeq: 0,
    _readsInFlight: 0,
    _refreshAfterRead: false,
    _networkFreshnessFloor: false,
    _shown: (n) => !!n,
    _maybeShotOpen() {},
    _renderBadge() { N.badgeRenders = (N.badgeRenders || 0) + 1; },
    _renderList() { N.listRenders = (N.listRenders || 0) + 1; },
    _renderSaved() {},
    _renderInvites() {},
    // One row, no conversation run: enough for every clear below.
    _rowMembers(id) {
      const item = N.items.find((n) => n.id === id);
      return item ? [item] : [];
    },
  };
  N._beginLocalRead = new Function('Notifications', methodBody('_beginLocalRead')).bind(null, N);
  N._endLocalRead = new Function('Notifications', methodBody('_endLocalRead')).bind(null, N);
  N.refresh = (options) =>
    new AsyncFunction('Notifications', 'options', methodBody('refresh'))(N, options);
  N._markOneRead = (id) =>
    new AsyncFunction('Notifications', 'id', methodBody('_markOneRead'))(N, id);
  N._markIdsRead = (ids) =>
    new AsyncFunction('Notifications', 'ids', methodBody('_markIdsRead'))(N, ids);
  N.clearNotification = (id, groupIds) =>
    new AsyncFunction('Notifications', 't', 'id', 'groupIds', methodBody('clearNotification'))(
      N, (key) => key, id, groupIds,
    );
  return N;
}

// The real method bodies refer to these only for words and unrelated taps.
global.location = { search: '' };
global.window = {
  GroupChat: { reconcileDotsFromNotifications() {} },
  PlatformUI: { toast() {} },
};

const FEED = (unread, rows) => ({
  notifications: rows,
  pendingInvites: [],
  savedMessages: [],
  savedNotifications: [],
  unread,
  messageUnread: 0,
  hasMore: false,
  nextBefore: null,
});

const row = (id) => ({ id, kind: 'mention', readAt: null, createdAt: '2026-01-01T00:00:00Z' });

test('a refresh that started before a read cannot put the bell back', async () => {
  const { calls, fetch } = makeDeferredFetch();
  global.fetch = fetch;
  const N = buildController({ unread: 1, items: [row(7)] });

  // The sheet's onOpen refresh starts, holding the old count of 1.
  const refreshStart = N.refresh();
  assert.equal(calls.length, 1, 'the refresh issues its GET');
  assert.match(calls[0].url, /\/api\/notifications\?limit=100/);

  // The person opens the one unread row: it flips read and the bell falls
  // to zero straight away, then the read's POST is sent.
  const readStart = N._markOneRead(7);
  assert.equal(calls.length, 2, 'the read issues its POST');
  assert.match(calls[1].url, /\/api\/notifications\/read$/);
  assert.equal(N.unread, 0, 'the optimistic clear takes one off at once');
  assert.ok(N.items[0].readAt, 'and the row is read in the list');

  // The read's POST answers with the server's truth after it committed.
  calls[1].resolve(reply({ unread: 0, messageUnread: 0 }));
  assert.equal(await readStart, true);

  // The original refresh now lands with its older figure and an unread row.
  calls[0].resolve(reply(FEED(1, [row(7)])));
  assert.equal(await refreshStart, false, 'the stale reply is set aside');

  // The bell stays clear, and the opened row keeps its dot off.
  assert.equal(N.unread, 0, 'the old count never comes back');
  assert.ok(N.items[0].readAt, 'the row stays read');
  assert.equal(N.items.length, 1);

  // It asks again straight away rather than leaving the count stale.
  assert.equal(calls.length, 3, 'one follow-up refresh is fetched');
  assert.match(calls[2].url, /\/api\/notifications\?limit=100/);
  // That follow-up's reply is the truth and is adopted.
  calls[2].resolve(reply(FEED(0, [{ ...row(7), readAt: '2026-01-01T00:00:01Z' }])));
  await flush();
  assert.equal(N.unread, 0);
});

test('a refresh running while a read is in flight waits for the read to settle', async () => {
  const { calls, fetch } = makeDeferredFetch();
  global.fetch = fetch;
  const N = buildController({ unread: 1, items: [row(7)] });

  // The read starts first (a push tap or a second row), POST in flight.
  const readStart = N._markOneRead(7);
  assert.equal(calls.length, 1);
  assert.equal(N._readsInFlight, 1);

  // A refresh now starts while that read is running — its answer cannot be
  // trusted however it was produced.
  const refreshStart = N.refresh();
  assert.equal(calls.length, 2);

  // The refresh lands BEFORE the read's POST answers, with the old count.
  calls[1].resolve(reply(FEED(1, [row(7)])));
  assert.equal(await refreshStart, false);
  assert.equal(N.unread, 0, 'the optimistic clear is untouched');
  assert.ok(N.items[0].readAt, 'and the row is still read');
  assert.equal(N._refreshAfterRead, true, 'a refresh is queued for the read to settle');
  assert.equal(calls.length, 2, 'nothing is fetched yet while the read runs');

  // The read settles; its queued refresh runs straight away.
  calls[0].resolve(reply({ unread: 0, messageUnread: 0 }));
  assert.equal(await readStart, true);
  assert.equal(calls.length, 3, 'the queued refresh is fetched once the read settles');
  assert.equal(N._refreshAfterRead, false, 'the queue is cleared');
  calls[2].resolve(reply(FEED(0, [{ ...row(7), readAt: '2026-01-01T00:00:01Z' }])));
  await flush();
  assert.equal(N.unread, 0);
});

test('the same race through a swipe or × clear keeps the bell clear', async () => {
  const { calls, fetch } = makeDeferredFetch();
  global.fetch = fetch;
  const N = buildController({ unread: 1, items: [row(7)] });

  // A swipe clears the row: it flips read, the bell falls to zero, and the
  // clear's one request is sent.
  const clearStart = N.clearNotification(7);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/notifications\/read$/);
  assert.equal(N.unread, 0);
  assert.ok(N.items[0].readAt);

  // The sheet's open refresh lands holding the older figure.
  const refreshStart = N.refresh();
  assert.equal(calls.length, 2);
  calls[1].resolve(reply(FEED(1, [row(7)])));
  assert.equal(await refreshStart, false);
  assert.equal(N.unread, 0, 'the clear is not overwritten');
  assert.ok(N.items[0].readAt, 'the cleared row stays read');
  assert.equal(N._refreshAfterRead, true);

  // The clear's request answers; the queued refresh is fetched.
  calls[0].resolve(reply({ unread: 0, messageUnread: 0 }));
  assert.equal(await clearStart, true);
  assert.equal(calls.length, 3);
  assert.equal(N._refreshAfterRead, false);
  calls[2].resolve(reply(FEED(0, [{ ...row(7), readAt: '2026-01-01T00:00:01Z' }])));
  await flush();
  assert.equal(N.unread, 0);
});

test('a refresh with no read around it still adopts the server count', async () => {
  const { calls, fetch } = makeDeferredFetch();
  global.fetch = fetch;
  const N = buildController({ unread: 0, items: [] });

  const start = N.refresh();
  assert.equal(calls.length, 1);
  calls[0].resolve(reply(FEED(3, [row(1), row(2), row(3)])));
  assert.equal(await start, true, 'an ordinary refresh lands');
  assert.equal(N.unread, 3, 'and adopts the count as before');
  assert.equal(N.items.length, 3);
  assert.equal(calls.length, 1, 'no follow-up is fetched');
});

test('a read that fails still runs the refresh it set aside', async () => {
  const { calls, fetch } = makeDeferredFetch();
  global.fetch = fetch;
  const N = buildController({ unread: 1, items: [row(7)] });

  const readStart = N._markOneRead(7);
  const refreshStart = N.refresh();
  assert.equal(calls.length, 2);

  // The refresh lands while the read is in flight: it is set aside.
  calls[1].resolve(reply(FEED(1, [row(7)])));
  assert.equal(await refreshStart, false);
  assert.equal(N._refreshAfterRead, true);

  // The read is refused. Ending it still runs the queued refresh, so the
  // bell takes the server's truth even though the clear did not take.
  calls[0].resolve(reply({}, false));
  assert.equal(await readStart, false, 'the refused read says so');
  assert.equal(calls.length, 3, 'the queued refresh still runs');
  assert.equal(N._refreshAfterRead, false);
  calls[2].resolve(reply(FEED(1, [row(7)])));
  await flush();
  assert.equal(N.unread, 1, 'the server truth comes back');
});

test('every way into a row reaches _markOneRead through _onItemClick', () => {
  // A phone's push tap (openById) and the sheet's row click both go through
  // the one click router, which is what marks the row read and starts the
  // local-read bracket.
  assert.match(FE_SRC, /async openById\(rawId\)[\s\S]*?Notifications\._onItemClick\(id\)/,
    'a push open reuses the row click');
  assert.match(FE_SRC, /_onItemClick\(id\)\s*\{[\s\S]*?Notifications\._markOneRead\(id\)/,
    'the row click marks the row read');
});
