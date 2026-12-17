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
//
// The REAL shipped sources run here: both classic scripts in one vm, the
// sheet's controller over a stand-in for lib/sheet, and app.js's router.
//
// Run with: node --test tests/notifications-project-view.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');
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
const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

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

// ── the sheet's controller ─────────────────────────────────────────────

function loadSheetController(t) {
  const events = [];
  const store = createStore({ open: false, tab: null, project: null });
  let exit = null;
  const project = {
    open: (slug) => { events.push(['project.open', slug, store.get().open]); },
    close: () => { events.push(['project.close']); },
  };
  const window = {
    Notifications: { refresh: () => { events.push(['feed.refresh']); return Promise.resolve(true); }, _project: project },
  };
  // The module reads `window` when it is called, not only when it loads.
  const previous = global.window;
  global.window = window;
  t.after(() => { global.window = previous; });
  const mod = loadTsx(`${DIR}notifications-sheet-controller.js`, {
    cache: false,
    stubs: {
      './notifications-sheet-store.js': { notificationsSheetStore: store },
      // lib/sheet.ts's standing sheet, reduced to its flag and its exit.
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
  return { ...mod, store, events, exited: () => exit() };
}

test('open({ project }) presents the sheet already on that project; a plain open is the ordinary sheet', async (t) => {
  const { NotificationsSheet, store, events } = loadSheetController(t);

  NotificationsSheet.open({ project: 'notes' });
  assert.equal(store.get().project, 'notes');
  assert.deepEqual(events, [
    ['present', 'notes'], // the flag is set BEFORE the sheet is presented
    ['feed.refresh'], // the bell's own read, as on every opening
    ['project.open', 'notes', true],
  ]);

  events.length = 0;
  NotificationsSheet.open();
  assert.equal(store.get().project, null, 'the bell opens the ordinary sheet');
  assert.deepEqual(events, [['project.close'], ['present', null], ['feed.refresh']]);

  events.length = 0;
  NotificationsSheet.open({ project: '' });
  assert.equal(store.get().project, null, 'no slug is no project');
});

test('"Show all" drops the project in place; closing forgets it once the sheet has left', async (t) => {
  const { NotificationsSheet, showAllNotifications, store, events, exited } = loadSheetController(t);

  NotificationsSheet.open({ project: 'notes' });
  events.length = 0;
  showAllNotifications();
  assert.equal(store.get().project, null);
  assert.equal(store.get().open, true, 'the sheet stays up');
  assert.deepEqual(events, [['project.close']], 'no read: the feed was never narrowed');

  NotificationsSheet.open({ project: 'notes' });
  events.length = 0;
  const closing = NotificationsSheet.close();
  assert.equal(store.get().project, 'notes', 'still the project\'s list while it slides away');
  exited();
  await closing;
  await settle();
  assert.equal(store.get().project, null);
  assert.deepEqual(events, [['project.close']]);

  // Reopened on a project before the last close finished: it is kept.
  NotificationsSheet.open({ project: 'notes' });
  const closingAgain = NotificationsSheet.close();
  NotificationsSheet.open({ project: 'maps' });
  exited();
  await closingAgain;
  await settle();
  assert.equal(store.get().project, 'maps');
});

// ── the sheet ──────────────────────────────────────────────────────────

test('the sheet reads the project\'s store and list while one is showing, and says which', () => {
  const body = SHEET_SRC.slice(SHEET_SRC.indexOf('export function NotificationsSheetView('));
  assert.match(body, /const filtered = !!project;/);
  assert.match(body, /const snap = \(filtered \? projectSnap : feedSnap\)/, 'one of two stores, never a mix');
  assert.match(body, /const list = \(\): any => \(filtered \? controller\(\)\?\._project : controller\(\)\);/);
  assert.match(body, /void list\(\)\?\.markAllRead\(\);/, 'Mark all read is the list\'s on screen');
  assert.doesNotMatch(body, /controller\(\)\?\.(markAllRead|loadOlder|loadMoreUnread)\(/,
    'paging and the clear never go to the feed behind a project');
  assert.match(body, /canRead=\{!filtered && appGroups\.length > 1\}/);
  assert.match(body, /searching \|\| kindOn \|\| isThreads \|\| filtered \? null : <NotificationsPinnedSections \/>/);
  assert.match(body, /!searching && !filtered && groupedUnread && olderUnread\.length/,
    'the week-old clear is the account\'s, so it is not offered');
  assert.match(body, /id="notifications-project-scope"/);
  assert.match(body, /t\('notifications:sheet\.project\.showing', \{ project: projectSnap\.name \}\)/);
  assert.match(body, /id="notifications-project-show-all"[\s\S]{0,400}showAllNotifications\(\);/);

  assert.equal(message('notifications:sheet.project.showing', { project: 'Notes' }), 'Showing Notes only');
  assert.equal(message('notifications:sheet.project.showingUnnamed'), 'Showing one project only');
  assert.equal(message('notifications:sheet.project.showAll'), 'Show all');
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
