'use strict';

// #5233: a proposal that has merged must leave the board's Waiting for
// approval column as soon as the merge lands, without a manual reload. The
// server's open-proposals list already excludes merged rows, so the
// lingering card is stale cache: App.handleVoteUpdate hands the WS event to
// AppView.noteSessionMerged, which patches the cached row's status and —
// while the board is not the surface showing — re-reads the board's
// proposals + merged parts in the background, so the row is under Done when
// the board next paints.
//
// The wiring test slices handleVoteUpdate out of app.js the way
// live-refresh-burst does; the helper's own behaviour runs the real
// app-view.js in a vm sandbox the way dev-kanban-buckets does.
//
// Run with: node --test tests/board-merged-card.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const APP_VIEW_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');

function sliceMember(src, signature) {
  const start = src.indexOf(`\n  ${signature}`);
  assert.ok(start >= 0, `${signature} is defined`);
  const close = '\n  },';
  const end = src.indexOf(close, start);
  return src.slice(start + 1, end + close.length);
}

// deepStrictEqual compares realm prototypes; the burst's args are built in
// the vm, so copy the values into host-realm arrays and objects first.
const normCall = (c) => [c[0], c[1], { ...c[2] }];

// ── handleVoteUpdate routes the merge to noteSessionMerged ─────────────────

function makeAppCtx({ currentTab = 'dev', currentSubTab = 'topic' } = {}) {
  const sandbox = {
    console,
    Promise,
    JSON,
    AppView: {
      noteSessionMerged: (id, slug, opts) => { sandbox.nsmCalls.push([id, slug, { ...opts }]); return true; },
      recheckFirstVersionNow: () => null,
      renderAppTab: () => {},
    },
    nsmCalls: [],
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `var calls = []; var App = { currentApp: 'demo', currentTab: ${JSON.stringify(currentTab)},`
    + ` currentSubTab: ${JSON.stringify(currentSubTab)}, _liveRefresh: (kind, ids, opts) => { calls.push([kind, ids, JSON.parse(JSON.stringify(opts))]); },\n`
    + `${sliceMember(APP_JS, 'handleVoteUpdate(data) {')}\n};`
    + 'globalThis.__App = App; globalThis.__calls = calls;',
    sandbox
  );
  return { App: sandbox.__App, calls: sandbox.__calls, nsmCalls: sandbox.nsmCalls };
}

test('handleVoteUpdate with merged: true hands the row to noteSessionMerged', () => {
  const h = makeAppCtx();
  h.App.handleVoteUpdate({ sessionId: 7, appSlug: 'demo', merged: true });
  assert.deepEqual(h.nsmCalls, [[7, 'demo', { live: false }]],
    'the merge is patched before the burst refresh reads');
  assert.deepEqual(Array.from(h.calls, normCall), [['vote', 7, { appSlug: 'demo', merged: true, home: true }]],
    'the burst still runs as before');
});

test('#6490: a live merge tells the helper production now runs it', () => {
  const h = makeAppCtx();
  h.App.handleVoteUpdate({ sessionId: 7, appSlug: 'demo', merged: true, live: true });
  assert.deepEqual(h.nsmCalls, [[7, 'demo', { live: true }]]);
});

test('the hand-off runs whatever tab is showing, and even when the app is not the current one', () => {
  for (const [currentTab, currentSubTab] of [['app', null], ['home', null], ['dev', 'forum']]) {
    const h = makeAppCtx({ currentTab, currentSubTab });
    h.App.handleVoteUpdate({ sessionId: 7, appSlug: 'other', merged: true });
    assert.deepEqual(h.nsmCalls, [[7, 'other', { live: false }]], `${currentTab}/${currentSubTab}: helper still called`);
    assert.deepEqual(Array.from(h.calls, normCall), [['vote', 7, { appSlug: 'other', merged: true, home: true }]]);
  }
});

test('a vote without merged does not reach noteSessionMerged', () => {
  const h = makeAppCtx();
  h.App.handleVoteUpdate({ sessionId: 7, appSlug: 'demo', merged: false });
  assert.deepEqual(h.nsmCalls, [], 'only merges patch the lists');
  h.App.handleVoteUpdate({ sessionId: 7, appSlug: 'demo' });
  assert.deepEqual(h.nsmCalls, [], 'an event without the flag at all either');
});

// ── noteSessionMerged, against the real app-view.js ────────────────────────

function makeViewCtx({ currentTab = 'dev', currentSubTab = 'topic' } = {}) {
  const events = [];
  const sandbox = {
    console,
    relTime: () => 'just now',
    escapeHtml: (s) => String(s == null ? '' : s),
    escapeAttr: (s) => String(s == null ? '' : s),
    App: { user: { id: 1 }, currentTab, currentSubTab },
    Kudos: { renderButton: () => '', attach: () => {} },
    CustomEvent: class {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
    dispatchEvent: (event) => { events.push(event.detail); return true; },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyScript(APP_VIEW_SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  const loads = [];
  // The opts object is built inside the vm realm; normalise it so
  // deepStrictEqual compares values, not realm prototypes.
  AppView._loadDevData = (opts) => {
    loads.push(opts && JSON.parse(JSON.stringify(opts)));
    return Promise.resolve(true);
  };
  return { AppView, loads, events, sandbox };
}

function stage(over) {
  const o = over || {};
  const ctx = makeViewCtx({ currentTab: o.currentTab, currentSubTab: o.currentSubTab });
  ctx.AppView.appData = { slug: 'demo' };
  ctx.AppView._devDataSlug = o.listsFor || 'demo';
  ctx.AppView._devDataReady = o.ready !== false;
  ctx.AppView._proposals = o.held === false
    ? []
    : [{ id: 7, pr_number: 70, pr_title: 'PR 7', status: o.status || 'promoted', linked_issues: [] }];
  ctx.AppView._mySessions = o.my || [];
  ctx.AppView._sharedSessions = o.shared || [];
  ctx.AppView._merged = o.mergedRows || [];
  ctx.AppView._topicProposal = o.topic || null;
  return ctx;
}

test('a proposal page up: the held row stops counting as open and the parts re-read in the background', () => {
  const { AppView, loads } = stage({ currentTab: 'dev', currentSubTab: 'topic' });
  assert.equal(AppView.noteSessionMerged(7, 'demo'), true);
  assert.equal(AppView._proposals[0].status, 'merged', 'the cached row is patched');
  assert.deepEqual(loads, [{ fresh: true, parts: ['promoted', 'merged'] }],
    'one background partial load, proposals + merged together');
});

test('a merging row is patched too (the merge has landed, not merely started)', () => {
  const { AppView } = stage({ status: 'merging' });
  AppView.noteSessionMerged(7, 'demo');
  assert.equal(AppView._proposals[0].status, 'merged');
});

test('on the board itself the helper patches but starts no load of its own', () => {
  const { AppView, loads } = stage({ currentTab: 'dev', currentSubTab: 'forum' });
  AppView.noteSessionMerged(7, 'demo');
  assert.equal(AppView._proposals[0].status, 'merged', 'the patch still lands');
  assert.deepEqual(loads, [], 'the burst’s own refresh covers the board showing live');
});

test('lists for another app: nothing patched, nothing fetched', () => {
  const { AppView, loads } = stage({ listsFor: 'demo' });
  assert.equal(AppView.noteSessionMerged(7, 'other'), false);
  assert.equal(AppView._proposals[0].status, 'promoted', 'the cached row is untouched');
  assert.deepEqual(loads, []);
});

test('no whole load yet (_devDataReady false): patched only, no partial load', () => {
  const { AppView, loads } = stage({ ready: false });
  assert.equal(AppView.noteSessionMerged(7, 'demo'), false);
  assert.equal(AppView._proposals[0].status, 'merged');
  assert.deepEqual(loads, []);
});

test('off the dev tab the background load still runs (caches only, no repaint)', () => {
  const { AppView, loads } = stage({ currentTab: 'app', currentSubTab: null });
  assert.equal(AppView.noteSessionMerged(7, 'demo'), true);
  assert.equal(AppView._proposals[0].status, 'merged');
  assert.deepEqual(loads, [{ fresh: true, parts: ['promoted', 'merged'] }]);
});

test('a row the lists do not hold leaves nothing to patch', () => {
  const { AppView, loads } = stage({ held: false });
  assert.equal(AppView.noteSessionMerged(7, 'demo'), true);
  assert.deepEqual(loads, [{ fresh: true, parts: ['promoted', 'merged'] }],
    'the board’s own reload keeps Done current');
});

// ── #6490: every cached copy leaves "Up for a vote" ────────────────────────

test('#6490: the viewer’s own row, a shared row and the open topic row are patched too', () => {
  const my = { id: 7, status: 'promoted', live_at: '2026-11-09T00:00:00Z' };
  const shared = { id: 7, status: 'merging' };
  const topic = { id: 7, status: 'promoted' };
  const { AppView, events } = stage({ held: false, my: [my], shared: [shared], topic });
  assert.equal(AppView.noteSessionMerged(7, 'demo'), true);
  for (const row of [my, shared, topic]) {
    assert.equal(row.status, 'merged', 'the row stops counting as open');
    assert.equal(row.live_at, null, 'not live yet: a missing field would read ✓ Live');
  }
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ id: 7, patch: { status: 'merged', live_at: null } }],
    'the change page and the request page’s section hear the same patch');
});

test('#6490: a live merge fills an empty live_at and keeps one it already had', () => {
  const my = { id: 7, status: 'merged', live_at: null };
  const shared = { id: 7, status: 'merged', live_at: '2026-11-01T00:00:00Z' };
  const { AppView, events } = stage({ held: false, my: [my], shared: [shared] });
  assert.equal(AppView.noteSessionMerged(7, 'demo', { live: true }), true);
  assert.ok(my.live_at, 'the empty live_at is filled');
  assert.equal(shared.live_at, '2026-11-01T00:00:00Z', 'a known live_at is kept');
  assert.equal(events.length, 1, 'the open page is told once');
  assert.equal(events[0].patch.status, 'merged');
  assert.ok(events[0].patch.live_at, 'and that it is live');
});

test('#6490: a closed row is left alone, and nothing is told', () => {
  const closed = { id: 7, status: 'closed' };
  const { AppView, events, loads } = stage({ held: false, my: [closed] });
  assert.equal(AppView.noteSessionMerged(7, 'demo'), true);
  assert.equal(closed.status, 'closed', 'a settled change does not flip');
  assert.deepEqual(events, []);
  assert.deepEqual(loads, [{ fresh: true, parts: ['promoted', 'merged'] }],
    'the board reload still lands');
});

test('#6490: a second merged event for a row already merged tells nothing', () => {
  const row = { id: 7, status: 'merged', live_at: '2026-11-01T00:00:00Z' };
  const { AppView, events } = stage({ held: false, my: [row] });
  AppView.noteSessionMerged(7, 'demo');
  assert.equal(row.live_at, '2026-11-01T00:00:00Z', 'production’s own live_at stands');
  assert.deepEqual(events, [], 'no second patch');
});

// ── #6490: a merge heard as a plain session update ─────────────────────────

function makeSessionCtx() {
  const sandbox = {
    console,
    Promise,
    JSON,
    AppView: {
      noteSessionMerged: (id, slug, opts) => { sandbox.nsmCalls.push([id, slug, { ...opts }]); return true; },
    },
    nsmCalls: [],
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `var calls = []; var App = { currentApp: 'demo', currentTab: 'dev', currentSubTab: 'topic',`
    + ` _liveRefresh: (kind, ids, opts) => { calls.push([kind, ids, JSON.parse(JSON.stringify(opts))]); },\n`
    + `${sliceMember(APP_JS, 'handleSessionUpdate(data) {')}\n};`
    + 'globalThis.__App = App; globalThis.__calls = calls;',
    sandbox
  );
  return { App: sandbox.__App, calls: sandbox.__calls, nsmCalls: sandbox.nsmCalls };
}

test('#6490: a session update saying the change merged patches the same caches', () => {
  for (const payload of [{ merged: true }, { status: 'merged' }]) {
    const h = makeSessionCtx();
    h.App.handleSessionUpdate({ sessionId: 7, appSlug: 'demo', ...payload });
    assert.deepEqual(h.nsmCalls, [[7, 'demo', { live: false }]], `${JSON.stringify(payload)} patches`);
    assert.deepEqual(Array.from(h.calls, normCall), [['session', 7, { appSlug: 'demo', home: true }]],
      'the burst still runs as before');
  }
});

test('#6490: an ordinary session update does not reach the merge helper', () => {
  const h = makeSessionCtx();
  h.App.handleSessionUpdate({ sessionId: 7, appSlug: 'demo' });
  assert.deepEqual(h.nsmCalls, [], 'only a merge patches the lists');
  assert.deepEqual(Array.from(h.calls, normCall), [['session', 7, { appSlug: 'demo', home: true }]]);
});

// ── #6490: the change page re-derives its pill ─────────────────────────────

test('#6490: a change page whose card was drawn before the merge steps past the open-vote pill', () => {
  const { AppView } = stage({ status: 'merged' });
  // Only the drawing helpers around the pill are faked; the real
  // statusPillState and _changeThreadView/_changeVotesView run.
  AppView._placedCategoryFor = () => null;
  AppView._categoryMeta = () => null;
  AppView.externalAgentProduct = () => null;
  AppView._changeTestingView = () => ({});
  AppView._changeShotsView = () => null;
  AppView._kudosOffered = () => false;
  AppView._codeMissing = () => false;
  AppView._stackedView = () => ({});
  AppView._voteRoster = {};
  const card = { pill: { state: { key: 'needs_vote', label: 'Up for a vote', tone: 'violet', yes: 1, majority: 2 } } };
  const item = {
    id: 7, status: 'merged', live_at: null, deployment_state: null, check_state: 'passing',
    category: { top: 'ui' }, yes_count: 1, votes_required: 2,
  };
  const goingLive = AppView._changeThreadView('proposal', item, card, { hero: {} });
  assert.equal(goingLive.status.key, 'deploying', 'the row’s status, not the card’s stale pill');
  assert.match(goingLive.status.label, /Going live/);

  item.live_at = '2026-11-09T00:00:00Z';
  const live = AppView._changeThreadView('proposal', item, card, { hero: {} });
  assert.notEqual(live.status.key, 'needs_vote', 'the open-vote pill is gone once production runs it');
  assert.match(live.status.label, /Live/);
});


// ── T2.3 (19 Nov 2026): the change page's header pill reads the stored row ──

test('T2.3: an open change whose stored row is not up for a vote wears the row\'s words, never "Vote 0/2"', () => {
  const { AppView } = stage({ status: 'promoted' });
  AppView._placedCategoryFor = () => null;
  AppView._categoryMeta = () => null;
  AppView.externalAgentProduct = () => null;
  AppView._changeTestingView = () => ({});
  AppView._changeShotsView = () => null;
  AppView._kudosOffered = () => false;
  AppView._codeMissing = () => false;
  AppView._stackedView = () => ({});
  AppView._voteRoster = {};
  const card = { pill: { state: { key: 'needs_vote', label: 'Vote · 0/2', tone: 'progress', yes: 0, majority: 2 } } };
  const item = (work) => ({
    id: 7, status: 'promoted', check_state: 'passing', category: { top: 'ui' }, yes_count: 0, votes_required: 2, work,
  });
  const view = (work) => AppView._changeThreadView('proposal', item(work), card, { hero: {} });
  // Its tests passed and only the screenshots are left.
  const shots = view({
    stage: 'checking', line: { code: 'shots' },
    words: { stage: { id: 'core:work.stage.shots' }, stageOthers: { id: 'core:work.stage.shots' }, line: { id: 'core:work.line.shots' } },
  });
  assert.equal(shots.pill.key, 'work_checking');
  assert.equal(shots.pill.label, 'Taking screenshots');
  assert.equal(shots.pill.title, 'Tests passed: only the before and after screenshots are left');
  assert.equal(shots.pill.spinner, true);
  assert.equal(shots.status.key, 'needs_vote', 'the live gates keep their own pill for the phase');
  // Syncing with main, an update on its way, the hold on its merge.
  assert.equal(view({ stage: 'checking', line: { code: 'syncing' }, words: { stage: { id: 'core:work.stage.syncing' }, line: null } }).pill.label, 'Syncing with main');
  const update = view({ stage: 'building', line: { code: 'update_queued' }, words: { stage: { id: 'core:work.stage.building' }, line: { id: 'core:work.line.updateQueued' } } });
  assert.equal(update.pill.label, 'Building');
  assert.equal(update.pill.title, 'An update is on its way');
  const hold = view({ stage: 'going_live', line: { code: 'github_checks' }, words: { stage: { id: 'core:work.stage.approved' }, line: { id: 'core:work.line.githubChecks' } } });
  assert.equal(hold.pill.label, 'Approved');
  assert.equal(hold.pill.tone, 'ok');
  const failing = view({ stage: 'checking', line: { code: 'checks_failing', failing: 2 }, words: { stage: { id: 'core:work.stage.checking' }, line: { id: 'core:work.line.checksFailingCount', values: { count: 2 } } } });
  assert.equal(failing.pill.tone, 'blocked');
  assert.equal(failing.pill.title, '2 tests failing');
  // Up for a vote, or no row: the vote's own pill.
  const up = view({ stage: 'up_for_vote', words: { stage: { id: 'core:work.stage.upForVote' }, line: null } });
  assert.equal(up.pill.key, 'needs_vote');
  assert.equal(view(null).pill.key, 'needs_vote');
});

test('T2.3: a merged or merging change keeps its own pill whatever its row says', () => {
  const { AppView } = stage({ status: 'merging' });
  const pill = { key: 'merging', label: 'Going live', tone: 'progress' };
  const work = { stage: 'checking', line: { code: 'shots' }, words: { stage: { id: 'core:work.stage.shots' }, line: null } };
  assert.equal(AppView._workPill({ status: 'merging', work }, pill), pill);
  assert.equal(AppView._workPill({ status: 'merged', work }, pill), pill);
  assert.equal(AppView._workPill({ status: 'promoted', work }, null), null, 'no pill (being built, closed) stays none');
});

// ── #7296: a merged change's card flips to Merged by itself ────────────────

test('#7296: a change listed as both promoted and merged reads as merged in the snapshot', async () => {
  const ctx = makeViewCtx();
  const { AppView } = ctx;
  ctx.sandbox.fetch = async (url) => {
    if (String(url).includes('/promoted')) {
      return {
        ok: true,
        json: async () => ({
          promoted: [{ id: 7, pr_number: 70, status: 'promoted', pr_title: 'PR 7' }],
          majority: 2,
          activeUsers: 3,
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({ merged: [{ id: 7, pr_number: 70, status: 'merged', live_at: null }] }),
    };
  };
  let refreshed = 0;
  ctx.sandbox.GroupChat = { refreshVoteControls: () => { refreshed += 1; } };

  const out = await AppView.loadVoteState('demo');
  assert.ok(out, 'the snapshot loaded');
  assert.equal(AppView.voteState.bySession['7'].status, 'merged',
    'the merged row wins over the stale promoted copy, by session id');
  assert.equal(AppView.voteState.byPrNumber['70'].status, 'merged', 'and by PR number');
  assert.equal(AppView.voteState.bySession['7'], AppView.voteState.byPrNumber['70'],
    'both maps name the one patched row');
  assert.equal(refreshed, 1, 'the cards are told to re-derive');
});

test('#7296: a promoted row with no merged twin stays promoted', async () => {
  const ctx = makeViewCtx();
  const { AppView } = ctx;
  ctx.sandbox.fetch = async (url) => ({
    ok: true,
    json: async () => (String(url).includes('/promoted')
      ? { promoted: [{ id: 8, pr_number: 80, status: 'promoted' }], majority: 1, activeUsers: 1 }
      : { merged: [{ id: 9, pr_number: 90, status: 'merged' }] }),
  });
  await AppView.loadVoteState('demo');
  assert.equal(AppView.voteState.bySession['8'].status, 'promoted');
  assert.equal(AppView.voteState.bySession['9'].status, 'merged');
});

test('#7296: a merge event patches the chat’s vote snapshot, even while another app is loaded', () => {
  for (const listsFor of ['demo', 'other']) {
    const ctx = stage({ listsFor });
    const { AppView } = ctx;
    // A DIFFERENT object from the board's row: loadVoteState builds its own.
    const snapshotRow = { id: 7, pr_number: 70, pr_title: 'PR 7', status: 'promoted', live_at: null };
    AppView.voteState = {
      bySession: { 7: snapshotRow },
      byPrNumber: { 70: snapshotRow },
      majority: 2,
      activeUsers: 3,
    };
    let refreshed = 0;
    ctx.sandbox.GroupChat = { refreshVoteControls: () => { refreshed += 1; } };

    const queued = AppView.noteSessionMerged(7, 'demo');
    assert.equal(queued, listsFor === 'demo', `${listsFor}: only the matching board queues a re-read`);
    assert.equal(AppView.voteState.bySession['7'].status, 'merged', `${listsFor}: the snapshot row is merged`);
    assert.equal(AppView.voteState.bySession['7'].live_at, null, 'not live yet');
    assert.equal(AppView.voteState.byPrNumber['70'].status, 'merged', 'the PR-number copy agrees');
    assert.equal(refreshed, 1, `${listsFor}: the chat is told once`);
    assert.equal(snapshotRow.status, 'merged', 'the object itself was patched once');
    if (listsFor === 'other') {
      assert.equal(AppView._proposals[0].status, 'promoted', 'the other app’s board row is untouched');
    }
  }
});

// ── #7296: a missed merge settles on the way back to the tab ────────────────

const FOREGROUND = (() => {
  const at = APP_JS.indexOf('App._foregroundResync = () => {');
  assert.ok(at > -1, 'App._foregroundResync not found');
  const end = APP_JS.indexOf('\n};', at);
  return APP_JS.slice(at, end + 3);
})();

function makeForegroundCtx(opts = {}) {
  const state = {
    now: 1_000_000,
    visible: opts.visible !== false,
    voteRow: opts.voteRow !== false,
  };
  const sandbox = {
    console,
    Date: { now: () => state.now },
    document: {},
    SessionState: { FOREGROUND_STALE_MS: opts.staleAfter || 30000, syncIfStale: () => {} },
    Offline: { isOffline: () => false },
    GroupChat: opts.chatSlug === null ? null : { appSlug: opts.chatSlug || 'demo' },
    AppView: {
      appData: opts.appData === undefined ? { slug: 'demo' } : opts.appData,
      refreshDevData: (what) => { sandbox.boardReads.push(what); },
      loadVoteState: (slug) => { sandbox.voteReads.push(slug); return Promise.resolve(); },
    },
    boardReads: [],
    voteReads: [],
    state,
  };
  Object.defineProperty(sandbox.document, 'visibilityState', {
    get: () => (state.visible ? 'visible' : 'hidden'),
  });
  sandbox.document.querySelector = () => (state.voteRow ? {} : null);
  sandbox.document.addEventListener = () => {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `var App = {
      currentApp: ${JSON.stringify(opts.currentApp === undefined ? 'demo' : opts.currentApp)},
      currentTab: ${JSON.stringify(opts.currentTab || 'dev')},
      _versionPollMissed: false,
      _sessionFromSnapshot: false,
      _lastResyncAt: 0,
      _lastForegroundViewReadAt: 0,
      loadVersion() {},
      ${sliceMember(APP_JS, '_resyncVoteSnapshot() {')}
    };
    ${FOREGROUND}
    globalThis.__App = App;`,
    sandbox
  );
  return { App: sandbox.__App, sandbox };
}

test('#7296: coming back to the dev tab re-reads the board once, then not again for 30 s', () => {
  const h = makeForegroundCtx();
  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.boardReads, ['all'], 'the board is re-read on the way back');
  assert.deepEqual(h.sandbox.voteReads, [], 'the board read covers the same app’s snapshot');

  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.boardReads, ['all'], 'a second focus event inside 30 s reads nothing');

  h.sandbox.state.now += 29_999;
  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.boardReads, ['all'], 'still inside the window');

  h.sandbox.state.now += 1;
  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.boardReads, ['all', 'all'], 'a full 30 s later it reads again');

  h.sandbox.state.now += 60_000;
  h.sandbox.state.visible = false;
  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.boardReads, ['all', 'all'], 'a hidden tab reads nothing');
});

test('#7296: coming back re-reads a chat snapshot for an app the dev board did not load', () => {
  const h = makeForegroundCtx({ currentTab: 'app', currentApp: 'demo', chatSlug: 'other' });
  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.boardReads, [], 'no dev board in view');
  assert.deepEqual(h.sandbox.voteReads, ['other'], 'the chat’s own app is re-read');
});

test('#7296: no row about a change on screen means no snapshot read', () => {
  const h = makeForegroundCtx({ currentTab: 'app', currentApp: 'demo', chatSlug: 'other', voteRow: false });
  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.voteReads, [], 'nothing to update');
});

test('#7296: on the dev tab for the chat’s own app, the board read stands in for the snapshot read', () => {
  const h = makeForegroundCtx({ currentTab: 'dev', currentApp: 'demo', chatSlug: 'demo' });
  h.App._foregroundResync();
  assert.deepEqual(h.sandbox.boardReads, ['all']);
  assert.deepEqual(h.sandbox.voteReads, [], 'refreshDevData already reads it');
});
