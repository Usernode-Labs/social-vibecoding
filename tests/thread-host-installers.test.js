// A THREAD'S OWN CONTROLS DO NOT WAIT FOR A PROJECT'S PAGE (14 Dec 2026).
//
// The ⋯ on a thread's head card, its priority / category / assignee chips
// and "How voting works" are opened by document-level handlers AppView
// installs once (_attrInit, _cardMenuInit; #1324). They were installed only
// at the top of renderDevView, a project's page, which All workshop threads
// never draws: on a cold load of that page the ⋯ on a thread in its column
// did nothing. openTopicInPanel, which every thread host opens through,
// installs them now. And what the menu's rows ask of "the project" is the
// thread's own (`_topicApp`), since that page loads none: the attribute
// popover opened nothing there, and Copy link copied `/app/null/…`.
//
// The real public/js/app-view.js in a vm (the harness
// tests/thread-open-failed.test.js uses); in Chromium:
// tests/thread-menu-cold-browser.test.js.
//
// Run with: node --test tests/thread-host-installers.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');

function makeAppView() {
  const listeners = [];
  const el = () => ({ addEventListener() {}, setAttribute() {}, removeAttribute() {}, querySelector() { return null; }, querySelectorAll() { return { forEach() {} }; }, firstElementChild: null });
  const sandbox = {
    console, URLSearchParams, relTime: () => '',
    location: { search: '', hash: '#workshop', pathname: '/' },
    App: { user: { id: 1 }, currentApp: null, currentTab: 'ai', switchTab() {} },
    GroupChat: { unmountThread() {}, mountThread() {} },
    document: {
      getElementById: () => el(),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
      addEventListener: (type) => listeners.push(type),
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ issue: { number: 7, title: 'A request', state: 'open' } }) }),
    requestAnimationFrame: (fn) => fn(),
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {}, removeEventListener() {},
    history: { replaceState() {}, pushState() {} },
    localStorage: { getItem: () => null, setItem() {} },
    PlatformI18n: englishPlatformI18n(),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.UsernodeReact = { devBoard: { prefetchThread() { return Promise.resolve(null); }, publishThreadRead() {} }, liveReads: { resync() {}, watch() { return () => {}; } } };
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = null;
  AppView._followPanelAddress = () => {};
  AppView._renderTopicHead = () => {};
  AppView._mountTopicThread = () => {};
  return { AppView, listeners };
}

test('opening a thread installs the head card\'s handlers, with no project\'s page drawn first', async () => {
  const { AppView, listeners } = makeAppView();
  assert.ok(!AppView._attrInited && !AppView._cardMenuInited, 'nothing installed on a cold load');
  await AppView.openTopicInPanel('issue', 7, { slug: 'alpha', data: { slug: 'alpha', name: 'Alpha' }, readOnly: false });
  assert.equal(AppView._attrInited, true, 'the attribute popover\'s and "How voting works"\' handlers');
  assert.equal(AppView._cardMenuInited, true, 'the ⋯ menu\'s');
  const clicks = listeners.filter((type) => type === 'click').length;
  await AppView.openTopicInPanel('issue', 7, { slug: 'alpha', data: { slug: 'alpha', name: 'Alpha' }, readOnly: false });
  assert.equal(listeners.filter((type) => type === 'click').length, clicks, 'once: a second thread installs nothing more');
});

test('in the same order as a project\'s page installs them, at the top of every thread\'s open', () => {
  const open = SRC.slice(SRC.indexOf('  async openTopicInPanel(kind, id, project) {'));
  const head = open.slice(0, open.indexOf('// A host\'s own open says which project'));
  assert.match(head, /if \(!kind \|\| !id\) return;[\s\S]*AppView\._attrInit\(\);\s*AppView\._cardMenuInit\(\);/);
  assert.match(SRC, /AppView\._attrInit\(\);\s*AppView\._cardMenuInit\(\);\s*\n\s*\/\/ #1085 chunk H: PARK the app frame/, 'a project\'s page still installs them too');
});

test('what the menu\'s rows ask of the project is the thread\'s own', () => {
  const popover = SRC.slice(SRC.indexOf('  async _openAttrPopover(chip) {'), SRC.indexOf('  _publishAttrPopover(patch) {'));
  assert.match(popover, /const slug = AppView\._topicApp\(\)\.loadedSlug;/, 'the attribute popover');
  assert.doesNotMatch(popover, /AppView\.appData/);
  const copies = SRC.match(/const slug = AppView\._topicApp\(\)\.slug;\n\s*(?:\/\/[^\n]*\n\s*)*const (?:url|items)/g) || [];
  assert.equal(copies.length, 3, 'Copy link on a change\'s, a decision\'s and a request\'s ⋯');
  const { AppView } = makeAppView();
  AppView._recordTopicProject('alpha', { slug: 'alpha' }, false);
  AppView._hostProject = { slug: 'alpha' };
  assert.equal(AppView._topicApp().loadedSlug, 'alpha', 'no project loaded, the thread\'s own answers');
});
