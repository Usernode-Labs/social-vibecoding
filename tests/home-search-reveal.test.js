// Home's search row, always in view when Home opens.
//
// The row is the FIRST child inside #home-screen and is NOT sticky: it is on
// screen at the top of the page, at every width, and scrolls away with the
// page. Until 8 Dec 2026 a phone parked the scroller at the row's height and
// a pull brought it out (phone review, 23 Nov 2026); with no search in the
// top bar any more, the user's call was to keep it in sight. From scrollTop 0
// the kit's attachPullToRefresh (public/usernode-native/v1/native.js
// onTouchStart) arms the refresh, as before. Home._searchReveal now only
// stamps whether the row is showing (data-revealed) and brings a
// half-scrolled row out when it takes the focus.
//
// Run with: node --test tests/home-search-reveal.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const { HOME_SRC } = require('./helpers/home-modules');
const INDEX = read('public/index.html');

// A #home-screen / #home-search-bar pair with settable scrollTop and a
// measurable bar height — the two things the reveal controller reads.
function makeHome(opts = {}) {
  const barHeight = opts.barHeight == null ? 52 : opts.barHeight;
  const bar = {
    offsetHeight: barHeight,
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
  };
  const screen = {
    scrollTop: opts.scrollTop == null ? 0 : opts.scrollTop,
    addEventListener() { screen._scrollWired = true; },
    _scrollWired: false,
  };
  const els = { 'home-screen': screen, 'home-search-bar': bar };
  const page = { scrollTop: opts.scrollTop || 0 };
  const sandbox = {
    console,
    App: { user: { id: 1 } },
    document: {
      getElementById: (id) => els[id] || null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      createElement: () => ({ classList: { add() {} }, dataset: {} }),
      body: { appendChild: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout, clearTimeout, setInterval, clearInterval,
    URLSearchParams,
    requestAnimationFrame: (fn) => fn(),
    location: { search: opts.search || '' },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  sandbox.window = sandbox;
  if (opts.pageScroll) sandbox.PlatformUI = { scrollElement: () => page };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${HOME_SRC}\n;globalThis.__Home = Home;`, sandbox);
  return { Home: sandbox.__Home, screen, bar, page, sandbox };
}

test('mobile web reads the search row using document scrolling, and parks nothing', () => {
  const { Home, screen, bar, page } = makeHome({ pageScroll: true, barHeight: 58 });
  Home._searchReveal.sync();
  assert.equal(page.scrollTop, 0, 'Home opens at the top, the search in sight');
  assert.equal(screen.scrollTop, 0, 'the former inner pane no longer scrolls');
  assert.equal(bar.dataset.revealed, 'true');
  page.scrollTop = 340;
  Home._searchReveal.sync();
  assert.equal(page.scrollTop, 340, 'a background render preserves the reading position');
  assert.equal(bar.dataset.revealed, 'false');
});

// ── index.html structure ──────────────────────────────────────────

test('the bar is inside the home scroller, at the top of the content', () => {
  // The row is the welcome hero since 18 Dec 2026 (features/home/hero.tsx),
  // which keeps its id: the first thing in the column's sky, ahead of
  // Pinned apps, so scrolling down takes it away.
  const main = INDEX.slice(
    INDEX.indexOf('<main id="home-screen"'),
    INDEX.indexOf('<main id="browse-screen"')
  );
  assert.ok(main.includes('id="home-search-bar"'), 'bar lives inside #home-screen');
  assert.ok(
    main.indexOf('id="home-search-bar"') < main.indexOf('id="home-apps-section"'),
    'bar precedes the content, so scrolling down hides it'
  );
  assert.match(main, /<div class="home-sky" data-home-sky=""><section id="home-search-bar"/);
});

test('the bar is neither sticky nor class-hidden any more', () => {
  const barTag = INDEX.match(/<section id="home-search-bar"[^>]*>/)[0];
  assert.doesNotMatch(barTag, /\bsticky\b/,
    'a sticky bar could never scroll out of view');
  assert.doesNotMatch(barTag, /\bhidden\b/,
    'visibility is a scroll position now, not a class');
  assert.match(barTag, /data-revealed="true"/, 'ships in view, with the state stamped');
});

test('the content body no longer pads the scroller for a parked row', () => {
  // Its min-height:100% kept a short page scrollable by the row's height so
  // the row could be parked; nothing parks it now.
  const body = INDEX.match(/<div id="home-body"[^>]*>/)[0];
  assert.match(body, /class="[^"]*\bhome-body-fill\b/);
  const rule = read('public/css/app.css').match(/\.home-body-fill \{[^}]*\}/)[0];
  assert.doesNotMatch(rule, /min-height/);
});

// ── sync(): stamps, never scrolls ─────────────────────────────────

// 8 Dec 2026: no width parks the row. A phone used to; from 768px it never
// did (#17 of the 19 Oct polish board).
for (const phone of [true, false]) {
  test(`sync leaves Home at the top, the row in view (${phone ? 'phone' : 'from 768px'})`, () => {
    const { Home, screen, bar, sandbox } = makeHome({ barHeight: 58, scrollTop: 0 });
    sandbox.PlatformUI = { isPhoneLayout: () => phone };
    const glides = [];
    screen.scrollTo = (opts) => glides.push(opts);
    Home._searchReveal.sync();
    assert.equal(screen.scrollTop, 0);
    assert.equal(bar.dataset.revealed, 'true');
    assert.deepEqual(glides, []);
  });
}

test('the reveal controller has no parking left', () => {
  for (const gone of ['tucks', 'glide', 'pin', 'unpin', 'isPinned', 'shotRevealed']) {
    assert.equal(typeof makeHome().Home._searchReveal[gone], 'undefined', gone);
  }
});

for (const pageScroll of [false, true]) {
  test(`refresh preserves every search position (${pageScroll ? 'document' : 'element'} scrolling)`, () => {
    const { Home, page, screen, bar } = makeHome({ pageScroll });
    const scroller = pageScroll ? page : screen;
    for (const position of [0, 20, 52, 340]) {
      scroller.scrollTop = position;
      for (let refresh = 0; refresh < 3; refresh++) Home._searchReveal.sync();
      assert.equal(scroller.scrollTop, position);
      assert.equal(bar.dataset.revealed, position < 26 ? 'true' : 'false');
    }
  });
}

test('load leaves the scroll position where the viewer put it', async () => {
  const { Home, screen, sandbox } = makeHome();
  Home._probeShortcutSupport = () => {};
  Home.publishImproveTarget = () => {};
  Home._ensureLayoutLoaded = () => {};
  Home._healWidgetIcons = () => {};
  Home.render = () => Home._searchReveal.sync();
  let finish;
  sandbox.fetch = () => {
    assert.equal(screen.scrollTop, 0, 'nothing parked before the catalog request');
    return new Promise(resolve => { finish = resolve; });
  };
  const loading = Home.load();
  screen.scrollTop = 120;
  finish({ ok: true, json: async () => ({ apps: [] }) });
  await loading;
  assert.equal(Home._appsLoaded, true);
  assert.equal(screen.scrollTop, 120, 'the response does not move the page');
});

test('sync wires the scroll listener that stamps data-revealed', () => {
  const { Home, screen } = makeHome();
  Home._searchReveal.sync();
  assert.equal(screen._scrollWired, true);
});

test('mark: data-revealed flips with the scroll position', () => {
  const { Home, screen, bar } = makeHome({ barHeight: 52, scrollTop: 0 });
  Home._searchReveal.mark();
  assert.equal(bar.dataset.revealed, 'true', 'at rest at the top = revealed');
  screen.scrollTop = 52;
  Home._searchReveal.mark();
  assert.equal(bar.dataset.revealed, 'false', 'scrolled past the row = hidden');
  screen.scrollTop = 10;
  Home._searchReveal.mark();
  assert.equal(bar.dataset.revealed, 'true', 'mostly showing counts as revealed');
});

// ── Wiring pins ──────────────────────────────────────────────────

test('home syncs the reveal state', () => {
  assert.match(HOME_SRC, /Home\._searchReveal\.sync\(\);/,
    'home keeps the measured reveal state current');
});

test('the search input brings the row out on focus, and nothing parks it again', () => {
  const start = HOME_SRC.indexOf('_wireSearch() {');
  const wire = HOME_SRC.slice(start, HOME_SRC.indexOf('_wireDiscoveryCards(listEl, onChange)', start));
  assert.ok(wire.length > 200, 'located _wireSearch');
  // QA 2026-09-24 Q30c: focus REVEALS a row scrolled half away, which is
  // transparent there.
  assert.match(wire, /addEventListener\('focus', \(\) => \{\s*Home\._searchReveal\.reveal\(\);\s*\}\)/);
  assert.doesNotMatch(wire, /_searchReveal\.(pin|unpin)\(/);
});

test('home PTR is still element-mode on #home-screen', () => {
  // The kit only engages from scrollTop 0, where Home now opens.
  const app = read('public/js/app.js');
  assert.match(app, /pullToRefresh\(home,/);
  assert.match(app, /const home = document\.getElementById\('home-screen'\)/);
});

// QA 2026-09-24 Q30c: a row scrolled under a see-through header read through
// the logo, so it was transparent while half scrolled away. The row is the
// welcome hero now (18 Dec 2026), a sky of its own whose buttons a fade
// would take with it, so nothing fades; a focus still brings it out.
test('a row scrolled away stays drawn, and a focus reveals it', () => {
  const css = read('public/css/app.css');
  assert.doesNotMatch(css, /#home-search-bar\[data-revealed="false"\]/);
  for (const [from, to] of [[52, 0], [30, 0], [0, 0], [800, 800]]) {
    const { Home, screen, bar } = makeHome({ barHeight: 52, scrollTop: from });
    Home._searchReveal.reveal();
    assert.equal(screen.scrollTop, to, `from ${from}`);
    if (to === 0) assert.equal(bar.dataset.revealed, 'true');
  }
});
