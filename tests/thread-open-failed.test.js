// A THREAD THAT COULD NOT BE OPENED, AND AN OPEN DECISION'S VOTE NAMES
// (14 Dec 2026, after stage 7 of one thread host).
//
// 1. The item's own read in the panel's open (AppView.openTopicInPanel) can
//    come back with nothing. Until now the open stopped there in silence and
//    left the panel with a cleared head. It now tells the thread host, by the
//    row the host was opened on (features/thread-host/read-failure.ts): no
//    answer at all (it threw, timed out, or the server failed) is `offline`,
//    and the host asks again through this same open; an answer of "no such
//    item" in a project that is here is `gone`; a thread that opens clears
//    the block before its page is mounted.
// 2. An open decision's roster re-reads after a gap (lib/live-reads.ts),
//    as a change's does, for the thread's own project, and the watcher is
//    released with the thread (closed, or another opened in its place).
//
// Loads the real public/js/app-view.js into a vm context with its externals
// stubbed (the harness tests/topic-open-reads.test.js uses). The host's side
// and the timing of asking again: tests/thread-read-failure.test.js; in
// Chromium: tests/thread-open-retry-browser.test.js.
//
// Run with: node --test tests/thread-open-failed.test.js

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
 * `answers` maps a path's tail (a RegExp) to a function answering the
 * fetch; anything else is a 404. `events` records, in order, what the open
 * told the host (`publish`) and what it drew (`mount`, `head`).
 */
function makeHarness({ answers = [], loaded = true } = {}) {
  const els = {};
  const el = (id) => { if (!(id in els)) els[id] = makeEl(id); return els[id]; };
  const fetches = [];
  const events = [];
  const watchers = [];
  const sandbox = {
    console,
    relTime: () => 'just now',
    URLSearchParams,
    location: { search: '', hash: '#workshop', pathname: '/' },
    App: { user: { id: 1 }, currentApp: loaded ? 'demo' : null, currentTab: 'dev', currentSubTab: 'workshop', switchTab() {} },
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
    fetch: (url, init) => {
      fetches.push({ url: String(url), init: init || null });
      for (const [re, answer] of answers) if (re.test(String(url).split('?')[0])) return answer(String(url));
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
      publishThreadRead(kind, id, failure) { events.push(['publish', kind, id, failure]); },
    },
    liveReads: {
      resync() {},
      watch(reread, options) {
        const w = { reread, reads: options && options.reads, live: true };
        watchers.push(w);
        return () => { w.live = false; };
      },
    },
  };
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = loaded ? { slug: 'demo' } : null;
  AppView._ghIssues = [];
  AppView._govProposals = [];
  AppView._followPanelAddress = () => {};
  AppView._renderTopicHead = () => { events.push(['head']); };
  AppView._mountTopicThread = () => { events.push(['mount']); };
  AppView.CHANGE_HOME_WAIT_MS = 50;
  const live = () => watchers.filter((w) => w.live);
  return { AppView, sandbox, fetches, events, watchers, live };
}

const throws = () => Promise.reject(new TypeError('Load failed'));
const published = (h) => h.events.filter((e) => e[0] === 'publish').map((e) => e.slice(1));

test('a request whose read has no answer tells its host so, and nothing is drawn under an empty head', async () => {
  for (const [label, answer] of [['503', () => json(503)], ['500', () => json(500)], ['threw', throws]]) {
    const h = makeHarness({ answers: [[/\/github-issues\/7$/, answer]] });
    await h.AppView.openTopicInPanel('issue', 7);
    assert.deepEqual(published(h), [['issue', 7, 'offline']], label);
    assert.equal(h.events.filter((e) => e[0] === 'head').length, 0, `${label}: no head painted for a thread that is not there`);
    assert.equal(h.AppView._devTopicInPanel, true, `${label}: the panel stays, holding the block`);
  }
});

test('a change and a decision whose read has no answer say so too', async () => {
  const change = makeHarness({ answers: [[/\/proposals\/501$/, () => json(502)], [/\/sessions\/501/, () => json(502)]] });
  await change.AppView.openTopicInPanel('proposal', 501);
  assert.deepEqual(published(change), [['proposal', 501, 'offline']]);
  const decision = makeHarness({ answers: [[/\/governance\/14$/, () => json(503)]] });
  await decision.AppView.openTopicInPanel('gov', 14);
  assert.deepEqual(published(decision), [['gov', 14, 'offline']]);
});

test('a read that answered "no such thread" is gone; a project not here yet says nothing, as before', async () => {
  const gone = makeHarness();
  await gone.AppView.openTopicInPanel('issue', 7);
  assert.deepEqual(published(gone), [['issue', 7, 'gone']]);
  const forbidden = makeHarness({ answers: [[/\/governance\/14$/, () => json(403)]] });
  await forbidden.AppView.openTopicInPanel('gov', 14);
  assert.deepEqual(published(forbidden), [['gov', 14, 'gone']], 'one the viewer may not see is gone too');
  const notHere = makeHarness({ loaded: false });
  await notHere.AppView.openTopicInPanel('issue', 7);
  assert.deepEqual(published(notHere), [], 'nothing to say about a project that is not loaded');
});

test('asking again is the same open: when it answers, the block goes before the page is mounted, and the page is drawn', async () => {
  let up = false;
  const h = makeHarness({
    answers: [[/\/governance\/14$/, () => (up ? json(200, { proposal: { id: 14, kind: 'secret_change', status: 'open', title: 'Rotate the key' } }) : json(503))]],
  });
  await h.AppView.openTopicInPanel('gov', 14);
  assert.deepEqual(published(h), [['gov', 14, 'offline']]);
  // Its discussion was mounted as soon as the panel held (#4640); no head.
  assert.deepEqual(h.events.map((e) => e[0]), ['mount', 'publish']);
  h.events.length = 0;
  up = true;
  await h.AppView.openTopicInPanel('gov', 14, null);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const order = h.events.map((e) => (e[0] === 'publish' ? `publish:${e[3]}` : e[0]));
  assert.ok(order.includes('publish:null'), 'the block is told to go');
  assert.ok(order.indexOf('publish:null') < order.lastIndexOf('head'), 'before the head is painted into the host');
  assert.ok(order.includes('head'), 'the page is drawn with no further press');
});

test('a change opened as its request\'s page fails under the row the host was opened on', async () => {
  // Change 501 is built for request #7, whose read has no answer.
  const h = makeHarness({
    answers: [
      [/\/sessions\/501\/home$/, () => json(200, { request: 7 })],
      [/\/github-issues\/7$/, () => json(503)],
    ],
  });
  h.AppView._requestHomeOf = async () => 7;
  await h.AppView.openTopicInPanel('proposal', 501);
  assert.deepEqual(h.AppView._devTopic && { kind: h.AppView._devTopic.kind, id: h.AppView._devTopic.id }, { kind: 'issue', id: 7 }, 'the request\'s page is the one shown');
  assert.deepEqual(published(h), [['proposal', 501, 'offline']], 'the host holds the change\'s row, so the failure is said under it');
});

test('a row the lists hold opens with no read, and clears any block', async () => {
  const h = makeHarness();
  h.AppView._ghIssues = [{ number: 7, title: 'Held', state: 'open' }];
  await h.AppView.openTopicInPanel('issue', 7);
  assert.deepEqual(published(h), [['issue', 7, null]]);
  assert.ok(h.events.some((e) => e[0] === 'head'));
});

test('an open decision registers one live re-read of its roster, keyed by its own project, and lets it go with the thread', async () => {
  const row = { id: 14, kind: 'secret_change', status: 'open', title: 'Rotate the key' };
  const h = makeHarness({ answers: [[/\/governance\/14\/votes$/, () => json(200, { yes: ['ada'], no: [] })]] });
  h.AppView._govProposals = [row];
  await h.AppView.openTopicInPanel('gov', 14);
  assert.equal(h.live().length, 1, 'one watcher while the decision is open');
  const w = h.live()[0];
  assert.equal(w.reads(new URL('https://x/api/apps/demo/governance/14/votes')), true, 'a correction of its roster reaches it');
  assert.equal(w.reads(new URL('https://x/api/apps/demo/governance/15/votes')), false);

  // A gap: the roster is read again, fresh, past the one it holds.
  h.fetches.length = 0;
  await w.reread({ reason: 'reconnect', reasons: ['reconnect'], urls: null });
  const asked = h.fetches.filter((f) => /\/governance\/14\/votes/.test(f.url));
  assert.equal(asked.length, 1, 'the roster is read again');
  assert.equal(asked[0].init && asked[0].init.cache, 'no-cache', 'past the service worker\'s saved copy');
  assert.equal(h.AppView._govVoteRoster[14].phase, 'ready');

  // Another thread in its place lets it go; so does closing.
  h.AppView._ghIssues = [{ number: 7, title: 'Held', state: 'open' }];
  await h.AppView.openTopicInPanel('issue', 7);
  assert.equal(h.live().length, 0, 'another thread opened in its place: released');
  await h.AppView.openTopicInPanel('gov', 14);
  assert.equal(h.live().length, 1);
  h.AppView.closeTopicPanel('gov', 14);
  assert.equal(h.live().length, 0, 'closed: released');
});

test('in another project\'s column, the roster is that project\'s', async () => {
  const row = { id: 14, kind: 'secret_change', status: 'open', title: 'Rotate the key' };
  const h = makeHarness({
    answers: [
      [/\/beta\/governance\/14$/, () => json(200, { proposal: row })],
      [/\/beta\/governance\/14\/votes$/, () => json(200, { yes: [], no: ['bo'] })],
    ],
  });
  await h.AppView.openTopicInPanel('gov', 14, { slug: 'beta', data: { slug: 'beta', name: 'Beta' }, readOnly: false });
  const w = h.live()[0];
  assert.ok(w, 'registered in the column too');
  assert.equal(w.reads(new URL('https://x/api/apps/beta/governance/14/votes')), true);
  assert.equal(w.reads(new URL('https://x/api/apps/demo/governance/14/votes')), false, 'not AppView\'s project');
  h.fetches.length = 0;
  await w.reread({ reason: 'visible', reasons: ['visible'], urls: null });
  assert.ok(h.fetches.some((f) => /^\/api\/apps\/beta\/governance\/14\/votes/.test(f.url)), 'read from the thread\'s own project');
});

test('a watcher whose decision is no longer shown lets itself go instead of reading', async () => {
  const row = { id: 14, kind: 'secret_change', status: 'open', title: 'Rotate the key' };
  const h = makeHarness();
  h.AppView._govProposals = [row];
  await h.AppView.openTopicInPanel('gov', 14);
  const w = h.live()[0];
  // The panel let it go without coming through closeTopicPanel.
  h.AppView._devTopic = null;
  h.fetches.length = 0;
  await w.reread({ reason: 'reconnect', reasons: ['reconnect'], urls: null });
  assert.equal(h.fetches.length, 0, 'nothing read');
  assert.equal(h.live().length, 0, 'released');
  assert.equal(w.reads(new URL('https://x/api/apps/demo/governance/14/votes')), false);
});

test('a request or a change registers no roster watcher of this kind', async () => {
  const h = makeHarness();
  h.AppView._ghIssues = [{ number: 7, title: 'Held', state: 'open' }];
  await h.AppView.openTopicInPanel('issue', 7);
  assert.equal(h.live().length, 0, 'a change\'s roster re-reads with its own page (topic-head.tsx ChangeDetail)');
});
