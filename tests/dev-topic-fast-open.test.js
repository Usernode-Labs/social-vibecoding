// Fast open for topic pages (#4524, #6604): a request, proposal or
// governance page opened from a notification, a message card or any other
// link draws as soon as ITS OWN item has loaded, instead of waiting for the
// project's whole board.
//
// The full page that did this went in stage 6 of one thread host (13 Dec
// 2026): an item's address opens its project's Workshop with the item
// beside the list, and the panel starts the item read and the thread read
// together (openTopicInPanel; tests/topic-open-reads.test.js). What stays
// here is the head's side of it, which the panel paints through:
//   1. A repaint while the item is still loading keeps the thread mounted
//      on its ref alone (#6604).
//   2. A repaint for another project's unloaded change clears the old body
//      first, and a change that leaves the lists keeps its render (#6608).
//
// app-view.js is a plain browser script; we load its source into a vm
// context with the external globals stubbed (same approach as
// proposal-fetch-on-demand.test.js).
//
// Run with: node --test tests/dev-topic-fast-open.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'),
  'utf8'
);

function makeEl(id) {
  return {
    id,
    innerHTML: '',
    scrollTop: 0,
    _handlers: {},
    addEventListener(type, fn) { this._handlers[type] = fn; },
    querySelector() { return null; },
    querySelectorAll() { return { forEach() {} }; },
    scrollTo() {},
  };
}

// `fetchImpl` scripts the single-item fetch.
function makeAppView({ fetchImpl } = {}) {
  const els = {};
  const getEl = (id) => {
    if (id in els) return els[id];
    els[id] = makeEl(id);
    return els[id];
  };
  const state = { threadPresent: true };
  const thread = makeEl('dev-topic-thread');
  const switchTabCalls = [];
  const mountThreads = [];
  const unmountThreads = [];
  const heads = [];
  const fetchLog = [];
  const sandbox = {
    console,
    relTime: () => 'just now',
    URLSearchParams,
    location: { search: '' },
    App: {
      user: { id: 1 }, currentApp: 'demo',
      switchTab(...a) { switchTabCalls.push(a); },
    },
    Kudos: { renderButton: () => '<button class="kudos">k</button>' },
    GroupChat: {
      unmountThread() { unmountThreads.push(true); },
      mountThread(opts) { mountThreads.push(opts); },
      refreshVoteControls() {},
    },
    document: {
      getElementById: (id) => (
        id === 'dev-topic-thread' ? (state.threadPresent ? thread : null) : getEl(id)
      ),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
      addEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} },
    },
    fetch: (url) => { fetchLog.push(String(url)); return fetchImpl(url); },
    requestAnimationFrame: (fn) => fn(),
    alert() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    // The language runtime's global, as the shell publishes it.
    PlatformI18n: englishPlatformI18n(),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = { slug: 'demo' };
  AppView._renderTopicHead = () => { heads.push(AppView._findTopicItem()); };
  return {
    AppView, sandbox, thread, state, switchTabCalls, mountThreads, unmountThreads, heads,
    fetchLog,
  };
}

test('the full page\'s own open is gone (stage 6)', () => {
  assert.doesNotMatch(SRC, /_renderTopicSubView|_fetchTopicItem/);
});

test('#6604: a repaint while a page is still loading keeps the thread it mounted', () => {
  const h = makeAppView({
    fetchImpl: () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) }),
  });
  h.AppView._devTopic = { kind: 'issue', id: 30 };
  h.AppView._paintedTopic = null;
  // The row is still in flight, but the thread was mounted on the ref alone
  // and is reading: it is THIS page's stream, not a previous page to drop.
  // GroupChat.mountThread connects to the app before it sets activeThread
  // (`connect(appSlug)`), so a mounted thread always carries the app it is
  // in; the stub sets it the same way.
  h.sandbox.GroupChat.appSlug = 'demo';
  h.sandbox.GroupChat.activeThread = { type: 'issue', ref: 30, language: 'request' };
  h.AppView._clearTopicHeadBody();
  assert.deepEqual(h.unmountThreads, [], 'the page keeps the stream it is loading');

  // A different topic's thread is still a previous page, and goes.
  h.sandbox.GroupChat.activeThread = { type: 'issue', ref: 29, language: 'request' };
  h.AppView._clearTopicHeadBody();
  assert.equal(h.unmountThreads.length, 1, 'another topic\'s stream is unmounted');
});

// ── #6608: a switch to another project's change never shows the old page ──
//
// The head is published from `_renderTopicHead`. Its state now names the
// project it was painted for (`slug`) and the route it was published on
// (`route`), and a repaint for a DIFFERENT topic whose row is not in hand yet
// publishes a loading state instead of leaving the previous change's body
// under the new heading. The same topic that merely left the lists (closed or
// merged mid-view) keeps its last render.

function makeHeadAppView() {
  const els = {};
  const getEl = (id) => {
    if (!(id in els)) els[id] = makeEl(id);
    return els[id];
  };
  const thread = makeEl('dev-topic-thread');
  const publishes = [];
  const heads = [];
  const unmounted = { threads: 0, transcripts: [] };
  const sandbox = {
    console,
    relTime: () => 'just now',
    URLSearchParams,
    location: { search: '', hash: '', pathname: '/' },
    App: { user: { id: 1 }, currentApp: 'a', _currentRoute: '' },
    Kudos: { renderButton: () => '', attach() {} },
    GroupChat: {
      unmountThread() { unmounted.threads += 1; },
      mountThread() {},
      _react: () => ({
        unmountTranscript(el) { unmounted.transcripts.push(el); },
      }),
    },
    document: {
      getElementById: (id) => (id === 'dev-topic-thread' ? thread : getEl(id)),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
      addEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} },
    },
    UsernodeReact: {
      devBoard: {
        mountTopicHead: (host) => { heads.push(host); },
        publishTopicHead: (state) => { publishes.push(state); },
      },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    requestAnimationFrame: (fn) => fn(),
    alert() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    PlatformI18n: englishPlatformI18n(),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = { slug: 'a' };
  AppView._topicViewFor = () => ({ card: {}, body: {} });
  AppView._refreshAiAvailability = () => {};
  AppView._fillKudosHosts = () => {};
  AppView._loadVoteRoster = () => {};
  AppView._loadGovVoteRoster = () => {};
  AppView._govRequestNumber = () => null;
  AppView._loadGovRequest = () => {};
  return { AppView, sandbox, publishes, heads, unmounted };
}

function paintChange(h, { slug, id, route, status = 'promoted' }) {
  h.AppView.appData = { slug };
  h.sandbox.App._currentRoute = `#${route}`;
  h.AppView._devTopic = { kind: 'proposal', id };
  h.AppView._topicProposal = { id, status, pr_title: `Change ${id}` };
  h.AppView._renderTopicHead();
  return h.publishes.at(-1);
}

test('a repaint for another project\'s unloaded change clears the old body first (#6608)', () => {
  const h = makeHeadAppView();
  const first = paintChange(h, { slug: 'a', id: 12, route: 'app/a/dev/changes/12' });
  assert.equal(first.item.id, 12, 'the change\'s own row is published');
  assert.equal(first.loading, false, 'a drawn page is not a loading one');
  assert.equal(first.slug, 'a', 'with the project it was painted for');
  assert.equal(first.route, 'app/a/dev/changes/12', 'and the route it was published on');

  const before = h.publishes.length;
  const threadsBefore = h.unmounted.threads;
  const transcriptsBefore = h.unmounted.transcripts.length;

  // The viewer picks Community Tier Lists' #44 while The Best Color's #12 was
  // open. The new project's board read and by-id fetch are still in flight.
  h.AppView.appData = { slug: 'b' };
  h.sandbox.App._currentRoute = '#app/b/dev/changes/44';
  h.AppView._devTopic = { kind: 'proposal', id: 44 };
  h.AppView._topicProposal = null;
  h.AppView._renderTopicHead();

  const cleared = h.publishes.at(-1);
  assert.deepEqual(
    { card: cleared.card, body: cleared.body, item: cleared.item, loading: cleared.loading },
    { card: null, body: null, item: null, loading: true },
    'the previous change\'s votes and events are gone, not left under the new heading',
  );
  assert.equal(h.unmounted.threads, threadsBefore + 1, 'and its stream is dropped');
  assert.equal(h.unmounted.transcripts.length, transcriptsBefore + 1, 'with the transcript');
  for (const state of h.publishes.slice(before)) {
    assert.ok(!(state.item && state.item.id === 12), 'no publish after the switch carries #12\'s item');
  }

  // The new project's read lands: #44 paints under its own project.
  h.AppView._topicProposal = { id: 44, status: 'promoted', pr_title: 'Community Tier Lists change' };
  h.AppView._renderTopicHead();
  const painted = h.publishes.at(-1);
  assert.equal(painted.item.id, 44);
  assert.equal(painted.slug, 'b', 'the head names the project it was painted for');
  assert.equal(painted.route, 'app/b/dev/changes/44');
  assert.equal(painted.loading, false);
});

test('a change that leaves the lists mid-view keeps its last render (#6608)', () => {
  const h = makeHeadAppView();
  paintChange(h, { slug: 'a', id: 12, route: 'app/a/dev/changes/12' });
  const before = h.publishes.length;
  const threadsBefore = h.unmounted.threads;

  // Same topic, same project, its row gone (it closed or merged while open):
  // the page the reader is on stays readable.
  h.AppView._topicProposal = null;
  h.AppView._renderTopicHead();

  assert.equal(h.publishes.length, before, 'nothing is republished');
  assert.equal(h.unmounted.threads, threadsBefore, 'and its stream is left mounted');
});

// ── A new host never draws the topic before it ──
//
// `mountTopicHead` draws whatever the head's store holds, at once, and the
// store outlives the page it was painted for. Going from one project's change
// to another's makes a new `#gc-thread-head`. When the new change's row is
// already in hand nothing is cleared first (`_clearTopicHeadBody`), so a head
// mounted before its publish drew the previous change again, and that change
// read its row under the new project's slug. The read was cancelled a moment
// later; when the server answered sooner than that, its 404 was a console
// error, and the declared check "One before & after viewer..." failed on it
// every time it was reached from another project's change.

test('a change opened from another project\'s change is the first thing its head draws', () => {
  const h = makeHeadAppView();
  // What each mount draws: the store's state at that moment.
  const drawn = [];
  h.sandbox.UsernodeReact.devBoard.mountTopicHead = () => {
    const state = h.publishes.at(-1);
    drawn.push(state ? `${state.slug}/${state.item.id}` : 'nothing');
  };
  paintChange(h, { slug: 'a', id: 12, route: 'app/a/dev/changes/12' });
  // #44's row is in hand when it opens, as it is once the lists have landed.
  paintChange(h, { slug: 'b', id: 44, route: 'app/b/dev/changes/44' });
  assert.deepEqual(drawn, ['a/12', 'b/44']);
});

// ── A request's own stream survives a repaint before its row lands ──
//
// A request's (and a decision's) thread is mounted on its ref alone, before
// its row is in hand (openTopicInPanel). A repaint in that gap
// (_repaintCards → _renderTopicHead, the row still missing) dropped that
// thread as if it were the previous page's, and the paint that follows the
// row does not mount it again: the page drew its head and no replies. The
// declared check "Request page screenshots link to the full-size file…"
// failed on it whenever the repaint won the race.

function openRequestThread(h, { slug, number }) {
  h.AppView.appData = { slug };
  h.sandbox.App._currentRoute = `#app/${slug}/dev/issues/${number}`;
  h.AppView._devTopic = { kind: 'issue', id: number };
  h.sandbox.GroupChat.appSlug = slug;
  h.sandbox.GroupChat.activeThread = { type: 'issue', ref: number, language: 'request' };
}

test('a request\'s own thread stays mounted through a repaint before its row lands', () => {
  const h = makeHeadAppView();
  openRequestThread(h, { slug: 'a', number: 900010 });

  h.AppView._renderTopicHead();

  assert.equal(h.publishes.at(-1).loading, true, 'the head waits for its row');
  assert.equal(h.unmounted.threads, 0, 'but the request\'s own stream is not dropped');
  assert.equal(h.unmounted.transcripts.length, 0, 'nor its transcript');
});

test('a thread that is not the new topic\'s own is still dropped', () => {
  // Another project's request with the same number.
  const other = makeHeadAppView();
  openRequestThread(other, { slug: 'a', number: 7 });
  other.AppView.appData = { slug: 'b' };
  other.sandbox.App._currentRoute = '#app/b/dev/issues/7';
  other.AppView._renderTopicHead();
  assert.equal(other.unmounted.threads, 1, 'project a\'s stream is not left under b\'s heading');

  // A change with the request's number, in the same project.
  const change = makeHeadAppView();
  openRequestThread(change, { slug: 'a', number: 12 });
  change.sandbox.GroupChat.activeThread = { type: 'session', ref: 12, language: 'change' };
  change.AppView._renderTopicHead();
  assert.equal(change.unmounted.threads, 1, 'change #12\'s stream is not request #12\'s');
});
