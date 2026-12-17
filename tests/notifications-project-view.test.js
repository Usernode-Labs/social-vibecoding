'use strict';

// The one-project view's own client state, in a vm sandbox of the shipped
// frontend/src/features/notifications/notifications.js.
//
// Run with: node --test tests/notifications-project-view.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(
  path.join(ROOT, 'frontend/src/features/notifications/notifications.js'),
  'utf8'
).replace(/^import \{ agoStamp \}.*$/m, '');

function load(fetchImpl) {
  const calls = { badge: 0, list: 0, reconcile: 0, toasts: [] };
  const storeState = { projectView: null, screenList: null, badgeTotal: 0 };
  const sandbox = {
    console,
    location: { search: '', hash: '' },
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      title: '',
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => ({ forEach: () => {} }),
      body: { appendChild: () => {} },
    },
    fetch: (...args) => fetchImpl(...args),
    PlatformUI: { isTouch: () => false, toast: (m) => calls.toasts.push(m) },
    PlatformI18n: englishPlatformI18n(),
    agoStamp: (ts) => ({ text: String(ts), title: String(ts) }),
    URLSearchParams, URL,
    App: { user: { id: 1 } },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const N = sandbox.Notifications;
  N._store = {
    get: () => storeState,
    set: (patch) => Object.assign(storeState, patch),
  };
  N._renderBadge = () => { calls.badge += 1; };
  N._renderList = () => {
    calls.list += 1;
    const p = N.project;
    storeState.projectView = p ? {
      slug: p.slug,
      name: p.app ? p.app.name : null,
      list: N._screenViews(p.items),
      canLoadMore: !!p.hasMore,
      loading: !!p.loading,
      unread: p.unread || 0,
      settled: !!p.settled,
    } : null;
  };
  sandbox.GroupChat = { reconcileDotsFromNotifications() { calls.reconcile += 1; } };
  return { N, calls, storeState };
}

const row = (over) => ({
  id: 1, kind: 'issue_opened', appId: 42, appSlug: 'plant-pal', appName: 'Plant Pal',
  readAt: null, createdAt: '2026-02-01T00:00:00Z', ...over,
});

test('openProject leaves the account-wide feed, counts and cursors untouched', async () => {
  const { N, calls, storeState } = load(async () => ({
    ok: true,
    json: async () => ({
      notifications: [row({ id: 11 })],
      hasMore: true,
      nextBefore: { createdAt: '2026-02-01T00:00:00Z', id: 11 },
      project: { id: 42, slug: 'plant-pal', name: 'Plant Pal' },
      unread: 3,
      messageUnread: 0,
    }),
  }));
  N.items = [row({ id: 1 }), row({ id: 2, appId: 99 })];
  N.unread = 7;
  N.messageUnread = 2;
  N.hasMore = true;
  N.nextBefore = { createdAt: 'old', id: 9 };
  N.unreadNextBefore = { createdAt: 'older', id: 8 };
  N.refreshTick = 4;
  const globalBefore = JSON.stringify({ items: N.items, unread: 7, messageUnread: 2, nextBefore: N.nextBefore, unreadNextBefore: N.unreadNextBefore, refreshTick: 4 });

  const ok = await N.openProject('plant-pal');
  assert.equal(ok, true);
  assert.equal(JSON.stringify({
    items: N.items, unread: N.unread, messageUnread: N.messageUnread,
    nextBefore: N.nextBefore, unreadNextBefore: N.unreadNextBefore, refreshTick: N.refreshTick,
  }), globalBefore, 'the account-wide state is unchanged');
  assert.equal(N.project.slug, 'plant-pal');
  assert.equal(N.project.items.length, 1);
  assert.equal(N.project.app.id, 42);
  assert.equal(N.project.unread, 3);
  assert.equal(storeState.projectView.slug, 'plant-pal');
  assert.equal(storeState.projectView.name, 'Plant Pal');
  assert.equal(storeState.projectView.unread, 3);
  assert.equal(calls.badge, 0, 'the badge is never rendered from a project reply');
});

test('a stale project reply is dropped when another project opens', async () => {
  const pending = [];
  const { N } = load(() => new Promise((resolve) => pending.push(resolve)));
  const first = N.openProject('first-project');
  const second = N.openProject('second-project');
  assert.equal(pending.length, 2);
  pending[0]({
    ok: true,
    json: async () => ({
      notifications: [row({ id: 90, appId: 1 })],
      hasMore: false, nextBefore: null,
      project: { id: 1, slug: 'first-project', name: 'First' },
      unread: 1, messageUnread: 0,
    }),
  });
  await first;
  assert.equal(N.project.slug, 'second-project');
  assert.equal(N.project.items.length, 0, 'the stale first reply was dropped');
  pending[1]({
    ok: true,
    json: async () => ({
      notifications: [row({ id: 99, appId: 2 })],
      hasMore: false, nextBefore: null,
      project: { id: 2, slug: 'second-project', name: 'Second' },
      unread: 1, messageUnread: 0,
    }),
  });
  await second;
  assert.equal(N.project.slug, 'second-project');
  assert.equal(N.project.items.length, 1);
  assert.equal(N.project.items[0].id, 99);
});

test('markProjectRead adopts counts and flips matching rows in both lists', async () => {
  const fetchCalls = [];
  const { N, calls } = load(async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      json: async () => ({
        unread: 5, messageUnread: 1, cleared: 2,
        project: { unread: 1, messageUnread: 0 },
      }),
    };
  });
  N.project = {
    slug: 'plant-pal',
    app: { id: 42, slug: 'plant-pal', name: 'Plant Pal' },
    items: [row({ id: 11 }), row({ id: 12 })],
    nextBefore: null, hasMore: false, loading: false,
    unread: 2, messageUnread: 0, settled: true, generation: 1,
  };
  N._projectGeneration = 1;
  N.items = [
    row({ id: 11 }),
    row({ id: 12 }),
    row({ id: 13, kind: 'channel_message' }),
    row({ id: 14, appId: 99 }),
  ];
  N.unread = 7;
  N.messageUnread = 1;

  const ok = await N.markProjectRead();
  assert.equal(ok, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/notifications/read');
  assert.deepEqual(JSON.parse(fetchCalls[0].init.body), { app_slug: 'plant-pal' });
  assert.equal(N.unread, 5);
  assert.equal(N.messageUnread, 1);
  assert.equal(N.project.unread, 1);
  assert.ok(N.project.items.every((n) => n.readAt));
  assert.ok(N.items[0].readAt && N.items[1].readAt, 'matching account rows flipped');
  assert.equal(N.items[2].readAt, null, 'a plain channel message stays unread');
  assert.equal(N.items[3].readAt, null, 'another project stays unread');
  assert.equal(calls.badge, 1);
  assert.equal(calls.reconcile, 1);
});

test('closeProject restores the full view', async () => {
  const { N, storeState, calls } = load(async () => ({
    ok: true,
    json: async () => ({
      notifications: [row({ id: 11 })], hasMore: false, nextBefore: null,
      project: { id: 42, slug: 'plant-pal', name: 'Plant Pal' },
      unread: 1, messageUnread: 0,
    }),
  }));
  N.items = [row({ id: 1, appId: 99 })];
  N.unread = 1;
  await N.openProject('plant-pal');
  assert.ok(storeState.projectView);
  N.closeProject();
  assert.equal(N.project, null);
  assert.equal(storeState.projectView, null);
  assert.equal(N.items.length, 1, 'the account feed is untouched');
  assert.equal(N.unread, 1);
  assert.ok(calls.list >= 2);
});
