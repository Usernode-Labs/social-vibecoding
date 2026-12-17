// The Notifications sheet showing ONE project (#7884): `#notifications?app=<slug>`.
//
// A SECOND LIST, NEVER THE FEED NARROWED. ./notifications.js holds the
// account's feed: its rows, its two cursors and the count the bell paints.
// This module holds the same things for one project, read from the server
// with `?app=<slug>` (the filter is in the query, so paging stays inside the
// project) and published to a store of its own
// (./notifications-project-store.js). Opening it, paging it and leaving it
// touch none of the feed's rows or cursors, so "Show all" and the next
// ordinary opening find the sheet as it was. The bell's number is the
// account's throughout: this module adopts the server's account figure
// after a clear and never writes its own count there.
//
// ONE ROW, ONE OBJECT. A notification that is in both lists is the same
// object in both (`_shared`), so a row opened, cleared or saved here is read,
// cleared or saved in the feed too, with nothing to copy across. The row
// actions stay ./notifications.js's (the click router, the clear, the save);
// it finds a row that only this list holds through `find` / `rows` / `has`,
// which answer only while a project is showing.
//
// A classic script like ./notifications.js, for the same reason: no import
// and no export, so a test can evaluate the shipped source in a vm. It
// reaches the feed through `window.Notifications`, and ./mount.ts plants
// `_store`; without one (the vm harnesses, the prerender) nothing is drawn.

const ProjectNotifications = {
  _store: null,
  // The slug the sheet was asked to show; null while it is the ordinary sheet.
  slug: null,
  // { id, slug, name } once the server has resolved the slug. It stays null
  // for a slug that names nothing this person may see: the list is then
  // empty, and no live row is ever taken in.
  app: null,
  loaded: false,
  items: [],
  // The PROJECT's two figures (the route's `unread` / `messageUnread` under
  // `?app=`), never the account's.
  unread: 0,
  messageUnread: 0,
  nextBefore: null,
  hasMore: false,
  loading: false,
  unreadNextBefore: null,
  unreadHasMore: false,
  unreadLoading: false,
  refreshTick: 0,
  // Only the newest first-page read may fill the list; opening another
  // project, or leaving, drops whatever is still in flight.
  _generation: 0,
  _fetching: false,
  // A first page to ask for again: its answer predates a local read, or a
  // live row arrived before the project was known.
  _again: false,
  // The feed's refresh this list last followed (`sync`).
  _feedTick: null,
  _feedGeneration: null,
  // The unread rows in hand at the last settle, so `sync` can walk the
  // counts by what a row action changed since.
  _tally: { unread: 0, messages: 0 },

  _feed() {
    return (typeof window !== 'undefined' && window.Notifications) || null;
  },

  // The server's rule for a plain message (PLAIN_MESSAGE_SQL), which the
  // Unread tab neither lists nor counts.
  _plain(n) {
    return !!n && ((n.kind === 'conversation_message' && n.appId == null) || n.kind === 'channel_message');
  },

  _count() {
    const P = ProjectNotifications;
    let unread = 0;
    let messages = 0;
    for (const n of P.items) {
      if (!n || n.readAt) continue;
      unread += 1;
      if (P._plain(n)) messages += 1;
    }
    return { unread, messages };
  },

  // The feed's own object for a notification it holds, else the row itself.
  _shared(rows) {
    const feed = ProjectNotifications._feed();
    const mine = new Map();
    for (const n of (feed && Array.isArray(feed.items) ? feed.items : [])) if (n) mine.set(n.id, n);
    return rows.map((n) => (n && mine.get(n.id)) || n);
  },

  _clear(slug) {
    const P = ProjectNotifications;
    P._generation += 1;
    P.slug = slug;
    P.app = null;
    P.loaded = false;
    P.items = [];
    P.unread = 0;
    P.messageUnread = 0;
    P.nextBefore = null;
    P.hasMore = false;
    P.loading = false;
    P.unreadNextBefore = null;
    P.unreadHasMore = false;
    P.unreadLoading = false;
    P._fetching = false;
    P._again = false;
    P._tally = { unread: 0, messages: 0 };
  },

  // Show `slug`'s notifications. Opening the project already showing only
  // reads it again.
  open(slug) {
    const P = ProjectNotifications;
    if (typeof slug !== 'string' || !slug) return Promise.resolve(false);
    if (P.slug !== slug) {
      P._clear(slug);
      P._render();
    }
    const feed = P._feed();
    P._feedTick = feed ? feed.refreshTick : null;
    return P.refresh();
  },

  // Back to the ordinary sheet: this list is dropped, the feed is untouched.
  close() {
    const P = ProjectNotifications;
    if (P.slug == null) return;
    P._clear(null);
    P._render();
  },

  // The three questions ./notifications.js asks about a row it is acting on.
  find(id) {
    const P = ProjectNotifications;
    return P.slug != null ? P.items.find((n) => n && n.id === id) : undefined;
  },
  rows() {
    return ProjectNotifications.slug != null ? ProjectNotifications.items : null;
  },
  has(n) {
    return ProjectNotifications.slug != null && ProjectNotifications.items.includes(n);
  },

  _query(extra) {
    const params = new URLSearchParams({ limit: '100', app: String(ProjectNotifications.slug), ...extra });
    return `/api/notifications?${params.toString()}`;
  },

  _shown(rows) {
    const feed = ProjectNotifications._feed();
    const list = Array.isArray(rows) ? rows : [];
    return feed && typeof feed._shown === 'function' ? list.filter(feed._shown) : list;
  },

  async refresh() {
    const P = ProjectNotifications;
    if (P.slug == null) return false;
    const generation = ++P._generation;
    const feed = P._feed();
    // #7294's rule, for this list: a read that begins while this is in
    // flight makes its answer older than the clear.
    const readSeq = feed ? feed._localReadSeq : 0;
    const readPending = !!feed && feed._readsInFlight > 0;
    P._feedGeneration = feed ? feed._refreshGeneration : null;
    P._fetching = true;
    P._again = false;
    try {
      // `no-cache`: the network's answer, as every read of the feed asks.
      const res = await fetch(P._query({}), { cache: 'no-cache' });
      if (generation !== P._generation) return false;
      if (!res.ok) return false;
      const data = await res.json();
      if (generation !== P._generation) return false;
      if (feed && (feed._localReadSeq !== readSeq || readPending)) {
        P._again = true;
        if (!(feed._readsInFlight > 0)) return P.refresh();
        return false;
      }
      const app = data && data.project;
      P.app = app && app.id != null ? { id: app.id, slug: app.slug, name: app.name || '' } : null;
      P.items = P._shared(P._shown(data.notifications));
      P.unread = Number(data.unread) || 0;
      P.messageUnread = Number(data.messageUnread) || 0;
      P.hasMore = !!data.hasMore;
      P.nextBefore = data.nextBefore || null;
      // Seeded from the first page, as the feed's Unread cursor is (#5527).
      P.unreadHasMore = !!data.hasMore;
      P.unreadNextBefore = data.nextBefore || null;
      P.loaded = true;
      P.refreshTick += 1;
      P._tally = P._count();
      if (P._again) return P.refresh();
      return true;
    } catch (err) {
      console.warn('[notifications] project refresh failed', err);
      return false;
    } finally {
      if (generation === P._generation) {
        P._fetching = false;
        // An answer that could not be read still ends the wait: the list
        // says it is empty instead of staying blank. One set aside for a
        // local read is asked for again (readSettled), so the wait goes on.
        if (!P._again) P.loaded = true;
        P._render();
      }
    }
  },

  // ./notifications.js `_endLocalRead`: the last local read has met the
  // server, so a first page that was set aside for it is asked for again.
  readSettled() {
    const P = ProjectNotifications;
    if (P.slug != null && P._again && !P._fetching) void P.refresh();
  },

  _append(rows) {
    const P = ProjectNotifications;
    const seen = new Set(P.items.map((n) => n && n.id));
    for (const n of P._shared(P._shown(rows))) {
      if (!n || seen.has(n.id)) continue;
      P.items.push(n);
      seen.add(n.id);
    }
  },

  // The foot pager: the next page of this project's older notifications.
  async loadOlder() {
    const P = ProjectNotifications;
    if (P.slug == null || P.loading || !P.hasMore || !P.nextBefore) return;
    const generation = P._generation;
    P.loading = true;
    P._render();
    try {
      const res = await fetch(P._query({
        before: String(P.nextBefore.createdAt), before_id: String(P.nextBefore.id),
      }));
      if (!res.ok) return;
      const data = await res.json();
      if (generation !== P._generation) return;
      P._append(data.notifications);
      P.hasMore = !!data.hasMore;
      P.nextBefore = data.nextBefore || null;
      P._tally = P._count();
    } catch (err) {
      console.warn('[notifications] project loadOlder failed', err);
    } finally {
      if (generation === P._generation) {
        P.loading = false;
        P._render();
      }
    }
  },

  // The feed's rule (#5527), on this project's figures: the tab counts more
  // unread than the list holds.
  _unreadShort() {
    const P = ProjectNotifications;
    const tally = P._count();
    return tally.unread - tally.messages < P.unread - P.messageUnread;
  },

  // Fill the Unread tab up to its count, over `?unread=1` inside the project.
  async loadMoreUnread(options) {
    const P = ProjectNotifications;
    const pages = (options && options.pages) || 5;
    if (P.slug == null || P.unreadLoading) return;
    const generation = P._generation;
    P.unreadLoading = true;
    P._render();
    try {
      for (let page = 0; page < pages; page += 1) {
        if (!P.unreadHasMore || !P._unreadShort()) break;
        const cursor = P.unreadNextBefore
          ? { before: String(P.unreadNextBefore.createdAt), before_id: String(P.unreadNextBefore.id) }
          : {};
        const res = await fetch(P._query({ unread: '1', ...cursor }));
        if (!res.ok) break;
        const data = await res.json();
        if (generation !== P._generation) return;
        P._append(data.notifications);
        // An unread-only page reaches further back than the shared cursor,
        // so the rows are put back in the server's order.
        P.items.sort((a, b) => (
          (new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
          || (Number(b.id) - Number(a.id))));
        P.unreadHasMore = !!data.hasMore;
        P.unreadNextBefore = data.nextBefore || null;
        P._tally = P._count();
        P._render();
      }
    } catch (err) {
      console.warn('[notifications] project loadMoreUnread failed', err);
    } finally {
      if (generation === P._generation) {
        P.unreadLoading = false;
        P._render();
      }
    }
  },

  // "Mark all read" while one project is showing: that project's unread
  // rows and nothing else (the route's `{ app }`, markReadForProject). The
  // feed's rule: nothing flips until the server answers, and a failure says
  // so. The answer's `unread` is the account's, which the bell adopts.
  async markAllRead() {
    const P = ProjectNotifications;
    const slug = P.slug;
    if (slug == null || P.unread === 0) return false;
    const failed = () => window.PlatformUI?.toast?.(PlatformI18n.t('notifications:toast.markAllFailed'));
    try {
      const res = await fetch('/api/notifications/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: slug }),
      });
      if (!res.ok) { failed(); return false; }
      const data = await res.json();
      const feed = P._feed();
      const now = new Date().toISOString();
      const appId = P.slug === slug && P.app ? P.app.id : null;
      if (P.slug === slug) {
        for (const n of P.items) if (n && !n.readAt) n.readAt = now;
        P.unread = Number(data.project && data.project.unread) || 0;
        P.messageUnread = Number(data.project && data.project.messageUnread) || 0;
        P._tally = P._count();
      }
      if (feed) {
        // A row of this project the feed paged in and this list did not.
        for (const n of (appId != null && Array.isArray(feed.items) ? feed.items : [])) {
          if (n && n.appId === appId && !n.readAt) n.readAt = now;
        }
        feed.unread = Number(data.unread) || 0;
        feed.messageUnread = Number(data.messageUnread) || 0;
        feed._renderBadge?.();
        feed._renderList?.();
      }
      P._render();
      window.GroupChat?.reconcileDotsFromNotifications?.();
      return true;
    } catch (err) {
      console.warn('[notifications] project markAllRead failed', err);
      failed();
      return false;
    }
  },

  // A live row (`notification_new`), handed over by the feed's
  // handleIncoming BEFORE it takes the row in. Only this project's rows
  // enter, by the `appId` the server serialized, which is the predicate the
  // list was read with; every other project's row is left to the feed.
  handleIncoming(notif) {
    const P = ProjectNotifications;
    if (P.slug == null || !notif) return;
    if (!P.app) {
      // Not resolved yet: the first page in flight may predate this row.
      if (!P.loaded && P._fetching) P._again = true;
      return;
    }
    if (notif.appId !== P.app.id) return;
    const at = P.items.findIndex((n) => n && n.id === notif.id);
    const wasUnread = at >= 0 && !P.items[at].readAt;
    if (at >= 0) {
      const before = Date.parse(P.items[at].createdAt) || 0;
      const after = Date.parse(notif.createdAt) || 0;
      if (after > before) {
        P.items.splice(at, 1);
        P.items.unshift(notif);
      } else {
        P.items[at] = notif;
      }
    } else {
      P.items.unshift(notif);
    }
    if (!notif.readAt && !wasUnread) {
      P.unread += 1;
      if (P._plain(notif)) P.messageUnread += 1;
    }
    P._tally = P._count();
  },

  // Called by the feed's _renderList, which runs after everything that
  // changes a row: a read, a clear, a save, a live row, a refresh landing.
  sync() {
    const P = ProjectNotifications;
    if (P.slug == null) return;
    const feed = P._feed();
    // A refresh gave the feed new objects: hold the feed's again.
    P.items = P._shared(P.items);
    // What a row action read or put back since the last settle.
    const tally = P._count();
    P.unread = Math.max(0, P.unread + tally.unread - P._tally.unread);
    P.messageUnread = Math.max(0, P.messageUnread + tally.messages - P._tally.messages);
    P._tally = tally;
    // The feed read the server again (`notifications_changed`, a reconnect):
    // so does this list, unless its own read began after that one did.
    if (feed && feed.refreshTick !== P._feedTick) {
      P._feedTick = feed.refreshTick;
      const sheetOpen = !!(typeof window !== 'undefined' && window.NotificationsSheet?.isOpen?.());
      if (sheetOpen && !P._fetching && feed._refreshGeneration !== P._feedGeneration) void P.refresh();
    }
    P._render();
  },

  _render() {
    const P = ProjectNotifications;
    const store = P._store;
    if (!store) return;
    const feed = P._feed();
    const views = P.slug != null && feed && typeof feed._screenViews === 'function'
      ? feed._screenViews(P.items) : [];
    store.set({
      name: P.app ? P.app.name : null,
      loaded: P.loaded,
      screenList: P.slug != null ? views : null,
      screenCanLoadMore: P.hasMore,
      loadingMore: P.loading,
      badgeTotal: Math.max(0, P.unread - P.messageUnread),
      unreadCanLoadMore: P.unreadHasMore && P._unreadShort(),
      loadingUnread: P.unreadLoading,
      refreshTick: P.refreshTick,
      touch: typeof PlatformUI !== 'undefined' && !!PlatformUI.isTouch && PlatformUI.isTouch(),
    });
  },
};

if (typeof window !== 'undefined' && window.Notifications) {
  window.Notifications._project = ProjectNotifications;
}
