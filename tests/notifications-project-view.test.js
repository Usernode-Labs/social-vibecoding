'use strict';

// #7884: the notifications sheet showing ONE project, in the shell.
//
// `#notifications?app=<slug>` opens the sheet on that project's notifications
// alone, with a line naming the project and "Show all". The project's rows
// are a list of their own (features/notifications/notifications-project.js)
// beside the account's feed, and what is pinned here is that the two never
// bleed into each other:
//
//  1. Opening, paging, marking read and leaving the project's list leave the
//     feed's rows, its cursors and the bell's number as they were.
//  2. A row in both lists is one object, so a read in one is a read in both;
//     a row only the project's list holds is still opened, cleared and saved
//     by the controller's own actions.
//  3. A live row enters the project's list only when it is that project's.
//  4. The address: the router hands the slug to the sheet, and a signed-out
//     visitor's link is remembered whole.
//  5. "Mark all read" clears what the project's Unread tab lists and counts,
//     and its button, its number and its request agree.
//  6. A request that is overtaken (by a first-page read, a live row, a local
//     read, the feed's own read, "Show all", another project) never leaves a
//     flag up, never puts an older answer over a newer one, and is reconciled
//     against what was on screen when it was made. Each of these answers its
//     requests in an order the test chooses.
//  7. An opening on one project does not read the feed, so a paged ordinary
//     sheet comes back from "Show all" as it was.
//
// The REAL shipped sources run here: both classic scripts in one vm, the
// sheet's controller over a stand-in for lib/sheet, the sheet itself drawn
// to HTML from the stores those lists fill, and app.js's router.
//
// Run with: node --test tests/notifications-project-view.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { legacyScript } = require('./lib/legacy-script');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const DIR = 'frontend/src/features/notifications/';
const FEED_SRC = read(`${DIR}notifications.js`).replace(/^import \{ agoStamp \}.*$/m, '');
const PROJECT_SRC = read(`${DIR}notifications-project.js`);
const SHEET_SRC = read(`${DIR}notifications-sheet.tsx`);
const { agoStamp } = loadTsx('frontend/src/lib/timestamp.ts');
const { createStore } = loadTsx('frontend/src/lib/plain-store.js');

// ── the two lists, in one vm ───────────────────────────────────────────

const row = (id, extra = {}) => ({
  id, kind: 'check_failed', appId: 31, appSlug: 'notes', appName: 'Notes', readAt: null,
  createdAt: new Date(Date.UTC(2026, 2, 1, 0, 0, 0) - id * 60_000).toISOString(), ...extra,
});
// What the vm built, as this realm's own values, so it compares by value.
const plain = (value) => JSON.parse(JSON.stringify(value));
// An answer is fresh objects every time, as one off the network is.
const reply = (payload, ok = true) => ({ ok, json: async () => plain(payload) });
// Every promise that can run now has run (a macrotask later).
const settle = () => new Promise((resolve) => setImmediate(resolve));

function makeEnv({ sheetOpen = true } = {}) {
  const calls = [];
  const toasts = [];
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    Date, JSON, Math, Set, Map, Promise, Number, String, Array, Object, URLSearchParams,
    location: { search: '', hash: '' },
    document: { title: 'Homeroom', getElementById: () => null, addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    agoStamp,
    PlatformI18n: englishPlatformI18n(),
    PlatformUI: { toast: (text) => toasts.push(text), isTouch: () => false },
    NotificationsSheet: { isOpen: () => sheetOpen },
    // Each request waits for the test to answer it, so an answer can be made
    // to land before or after something else.
    fetch: (url, init) => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      calls.push({ url: String(url), init, answer: (payload, ok) => resolve(reply(payload, ok)) });
      return promise;
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(FEED_SRC, sandbox);
  vm.runInContext(PROJECT_SRC, sandbox);
  const N = sandbox.Notifications;
  const P = N._project;
  N._store = createStore({ screenList: null, badgeTotal: 0 });
  P._store = createStore({ screenList: null, badgeTotal: 0, name: null, loaded: false });
  return { N, P, calls, toasts, sandbox };
}

// The account's feed as a first page left it: two projects' rows and one of
// nobody's, a cursor, and the bell's count.
function seedFeed(N) {
  N.items = [row(1), row(2, { appId: 44, appSlug: 'maps', appName: 'Maps' }), row(3, { appId: null, kind: 'friend_request' })];
  N.unread = 3;
  N.messageUnread = 0;
  N.hasMore = true;
  N.nextBefore = { createdAt: 'feed-cursor', id: 3 };
  N.unreadHasMore = true;
  N.unreadNextBefore = { createdAt: 'feed-unread-cursor', id: 3 };
  N.refreshTick = 4;
  N._refreshGeneration = 9;
  N._renderBadge();
  N._renderList();
}

const feedSnapshot = (N) => JSON.stringify({
  items: N.items, unread: N.unread, messageUnread: N.messageUnread, hasMore: N.hasMore,
  nextBefore: N.nextBefore, unreadHasMore: N.unreadHasMore, unreadNextBefore: N.unreadNextBefore,
  badge: N._store.get().badgeTotal, list: N._store.get().screenList.map((v) => v.id),
});

const FIRST_PAGE = {
  // 1 is in the feed too; 7 and 8 are older than anything the feed paged in.
  notifications: [row(1), row(7), row(8, { readAt: '2026-01-01T00:00:00.000Z' })],
  hasMore: true,
  nextBefore: { createdAt: 'project-cursor', id: 8 },
  unread: 5,
  messageUnread: 1,
  project: { id: 31, slug: 'notes', name: 'Notes' },
};

async function openProject(env, page = FIRST_PAGE) {
  const opened = env.P.open('notes');
  const call = env.calls[env.calls.length - 1];
  call.answer(page);
  await opened;
  return call;
}

test('opening a project reads it with ?app= and leaves the feed, its cursors and the bell alone', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  const before = feedSnapshot(N);
  const feedItems = N.items;

  const call = await openProject(env);
  assert.equal(call.url, '/api/notifications?limit=100&app=notes');
  assert.equal(env.calls.length, 1, 'one read, and it is not the feed\'s');

  assert.equal(N.items, feedItems, 'the feed still holds its own array');
  assert.equal(feedSnapshot(N), before, 'rows, both cursors, the count and the bell\'s number are as they were');

  const shown = P._store.get();
  assert.deepEqual(plain(shown.screenList.map((v) => v.id)), [1, 7, 8], 'the project\'s rows, in the server\'s order');
  assert.equal(shown.name, 'Notes', 'the sheet can say which project this is');
  assert.equal(shown.loaded, true);
  assert.equal(shown.badgeTotal, 4, 'the Unread tab counts the PROJECT: 5 unread less its 1 plain message');
  assert.equal(shown.screenCanLoadMore, true);
  assert.equal(N._store.get().badgeTotal, 3, 'the bell stays the account\'s number');
  assert.deepEqual(plain(P.nextBefore), { createdAt: 'project-cursor', id: 8 }, 'a cursor of its own');
});

test('a row in both lists is one object: a read in the project\'s list is a read in the feed', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  assert.equal(P.items[0], N.items[0], 'row 1 is the feed\'s own object');

  const read = N._markOneRead(1);
  assert.ok(N.items[0].readAt, 'read in the feed');
  assert.equal(P._store.get().screenList[0].unread, false, 'and drawn read in the project\'s list at once');
  assert.equal(N.unread, 2, 'the account\'s count walks down');
  assert.equal(P.unread, 4, 'and so does the project\'s');
  env.calls[env.calls.length - 1].answer({ unread: 2, messageUnread: 0, cleared: 1 });
  await read;
  assert.equal(P._store.get().badgeTotal, 3);
});

test('a row only the project\'s list holds is still opened, cleared and saved by the controller', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const before = feedSnapshot(N);
  assert.equal(N.items.some((n) => n.id === 7), false, 'row 7 is not in the feed');

  // Cleared (the swipe, the ×): found through the list on screen.
  const cleared = N.clearNotification(7);
  assert.ok(P.items[1].readAt, 'flipped in the project\'s list');
  assert.equal(P.unread, 4);
  const post = env.calls[env.calls.length - 1];
  assert.deepEqual(JSON.parse(post.init.body), { id: 7 });
  post.answer({}, false);
  assert.equal(await cleared, false, 'the server refused');
  assert.equal(P.items[1].readAt, null, 'so the row is put back, in the list that holds it');
  assert.equal(P.unread, 5);
  assert.equal(N.unread, 3);

  // Saved: the bookmark finds it too.
  const saved = N.toggleSave(7);
  assert.equal(P.items[1].saved, true);
  env.calls[env.calls.length - 1].answer({});
  await saved;
  assert.equal(P._store.get().screenList[1].saved, true);

  // Opened: the row's own read is asked for.
  const marked = N._markOneRead(7);
  assert.ok(P.items[1].readAt);
  env.calls[env.calls.length - 1].answer({ unread: 2, messageUnread: 0, cleared: 1 });
  assert.equal(await marked, true);
  assert.equal(P.unread, 4);

  assert.equal(N.items.some((n) => n.id === 7), false, 'the row was never put into the feed');
  assert.deepEqual(JSON.parse(feedSnapshot(N)).items, JSON.parse(before).items, 'whose rows are untouched');
  assert.deepEqual(JSON.parse(feedSnapshot(N)).nextBefore, JSON.parse(before).nextBefore);
});

test('without a project showing, the controller reads its own feed as it always did', () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  assert.equal(P.find(1), undefined);
  assert.equal(P.rows(), null);
  assert.equal(P.has(N.items[0]), false);
  assert.deepEqual(plain(N._rowMembers(1).map((n) => n.id)), [1]);
  assert.equal(P._store.get().screenList, null, 'nothing is drawn for a project nobody asked for');
});

test('paging walks the project\'s own cursor, never the feed\'s', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const before = feedSnapshot(N);

  const older = P.loadOlder();
  const call = env.calls[env.calls.length - 1];
  assert.equal(call.url, '/api/notifications?limit=100&app=notes&before=project-cursor&before_id=8');
  assert.equal(P._store.get().loadingMore, true);
  call.answer({ notifications: [row(9), row(8)], hasMore: false, nextBefore: null });
  await older;
  assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8, 9], 'appended, with no row twice');
  assert.equal(P._store.get().screenCanLoadMore, false);
  assert.equal(P.unread, 5, 'a page of older rows is already in the count');

  // The Unread tab fills itself over ?unread=1, inside the project.
  P.unreadHasMore = true;
  P.unreadNextBefore = { createdAt: 'project-unread-cursor', id: 9 };
  const fill = P.loadMoreUnread({ pages: 1 });
  const unread = env.calls[env.calls.length - 1];
  assert.equal(unread.url,
    '/api/notifications?limit=100&app=notes&unread=1&before=project-unread-cursor&before_id=9');
  unread.answer({ notifications: [row(12)], hasMore: false, nextBefore: null });
  await fill;
  assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8, 9, 12]);
  assert.equal(feedSnapshot(N), before, 'the feed did not move');
});

test('Mark all read clears the project alone and the bell adopts the account\'s count', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);

  const marking = P.markAllRead();
  const post = env.calls[env.calls.length - 1];
  assert.equal(post.url, '/api/notifications/read');
  assert.deepEqual(JSON.parse(post.init.body), { app: 'notes' }, 'the project by its slug, and no other scope');
  assert.equal(P.items[0].readAt, null, 'nothing flips until the server answers');
  post.answer({ unread: 2, messageUnread: 0, cleared: 5, project: { unread: 0, messageUnread: 0 } });
  assert.equal(await marking, true);

  assert.ok(P.items.every((n) => n.readAt), 'every row of the project is read');
  assert.equal(P._store.get().badgeTotal, 0);
  assert.equal(N.unread, 2, 'the account\'s count is the server\'s');
  assert.equal(N._store.get().badgeTotal, 2, 'which is what the bell paints');
  assert.ok(N.items[0].readAt, 'the feed\'s copy of the project\'s row is read');
  assert.equal(N.items[1].readAt, null, 'another project\'s row is not');
  assert.equal(N.items[2].readAt, null, 'nor a row of no project');
});

test('Mark all read that fails flips nothing and says so', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const marking = P.markAllRead();
  env.calls[env.calls.length - 1].answer({}, false);
  assert.equal(await marking, false);
  assert.equal(P.items[0].readAt, null);
  assert.equal(P.unread, 5);
  assert.equal(N.unread, 3);
  assert.deepEqual(plain(env.toasts), [message('notifications:toast.markAllFailed')]);
});

test('a live row enters the project\'s list only when it is that project\'s', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);

  N.handleIncoming(row(20, { appId: 44, appSlug: 'maps', appName: 'Maps', createdAt: '2026-03-02T00:00:00.000Z' }));
  N.handleIncoming(row(21, { appId: null, kind: 'friend_request', createdAt: '2026-03-02T00:01:00.000Z' }));
  assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8], 'another project\'s row and nobody\'s row stay out');
  assert.equal(P.unread, 5);
  assert.deepEqual(plain(N.items.slice(0, 2).map((n) => n.id)), [21, 20], 'the feed takes every row, as ever');
  assert.equal(N.unread, 5);

  const mine = row(22, { createdAt: '2026-03-02T00:02:00.000Z' });
  N.handleIncoming(mine);
  assert.deepEqual(plain(P.items.map((n) => n.id)), [22, 1, 7, 8], 'the project\'s own row lands on top');
  assert.equal(P.items[0], N.items[0], 'as the same object the feed holds');
  assert.equal(P.unread, 6, 'counted once');
  assert.equal(N.unread, 6);
  assert.equal(P._store.get().screenList[0].id, 22, 'and drawn');
  assert.equal(N._store.get().badgeTotal, 6);

  // The same row again (a reconnect replay) is not a second unread.
  N.handleIncoming({ ...mine });
  assert.equal(P.unread, 6);
  assert.equal(P.items.filter((n) => n.id === 22).length, 1);

  // A plain message of the project's channel counts as a message.
  N.handleIncoming(row(23, { kind: 'channel_message', createdAt: '2026-03-02T00:03:00.000Z' }));
  assert.equal(P.unread, 7);
  assert.equal(P.messageUnread, 2);
});

test('a live row that arrives before the project is known makes the first page be read again', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  const opened = P.open('notes');
  N.handleIncoming(row(30, { createdAt: '2026-03-02T00:00:00.000Z' }));
  assert.deepEqual(plain(P.items), [], 'not taken in on a guess');
  env.calls[0].answer(FIRST_PAGE);
  await settle();
  const again = env.calls.filter((c) => /app=notes/.test(c.url));
  assert.equal(again.length, 2, 'the page that may predate the row is asked for again');
  again[1].answer({ ...FIRST_PAGE, notifications: [row(30, { createdAt: '2026-03-02T00:00:00.000Z' }), ...FIRST_PAGE.notifications], unread: 6 });
  await opened;
  assert.deepEqual(plain(P.items.map((n) => n.id)), [30, 1, 7, 8]);
});

test('a slug that resolves to nothing is an empty list that takes no live row', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  const before = feedSnapshot(N);
  await openProject(env, { notifications: [], hasMore: false, nextBefore: null, unread: 0, messageUnread: 0 });
  const shown = P._store.get();
  assert.deepEqual(plain(shown.screenList), []);
  assert.equal(shown.name, null, 'no project is named');
  assert.equal(shown.loaded, true);
  assert.equal(shown.badgeTotal, 0);
  assert.equal(feedSnapshot(N), before);
  N.handleIncoming(row(40, { createdAt: '2026-03-02T00:00:00.000Z' }));
  assert.deepEqual(plain(P.items), [], 'no row of any project leaks in');
  assert.equal(env.calls.length, 1, 'and nothing is asked again');
});

test('when the feed reads the server again, the project\'s list does too; opening does not read twice', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  // The sheet's opening: the feed first, then the project (the controller's order).
  const feedRefresh = N.refresh();
  const opened = P.open('notes');
  assert.equal(env.calls.length, 2);
  env.calls[1].answer(FIRST_PAGE);
  await opened;
  env.calls[0].answer({ notifications: [row(1)], unread: 1, hasMore: false, nextBefore: null });
  await feedRefresh;
  assert.equal(env.calls.length, 2, 'the feed\'s own opening read does not make the project read again');
  assert.equal(P.items[0], N.items[0], 'the project holds the feed\'s NEW object for the shared row');

  // `notifications_changed`: app.js asks the feed to refresh.
  const changed = N.refresh();
  env.calls[2].answer({ notifications: [row(1, { readAt: '2026-03-03T00:00:00.000Z' })], unread: 0, hasMore: false, nextBefore: null });
  await changed;
  assert.equal(env.calls.length, 4, 'the project\'s list follows');
  assert.equal(env.calls[3].url, '/api/notifications?limit=100&app=notes');
  assert.ok(P.items[0].readAt, 'and meanwhile already shows what the feed learned');
  assert.equal(P.unread, 4);
  env.calls[3].answer({ ...FIRST_PAGE, notifications: [row(1, { readAt: '2026-03-03T00:00:00.000Z' }), row(7)], unread: 1, messageUnread: 0 });
  await settle();
  assert.equal(P.unread, 1, 'then adopts the server\'s own figure');
});

test('a closed sheet does not keep reading a project', async () => {
  const env = makeEnv({ sheetOpen: false });
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const refresh = N.refresh();
  env.calls[1].answer({ notifications: [row(1)], unread: 1, hasMore: false, nextBefore: null });
  await refresh;
  assert.equal(env.calls.length, 2, 'the feed read; the project did not follow');
});

test('an answer older than a local read is set aside and asked for again once the read settles', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const refresh = P.refresh();
  const stale = env.calls[env.calls.length - 1];
  const read = N._markOneRead(7);
  const post = env.calls[env.calls.length - 1];
  stale.answer(FIRST_PAGE);
  await refresh;
  assert.ok(P.items[1].readAt, 'the stale page did not put the row back unread');
  assert.equal(P.unread, 4);
  post.answer({ unread: 2, messageUnread: 0, cleared: 1 });
  await read;
  const again = env.calls[env.calls.length - 1];
  assert.equal(again.url, '/api/notifications?limit=100&app=notes', 'asked again after the read met the server');
  again.answer({ ...FIRST_PAGE, notifications: [row(1), row(7, { readAt: '2026-03-03T00:00:00.000Z' })], unread: 4 });
  await settle();
  assert.equal(P.unread, 4);
});

test('leaving drops the project\'s list and whatever it still had in flight; the feed is as it was', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  const before = feedSnapshot(N);
  await openProject(env);
  const older = P.loadOlder();
  const inFlight = env.calls[env.calls.length - 1];

  P.close();
  assert.equal(P.slug, null);
  assert.deepEqual(plain(P.items), []);
  assert.equal(P._store.get().screenList, null);
  assert.equal(P._store.get().name, null);
  inFlight.answer({ notifications: [row(9)], hasMore: false, nextBefore: null });
  await older;
  assert.deepEqual(plain(P.items), [], 'a page for a list that is gone fills nothing');
  assert.equal(feedSnapshot(N), before);

  // A different project is a fresh list, never the last one's rows.
  const next = P.open('maps');
  assert.deepEqual(plain(P._store.get().screenList), []);
  assert.equal(P._store.get().loaded, false, 'not yet read, so not yet "empty"');
  env.calls[env.calls.length - 1].answer({ ...FIRST_PAGE, notifications: [row(2, { appId: 44 })], project: { id: 44, slug: 'maps', name: 'Maps' }, unread: 1, messageUnread: 0 });
  await next;
  assert.equal(env.calls[env.calls.length - 1].url, '/api/notifications?limit=100&app=maps');
  assert.equal(P._store.get().name, 'Maps');
  assert.equal(P.items[0], N.items[1], 'still the feed\'s own object');
});

// ── what is on screen is what "Mark all read" clears ────────────────────

// The project's channel has an unread plain message beside its unread news.
// The Unread tab neither lists nor counts it (#18), so the clear leaves it.
const WITH_MESSAGE = {
  notifications: [row(1), row(6, { kind: 'channel_message' }), row(7)],
  hasMore: false,
  nextBefore: null,
  unread: 3,
  messageUnread: 1,
  project: { id: 31, slug: 'notes', name: 'Notes' },
};

test('Mark all read clears the rows the Unread tab counts and leaves the channel\'s plain message unread', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env, WITH_MESSAGE);
  assert.equal(P._store.get().badgeTotal, 2, 'the tab prints 2: three unread, less the plain message');

  const marking = P.markAllRead();
  env.calls[env.calls.length - 1].answer({ unread: 2, messageUnread: 1, cleared: 2, project: { unread: 1, messageUnread: 1 } });
  assert.equal(await marking, true);
  assert.deepEqual(plain(P.items.map((n) => [n.id, !!n.readAt])), [[1, true], [6, false], [7, true]],
    'the two the tab listed are read; the plain message is not');
  assert.equal(P._store.get().badgeTotal, 0, 'and the tab prints 0');
  assert.equal(P.unread, 1, 'the project still has its one unread message');

  // Nothing the tab counts is left, so the button has nothing to ask for.
  const posts = env.calls.filter((c) => c.init && c.init.method === 'POST').length;
  assert.equal(await P.markAllRead(), false);
  assert.equal(env.calls.filter((c) => c.init && c.init.method === 'POST').length, posts,
    'only plain messages unread: no request is made');
});

test('Mark all read pressed twice is one request', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const first = P.markAllRead();
  const second = P.markAllRead();
  assert.equal(await second, false);
  assert.equal(env.calls.filter((c) => c.init && c.init.method === 'POST').length, 1);
  env.calls[env.calls.length - 1].answer({ unread: 2, messageUnread: 0, cleared: 2, project: { unread: 3, messageUnread: 1 } });
  assert.equal(await first, true);
});

// ── requests that are overtaken ────────────────────────────────────────
//
// Each test answers its requests in an order of its own choosing: `fetch`
// here hands back a promise the test resolves.

const posts = (env) => env.calls.filter((c) => c.init && c.init.method === 'POST');
const OLDER_PAGE = { notifications: [row(9), row(10)], hasMore: true, nextBefore: { createdAt: 'older-cursor', id: 10 } };

for (const order of ['the page first', 'the first-page read first']) {
  test(`Load older overtaken by a first-page read puts its flag down (${order}), and the pager works again`, async () => {
    const env = makeEnv();
    const { P } = env;
    seedFeed(env.N);
    await openProject(env);

    const older = P.loadOlder();
    const page = env.calls[env.calls.length - 1];
    assert.equal(P._store.get().loadingMore, true);
    const refresh = P.refresh();
    const first = env.calls[env.calls.length - 1];
    if (order === 'the page first') {
      page.answer(OLDER_PAGE);
      await older;
      first.answer(FIRST_PAGE);
      await refresh;
    } else {
      first.answer(FIRST_PAGE);
      await refresh;
      page.answer(OLDER_PAGE);
      await older;
    }
    assert.equal(P.loading, false, 'the flag is down');
    assert.equal(P._store.get().loadingMore, false, 'and the sheet is told');
    assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8], 'the first page is the list: no page of an old cursor is mixed in');
    assert.deepEqual(plain(P.nextBefore), { createdAt: 'project-cursor', id: 8 }, 'on the first page\'s own cursor');

    // The pager is not stuck: the next press asks, from that cursor.
    const again = P.loadOlder();
    const next = env.calls[env.calls.length - 1];
    assert.equal(next.url, '/api/notifications?limit=100&app=notes&before=project-cursor&before_id=8');
    next.answer({ notifications: [row(9)], hasMore: false, nextBefore: null });
    await again;
    assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8, 9]);
    assert.equal(P._store.get().loadingMore, false);
    assert.equal(P._store.get().screenCanLoadMore, false);
  });
}

test('the Unread pager overtaken by a first-page read puts its flag down too', async () => {
  const env = makeEnv();
  const { P } = env;
  seedFeed(env.N);
  await openProject(env);
  assert.equal(P._store.get().unreadCanLoadMore, true, 'the tab counts more than the list holds');

  const fill = P.loadMoreUnread({ pages: 3 });
  const page = env.calls[env.calls.length - 1];
  assert.match(page.url, /app=notes&unread=1/);
  assert.equal(P._store.get().loadingUnread, true);
  const refresh = P.refresh();
  env.calls[env.calls.length - 1].answer(FIRST_PAGE);
  await refresh;
  page.answer({ notifications: [row(12)], hasMore: true, nextBefore: { createdAt: 'old-unread-cursor', id: 12 } });
  await fill;
  assert.equal(P.unreadLoading, false);
  assert.equal(P._store.get().loadingUnread, false);
  assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8], 'the overtaken page is dropped whole');
  assert.deepEqual(plain(P.unreadNextBefore), { createdAt: 'project-cursor', id: 8 }, 'the cursor is the first page\'s');

  const again = P.loadMoreUnread({ pages: 1 });
  const next = env.calls[env.calls.length - 1];
  assert.equal(next.url, '/api/notifications?limit=100&app=notes&unread=1&before=project-cursor&before_id=8');
  next.answer({ notifications: [row(12)], hasMore: false, nextBefore: null });
  await again;
  assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8, 12]);
  assert.equal(P._store.get().loadingUnread, false);
});

test('a pager of the project that was left fills nothing and leaves the next project\'s pager alone', async () => {
  const env = makeEnv();
  const { P } = env;
  seedFeed(env.N);
  await openProject(env);
  const older = P.loadOlder();
  const stale = env.calls[env.calls.length - 1];

  const maps = { ...FIRST_PAGE, notifications: [row(2, { appId: 44 })], project: { id: 44, slug: 'maps', name: 'Maps' }, unread: 1, messageUnread: 0, nextBefore: { createdAt: 'maps-cursor', id: 2 } };
  const opened = P.open('maps');
  assert.equal(P.loading, false, 'another project starts with its flags down');
  env.calls[env.calls.length - 1].answer(maps);
  await opened;
  const mine = P.loadOlder();
  const fresh = env.calls[env.calls.length - 1];
  assert.match(fresh.url, /app=maps&before=maps-cursor/);

  stale.answer(OLDER_PAGE);
  await older;
  assert.equal(P.loading, true, 'the old project\'s pager does not put the new one\'s flag down');
  assert.deepEqual(plain(P.items.map((n) => n.id)), [2], 'nor fill its list');
  fresh.answer({ notifications: [row(3, { appId: 44 })], hasMore: false, nextBefore: null });
  await mine;
  assert.equal(P.loading, false);
  assert.deepEqual(plain(P.items.map((n) => n.id)), [2, 3]);
});

test('Mark all read, then "Show all" before the answer: the answer still reads that project\'s rows in the feed', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  // The feed holds two of the project's unread rows, and one of another's.
  N.items = [row(1), row(7), row(2, { appId: 44, appSlug: 'maps', appName: 'Maps' })];
  N.unread = 3;
  N._renderBadge();
  N._renderList();
  await openProject(env);

  const marking = P.markAllRead();
  const post = posts(env)[0];
  P.close(); // "Show all": the project and its list are gone
  assert.equal(P.app, null);
  post.answer({ unread: 1, messageUnread: 0, cleared: 4, project: { unread: 1, messageUnread: 1 } });
  assert.equal(await marking, true);

  assert.deepEqual(plain(N.items.map((n) => [n.id, !!n.readAt])), [[1, true], [7, true], [2, false]],
    'the project\'s rows that were on screen when it was pressed are read; the other project\'s is not');
  assert.equal(N.unread, 1, 'the account\'s count is the server\'s');
  assert.equal(N.items.filter((n) => !n.readAt).length, 1, 'and it agrees with the rows the feed holds');
  assert.equal(N._store.get().badgeTotal, 1, 'the bell paints it');
  assert.deepEqual(plain(N._store.get().screenList.map((v) => [v.id, v.unread])), [[1, false], [7, false], [2, true]],
    'the ordinary sheet draws them read');
  assert.equal(P.slug, null, 'the project\'s list stays gone');
  assert.equal(P.unread, 0);
  assert.equal(P._store.get().screenList, null);
});

test('Mark all read, then another project before the answer: the answer touches nothing of the new project', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const marking = P.markAllRead();
  const post = posts(env)[0];

  const opened = P.open('maps');
  const first = env.calls[env.calls.length - 1];
  post.answer({ unread: 1, messageUnread: 0, cleared: 4, project: { unread: 1, messageUnread: 1 } });
  assert.equal(await marking, true);
  assert.equal(P.unread, 0, 'Notes\' counts are not written onto Maps');
  assert.ok(N.items[0].readAt, 'the feed\'s copy of the Notes row is read');
  assert.equal(N.items[1].readAt, null, 'the Maps row is not');

  // Maps' first page was asked while the read was in flight, so it was set
  // aside and is asked for again now that the read has met the server.
  first.answer({ ...FIRST_PAGE, notifications: [row(2, { appId: 44 })], project: { id: 44, slug: 'maps', name: 'Maps' }, unread: 1, messageUnread: 0 });
  await settle();
  const again = env.calls[env.calls.length - 1];
  assert.equal(again.url, '/api/notifications?limit=100&app=maps');
  again.answer({ ...FIRST_PAGE, notifications: [row(2, { appId: 44 })], project: { id: 44, slug: 'maps', name: 'Maps' }, unread: 1, messageUnread: 0 });
  await opened;
  await settle();
  assert.equal(P._store.get().name, 'Maps');
  assert.equal(P.unread, 1);
  assert.equal(P.items[0].readAt, null, 'Maps\' unread row is still unread');
});

test('a row that arrives while Mark all read is in flight stays unread, and the older counts are not adopted', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  assert.equal(N.unread, 3);
  assert.equal(P.unread, 5);

  const marking = P.markAllRead();
  const post = posts(env)[0];
  // The server has committed the clear and counted; then a new row of the
  // project is pushed, and reaches the page before the POST's answer does.
  const late = row(50, { createdAt: '2026-03-05T00:00:00.000Z' });
  N.handleIncoming(late);
  assert.equal(N.unread, 4);
  assert.equal(P.unread, 6);

  post.answer({ unread: 1, messageUnread: 0, cleared: 2, project: { unread: 3, messageUnread: 1 } });
  assert.equal(await marking, true);

  const pushed = P.items.find((n) => n.id === 50);
  assert.equal(pushed.readAt, null, 'the new row was not on screen to be cleared: it stays unread');
  assert.equal(N.items.find((n) => n.id === 50).readAt, null, 'in the feed too');
  assert.ok(P.items.find((n) => n.id === 1).readAt, 'the rows that were on screen are read');
  assert.ok(P.items.find((n) => n.id === 7).readAt);
  assert.equal(N.unread, 2, 'the account\'s count is walked down by what was cleared (4 - 2), not set back to the older 1');
  assert.equal(N._store.get().badgeTotal, 2);
  assert.equal(P.unread, 4, 'the project\'s too (6 - 2), not the older 3');

  // And the first page is read again, for the server's own word on it.
  await settle();
  const again = env.calls[env.calls.length - 1];
  assert.equal(again.url, '/api/notifications?limit=100&app=notes');
  assert.equal(again.init.cache, 'no-cache');
  again.answer({ ...FIRST_PAGE, notifications: [late, row(1, { readAt: '2026-03-06T00:00:00.000Z' }), row(7, { readAt: '2026-03-06T00:00:00.000Z' })], unread: 4, messageUnread: 1 });
  await settle();
  assert.equal(P.unread, 4);
  assert.equal(P.items[0].id, 50);
  assert.equal(P.items[0].readAt, null);
});

test('a first page in flight when Mark all read is pressed is set aside, and asked again after', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const refresh = P.refresh();
  const stale = env.calls[env.calls.length - 1];
  const marking = P.markAllRead();
  const post = posts(env)[0];
  post.answer({ unread: 1, messageUnread: 0, cleared: 2, project: { unread: 3, messageUnread: 1 } });
  assert.equal(await marking, true);
  // The page was answered before the clear: every row in it is still unread.
  stale.answer(FIRST_PAGE);
  await settle();
  assert.ok(P.items.find((n) => n.id === 1).readAt, 'the older page did not put the rows back unread');
  assert.equal(P.unread, 3);
  const again = env.calls[env.calls.length - 1];
  assert.notEqual(again, stale, 'the first page is asked for again');
  assert.equal(again.url, '/api/notifications?limit=100&app=notes');
  again.answer({ ...FIRST_PAGE, notifications: [row(1, { readAt: '2026-03-06T00:00:00.000Z' }), row(7, { readAt: '2026-03-06T00:00:00.000Z' })], unread: 3 });
  assert.equal(await refresh, true);
  assert.equal(P.unread, 3);
});

test('a row that arrives while the first page is in flight is kept: the older page is set aside and asked again', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env); // the project is resolved
  const refresh = P.refresh();
  const older = env.calls[env.calls.length - 1];

  const pushed = row(60, { createdAt: '2026-03-05T00:00:00.000Z' });
  N.handleIncoming(pushed);
  assert.deepEqual(plain(P.items.map((n) => n.id)), [60, 1, 7, 8]);
  assert.equal(P.unread, 6);

  // The GET was answered before the row existed.
  older.answer(FIRST_PAGE);
  await settle();
  assert.deepEqual(plain(P.items.map((n) => n.id)), [60, 1, 7, 8], 'the pushed row is not replaced away');
  assert.equal(P.unread, 6, 'nor its count');
  assert.equal(P._store.get().screenList[0].id, 60);
  const again = env.calls[env.calls.length - 1];
  assert.notEqual(again, older, 'the first page is asked for again');
  again.answer({ ...FIRST_PAGE, notifications: [pushed, ...FIRST_PAGE.notifications], unread: 6 });
  assert.equal(await refresh, true);
  assert.deepEqual(plain(P.items.map((n) => n.id)), [60, 1, 7, 8]);
  assert.equal(P.unread, 6);

  // Another project's row overtakes nothing here.
  const quiet = P.refresh();
  const one = env.calls[env.calls.length - 1];
  N.handleIncoming(row(61, { appId: 44, createdAt: '2026-03-05T00:01:00.000Z' }));
  one.answer({ ...FIRST_PAGE, notifications: [pushed, ...FIRST_PAGE.notifications], unread: 6 });
  assert.equal(await quiet, true);
  assert.equal(env.calls[env.calls.length - 1], one, 'no second read');
});

test('the feed reading the server while the project\'s page is in flight makes that page the older one', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);
  const refresh = P.refresh();
  const older = env.calls[env.calls.length - 1];
  // `notifications_changed`: row 1 was read on another device.
  const changed = N.refresh();
  env.calls[env.calls.length - 1].answer({ notifications: [row(1, { readAt: '2026-03-06T00:00:00.000Z' })], unread: 0, hasMore: false, nextBefore: null });
  await changed;
  assert.ok(P.items[0].readAt, 'the project\'s list shows what the feed learned');

  older.answer(FIRST_PAGE); // answered before that read
  await settle();
  assert.ok(P.items[0].readAt, 'the older page does not put the row back unread');
  assert.ok(N.items[0].readAt, 'in the feed either');
  const again = env.calls[env.calls.length - 1];
  assert.notEqual(again, older);
  assert.equal(again.url, '/api/notifications?limit=100&app=notes');
  again.answer({ ...FIRST_PAGE, notifications: [row(1, { readAt: '2026-03-06T00:00:00.000Z' }), row(7)], unread: 4 });
  assert.equal(await refresh, true);
  assert.equal(P.unread, 4);
});

test('a project\'s newer answer about a row the feed also holds updates that one row and nothing else of the feed', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  const before = JSON.parse(feedSnapshot(N));
  const held = N.items[0];
  // Row 1 was read elsewhere and the feed has not heard.
  await openProject(env, { ...FIRST_PAGE, notifications: [row(1, { readAt: '2026-03-06T00:00:00.000Z' }), row(7)], unread: 4 });
  assert.equal(N.items[0], held, 'the feed keeps its own object');
  assert.equal(P.items[0], held, 'which is the project\'s row too');
  assert.equal(held.readAt, '2026-03-06T00:00:00.000Z', 'and it carries the newer answer');
  assert.equal(P._store.get().screenList[0].unread, false);
  assert.equal(N._store.get().screenList[0].unread, false, 'the feed draws it read');
  const after = JSON.parse(feedSnapshot(N));
  assert.deepEqual(after.list, before.list, 'the feed has the same rows in the same order');
  assert.deepEqual([after.nextBefore, after.unreadNextBefore, after.hasMore, after.unreadHasMore],
    [before.nextBefore, before.unreadNextBefore, before.hasMore, before.unreadHasMore], 'and the same cursors');
  assert.equal(after.unread, before.unread, 'its count is the server\'s account figure, which a project\'s page never writes');
});

// ── a page, a live row and a second read ──────────────────────────────
//
// What can overtake a PAGER's page, and what a second local read does to
// "Mark all read". Each in both completion orders.

// The project's Unread tab counts four (5 less the plain message): rows 1
// and 7 on the first page, and two more that only a page brings.
const MORE_UNREAD = { notifications: [row(10), row(11)], hasMore: false, nextBefore: null };
const READ_AT = '2026-03-06T00:00:00.000Z';
// The server's answer to the clear: all four read, the plain message left.
const CLEARED_ALL = { unread: 3, messageUnread: 1, cleared: 4, project: { unread: 1, messageUnread: 1 } };
const listedUnread = (P) => plain(P.items.filter((n) => !n.readAt && !P._plain(n)).map((n) => n.id));

for (const order of ['the page first', 'the clear first']) {
  test(`Mark all read pressed while the Unread pager has a page in flight (${order}): no row the server cleared lands unread`, async () => {
    const env = makeEnv();
    const { N, P } = env;
    seedFeed(N);
    await openProject(env);

    const fill = P.loadMoreUnread({ pages: 3 });
    const page = env.calls[env.calls.length - 1];
    assert.match(page.url, /app=notes&unread=1/);
    const marking = P.markAllRead();
    const post = posts(env)[0];
    if (order === 'the page first') {
      // Answered before the clear met the server: both rows still "unread".
      page.answer(MORE_UNREAD);
      await settle();
      assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8], 'set aside while the clear is pending');
      assert.equal(P._store.get().loadingUnread, true, 'and the pager waits for it');
      post.answer(CLEARED_ALL);
      assert.equal(await marking, true);
    } else {
      post.answer(CLEARED_ALL);
      assert.equal(await marking, true);
      page.answer(MORE_UNREAD);
    }
    await fill;
    assert.equal(P._store.get().badgeTotal, 0, 'the tab says 0');
    assert.deepEqual(listedUnread(P), [], 'and lists no unread row under it');
    assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8], 'the page from before the clear filled nothing');
    assert.equal(P.unreadLoading, false, 'the pager has let go');
    assert.equal(P._store.get().loadingUnread, false);
    assert.equal(P._store.get().unreadCanLoadMore, false);
    assert.equal(env.calls.filter((c) => /unread=1/.test(c.url)).length, 1, 'with nothing left to fill, no page is asked again');
  });

  test(`Mark all read pressed while Load older has a page in flight (${order}): the page is asked again after the clear`, async () => {
    const env = makeEnv();
    const { N, P } = env;
    seedFeed(N);
    await openProject(env);

    const older = P.loadOlder();
    const page = env.calls[env.calls.length - 1];
    const marking = P.markAllRead();
    const post = posts(env)[0];
    // What the server held before the clear: 10 and 11 still unread.
    const before = { notifications: [row(10), row(11)], hasMore: false, nextBefore: null };
    if (order === 'the page first') {
      page.answer(before);
      await settle();
      assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8], 'set aside while the clear is pending');
      assert.equal(P._store.get().loadingMore, true);
      post.answer(CLEARED_ALL);
      assert.equal(await marking, true);
    } else {
      post.answer(CLEARED_ALL);
      assert.equal(await marking, true);
      page.answer(before);
    }
    await settle();
    const again = env.calls[env.calls.length - 1];
    assert.notEqual(again, page, 'the page is asked for again');
    assert.equal(again.url, page.url, 'from the same cursor');
    assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8], 'the older answer filled nothing');
    again.answer({ notifications: [row(10, { readAt: READ_AT }), row(11, { readAt: READ_AT })], hasMore: false, nextBefore: null });
    await older;
    assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8, 10, 11]);
    assert.deepEqual(listedUnread(P), [], 'every row under the 0 is read');
    assert.equal(P._store.get().badgeTotal, 0);
    assert.equal(P.loading, false);
    assert.equal(P._store.get().loadingMore, false);
    assert.equal(P._store.get().screenCanLoadMore, false);
  });
}

test('a page asked for while a read is pending is asked only once the read has met the server', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  await openProject(env);

  const read = N._markOneRead(7);
  const post = posts(env)[0];
  const asked = env.calls.length;
  const fill = P.loadMoreUnread({ pages: 1 });
  const older = P.loadOlder();
  await settle();
  assert.equal(env.calls.length, asked, 'neither pager asks while the read is pending');
  assert.equal(P._store.get().loadingUnread, true);
  assert.equal(P._store.get().loadingMore, true);

  post.answer({ unread: 2, messageUnread: 0 });
  assert.equal(await read, true);
  await settle();
  const [unreadPage, olderPage] = env.calls.slice(asked).filter((c) => !c.init || c.init.method !== 'POST');
  assert.equal(unreadPage.url, '/api/notifications?limit=100&app=notes&unread=1&before=project-cursor&before_id=8');
  assert.equal(olderPage.url, '/api/notifications?limit=100&app=notes&before=project-cursor&before_id=8');
  olderPage.answer({ notifications: [row(9, { readAt: READ_AT })], hasMore: false, nextBefore: null });
  await older;
  unreadPage.answer({ notifications: [row(10), row(11)], hasMore: false, nextBefore: null });
  await fill;
  assert.deepEqual(plain(P.items.map((n) => n.id)), [1, 7, 8, 9, 10, 11]);
  assert.deepEqual(listedUnread(P), [1, 10, 11], 'the row that was read stays read; the pages\' rows are as the server has them now');
  assert.equal(P._store.get().loadingUnread, false);
  assert.equal(P._store.get().loadingMore, false);
});

for (const order of ['the live update first', 'the page first']) {
  test(`a page never rewrites a row a live update changed (${order}), in either list`, async () => {
    const env = makeEnv();
    const { N, P } = env;
    seedFeed(N);
    await openProject(env);

    const older = P.loadOlder();
    const page = env.calls[env.calls.length - 1];
    // Row 9 as the server held it when the page was asked for, and as a live
    // update then made it.
    const paged = { notifications: [row(9, { title: 'One reply' }), row(10)], hasMore: false, nextBefore: null };
    const live = row(9, { title: 'Three replies', createdAt: '2026-03-05T00:00:00.000Z' });
    if (order === 'the live update first') {
      N.handleIncoming(live);
      page.answer(paged);
      await older;
    } else {
      page.answer(paged);
      await older;
      N.handleIncoming(live);
    }
    const mine = P.items.find((n) => n.id === 9);
    const feeds = N.items.find((n) => n.id === 9);
    assert.equal(mine.title, 'Three replies', 'the project\'s list keeps the newer row');
    assert.equal(feeds.title, 'Three replies', 'and so does the feed');
    assert.equal(mine, feeds, 'one object in both');
    assert.equal(mine.createdAt, '2026-03-05T00:00:00.000Z');
    assert.deepEqual(plain(P.items.map((n) => n.id)), [9, 1, 7, 8, 10], 'once, where the update put it, with the rest of the page after');
    assert.equal(P._store.get().screenList[0].id, 9);
    assert.equal(P.loading, false);
  });
}

test('a page takes in a row the feed holds as the feed\'s own object and writes nothing onto it', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  // The feed paged row 9 in and it was read since; the feed knows.
  const held = row(9, { readAt: READ_AT, saved: true });
  N.items.push(held);
  N._renderList();
  const before = feedSnapshot(N);
  await openProject(env);

  for (const pager of ['loadOlder', 'loadMoreUnread']) {
    P.items = P.items.filter((n) => n.id !== 9);
    P.hasMore = true;
    P.nextBefore = { createdAt: 'project-cursor', id: 8 };
    P.unreadHasMore = true;
    const paging = P[pager]({ pages: 1 });
    // An answer that still has it unread and unsaved.
    env.calls[env.calls.length - 1].answer({ notifications: [row(9)], hasMore: false, nextBefore: null });
    await paging;
    assert.equal(P.items.find((n) => n.id === 9), held, `${pager}: the feed's object`);
    assert.equal(held.readAt, READ_AT, `${pager}: still read`);
    assert.equal(held.saved, true, `${pager}: still saved`);
    assert.equal(feedSnapshot(N), before, `${pager}: the feed is as it was`);
  }
});

// The account holds four unread: 1 and 7 (Notes), 2 (Maps) and 3 (nobody's).
// "Mark all read" on Notes and a read of Maps' row are both pending. The
// server took the clear first (4 - 2 = 2) and the row second (1), so 1 is
// the truth and the clear's own answer, 2, is the older figure.
for (const order of ['the row\'s answer first', 'the clear\'s answer first']) {
  test(`Mark all read beside another read (${order}): the older count never puts the bell back up, and the account is counted again`, async () => {
    const env = makeEnv();
    const { N, P } = env;
    seedFeed(N);
    N.unread = 4;
    N._renderBadge();
    await openProject(env, { ...FIRST_PAGE, unread: 2, messageUnread: 0 });

    const marking = P.markAllRead();
    const clear = posts(env)[0];
    const read = N._markOneRead(2);
    const one = posts(env)[1];
    assert.equal(N.unread, 3, 'the row is read on screen at once');
    const clearAnswer = { unread: 2, messageUnread: 0, cleared: 2, project: { unread: 0, messageUnread: 0 } };
    const rowAnswer = { unread: 1, messageUnread: 0 };
    const gets = () => env.calls.filter((c) => !c.init || c.init.method !== 'POST');
    const asked = gets().length;

    if (order === 'the row\'s answer first') {
      one.answer(rowAnswer);
      assert.equal(await read, true);
      assert.equal(N.unread, 1);
      assert.equal(gets().length, asked, 'nothing is counted again while the clear is pending');
      clear.answer(clearAnswer);
      assert.equal(await marking, true);
      assert.equal(N.unread, 1, 'the lower of the two server figures: not put back up to 2, not walked down to 0');
      assert.equal(N._store.get().badgeTotal, 1);
    } else {
      clear.answer(clearAnswer);
      assert.equal(await marking, true);
      assert.equal(N.unread, 1, 'walked down by the two rows it read on screen (3 - 2), its own 2 not adopted');
      assert.equal(gets().length, asked, 'nothing is counted again while the row\'s read is pending');
      one.answer(rowAnswer);
      assert.equal(await read, true);
      assert.equal(N.unread, 1);
    }
    assert.ok(P.items.find((n) => n.id === 1).readAt, 'the project\'s rows are read');
    assert.ok(P.items.find((n) => n.id === 7).readAt);
    assert.equal(P._store.get().badgeTotal, 0);

    // Both have settled: the account is read again, and the project's page.
    await settle();
    const reads = gets().slice(asked);
    const account = reads.find((c) => !/[?&]app=/.test(c.url));
    assert.ok(account, 'the feed asks the server for the account\'s figures');
    assert.ok(reads.some((c) => c.url === '/api/notifications?limit=100&app=notes'), 'and the project\'s first page is read again');
    account.answer({
      notifications: [row(1, { readAt: READ_AT }), row(2, { appId: 44, appSlug: 'maps', appName: 'Maps', readAt: READ_AT }), row(3, { appId: null, kind: 'friend_request' })],
      unread: 1, messageUnread: 0, hasMore: false, nextBefore: null,
    });
    await settle();
    assert.equal(N.unread, 1, 'the server\'s own figure');
    assert.equal(N._store.get().badgeTotal, 1);
    // The feed read the server, so the project's page is asked for once more.
    for (let turn = 0; turn < 3; turn += 1) {
      const page = gets().filter((c) => c.url === '/api/notifications?limit=100&app=notes').pop();
      page.answer({ ...FIRST_PAGE, notifications: [row(1, { readAt: READ_AT }), row(7, { readAt: READ_AT }), FIRST_PAGE.notifications[2]], unread: 0, messageUnread: 0 });
      await settle();
    }
    assert.equal(P.unread, 0);
    assert.equal(P._store.get().badgeTotal, 0);
    assert.equal(N.unread, 1, 'and the bell is still the account\'s');
    assert.deepEqual(listedUnread(P), []);
  });
}

test('Mark all read with a read still pending when it was pressed walks the bell down and counts again', async () => {
  const env = makeEnv();
  const { N, P } = env;
  seedFeed(N);
  N.unread = 4;
  N._renderBadge();
  await openProject(env, { ...FIRST_PAGE, unread: 2, messageUnread: 0 });

  // The row's read went first and the server took it first (3), then the
  // clear (1); the row's answer is the one that is late.
  const read = N._markOneRead(2);
  const marking = P.markAllRead();
  const [one, clear] = posts(env);
  clear.answer({ unread: 1, messageUnread: 0, cleared: 2, project: { unread: 0, messageUnread: 0 } });
  assert.equal(await marking, true);
  assert.equal(N.unread, 1, '3 on screen less the two rows it read');
  assert.equal(N._refreshAfterRead, true, 'and the account is to be counted again once the row\'s read settles');
  one.answer({ unread: 3, messageUnread: 0 });
  assert.equal(await read, true);
  await settle();
  const account = env.calls.filter((c) => !c.init || c.init.method !== 'POST').filter((c) => !/[?&]app=/.test(c.url)).pop();
  assert.ok(account, 'which it is');
  account.answer({ notifications: [row(3, { appId: null, kind: 'friend_request' })], unread: 1, messageUnread: 0, hasMore: false, nextBefore: null });
  await settle();
  assert.equal(N.unread, 1, 'the late answer\'s 3 does not stand');
  assert.equal(N._store.get().badgeTotal, 1);
});

// ── the sheet's controller ─────────────────────────────────────────────

// The shipped controller over a stand-in for lib/sheet's standing sheet,
// reduced to its flag, its `onOpen` and its exit. `notifications` is what the
// page's `window.Notifications` is: a recorder by default, or the real lists.
function loadSheetController(t, notifications) {
  const events = [];
  const store = createStore({ open: false, tab: null, project: null });
  let exit = null;
  const window = {
    Notifications: notifications || {
      refresh: () => { events.push(['feed.refresh']); return Promise.resolve(true); },
      _project: {
        open: (slug) => { events.push(['project.open', slug, store.get().open]); },
        close: () => { events.push(['project.close']); },
      },
    },
  };
  // The module reads `window` when it is called, not only when it loads.
  const previous = global.window;
  global.window = window;
  t.after(() => { global.window = previous; });
  const mod = loadTsx(`${DIR}notifications-sheet-controller.js`, {
    cache: false,
    stubs: {
      './notifications-sheet-store.js': { notificationsSheetStore: store },
      '../../lib/sheet': {
        createStandingSheet: ({ onOpen }) => ({
          isOpen: () => !!store.get().open,
          open() {
            events.push(['present', store.get().project]);
            store.set({ open: true });
            onOpen();
          },
          close() {
            store.set({ open: false });
            return new Promise((resolve) => { exit = resolve; });
          },
        }),
      },
    },
  });
  return { ...mod, store, events, window, exited: () => exit() };
}

test('open({ project }) presents the sheet already on that project and does not read the feed; a plain open does', async (t) => {
  const { NotificationsSheet, store, events } = loadSheetController(t);

  NotificationsSheet.open({ project: 'notes' });
  assert.equal(store.get().project, 'notes');
  assert.equal(NotificationsSheet.project(), 'notes');
  assert.deepEqual(events, [
    ['present', 'notes'], // the flag is set BEFORE the sheet is presented
    ['project.open', 'notes', true], // the project's own read, and no read of the feed
  ]);

  events.length = 0;
  NotificationsSheet.open();
  assert.equal(store.get().project, null, 'the bell opens the ordinary sheet');
  assert.equal(NotificationsSheet.project(), null);
  assert.deepEqual(events, [['project.close'], ['present', null], ['feed.refresh']], 'which reads the feed, as every opening of it does');

  events.length = 0;
  NotificationsSheet.open({ project: '' });
  assert.equal(store.get().project, null, 'no slug is no project');
  assert.deepEqual(events, [['project.close'], ['present', null], ['feed.refresh']]);
});

test('"Show all" drops the project in place and reads the feed only if this opening has not; closing forgets the project once the sheet has left', async (t) => {
  const { NotificationsSheet, showAllNotifications, store, events, exited } = loadSheetController(t);

  // Opened on a project from closed: the feed has not been read this opening.
  NotificationsSheet.open({ project: 'notes' });
  events.length = 0;
  showAllNotifications();
  assert.equal(store.get().project, null);
  assert.equal(store.get().open, true, 'the sheet stays up');
  assert.deepEqual(events, [['project.close'], ['feed.refresh']], 'the read an ordinary opening would have made');

  // A project opened over the ordinary sheet: the feed was read, and may have
  // been paged since, so it is handed back as it is.
  NotificationsSheet.open({ project: 'notes' });
  events.length = 0;
  showAllNotifications();
  assert.deepEqual(events, [['project.close']], 'no read: nothing the person paged in is replaced');

  NotificationsSheet.open({ project: 'notes' });
  events.length = 0;
  const closing = NotificationsSheet.close();
  assert.equal(store.get().project, 'notes', 'still the project\'s list while it slides away');
  exited();
  await closing;
  await settle();
  assert.equal(store.get().project, null);
  assert.deepEqual(events, [['project.close']]);

  // The next opening starts over: on a project, "Show all" reads the feed again.
  NotificationsSheet.open({ project: 'notes' });
  events.length = 0;
  showAllNotifications();
  assert.deepEqual(events, [['project.close'], ['feed.refresh']]);

  // Reopened on a project before the last close finished: it is kept.
  NotificationsSheet.open({ project: 'notes' });
  const closingAgain = NotificationsSheet.close();
  NotificationsSheet.open({ project: 'maps' });
  exited();
  await closingAgain;
  await settle();
  assert.equal(store.get().project, 'maps');
});

// The shipped controller driving the shipped lists.
function loadSheetWithLists(t) {
  const env = makeEnv();
  const sheet = loadSheetController(t, env.N);
  env.sandbox.NotificationsSheet = sheet.NotificationsSheet;
  return { ...env, ...sheet };
}

test('a project opened over a paged ordinary sheet, then "Show all": the feed\'s rows and cursors were never touched', async (t) => {
  const env = loadSheetWithLists(t);
  const { N, P, NotificationsSheet, showAllNotifications, calls } = env;
  seedFeed(N);

  NotificationsSheet.open();
  assert.equal(calls.length, 1, 'the ordinary opening reads the feed');
  calls[0].answer({ notifications: [row(1), row(2, { appId: 44 }), row(3, { appId: null, kind: 'friend_request' })], unread: 3, hasMore: true, nextBefore: { createdAt: 'feed-cursor', id: 3 } });
  await settle();
  // The person pages the ordinary sheet.
  const paging = N.loadMore();
  calls[1].answer({ notifications: [row(4), row(5, { appId: 44 })], hasMore: true, nextBefore: { createdAt: 'feed-cursor-2', id: 5 } });
  await paging;
  const paged = feedSnapshot(N);
  const rows = N.items;
  const objects = [...N.items];
  assert.equal(N.items.length, 5);

  // A link to one project, followed while the sheet is up.
  NotificationsSheet.open({ project: 'notes' });
  assert.equal(calls.length, 3, 'one request');
  assert.equal(calls[2].url, '/api/notifications?limit=100&app=notes', 'and it is the project\'s, not the feed\'s');
  calls[2].answer({ ...FIRST_PAGE, notifications: [row(1), row(4), row(7)] });
  await settle();
  assert.deepEqual(plain(P._store.get().screenList.map((v) => v.id)), [1, 4, 7]);
  assert.equal(feedSnapshot(N), paged, 'the feed\'s rows, both cursors and the bell are as the person left them');

  showAllNotifications();
  await settle();
  assert.equal(calls.length, 3, '"Show all" asks for nothing: the feed was read this opening');
  assert.equal(N.items, rows, 'the same list');
  assert.deepEqual([...N.items], objects, 'holding the same rows, the second page included');
  assert.equal(feedSnapshot(N), paged);
  assert.equal(P._store.get().screenList, null);
});

test('a sheet opened on a project reads only the project; "Show all" then makes the ordinary opening\'s read, once', async (t) => {
  const env = loadSheetWithLists(t);
  const { N, NotificationsSheet, showAllNotifications, calls } = env;
  seedFeed(N);
  const before = feedSnapshot(N);

  NotificationsSheet.open({ project: 'notes' });
  assert.deepEqual(calls.map((c) => c.url), ['/api/notifications?limit=100&app=notes']);
  calls[0].answer(FIRST_PAGE);
  await settle();
  assert.equal(feedSnapshot(N), before, 'the feed is untouched by the opening');

  showAllNotifications();
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /^\/api\/notifications\?limit=100(?!.*app=)/, 'the feed\'s own first page');
  calls[1].answer({ notifications: [row(1), row(2, { appId: 44 })], unread: 2, hasMore: false, nextBefore: null });
  await settle();
  assert.equal(N.unread, 2);
  assert.equal(calls.length, 2, 'and the project\'s list, gone, does not follow it');
});

// ── the sheet, rendered ────────────────────────────────────────────────
//
// The shipped component, drawn to HTML from the stores the shipped lists
// fill. (The repo's unit setup renders a component once, to static markup;
// a mounted tree that re-renders is a browser suite's.)

const SHEET_PATH = `${DIR}notifications-sheet.tsx`;

const PENDING_INVITE = {
  kind: 'collab', appId: 9, appSlug: 'page-turners', appName: 'Page Turners', invitedBy: 'alex',
  createdAt: new Date().toISOString(), joins: true, note: null, memberCount: 2,
};

// Both lists filled as a session would have them, and the sheet drawn for
// `project` (null: the ordinary sheet).
async function drawn({ project = null, page = FIRST_PAGE, answered = true } = {}) {
  const env = makeEnv();
  const { N, P } = env;
  N._store = createStore({ saved: [], invites: [], screenList: null, badgeTotal: 0, touch: false, loadingMore: false, screenCanLoadMore: false });
  P._store = createStore({ name: null, loaded: false, screenList: null, badgeTotal: 0, touch: false, loadingMore: false, screenCanLoadMore: false });
  seedFeed(N);
  N.invites = [PENDING_INVITE];
  N._renderInvites();
  N._renderBadge();
  if (project) {
    const opened = P.open(project);
    if (answered) {
      env.calls[env.calls.length - 1].answer(page);
      await opened;
    }
  }
  const mod = loadTsx(SHEET_PATH, {
    stubs: {
      './notifications-store.js': { notificationsStore: N._store },
      './notifications-project-store.js': { notificationsProjectStore: P._store },
      './notifications-sheet-store.js': { notificationsSheetStore: createStore({ open: true, adopted: false, project }) },
    },
  });
  const html = renderToHtml(createElement(mod.NotificationsSheetView));
  const rows = [...html.matchAll(/data-notif-id="(\d+)"/g)].map((m) => Number(m[1]));
  // Whether the button is drawn disabled: the attribute, not a class that names it.
  const disabled = (id) => {
    const tag = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `#${id} is drawn`);
    return /\sdisabled=""/.test(tag[0]);
  };
  const groups = [...new Set([...html.matchAll(/data-notif-app-group="([^"]*)"/g)].map((m) => m[1]))];
  return { html, rows, groups, disabled, env };
}
const tabText = (html, id) => {
  const m = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>([\\s\\S]*?)</button>`));
  return m ? m[1].replace(/<[^>]+>/g, '').trim() : null;
};

test('drawn for one project: its name, "Show all", its rows and its count, and nothing that is the account\'s', async () => {
  // Two kinds, so the two rows are two cards and not one folded run.
  const page = { ...FIRST_PAGE, notifications: [row(1), row(7, { kind: 'vote_needed' }), row(8, { readAt: '2026-01-01T00:00:00.000Z' })] };
  const { html, rows, groups, disabled } = await drawn({ project: 'notes', page });
  assert.match(html, /<div id="notifications-project-scope"[^>]*><p[^>]*>Showing Notes only<\/p>/);
  assert.match(html, /<button id="notifications-project-show-all" type="button"[^>]*>Show all<\/button>/);
  assert.deepEqual(rows, [1, 7], 'the project\'s unread rows; the other project\'s row 2 and the app-less row 3 are not here');
  assert.deepEqual(groups, ['a:31'], 'one group, the project\'s');
  assert.match(tabText(html, 'notifications-tab-unread'), /\b4\b/, 'the tab prints the PROJECT\'s number (5 unread, less its 1 message), not the bell\'s 4 with the invite');
  assert.equal(tabText(html, 'notifications-tab-threads'), null, 'no Recent threads tab: that list is every project\'s');
  assert.ok(tabText(html, 'notifications-tab-all'));
  assert.doesNotMatch(html, /id="notifications-invites"|data-invite-app/, 'no pinned invite: it is the account\'s');
  assert.doesNotMatch(html, /id="notifications-mark-older"/, 'no week-old clear: it is the account\'s');
  assert.equal(disabled('notifications-screen-mark-all'), false, 'Mark all read has rows to clear');
});

test('drawn as the ordinary sheet: no project line, every project\'s rows, and what is the account\'s', async () => {
  const { html, rows, groups, disabled } = await drawn();
  assert.doesNotMatch(html, /notifications-project-scope|notifications-project-show-all|Showing /);
  assert.deepEqual(rows.sort(), [1, 2, 3], 'the feed, not narrowed');
  assert.equal(groups.length, 3, 'in its three groups');
  assert.ok(tabText(html, 'notifications-tab-threads'), 'Recent threads is offered');
  assert.match(html, /data-invite-app="9"/, 'the pinned invite');
  assert.match(html, /id="notifications-mark-older"/, 'the week-old clear');
  assert.equal(disabled('notifications-screen-mark-all'), false);
});

test('drawn for a project whose only unread row is a plain message: nothing listed, 0 printed, Mark all read off', async () => {
  const page = { ...WITH_MESSAGE, notifications: [row(6, { kind: 'channel_message' }), row(8, { readAt: '2026-01-01T00:00:00.000Z' })], unread: 1, messageUnread: 1 };
  const { html, rows, disabled, env } = await drawn({ project: 'notes', page });
  assert.deepEqual(rows, [], 'the Unread tab does not list a plain message');
  assert.doesNotMatch(tabText(html, 'notifications-tab-unread'), /\d/, 'and prints no number for it');
  assert.equal(disabled('notifications-screen-mark-all'), true, 'so there is nothing for Mark all read to clear');
  assert.match(html, new RegExp(message('notifications:sheet.empty.unread').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // The button and the list agree: pressed anyway, it asks for nothing.
  const before = env.calls.length;
  assert.equal(await env.P.markAllRead(), false);
  assert.equal(env.calls.length, before);
});

test('drawn before the project has answered: no "empty" line; for a slug that names nothing: the plain line over an empty list', async () => {
  const waiting = await drawn({ project: 'notes', answered: false });
  assert.match(waiting.html, /Showing one project only/, 'no name yet');
  assert.deepEqual(waiting.rows, []);
  assert.doesNotMatch(waiting.html, new RegExp(message('notifications:sheet.empty.unread').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'a list that has not been read does not say it is empty');

  const nothing = await drawn({ project: 'nothing-here', page: { notifications: [], hasMore: false, nextBefore: null, unread: 0, messageUnread: 0 } });
  assert.match(nothing.html, /<p[^>]*>Showing one project only<\/p>/, 'no project is named, so none is confirmed to exist');
  assert.deepEqual(nothing.rows, []);
  assert.match(nothing.html, new RegExp(message('notifications:sheet.empty.unread').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(nothing.html, /id="notifications-project-show-all"/, 'and the way back is there');
});

// A scope change in a MOUNTED sheet (search text, the kind chip, the
// expanded Unread view and the rows' own state starting over) needs a tree
// that re-renders, which this setup cannot mount. What can be held here is
// that the reset is made while rendering and that the scroller is keyed by
// scope; the held rows' reset is exercised directly below.
test('a change of scope starts the visit over: the reset is made in render, and the rows remount', () => {
  const body = SHEET_SRC.slice(SHEET_SRC.indexOf('export function NotificationsSheetView('));
  assert.match(body, /const scope = project \|\| null;\s*const \[scopeSeen, setScopeSeen\] = useState<string \| null>\(scope\);\s*if \(scopeSeen !== scope\) \{\s*setScopeSeen\(scope\);\s*setQuery\(''\);\s*setKindFilter\(null\);\s*setOlderShown\(false\);/);
  assert.match(body, /<div key=\{scope \|\| ''\} className="[^"]*" data-notif-scroller="">/);
  assert.match(body, /const held = useHeldUnread\(open, all, scope\);/);
});

test('rows held on Unread are one scope\'s: another scope lets them go as a close does', () => {
  // useHeldUnread's two steps, as it takes them when the scope changes.
  const { holdUnread } = loadTsx(SHEET_PATH);
  const sets = { held: new Set(), released: new Set(), asked: new Set() };
  const unreadView = (id) => ({ id, unread: true });
  const feed = [unreadView(1), unreadView(2)];
  holdUnread(sets, true, feed);
  const afterRead = [{ id: 1, unread: false }, unreadView(2)];
  holdUnread(sets, true, afterRead);
  assert.ok(sets.held.has(1), 'read while the sheet was open: still listed, dim');

  const project = [{ id: 1, unread: false }, unreadView(7)];
  holdUnread(sets, false, project); // the scope changed
  holdUnread(sets, true, project);
  assert.equal(sets.held.has(1), false, 'not listed on the project\'s Unread tab as if it had been read there');
  assert.ok(sets.held.has(7));
  const hook = SHEET_SRC.slice(SHEET_SRC.indexOf('export function useHeldUnread('), SHEET_SRC.indexOf('type ScreenRowProps'));
  assert.match(hook, /if \(scopeRef\.current !== scope\) \{\s*scopeRef\.current = scope;\s*holdUnread\(sets\.current, false, all\);\s*\}(?:\s*\/\/[^\n]*)*\s*holdUnread\(sets\.current, open, all\);/,
    'which is those two steps, in that order, while rendering');
});

// ── the address ────────────────────────────────────────────────────────

const APP_JS = read('public/js/app.js');

function loadApp(start, { signedIn = true } = {}) {
  const location = new URL(start, 'https://homeroom.test');
  const noop = () => undefined;
  const element = {
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, getAttribute: () => null, removeAttribute() {}, style: {},
    querySelector: () => null, querySelectorAll: () => [], appendChild() {}, addEventListener() {},
  };
  const context = vm.createContext({
    PlatformI18n: englishPlatformI18n(),
    location,
    history: { state: null, length: 1, pushState() {}, replaceState() {}, back() {} },
    URL, URLSearchParams, console, setTimeout, clearTimeout,
    document: {
      title: '', getElementById: () => element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, dispatchEvent() {},
    },
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    PlatformUI: new Proxy({ transition(fn) { fn(); } }, { get: (t, k) => (k in t ? t[k] : noop) }),
  });
  context.window = context;
  legacyScript(APP_JS).runInContext(context);
  const App = context.App;
  App.setChromeless = noop;
  App.navigateHome = noop;
  // The address under the sheet is another suite's; here the sheet presents at once.
  App._restoreAddressUnderSheet = (present) => present();
  const opened = [];
  context.NotificationsSheet = { open: (...args) => opened.push(args) };
  context.AppView = new Proxy({}, { get: () => noop });
  context.Home = new Proxy({}, { get: () => noop });
  const remembered = [];
  if (signedIn) {
    App.user = { id: 1, username: 'demo', hasPlatformAccess: true };
  } else {
    App.user = null;
    context.AuthScreens = {
      routeFromHash: () => null, hideAll: noop, show: noop,
      showSignInFor: (target) => remembered.push(target),
      rememberDeepLink: (target) => remembered.push(target),
    };
  }
  return { App, opened, remembered };
}

test('#notifications?app=<slug> opens the sheet on that project; #notifications is the ordinary sheet', () => {
  const project = loadApp('/#notifications?app=notes');
  project.App.restoreFromHash();
  assert.deepEqual(JSON.parse(JSON.stringify(project.opened)), [[{ project: 'notes' }]]);

  const plain = loadApp('/#notifications');
  plain.App.restoreFromHash();
  assert.deepEqual(JSON.parse(JSON.stringify(plain.opened)), [[]], 'no argument: the bell\'s own opening');

  const { App } = plain;
  assert.equal(App._notificationsProject('app=notes'), 'notes');
  assert.equal(App._notificationsProject('x=1&app=my-app-2&y=2'), 'my-app-2');
  assert.equal(App._notificationsProject('app=caf%C3%A9'), null, 'not a slug\'s shape: the ordinary sheet');
  assert.equal(App._notificationsProject('app=%E0%A4%A'), null, 'a broken escape is no project');
  assert.equal(App._notificationsProject('app='), null);
  assert.equal(App._notificationsProject('myapp=notes'), null);
  assert.equal(App._notificationsProject(''), null);
});

test('signed out, the whole address is remembered for after the sign-in', () => {
  const { App, opened, remembered } = loadApp('/#notifications?app=notes', { signedIn: false });
  App.restoreFromHash();
  assert.deepEqual(remembered, ['#notifications?app=notes'], 'the query rides the remembered link');
  assert.deepEqual(opened, [], 'and nothing opens before there is a session');
});
