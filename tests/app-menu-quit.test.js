'use strict';

// Quit app: the way out of a running app from the H menu (14 Dec 2026).
//
// On a phone a running app's bar is gone and only the bell and the H float
// over it (app.css, "ON A PHONE, A RUNNING APP'S BAR IS THE BELL AND THE H"),
// so the ✕ that closed the app has to live in the menu behind the H.
//
// What this file pins:
//   - the row appears only where the header's own back slot answers 'close'
//     (App._backSlotFor: a project's running app, not a private member, not
//     an app's Workshop, not the desktop rail's screens), and never before
//     the sheet has mounted;
//   - it links to that slot's href, so a modified click opens the page the
//     app was opened from;
//   - a plain click closes the sheet and then calls App.closeApp, the same
//     close the ✕ performs;
//   - the words are a catalog entry, not a literal;
//   - it is EXPERIMENTAL MODE ONLY: with the device on Basic (Settings ›
//     Experimental › Advanced mode off) there is no row, because the bar and
//     its ✕ are still on screen.
//
// Run with: node --test tests/app-menu-quit.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SHEET = 'frontend/src/features/app-context/app-context-sheet.tsx';

const QUIT_HREF = '#app/outreach/dev/hub';

/**
 * The open menu as it draws once mounted (the after-mount effect runs in
 * render, as tests/app-menu-start-editor.test.js draws it). `slot` is what
 * #back-btn's store holds: the running app's own answer is 'close' + href.
 */
function drawMenu({ slot = { mode: 'close', href: QUIT_HREF }, improve = { canReport: true }, interfaceMode = 'advanced' } = {}) {
  const React = require(require.resolve('react', { paths: [path.join(ROOT, 'frontend')] }));
  let mountedOnce = false;
  const fake = {
    ...React,
    useEffect(fn, deps) {
      if (!mountedOnce && Array.isArray(deps) && deps.length === 0 && /setMounted\(true\)/.test(String(fn))) {
        mountedOnce = true;
        fn();
      }
    },
    useLayoutEffect() {},
  };
  const ui = loadTsx('tests/fixtures/app-context-sheet-api.ts', { stubs: { react: fake } });
  const had = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
  };
  Object.defineProperty(globalThis, 'window', {
    value: {
      App: { user: { id: 7, username: 'evan' }, _privateHomeVisited: () => true },
      NavLink: { homeHref: () => '/home' },
      // Settings › Experimental › Advanced mode (interface-mode.ts reads the
      // device key here, its default when storage is absent being Advanced).
      localStorage: { getItem: (key) => (key === 'homeroom:interface-mode' ? interfaceMode : null), setItem: () => {} },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: () => {} }, configurable: true, writable: true });
  const before = {
    improve: ui.improveStore.get(),
    context: ui.appContextStore.get(),
    nav: ui.navStore.get(),
    slot: ui.backButtonStore.get(),
  };
  ui.improveStore.set({ ...before.improve, target: 'app', slug: 'outreach', name: 'Outreach', ...improve });
  ui.appContextStore.set({ ...before.context, open: true });
  ui.navStore.set({ privateMember: false });
  ui.backButtonStore.set(slot);
  try {
    return renderToHtml(createElement(ui.AppsSwitcherSheet));
  } finally {
    ui.improveStore.set(before.improve);
    ui.appContextStore.set(before.context);
    ui.navStore.set({ privateMember: before.nav.privateMember });
    ui.backButtonStore.set(before.slot);
    for (const [k, d] of Object.entries(had)) {
      if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
    }
  }
}

test('Quit app is drawn while the header\'s back slot is the running app\'s close', () => {
  assert.equal(message('agent:appContext.row.quit'), 'Quit app');
  const html = drawMenu();
  assert.match(html, /<a[^>]*id="app-menu-row-quit"[^>]*data-context-row="quit"/,
    'the row names itself for the declared selectors too');
  assert.match(html, new RegExp(`id="app-menu-row-quit"[^>]*href="${QUIT_HREF}"`),
    'it links to the ✕\'s destination, so a modified click opens that page in a tab');
  assert.match(html, />Quit app</, 'its words are the catalog\'s');
  // In the list, after About and Add Homeroom, before the small legal links.
  const at = (needle) => html.indexOf(needle);
  assert.ok(at('id="app-menu-row-about"') < at('id="app-menu-row-quit"'));
  assert.ok(at('id="app-menu-row-quit"') < at('id="app-menu-legal"'));
});

test('it is absent wherever the ✕ would be absent', () => {
  for (const [what, slot] of [
    ['an app\'s Workshop or any platform screen', { mode: 'none', href: null }],
    ['a level up', { mode: 'arrow', href: '#app/outreach/dev/hub' }],
    ['the home glyph', { mode: 'home', href: '/home' }],
  ]) {
    assert.doesNotMatch(drawMenu({ slot }), /app-menu-row-quit/, what);
  }
});

test('it is Experimental mode only: Basic keeps the bar and its ✕, so there is no row', () => {
  assert.doesNotMatch(drawMenu({ interfaceMode: 'basic' }), /app-menu-row-quit/,
    'with Advanced mode off the ✕ is still on the bar');
  assert.match(drawMenu({ interfaceMode: 'basic' }), /id="app-menu-row-about"/,
    'the rest of the menu is unchanged');
  assert.match(drawMenu({ interfaceMode: 'advanced' }), /id="app-menu-row-quit"/,
    'Advanced mode is the same switch app.css reads for the floating pill');
});

test('a plain click closes the menu, then does what the ✕ does', () => {
  const src = read(SHEET);
  const row = src.slice(src.indexOf('id="app-menu-row-quit"'), src.indexOf('id="app-menu-legal"'));
  assert.match(row, /if \(!isPlainClick\(e\)\) return;/, 'a modified click is left to the anchor');
  assert.match(row, /e\.preventDefault\(\)/);
  assert.match(row, /AppContext\.dismissForNav\(\)\.then\(\(\) => \{[\s\S]*?window as any\)\.App\?\.closeApp\?\.\(\)/,
    'the sheet goes first, then the same close the ✕ performs');
  // It reads the slot, not a second copy of the rule.
  assert.match(src, /import \{ useBackSlot \} from '\.\.\/header\/platform-header';/);
  // The SAME device flag app.css gates the floating pill on; no new switch.
  assert.match(src, /import \{ readInterfaceMode \} from '\.\.\/settings\/interface-mode';/);
  assert.match(src, /const quitHref = mounted && backSlot\.mode === 'close' && readInterfaceMode\(\) === 'advanced'\s*\?\s*backSlot\.href\s*:\s*null;/);
  assert.match(src, /\{mounted && quitHref \? \(/, 'post-mount only, as the sheet\'s other conditional rows');
});
