'use strict';

// THE SIDEBAR, THE LIT TAB AND THE BACK BUTTON ARE RIGHT FROM THE FIRST PAINT
// (11 Dec 2026; App._foldBootRail and App._drawBootChrome in public/js/app.js,
// frontend/src/lib/boot-chrome.ts).
//
// The router decides the header's back slot and the lit tab, and the tab
// bar's effect folds the sidebar from 768px to 1023px; both run only once
// the bundle has hydrated. So a cold load with a saved session painted the
// prerender's chrome first: the sidebar open (244px, then folded to 64px,
// moving the page 180px), no tab lit and no back button, then all three a
// moment later. App.js's boot step now draws them before hydration, and the
// bar and the header hydrate with what the document carries until the router
// publishes the same.
//
// This bundles the real PlatformTabs and PlatformHeader (with their bridges,
// as the shell installs them), prerenders them, and in Chromium with app.css
// and the compiled utilities: runs app.js's own boot functions on the
// prerender and measures the first paint (nothing has hydrated); hydrates
// with React's development build, which reports any attribute the document
// draws otherwise than the first render; measures again before the router;
// publishes the router's answers through the same bridges app.js calls; and
// measures the settled chrome. All three must agree: the sidebar's box and
// fold, the lit tab and the sun under it (the tab's own fill before the
// sliding marker is placed, the marker after: one box, one colour), the
// sidebar's Settings row, and the back button's box, glyph and address. A
// pixel comparison of the header and the sidebar holds the same.
//
// NEGATIVE CONTROL: the same arrival without the boot step (the prerender's
// chrome, as before) differs from the settled chrome at each width it
// should, so the assertions above can see the flash they rule out.
//
// Skipped (with the reason) where Chromium cannot launch.
//
// Run with: node --test tests/cold-load-chrome-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'));
const APP_JS = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

// app.js's boot step for the chrome, as app.js defines it: its own
// functions, and the router's table and back-slot writer they read.
function bootFunctions() {
  const top = (name, args = '') => {
    const m = APP_JS.match(new RegExp(`App\\.${name} = function ${name}\\(${args}\\) \\{[\\s\\S]*?\\n\\};\\n`));
    assert.ok(m, `app.js defines App.${name}`);
    return m[0];
  };
  const value = (name) => {
    const m = APP_JS.match(new RegExp(`App\\.${name} = \\{[\\s\\S]*?\\n\\};\\n`));
    assert.ok(m, `app.js defines App.${name}`);
    return m[0];
  };
  const member = (re, what) => {
    const m = APP_JS.match(re);
    assert.ok(m, `app.js's App has ${what}`);
    return m[0];
  };
  const members = [
    member(/\n {2}_desktopQuery\(\) \{\n[\s\S]*?\n {2}\},\n/, '_desktopQuery'),
    member(/\n {2}_BACK_SLOT: \{\n[\s\S]*?\n {2}\},\n/, '_BACK_SLOT'),
    member(/\n {2}_backSlotFor\(revealId\) \{\n[\s\S]*?\n {2}\},\n/, '_backSlotFor'),
    member(/\n {2}setBackIcon\(mode, href\) \{\n[\s\S]*?\n {2}\},\n/, 'setBackIcon'),
  ];
  return `Object.assign(App, {${members.join('')}});\n`
    + top('_foldBootRail')
    + top('_bootAppIsRunning', 'frag, pathname')
    + top('_drawBootChrome', 'screen, frag, pathname')
    + top('_lightStill', 'el')
    + value('_BOOT_TAB')
    + top('_bootTabFor', 'screen, route, pathname');
}

function bundle() {
  const esbuild = require(require.resolve('esbuild', { paths: [FRONTEND] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-load-chrome-'));
  const entry = path.join(dir, 'entry.tsx');
  const src = (p) => JSON.stringify(path.join(FRONTEND, 'src', p));
  fs.writeFileSync(entry, `
    import { renderToString } from 'react-dom/server';
    import { hydrateRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { PlatformTabs } from ${src('features/nav/tab-bar.tsx')};
    import { PlatformHeader } from ${src('features/header/platform-header.tsx')};
    import ${src('features/nav/mount.ts')};
    import ${src('features/header/mount.ts')};
    import { navStore } from ${src('features/nav/nav-store.js')};
    import { backButtonStore } from ${src('features/header/back-button-store.js')};
    const Chrome = () => (<><PlatformHeader /><PlatformTabs /></>);
    const nav0 = { ...navStore.get() };
    const back0 = { ...backButtonStore.get() };
    let root: any = null;
    (window as any).prerender = () => renderToString(<Chrome />);
    // As main.tsx hydrates: in flushSync.
    (window as any).hydrate = (el: Element) => { flushSync(() => { root = hydrateRoot(el, <Chrome />); }); };
    (window as any).reset = () => {
      if (root) root.unmount();
      root = null;
      navStore.set({ ...nav0 });
      backButtonStore.set({ ...back0 });
    };
  `);
  try {
    const result = esbuild.buildSync({
      entryPoints: [entry], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2020',
      jsx: 'automatic', alias: { '@': path.join(FRONTEND, '@') }, nodePaths: [path.join(FRONTEND, 'node_modules')],
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
    });
    return result.outputFiles[0].text;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The compiled utilities, fresh, as tests/tailwind-build.test.js compiles
// them: the header is laid out by them.
function compileUtilities() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-load-chrome-tw-'));
  const out = path.join(dir, 'tailwind.css');
  try {
    require('node:child_process').execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-tailwind.js'), '--output', out], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skip: 'Playwright is not installed' }; }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

// Each address as the router lands it: the screen its route reveals, the tab
// _syncPlatformTabs names for it (an app's own pages light the Workshop), and
// the slot _showOnlyScreen publishes (a thread on a project's page has its
// way up in the pane, so the bar draws none).
const ARRIVALS = {
  home: { frag: '', screen: 'home-screen' },
  threads: { frag: 'homeroom-bot', screen: 'ai-screen' },
  settings: { frag: 'settings', screen: 'settings-screen' },
  thread: { frag: 'app/audit-garden/dev/issues/21', screen: 'app-view', tab: 'workshop', back: ['none'] },
};

const CASES = [
  ...[390, 900, 1440].flatMap((width) => Object.keys(ARRIVALS).map((at) => ({ width, at }))),
  ...[768, 1024, 2000].map((width) => ({ width, at: 'threads' })),
  { width: 768, at: 'settings' },
  { width: 900, at: 'threads', dark: true },
];

// Where the boot step's absence shows: the arrival differs from the router's
// (no fold at 900px, no lit tab, no back button).
const CONTROLS = [
  { width: 390, at: 'settings' },
  { width: 900, at: 'home' },
  { width: 1440, at: 'threads' },
];

// In the page: the prerender, the boot step (or not), the first paint, the
// hydration, the router's answers, and each measured.
async function arrive(page, { frag, screen, tab, back }, boot, bootSrc) {
  return page.evaluate(async ({ frag, screen, tab, back, boot, bootSrc }) => {
    const w = window;
    w.reset();
    document.body.innerHTML = w.prerender();
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const box = (el) => {
      if (!el || !el.getClientRects().length) return null;
      const r = el.getBoundingClientRect();
      return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    };
    const chrome = () => {
      const bar = document.getElementById('platform-tabs');
      const lit = bar.querySelector('.platform-tab[aria-current="page"]');
      const marker = bar.querySelector('.platform-tabs-marker');
      const placed = !!marker && marker.hasAttribute('data-marker-at') && getComputedStyle(marker).opacity !== '0';
      // The sun under where you are: the sliding marker once placed, and
      // before that the row's own fill, the Settings row's over You's
      // (app.css "ON SETTINGS, SETTINGS IS LIT, NOT YOU"; tab-bar.tsx railLitRow).
      const settingsRow = document.getElementById('platform-rail-settings');
      const sun = placed ? marker
        : settingsRow.getAttribute('aria-current') === 'page' && settingsRow.getClientRects().length ? settingsRow : lit;
      const backBtn = document.getElementById('back-btn');
      const backBox = box(backBtn);
      return {
        rail: { box: box(bar), folded: bar.classList.contains('platform-tabs-folded') },
        lit: lit ? lit.getAttribute('data-tab') : null,
        sun: sun ? { box: box(sun), bg: getComputedStyle(sun).backgroundColor } : null,
        settings: document.getElementById('platform-rail-settings').getAttribute('aria-current'),
        // Its address counts while it is shown: a hidden slot's is nobody's.
        back: {
          box: backBox,
          href: backBox ? backBtn.getAttribute('href') : null,
          glyph: [...backBtn.children].filter((g) => g.getClientRects().length).map((g) => g.id || g.getAttribute('class')).join(' '),
        },
      };
    };
    const App = {};
    w.App = App;
    w.NavLink = { homeHref: () => '/' };
    new Function('App', bootSrc)(App);
    // The browser may paint the prerender while the scripts before app.js
    // load, so the boot step's changes land on a painted page: a transition
    // they started would show (a lit row's tint fades in over 140ms).
    await frame();
    // The boot step runs before the bundle has evaluated (app.js is a classic
    // script at the end of <body>, the bundle a deferred module), so the
    // bridges the bundle installs are not there yet: setBackIcon writes the
    // document, as it does on a cold load.
    const bridges = w.UsernodeReact;
    w.UsernodeReact = undefined;
    if (boot) {
      App._foldBootRail();
      App._drawBootChrome(screen, frag, '/');
    }
    w.UsernodeReact = bridges;
    await frame();
    const first = chrome();
    w.hydrate(document.body);
    await frame();
    await settle(100);
    const hydrated = chrome();
    // The router's answers, through the bridges app.js publishes them by.
    w.UsernodeReact.nav.setScreen(screen, tab || null);
    App.setBackIcon(...(back || App._backSlotFor(screen)));
    await frame();
    await settle(200);
    return { first, hydrated, settled: chrome() };
  }, { frag, screen, tab, back, boot, bootSrc });
}

function shot(page) {
  return page.screenshot({ clip: { x: 0, y: 0, width: page.viewportSize().width, height: page.viewportSize().height } });
}

function pixelsApart(a, b) {
  const { PNG } = require(require.resolve('pngjs', { paths: [ROOT, FRONTEND] }));
  const A = PNG.sync.read(a);
  const B = PNG.sync.read(b);
  if (A.width !== B.width || A.height !== B.height) return 1;
  let n = 0;
  for (let i = 0; i < A.data.length; i += 4) {
    const d = Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
    if (d > 48) n += 1;
  }
  return n / (A.width * A.height);
}

test('the boot step lights the tab nav-store.js lights for each screen', () => {
  const { TAB_FOR_SCREEN } = require('./lib/render-tsx').loadTsx('frontend/src/features/nav/nav-store.js');
  const m = APP_JS.match(/App\._BOOT_TAB = \{[\s\S]*?\n\};\n/);
  assert.ok(m, 'app.js keeps its copy as App._BOOT_TAB');
  const copy = new Function(`const App = {};\n${m[0]}return App._BOOT_TAB;`)();
  assert.deepEqual(copy, { ...TAB_FOR_SCREEN }, 'App._BOOT_TAB is TAB_FOR_SCREEN');
});

test('the sidebar, the lit tab and the back button are drawn from the first paint as the router settles them', async (t) => {
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const code = bundle();
  const utilities = compileUtilities();
  const boot = bootFunctions();
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(APP_CSS); return; }
    if (url === '/tailwind.css') { res.setHeader('Content-Type', 'text/css'); res.end(utilities); return; }
    if (url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(code); return; }
    const dark = url === '/dark';
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><html lang="en" dir="ltr"${dark ? ' class="dark"' : ''}><head>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/tailwind.css">
      <script src="/bundle.js"></script></head><body></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = async (width, dark) => {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: dark ? 'dark' : 'light' });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // React's development build says so when hydration finds the document
    // drawn otherwise than its first render.
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 1500)); });
    await page.goto(`${base}/${dark ? 'dark' : 'light'}`);
    return { page, errors };
  };
  // One page at a time, reused while the window stays the same, each arrival
  // in it from the prerender again: the unit suite runs this beside other
  // files, so it never holds more than one page of a development bundle.
  let current = null;
  const pageFor = async (width, dark) => {
    const key = `${width}${dark ? 'd' : ''}`;
    if (!current || current.key !== key) {
      if (current) await current.page.close();
      current = { key, ...(await open(width, dark)) };
    }
    current.errors.length = 0;
    return current;
  };
  try {
    for (const { width, at, dark } of CASES) {
      const name = `${at} at ${width}px${dark ? ', dark' : ''}`;
      const { page, errors } = await pageFor(width, dark);
      const got = await arrive(page, ARRIVALS[at], true, boot);
      assert.deepEqual(errors, [], `${name}: no page or console errors, a hydration mismatch included`);
      const medium = width >= 768 && width < 1024;
      assert.equal(got.settled.rail.folded, medium, `${name}: the sidebar settles ${medium ? 'folded to its strip' : 'as it is'}`);
      assert.deepEqual(got.first, got.settled, `${name}: the first paint's chrome is the settled chrome`);
      assert.deepEqual(got.hydrated, got.settled, `${name}: and nothing changes at hydration on the way`);
      assert.ok(got.settled.lit, `${name}: a tab is lit`);
    }
    // The pixels, at one width per bar: the phone's and the sidebar's, open and folded.
    for (const { width, at } of [{ width: 390, at: 'settings' }, { width: 900, at: 'threads' }, { width: 1440, at: 'threads' }]) {
      const { page } = await pageFor(width, false);
      const { frag, screen, tab, back } = ARRIVALS[at];
      // The first paint: the prerender and the boot step, nothing hydrated.
      await page.evaluate(({ frag, screen, bootSrc }) => {
        const w = window;
        w.reset();
        document.body.innerHTML = w.prerender();
        const App = {};
        w.App = App;
        w.NavLink = { homeHref: () => '/' };
        new Function('App', bootSrc)(App);
        const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return frame().then(() => {
          const bridges = w.UsernodeReact;
          w.UsernodeReact = undefined;
          App._foldBootRail();
          App._drawBootChrome(screen, frag, '/');
          w.UsernodeReact = bridges;
          return frame();
        });
      }, { frag, screen, bootSrc: boot });
      const before = await shot(page);
      // …then hydrated, and the router's answers.
      await page.evaluate(async ({ screen, tab, back }) => {
        const w = window;
        w.hydrate(document.body);
        w.UsernodeReact.nav.setScreen(screen, tab || null);
        w.App.setBackIcon(...(back || w.App._backSlotFor(screen)));
        await new Promise((resolve) => setTimeout(resolve, 400));
      }, { screen, tab, back });
      const after = await shot(page);
      const apart = pixelsApart(before, after);
      assert.ok(apart < 0.002, `${at} at ${width}px: the first paint and the settled page are the same pixels (${(apart * 100).toFixed(3)}% apart)`);
    }
    // NEGATIVE CONTROL: without the boot step the arrival is the prerender's
    // chrome, which is not the settled one.
    for (const { width, at } of CONTROLS) {
      const { page } = await pageFor(width, false);
      const got = await arrive(page, ARRIVALS[at], false, boot);
      assert.notDeepEqual(got.first, got.settled, `control, ${at} at ${width}px: without the boot step the first paint is not the settled chrome`);
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
