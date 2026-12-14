// A THREAD'S HOME IS LOOKED UP IN THE THREAD'S OWN PROJECT (14 Dec 2026).
//
// Opening a thread asks where it lives (public/js/app-view.js):
//   _requestHomeOf    the request whose page a change lives on;
//   _draftHomeOf      the thread an unproposed live draft's old address opens;
//   _closeVoteHomeOf  the request a vote to close is decided on.
// They read `App.currentApp || AppView.appData.slug`. In All workshop
// threads' column no project is loaded, so they answered null with no read,
// or asked the last project visited about another project's row: a change
// built for a request opened as its own page, a close vote as a bare
// decision. They now ask the thread's own project (`_homeSlug`, from
// `_topicApp`, which openTopicInPanel records before it asks), keep their
// caches by it, and a close vote's held-row shortcut reads only lists that
// are that project's. A project's Workshop asks its own project, as before.
//
// Loads the real app-view.js into a vm context (the harness
// tests/thread-open-failed.test.js uses). In Chromium:
// tests/thread-home-project-browser.test.js.
//
// Run with: node --test tests/thread-home-project.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');

function makeEl(id) {
  return {
    id, innerHTML: '', scrollTop: 0, firstElementChild: null,
    addEventListener() {}, setAttribute() {}, removeAttribute() {},
    querySelector() { return null; },
    querySelectorAll() { return { forEach() {} }; },
    scrollTo() {},
  };
}

const json = (status, body = {}) => Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });

/**
 * `loaded` is the project AppView holds (null: none, as on All workshop
 * threads). `answers` maps a path (a RegExp on the path without its query)
 * to its answer; anything else is a 404.
 */
function makeHarness({ loaded = null, answers = [] } = {}) {
  const els = {};
  const el = (id) => { if (!(id in els)) els[id] = makeEl(id); return els[id]; };
  const fetches = [];
  const asked = { votes: [], closes: [] };
  const sandbox = {
    console,
    relTime: () => 'just now',
    URLSearchParams,
    location: { search: '', hash: '#workshop', pathname: '/' },
    App: { user: { id: 1 }, currentApp: loaded, currentTab: 'ai', currentSubTab: null, switchTab() {}, navigateToAi() {} },
    GroupChat: { unmountThread() {}, mountThread() {}, refreshVoteControls() {} },
    UITelemetry: {},
    document: {
      getElementById: (id) => el(id),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
      addEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} },
    },
    fetch: (url) => {
      const u = String(url);
      fetches.push(u);
      for (const [re, answer] of answers) if (re.test(u.split('?')[0])) return answer(u);
      return json(404);
    },
    requestAnimationFrame: (fn) => fn(),
    alert() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {}, removeEventListener() {},
    history: { replaceState() {}, pushState() {} },
    localStorage: { getItem: () => null, setItem() {} },
    PlatformI18n: englishPlatformI18n(),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.UsernodeReact = {
    devBoard: {
      prefetchThread() { return Promise.resolve(null); },
      publishThreadRead() {},
      showVotes(id) { asked.votes.push(id); },
      showClose(id) { asked.closes.push(id); },
    },
    liveReads: { resync() {}, watch() { return () => {}; } },
  };
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = loaded ? { slug: loaded, name: loaded } : null;
  AppView._ghIssues = [];
  AppView._govProposals = [];
  AppView._followPanelAddress = () => {};
  AppView._renderTopicHead = () => {};
  AppView._mountTopicThread = () => {};
  AppView.CHANGE_HOME_WAIT_MS = 200;
  return { AppView, sandbox, fetches, asked };
}

/** As a host names its thread's project (thread-host.tsx ThreadProject), before the lookups run. */
function hostedIn(AppView, slug) {
  AppView._hostProject = { slug, data: { slug, name: slug }, readOnly: false };
  AppView._recordTopicProject(slug, { slug, name: slug }, false);
}

const changeHome = (request, draft = null) => () => json(200, { request, draft: draft ? { threadRootId: draft } : null });
const closeVote = (id, issueNumber) => () => json(200, { proposal: { id, kind: 'close_issue', status: 'open', payload: { issueNumber } } });

test('with no project loaded (All workshop threads), the three lookups ask the thread\'s own project', async () => {
  const h = makeHarness({
    answers: [
      [/^\/api\/apps\/beta\/threads\/change\/501$/, changeHome(7)],
      [/^\/api\/apps\/beta\/threads\/change\/502$/, changeHome(null, 4242)],
      [/^\/api\/apps\/beta\/governance\/14$/, closeVote(14, 9)],
    ],
  });
  hostedIn(h.AppView, 'beta');
  assert.equal(h.AppView._homeSlug(), 'beta');
  assert.equal(await h.AppView._requestHomeOf(501), 7, 'a change built for request #7');
  assert.equal(await h.AppView._draftHomeOf(502), 4242, 'an unproposed live draft\'s thread');
  assert.equal(await h.AppView._closeVoteHomeOf(14), 9, 'a vote to close request #9');
  assert.deepEqual(h.fetches.map((u) => u.split('?')[0]), [
    '/api/apps/beta/threads/change/501',
    '/api/apps/beta/threads/change/502',
    '/api/apps/beta/governance/14',
  ]);
  assert.ok(h.AppView._changeHomes.has('beta:501'), 'kept under the thread\'s project');
});

test('with another project loaded, they still ask the thread\'s own, and its cached answers are not this one\'s', async () => {
  const h = makeHarness({
    loaded: 'demo',
    answers: [
      [/^\/api\/apps\/beta\/threads\/change\/501$/, changeHome(7)],
      [/^\/api\/apps\/beta\/governance\/14$/, closeVote(14, 9)],
      [/^\/api\/apps\/demo\//, () => json(500)],
    ],
  });
  // What the loaded project said about its own #501 and decision 14.
  h.AppView._changeHomes.set('demo:501', Promise.resolve(99));
  h.AppView._devDataSlug = 'demo';
  h.AppView._govProposals = [{ id: 14, kind: 'rename', status: 'open', payload: {} }];
  hostedIn(h.AppView, 'beta');
  assert.equal(await h.AppView._requestHomeOf(501), 7, 'not demo\'s answer for its own #501');
  assert.equal(await h.AppView._closeVoteHomeOf(14), 9, 'demo\'s lists do not answer for beta\'s decision');
  assert.ok(h.fetches.every((u) => u.startsWith('/api/apps/beta/')), `only beta asked: ${h.fetches.join(', ')}`);
});

test('in a project\'s Workshop they ask that project, and its own lists answer a close vote with no read, as before', async () => {
  const h = makeHarness({
    loaded: 'demo',
    answers: [[/^\/api\/apps\/demo\/threads\/change\/501$/, changeHome(7)]],
  });
  h.AppView._devDataSlug = 'demo';
  h.AppView._govProposals = [{ id: 14, kind: 'close_issue', status: 'open', payload: { issueNumber: 9 } }];
  h.AppView._hostProject = null;
  h.AppView._recordTopicProject();
  assert.equal(h.AppView._homeSlug(), 'demo');
  assert.equal(await h.AppView._requestHomeOf(501), 7);
  assert.equal(await h.AppView._closeVoteHomeOf(14), 9);
  assert.deepEqual(h.fetches.map((u) => u.split('?')[0]), ['/api/apps/demo/threads/change/501'], 'the held close vote needs no read');
  // A decision that is not a close vote keeps its own page, from the lists.
  h.AppView._govProposals = [{ id: 15, kind: 'rename', status: 'open', payload: {} }];
  assert.equal(await h.AppView._closeVoteHomeOf(15), null);
});

test('opened in All workshop threads\' column: a change built for a request opens the request\'s page at it, a close vote the request at its close card', async () => {
  const h = makeHarness({
    answers: [
      [/^\/api\/apps\/beta\/threads\/change\/501$/, changeHome(7)],
      [/^\/api\/apps\/beta\/governance\/14$/, closeVote(14, 9)],
      [/^\/api\/apps\/beta\/github-issues\/(7|9)$/, (u) => json(200, { issue: { number: Number(u.split('?')[0].split('/').pop()), title: 'A request', state: 'open' } })],
    ],
  });
  const beta = { slug: 'beta', data: { slug: 'beta', name: 'Beta' }, readOnly: false };
  await h.AppView.openTopicInPanel('proposal', 501, beta);
  assert.deepEqual({ ...h.AppView._devTopic }, { kind: 'issue', id: 7 }, 'the request\'s page');
  assert.deepEqual(h.asked.votes, [501], 'at that change');
  assert.equal(h.AppView._topicApp().slug, 'beta', 'still the thread\'s own project');
  h.AppView.closeTopicPanel('issue', 7);

  await h.AppView.openTopicInPanel('gov', 14, beta);
  assert.deepEqual({ ...h.AppView._devTopic }, { kind: 'issue', id: 9 }, 'the request the vote would close');
  assert.deepEqual(h.asked.closes, [14], 'at its close card');
});

test('no thread\'s project and none loaded: nothing to ask, as before', async () => {
  const h = makeHarness();
  h.AppView._hostProject = null;
  h.AppView._topicProject = null;
  assert.equal(h.AppView._homeSlug(), null);
  assert.equal(await h.AppView._requestHomeOf(501), null);
  assert.equal(await h.AppView._draftHomeOf(501), null);
  assert.equal(await h.AppView._closeVoteHomeOf(14), null);
  assert.deepEqual(h.fetches, []);
});

test('the three lookups no longer read the loaded project directly', () => {
  for (const name of ['_requestHomeOf', '_draftHomeOf', '_closeVoteHomeOf']) {
    const at = SRC.indexOf(`  async ${name}(id) {`);
    assert.ok(at > 0, name);
    const body = SRC.slice(at, SRC.indexOf('\n  },\n', at));
    assert.match(body, /const slug = AppView\._homeSlug\(\);/, name);
    assert.doesNotMatch(body, /App\.currentApp|AppView\.appData/, name);
  }
  assert.match(SRC, /const held = AppView\._findItem\('gov', n, slug\);/, 'the held row comes only from the thread\'s project\'s lists');
});
