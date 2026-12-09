// #1085 chunk H, step 1 — THE REHEARSAL for the app viewer's iframe.
//
// `#staging-overlay` is a React island now (frontend/src/features/staging/), and
// it holds `#staging-iframe`. Every state change the overlay has — open, close,
// the #816 loader copy, the #127 testing panel, a "Test this change" retarget —
// must leave that iframe ELEMENT alone. Re-creating it (a changed `key`, a
// conditional wrapper, a `src` prop React decides to re-apply) reloads the
// previewed app and throws away whatever the user was doing inside it. #771
// stated the requirement outright: "Same element, same iframe: toggling never
// reloads the preview."
//
// This file proves it two ways, and both matter:
//
//   1. BEHAVIOURALLY. The real public/js/app-view.js is loaded into a vm and
//      driven through the whole preview lifecycle, wired to the REAL React
//      bridge over the REAL store (frontend/src/features/staging/*.js — plain
//      JS, no React import, exactly so this test can import them). After every
//      step we assert the element identity is unchanged, that its stubbed
//      `contentWindow` is the same object, and that the navigation counter only
//      moved when a genuine `src` assignment was asked for.
//   2. STRUCTURALLY. React's contribution to identity is in the JSX, which this
//      suite cannot render (there is no frontend/node_modules in CI). So the
//      island is asserted at source level for the three properties that make
//      the element stable: rendered unconditionally, no `key`, and no `src`
//      prop — plus the absence of any DOM write from the legacy module into the
//      React-owned subtree.
//
// Run with: node --test tests/staging-iframe-identity.test.js

const test = require('node:test');

const assert = require('node:assert/strict');
const { message } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const SRC = read('public/js/app-view.js');

const OVERLAY = read('frontend/src/features/staging/staging-overlay.tsx');
const STORE = read('frontend/src/features/staging/staging-store.js');
const BRIDGE = read('frontend/src/features/staging/staging-bridge.js');
const MOUNT = read('frontend/src/features/staging/mount.ts');
const COMPARE = read('frontend/src/features/staging/visual-compare-overlay.tsx');
const MAIN = read('frontend/src/main.tsx');
const SHELL = read('frontend/src/Shell.tsx');

// ── the fake iframe ──────────────────────────────────────────────────────
//
// Stands in for what React renders. `contentWindow` is a fresh object on every
// navigation and `loads` counts them, which is how a reload would be caught even
// if the element object itself were somehow reused.
function makeIframe() {
  const el = {
    id: 'staging-iframe',
    tagName: 'IFRAME',
    loads: 0,
    _src: '',
    contentWindow: { name: 'win-0' },
    onload: null,
    onerror: null,
    style: {},
    classList: {
      _set: new Set(['absolute', 'inset-0', 'w-full', 'h-full', 'border-0']),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    setAttribute() {},
    removeAttribute() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 600 }),
  };
  Object.defineProperty(el, 'src', {
    get() { return el._src; },
    set(v) {
      el._src = v;
      // A real browser only navigates (and so only replaces contentWindow) for
      // a non-empty src; `src = ''` drops the document in place.
      if (v) {
        el.loads += 1;
        el.contentWindow = { name: `win-${el.loads}` };
      }
    },
  });
  return el;
}

// ── the harness ──────────────────────────────────────────────────────────
//
// app-view.js is a classic script (`const AppView = {…}`), so it goes into a vm
// with a DOM stub for the nodes it still reads — which, after chunk H, is
// everything OUTSIDE the overlay. Nothing inside #staging-overlay is stubbed on
// purpose: if the module tried to reach in with getElementById, the DOM adapter
// would silently take over and the assertions below would be testing nothing.
// `stagingElementIds` is asserted empty by the last test in this file.
async function makeHarness() {
  // The real store + the real bridge. `import()` works because
  // frontend/package.json is `type: module` and neither file imports React.
  const storeMod = await import(
    new URL('../frontend/src/features/staging/staging-store.js', `file://${__filename}`).href
  );
  const bridgeMod = await import(
    new URL('../frontend/src/features/staging/staging-bridge.js', `file://${__filename}`).href
  );

  // Reset the module-scope stores between cases (they are singletons, like the
  // island they feed).
  storeMod.stagingStore.set({
    open: false, urlLabel: '', solo: false,
    loaderRetry: false, loaderVisible: false, loaderTitle: 'Opening preview…', loaderSub: '',
    testBtnHidden: true, testBtnTitle: '', testPanelHidden: true, testHtml: '',
  });
  for (const key of Object.keys(storeMod.stagingHandlers)) storeMod.stagingHandlers[key] = null;

  const iframe = makeIframe();
  storeMod.stagingRefs.iframe = iframe;

  // Elements OUTSIDE the overlay that app-view.js legitimately still reads.
  const outside = {};
  const mkPlain = (id) => {
    const el = {
      id, _text: '', _html: '', onclick: null, style: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
        toggle(c, v) { if (v) this._set.add(c); else this._set.delete(c); },
      },
      set textContent(v) { this._text = v; }, get textContent() { return this._text; },
      set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
      getBoundingClientRect: () => ({ top: 100, left: 200, width: 480, height: 360 }),
      setAttribute() {}, removeAttribute() {},
      addEventListener() {}, removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild() {}, remove() {},
    };
    outside[id] = el;
    return el;
  };
  ['dc-staging-panel', 'dev-console-btn'].forEach(mkPlain);

  // Every id the module asks for that we did NOT stub, so the test can prove no
  // request for an overlay-owned node was made.
  const asked = [];
  const sandbox = {
    PlatformI18n: englishPlatformI18n(),
    console: { log() {}, warn() {}, error() {}, debug() {} },
    relTime: () => 'now',
    App: { user: { id: 1 }, currentTab: 'dev' },
    Kudos: { renderButton: () => '' },
    DevChat: { currentSession: null },
    document: {
      getElementById(id) {
        if (outside[id]) return outside[id];
        asked.push(id);
        return null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {},
      createElement: () => mkPlain(`tmp-${asked.length}`),
      body: { appendChild() {} },
      documentElement: { classList: { contains: () => true } },
    },
    fetch: async () => ({ ok: true, json: async () => ({ status: 'ready' }) }),
    alert: () => {},
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
    clearTimeout,
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); return t; },
    clearInterval,
    AbortController,
    URL,
    ResizeObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    resolveDevHost: (u) => u,
    location: { origin: 'https://platform.example', hostname: 'platform.example' },
    addEventListener() {}, removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: (fn) => { const t = setTimeout(fn, 0); if (t.unref) t.unref(); return t; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  // THE WIRING UNDER TEST: the React bridge, exactly as main.tsx publishes it.
  sandbox.UsernodeReact = {
    staging: bridgeMod.stagingBridge,
    visualCompare: bridgeMod.visualCompareBridge,
  };
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = { slug: 'usernode-2d5619', self_hosted: false };
  // The preview's identity (a preview identity, `preview=1`) and, apart, the
  // app's own: a preview frame is only ever opened with the first.
  AppView._previewTokenFresh = { slug: AppView.appData.slug, token: 'tok-1', at: Date.now() };
  AppView._tokenFresh = { slug: AppView.appData.slug, token: 'app-own-tok', at: Date.now() };
  AppView.iframeToken = 'tok-1';
  AppView.iframeTokenSlug = 'usernode-2d5619';

  return { AppView, iframe, store: storeMod.stagingStore, handlers: storeMod.stagingHandlers, bridge: bridgeMod.stagingBridge, outside, asked, sandbox };
}

// ── 1. behavioural: the element survives the whole lifecycle ─────────────

test('the preview iframe is the SAME element across every overlay state change', async () => {
  const h = await makeHarness();
  const { AppView, iframe, bridge } = h;

  // Open a verified preview: the fast path assigns src once.
  await AppView.swapToStaging('https://preview.example', null, { verified: true });
  assert.equal(bridge.frame(), iframe, 'the bridge still hands out the same element');
  assert.equal(iframe.loads, 1, 'one navigation for the open');
  assert.equal(bridge.stats().navigations, 1, 'and the bridge counted exactly one');
  const win = iframe.contentWindow;
  assert.match(iframe.src, /^https:\/\/preview\.example\/\?token=tok-1&un-theme=dark$/,
    'src composed through the URL API, token attached as a query param');

  // The steps that must NOT reload: every one of them is a store write that the
  // island renders around the iframe.
  const steps = [
    ['loader copy', () => AppView._setStagingLoader(true, { title: 'Loading the preview…', sub: '' })],
    ['loader hidden', () => AppView._setStagingLoader(false)],
    ['testing panel open', () => bridge.setTestPanelHidden(false)],
    ['testing content', () => bridge.setTestHtml('<p>steps</p>')],
    ['testing panel close', () => bridge.setTestPanelHidden(true)],
    ['url label', () => bridge.setUrlLabel('https://preview.example')],
    // #16: the banner's wording follows who the app is for. A store write
    // like the rest, never a navigation.
    ['audience solo', () => bridge.setAudience('solo')],
    ['audience group', () => bridge.setAudience('invited')],
  ];
  for (const [what, run] of steps) {
    run();
    assert.equal(bridge.frame(), iframe, `${what}: same element object`);
    assert.equal(iframe.contentWindow, win, `${what}: same contentWindow — no reload`);
    assert.equal(iframe.loads, 1, `${what}: load count unchanged`);
    assert.equal(bridge.stats().navigations, 1, `${what}: no navigation`);
  }

  // A close-then-reopen is still the same element: `src = ''` drops the
  // document, it does not discard the node.
  AppView.closeStagingOverlay();
  assert.equal(bridge.frame(), iframe, 'close keeps the element');
  assert.equal(iframe.src, '', 'close clears the src');
  assert.equal(iframe.loads, 1, 'clearing src is not a navigation');
  assert.equal(bridge.isOpen(), false, 'and the overlay is closed');

  await AppView.swapToStaging('https://preview.example', null, { verified: true });
  assert.equal(bridge.frame(), iframe, 'reopen reuses the very same iframe');
  assert.equal(iframe.loads, 2, 'the reopen is the second real navigation');
});

test('#16: opening a preview words its banner by who the app is for, without a reload', async () => {
  const h = await makeHarness();
  const { AppView, iframe, store } = h;
  const navigationsBefore = h.bridge.stats().navigations;
  const open = async (opts) => {
    AppView.closeStagingOverlay();
    await AppView.swapToStaging('https://preview.example', null, { verified: true, ...(opts || {}) });
  };

  // The open app's own record (GET /api/apps/:slug carries `audience`).
  AppView.appData.audience = 'solo';
  await open();
  assert.equal(store.get().solo, true, 'a project that is just yours');
  AppView.appData.audience = 'invited';
  await open();
  assert.equal(store.get().solo, false, 'a group');
  AppView.appData.audience = 'open';
  await open();
  assert.equal(store.get().solo, false, 'a public community');

  // A caller's own app record wins; one without an audience (an agent
  // session's preview passes { slug, self_hosted }) reads the open app's
  // only when it IS the open app, and is worded for a group otherwise.
  await open({ app: { slug: 'notes-ab12', self_hosted: false, audience: 'solo' } });
  assert.equal(store.get().solo, true, 'the caller said so');
  await open({ app: { slug: 'notes-ab12', self_hosted: false } });
  assert.equal(store.get().solo, false, 'another app with nothing said is a group, the safe reading');
  AppView.appData.audience = 'solo';
  await open({ app: { slug: 'usernode-2d5619', self_hosted: false } });
  assert.equal(store.get().solo, true, 'the open app, by its own record');

  assert.equal(h.bridge.frame(), iframe, 'the same element throughout');
  assert.equal(iframe.loads, h.bridge.stats().navigations - navigationsBefore,
    'every load was a genuine src write; the wording caused none');
});

test('a "Test this change" retarget navigates once, and only when the src differs', async () => {
  const h = await makeHarness();
  const { AppView, iframe, bridge, handlers } = h;

  // #127/#237: a preview with testing notes opens with the panel closed, and
  // its Test this change button retargets to the deep link, showing the panel.
  await AppView.swapToStaging('https://preview.example', { md: 'do the thing', path: '/deep' }, { verified: true });
  assert.equal(iframe.loads, 1, 'one navigation for the open');
  assert.equal(bridge.isTestPanelHidden(), true, 'the panel starts closed');
  handlers.onTest();
  assert.equal(iframe.loads, 2, 'one navigation to the deep link');
  assert.match(iframe.src, /\/deep\?token=tok-1&un-theme=dark$/, 'jumped to the testing path');
  assert.equal(bridge.isTestPanelHidden(), false, 'the panel opened with the jump');
  const afterJump = iframe.contentWindow;

  // Closing the panel and pressing again while already pointing there must be
  // a no-op: re-assigning the same src would reload the app the user is testing.
  handlers.onTest();
  assert.equal(bridge.isTestPanelHidden(), true, 'a second press closes the panel');
  handlers.onTest();
  assert.equal(bridge.isTestPanelHidden(), false, 'and a third opens it again');
  assert.equal(iframe.loads, 2, 'no re-navigation when already on the target');
  assert.equal(iframe.contentWindow, afterJump, 'same document');
  assert.equal(bridge.frame(), iframe, 'same element');
});

test('#4917 a plain Preview opens on the page the change is about, with the panel closed', async () => {
  const h = await makeHarness();
  const { AppView, iframe, bridge } = h;

  // The ensure answer's startPath (services/preview-start.js) reaches
  // swapToStaging in opts; without it the open is unchanged (root, as the
  // first test in this file pins).
  await AppView.swapToStaging('https://preview.example', null, { verified: true, startPath: '/deep' });
  assert.match(iframe.src, /\/deep\?token=tok-1&un-theme=dark$/,
    'the first load opened on the declared page, token and theme attached');
  assert.equal(bridge.isTestPanelHidden(), true,
    'a plain Preview still opens with the How to test panel closed');

  // A start path that fails the client-side rule (starts with `//`) is
  // ignored and the preview opens at the root.
  await AppView.swapToStaging('https://preview.example', null, { verified: true, startPath: '//evil.example' });
  assert.match(iframe.src, /^https:\/\/preview\.example\/\?token=tok-1&un-theme=dark$/,
    'an unsafe start path lands at the root');
  assert.equal(bridge.isTestPanelHidden(), true);

  // The panel rule is untouched: Test this change opens the panel, and when
  // the preview already sits on the testing page it does not reload what the
  // user is testing.
  await AppView.swapToStaging(
    'https://preview.example', { md: 'do the thing', path: '/deep' },
    { verified: true, startPath: '/deep' }
  );
  assert.equal(iframe.loads, 3, 'opened on the declared page');
  assert.match(iframe.src, /\/deep\?token=tok-1&un-theme=dark$/);
  assert.equal(bridge.isTestPanelHidden(), true, 'with the panel closed');
  const afterOpen = iframe.contentWindow;
  h.handlers.onTest();
  assert.equal(bridge.isTestPanelHidden(), false, 'Test this change opens the panel');
  assert.equal(iframe.loads, 3, 'no reload when the start path already equals the testing path');
  assert.equal(iframe.contentWindow, afterOpen, 'same document');
});

test('the visual-compare overlay opens over the preview without disturbing it', async () => {
  const h = await makeHarness();
  const { AppView, iframe, bridge } = h;
  await AppView.swapToStaging('https://preview.example', null, { verified: true });
  const win = iframe.contentWindow;

  // openVisualComparison needs a tile; the ids are 32-hex-validated there.
  const tile = {
    dataset: {
      cmpBefore: 'a'.repeat(32), cmpAfter: 'b'.repeat(32),
      cmpPath: '/', cmpMobile: '',
    },
  };
  AppView.openVisualComparison(tile);
  assert.ok(AppView._visualCompare().openedAt() > 0, 'the compare overlay opened');
  assert.equal(iframe.loads, 1, 'the preview did not reload behind the comparison');
  assert.equal(iframe.contentWindow, win, 'same document');
  assert.equal(bridge.frame(), iframe, 'same element');

  AppView.closeVisualComparison();
  assert.equal(iframe.loads, 1, 'nor on close');
  assert.equal(bridge.frame(), iframe, 'still the same element');
});

test('a token refresh re-points the SAME element, and only for its own app', async () => {
  const h = await makeHarness();
  const { AppView, iframe, bridge } = h;
  await AppView.swapToStaging('https://preview.example', null, { verified: true });
  const first = iframe.src;
  assert.equal(iframe.loads, 1);

  // A refreshed token is a genuine navigation — the URL changes — but it is an
  // imperative write through the ref, so the element is untouched.
  AppView.iframeToken = 'tok-2';
  const next = bridge.setSrc(first.replace('tok-1', 'tok-2'));
  assert.equal(next, true, 'the bridge performed the write');
  assert.equal(bridge.frame(), iframe, 'the element is the same object');
  assert.equal(iframe.loads, 2, 'exactly one further navigation');
  assert.match(iframe.src, /token=tok-2&un-theme=dark$/, 'now carrying the refreshed token');

  // The audience guard: a token minted for another app is not attached.
  AppView.iframeTokenSlug = 'someone-elses-app';
  assert.equal(AppView.tokenForSlug('usernode-2d5619'), null,
    'a token minted for another app is never reused');
});

test('the bridge never hands out a frame it does not own', async () => {
  const storeMod = await import(
    new URL('../frontend/src/features/staging/staging-store.js', `file://${__filename}`).href
  );
  const bridgeMod = await import(
    new URL('../frontend/src/features/staging/staging-bridge.js', `file://${__filename}`).href
  );
  storeMod.stagingRefs.iframe = null;
  assert.equal(bridgeMod.stagingBridge.frame(), null, 'no element before the island mounts');
  assert.equal(bridgeMod.stagingBridge.setSrc('https://x.example'), false,
    'a src write with no registered element is refused, not queued onto the document');
  bridgeMod.stagingBridge.clearSrc(); // must not throw
});

// ── 2. structural: what makes React keep the element ─────────────────────

test('the island renders the iframe unconditionally, unkeyed, with no src prop', () => {
  // From the returned JSX only — the header comment talks about `<iframe>` too.
  const body = OVERLAY.slice(OVERLAY.indexOf('return ('));
  const open = body.indexOf('<iframe');
  assert.ok(open !== -1, 'the island renders the iframe');
  const tag = body.slice(open, body.indexOf('>', open) + 1);
  assert.ok(!/\bkey=/.test(tag), 'no key — nothing can change the element identity');
  assert.ok(!/\bsrc=/.test(tag), 'no src prop — a re-applied src prop is a reload');
  assert.match(tag, /ref=\{iframeRef\}/, 'src is assigned imperatively through this ref');
  // Exactly one <iframe> in the island, so there is no second element a branch
  // could swap in.
  assert.equal(body.split('<iframe').length - 1, 1, 'exactly one iframe element');
  // Not conditional, and not inside a conditional wrapper: a `&&`/`?:` that
  // rendered elements would be a branch whose shape can change, and a changed
  // sibling shape moves the iframe's position in the child list.
  assert.ok(!/\{[^{}]*&&\s*\(?\s*</.test(body), 'no conditionally-rendered subtree in the island');
  assert.ok(!/\{[^{}]*\?\s*\(?\s*</.test(body), 'no ternary-rendered subtree in the island');
});

test('runtime class toggles go through refs, so every className stays constant', () => {
  // A rendered className that changed would be an attribute React rewrites —
  // and app.css / the native kit write classes onto these same nodes.
  for (const [hook, target] of [
    ['useHiddenClass(overlayRef, !state.open)', 'the overlay'],
    ['useHiddenClass(loaderRef, !state.loaderVisible)', 'the loader'],
    ['useHiddenClass(panelRef, state.testPanelHidden)', 'the testing panel'],
    ['useHiddenClass(testBtnRef, state.testBtnHidden)', 'the test button'],
  ]) {
    assert.ok(OVERLAY.includes(hook), `${target} toggles its class through a ref`);
  }
  // No interpolated className anywhere in the island.
  assert.ok(!/className=\{/.test(OVERLAY), 'every className is a constant string literal');
  assert.ok(!/className=\{/.test(COMPARE), 'same for the compare overlay');
  // And the ids the shipped markup carried are all still there.
  for (const id of [
    'staging-overlay', 'staging-iframe', 'staging-back', 'staging-loader',
    'staging-loader-title', 'staging-loader-sub', 'staging-url-label',
    'staging-test-btn', 'staging-testing-panel', 'staging-testing-content',
    'staging-testing-close',
    'staging-dev-console-btn', 'staging-dev-console-badge',
  ]) {
    assert.ok(OVERLAY.includes(`id="${id}"`), `#${id} is still rendered`);
  }
  for (const id of ['visual-compare-overlay', 'visual-compare-back', 'visual-compare-label', 'visual-compare-body']) {
    assert.ok(COMPARE.includes(`id="${id}"`), `#${id} is still rendered`);
  }
});

test('`src` is not state, and the store starts from the shipped markup', () => {
  assert.ok(!/\bsrc\b\s*:/.test(STORE.replace(/\/\*[\s\S]*?\*\//g, '')),
    'the store has no src field');
  // The initial values ARE the prerendered document; anything else is a
  // hydration mismatch, which console.errors and fails proposal checks.
  assert.match(STORE, /open: false,/, 'the overlay ships hidden');
  assert.match(STORE, /loaderVisible: false,/, 'the loader ships hidden');
  // `null` is the shipped wording, which the overlay reads from the catalog.
  assert.match(STORE, /loaderTitle: null,/, '#816 neutral default title');
  assert.match(OVERLAY, /\{state\.loaderTitle \?\? t\('devchat:staging\.loader\.opening'\)\}/, '#816 neutral default title');
  assert.equal(message('devchat:staging.loader.opening'), 'Opening preview…');
  assert.match(STORE, /loaderSub: '',/, 'no sub-line');
  assert.match(STORE, /testPanelHidden: true,/, 'the testing panel ships hidden');
  assert.match(STORE, /solo: false,/, '#16: the banner ships in its group wording');
  // The bridge's writes are all store writes, except the two src ones.
  const srcWrites = BRIDGE.match(/el\.src = /g) || [];
  assert.equal(srcWrites.length, 2, 'exactly two src assignments: setSrc and clearSrc');
  assert.match(BRIDGE, /stagingRefs\.iframe/, 'both go through the registered ref');
});

test('the seam is published before hydration and drives the store synchronously', () => {
  assert.match(MAIN, /import '\.\/features\/staging\/mount';/, 'main.tsx imports the seam');
  assert.ok(
    MAIN.indexOf("import './features/staging/mount';") < MAIN.indexOf('hydrateRoot('),
    'published before hydration — app-view.js may call on DOMContentLoaded'
  );
  assert.match(MOUNT, /if \(typeof window !== 'undefined'\) \{/, 'guarded for the SSG pass');
  assert.match(MOUNT, /bridge\.staging = stagingBridge;/, 'published as UsernodeReact.staging');
  assert.match(MOUNT, /bridge\.visualCompare = visualCompareBridge;/, 'and .visualCompare');
  // flushSync, because the caller reads the DOM on its next line.
  assert.match(MOUNT, /stagingStore\.setFlush\(flushSync\);/, 'staging writes flush synchronously');
  assert.match(MOUNT, /visualCompareStore\.setFlush\(flushSync\);/, 'so do compare writes');
  // The islands are in the prerendered tree.
  assert.match(SHELL, /<StagingOverlay \/>/, '<Shell/> renders the staging island');
  assert.match(SHELL, /<VisualCompareOverlay \/>/, 'and the compare island');
});

test('the legacy module makes no DOM write into the React-owned overlay', async () => {
  // Overlay writes go through _staging() / _visualCompare(). Bridge identity
  // checks may resolve the frame to read its contentWindow and URL, including
  // through the shared resolver, without mutating the React-owned element.
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // The two fallback DOM adapters sit next to each other; everything before and
  // after them is the module proper.
  const from = code.indexOf('_stagingDom: {');
  const to = code.indexOf('_visualCompareDismissGuarded() {');
  assert.ok(from !== -1 && to > from, 'the fallback adapters are where the split expects them');
  const adapters = code.slice(from, to);
  const outside = code.slice(0, from) + code.slice(to);

  const overlayIds = [
    'staging-overlay', 'staging-back', 'staging-loader', 'staging-loader-title',
    'staging-loader-sub', 'staging-url-label', 'staging-test-btn',
    'staging-testing-panel', 'staging-testing-content', 'staging-testing-close',
    'visual-compare-overlay', 'visual-compare-back', 'visual-compare-label',
    'visual-compare-body',
  ];
  for (const id of overlayIds) {
    assert.ok(!outside.includes(`getElementById('${id}')`),
      `no getElementById('${id}') outside the fallback DOM adapter`);
  }
  // The adapter is allowed to — it is the one that runs when the island is not
  // there at all (the vm tests, and a browser whose bundle failed to load).
  assert.ok(adapters.includes("getElementById(id)"), 'the DOM adapter resolves ids itself');

  // Any remaining inline lookup is a contentWindow read. Shared lookups use
  // a frame id parameter and are exercised against a read-only element below.
  for (const m of outside.matchAll(/getElementById\('staging-iframe'\)([\s\S]{0,120})/g)) {
    assert.ok(
      /contentWindow/.test(m[1]),
      `every #staging-iframe lookup outside the adapter is a contentWindow read, got: ${m[1].slice(0, 60)}`
    );
  }

  // And the drive above never asked the document for an overlay-owned node.
  const h = await makeHarness();
  await h.AppView.swapToStaging('https://preview.example', null, { verified: true });
  h.AppView._setStagingLoader(true, { title: 'Loading the preview…', sub: '' });
  h.AppView._setStagingLoader(false);
  h.AppView.closeStagingOverlay();
  const leaked = h.asked.filter((id) => overlayIds.includes(id) || id === 'staging-iframe');
  assert.deepEqual(leaked, [], 'the module asked the document for no overlay-owned node');

  const writes = [], lookedUp = [];
  h.iframe.src = 'https://preview.example/';
  const frame = new Proxy(h.iframe, {
    get(target, key) {
      assert.ok(['contentWindow', 'src'].includes(key), `bridge reads only frame identity, got ${String(key)}`);
      return Reflect.get(target, key);
    },
    set(_target, key) { writes.push(String(key)); return true; },
  });
  h.sandbox.document.getElementById = (id) => {
    lookedUp.push(id);
    return id === 'staging-iframe' ? frame : null;
  };
  h.AppView._stagingPreview = { slug: 'preview-project', sessionId: 12 };
  const replies = [];
  h.iframe.contentWindow.postMessage = (value, origin) => replies.push({ value, origin });
  h.sandbox.App.user.locale = 'en';
  const event = { source: h.iframe.contentWindow, origin: 'https://preview.example',
    data: { __usernode_locale: 'get', id: 'frame-ownership' } };
  assert.equal(h.AppView.ownedFrameFor(event.source), 'staging-iframe', 'the shared resolver finds the current preview');
  assert.equal(h.AppView.ownedFrameFor({}), null, 'an unrelated window is not the preview');
  h.AppView.handleLocaleBridgeMessage(event);
  assert.equal(replies.length, 1, 'the bridge reads the current frame and answers its document');
  assert.equal(replies[0].origin, event.origin);
  assert.equal(replies[0].value.value.locale, 'en');
  assert.ok(lookedUp.includes('staging-iframe'), 'the bridge resolves the real preview element');
  assert.deepEqual(writes, [], 'bridge resolution never mutates the React-owned frame');
});

test('preview background changes do not navigate and clear with the preview', async () => {
  const h = await makeHarness();
  const frame = h.bridge.frame();
  const navigations = h.bridge.stats().navigations;
  h.bridge.setBackground('#0a0d14');
  assert.equal(h.store.get().background, '#0a0d14');
  assert.equal(h.bridge.frame(), frame);
  assert.equal(h.bridge.stats().navigations, navigations);
  assert.equal(h.store.get().background, '#0a0d14');
  h.bridge.clearSrc();
  assert.equal(h.store.get().background, '');
});

// A preview runs unvoted code that reads its token, so it is framed with a
// preview identity (src/services/platform-jwt.js, "Preview identities"),
// never the app's own, which is good on the production app.
test('a preview is opened with a preview identity, minted with preview=1, never the app’s own', async () => {
  const h = await makeHarness();
  const { AppView, iframe, sandbox } = h;
  AppView._previewTokenFresh = null;
  const asked = [];
  sandbox.fetch = async (url) => {
    asked.push(String(url));
    return { ok: true, json: async () => ({ token: 'minted-preview', permissions: null }) };
  };
  await AppView.swapToStaging('https://preview.example', null, { verified: true });
  assert.deepEqual(asked, ['/api/iframe-token?app=usernode-2d5619&preview=1']);
  assert.match(iframe.src, /\?token=minted-preview&/);
  assert.doesNotMatch(iframe.src, /app-own-tok/, 'the app’s own identity, fresh in its slot, is never attached');
  assert.equal(AppView._tokenFresh.token, 'app-own-tok', 'and the app’s own slot is left as it was');
  assert.equal(AppView._previewTokenFresh.token, 'minted-preview');

  // Each kind has its own slot and its own mint: neither is handed out for the other.
  assert.equal(await AppView._mintToken('usernode-2d5619'), 'app-own-tok');
  assert.equal(await AppView._mintToken('usernode-2d5619', { preview: true }), 'minted-preview');
  AppView.forgetToken('usernode-2d5619', { fromOtherTab: true });
  assert.equal(AppView._previewTokenFresh, null, 'a forgotten grant drops both kinds');
  assert.equal(AppView._tokenFresh, null);
});

test('#1993 React bridge exposes retry state and clears it without replacing the iframe', async () => {
  const h = await makeHarness();
  h.AppView._mintToken = async () => null;
  await h.AppView.swapToStaging('https://preview.example', null, { verified: true });
  assert.equal(h.store.get().loaderRetry, true);
  assert.equal(h.store.get().loaderRetryLabel, null, '#3413: sign-in keeps its label, the shipped one');
  assert.equal(message('devchat:staging.loader.retrySignIn'), 'Retry sign-in');
  assert.equal(h.iframe.loads, 0, 'no unauthenticated navigation');
  assert.equal(h.bridge.frame(), h.iframe);
  h.AppView._mintToken = async () => 'retry-token';
  await h.handlers.onRetry();
  assert.equal(h.store.get().loaderRetry, false);
  assert.equal(h.iframe.loads, 1);
  assert.equal(h.bridge.frame(), h.iframe, 'retry keeps the same React-owned iframe');
  assert.match(h.iframe.src, /token=retry-token&un-theme=dark$/);
  assert.match(OVERLAY, /useHiddenClass\(retryRef, !state\.loaderRetry\)/);
  assert.match(OVERLAY, /stagingHandlers\.onRetry\?\.\(\)/);
  assert.match(OVERLAY, /\{state\.loaderRetryLabel \?\? t\('devchat:staging\.loader\.retrySignIn'\)\}/, '#3413: the button text comes from the store');
});

test('#3413 React bridge labels a failed-build retry "Retry preview" and resets it for sign-in', async () => {
  const h = await makeHarness();
  h.bridge.setLoader(true, { title: 'Preview couldn’t be rebuilt', sub: 'config error', retry: true, retryLabel: 'Retry preview' });
  assert.equal(h.store.get().loaderRetry, true);
  assert.equal(h.store.get().loaderRetryLabel, 'Retry preview');
  assert.equal(h.store.get().loaderSub, 'config error');
  h.bridge.setLoader(true, { title: 'Could not sign in to the preview', retry: true });
  assert.equal(h.store.get().loaderRetryLabel, null, 'back to the shipped "Retry sign-in"');
});

test('a preview navigates only under the production app frame sandbox, and clears to a fully restricted one', async () => {
  const storeMod = await import(
    new URL('../frontend/src/features/staging/staging-store.js', `file://${__filename}`).href
  );
  const { stagingBridge } = await import(
    new URL('../frontend/src/features/staging/staging-bridge.js', `file://${__filename}`).href
  );
  const { APP_FRAME_SANDBOX } = await import(
    new URL('../frontend/src/features/app-frame/app-frame-policy.js', `file://${__filename}`).href
  );
  const log = [];
  const iframe = {
    setAttribute(name, value) { log.push(['attr', name, value]); },
    set src(value) { log.push(['src', value]); },
  };
  const saved = storeMod.stagingRefs.iframe;
  storeMod.stagingRefs.iframe = iframe;
  try {
    stagingBridge.setSrc('https://fake-app--s1.example.invalid/');
    stagingBridge.clearSrc();
  } finally {
    storeMod.stagingRefs.iframe = saved;
  }
  assert.deepEqual(log, [
    ['attr', 'sandbox', APP_FRAME_SANDBOX], ['src', 'https://fake-app--s1.example.invalid/'],
    ['attr', 'sandbox', ''], ['src', ''],
  ]);
  assert.doesNotMatch(APP_FRAME_SANDBOX, /allow-top-navigation/);
});
