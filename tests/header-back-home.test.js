// Back/home buttons on secondary screens; Home's root header (#1569).
//
// ── What the bar looked like before ────────────────────────────────────
//
// `mode` was a boolean wearing three names. Only 'arrow' drew anything;
// 'home' meant HIDDEN — a leftover from #1443, which retired the house glyph
// because the chip's menu carries a Home row an inch to its right. True, and
// the cost was five screens with nothing in the bar at all: the app itself,
// Profile, Settings, Admin and Messages. Two more drew a CHEVRON with no
// href, which resolved to home — the right destination behind the wrong
// glyph, promising a level above a root screen that has none.
//
// ── The three modes, and why 'home' was redefined rather than added to ──
//
//   'none'   hidden. Home alone. The Browse list was here too until #2639:
//            you navigate INTO it from Home, so it takes the house like
//            every other such screen.
//   'home'   the house, to home. THE DEFAULT — `_showOnlyScreen` publishes it
//            on other screen swaps, so secondary screens keep a way out.
//   'arrow'  the chevron, one level UP to its own href.
//
// ~40 call sites already spelled the default 'home', and every one of them
// meant "no level above this" — which is exactly the screen that should offer
// home. So the meaning moved and the call sites did not, and the ones that
// had to change are the ones that must NOT offer it: Home itself.
//
// ── The bug this file exists to stop coming back ───────────────────────
//
// The bridge in features/header/mount.ts narrowed `mode` with
// `mode === 'arrow' ? 'arrow' : 'home'`. Correct while 'home' meant hidden,
// and a silent bug the moment it draws: setBackIcon('none') from Home arrived
// as 'home' and put a house on the one screen that must not have one. Every
// layer above was right — app.js computed 'none' and published 'none' — and
// one ternary turned it into its opposite. It took a browser to find; it
// takes one assertion to keep found.
//
// Run with: node --test tests/header-back-home.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { runModules, makeStoreStub } = require('./helpers/bundle-module');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const APP_JS = read('public/js/app.js');
const HEADER = read('frontend/src/features/header/platform-header.tsx');
const STORE = read('frontend/src/features/header/back-button-store.js');
const MOUNT = read('frontend/src/features/header/mount.ts');
const IMPROVE_CONTROLLER = read('frontend/src/features/improve/improve-controller.js');
const IMPROVE_STORE = read('frontend/src/features/improve/improve-store.js');
const CSS = read('public/css/app.css');

// ── 1. The three modes exist end to end ────────────────────────────────

test('the store declares three modes and prerenders the hidden one', () => {
  assert.match(STORE, /'none'\|'home'\|'arrow'/,
    'the typedef names all three, so an editor and a reader agree');
  const initial = STORE.slice(STORE.indexOf('const INITIAL = {'));
  assert.match(initial.slice(0, initial.indexOf('};')), /mode: 'none'/,
    "INITIAL is 'none': the prerendered anchor ships hidden, and a first "
    + 'client render that disagrees with the document is a hydration '
    + 'mismatch — a console error, which fails proposal checks');
});

test('the bridge narrows to all THREE, not to two', () => {
  // THE REGRESSION. `mode === 'arrow' ? 'arrow' : 'home'` silently turned
  // Home's own 'none' into a house.
  const at = MOUNT.indexOf('bridge.backButton = {');
  assert.ok(at > 0, 'the backButton bridge must exist');
  const body = MOUNT.slice(at, MOUNT.indexOf('\n  };', at));
  assert.match(body, /mode === 'none' \? 'none' : 'home'/,
    "'none' must survive the narrowing — it is the one mode that HIDES the "
    + 'slot, and collapsing it into the default puts a house on Home');
  assert.match(body, /mode === 'arrow' \? 'arrow'/, "…and 'arrow' still wins first");
});

test('setBackIcon maps the four modes and toggles all three glyphs', () => {
  const at = APP_JS.indexOf('  setBackIcon(mode, href) {');
  assert.ok(at > 0, 'setBackIcon must exist');
  const body = APP_JS.slice(at, APP_JS.indexOf('\n  },', at));
  // #2718 added 'close' — the ✕ inside a running app. One expression still
  // owns the mapping and the fallback is unchanged: anything unrecognised
  // falls to 'home' rather than 'none', because an unknown mode should leave
  // a way OFF the screen, not remove one.
  assert.match(body, /const slot = arrow \? 'arrow'\n\s+: mode === 'close' \? 'close'\n\s+: \(mode === 'none' \? 'none' : 'home'\);/,
    'one expression owns the mapping, and anything unrecognised falls to '
    + "'home' rather than 'none' — an unknown mode should leave a way OFF "
    + 'the screen, not remove one');
  assert.match(body, /backButton\?\.set\?\.\(slot, target\)/,
    'and the SAME value is what gets published');
  // The pre-hydration fallback has three nodes to keep in step again.
  assert.match(body, /toggle\('hidden', slot === 'none'\)/, 'the anchor hides on none');
  // EACH GLYPH NAMES ITS OWN MODE. It was `!arrow` / `arrow` — correct while
  // there were two of them and exactly the bug a third introduces, because
  // "not the arrow" silently drew the house for 'close' too.
  assert.match(body, /back-icon-arrow'\)\?\.classList\.toggle\('hidden', slot !== 'arrow'\)/);
  assert.match(body, /back-icon-home'\)\?\.classList\.toggle\('hidden', slot !== 'home'\)/);
  assert.match(body, /back-icon-close'\)\?\.classList\.toggle\('hidden', slot !== 'close'\)/);
});

// ── 2. Home's root-header rule ─────────────────────────────────────────

test('Home is the only root, and it gets that from the shared screen reveal', () => {
  // navigateHome is the obvious one. The other is the unrecognised-hash
  // branch of restoreFromHash, and it is not an edge case: an EMPTY hash is
  // an unrecognised one, so `/` takes it on every cold boot. Miss it and the
  // most-visited screen in the product is the one with the bug.
  const at = APP_JS.indexOf('  _showOnlyScreen(revealId, keepAlso) {');
  const body = APP_JS.slice(at, APP_JS.indexOf('\n  },', at));
  // #2639: Browse used to be grouped with Home here. It is not a root you
  // arrive at, it is one you go to from Home's "Find more apps", and landing
  // there with an empty bar left the chip menu's Home row as the only way
  // back. One rule still owns the answer, and now only Home is exempt.
  // #2718: the answer stopped being a two-way question when the tab bar
  // landed, so it is a TABLE (App._BACK_SLOT) that this one rule reads. A tab
  // ROOT shows nothing — its tab is on screen beside it, so a corner control
  // that goes home is a second way to press a button already in view — a
  // SUB-PAGE shows an arrow to its tab's root, and an APP shows the ✕ that
  // steps out of it.
  assert.match(body, /App\.setBackIcon\(\.\.\.App\._backSlotFor\(revealId\)\);/,
    'one rule, including cold boots and history navigation');
  assert.doesNotMatch(body, /'home-screen' \? 'none'/,
    'the answers live in the table, not in a chain of ternaries here');
  assert.doesNotMatch(APP_JS, /App\.setBackIcon\('none'\)/,
    'no per-entry override briefly shows the house before hiding it');

  for (const [label, anchor] of [
    ['navigateHome', "App._showOnlyScreen('home-screen', ['app-view']);"],
    ['the cold-boot branch', "App._showOnlyScreen('home-screen');"],
  ]) {
    const at = APP_JS.indexOf(anchor);
    assert.ok(at > 0, `${label} must reveal its root through the shared helper`);
  }

  // And neither writes the class by hand any more: #back-btn's className is
  // React's, so a classList write there is undone on the island's next
  // render — and it cannot express three states regardless.
  assert.ok(!/back-btn'\)\.classList\.add\('hidden'\)/.test(APP_JS),
    'no raw classList write into the React-owned anchor');
});

// ── 3. The glyphs ──────────────────────────────────────────────────────

test('the anchor renders both glyphs and hides exactly one', () => {
  assert.match(HEADER, /id="back-icon-arrow"\n\s+className=\{backArrow \? 'w-5 h-5' : 'hidden w-5 h-5'\}/,
    'the chevron shows on arrow');
  // NOT `!backArrow`. With three glyphs, "not the arrow" is two of them, so
  // each names its own mode — the same change public/js/app.js's
  // pre-hydration fallback made for the same reason.
  assert.match(HEADER, /id="back-icon-home"\n\s+className=\{mode === 'home' \? 'w-5 h-5' : 'hidden w-5 h-5'\}/,
    'the house shows on home, and on nothing else');
  assert.match(HEADER, /id="back-icon-close"\n\s+className=\{backClose \? 'w-5 h-5' : 'hidden w-5 h-5'\}/,
    'and the ✕ inside a running app');
  // Both in the COLD DOCUMENT. Rendering only the active one would take an
  // id out of the shipped inventory whenever the initial mode is the other,
  // and that inventory is a contract (tests/shell-id-inventory.test.js).
  assert.match(HEADER, /className=\{BACK_BTN_CLASS \+ \(mode === 'none' \? ' hidden' : ''\)\}/,
    "the anchor itself hides only on 'none'");
  // …once the router has published it. Until then the anchor keeps the
  // label the document has (`bootLabel`, frontend/src/lib/boot-chrome.ts):
  // app.js's boot step draws the slot before the bundle, with no words of
  // its own to write, and hydration must agree with what it drew.
  assert.match(HEADER, /aria-label=\{bootLabel \?\? \(backArrow \? t\('core:header\.back'\) : backClose \? t\('core:header\.closeApp'\) : t\('core:header\.home'\)\)\}/,
    'and the accessible name follows the glyph — three meanings, three names');
  assert.deepEqual(['back', 'closeApp', 'home'].map((name) => message(`core:header.${name}`)), ['Back', 'Close app', 'Home']);
});

// ── 4. The ladder inside an app ────────────────────────────────────────

test('the route decides where UP is, inside an app', () => {
  const at = HEADER.indexOf('function appRouteUpHref(');
  assert.ok(at > 0, 'the derivation must exist');
  const body = HEADER.slice(at, HEADER.indexOf('\n}', at));
  assert.match(body, /if \(!slug \|\| tab !== 'dev'\) return null;/,
    'the app tab itself has no level above it inside the app — it gets the '
    + '✕, which leaves to the page the app was opened from');
  // The dev chat's session route had a rung here (where it was opened
  // from, else Messages); the route is retired, and the router sends its old
  // address to the change's page, so the ladder has no session rung.
  assert.doesNotMatch(body, /'sessions'|sessionOrigin/, 'no session rung is left');
  // THE DISCUSSION IS A THREAD OF MESSAGES (#2718 review, #2763). The old
  // full-screen route still resolves for a legacy link, and its ‹ climbed to
  // the board — so a bell mention's Back landed on a Workshop the reader had
  // never been on. It agrees with App._backSlotFor now.
  assert.match(body, /subTab === 'chat'\) return '#messages';/,
    'the general chat goes up to the inbox it is a thread of');
  // #2916 moved a topic's way up into its pane, and stage 7 of one thread
  // host retired the topic sub-view itself: a topic opens beside its
  // Workshop list, whose route has nothing above it. So the ladder has no
  // topic rung, and no board for one to climb to.
  assert.doesNotMatch(body, /boardHref|'topic'/,
    'the ladder answers for no topic');
  // THE REGRESSION. `#app/${slug}/board` sent a viewer who had opened an
  // issue from the Workshop to the Kanban board — and that route APPLIES its
  // layout (AppView._setViewMode in restoreFromHash's alias block), so the
  // back arrow also rewrote their stored preference on the way.
  assert.ok(!/`#app\/\$\{slug\}\/board`/.test(body),
    'and no literal /board survives in the derivation');
  // AN APP'S WORKSHOP HAS NO BACK CONTROL (#2740 review), any app's — the
  // platform's own (#2843) was the exception this used to carry. It went up
  // to `#app/<slug>/app`: a ‹ from the mark's "Go to workshop" or Expand,
  // and both it and the ✕ the Workshop tab's arrival wore OPENED the app.
  assert.ok(!/`#app\/\$\{slug\}\/app`/.test(body),
    'nothing in the ladder climbs from the Workshop into the running app');
  assert.doesNotMatch(body, /subTab === 'forum'/,
    'the Workshop itself falls through to null: nowhere up to go');
  assert.match(body, /\n  return null;\s*$/, 'and null is the last answer');
});

test('the derived answer outranks the imperative one, and only inside an app', () => {
  // #2718 put ONE thing above the route: the app view's own 'close'. Inside
  // an app the ✕ is the whole way out — the Workshop and the app's other
  // views are rows of the mark's menu now, not a chevron's destination — so
  // a sub-route that used to earn an arrow gets the ✕ instead. The
  // DESTINATION is untouched: resolvedBackHref still prefers the route's
  // up-level href, so ✕ from a sub-route lands where its ← did.
  // #2916 put one answer between the two, a Workshop topic's in-pane chip
  // ('none' in the bar), until stage 7 of one thread host retired the topic
  // sub-view and its chip with it.
  assert.match(HEADER, /const mode = backMode === 'close' \? 'close'\n\s+: \(routeUp \? 'arrow' : backMode\);/,
    'an app view wins outright; an app route with a level above it wins over '
    + 'the imperative call; everything else keeps what setBackIcon published');
  assert.doesNotMatch(HEADER, /paneBack|topicBackHref/, 'no topic answer is left between them');
  // useBackSlot (24 Oct 2026) is where it is derived now, so the Duo's side
  // strip draws the same back as #back-btn; the header reads it back.
  assert.match(HEADER, /const href = routeUp\n\s+\|\| \(mode === 'home' \? homeHref\(\) : backHref\);/,
    "and 'home' resolves its own href rather than relying on a caller to "
    + 'pass one');
  assert.match(HEADER, /const \{ mode, href: resolvedBackHref, bootLabel \} = useBackSlot\(\);/);
});

// ── 4b. The ✕ in the dark (#7401) ──────────────────────────────────────

// Comments stripped, lengths kept, so a brace scan can tell whether a rule
// stands inside a width query.
function withoutComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

// How many @media blocks enclose `index` (0 means the rule is at the top).
function mediaDepthAt(css, index) {
  const s = withoutComments(css);
  const stack = [];
  let start = 0;
  for (let i = 0; i < index; i++) {
    const ch = s[i];
    if (ch === '{') { stack.push(s.slice(start, i).trim()); start = i + 1; }
    else if (ch === '}') { stack.pop(); start = i + 1; }
    else if (ch === ';' && !stack.length) start = i + 1;
  }
  return stack.filter((p) => p.startsWith('@media')).length;
}

test('the ✕ that closes an app is drawn dark in the dark (#7401)', () => {
  // The bug: on a phone the close button inherited the back arrow's cream
  // disc (--one-back-bg = --dark-cream-fill), a near-white button on the
  // night bar. It is drawn as the desktop header already draws it.
  const SELECTOR = 'html:root:is(.dark:not([data-app-tone="light"]), [data-app-tone="dark"]):not(.un-android) #platform-header #back-btn:has(> #back-icon-close:not(.hidden))';
  const at = CSS.indexOf(SELECTOR);
  assert.ok(at >= 0, 'app.css declares the dark close button rule');
  assert.equal(mediaDepthAt(CSS, at), 0,
    'it stands outside every width query, so it wins on a phone and on a computer');
  const open = CSS.indexOf('{', at);
  const body = CSS.slice(open + 1, CSS.indexOf('}', open));

  // It only paints while the ✕ is the glyph on show: :has() matches nothing
  // on the arrow or home states, so the cream disc stays for the back arrow.
  assert.match(SELECTOR, /:has\(> #back-icon-close:not\(\.hidden\)\)/);
  assert.match(SELECTOR, /\.dark:not\(\[data-app-tone="light"\]\)/,
    'the dark theme, except over a light app (which keeps today\'s look)');
  assert.match(SELECTOR, /\[data-app-tone="dark"\]/,
    'and a dark app under the light theme, on a phone and on a computer');
  assert.match(SELECTOR, /:not\(\.un-android\)/, "Android's bare ✕ keeps no disc");
  assert.match(body, /background:\s*#171715;/, 'the dark card colour');
  assert.match(body, /box-shadow:\s*inset 0 0 0 1px rgb\(255 254 234 \/ 0\.18\);/,
    "the desktop rule's one thin cream hairline");
  assert.match(body, /color:\s*var\(--dark-cream-ink\);/, "the dark look's light ink");
  // The arrow is untouched: the cream disc token still resolves that way in
  // the dark, so this is the ✕'s state alone.
  assert.match(CSS, /html:root\.dark \{[^}]*--one-back-bg: var\(--dark-cream-fill\);/,
    'the back arrow keeps its cream disc');
});

// ── 5. The Improve store, actually executed ───────────────────────────

function loadImprove(initial) {
  const store = makeStoreStub({
    slug: null, tab: 'app', subTab: null, selfHosted: false,
    boardView: 'workshop', ...initial,
  });
  const sandbox = {
    console, Promise, setTimeout, clearTimeout,
    location: { search: '', hash: '' },
    URLSearchParams,
    document: { getElementById: () => null, addEventListener: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // The REAL store module, in its own scope. Its `createStore` is the stub above, which is also what the controller
  // then writes into — one store, reached two ways, as in the bundle.
  runModules(sandbox, [['improve-store.js', IMPROVE_STORE]], {
    imports: {
      '../../lib/plain-store.js': { createStore: () => store },
      '../../lib/i18n/runtime': englishPlatformI18n(),
    },
    tail: 'window.__improveStore = { improveStore };',
  });
  // The one surface still listing these sessions. Flip `sheet.open` in a
  // test that needs the reload gate open; it is the notifications sheet's
  // flag, not the Improve panel's — that panel retired (#2718 review).
  const sheet = { open: false };
  runModules(sandbox, [['improve-controller.js', IMPROVE_CONTROLLER]], {
    imports: {
      // The module reads its words through the language runtime: the real one, in English.
      '../../lib/i18n/runtime': englishPlatformI18n(),
      '../apps/app-card.js': { iconViewFor: () => ({}) },
      // THE CONTROLLER PRESENTS NOTHING NOW (#2718 review). It adopted the
      // Improve panel's root through lib/kit-surface and swept the other
      // sheets through lib/sheet-controller; the panel retired, `open()`
      // forwards to the app-context sheet, and both stubs went with it. What
      // it does import is the notifications sheet's own open flag — the one
      // surface still listing these sessions, and the gate on reloading them.
      '../notifications/notifications-sheet-store.js': {
        notificationsSheetStore: { get: () => sheet, subscribe: () => () => {} },
      },
      './improve-store.js': sandbox.__improveStore,
      '../../lib/shell-snapshot': { saveShellSnapshot() {} },
    },
    tail: 'window.__improve = Improve;',
  });
  return { Improve: sandbox.__improve, store, sandbox };
}

// ── 5b. The layout the route was in ─────────────────────────────────
//
// `boardView` is published with every Dev route (Improve.setTab). It told a
// topic's back which board to go to (#2916, #3103), and the document's title
// reads it now. A topic's page and its back went with stages 6 and 7 of one
// thread host, and with them `boardHref`, `topicBackHref` and the topic
// origin (`enterTopicFrom`, `topicOrigin`) that only that page read.

test('the route publishes the layout it is in', () => {
  for (const [mode, expected] of [['workshop', 'workshop'], ['kanban', 'kanban']]) {
    const { Improve, store, sandbox } = loadImprove({ slug: 'demo-app' });
    sandbox.AppView = { _getViewMode: () => mode };
    Improve.setTab('dev', 'forum');
    assert.equal(store.state.boardView, expected, `the ${mode} layout`);
  }
});

test('the layout is read from AppView, not from the board frame', () => {
  // A cold deep link never mounts a board, so the view-mode store in
  // features/dev-board/view-mode-store.ts — which is seeded at mount — would
  // answer with its own default instead of this viewer's preference.
  // `_getViewMode()` resolves the ?view= override and then localStorage, and
  // needs no board.
  const { Improve, store, sandbox } = loadImprove({ slug: 'demo-app' });
  sandbox.AppView = { _getViewMode: () => 'kanban' };
  Improve.setTab('dev', 'forum');
  assert.equal(store.state.boardView, 'kanban');
  assert.match(IMPROVE_CONTROLLER, /window\.AppView\?\._getViewMode\?\.\(\) === 'kanban'/,
    'and it is that function it asks, through the window bridge');
});

test('with no AppView at all the layout is the Workshop', () => {
  // The prerender and the pre-hydration window both reach this with no
  // AppView on the page yet.
  const { Improve, store } = loadImprove({ slug: 'demo-app' });
  Improve.setTab('dev', 'forum');
  assert.equal(store.state.boardView, 'workshop');
});

test('the topic origin and its back are gone with the topic page (stage 7 of one thread host)', () => {
  const { Improve, store } = loadImprove({ slug: 'demo-app' });
  Improve.setTab('dev', 'topic');
  assert.equal('topicOrigin' in store.state, false, 'the route records no origin');
  for (const gone of ['enterTopicFrom', 'topicOrigin', 'clearTopicOrigin', '_topicOriginFor', '_nextTopicOrigin']) {
    assert.equal(Improve[gone], undefined, `Improve.${gone} is gone`);
  }
  assert.doesNotMatch(IMPROVE_STORE, /topicBackHref|boardHref|backsToBot|topicOrigin/);
  const FORMAT = read('frontend/src/features/messages/format.tsx');
  assert.doesNotMatch(FORMAT, /recordObjectOrigin|objectOriginAt|enterTopicFrom|inboxOnly/,
    'a card, a chip and a link record nothing as they open: they are links, followed as any is');
  assert.doesNotMatch(APP_JS, /clearTopicOrigin|_isBotTopic/);
});

test('the topic page\'s chips are gone with the page (stage 6 of one thread host)', () => {
  // "‹ Messages" and "‹ Workshop" (#3103, #3691) were the full page's; an
  // item opens beside its list now, and its words went with them.
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'frontend/src/features/dev-board/topic/topic-back.tsx')));
  const store = read('frontend/src/features/improve/improve-store.js');
  assert.doesNotMatch(store, /topicBackLabel|topicWorkshopHref/);
  assert.throws(() => message('agent:topicBack.workshop'));
  assert.doesNotMatch(read('public/css/app.css'), /dev-topic-backs/);
});

// ── 7. The order of the right group ────────────────────────────────────

test('the bell renders BEFORE the mark, to its left', () => {
  // The bell was moved to the far right for a round, on the argument that a
  // standing alert wants a fixed address and Improve's width (which cleared
  // entirely on a screen with no target) moved it. The arrangement was
  // preferred as it had always been: the alert reads inward from the edge and
  // the corner goes to the control that never moves. Both are defensible,
  // which is exactly why the one we ship is pinned — an order nobody asserts
  // is an order that drifts.
  //
  // #2718 retired #improve-btn, so the group is two controls: the bell, then
  // the Homeroom mark. The argument only got stronger — the mark is a fixed
  // 26px tile, so the bell's address is fixed too.
  const group = HEADER.slice(HEADER.indexOf('<div ref={rightGroupRef}'));
  const body = group.slice(0, group.indexOf('</div>\n      </header>'));
  const bell = body.indexOf('id="notifications-btn"');
  const mark = body.indexOf('<PlatformMark />');
  assert.ok(bell > 0 && mark > 0, 'both controls are in the right group');
  assert.ok(bell < mark,
    'the bell first, then the mark — DOM order is visual order in this flex row');
  assert.equal(body.indexOf('<ImproveButton />'), -1,
    'and the Improve pill is not back between them');

  // The bell must stay INSIDE this group. rightGroupRef is what
  // use-header-layout.ts measures as the title's right-hand clearance, so a
  // control moved out of it stops counting toward the centring decision and
  // the title can overlap it.
  assert.ok(HEADER.indexOf('id="notifications-btn"') > HEADER.indexOf('<div ref={rightGroupRef}'),
    'the bell is inside the measured right group');
});

test('the back-slot table and the tab map agree about what is a root', () => {
  // TWO TABLES SAYING ONE THING, which is the shape that rots. App._BACK_SLOT
  // decides what the header's left slot shows for a screen; TAB_FOR_SCREEN
  // decides which tab lights up for the same screen. The rule that binds them
  // is short: a screen that IS its tab's root shows nothing, and a screen that
  // belongs to a tab it is not the root of shows an arrow to that tab's
  // address. So the two are derived from each other here rather than trusted
  // to stay in step by hand.
  const nav = fs.readFileSync(
    path.join(__dirname, '..', 'frontend/src/features/nav/nav-store.js'), 'utf8'
  );
  const tabFor = {};
  const mapBody = nav.match(/TAB_FOR_SCREEN = Object\.freeze\(\{([\s\S]*?)\}\)/)[1];
  for (const line of mapBody.split('\n')) {
    const m = line.match(/'([a-z-]+)': '([a-z]+)'/);
    if (m) tabFor[m[1]] = m[2];
  }
  assert.ok(Object.keys(tabFor).length >= 9, 'the tab map was read');

  const slots = {};
  const slotBody = APP_JS.match(/_BACK_SLOT: \{([\s\S]*?)\n  \},/)[1];
  for (const line of slotBody.split('\n')) {
    const m = line.match(/'([a-z-]+)': \[([^\]]*)\]/);
    if (m) slots[m[1]] = m[2].split(',').map((p) => p.trim().replace(/'/g, ''));
  }

  // The tab bar's own hrefs, so the arrow lands where the tab does rather than
  // at an address this test made up.
  const HREF = { home: '/', messages: '#messages', workshop: '#communities', me: '#profile' };
  // The root of each tab: the screen its tab navigates to. #6019: AI is its
  // own page (features/ai/), and Main, the bot's chat, a level under it on
  // the Messages screen; Discover is a page of Home's. The Communities tab
  // (key `workshop`) opens its page, #communities-screen; #workshop-screen
  // is Needs you, a page under Home.
  const ROOT = {
    home: 'home-screen', messages: 'messages-screen',
    workshop: 'communities-screen', me: 'profile-screen',
  };
  // 1 Dec 2026: the AI tab left the bars; its page is a level under Communities.
  assert.equal(tabFor['ai-screen'], 'workshop');

  for (const [screen, tab] of Object.entries(tabFor)) {
    assert.ok(slots[screen], `${screen} is in the tab map, so it needs a slot`);
    if (ROOT[tab] === screen) {
      assert.deepEqual(slots[screen], ['none'],
        `${screen} is ${tab}'s root, so its corner is empty`);
    } else {
      assert.deepEqual(slots[screen], ['arrow', HREF[tab]],
        `${screen} belongs to ${tab}, so it goes up to ${HREF[tab]}`);
    }
  }
  // An app is neither: leaving somebody else's program is stepping out, not
  // going up, and #app-view is deliberately absent from the tab map.
  assert.deepEqual(slots['app-view'], ['close']);
  assert.ok(!tabFor['app-view'], 'and no tab claims it');

  // THE RAIL'S OWN ANSWERS (29 Oct 2026): a screen the desktop rail lights
  // a tab of its own for is that tab's root there, so _backSlotFor empties
  // its corner at the rail's width. That was Discover alone, retired with
  // One Home (#6361), so the rail and the phone agree on every screen now.
  const railBody = nav.match(/RAIL_TAB_FOR_SCREEN = Object\.freeze\(\{([\s\S]*?)\}\)/)[1];
  const railFor = Object.fromEntries([...railBody.matchAll(/'([a-z-]+)': '([a-z]+)'/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(railFor, {});
  for (const screen of Object.keys(railFor)) {
    assert.match(APP_JS, new RegExp(`if \\(revealId === '${screen}' && App\\._discoverIsTab\\(\\)\\) return \\['none'\\];`),
      `${screen} is a root on the rail`);
  }
});
