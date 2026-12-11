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
  '_putCachedRow',
];
const APP_METHODS = ['_liveRefresh', '_flushLiveRefresh'];

const ALPHA = { id: 1, slug: 'alpha', name: 'Alpha' };
const BETA = { id: 2, slug: 'beta', name: 'Beta' };

/**
 * A page whose AppView holds `holds`, with `topic` open in the Workshop's
 * panel, opened while AppView held `openedIn`. Returns the sandbox and what
 * the page was asked to do.
 */
function page({ holds = BETA, openedIn = ALPHA, topic = { kind: 'issue', id: 7 }, readOnly = false } = {}) {
  const calls = { resync: [], head: 0, told: [], devData: [], events: [], rowRefresh: 0 };
  const timers = [];
  const AppView = {
    appData: openedIn,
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
    _liveHandedOff: null,
    _changeBoardSig: 'x',
  };
  const App = {
    currentApp: openedIn.slug, currentTab: 'dev', currentSubTab: 'forum',
    LIVE_REFRESH_MS: 0, _liveBurst: null,
    _refreshHomeLive() {},
  };
  const window = {
    UsernodeReact: { liveReads: { resync: (scope, p) => calls.resync.push(p) } },
    dispatchEvent: (e) => calls.events.push(e.detail),
  };
  const sandbox = {
    AppView, App, window, document: { querySelector: () => null },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    Promise,
  };
  vm.createContext(sandbox);
  vm.runInContext(`Object.assign(AppView, { ${VIEW_METHODS.map((n) => method(APP_VIEW, n)).join(',\n')} });`, sandbox);
  vm.runInContext(`Object.assign(App, { ${APP_METHODS.map((n) => method(APP_JS, n)).join(',\n')} });`, sandbox);
  // The thread opens in `openedIn`, as openTopicInPanel opens it…
  AppView._recordTopicProject();
  AppView._devTopic = topic;
  // …and AppView then holds `holds` (another project's page, or stage 4's
  // All workshop threads, which loads none).
  AppView.appData = holds;
  App.currentApp = holds ? holds.slug : null;
  const flush = () => { while (timers.length) timers.shift()(); };
  return { AppView, App, calls, flush };
}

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
  assert.equal(AppView._topicApp().data, ALPHA, 'AppView\'s own record, live');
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
  assert.match(open, /if \(!kind \|\| !id\) return;\s*\/\/ Stage 2 of one thread host: the thread keeps the project it opened in\.\s*AppView\._recordTopicProject\(\);/);
  assert.match(method(APP_VIEW, '_renderTopicSubView'), /AppView\._recordTopicProject\(\);/);
  assert.match(method(APP_VIEW, 'closeTopicPanel'), /AppView\._devTopic = null; AppView\._paintedTopic = null; AppView\._topicProject = null;/);
  assert.match(method(APP_VIEW, '_topicViewFor'), /AppView\._issueCardModel\(item, \{ noNav: true, readOnly: AppView\._topicApp\(\)\.readOnly \}\)/);
  const card = method(APP_VIEW, '_issueCardModel');
  assert.equal((card.match(/AppView\.readOnly/g) || []).length, 1, 'a board card still asks AppView, once');
});
