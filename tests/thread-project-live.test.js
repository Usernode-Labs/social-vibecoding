// A THREAD KEEPS ITS OWN PROJECT WHILE IT IS OPEN (11 Dec 2026; stage 2 of
// one thread host).
//
// Stage 1 (tests/thread-project.test.js) made a request's, a change's or a
// decision's page ask AppView._topicApp() which project it belongs to. Stage
// 2 records that project when the thread opens and keys the thread's own
// data and live updates by it, so a thread of project A stays current while
// AppView holds project B: what All workshop threads needs before it can
// draw a thread itself (stage 4). Until then a thread only opens in its own
// project's Workshop, where nothing here changes: the last test pins that.
//
// The methods run here are app-view.js's and app.js's own, read from the
// files, in a sandbox whose AppView holds "beta" while "alpha"'s thread is
// open.
//
// Run with: node --test tests/thread-project-live.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_VIEW = fs.readFileSync(path.join(ROOT, 'public/js/app-view.js'), 'utf8');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

/** A method of an object literal (two-space members), whole, as source. */
function method(src, name) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^  (?:async )?${name}\\(.*\\) \\{`).test(l));
  assert.ok(start >= 0, `defines ${name}`);
  const end = lines.findIndex((l, i) => i > start && l === '  },');
  return lines.slice(start, end + 1).join('\n').replace(/,$/, '');
}

const VIEW_METHODS = [
  '_topicApp', '_recordTopicProject', '_boardListsCurrent', '_boardListsHold', '_findItem', '_findTopicItem',
  'refreshShownTopic', 'refreshOpenChangeForRelease', '_pushIsFor', '_applyWorkStatePush', '_applyChangeWorkState',
  '_putCachedRow', '_fetchIssueByNumber', '_itemReadRow', '_itemUnanswered',
];
// app-view.js's own refreshDevData, for the tests that need its topic-page
// branch; page() stubs it with a recorder otherwise.
const REFRESH_DEV_DATA = method(APP_VIEW, 'refreshDevData');
const APP_METHODS = [
  '_liveRefresh', '_flushLiveRefresh', '_threadProjectRecord', '_threadPageIsOthers', '_appNewsForThread', 'handleAppUpdate',
  '_onAppFace', '_appIconIdOf',
];

const ALPHA = { id: 1, slug: 'alpha', name: 'Alpha' };
const BETA = { id: 2, slug: 'beta', name: 'Beta' };

/**
 * A page whose AppView holds `holds`, with `topic` open in the Workshop's
 * panel, opened while AppView held `openedIn`. Returns the sandbox and what
 * the page was asked to do.
 */
function page({ holds = BETA, openedIn = ALPHA, topic = { kind: 'issue', id: 7 }, readOnly = false, realDevData = false, rows = {} } = {}) {
  const calls = { resync: [], head: 0, told: [], devData: [], events: [], rowRefresh: 0, topicLive: [], fetched: [] };
  const timers = [];
  // Each page has its own copies of the records, which app news patches.
  const opened = openedIn && { ...openedIn };
  const held = holds === openedIn ? opened : holds && { ...holds };
  const AppView = {
    appData: opened,
    readOnly,
    _devTopic: null,
    _devTopicInPanel: true,
    _topicProject: null,
    _devDataSlug: null,
    _ghIssues: [],
    _proposals: [], _merged: [], _sharedSessions: [], _mySessions: [], _govProposals: [],
    _topicIssue: null, _topicIssueSlug: null, _topicProposal: null, _topicGov: null,
    _changeItems: new Map(),
    _renderTopicHead() { calls.head += 1; },
    _tellChangePage(id) { calls.told.push(id); },
    _refreshOpenRequestRow() { calls.rowRefresh += 1; return Promise.resolve(false); },
    refreshDevData(kind, opts) { calls.devData.push(kind); return undefined; },
    loadVoteState() { return null; },
    _refreshTopicLive(l) { calls.topicLive.push(l); return Promise.resolve(true); },
    _demoQS() { return ''; },
    _issueRowReads: null,
    _liveHandedOff: null,
    _changeBoardSig: 'x',
  };
  const App = {
    currentApp: openedIn.slug, currentTab: 'dev', currentSubTab: 'forum',
    LIVE_REFRESH_MS: 0, _liveBurst: null,
    _refreshHomeLive() {},
    _announceRefreshIntent() {},
    _applyAppFaceUpdate() {},
  };
  const window = {
    UsernodeReact: { liveReads: { resync: (scope, p) => calls.resync.push(p) } },
    dispatchEvent: (e) => calls.events.push(e.detail),
  };
  const sandbox = {
    AppView, App, window, document: { querySelector: () => null, getElementById: () => null },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    Promise,
    // Each project's own request rows, as /api/apps/<slug>/github-issues/<n>
    // answers them.
    fetch: async (url) => {
      calls.fetched.push(url);
      const m = /^\/api\/apps\/([^/]+)\/github-issues\/(\d+)$/.exec(url);
      const row = m && rows[m[1]] && rows[m[1]][m[2]];
      return { ok: !!row, status: row ? 200 : 404, json: async () => ({ issue: row }) };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`Object.assign(AppView, { ${VIEW_METHODS.map((n) => method(APP_VIEW, n)).join(',\n')} });`, sandbox);
  if (realDevData) vm.runInContext(`Object.assign(AppView, { ${REFRESH_DEV_DATA} });`, sandbox);
  vm.runInContext(`Object.assign(App, { ${APP_METHODS.map((n) => method(APP_JS, n)).join(',\n')} });`, sandbox);
  // The thread opens in `openedIn`, as openTopicInPanel opens it…
  AppView._recordTopicProject();
  AppView._devTopic = topic;
  // …and AppView then holds `holds` (another project's page, or stage 4's
  // All workshop threads, which loads none).
  AppView.appData = held;
  App.currentApp = holds ? holds.slug : null;
  const flush = () => { while (timers.length) timers.shift()(); };
  return { AppView, App, calls, flush };
}

/** Let every pending promise in the sandbox settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const live = (slugs, more = {}) => ({
  kinds: new Set(), ids: new Set(), numbers: new Set(), slugs: new Set(slugs),
  unnamed: false, devRead: false, resynced: new Set(), ...more,
});

test('the open thread answers its own project while AppView holds another', () => {
  const { AppView } = page({ readOnly: true });
  const own = AppView._topicApp();
  assert.equal(own.slug, 'alpha');
  assert.equal(own.loadedSlug, 'alpha');
  assert.equal(own.loaded, true);
  assert.equal(own.name, 'Alpha');
  assert.equal(own.readOnly, true, 'as it was when it opened');
  assert.equal(own.data.id, 1);
  assert.equal(own.data.slug, 'alpha');
  // A project AppView has not loaded at all (stage 4 records these).
  AppView._recordTopicProject('gamma', { id: 3, slug: 'gamma', name: 'Gamma' }, false);
  assert.equal(AppView._topicApp().slug, 'gamma');
  assert.equal(AppView._topicApp().readOnly, false);
  // Closed, it is AppView's project again.
  AppView._devTopic = null;
  assert.equal(AppView._topicApp().slug, 'beta');
});

test('a reply, a vote and a checks run for its project reach the open thread through the live burst', () => {
  // A request of alpha's: a reply on it (issue_update) re-reads its thread.
  const request = page();
  request.App._liveRefresh('issue', null, { appSlug: 'alpha', issueNumber: 7 });
  request.flush();
  assert.deepEqual(request.calls.resync, ['/api/apps/alpha/threads/7']);
  assert.equal(request.calls.rowRefresh, 1, 'and its row');
  assert.deepEqual(request.calls.devData, [], 'beta\'s board is not re-read for alpha');

  // A change of alpha's: a vote on it re-reads its thread and its page.
  const change = page({ topic: { kind: 'proposal', id: 55 } });
  change.App._liveRefresh('vote', 55, { appSlug: 'alpha' });
  change.flush();
  assert.deepEqual(change.calls.resync, ['/api/apps/alpha/threads/change/55']);
  assert.deepEqual(change.calls.events, [55], 'change-detail-refresh: the page re-reads itself');

  // A checks run names the change alone: its page re-reads by id, whichever
  // project the board holds.
  const checks = page({ topic: { kind: 'proposal', id: 55 } });
  checks.App._liveRefresh('checks', 55, {});
  checks.flush();
  assert.deepEqual(checks.calls.events, [55]);

  // Beta's news is not the thread's.
  const other = page();
  other.App._liveRefresh('issue', null, { appSlug: 'beta', issueNumber: 7 });
  other.flush();
  assert.deepEqual(other.calls.resync, [], 'beta\'s #7 is not alpha\'s #7');
  assert.deepEqual(other.calls.devData, ['issue'], 'beta\'s board takes it');
});

test('on a thread\'s own page, a burst about AppView\'s other project does not re-read the thread', () => {
  // The page (sub-tab "topic") is where refreshDevData answers for the shown
  // thread; it is gated by the thread's project, not by App.currentApp.
  const other = page({ realDevData: true });
  other.App.currentSubTab = 'topic';
  other.App._liveRefresh('issue', null, { appSlug: 'beta', issueNumber: 7 });
  other.flush();
  assert.deepEqual(other.calls.topicLive, [], 'beta\'s #7 is not alpha\'s #7');
  assert.deepEqual(other.calls.resync, []);

  // Alpha's own news still reaches it, through refreshShownTopic (AppView
  // holds beta, so the burst is not the board's).
  const own = page({ realDevData: true });
  own.App.currentSubTab = 'topic';
  own.App._liveRefresh('issue', null, { appSlug: 'alpha', issueNumber: 7 });
  own.flush();
  assert.deepEqual(own.calls.resync, ['/api/apps/alpha/threads/7']);
  assert.equal(own.calls.rowRefresh, 1);

  // A checks verdict names no app: the page of the change it names re-reads.
  const checks = page({ realDevData: true, topic: { kind: 'proposal', id: 55 } });
  checks.App.currentSubTab = 'topic';
  checks.App._liveRefresh('checks', 55, {});
  checks.flush();
  assert.equal(checks.calls.topicLive.length, 1);
  assert.deepEqual([...checks.calls.topicLive[0].ids], [55]);

  // Opened in AppView's own project, unchanged: its project's burst re-reads it.
  const same = page({ realDevData: true, holds: ALPHA });
  same.App.currentSubTab = 'topic';
  same.App._liveRefresh('issue', null, { appSlug: 'alpha', issueNumber: 7 });
  same.flush();
  assert.equal(same.calls.topicLive.length, 1);
});

test('A\'s #7, then B\'s #7, then back to A\'s #7: no row of B\'s is ever A\'s', async () => {
  const alphaSeven = { number: 7, title: 'alpha\'s seven' };
  const betaSeven = { number: 7, title: 'beta\'s seven' };
  const { AppView, App, calls } = page({
    holds: ALPHA, openedIn: ALPHA, rows: { alpha: { 7: alphaSeven }, beta: { 7: betaSeven } },
  });
  // A's #7, opened from A's Workshop: the board's row.
  AppView._devDataSlug = 'alpha';
  AppView._ghIssues = [alphaSeven];
  assert.equal(AppView._findTopicItem(), alphaSeven);

  // AppView moves to B, and B's #7 opens in the other view: B's board row,
  // then B's own read, fill the one request slot, tagged with B.
  AppView.appData = BETA; App.currentApp = 'beta';
  AppView._devDataSlug = 'beta';
  AppView._ghIssues = [betaSeven];
  AppView._recordTopicProject();
  assert.equal(AppView._topicApp().slug, 'beta');
  assert.equal(AppView._findTopicItem(), betaSeven);
  assert.equal(await AppView._fetchIssueByNumber(7), betaSeven);
  assert.equal(AppView._topicIssue, betaSeven);
  assert.equal(AppView._topicIssueSlug, 'beta');

  // Back to A's #7 while AppView still holds B (stage 4 records the thread's
  // project itself): neither B's board row nor B's slot answers for it, so
  // the page reads A's own row.
  AppView._recordTopicProject('alpha', ALPHA, false);
  assert.equal(AppView._findTopicItem(), null, 'nothing in hand is A\'s');
  assert.equal(AppView._findItem('issue', 7, 'alpha'), null);
  calls.fetched.length = 0;
  assert.equal(await AppView._fetchIssueByNumber(7), alphaSeven);
  assert.deepEqual(calls.fetched, ['/api/apps/alpha/github-issues/7']);
  assert.equal(AppView._findTopicItem(), alphaSeven);

  // Back to A's #7 by AppView loading A again: until A's board lands, B's
  // lists answer nothing for it.
  AppView._topicIssue = betaSeven; AppView._topicIssueSlug = 'beta';
  AppView.appData = ALPHA; App.currentApp = 'alpha';
  AppView._recordTopicProject();
  assert.equal(AppView._findTopicItem(), null, 'B\'s lists and B\'s slot are not A\'s');
  AppView._devDataSlug = 'alpha';
  AppView._ghIssues = [alphaSeven];
  assert.equal(AppView._findTopicItem(), alphaSeven);

  // A read of B's #7 still in flight when A's #7 is back paints nothing of
  // B's: the slot is filled only for the project open when it lands.
  const late = page({ holds: BETA, openedIn: BETA, rows: { beta: { 7: betaSeven } } });
  late.AppView._devTopic = { kind: 'issue', id: 7 };
  const reading = late.AppView._fetchIssueByNumber(7);
  late.AppView._recordTopicProject('alpha', ALPHA, false);
  assert.equal(await reading, null);
  assert.equal(late.AppView._topicIssue, null);
  await settle();
});

test('change and decision ids are global, so their one-slot caches cannot cross projects', () => {
  // chat_sessions.id and issues.id are SERIAL keys over every project.
  const schema = fs.readFileSync(path.join(ROOT, 'src/db/migrations/0001-baseline.sql'), 'utf8');
  for (const table of ['chat_sessions', 'issues']) {
    const def = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(\\s*id\\s+SERIAL PRIMARY KEY`);
    assert.match(schema, def, `${table}.id is one sequence for every project`);
  }
  // A change of B's in the slot never answers for A's change.
  const { AppView } = page({ topic: { kind: 'proposal', id: 55 } });
  AppView._topicProposal = { id: 56 };
  assert.equal(AppView._findTopicItem(), null);
  AppView._topicProposal = { id: 55 };
  assert.equal(AppView._findTopicItem().id, 55);
});

test('app news for the thread\'s project reaches it while AppView holds another; news for AppView\'s does not re-read it', () => {
  // A lock and an approval rule for alpha: the thread's record takes them and
  // the thread re-reads; beta's board is not touched.
  const { AppView, App, calls, flush } = page();
  App.handleAppUpdate({ type: 'app_update', action: 'lock_changed', appSlug: 'alpha', locked: true });
  flush();
  assert.equal(AppView._topicApp().data.locked, true);
  assert.equal(AppView.appData.locked, undefined, 'beta\'s record is beta\'s');
  assert.deepEqual(calls.resync, ['/api/apps/alpha/threads/7']);
  assert.equal(calls.rowRefresh, 1);
  assert.deepEqual(calls.devData, []);
  App.handleAppUpdate({ type: 'app_update', action: 'governance_changed', appSlug: 'alpha', approverPolicy: 'invited', approvalsRequired: 2 });
  App.handleAppUpdate({ type: 'app_update', action: 'visibility_changed', appSlug: 'alpha', collabVisibility: 'invited', viewVisibility: 'public' });
  flush();
  assert.equal(AppView._topicApp().data.approvals_required, 2);
  assert.equal(AppView._topicApp().data.view_visibility, 'public');
  assert.equal(AppView.appData.approvals_required, undefined);
  // A new name and icon for alpha: the thread's record takes them.
  App._onAppFace({ slug: 'alpha', name: 'Alpha Two', iconEmoji: 'A' }, 'push');
  assert.equal(AppView._topicApp().name, 'Alpha Two');
  assert.equal(AppView._topicApp().data.icon_emoji, 'A');
  assert.equal(AppView.appData.name, 'Beta');

  // Beta's lock, with alpha's thread on its own page: beta's news does not
  // re-read alpha's page, and alpha's record does not take it.
  const other = page();
  other.App.currentSubTab = 'topic';
  other.App.handleAppUpdate({ type: 'app_update', action: 'lock_changed', appSlug: 'beta', locked: true });
  other.flush();
  assert.deepEqual(other.calls.devData, []);
  assert.deepEqual(other.calls.resync, []);
  assert.equal(other.AppView._topicApp().data.locked, undefined);
  // On beta's board it refreshes the board, as before.
  other.App.currentSubTab = 'forum';
  other.App.handleAppUpdate({ type: 'app_update', action: 'lock_changed', appSlug: 'beta', locked: true });
  assert.deepEqual(other.calls.devData, ['lock']);

  // Opened in AppView's own project, as today: one record, the old path.
  const same = page({ holds: ALPHA, openedIn: ALPHA });
  same.App.currentSubTab = 'topic';
  same.App.handleAppUpdate({ type: 'app_update', action: 'lock_changed', appSlug: 'alpha', locked: true });
  same.flush();
  assert.deepEqual(same.calls.devData, ['lock']);
  assert.deepEqual(same.calls.resync, [], 'no second re-read through the burst');
});

test('refreshShownTopic and a release ask for the thread\'s project, not AppView\'s', () => {
  const { AppView, calls } = page();
  assert.equal(AppView.refreshShownTopic(live(['beta'], { numbers: new Set([7]) })), false);
  assert.equal(AppView.refreshShownTopic(live(['alpha'], { numbers: new Set([7]) })), true);
  assert.deepEqual(calls.resync, ['/api/apps/alpha/threads/7']);

  const change = page({ topic: { kind: 'proposal', id: 55 } });
  change.AppView._topicProposal = { id: 55, status: 'merged' };
  assert.equal(change.AppView.refreshOpenChangeForRelease('beta'), false);
  assert.equal(change.AppView.refreshOpenChangeForRelease('alpha'), true);
  assert.deepEqual(change.calls.told, [55]);
  assert.equal(change.calls.head, 1);
});

test('a work-state push for its project patches the thread\'s own row, and the board\'s only for the board\'s project', () => {
  const { AppView, calls } = page();
  AppView._devDataSlug = 'beta';
  const betaSeven = { number: 7, title: 'beta\'s seven' };
  const alphaSeven = { number: 7, title: 'alpha\'s seven' };
  AppView._ghIssues = [betaSeven];
  AppView._topicIssue = alphaSeven;
  AppView._topicIssueSlug = 'alpha';
  assert.equal(AppView._findTopicItem(), alphaSeven, 'the thread\'s row, not the board\'s row with the same number');

  const push = (appSlug, stage) => ({ type: 'work_state', appSlug, item: { kind: 'request', issueNumber: 7 }, state: { stage } });
  assert.equal(AppView._applyWorkStatePush(push('alpha', 'building')), true);
  assert.equal(alphaSeven.standing.stage, 'building');
  assert.equal(betaSeven.standing, undefined);
  assert.equal(calls.head, 1, 'the open thread repaints');
  assert.equal(AppView._applyWorkStatePush(push('beta', 'planned')), true);
  assert.equal(betaSeven.standing.stage, 'planned');
  assert.equal(alphaSeven.standing.stage, 'building', 'beta\'s push is not the thread\'s');

  // A change of alpha's: its own row and the page's item take the push.
  const change = page({ topic: { kind: 'proposal', id: 55 } });
  const own = { id: 55 };
  const item = { id: 55 };
  change.AppView._topicProposal = own;
  change.AppView._changeItems.set(55, item);
  change.AppView._proposals = [{ id: 56 }];
  const changePush = { type: 'work_state', appSlug: 'alpha', item: { kind: 'change', sessionId: 55 }, state: { stage: 'voting' } };
  assert.equal(change.AppView._applyWorkStatePush(changePush), true);
  assert.equal(own.work.stage, 'voting');
  assert.equal(item.work.stage, 'voting');
});

test('opened in AppView\'s own project, the thread reads and updates exactly as before', () => {
  const { AppView, calls } = page({ holds: ALPHA, openedIn: ALPHA });
  AppView._devDataSlug = 'alpha';
  const boardSeven = { number: 7 };
  AppView._ghIssues = [boardSeven];
  assert.equal(AppView._topicApp().slug, 'alpha');
  assert.equal(AppView._topicApp().data, AppView.appData, 'AppView\'s own record, live');
  AppView.readOnly = true;
  assert.equal(AppView._topicApp().readOnly, true, 'a change of role shows at once');
  assert.equal(AppView._findTopicItem(), boardSeven, 'the board\'s row, as before');
  assert.equal(AppView._boardListsHold('alpha'), AppView._boardListsCurrent());
  assert.equal(AppView.refreshShownTopic(live(['alpha'], { numbers: new Set([7]) })), true);
  assert.deepEqual(calls.resync, ['/api/apps/alpha/threads/7']);
  const push = { type: 'work_state', appSlug: 'alpha', item: { kind: 'request', issueNumber: 7 }, state: { stage: 'live' } };
  assert.equal(AppView._applyWorkStatePush(push), true);
  assert.equal(boardSeven.standing.stage, 'live');
});

test('a thread records the project it opens in, and the head\'s card asks the thread whether its viewer may only read', () => {
  const open = method(APP_VIEW, 'openTopicInPanel');
  assert.match(open, /if \(!kind \|\| !id\) return;[\s\S]*?\/\/ Stage 2 of one thread host: the thread keeps the project it opened in\.\s*const hosted = AppView\._hostProject;\s*if \(hosted\) AppView\._recordTopicProject\(hosted\.slug, hosted\.data \|\| null, !!hosted\.readOnly\);\s*else AppView\._recordTopicProject\(\);/);
  // Stage 4a: a host's own open names the project (null: AppView's), and an
  // open on the way to the page keeps it; the close lets it go.
  assert.match(open, /if \(project !== undefined\) AppView\._hostProject = project && project\.slug \? project : null;/);
  assert.match(method(APP_VIEW, 'closeTopicPanel'), /AppView\._hostProject = null;/);
  assert.doesNotMatch(APP_VIEW, /_renderTopicSubView/, 'the full page that recorded it too went in stage 6');
  assert.match(method(APP_VIEW, 'closeTopicPanel'), /AppView\._devTopic = null; AppView\._paintedTopic = null; AppView\._topicProject = null;/);
  assert.match(method(APP_VIEW, '_topicViewFor'), /AppView\._issueCardModel\(item, \{ noNav: true, readOnly: AppView\._topicApp\(\)\.readOnly \}\)/);
  const card = method(APP_VIEW, '_issueCardModel');
  assert.equal((card.match(/AppView\.readOnly/g) || []).length, 1, 'a board card still asks AppView, once');
});
