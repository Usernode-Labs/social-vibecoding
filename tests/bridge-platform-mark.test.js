// The Homeroom button the hosted bridge draws in the corner of an app opened
// at its own address (#3657; it replaced #2705's bottom-left mark). The block
// lives between the __USERNODE_PLATFORM_LINK_START__ / _END__ markers in
// public/usernode-bridge/v1/bridge.js, mirrored byte-for-byte in
// public/usernode-bridge.js.
//
// WHY THESE ARE BEHAVIOURAL and not another source-text match. The first
// version of this affordance never rendered on a single shared link while
// every source-text assertion covering it passed, and the second linked to a
// platform host that does not exist on the hosted deployment (the apex of
// <slug>.onhomeroom.com is the marketing site; the platform is app.<domain>).
// So this file runs the real block, against a fake DOM and a fake fetch, on
// the hostnames and platform documents that matter, and asserts what ends up
// in the document.
//
// Run with: node --test tests/bridge-platform-mark.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const versioned = path.join(root, 'public', 'usernode-bridge', 'v1', 'bridge.js');
const unversioned = path.join(root, 'public', 'usernode-bridge.js');
const markFile = path.join(root, 'public', 'usernode-bridge', 'v1', 'mark.svg');
const wordmark = path.join(root, 'frontend', '@', 'components', 'ui', 'wordmark.tsx');

function platformLinkBlock(file) {
  const src = fs.readFileSync(file, 'utf8');
  const begin = src.indexOf('/* __USERNODE_PLATFORM_LINK_START__ */');
  const end = src.indexOf('/* __USERNODE_PLATFORM_LINK_END__ */');
  assert.ok(begin !== -1 && end !== -1 && end > begin, `${file}: block markers present`);
  return src.slice(begin, end);
}

// ---------------------------------------------------------------------------
// A DOM just large enough for the block: element creation, attributes,
// `hidden`, text, listeners, a closed shadow root, and id lookups over the
// LIGHT tree only (a closed root is not reachable from the document, which is
// the property the button relies on).

function makeElement(tag) {
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    parentNode: null,
    attributes: {},
    listeners: {},
    hidden: false,
    textContent: '',
    className: '',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name)
        ? this.attributes[name] : null;
    },
    removeAttribute(name) { delete this.attributes[name]; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child, before) {
      child.parentNode = this;
      const at = this.children.indexOf(before);
      this.children.splice(at < 0 ? this.children.length : at, 0, child);
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i !== -1) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn({ target: this }); },
  };
  if (tag === 'div') {
    el.attachShadow = function attachShadow(init) {
      this.shadowMode = init && init.mode;
      this._shadow = { children: [], appendChild(child) { child.parentNode = this; this.children.push(child); return child; } };
      return this._shadow;
    };
  }
  return el;
}

function descendants(el) {
  return el.children.flatMap((child) => [child, ...descendants(child)]);
}

// What a control of the menu says: the words in the node that holds them (a
// row's `.row-text`, the card's `.card-title`), else its own text, else the
// one span inside it. Glyphs carry no text.
function said(el) {
  if (!el) return null;
  const inner = descendants(el);
  const holder = inner.find((n) => n.className === 'row-text' || n.className === 'card-title');
  if (holder) return holder.textContent;
  if (el.textContent) return el.textContent;
  const span = inner.find((n) => n.tagName === 'SPAN' && n.textContent);
  return span ? span.textContent : '';
}
// Everything a person can read inside a node, in order.
function words(el) {
  return [el, ...descendants(el)].map((n) => n.textContent).filter(Boolean);
}

const CONFIG_HOSTED = {
  version: 1,
  platform_origin: 'https://app.onhomeroom.com',
  apps_domain: 'onhomeroom.com',
  site_url: 'https://onhomeroom.com',
  privacy_url: 'https://onhomeroom.com/legal/privacy-notice',
};

// A phone screen, 390 by 844, where the app pins `bars` ({ top, bottom, left,
// right, position }) and the button sits 12px in from the top-right corner,
// lower by whatever drop it has been given; once dragged (`moved`), at its
// --un-y, and at its inline left while a drag is under way. A bar with
// `control` is something people tap: `true` is a real control (`closest`
// finds it), 'hand' a plain element that only shows the hand. `by` is how far
// the page is scrolled, which `window.scrolledTo` changes.
function layOut({ window, document, body, bars }) {
  document.documentElement = { nodeType: 1, scrollTop: 0, parentElement: null };
  body.nodeType = 1;
  body.parentElement = document.documentElement;
  const nodes = bars.map((b) => {
    const node = {
      id: '', nodeType: 1, parentElement: body, position: b.position || (b.control ? 'static' : 'fixed'),
      cursor: b.control === 'hand' ? 'pointer' : 'auto',
      getBoundingClientRect: () => {
        const by = node.position === 'static' ? document.documentElement.scrollTop : 0;
        const box = { left: 0, right: 390, ...b, top: b.top - by, bottom: b.bottom - by };
        return { ...box, height: box.bottom - box.top, width: box.right - box.left };
      },
    };
    node.closest = () => (b.control === true ? node : null);
    return node;
  }).reverse(); // the later one is on top, as on a page
  const create = document.createElement;
  document.createElement = (tag) => {
    const el = create(tag);
    const props = {};
    el.style = { setProperty: (k, v) => { props[k] = v; }, getPropertyValue: (k) => props[k] || '' };
    el.getBoundingClientRect = () => {
      const top = /\bmoved\b/.test(el.className)
        ? parseFloat(props['--un-y'])
        : 12 + (parseFloat(props['--un-drop']) || 0);
      // The tab: 63 by 48 against an edge of a 390px screen (60 wide
      // while a finger carries it), the right one unless it is `left`.
      const width = /\bdragging\b/.test(el.className) ? 60 : 63;
      const left = el.style.left ? parseFloat(el.style.left)
        : (/\bleft\b/.test(el.className) ? 0 : 390 - width);
      return { left, right: left + width, top, bottom: top + 48, height: 48 };
    };
    return el;
  };
  window.innerHeight = 844;
  window.innerWidth = 390;
  // Kept, so a test can turn the phone or resize the window (`r.resize`).
  window.resizers = [];
  // And what looks again when a scroll ends (`r.scroll`).
  window.scrollers = [];
  window.addEventListener = (type, fn) => {
    if (type === 'resize') window.resizers.push(fn);
    if (type === 'scroll') window.scrollers.push(fn);
  };
  window.getComputedStyle = (node) => ({ position: node.position || 'static', cursor: node.cursor || 'auto' });
  document.elementsFromPoint = (x, y) => nodes.filter((n) => {
    const r = n.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  });
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// `host` is the document's hostname; `scriptSrc` is what the app wrote in its
// <script> tag; `config` is what /usernode-bridge/v1/platform.json answers on
// this origin (a status number for a failure).
async function render(block, {
  host,
  scriptSrc = '/usernode-bridge/v1/bridge.js',
  config = CONFIG_HOSTED,
  inIframe = false,
  hasNativeChannel = false,
  platformShell = false,
  legacyUsernodeGlobal = false,
  readyState = 'loading',
  title = 'Bread Bot',
  runs = 1,
  noShadow = false,
  appHost,
  bars = null,
  ground = null,
  pathname = '/',
  search = '',
  hash = '',
  tapping = true,
  noRegistrar = false,
  noSvg = false,
  width = 0,
  metaDescription,
  suggest,
  about,
  framed = false,
} = {}) {
  const origin = `https://${host}`;
  const head = makeElement('head');
  const body = makeElement('body');
  const currentScript = makeElement('script');
  currentScript.src = scriptSrc ? new URL(scriptSrc, `${origin}/`).href : '';

  const listeners = {};
  const fetched = [];
  const document = {
    head,
    body,
    currentScript,
    readyState,
    title,
    createElement(tag) {
      const el = makeElement(tag);
      if (noShadow) delete el.attachShadow;
      return el;
    },
    // The menu's glyphs. `noSvg` is a document that cannot make one.
    ...(noSvg ? {} : {
      createElementNS(ns, tag) {
        const el = makeElement(tag);
        el.namespaceURI = ns;
        return el;
      },
    }),
    getElementById(id) {
      return [...descendants(head), ...descendants(body)]
        .find((el) => el.id === id) || null;
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
  };
  // `metaDescription`: the page's own <meta name="description">, when it has one.
  if (metaDescription !== undefined) {
    document.querySelector = (selector) => (selector === 'meta[name="description"]'
      ? { getAttribute: (key) => (key === 'content' ? metaDescription : null) } : null);
  }

  const fetch = (url, init) => {
    fetched.push({ url, init });
    // The platform's answer for a custom domain (#4405): `appHost` is the
    // JSON, or a status number for a refusal; absent, the path 404s.
    if (String(url).includes('/api/public/app-host')) {
      if (appHost === undefined || typeof appHost === 'number') {
        return Promise.resolve({ ok: false, status: appHost === undefined ? 404 : appHost, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(appHost)) });
    }
    // What Homeroom calls the project, asked on the apps domain: `about` is
    // the JSON, or a status number for a refusal; absent, the nulls it
    // answers for a project not everyone may view.
    if (String(url).includes('/api/public/apps/') && String(url).endsWith('/about')) {
      if (typeof about === 'number') return Promise.resolve({ ok: false, status: about, json: async () => ({}) });
      return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(about || { name: null, description: null })) });
    }
    // The footer's suggestion box: `suggest.open` is what the platform says
    // when asked whether this project takes one (a status number for a
    // refusal; absent, the path 404s as on an older platform), and
    // `suggest.post` what it answers when one is sent ({ status, body }, or
    // 'offline' for a request that never arrives).
    if (String(url).includes('/api/public/apps/') && String(url).endsWith('/suggestions')) {
      if (init && init.method === 'POST') {
        const post = suggest && suggest.post;
        if (post === 'offline') return Promise.reject(new TypeError('Failed to fetch'));
        const status = post ? post.status : 404;
        return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(JSON.stringify((post && post.body) || {})) });
      }
      if (!suggest || typeof suggest.open === 'number' || suggest.open === undefined) {
        return Promise.resolve({ ok: false, status: (suggest && suggest.open) || 404, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ open: suggest.open }) });
    }
    if (typeof config === 'number') return Promise.resolve({ ok: false, status: config, json: async () => ({}) });
    return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(config)) });
  };

  const hostname = host.replace(/:\d+$/, '');
  const window = { document, location: { host, hostname, pathname, search, hash, href: `${origin}${pathname}${search}${hash}` }, URL, fetch };
  if (platformShell) window.__usernodePlatformShell = true;
  if (legacyUsernodeGlobal) window.Usernode = {};
  window.window = window;

  if (bars) layOut({ window, document, body, bars });
  // `framed`: the page is in a frame, and `r.fromParent` / `r.fromOther` are
  // messages from the page around it or from any other window. `r.asked` is
  // what it posted to its parent.
  const asked = [];
  const messages = [];
  if (framed) {
    window.parent = { postMessage: (msg) => asked.push(msg) };
    const listen = window.addEventListener;
    window.addEventListener = (type, fn) => {
      if (type === 'message') messages.push(fn);
      else if (listen) listen(type, fn);
    };
  }
  const deliver = async (source, data, from) => {
    for (const fn of messages) fn({ source, data, origin: from });
    for (let i = 0; i < 5; i += 1) await tick();
  };
  // `width`: the window's, where a test needs the wide layout (the fake
  // phone screen `bars` lays out is 390px).
  if (width) window.innerWidth = width;
  // `ground`: the app's body background, as getComputedStyle reports it.
  if (ground) {
    const prev = window.getComputedStyle;
    window.getComputedStyle = (node) => ({ ...(prev ? prev(node) : {}), backgroundColor: node === body ? ground : 'rgba(0, 0, 0, 0)' });
  }

  // `navigator.userActivation` is how the block knows the person is tapping
  // (#7883); `registered` is what it hands the rest of the bridge, through
  // the registrar the bridge's outer scope defines (absent when the block
  // runs by itself, which it must survive).
  const navigator = { userActivation: { isActive: tapping } };
  const registered = [];
  const sandbox = {
    window, document, location: window.location, URL, console, Promise, navigator,
    // The looks at a later moment are not waited for; the one a scroll asks
    // for (200ms after it ends) runs when `r.scroll` says so.
    setTimeout: (fn, ms) => { if (ms === 200) window.settled = fn; return 0; },
    clearTimeout: () => {},
    __register: (fn) => { registered.push(fn); },
  };
  vm.createContext(sandbox);
  for (let i = 0; i < runs; i += 1) {
    vm.runInContext(
      noRegistrar
        ? `(function (_inIframe, _hasNativeChannel) {\n${block}\n})(${inIframe}, ${hasNativeChannel});`
        : `(function (_inIframe, _hasNativeChannel, _registerHomeroomNotice) {\n${block}\n})(${inIframe}, ${hasNativeChannel}, __register);`,
      sandbox,
    );
  }
  // The block defers to DOMContentLoaded while the document is parsing,
  // which is the real load order; fire it the way the browser would, then
  // let the config fetch settle.
  for (const fn of listeners.DOMContentLoaded || []) fn();
  for (let i = 0; i < 5; i += 1) await tick();

  const hostEl = document.getElementById('__un-platform-link');
  const shadow = hostEl ? hostEl._shadow : null;
  const all = shadow ? shadow.children.flatMap((c) => [c, ...descendants(c)]) : [];
  const byClass = (cls) => all.find((el) => el.className === cls) || null;
  // The menu's controls, in the order they are drawn: the filled button,
  // the card, then the rows.
  const rows = all.filter((el) => ['cta', 'card', 'row'].includes(el.className));
  const control = (text) => rows.find((el) => said(el) === text) || null;
  const menu = {
    suggest: byClass('cta'),
    open: byClass('card'),
    cont: control('Continue this page in Homeroom'),
    community: control('Go to community'),
    notifications: control('Notifications'),
    toggle: rows.filter((el) => el.tagName === 'BUTTON').pop() || null,
    shut: byClass('x'),
    scrim: byClass('scrim'),
  };
  const foot = byClass('foot');
  const footLinks = foot ? foot.children.filter((el) => el.tagName === 'A') : [];
  return {
    host: hostEl, shadow, all, byClass, rows, menu, foot, footLinks, body, head, document, listeners, fetched, window,
    // The window becomes `width` wide and says so (needs `bars`).
    resize(width) { window.innerWidth = width; for (const fn of window.resizers || []) fn(); },
    // The page is scrolled to `y`, and stops there (needs `bars`).
    scroll(y) {
      document.documentElement.scrollTop = y;
      for (const fn of window.scrollers) fn();
      if (window.settled) window.settled();
    },
    location: window.location, navigator, registered, asked,
    fromParent: (data, from = 'https://app.onhomeroom.com') => deliver(window.parent, data, from),
    fromOther: (data) => deliver({}, data, 'https://app.onhomeroom.com'),
    // What the page holds now, for a button drawn after the first look.
    now() {
      const host = document.getElementById('__un-platform-link');
      const tree = host ? host._shadow.children.flatMap((c) => [c, ...descendants(c)]) : [];
      return { host, tree, one: (cls) => tree.find((el) => el.className === cls) || null, foot: pageFoot({ document }) };
    },
    notice: registered[registered.length - 1] || null, need: byClass('need'),
    fab: byClass('fab'), panel: all.find((el) => /^panel\b/.test(el.className)) || null, bar: byClass('bar'),
    grip: byClass('grip'), dock: all.find((el) => /^dock\b/.test(el.className)) || null,
  };
}

const SHARED_APP = { host: 'bread-bot-3e3f5c.onhomeroom.com' };
// The two requests an app on the apps domain makes: the deployment's public
// facts from its own origin, then what Homeroom calls the project.
const ABOUT = 'https://app.onhomeroom.com/api/public/apps/bread-bot-3e3f5c/about';
const SHARED_FETCHES = ['/usernode-bridge/v1/platform.json', ABOUT];

for (const [name, file] of [['versioned', versioned], ['legacy flat', unversioned]]) {
  test(`${name} bridge: an app at its own address gets the button`, async () => {
    const r = await render(platformLinkBlock(file), SHARED_APP);

    assert.ok(r.host, 'the button host is in the document');
    assert.equal(r.host.parentNode, r.body, 'appended to <body>, above the app');
    assert.equal(r.host.shadowMode, 'closed', 'in a CLOSED shadow root');
    assert.equal(r.fab.tagName, 'BUTTON');
    assert.equal(r.fab.getAttribute('aria-label'), 'Homeroom');
    assert.equal(r.fab.getAttribute('aria-expanded'), 'false');
    const img = r.fab.children[0];
    assert.equal(img.tagName, 'IMG');
    assert.equal(img.src, '/usernode-bridge/v1/homeroom-mark.png', 'relative: the app carries no hostname');
    assert.equal(img.alt, '', 'the button already carries the accessible name');

    // The config is read from this origin, with no credentials; then
    // Homeroom is asked what the project is called, saying nothing about
    // the person or the page they are on.
    assert.deepEqual(r.fetched.map((f) => f.url), SHARED_FETCHES);
    assert.equal(r.fetched[0].init.credentials, 'omit');
    assert.deepEqual({ ...r.fetched[1].init }, { method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
  });
}

// #7898: the menu is the app menu's sheet ("Feedback & info"), the one the H
// opens over a running app inside the platform.
test('the menu: its title, the app’s name, the filled button, one card, its rows and the foot', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  assert.equal(r.panel.hidden, true, 'closed until asked for');
  assert.equal(r.menu.scrim.hidden, true, 'and nothing dims the page');

  r.fab.click();
  assert.equal(r.panel.hidden, false, 'the button opens it');
  assert.equal(r.fab.getAttribute('aria-expanded'), 'true');
  assert.equal(r.panel.getAttribute('role'), 'dialog');
  assert.equal(r.panel.getAttribute('aria-label'), 'Feedback & info');
  assert.equal(r.byClass('heading').textContent, 'Feedback & info', 'the app menu’s own title');
  assert.equal(r.byClass('name').textContent, 'Bread Bot', 'the app’s name, under it');

  assert.deepEqual(r.rows.map(said), [
    'Suggest an improvement',
    'Open in Homeroom',
    'Continue this page in Homeroom',
    'Go to community',
    'Notifications',
    'Show the Homeroom header',
  ]);
  assert.deepEqual(r.panel.children.map((el) => el.className), ['head', 'acts', 'list'],
    'the head and the filled button stay put; the list under them scrolls');
  assert.deepEqual(r.byClass('acts').children, [r.menu.suggest], 'one filled button');

  const { open, toggle } = r.menu;
  assert.equal(open.tagName, 'A');
  assert.equal(open.href, 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c',
    'the app inside the platform, on the PLATFORM host');
  assert.equal(r.byClass('card-sub').textContent,
    'Bread Bot is built on Homeroom, a platform for people to build shared apps together.',
    'the card says what a Homeroom app is');
  const tile = r.byClass('tile');
  assert.equal(tile.getAttribute('aria-hidden'), 'true');
  assert.equal(tile.children[0].src, '/usernode-bridge/v1/homeroom-mark.png', 'the Homeroom mark, from the app’s own origin');
  assert.equal(toggle.tagName, 'BUTTON');
  assert.equal(said(toggle), 'Show the Homeroom header');

  r.fab.click();
  assert.equal(r.panel.hidden, true, 'the button closes it again');
  assert.equal(r.menu.scrim.hidden, true);
});

// Under 640px the menu is a sheet from the foot of the screen over a dimmed
// page; from 640px it hangs from the button. Both are the stylesheet's, and
// the block reads the same breakpoint so a drag never pins the sheet.
test('the menu is a sheet from the foot of a narrow screen and hangs from the button on a wide one', async () => {
  for (const file of [versioned, unversioned]) {
    const css = platformLinkBlock(file);
    assert.match(css, /@media \(max-width:639\.98px\)\{\.panel\{left:0;right:0;bottom:0;top:auto;/, 'the sheet');
    assert.match(css, /border-radius:28px 28px 0 0/, 'with the app menu’s 28px top corners');
    assert.match(css, /@media \(min-width:640px\)\{\.scrim\{display:none\}\.panel\{right:calc\(12px/, 'the popover, undimmed');
    assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\.panel,\.scrim\{animation:none\}/);
    // The sheet's own room under its last line, clear of a phone's home
    // indicator: stated after the list's base rule, or that rule wins.
    const room = '.list{padding-bottom:calc(20px + env(safe-area-inset-bottom,0px))}';
    assert.ok(css.includes(room), 'the sheet’s list ends above the home indicator');
    assert.ok(css.indexOf(room) > css.indexOf('".list{'), 'and the breakpoint comes after the rule it adjusts');
    // A window too short for the head and the button scrolls as a whole,
    // and the list always keeps two rows' height to scroll in.
    assert.match(css, /"\.panel\{[^"]*overflow-y:auto/);
    assert.match(css, /"\.list\{[^"]*min-height:88px/);
  }

  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [] });
  const fire = (node, type, e) => { for (const fn of node.listeners[type] || []) fn({ button: 0, pointerId: 1, target: node, preventDefault() {}, ...e }); };
  // Dragged to the bottom half of a 390px screen, then tapped.
  fire(r.grip, 'pointerdown', { clientX: 350, clientY: 20 });
  fire(r.grip, 'pointermove', { clientX: 350, clientY: 700 });
  fire(r.grip, 'pointerup', { clientX: 350, clientY: 700 });
  fire(r.fab, 'pointerdown', { clientX: 360, clientY: 700 });
  fire(r.fab, 'pointerup', { clientX: 360, clientY: 700 });
  r.panel.style.top = 'auto';
  r.panel.style.bottom = '152px';
  r.panel.style.maxHeight = '300px';
  r.fab.click();
  assert.equal(r.panel.hidden, false);
  assert.equal(r.menu.scrim.hidden, false, 'the page is dimmed behind it');
  assert.deepEqual([r.panel.style.top, r.panel.style.bottom, r.panel.style.maxHeight], ['', '', ''],
    'nothing inline pins the sheet to the button, whatever a wider screen left there');

  r.menu.scrim.click();
  assert.equal(r.panel.hidden, true, 'a tap on the dimmed page closes it');
  assert.equal(r.menu.scrim.hidden, true);

  // A wide window: the open menu hangs from the dragged button...
  r.resize(1024);
  fire(r.fab, 'pointerdown', { clientX: 360, clientY: 700 });
  fire(r.fab, 'pointerup', { clientX: 360, clientY: 700 });
  r.fab.click();
  assert.equal(r.panel.hidden, false);
  assert.match(r.panel.style.bottom, /^\d+px$/, 'placed beside the button');
  assert.match(r.panel.style.maxHeight, /^\d+px$/);
  // ...and, turned narrow while it is open, becomes the sheet again.
  r.resize(390);
  assert.deepEqual([r.panel.style.top, r.panel.style.bottom, r.panel.style.maxHeight], ['', '', ''],
    'the resize lets go of the button');
  assert.equal(r.panel.hidden, false, 'still open');
});

// Under the sheet's dim the H and its grip cannot be tapped, so Tab skips
// them too: focus never goes behind the sheet.
test('while the sheet is up, Tab does not reach the button under its dim', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [] });
  const reach = () => [r.grip, r.fab].map((node) => node.getAttribute('tabindex'));
  assert.deepEqual(reach(), [null, null]);
  r.fab.click();
  assert.deepEqual(reach(), ['-1', '-1'], 'a 390px screen: the sheet');
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.deepEqual(reach(), [null, null], 'closed: the H takes focus back');

  r.resize(1024);
  r.fab.click();
  assert.equal(r.panel.hidden, false);
  assert.deepEqual(reach(), [null, null], 'a wide window: the popover hangs from an H in plain view');
  r.resize(390);
  assert.deepEqual(reach(), ['-1', '-1'], 'turned narrow while open: it is the sheet now');
  r.resize(1024);
  assert.deepEqual(reach(), [null, null]);
});

// The dim lies over the H and Homeroom's header, and the menu over the dim:
// a button dragged down the screen can never cover the sheet's close button.
test('the dim covers the button and the header, and the menu covers the dim', async () => {
  for (const file of [versioned, unversioned]) {
    const r = await render(platformLinkBlock(file), SHARED_APP);
    const order = r.shadow.children.filter((el) => el.tagName !== 'STYLE');
    assert.deepEqual(order, [r.bar, r.dock, r.menu.scrim, r.panel, r.need],
      'equal levels stack in this order; the notice has the level above');
    const css = platformLinkBlock(file);
    const level = (cls) => Number((css.match(new RegExp(`"\\.${cls}\\{[^"]*z-index:(\\d+)`)) || [])[1]);
    assert.equal(level('dock'), level('scrim'));
    assert.equal(level('scrim'), level('panel'));
    assert.equal(level('bar'), level('scrim'));
    assert.ok(level('need') > level('panel'));
  }
});

test('the menu’s close button closes it and hands focus back to the H', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const focused = [];
  r.fab.focus = () => { focused.push(r.fab); };
  r.fab.click();
  const { shut } = r.menu;
  assert.equal(shut.tagName, 'BUTTON');
  assert.equal(shut.getAttribute('aria-label'), 'Close');
  assert.equal(shut.parentNode, r.byClass('head'), 'on the title’s line');
  shut.click();
  assert.equal(r.panel.hidden, true);
  assert.equal(r.fab.getAttribute('aria-expanded'), 'false');
  assert.equal(focused[focused.length - 1], r.fab);
});

test('a document that cannot draw a glyph still gets every word of the menu', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, noSvg: true });
  r.fab.click();
  assert.equal(r.panel.hidden, false);
  assert.deepEqual(r.rows.map(said), [
    'Suggest an improvement', 'Open in Homeroom', 'Continue this page in Homeroom',
    'Go to community', 'Notifications', 'Show the Homeroom header',
  ]);
  assert.ok(!r.all.some((el) => el.tagName === 'SVG'), 'no glyph');
  assert.deepEqual(r.footLinks.map(said), ['Built on Homeroom', 'Privacy', 'Report app']);
});

// #7880: everything Homeroom offers around an app already has an address on
// the platform, so the button links there. Links only, each in a new tab.
test('the links open the project’s places on Homeroom, each in a new tab', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  r.fab.click();
  const { suggest, cont, community, notifications } = r.menu;
  const app = 'https://app.onhomeroom.com/app/bread-bot-3e3f5c';
  assert.equal(cont.href, `${app}/full`, 'on the app’s front page: the app, running inside the platform');
  assert.equal(suggest.href, 'https://app.onhomeroom.com/?do=suggest#app/bread-bot-3e3f5c',
    'the app inside the platform with its menu up (#7887)');
  assert.equal(community.href, `${app}/dev/hub`,
    'the project’s hub: its Workshop, its discussion and Join are all there (#7898)');
  assert.equal(notifications.href, 'https://app.onhomeroom.com/#notifications?app=bread-bot-3e3f5c',
    'the notifications list for this project only (#7896)');
  for (const row of [suggest, cont, community, notifications]) {
    assert.equal(row.tagName, 'A', `${said(row)}: a plain link, nothing is done from this page`);
    assert.equal(row.target, '_blank', `${said(row)}: the app stays where it was`);
    assert.equal(row.rel, 'noopener noreferrer', `${said(row)}: the new tab cannot reach back, and is not told the address it came from`);
  }
  assert.equal(r.menu.open.target, undefined, 'Open in Homeroom still opens in this tab');
  // The hub stands where three rows stood: none of them is drawn twice.
  assert.ok(!r.rows.some((row) => /\/workshop$|\/dev\/discussion$/.test(String(row.href || ''))));

  community.click();
  assert.equal(r.panel.hidden, true, 'a row that opened a tab leaves the panel closed behind it');
});

// The addresses are the shell's own: its router must read each one back as
// the place the row names, or the row is a link to somewhere else.
test('the shell’s router reads the rows’ addresses as the places they name', () => {
  const app = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');
  assert.match(app, /parts\[3\] !== 'discussion' && parts\[3\] !== 'hub'/, 'App._placeAddress takes dev/hub');
  assert.match(app, /const fullRoute = tab === 'full';/, 'the /full route');
  assert.match(app, /new URLSearchParams\(location\.search\)\.get\('path'\)/, 'which reads path= from a clean address');
  assert.match(app, /App\.openNotificationsSheet\(App\._notificationsProject\(fragQuery\)\);/, '#notifications?app= opens the sheet on one project (#7884)');
});

// #7896: "Notifications" is the platform's list for this one project
// (#7884). A link and nothing else: an unread count or a dot drawn on the
// app's page could be read by the app's code, so there is none, and the
// button asks Homeroom nothing to draw the row.
test('the notifications row names this project and nothing about the page or the person', async () => {
  const platform = 'https://app.onhomeroom.com';
  const want = `${platform}/#notifications?app=bread-bot-3e3f5c`;
  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, pathname: '/quiz/3', search: '?token=secret&step=2', hash: '#answer=42',
  });
  assert.equal(r.location.hash, '#answer=42', 'the page has a fragment for the row to leave behind');
  r.fab.click();
  const row = r.menu.notifications;
  assert.deepEqual(words(row), ['Notifications'], 'the word alone: no count, no dot');
  assert.deepEqual(row.children.map((el) => el.tagName), ['SVG', 'SPAN', 'SVG'],
    'its glyph, the word and the chevron: nothing else is drawn inside the row');
  assert.equal(row.href, want, 'the slug is all it carries: no path, no query, no fragment of the page');
  const sent = new URL(row.href);
  assert.equal(sent.pathname, '/');
  assert.equal(sent.search, '', 'the project rides the fragment, which is not sent to the server');
  assert.equal(sent.hash, '#notifications?app=bread-bot-3e3f5c');
  assert.deepEqual(r.fetched.map((f) => f.url), SHARED_FETCHES,
    'the public facts and the project’s name: nothing is asked of Homeroom to draw the row');

  // The address is fixed: moving inside the app does not change it.
  r.fab.click();
  r.location.pathname = '/a&app=other%23x';
  r.fab.click();
  assert.equal(row.href, want);

  row.click();
  assert.equal(r.panel.hidden, true, 'following it leaves the panel closed behind it');

  // The legacy flat copy and a custom domain draw the same row.
  const flat = await render(platformLinkBlock(unversioned), { ...SHARED_APP, pathname: '/quiz/3' });
  flat.fab.click();
  assert.equal(said(flat.menu.notifications), 'Notifications');
  assert.equal(flat.menu.notifications.href, want);
  const custom = await render(platformLinkBlock(versioned), {
    host: 'app.example.com', pathname: '/quiz/3', appHost: { slug: 'bread-bot-3e3f5c', show_companion: true, show_footer: true },
  });
  custom.fab.click();
  assert.equal(custom.menu.notifications.href, want, 'on the platform, for the app the platform named: never the custom domain itself');
});

// #7887: "Suggest an improvement" is the shell's one-shot link (#7881): the app
// inside the platform, on the page the person is on, with the app's menu up.
// A link and nothing else: the suggestion is written inside Homeroom.
test('the suggest row carries the page’s path and nothing else, read when the panel opens', async () => {
  const platform = 'https://app.onhomeroom.com';
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname: '/quiz/3', search: '?token=secret&step=2' });
  r.fab.click();
  const { suggest } = r.menu;
  assert.equal(said(suggest), 'Suggest an improvement', 'the app menu’s own words for its filled button');
  assert.equal(suggest.children.length, 0, 'words only');
  assert.equal(suggest.href, `${platform}/?do=suggest&path=%2Fquiz%2F3#app/bread-bot-3e3f5c`,
    'the pathname as ONE encoded value; the page’s query stays behind');
  const sent = new URL(suggest.href);
  assert.deepEqual([...sent.searchParams.keys()], ['do', 'path'], 'the action and the page: no text, no title, no picture');
  assert.equal(sent.searchParams.get('do'), 'suggest');
  assert.equal(sent.hash, '#app/bread-bot-3e3f5c');

  r.fab.click();
  r.location.pathname = '/a/b';
  r.fab.click();
  assert.equal(suggest.href, `${platform}/?do=suggest&path=%2Fa%2Fb#app/bread-bot-3e3f5c`, 'the page the person is on now');

  // A path cannot leave its parameter: no second action, no early fragment.
  r.fab.click();
  r.location.pathname = '/a&do=x%23b%3Fc';
  r.fab.click();
  const odd = new URL(suggest.href);
  assert.deepEqual([...odd.searchParams.entries()], [['do', 'suggest'], ['path', '/a&do=x%23b%3Fc']]);
  assert.equal(odd.hash, '#app/bread-bot-3e3f5c');

  suggest.click();
  assert.equal(r.panel.hidden, true, 'following it leaves the panel closed behind it');

  for (const pathname of ['//evil.example/x', '/a"b', '/a<b>', '/a b', `/${'x'.repeat(512)}`, '/']) {
    const bad = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname });
    bad.fab.click();
    assert.equal(bad.menu.suggest.href, `${platform}/?do=suggest#app/bread-bot-3e3f5c`,
      `${JSON.stringify(pathname)}: a path the route would refuse is left out, and the app opens at its start`);
  }
  // The legacy flat copy and a custom domain draw the same row.
  const flat = await render(platformLinkBlock(unversioned), { ...SHARED_APP, pathname: '/quiz/3' });
  flat.fab.click();
  assert.equal(flat.menu.suggest.href, `${platform}/?do=suggest&path=%2Fquiz%2F3#app/bread-bot-3e3f5c`);
  const custom = await render(platformLinkBlock(versioned), {
    host: 'app.example.com', pathname: '/quiz/3', appHost: { slug: 'bread-bot-3e3f5c', show_companion: true, show_footer: true },
  });
  custom.fab.click();
  assert.equal(custom.menu.suggest.href, `${platform}/?do=suggest&path=%2Fquiz%2F3#app/bread-bot-3e3f5c`,
    'on the platform, for the app the platform named: never the custom domain itself');
});

test('the row that carries the page names the page the person is on when the panel opens', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname: '/quiz/3', search: '?token=secret&step=2' });
  r.fab.click();
  const app = 'https://app.onhomeroom.com/app/bread-bot-3e3f5c';
  assert.equal(r.menu.cont.href, `${app}/full?path=%2Fquiz%2F3`,
    'the pathname as ONE encoded value; the query, where a token would be, stays behind');
  for (const row of r.rows) assert.doesNotMatch(String(row.href || ''), /secret|step=/, `${said(row)}: nothing of the query`);

  // An app moves between its pages without a load: the next open reads again.
  r.fab.click();
  r.location.pathname = '/a/b';
  r.fab.click();
  assert.equal(r.menu.cont.href, `${app}/full?path=%2Fa%2Fb`);

  // A browser hands the pathname over percent-encoded; it is encoded once
  // more as a value, so the shell's one decode gives the same path back.
  r.fab.click();
  r.location.pathname = '/people/ana%20maria/%C3%A9t%C3%A9';
  r.fab.click();
  const sent = new URL(r.menu.cont.href).searchParams.get('path');
  assert.equal(sent, '/people/ana%20maria/%C3%A9t%C3%A9', 'what the shell reads back is the page’s own pathname');
});

test('a page whose path the platform’s route would refuse links to the app’s root', async () => {
  const app = 'https://app.onhomeroom.com/app/bread-bot-3e3f5c';
  const refused = ['//evil.example/x', '/a\\b', '/a"b', "/a'b", '/a<b>', '/a`b', '/a\tb', '/a b', `/${'x'.repeat(512)}`, 'quiz', ''];
  for (const pathname of refused) {
    const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname });
    r.fab.click();
    assert.equal(r.menu.cont.href, `${app}/full`, `${JSON.stringify(pathname)}: no path`);
  }
  const longest = `/${'x'.repeat(511)}`;
  const ok = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname: longest });
  ok.fab.click();
  assert.equal(ok.menu.cont.href, `${app}/full?path=${encodeURIComponent(longest)}`, '512 characters is the route’s own limit');
});

test('the menu draws nothing personal and asks the platform nothing', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname: '/quiz/3' });
  r.fab.click();
  assert.deepEqual(r.fetched.map((f) => f.url), ['/usernode-bridge/v1/platform.json', 'https://app.onhomeroom.com/api/public/apps/bread-bot-3e3f5c/about'],
    'platform.json and the project’s name, nothing else: no count, no state');
  assert.deepEqual(r.fab.children.map((el) => el.tagName), ['IMG'], 'no badge on the button');
  // Every word in the menu, in order: fixed, the same for everybody, but
  // for the name the app's own page gave itself.
  assert.deepEqual(words(r.panel), [
    'Feedback & info', 'Bread Bot',
    'Suggest an improvement',
    'Open in Homeroom', 'Bread Bot is built on Homeroom, a platform for people to build shared apps together.',
    'Continue this page in Homeroom', 'Go to community', 'Notifications', 'Show the Homeroom header',
    'Built on Homeroom', 'Privacy', 'Report app',
  ], 'no count, no "to vote", no name of a person');
  // The app menu's rows that depend on who is looking are not here.
  for (const word of ['Start editor', 'Developer terminal', 'Quit app']) {
    assert.ok(!platformLinkBlock(versioned).includes(`"${word}"`), `${word}: this page cannot know who is looking`);
  }
  // A glyph is an outline and nothing else: no text, no picture, no link.
  for (const svg of r.all.filter((el) => el.tagName === 'SVG')) {
    assert.equal(svg.getAttribute('aria-hidden'), 'true');
    assert.deepEqual(svg.children.map((el) => el.tagName), ['PATH']);
  }
  assert.deepEqual(r.all.filter((el) => el.tagName === 'IMG').map((el) => el.src),
    Array(4).fill('/usernode-bridge/v1/homeroom-mark.png'),
    'the only pictures are the Homeroom mark: the header’s, the card’s, the button’s and the notice’s');
});

test('opening the panel moves focus into it, and Escape gives it back to the button', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const focused = [];
  for (const node of [...r.rows, r.fab]) node.focus = () => { focused.push(node); };
  r.fab.click();
  assert.equal(focused[focused.length - 1], r.menu.suggest, 'its first action: Tab then walks the rest');
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(r.panel.hidden, true);
  assert.equal(focused[focused.length - 1], r.fab, 'back on the button');
});

test('under Homeroom’s header the panel opens below the button, not under it', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const { toggle } = r.menu;
  r.fab.click();
  toggle.click();
  assert.match(r.dock.className, /\bunder-bar\b/);
  assert.match(r.panel.className, /\bunder-bar\b/, 'the panel moves down with the button');
  toggle.click();
  assert.doesNotMatch(r.panel.className, /\bunder-bar\b/);
  const css = platformLinkBlock(versioned);
  assert.match(css, /\.panel\{right:calc\(12px \+ env\(safe-area-inset-right,0px\)\);top:calc\(68px/, '8px under the 48px tab, which starts 12px down');
  assert.match(css, /\.panel\.under-bar\{top:calc\(108px/, '40px lower than its 68px, as the tab is');
});

// #7883: "This needs Homeroom". The calls the shell answers are refused at
// an app's own address; when one is made during a tap, the notice says so
// and links to the same page inside Homeroom.
const needParts = (r) => {
  const inNeed = descendants(r.need);
  const one = (cls) => inNeed.find((el) => el.className === cls) || null;
  const title = one('need-title');
  return { title: title && title.children.find((el) => el.tagName === 'SPAN'), what: one('need-what'), how: one('need-how'), go: one('need-go'), later: one('need-later') };
};

test('the notice: closed until asked for, then fixed words and one link to this page in Homeroom', async () => {
  for (const file of [versioned, unversioned]) {
    const r = await render(platformLinkBlock(file), { ...SHARED_APP, pathname: '/quiz/3' });
    assert.equal(r.registered.length, 1, 'the block hands the bridge one notice');
    assert.equal(r.need.hidden, true, 'closed until an app asks');
    assert.equal(r.need.getAttribute('role'), 'status', 'announced, never a dialog that takes focus');
    assert.equal(r.need.getAttribute('aria-label'), 'This needs Homeroom');

    r.notice('ai');
    const n = needParts(r);
    assert.equal(r.need.hidden, false);
    assert.equal(n.title.textContent, 'This needs Homeroom');
    assert.equal(n.what.textContent, 'This app is asking to use AI.');
    assert.equal(n.how.textContent, 'That works inside Homeroom. Continue this page there, then try again.');
    assert.equal(n.go.tagName, 'A');
    assert.equal(n.go.textContent, 'Continue in Homeroom');
    assert.equal(n.go.href, 'https://app.onhomeroom.com/app/bread-bot-3e3f5c/full?path=%2Fquiz%2F3',
      'the address the menu row "Continue this page in Homeroom" opens');
    assert.equal(n.go.target, '_blank');
    assert.equal(n.go.rel, 'noopener noreferrer');
    assert.equal(n.later.tagName, 'BUTTON');
    assert.equal(n.later.textContent, 'Not now');
    assert.deepEqual(r.fetched.map((f) => f.url), SHARED_FETCHES, 'opening it asks the platform nothing');
  }
});

test('the notice says what was asked for, in the platform’s words only', async () => {
  const lines = {
    ai: 'This app is asking to use AI.',
    files: 'This app is asking to keep or open your files.',
    people: 'This app is asking to look people up on Homeroom.',
    permission: 'This app is asking for a permission.',
    report: 'Reporting a post happens on Homeroom.',
  };
  for (const [what, line] of Object.entries(lines)) {
    const r = await render(platformLinkBlock(versioned), SHARED_APP);
    r.notice(what);
    assert.equal(needParts(r).what.textContent, line, what);
  }
  // Anything else, an inherited name included, draws nothing: the caller
  // picks a line, it never writes one.
  for (const what of ['toString', 'constructor', '__proto__', '', undefined, null, { toString: () => 'ai' }, '<b>hi</b>']) {
    const r = await render(platformLinkBlock(versioned), SHARED_APP);
    r.notice(what);
    assert.equal(r.need.hidden, true, `no notice for ${String(what)}`);
  }
});

test('the notice opens only while the person is tapping, and never where the browser cannot say', async () => {
  const quiet = await render(platformLinkBlock(versioned), { ...SHARED_APP, tapping: false });
  quiet.notice('ai');
  assert.equal(quiet.need.hidden, true, 'an app checking its access while it loads shows nothing');
  quiet.navigator.userActivation.isActive = true;
  quiet.notice('ai');
  assert.equal(quiet.need.hidden, false);

  const old = await render(platformLinkBlock(versioned), SHARED_APP);
  delete old.navigator.userActivation;
  old.notice('ai');
  assert.equal(old.need.hidden, true, 'a browser without user activation');
});

test('one notice at a time, and the link names the page the person is on then', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname: '/a' });
  r.location.pathname = '/quiz/7';
  r.notice('files');
  r.notice('ai');
  const n = needParts(r);
  assert.equal(n.what.textContent, 'This app is asking to keep or open your files.', 'the second call changes nothing');
  assert.equal(n.go.href, 'https://app.onhomeroom.com/app/bread-bot-3e3f5c/full?path=%2Fquiz%2F7');
  n.go.click();
  assert.equal(r.need.hidden, true, 'following the link closes it');
  r.notice('ai');
  assert.equal(r.need.hidden, false, 'and it can open again');
});

test('"Not now" and Escape are kept for that kind of request until the page loads again', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  r.notice('people');
  needParts(r).later.click();
  assert.equal(r.need.hidden, true);
  r.notice('people');
  assert.equal(r.need.hidden, true, 'a search box asks on every key: once was enough');
  r.notice('ai');
  assert.equal(r.need.hidden, false, 'another kind of request still says so');
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(r.need.hidden, true);
  r.notice('ai');
  assert.equal(r.need.hidden, true, 'Escape is "Not now"');
  const src = platformLinkBlock(versioned);
  assert.doesNotMatch(src, /localStorage|sessionStorage|document\.cookie/, 'kept in memory only');
});

test('the notice never takes focus: typing goes on, and Enter opens nothing', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const focused = [];
  for (const node of [r.fab, ...r.rows, ...descendants(r.need)]) node.focus = () => { focused.push(node); };
  // The person is typing in the app's own search box.
  const search = { id: 'app-search', focus() { focused.push(search); } };
  r.document.activeElement = search;
  r.notice('people');
  assert.equal(r.need.hidden, false);
  assert.deepEqual(focused, [], 'no focus call: the next key still goes to the app');
  assert.equal(r.need.getAttribute('aria-modal'), null, 'not a modal: no backdrop, nothing trapped');
  assert.doesNotMatch(platformLinkBlock(versioned), /\.need\{[^}]*inset:0/, 'a card, not a full-screen layer');
  // Escape while still in the search box: closed, focus untouched.
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(r.need.hidden, true);
  assert.deepEqual(focused, []);
});

test('"Not now" tapped on the notice hands focus back to where the person was', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const focused = [];
  const search = { id: 'app-search', focus() { focused.push(search); } };
  const { later } = needParts(r);
  r.document.activeElement = search;
  r.notice('ai');
  // The tap moved focus onto the notice's button, as its own root sees it.
  r.shadow.activeElement = later;
  later.click();
  assert.deepEqual(focused, [search]);
  // Never to the page's body.
  r.document.activeElement = r.body;
  r.notice('files');
  r.shadow.activeElement = later;
  later.click();
  assert.deepEqual(focused, [search], 'no second focus call');
});

test('Escape with focus elsewhere in Homeroom’s own controls moves it nowhere', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const focused = [];
  const search = { id: 'app-search', focus() { focused.push(search); } };
  r.document.activeElement = search;
  r.notice('people');
  // The person then put focus on the menu's button: to the page that is the
  // same host element the notice lives in.
  r.document.activeElement = r.host;
  r.shadow.activeElement = r.fab;
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(r.need.hidden, true);
  assert.deepEqual(focused, [], 'focus stays on the button');
});

test('the menu and the notice are never open together', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  r.fab.click();
  assert.equal(r.panel.hidden, false);
  r.notice('permission');
  assert.equal(r.panel.hidden, true, 'the notice replaces the menu');
  assert.equal(r.need.hidden, false);
  r.fab.click();
  assert.equal(r.panel.hidden, false);
  assert.equal(r.need.hidden, true, 'and the menu replaces the notice');
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(r.panel.hidden, true);
  r.notice('permission');
  assert.equal(r.need.hidden, false, 'replaced is not "Not now": it can come back');
});

test('the notice sits above a bar the app pins along the bottom', async () => {
  const withBar = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [{ top: 780, bottom: 844 }] });
  withBar.notice('ai');
  assert.equal(withBar.need.style.getPropertyValue('--un-lift'), '64px');
  const without = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [] });
  without.notice('ai');
  assert.equal(without.need.style.getPropertyValue('--un-lift'), '0px');
  const css = platformLinkBlock(versioned);
  assert.match(css, /\.need\{[^}]*bottom:calc\(16px \+ env\(safe-area-inset-bottom,0px\) \+ var\(--un-lift,0px\)\)/);
  assert.match(css, /\.need\{[^}]*max-height:calc\(100vh[^;]*\);overflow-y:auto/, 'a short screen scrolls it');
});

test('the notice is drawn where the button is, and only there', async () => {
  const SLUG = 'bread-bot-3e3f5c';
  const block = platformLinkBlock(versioned);
  const on = await render(block, { host: 'app.example.com', appHost: { slug: SLUG, show_companion: true, show_footer: true } });
  assert.equal(on.registered.length, 1);
  on.notice('ai');
  assert.equal(needParts(on).go.href, 'https://app.onhomeroom.com/app/bread-bot-3e3f5c/full',
    'a custom domain links to the platform, never to itself');

  const off = await render(block, { host: 'app.example.com', appHost: { slug: SLUG, show_companion: false, show_footer: true } });
  assert.equal(off.registered.length, 0, 'an admin turned the companion off: the refusal is all there is');
  for (const where of [{ inIframe: true }, { hasNativeChannel: true }, { platformShell: true }, { appHost: 404, host: 'unknown.example.com' }]) {
    const r = await render(block, { ...SHARED_APP, ...where });
    assert.equal(r.registered.length, 0, JSON.stringify(where));
  }
  // The block by itself (no registrar in scope) still draws the button.
  const alone = await render(block, { ...SHARED_APP, noRegistrar: true });
  assert.ok(alone.fab && alone.need);
});

// The bridge's side: one code on every refusal, and the notice only for a
// call that asks for something.
function needsHomeroomScope(file) {
  const src = fs.readFileSync(file, 'utf8');
  const begin = src.indexOf('  var _homeroomNotice = null;');
  const endMark = '    return err;\n  }\n';
  const end = src.indexOf(endMark, begin);
  assert.ok(begin !== -1 && end > begin, `${file}: the refusal helpers are present`);
  return vm.runInNewContext(
    `(function () {\n${src.slice(begin, end + endMark.length)}\n`
    + 'return { register: _registerHomeroomNotice, needs: _needsHomeroom, note: _noteNeedsHomeroom }; })()',
  );
}

test('a refused call carries the code needs_homeroom and announces only what asks', () => {
  for (const file of [versioned, unversioned]) {
    const scope = needsHomeroomScope(file);
    const quiet = scope.needs('LLM access requires the Usernode platform shell (not available standalone).', 'ai');
    assert.equal(quiet.code, 'needs_homeroom', 'no button on the page: the code is still there');
    assert.equal(quiet.message, 'LLM access requires the Usernode platform shell (not available standalone).');

    const seen = [];
    scope.register((what) => { seen.push(what); });
    assert.equal(scope.needs('x', 'files').code, 'needs_homeroom');
    assert.equal(scope.needs('x', null).code, 'needs_homeroom');
    scope.note('report');
    assert.deepEqual(seen, ['files', 'report'], 'a call that only reads is refused quietly');

    scope.register(() => { throw new Error('drawing failed'); });
    assert.equal(scope.needs('x', 'ai').code, 'needs_homeroom', 'a notice that throws never replaces the refusal');
    scope.register('not a function');
    assert.equal(scope.needs('x', 'ai').code, 'needs_homeroom');
  }
});

// The WHOLE bridge, as an app loads it: the public calls, the refusal and the
// notice together. `framed` puts a Homeroom window around it; `native` gives
// it the phone app's channel.
async function wholeBridge(file, { framed = false, native = false, tapping = true, pathname = '/quiz/3' } = {}) {
  const host = 'bread-bot-3e3f5c.onhomeroom.com';
  const head = makeElement('head');
  const body = makeElement('body');
  const document = {
    head, body, readyState: 'complete', title: 'Bread Bot', documentElement: makeElement('html'),
    currentScript: { src: `https://${host}/usernode-bridge/v1/bridge.js` },
    createElement: makeElement,
    getElementById: (id) => [...descendants(head), ...descendants(body)].find((el) => el.id === id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const stored = new Map();
  const posted = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} }, Date, Math, Promise, URL, URLSearchParams, JSON,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    navigator: { userActivation: { isActive: tapping }, userAgent: 'test' },
    location: { href: `https://${host}${pathname}`, host, hostname: host, pathname, search: '', protocol: 'https:', origin: `https://${host}` },
    localStorage: {
      getItem: (k) => (stored.has(k) ? stored.get(k) : null),
      setItem: (k, v) => { stored.set(k, String(v)); },
      removeItem: (k) => { stored.delete(k); },
    },
    document,
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    fetch: (url) => Promise.resolve(String(url).includes('platform.json')
      ? { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(CONFIG_HOSTED)) }
      : { ok: false, status: 404, json: async () => ({}), text: async () => '' }),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.parent = framed ? { postMessage: (message) => { posted.push(message); } } : sandbox;
  sandbox.top = sandbox.parent;
  if (native) sandbox.Usernode = { postMessage() {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox);
  for (let i = 0; i < 8; i += 1) await tick();
  const hostEl = document.getElementById('__un-platform-link');
  const all = hostEl ? hostEl._shadow.children.flatMap((c) => [c, ...descendants(c)]) : [];
  const one = (cls) => all.find((el) => el.className === cls) || null;
  const outcome = (promise) => Promise.race([
    promise.then(() => ({ settled: 'resolved' }), (err) => ({ settled: 'rejected', code: err.code, message: err.message })),
    tick().then(tick).then(tick).then(() => ({ settled: 'pending' })),
  ]);
  return { usernode: sandbox.usernode, posted, button: !!hostEl, need: one('need'), what: one('need-what'), go: one('need-go'), outcome };
}

const aFile = (onRead) => ({ size: 3, name: 'a.txt', arrayBuffer() { onRead(); return Promise.resolve(new ArrayBuffer(3)); } });

test('the whole bridge at an app’s own address: every refused call carries needs_homeroom, and the ones that ask say so', async () => {
  const STANDALONE = /\(not available standalone\)\.$/;
  for (const file of [versioned, unversioned]) {
    const asks = [
      ['requestLlmAccess', (u) => u.requestLlmAccess(), 'This app is asking to use AI.'],
      ['uploadFile', (u) => u.uploadFile(aFile(() => {})), 'This app is asking to keep or open your files.'],
      ['lookupUser', (u) => u.lookupUser('alice'), 'This app is asking to look people up on Homeroom.'],
      ['searchUsers', (u) => u.searchUsers('ali'), 'This app is asking to look people up on Homeroom.'],
      ['requestPermission', (u) => u.requestPermission('camera'), 'This app is asking for a permission.'],
    ];
    for (const [name, call, line] of asks) {
      const b = await wholeBridge(file);
      assert.equal(b.button, true);
      const result = await b.outcome(call(b.usernode));
      assert.equal(result.code, 'needs_homeroom', name);
      assert.match(result.message, STANDALONE, `${name} keeps the message it always had`);
      assert.equal(b.need.hidden, false, `${name} raises the notice`);
      assert.equal(b.what.textContent, line);
      assert.equal(b.go.href, 'https://app.onhomeroom.com/app/bread-bot-3e3f5c/full?path=%2Fquiz%2F3');
    }
    // Reads are refused with the code, quietly.
    const reads = [
      ['getLlmAccess', (u) => u.getLlmAccess()], ['getLlmUsage', (u) => u.getLlmUsage()],
      ['getPermission', (u) => u.getPermission('camera')], ['getPermissions', (u) => u.getPermissions()],
      ['takeSavedPlace', (u) => u.takeSavedPlace()],
      ['getStorageUsage', (u) => u.getStorageUsage()], ['deleteFile', (u) => u.deleteFile('f1')],
    ];
    const quiet = await wholeBridge(file);
    for (const [name, call] of reads) {
      assert.equal((await quiet.outcome(call(quiet.usernode))).code, 'needs_homeroom', name);
      assert.equal(quiet.need.hidden, true, `${name} raises nothing`);
    }
    // reportContent keeps the code apps already check, and says so too.
    const report = await wholeBridge(file);
    assert.equal((await report.outcome(report.usernode.reportContent({ id: 1 }))).code, 'unavailable_here');
    assert.equal(report.what.textContent, 'Reporting a post happens on Homeroom.');
  }
});

test('an upload is refused before the file is read, while the tap still counts', async () => {
  const b = await wholeBridge(versioned);
  let read = 0;
  const pending = b.usernode.uploadFile(aFile(() => { read += 1; }));
  assert.equal(b.need.hidden, false, 'raised in the same turn as the call');
  assert.equal((await b.outcome(pending)).code, 'needs_homeroom');
  assert.equal(read, 0, 'nothing is read for an upload that cannot be sent');
  // A call refused for its own arguments keeps its own error and raises nothing.
  const bad = await wholeBridge(versioned);
  assert.equal((await bad.outcome(bad.usernode.uploadFile(null))).code, undefined);
  assert.equal((await bad.outcome(bad.usernode.uploadFile({ size: 1e12, arrayBuffer() {} }))).code, 'file_too_large');
  assert.equal(bad.need.hidden, true);
});

test('no tap, no notice: an app that asks while it loads only gets the code', async () => {
  const b = await wholeBridge(versioned, { tapping: false });
  assert.equal((await b.outcome(b.usernode.requestLlmAccess())).code, 'needs_homeroom');
  assert.equal((await b.outcome(b.usernode.lookupUser('alice'))).code, 'needs_homeroom');
  assert.equal(b.need.hidden, true);
});

test('inside Homeroom nothing changes: the calls go to the shell, and there is no notice to raise', async () => {
  const b = await wholeBridge(versioned, { framed: true });
  assert.equal(b.button, false);
  const before = b.posted.length;
  const calls = [
    b.usernode.requestLlmAccess(), b.usernode.getPermissions(), b.usernode.getStorageUsage(),
    b.usernode.lookupUser('alice'), b.usernode.reportContent({ id: 1 }),
  ];
  for (const call of calls) assert.equal((await b.outcome(call)).settled, 'pending', 'asked of the shell, not refused');
  const kinds = b.posted.slice(before).map((m) => Object.keys(m).find((k) => /^__usernode_/.test(k)));
  assert.deepEqual(kinds, ['__usernode_llm', '__usernode_permission', '__usernode_storage', '__usernode_directory', '__usernode_report']);
});

test('in the phone app’s own window the code is there and the notice is not', async () => {
  const b = await wholeBridge(versioned, { native: true });
  assert.equal(b.button, false, 'the native app draws its own chrome');
  const result = await b.outcome(b.usernode.requestLlmAccess());
  assert.equal(result.code, 'needs_homeroom', 'still no Homeroom shell around the page');
  assert.match(result.message, /^LLM access requires the Usernode platform shell/);
});

test('the conventions tell an app what the code means, and not to count on the notice', () => {
  const conventions = fs.readFileSync(path.join(root, 'src', 'prompts', 'app-conventions.md'), 'utf8');
  assert.ok(conventions.includes('### Outside Homeroom: `needs_homeroom`'));
  assert.ok(conventions.includes('Do not count on it'));
});

// #5116: "Built on Homeroom · Privacy · Report", so a person using the app at
// its own address can find the notice and report the app.
test('the foot: Built on Homeroom, Privacy, Report app, each in a new tab', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const list = r.byClass('list');
  assert.equal(r.foot.parentNode, list, 'the foot is the menu’s last line');
  assert.equal(list.children[list.children.length - 1], r.foot);
  assert.equal(r.panel.children[r.panel.children.length - 1], list);
  assert.equal(r.foot.getAttribute('role'), 'navigation');
  assert.equal(r.foot.getAttribute('aria-label'), 'Built on Homeroom');
  assert.deepEqual(r.foot.children.map(said), ['Built on Homeroom', 'Privacy', 'Report app'],
    'three links and nothing between them: each one’s own padding is the gap');
  const [built, privacy, report] = r.footLinks;
  assert.equal(built.href, 'https://onhomeroom.com/', 'the site’s front door');
  assert.equal(privacy.href, 'https://onhomeroom.com/legal/privacy-notice', 'Homeroom’s privacy notice');
  assert.equal(report.href, 'https://app.onhomeroom.com/?report=app#app/bread-bot-3e3f5c',
    'the platform’s report dialog for THIS app');
  for (const a of r.footLinks) {
    assert.equal(a.target, '_blank', `${said(a)}: the app stays where it was`);
    assert.equal(a.rel, 'noopener');
  }
  // The two that leave for the site carry the mark after their word; Report
  // app carries its flag before, as in the app menu.
  assert.deepEqual(built.children.map((el) => el.tagName), ['SPAN', 'SVG']);
  assert.deepEqual(privacy.children.map((el) => el.tagName), ['SPAN', 'SVG']);
  assert.deepEqual(report.children.map((el) => el.tagName), ['SVG', 'SPAN']);
});

test('the footer’s privacy link falls back to the site’s notice path, never to a bad URL', async () => {
  const { privacy_url: _omit, ...older } = CONFIG_HOSTED;
  const fallback = await render(platformLinkBlock(versioned), { ...SHARED_APP, config: older });
  assert.equal(fallback.footLinks[1].href, 'https://onhomeroom.com/legal/privacy-notice',
    'an older platform.json without privacy_url');
  const bad = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, config: { ...CONFIG_HOSTED, privacy_url: 'javascript:alert(1)', site_url: 'https://example.org/site/' },
  });
  assert.equal(bad.footLinks[1].href, 'https://example.org/site/legal/privacy-notice');
  const none = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, config: { ...CONFIG_HOSTED, privacy_url: 'http://x.test/p', site_url: 'nope' },
  });
  assert.deepEqual(none.footLinks.map(said), ['Built on Homeroom', 'Report app'],
    'no https notice to name: the link is left out, not pointed anywhere');
  assert.deepEqual(none.foot.children, none.footLinks);
});

test('the footer is never drawn inside the platform’s frame or the native app', async () => {
  const block = platformLinkBlock(versioned);
  for (const opts of [{ inIframe: true }, { hasNativeChannel: true }, { platformShell: true }]) {
    const r = await render(block, { ...SHARED_APP, ...opts });
    assert.equal(r.foot, null, JSON.stringify(opts));
  }
});

test('the header row toggles a slim bar with the wordmark and the app’s name', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const { toggle } = r.menu;
  assert.equal(r.bar.hidden, true);

  r.fab.click();
  toggle.click();
  assert.equal(r.bar.hidden, false, 'the bar shows');
  assert.equal(r.panel.hidden, true, 'the panel gets out of the way');
  assert.equal(r.byClass('brand').textContent, 'Homeroom');
  assert.equal(r.byClass('title').textContent, 'Bread Bot');
  assert.equal(said(toggle), 'Hide the Homeroom header');
  assert.deepEqual(toggle.children.map((el) => el.tagName), ['SVG', 'SPAN'], 'its glyph stays; it goes nowhere, so no chevron');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');

  toggle.click();
  assert.equal(r.bar.hidden, true, 'the same row hides it');
  assert.equal(said(toggle), 'Show the Homeroom header');

  toggle.click();
  r.byClass('close').click();
  assert.equal(r.bar.hidden, true, 'and so does the bar’s own close');
});

test('Escape and a tap outside close the panel; a tap inside does not', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  r.fab.click();
  for (const fn of r.listeners.click || []) fn({ composedPath: () => [r.byClass('heading'), r.panel, r.shadow, r.host, r.body] });
  assert.equal(r.panel.hidden, false, 'inside the button’s tree: stays open');
  for (const fn of r.listeners.click || []) fn({ composedPath: () => [r.body] });
  assert.equal(r.panel.hidden, true, 'outside: closes');

  r.fab.click();
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(r.panel.hidden, true, 'Escape closes');
});

test('an app that titles each page is named by its own name, never the page in front of it', async () => {
  const block = platformLinkBlock(versioned);
  const named = async (title, host = 'viatales-1a2b3c.onhomeroom.com') => {
    const r = await render(block, { host, title });
    const foot = pageFoot(r);
    const line = foot.all.find((el) => el.className === 'line').children[1].textContent;
    r.fab.click();
    assert.equal(r.byClass('name').textContent, foot.box.children[0].textContent, 'the menu and the footer agree');
    assert.equal(line, `${foot.box.children[0].textContent} is built on `);
    return foot.box.children[0].textContent;
  };
  // The part of the title that reads as the slug, wherever it stands and
  // whatever sits between the parts.
  assert.equal(await named('Explore · ViaTales'), 'ViaTales');
  assert.equal(await named('ViaTales | Explore'), 'ViaTales');
  assert.equal(await named('Home - Paris - ViaTales'), 'ViaTales');
  assert.equal(await named('ViaTales: your trips'), 'ViaTales');
  assert.equal(await named('Home \u2013 Class Jump', 'class-jump-fba00e.onhomeroom.com'), 'Class Jump');
  assert.equal(await named('Home \u2014 Class Jump', 'class-jump-fba00e.onhomeroom.com'), 'Class Jump');
  // A title in one piece is the app's own, as before.
  assert.equal(await named('ViaTales'), 'ViaTales');
  assert.equal(await named('Travel stories, told together'), 'Travel stories, told together');
  assert.equal(await named('Well-being'), 'Well-being', 'a hyphen inside a word parts nothing');
  // No part reads as the slug: the slug's own words, never a guess at
  // which part is the page.
  assert.equal(await named('Explore · Stories'), 'Viatales');
  assert.equal(await named('Home | Play', 'class-jump-fba00e.onhomeroom.com'), 'Class Jump');
});

test('on the apps domain Homeroom’s name and one line for the project win over the page’s', async () => {
  const block = platformLinkBlock(versioned);
  const said = (r) => {
    const box = pageFoot(r).box;
    const desc = box.children.find((el) => el.className === 'desc');
    return { order: box.children.map((el) => el.className).filter((c) => c !== 'sg' && c !== 'said'), name: box.children[0].textContent, desc: desc ? desc.textContent : null };
  };
  const page = { host: 'class-jump-fba00e.onhomeroom.com', title: 'Home | Skip!', metaDescription: 'The page’s own words.' };

  const r = await render(block, { ...page, about: { name: '  Class\n Jump ', description: 'Skipping classes for everyone.' } });
  assert.deepEqual(said(r), { order: ['name', 'desc', 'line', 'acts', 'links'], name: 'Class Jump', desc: 'Skipping classes for everyone.' });
  assert.equal(pageFoot(r).all.find((el) => el.className === 'line').children[1].textContent, 'Class Jump is built on ');
  assert.equal(r.fetched[1].url, 'https://app.onhomeroom.com/api/public/apps/class-jump-fba00e/about');
  r.fab.click();
  assert.equal(r.byClass('name').textContent, 'Class Jump', 'the menu names it the same way');
  assert.equal(r.byClass('card-sub').textContent,
    'Class Jump is built on Homeroom, a platform for people to build shared apps together.');

  // A page with no description of its own gets Homeroom's line when it arrives.
  const bare = await render(block, { host: page.host, title: page.title, about: { name: 'Class Jump', description: 'Skipping classes for everyone.' } });
  assert.deepEqual(said(bare), { order: ['name', 'desc', 'line', 'acts', 'links'], name: 'Class Jump', desc: 'Skipping classes for everyone.' });

  // A project not everyone may view, a refusal, an older platform: the
  // page's own words stay, and the footer is drawn all the same.
  for (const about of [undefined, { name: null, description: null }, 500, 404, { name: 7, description: {} }]) {
    assert.deepEqual(said(await render(block, { ...page, about })),
      { order: ['name', 'desc', 'line', 'acts', 'links'], name: 'Class Jump', desc: 'The page’s own words.' }, JSON.stringify(about));
  }

  // Text, never markup, and clamped.
  const markup = await render(block, { ...page, about: { name: '<b>Jump</b>', description: 'x'.repeat(400) } });
  assert.equal(said(markup).name, '<b>Jump</b>');
  assert.equal(said(markup).desc.length, 200);
  assert.ok(!pageFoot(markup).all.some((el) => el.tagName === 'B'));

  // A custom domain's lookup already carries both: it is not asked again.
  const custom = await render(block, { host: 'www.class-jump.example', appHost: { slug: 'class-jump-fba00e', name: 'Class Jump', description: null } });
  assert.ok(!custom.fetched.some((f) => String(f.url).endsWith('/about')));
});

test('the app’s name is text, clamped, and falls back to the slug', async () => {
  const long = await render(platformLinkBlock(versioned), { ...SHARED_APP, title: `  ${'x'.repeat(80)}  ` });
  long.fab.click();
  assert.ok(long.byClass('name').textContent.length <= 60);

  const untitled = await render(platformLinkBlock(versioned), { ...SHARED_APP, title: '' });
  untitled.fab.click();
  assert.equal(untitled.byClass('name').textContent, 'bread bot', 'slug without its suffix');

  const markup = await render(platformLinkBlock(versioned), { ...SHARED_APP, title: '<img src=x onerror=alert(1)>' });
  markup.fab.click();
  assert.equal(markup.byClass('name').textContent, '<img src=x onerror=alert(1)>', 'set as text, never parsed');
  assert.ok(!markup.all.some((el) => el.tagName === 'IMG' && el.src === 'x'));
});

test('the button starts top-right and moves below what the app pins there, and only that', async () => {
  const drop = async (bars) => {
    const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars });
    const value = r.dock.style.getPropertyValue('--un-drop');
    assert.equal(r.panel.style.getPropertyValue('--un-drop'), value, 'the panel moves with it');
    return parseFloat(value) || 0;
  };
  const header = { top: 0, bottom: 56 };
  assert.equal(await drop([]), 0, 'nothing there: the corner');
  assert.equal(await drop([header]), 52, '8px below a header');
  assert.equal(await drop([header, { top: 56, bottom: 240 }]), 236, 'and below a bar pinned under the header');
  assert.equal(await drop([{ top: 12, bottom: 60, left: 330, right: 378 }]), 56, 'a menu button in the corner');
  assert.equal(await drop([{ top: 6, bottom: 34, left: 350, right: 378 }]), 30,
    'a small one that stops 12px short of the edge and above the tab’s middle: the tab is looked under all along');
  assert.equal(await drop([{ top: 40, bottom: 70, left: 300, right: 340 }]), 66, 'one under the tab’s inner end only');
  assert.equal(await drop([{ top: 0, bottom: 56, left: 0, right: 200 }]), 0, 'a bar that stops short of the corner');
  assert.equal(await drop([{ top: 0, bottom: 844 }]), 0, 'a full-screen layer is not a bar');
  assert.equal(await drop([{ top: 0, bottom: 56, position: 'static' }]), 0, 'the page’s own content');
  assert.ok(await drop([header, { top: 56, bottom: 260 }, { top: 260, bottom: 470 }]) <= 422, 'never past the middle');
  const css = platformLinkBlock(versioned);
  assert.match(css, /\.dock\{position:fixed;top:calc\(12px \+ env\(safe-area-inset-top,0px\) \+ var\(--un-drop,0px\)\);right:0;/,
    'the top of the right edge');
});

// 29 Dec 2026: an app's menu button in a header that scrolls with the page is
// pinned by nothing, so the tab lay on it and the app had to move its menu.
test('the button moves below a control it would cover, pinned or not', async () => {
  const drop = async (bars) => {
    const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars });
    return parseFloat(r.dock.style.getPropertyValue('--un-drop')) || 0;
  };
  const menu = { top: 12, bottom: 56, left: 334, right: 378, control: true };
  assert.equal(await drop([menu]), 52, 'the menu button of a header that scrolls with the page');
  assert.equal(await drop([{ ...menu, control: 'hand' }]), 52, 'or a plain element with a click handler');
  assert.equal(await drop([{ ...menu, left: 280, right: 324 }]), 0, 'one beside the tab is not under it');
  assert.equal(await drop([menu, { top: 64, bottom: 108, left: 334, right: 378, control: true }]), 104,
    'and below the next one down');
  assert.equal(await drop([{ top: 0, bottom: 56 }, { top: 60, bottom: 100, left: 334, right: 378, control: true }]), 96,
    'a control under a pinned header is cleared after the header');
  assert.equal(await drop([{ top: 12, bottom: 56, left: 12, right: 378, control: true }]), 0,
    'a full-width field it touches the end of is still usable');
  assert.equal(await drop([{ top: 0, bottom: 844, left: 200, right: 390, control: true }]), 0, 'a tall panel is not a control');
});

test('beside a list whose every row ends in a button it stops under the first', async () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({ top: 10 + i * 60, bottom: 50 + i * 60, left: 338, right: 378, control: true }));
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: rows });
  assert.equal(parseFloat(r.dock.style.getPropertyValue('--un-drop')), 46,
    'the first row cannot be scrolled out from under it; the others can');
});

test('a scrolled page does not move the button: it stays clear of what is at the top', async () => {
  const menu = { top: 12, bottom: 56, left: 334, right: 378, control: true };
  const passing = { top: 600, bottom: 640, left: 334, right: 378, control: true };
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [{ top: 0, bottom: 4000, position: 'static' }, menu, passing] });
  const at = () => parseFloat(r.dock.style.getPropertyValue('--un-drop')) || 0;
  assert.equal(at(), 52);
  r.scroll(300);
  assert.equal(at(), 52, 'the menu has gone by: it does not climb back over its place');
  r.scroll(530);
  assert.equal(at(), 52, 'nor follow a row passing under it');
  r.scroll(0);
  assert.equal(at(), 52);
});

// One tab on the edge (18 Dec 2026): the pill of dots and the floating tile
// were two objects; the handle and the H now share one black tab, flush
// against the screen's edge.
test('the button is one black tab against the edge: a grab line, then the H', async () => {
  for (const file of [versioned, unversioned]) {
    const css = platformLinkBlock(file);
    const rule = (start) => {
      const at = css.indexOf(`"${start}`);
      assert.ok(at >= 0, `${start} is styled`);
      return css.slice(at + 1, css.indexOf('"', at + 1));
    };
    const dock = rule('.dock{');
    assert.match(dock, /right:0;/, 'flush against the edge');
    assert.match(dock, /direction:ltr;/, 'the H is at the edge on a page that reads right to left too');
    assert.match(dock, /height:48px/);
    assert.match(dock, /border-radius:14px 0 0 14px/, 'rounded on its inner side only');
    assert.match(dock, /background:#171717/, 'the H tile’s own black, so the two are one shape');
    assert.match(dock, /padding:0 0 0 3px/, 'nothing of the tab’s own between the H and the edge');
    assert.match(dock, /box-shadow:0 0 0 1px rgba\(255,254,244,0\.22\)/, 'a hairline keeps it apart from a dark page');
    const left = rule('.dock.left{');
    assert.match(left, /right:auto;left:0;flex-direction:row-reverse/, 'on the left edge it mirrors');
    assert.match(left, /border-radius:0 14px 14px 0/);
    // The room to the edge is the H's own, so a press at the very edge
    // is a press on the H, at rest and slid out; it runs under a notch.
    const fab = rule('.fab{');
    assert.match(fab, /box-sizing:content-box;.*width:36px;height:48px;padding:0 calc\(6px \+ env\(safe-area-inset-right,0px\)\) 0 0/);
    assert.doesNotMatch(fab, /box-shadow/, 'the tab casts the one shadow');
    assert.doesNotMatch(fab, /border-radius/, 'no rounding cuts its corners at the edge out of the press');
    assert.ok(css.includes('.fab:focus-visible img{outline:2px solid #FFFEF4;outline-offset:2px}'), 'the focus ring goes round the H');
    assert.ok(css.includes('.dock.left .fab{padding:0 0 0 calc(6px + env(safe-area-inset-left,0px))}'));
    assert.ok(css.includes('.dock:hover .fab,.dock:focus-within .fab,.dock.open .fab{padding-right:calc(11px + env(safe-area-inset-right,0px))}'),
      'a pointer over it, focus inside it or its menu open: 5px further out');
    assert.ok(css.includes('.dock.left:hover .fab,.dock.left:focus-within .fab,.dock.left.open .fab{padding-right:0;padding-left:calc(11px + env(safe-area-inset-left,0px))}'));
    // The handle is a line, not a second button's worth of dots.
    const grip = rule('.grip{');
    assert.match(grip, /background:transparent/);
    assert.doesNotMatch(css, /radial-gradient/, 'no dots');
    assert.match(rule('.grip::before{'), /width:3px;height:18px;.*background:#FFFEF4;opacity:0\.45/);
    assert.ok(css.includes('.fab img{display:block;width:34px;height:34px;border-radius:9px}'));
    // Carried by a finger it is off its edge: a whole pill, and nothing slides.
    assert.match(rule('.dock.dragging,.dock.left.dragging{'), /padding:0 3px;border-radius:14px/);
    assert.ok(css.includes('.dock.dragging .fab,.dock.left.dragging .fab{padding:0;transition:none}'));
    assert.ok(css.indexOf('".dock.dragging .fab,.dock.left.dragging') > css.indexOf('".dock.left:hover .fab'), 'stated after the rules it overrules');
    assert.ok(css.includes('@media (prefers-reduced-motion:reduce){.panel,.scrim{animation:none}.fab,.grip::before{transition:none}}'));
  }

  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  assert.deepEqual(r.dock.children, [r.grip, r.fab], 'the line, then the H');
  assert.deepEqual([r.fab.children[0].width, r.fab.children[0].height], [34, 34]);
  assert.doesNotMatch(r.dock.className, /\bopen\b/);
  r.fab.click();
  assert.match(r.dock.className, /\bopen\b/, 'it stays out while its menu is open');
  r.fab.click();
  assert.doesNotMatch(r.dock.className, /\bopen\b/);
});

test('the grip and the H drag the button; it snaps to the nearer side and a drag never opens the panel', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [] });
  // The fake screen is a phone's (390px), where the menu is the sheet;
  // where it opens beside a dragged button is the wide layout's.
  const wide = () => { r.window.innerWidth = 1024; };
  assert.equal(r.grip.tagName, 'BUTTON');
  assert.equal(r.grip.getAttribute('aria-label'), 'Move the Homeroom button');
  assert.deepEqual(r.dock.children, [r.grip, r.fab], 'the grab line sits beside the H');
  const fire = (node, type, e) => { for (const fn of node.listeners[type] || []) fn({ button: 0, pointerId: 1, target: node, preventDefault() {}, ...e }); };

  // From the edge (327, 12) down and to the left half.
  fire(r.grip, 'pointerdown', { clientX: 335, clientY: 20 });
  fire(r.grip, 'pointermove', { clientX: 300, clientY: 200 });
  assert.match(r.dock.className, /\bdragging\b/);
  assert.equal(r.dock.style.left, '292px', 'off its edge, under the finger');
  assert.doesNotMatch(r.dock.className, /\bleft\b/, 'its middle is still in the right half');
  fire(r.grip, 'pointermove', { clientX: 900, clientY: 200 });
  assert.equal(r.dock.style.left, `${390 - 60}px`, 'never past the edge: the whole tab, as wide as it is while carried, stays on screen');
  fire(r.grip, 'pointermove', { clientX: 120, clientY: 420 });
  fire(r.grip, 'pointerup', { clientX: 120, clientY: 420 });
  assert.doesNotMatch(r.dock.className, /\bdragging\b/);
  assert.match(r.dock.className, /\bmoved\b/);
  assert.match(r.dock.className, /\bleft\b/, 'snapped to the left side');
  assert.equal(r.dock.style.getPropertyValue('--un-y'), '412px');
  assert.equal(r.dock.style.left, '', 'the side comes from the class once released');

  // Let go with its middle just left of the screen's: it is measured as
  // carried (60px: 164 + 30 = 194), not as it will be at rest (63px).
  fire(r.grip, 'pointerdown', { clientX: 8, clientY: 420 });
  fire(r.grip, 'pointermove', { clientX: 172, clientY: 420 });
  assert.equal(r.dock.style.left, '164px');
  fire(r.grip, 'pointerup', { clientX: 172, clientY: 420 });
  assert.match(r.dock.className, /\bleft\b/, 'the nearer edge is the left one');

  // A drag on the H moves it too, and its closing click is swallowed.
  fire(r.fab, 'pointerdown', { clientX: 30, clientY: 420 });
  fire(r.fab, 'pointermove', { clientX: 300, clientY: 700 });
  fire(r.fab, 'pointerup', { clientX: 300, clientY: 700 });
  r.fab.click();
  assert.equal(r.panel.hidden, true, 'the drag did not open the panel');
  assert.doesNotMatch(r.dock.className, /\bleft\b/, 'back on the right');

  // A press that does not move is a tap.
  fire(r.fab, 'pointerdown', { clientX: 360, clientY: 700 });
  fire(r.fab, 'pointerup', { clientX: 361, clientY: 701 });
  wide();
  r.fab.click();
  assert.equal(r.panel.hidden, false, 'a tap opens it');
  assert.equal(r.panel.style.bottom, `${844 - r.dock.getBoundingClientRect().top + 8}px`, 'in the bottom half it opens above the button');
  assert.equal(r.panel.style.maxHeight, `${r.dock.getBoundingClientRect().top - 8 - 12}px`,
    'and is never taller than the room above it: its rows scroll');

  // Arrow keys move it, and it never leaves the screen.
  for (let i = 0; i < 60; i += 1) fire(r.grip, 'keydown', { key: 'ArrowDown' });
  assert.equal(r.dock.style.getPropertyValue('--un-y'), `${844 - 48 - 12}px`);
  fire(r.grip, 'keydown', { key: 'ArrowLeft' });
  assert.match(r.dock.className, /\bleft\b/);
});

test('a single-domain deployment links to its own apex', async () => {
  const r = await render(platformLinkBlock(versioned), {
    host: 'bread-bot.social-vibecoding.usernodelabs.org',
    config: {
      version: 1,
      platform_origin: 'https://social-vibecoding.usernodelabs.org',
      apps_domain: 'social-vibecoding.usernodelabs.org',
      site_url: 'https://onhomeroom.com',
    },
  });
  assert.ok(r.host);
  assert.equal(r.menu.open.href, 'https://social-vibecoding.usernodelabs.org/#app/bread-bot');
});

// Production since November 2026: apps moved to a site of their own, so the
// platform's domain and the apps domain share nothing. The button once
// required one to sit under the other, and vanished from every app.
for (const [name, file] of [['versioned', versioned], ['legacy flat', unversioned]]) {
  test(`${name} bridge: apps on another site than the platform still get the button`, async () => {
    const config = { ...CONFIG_HOSTED, apps_domain: 'onhomeroom.app' };
    const block = platformLinkBlock(file);
    const r = await render(block, { host: 'bread-bot-3e3f5c.onhomeroom.app', config });
    assert.ok(r.host, 'drawn');
    assert.equal(r.menu.open.href, 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c');
    assert.deepEqual(r.footLinks.map((a) => a.href), [
      'https://onhomeroom.com/',
      'https://onhomeroom.com/legal/privacy-notice',
      'https://app.onhomeroom.com/?report=app#app/bread-bot-3e3f5c',
    ]);
    assert.ok(!r.fetched.some((f) => String(f.url).includes('/api/public/app-host')), 'never asked about as a custom domain');

    const drawn = async (host, opts = {}) => !!(await render(block, { host, config, ...opts })).host;
    assert.ok(!(await drawn('bread-bot--s42.onhomeroom.dev')), 'a preview on the previews domain');
    assert.ok(!(await drawn('bread-bot--s42.onhomeroom.app')), 'a preview on the apps domain');
    assert.ok(!(await drawn('onhomeroom.app')), 'the apps domain itself');
    assert.ok(!(await drawn('bread-bot-3e3f5c.onhomeroom.com')), 'the old address, which only redirects');
    assert.ok(!(await drawn('bread-bot-3e3f5c.onhomeroom.app', { inIframe: true })), 'inside Homeroom');
  });
}

test('no config, or a config that disagrees with this host, draws nothing', async () => {
  const block = platformLinkBlock(versioned);
  const drawn = async (opts) => !!(await render(block, { ...SHARED_APP, ...opts })).host;

  assert.ok(!(await drawn({ config: 404 })), 'the path is not answered');
  assert.ok(!(await drawn({ config: null })), 'an empty answer');
  assert.ok(!(await drawn({ config: { ...CONFIG_HOSTED, apps_domain: 'example.com' } })),
    'this host is not under the apps domain');
  assert.ok(!(await drawn({ config: { ...CONFIG_HOSTED, platform_origin: 'http://app.onhomeroom.com' } })),
    'not https');
  assert.ok(!(await drawn({ config: { ...CONFIG_HOSTED, platform_origin: 'https://user:pw@app.onhomeroom.com' } })),
    'credentials in the URL');
  assert.ok(!(await drawn({ config: { ...CONFIG_HOSTED, platform_origin: 'javascript:alert(1)' } })),
    'not a URL at all');
  assert.ok(!(await drawn({ config: { ...CONFIG_HOSTED, platform_origin: 'https://bread-bot-3e3f5c.onhomeroom.com' } })),
    'the app’s own host');
  assert.ok(!(await drawn({ config: { ...CONFIG_HOSTED, apps_domain: 'onhomeroom.com/x' } })),
    'a malformed apps domain');
});

test('a bad site_url falls back to the platform rather than linking anywhere', async () => {
  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, config: { ...CONFIG_HOSTED, site_url: 'javascript:alert(1)' },
  });
  assert.equal(r.footLinks[0].href, 'https://app.onhomeroom.com/');
});

test('a tag that names some other host gets nothing', async () => {
  // A foreign site, or an app naming a host that is not this deployment's
  // platform, is not an app at its own address.
  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, scriptSrc: 'https://cdn.example.com/usernode-bridge/v1/bridge.js',
  });
  assert.equal(r.host, null);
  // Naming the platform itself is fine.
  const named = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, scriptSrc: 'https://app.onhomeroom.com/usernode-bridge/v1/bridge.js',
  });
  assert.ok(named.host);
});

test('the button is suppressed everywhere a second one would be wrong', async () => {
  const block = platformLinkBlock(versioned);
  const none = async (opts) => {
    const r = await render(block, { ...SHARED_APP, ...opts });
    return r.host === null && r.fetched.length === 0;
  };
  // Inside the platform the app is in an iframe and the shell draws its own
  // chrome: the "must not appear twice" case. The app cannot change this.
  assert.ok(await none({ inIframe: true }), 'in the platform iframe');
  assert.ok(await none({ hasNativeChannel: true }), 'in the native WebView');
  assert.ok(await none({ host: 'app.onhomeroom.com', platformShell: true }), 'on the platform shell');
  assert.ok(await none({ legacyUsernodeGlobal: true }), 'with a vendored bridge already present');
});

test('only a production app host qualifies', async () => {
  const block = platformLinkBlock(versioned);
  const drawn = async (host, config) => !!(await render(block, { host, config })).host;

  assert.ok(await drawn('bread-bot-3e3f5c.onhomeroom.com'), 'a production app');
  assert.ok(!(await drawn('bread-bot--s42.onhomeroom.com')), 'a staging preview');
  assert.ok(!(await drawn('bread-bot--s42--ab12cd.onhomeroom.com')), 'a legacy staging preview');
  assert.ok(!(await drawn('onhomeroom.com')), 'the apex itself');
  assert.ok(!(await drawn('localhost:3000')), 'plain local dev');
  assert.ok(!(await drawn('bread-bot.localhost:3000')), 'a single-label dev host');
  assert.ok(!(await drawn('a.b.onhomeroom.com')), 'deeper than one label under the apps domain');
});

// ── A change's preview, when Homeroom asks (29 Dec 2026) ─────────────────

const PREVIEW = { host: 'bread-bot-3e3f5c--s42.preview.example', inIframe: true, framed: true };
const SHOW = { __usernode_home_buttons: 'changed', value: { link: true } };
const HIDE = { __usernode_home_buttons: 'changed', value: { link: false } };

test('a preview asks once and draws nothing, reading nothing, until Homeroom says so', async () => {
  const r = await render(platformLinkBlock(versioned), PREVIEW);
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0].__usernode_home_buttons, 'get');
  assert.equal(r.host, null);
  assert.deepEqual(r.fetched, [], 'not even platform.json');
  await r.fromParent({ __usernode_home_buttons: 'response', id: r.asked[0].id, value: { link: false } });
  await r.fromParent({ __usernode_home_buttons: 'response', id: 'another', value: { link: true } });
  await r.fromOther(SHOW);
  assert.equal(r.now().host, null, 'a no, an answer to another question, and any other window');
  assert.deepEqual(r.fetched, []);
  await r.fromParent({ __usernode_home_buttons: 'response', id: r.asked[0].id, value: { link: true } });
  assert.ok(r.now().host, 'and then the button');
});

test('only the platform may ask: another site around the preview gets nothing', async () => {
  const r = await render(platformLinkBlock(versioned), PREVIEW);
  await r.fromParent(SHOW, 'https://elsewhere.example');
  assert.equal(r.now().host, null);
  for (const host of ['bread-bot-3e3f5c.onhomeroom.com', 'bread-bot.preview.example', '--s42.preview.example']) {
    const other = await render(platformLinkBlock(versioned), { ...PREVIEW, host });
    assert.deepEqual(other.asked, [], `${host} is not a preview, so it does not ask`);
  }
  const alone = await render(platformLinkBlock(versioned), { ...PREVIEW, inIframe: false });
  assert.deepEqual(alone.asked, [], 'nor does a preview opened on its own');
  assert.equal(alone.host, null);
});

test('it is the same button and footer, put away and shown again without drawing twice', async () => {
  const r = await render(platformLinkBlock(versioned), {
    ...PREVIEW, host: 'bread-bot-3e3f5c--s42--ab12.preview.example', bars: [{ top: 0, bottom: 56 }],
  });
  await r.fromParent(SHOW);
  const { host, foot, tree } = r.now();
  const dock = tree.find((el) => /^dock\b/.test(el.className));
  assert.equal(dock.style.getPropertyValue('--un-drop'), '52px', 'kept clear of the app as on its own address');
  assert.ok(foot.host, 'with the footer');
  assert.ok(!host.hidden);
  await r.fromParent(HIDE);
  assert.equal(host.hidden, true);
  assert.equal(foot.host.hidden, true);
  await r.fromParent(SHOW);
  assert.equal(r.now().host, host, 'the same one');
  assert.equal(host.hidden, false);
  assert.equal(foot.host.hidden, false);
  const css = platformLinkBlock(versioned);
  assert.equal(css.split(':host([hidden]){display:none!important}').length - 1, 2, 'and hidden beats :host{all:initial}');
});

test('nothing in a preview leaves the frame or files anything: every link is a new tab', async () => {
  const r = await render(platformLinkBlock(versioned), { ...PREVIEW, pathname: '/list', search: '?token=secret', suggest: { open: true } });
  await r.fromParent(SHOW);
  const { tree, one, foot } = r.now();
  one('fab').click();
  const links = [...tree, ...foot.all].filter((el) => el.tagName === 'A' && el.href);
  assert.ok(links.length > 5);
  for (const link of links) {
    assert.equal(link.target, '_blank', `${said(link)} opens a new tab`);
    assert.ok(!/token|secret|--s42/.test(link.href), `${link.href} carries nothing of the preview`);
  }
  assert.ok(links.some((link) => link.href === 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c'), 'for the project the preview is of');
  assert.ok(!r.fetched.some((f) => String(f.url).includes('/suggestions')), 'its suggestion box is never opened');
});

// ── Custom domains (#4405) ───────────────────────────────────────────────

test('an app at its custom domain gets the button once the platform names the app', async () => {
  const block = platformLinkBlock(versioned);
  const r = await render(block, { host: 'app.example.com', appHost: { slug: 'bread-bot-3e3f5c', name: 'Bread Bot' } });
  assert.ok(r.host, 'drawn');
  assert.equal(r.host.shadowMode, 'closed');
  assert.equal(r.fetched.length, 2, 'platform.json from this origin, then the platform asked which app this is');
  assert.equal(r.fetched[0].url, '/usernode-bridge/v1/platform.json');
  assert.equal(r.fetched[1].url, 'https://app.onhomeroom.com/api/public/app-host?host=app.example.com');
  assert.equal(r.fetched[1].init.credentials, 'omit');
  r.fab.click();
  assert.equal(r.menu.open.href, 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c', 'Open in Homeroom opens THAT app');
  assert.deepEqual([r.menu.suggest, r.menu.cont, r.menu.community, r.menu.notifications].map((row) => row.href), [
    'https://app.onhomeroom.com/?do=suggest#app/bread-bot-3e3f5c',
    'https://app.onhomeroom.com/app/bread-bot-3e3f5c/full',
    'https://app.onhomeroom.com/app/bread-bot-3e3f5c/dev/hub',
    'https://app.onhomeroom.com/#notifications?app=bread-bot-3e3f5c',
  ], 'the project’s places are on the platform, for the app the platform named');
  assert.equal(r.footLinks[0].href, 'https://onhomeroom.com/');
  assert.equal(r.footLinks[1].href, 'https://onhomeroom.com/legal/privacy-notice', 'Privacy on a custom domain too');
  assert.equal(r.footLinks[2].href, 'https://app.onhomeroom.com/?report=app#app/bread-bot-3e3f5c',
    'Report names the app the platform said this host serves');
  assert.equal(r.byClass('name').textContent, 'Bread Bot');
  // The legacy flat copy behaves the same.
  assert.ok((await render(platformLinkBlock(unversioned), { host: 'app.example.com', appHost: { slug: 'bread-bot-3e3f5c' } })).host);
});

test('a host the platform does not know, or a bad answer, draws nothing and asks nothing it should not', async () => {
  const block = platformLinkBlock(versioned);
  const drawn = async (opts) => !!(await render(block, opts)).host;
  assert.ok(!(await drawn({ host: 'app.example.com' })), 'the platform answers 404');
  assert.ok(!(await drawn({ host: 'app.example.com', appHost: 500 })));
  assert.ok(!(await drawn({ host: 'app.example.com', appHost: { slug: 'Not A Slug!' } })), 'a slug that is not one');
  assert.ok(!(await drawn({ host: 'app.example.com', appHost: {} })));
  assert.ok(!(await drawn({ host: 'app.example.com', appHost: { slug: 'x' }, config: 404 })), 'no platform.json, no platform to ask');
  assert.ok(!(await drawn({ host: 'app.example.com', appHost: { slug: 'x' }, config: { ...CONFIG_HOSTED, platform_origin: 'http://app.onhomeroom.com' } })), 'not https');
  // Never asked: an apex-looking host, the platform's own hosts, the shell, a frame.
  const asked = async (opts) => (await render(block, opts)).fetched.some((f) => String(f.url).includes('/api/public/app-host'));
  assert.ok(!(await asked({ host: 'example.com', appHost: { slug: 'x' } })), 'two labels is never a custom domain');
  assert.ok(!(await asked({ host: 'app.onhomeroom.com', appHost: { slug: 'x' } })), 'the platform itself');
  assert.ok(!(await asked({ host: 'a.b.onhomeroom.com', appHost: { slug: 'x' } })), 'under the apps domain');
  // A staging preview is on the previews domain, under neither the apps
  // domain nor the platform: asking about it logged a 404 on every preview.
  assert.ok(!(await asked({ host: 'bread-bot--s42.onhomeroom.dev', appHost: { slug: 'x' } })), 'a staging preview');
  assert.ok(!(await asked({ host: 'bread-bot--s42--ab12cd.onhomeroom.dev', appHost: { slug: 'x' } })), 'a legacy staging preview');
  assert.ok(await asked({ host: 'xn--caf-dma.example.com', appHost: { slug: 'x' } }), 'an international custom domain is still asked about');
  assert.ok(await asked({ host: 'my--shop.example.com', appHost: { slug: 'x' } }), 'two hyphens alone do not make a preview');
  assert.ok(!(await asked({ host: 'app.example.com', appHost: { slug: 'x' }, inIframe: true })), 'inside the platform’s frame');
  assert.ok(!(await asked({ host: 'app.example.com', appHost: { slug: 'x' }, platformShell: true })), 'the shell');
  assert.ok(!(await asked({ host: 'app.example.com', appHost: { slug: 'x' }, scriptSrc: 'https://cdn.example.com/usernode-bridge/v1/bridge.js' })), 'a tag naming another host');
  assert.ok(await asked({ host: 'app.example.com', appHost: { slug: 'x' }, scriptSrc: 'https://app.onhomeroom.com/usernode-bridge/v1/bridge.js' }), 'naming the platform is fine');
});

test('no shadow DOM, no button (never an unprotected one)', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, noShadow: true });
  assert.equal(r.host, null);
});

test('the platform shell publishes the flag the bridge reads', () => {
  const head = fs.readFileSync(path.join(root, 'frontend', 'src', 'head.html'), 'utf8');
  assert.match(head, /window\.__usernodePlatformShell = true;/, 'the shell declares itself');
  assert.ok(head.indexOf('window.__usernodePlatformShell')
    > head.indexOf('<script src="/usernode-bridge.js"></script>'),
    'set after the bridge loads, read long after that');
  assert.match(platformLinkBlock(versioned), /window\.__usernodePlatformShell/,
    'and the bridge reads that exact name');
});

test('the button is drawn once, however often the block runs', async () => {
  // A page that loads the hosted bridge AND vendors a copy runs the block
  // twice against one document; the id guard stops two buttons stacking.
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, runs: 2 });
  assert.equal(r.body.children.filter((el) => el.id === '__un-platform-link').length, 1);
});

test('nothing is remembered between loads', () => {
  const block = platformLinkBlock(versioned);
  assert.doesNotMatch(block, /localStorage|sessionStorage|document\.cookie/);
});

test('the copy carries no em dash', () => {
  // Comments may say what they like; strings a person reads may not.
  const strings = platformLinkBlock(versioned).split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  assert.doesNotMatch(strings, /—|\\u2014/);
});

// ---------------------------------------------------------------------------
// The page footer (17 Dec 2026): the page ends with what the app is (its
// name and its one line), what Homeroom is (one sentence), two links into
// Homeroom and the same Privacy and Report links, after the app's content.

function pageFoot(r) {
  const host = r.document.getElementById('__un-homeroom-foot');
  const shadow = host ? host._shadow : null;
  const all = shadow ? shadow.children.flatMap((c) => [c, ...descendants(c)]) : [];
  return { host, shadow, all, box: all.find((el) => /^pf\b/.test(el.className)) || null };
}

for (const [name, file] of [['versioned', versioned], ['legacy flat', unversioned]]) {
  test(`${name} bridge: the page ends with a Homeroom footer after the app's content`, async () => {
    const r = await render(platformLinkBlock(file), SHARED_APP);
    const f = pageFoot(r);
    assert.ok(f.host, 'the footer host is in the document');
    assert.equal(f.host.parentNode, r.body, 'in the page, not inside the button');
    assert.equal(r.body.children[r.body.children.length - 1], f.host, 'last, after the app');
    assert.equal(f.host.shadowMode, 'closed', 'in a CLOSED shadow root');
    assert.equal(f.box.tagName, 'FOOTER');
    assert.equal(f.box.getAttribute('aria-label'), 'Built on Homeroom');
  });
}

const BUILT_ON_HOMEROOM = ['', 'Bread Bot is built on ', 'Homeroom', ', a platform for people to build shared apps together.'];

test('the page footer: the app’s name, what Homeroom is, two links into Homeroom, Privacy and Report', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const { all, box } = pageFoot(r);
  assert.deepEqual(box.children.map((el) => el.className), ['name', 'line', 'acts', 'sg', 'said', 'links'],
    'no description line when the app has none');
  assert.deepEqual(box.children.filter((el) => /^(sg|said)$/.test(el.className)).map((el) => el.hidden), [true, true],
    'the suggestion box and what it says after are closed until asked for');
  assert.equal(box.children[0].textContent, 'Bread Bot');
  const img = all.find((el) => el.tagName === 'IMG');
  assert.equal(img.src, '/usernode-bridge/v1/homeroom-mark.png', 'the same H as the button');
  assert.equal(img.alt, '', 'decorative: the words say it');
  const line = all.find((el) => el.className === 'line');
  assert.deepEqual(line.children.map((el) => el.textContent), BUILT_ON_HOMEROOM);
  const links = all.filter((el) => el.tagName === 'A' && el.parentNode.className !== 'said');
  assert.deepEqual(links.map((a) => [a.textContent, a.href]), [
    ['Homeroom', 'https://onhomeroom.com/'],
    ['Open in Homeroom', 'https://app.onhomeroom.com/app/bread-bot-3e3f5c/dev/hub'],
    ['Suggest an improvement', 'https://app.onhomeroom.com/?do=suggest#app/bread-bot-3e3f5c'],
    ['Privacy', 'https://onhomeroom.com/legal/privacy-notice'],
    ['Report', 'https://app.onhomeroom.com/?report=app#app/bread-bot-3e3f5c'],
  ]);
  for (const a of links) {
    assert.equal(a.target, '_blank', `${a.textContent}: the app stays where it was`);
    assert.match(a.rel, /^noopener( noreferrer)?$/);
  }
  assert.equal(links[2].rel, 'noopener noreferrer', 'the page’s address is not sent along with its path');
  // One dot, between Privacy and Report. The two links above them are
  // spaced instead, so nothing hangs when they wrap on a narrow phone.
  const dots = all.filter((el) => el.textContent === '·');
  assert.equal(dots.length, 1);
  assert.equal(dots[0].getAttribute('aria-hidden'), 'true');
  assert.deepEqual(all.find((el) => el.className === 'acts').children.map((el) => el.tagName), ['A', 'A']);
});

test('the page footer says the app’s own line: Homeroom’s on a custom domain, else the page’s', async () => {
  const block = platformLinkBlock(versioned);
  const said = (r) => {
    const { box } = pageFoot(r);
    const desc = box.children.find((el) => el.className === 'desc');
    return {
      order: box.children.map((el) => el.className).filter((c) => c !== 'sg' && c !== 'said'),
      name: box.children[0].textContent, desc: desc ? desc.textContent : null,
    };
  };

  // A custom domain: the lookup it already makes carries the project's name
  // and description, and they win over what the page calls itself.
  const custom = await render(block, {
    host: 'www.class-jump.example', title: 'Home | Class Jump', metaDescription: 'The page’s own words.',
    appHost: { slug: 'class-jump-fba00e', name: 'Class Jump', description: 'Skipping classes for everyone.' },
  });
  assert.deepEqual(said(custom), {
    order: ['name', 'desc', 'line', 'acts', 'links'], name: 'Class Jump', desc: 'Skipping classes for everyone.',
  });
  assert.equal(pageFoot(custom).all.find((el) => el.className === 'line').children[1].textContent, 'Class Jump is built on ');
  assert.equal(custom.fetched.length, 2, 'platform.json and the lookup: no request of its own');
  custom.fab.click();
  assert.equal(custom.byClass('name').textContent, 'Class Jump', 'the menu names it the same way');
  assert.equal(custom.byClass('card-sub').textContent,
    'Class Jump is built on Homeroom, a platform for people to build shared apps together.');

  // An older server, or a project not everyone may view: no description in
  // the answer, so the page's own stands in.
  const older = await render(block, {
    host: 'app.example.com', metaDescription: '  Bake\n together. ', appHost: { slug: 'bread-bot-3e3f5c', description: null },
  });
  assert.deepEqual(said(older), { order: ['name', 'desc', 'line', 'acts', 'links'], name: 'Bread Bot', desc: 'Bake together.' });

  // The apps domain asks Homeroom what the project is called. For one not
  // everyone may view it answers neither, so both come from the page.
  const shared = await render(block, { ...SHARED_APP, metaDescription: 'x'.repeat(400) });
  assert.equal(said(shared).desc.length, 200, 'clamped');
  assert.deepEqual(shared.fetched.map((f) => f.url), SHARED_FETCHES);
  assert.equal(said(await render(block, { ...SHARED_APP, metaDescription: '   ' })).desc, null, 'an empty one draws no line');

  // Text, never markup.
  const markup = await render(block, {
    host: 'app.example.com',
    appHost: { slug: 'bread-bot-3e3f5c', name: '<b>Bread</b>', description: '<img src=x onerror=alert(1)>' },
  });
  assert.deepEqual([said(markup).name, said(markup).desc], ['<b>Bread</b>', '<img src=x onerror=alert(1)>']);
  assert.equal(pageFoot(markup).all.some((el) => el.tagName === 'B'), false);
  assert.equal(pageFoot(markup).all.filter((el) => el.tagName === 'IMG').length, 1, 'only the H');
  const odd = await render(block, { host: 'app.example.com', appHost: { slug: 'bread-bot-3e3f5c', name: 7, description: { a: 1 } } });
  assert.deepEqual(said(odd), { order: ['name', 'line', 'acts', 'links'], name: 'Bread Bot', desc: null }, 'anything but text is ignored');
});

test('"Suggest an improvement" carries the page the person is on when they follow it', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, pathname: '/classes' });
  const improve = pageFoot(r).all.find((el) => el.textContent === 'Suggest an improvement');
  assert.equal(improve.href,
    `https://app.onhomeroom.com/?do=suggest&path=${encodeURIComponent('/classes')}#app/bread-bot-3e3f5c`);
  // The app moves to another page without a load; the link follows on the tap.
  r.location.pathname = '/teachers';
  improve.click();
  assert.equal(improve.href, `https://app.onhomeroom.com/?do=suggest&path=${encodeURIComponent('/teachers')}#app/bread-bot-3e3f5c`);
});

// "Suggest an improvement" (18 Dec 2026): a text box in the footer for a
// visitor with no account. What they write is the one thing this page sends.

function suggestion(r) {
  const { all } = pageFoot(r);
  const form = all.find((el) => el.className === 'sg');
  const said = all.find((el) => el.className === 'said');
  return {
    improve: all.find((el) => el.textContent === 'Suggest an improvement'),
    form,
    label: form.children.find((el) => el.tagName === 'LABEL'),
    text: form.children.find((el) => el.tagName === 'TEXTAREA'),
    trap: form.children.find((el) => el.className === 'hp'),
    err: form.children.find((el) => el.className === 'err'),
    send: all.find((el) => el.tagName === 'BUTTON' && el.className === 'go'),
    cancel: all.find((el) => el.tagName === 'BUTTON' && el.className !== 'go'),
    said,
    saidWords: said.children[0],
    link: said.children[1],
    submit: () => form.listeners.submit[0]({ preventDefault() {} }),
    calls: () => r.fetched.filter((f) => String(f.url).endsWith('/suggestions')),
  };
}
const SUGGEST_API = 'https://app.onhomeroom.com/api/public/apps/bread-bot-3e3f5c/suggestions';
const SUGGEST_LINK = 'https://app.onhomeroom.com/?do=suggest#app/bread-bot-3e3f5c';

test('"Suggest an improvement" opens a box in the footer and asks whether this project takes one', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, suggest: { open: true } });
  const s = suggestion(r);
  assert.equal(s.calls().length, 0, 'nothing is asked until somebody opens it');
  assert.equal(s.improve.getAttribute('aria-expanded'), 'false');
  let prevented = 0;
  s.improve.listeners.click[0]({ preventDefault() { prevented += 1; } });
  assert.equal(prevented, 1, 'the link does not navigate');
  assert.equal(s.form.hidden, false);
  assert.equal(s.improve.getAttribute('aria-expanded'), 'true');
  assert.equal(s.label.textContent, 'What would make Bread Bot better?');
  assert.equal(s.label.getAttribute('for'), s.text.id);
  assert.equal(s.send.disabled, true, 'not until the platform says it takes one');
  assert.deepEqual(s.calls().map((f) => [f.url, f.init.method, f.init.credentials, f.init.referrerPolicy]),
    [[SUGGEST_API, 'GET', 'omit', 'no-referrer']], 'asked without a cookie or the page\u2019s address');
  await tick();
  assert.equal(s.send.disabled, false);
  // A field no person reaches.
  assert.equal(s.trap.tabIndex, -1);
  assert.equal(s.trap.getAttribute('aria-hidden'), 'true');
  // Cancel closes it; opening again asks nothing more.
  s.cancel.click();
  assert.equal(s.form.hidden, true);
  assert.equal(s.improve.getAttribute('aria-expanded'), 'false');
  s.improve.click();
  assert.equal(s.form.hidden, false);
  assert.equal(s.calls().length, 1);
});

test('a suggestion is sent as nobody, and the footer then offers the request\u2019s page to follow', async () => {
  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP,
    suggest: { open: true, post: { status: 201, body: { ok: true, number: 12, path: '/#app/bread-bot-3e3f5c/dev/issues/12', error: '<b>x</b>' } } },
  });
  const s = suggestion(r);
  s.improve.click();
  await tick();
  s.text.value = '  Let me save a loaf as a favourite.  ';
  s.submit();
  assert.equal(s.send.disabled, true, 'one at a time');
  const post = s.calls()[1];
  assert.deepEqual([post.url, post.init.method, post.init.credentials, post.init.referrerPolicy, JSON.stringify(post.init.headers)],
    [SUGGEST_API, 'POST', 'omit', 'no-referrer', '{"Content-Type":"application/json"}']);
  assert.deepEqual(JSON.parse(post.init.body), { text: 'Let me save a loaf as a favourite.', website: '' });
  await tick();
  await tick();
  assert.equal(s.form.hidden, true);
  assert.equal(s.said.hidden, false);
  assert.equal(s.saidWords.textContent.trim(), 'Thanks. Your suggestion is with the people who build it.');
  assert.deepEqual([s.link.textContent, s.link.href, s.link.target, s.link.rel],
    ['Sign in to follow it and hear when it is built', 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c/dev/issues/12', '_blank', 'noopener']);
  assert.equal(s.text.value, '', 'what they wrote is not kept on the page');
  assert.equal(pageFoot(r).all.some((el) => /<b>/.test(el.textContent)), false, 'nothing the platform answers is drawn');

  // A path that is not this project's own request is not followed.
  for (const path of ['/#app/other-app/dev/issues/12', '//evil.example/x', 'https://evil.example/', '/#app/bread-bot-3e3f5c/dev/issues/12/../../x', 7]) {
    const odd = await render(platformLinkBlock(versioned), { ...SHARED_APP, suggest: { open: true, post: { status: 201, body: { path } } } });
    const o = suggestion(odd);
    o.improve.click();
    await tick();
    o.text.value = 'Let me save a loaf as a favourite.';
    o.submit();
    await tick();
    await tick();
    assert.equal(o.link.href, 'https://app.onhomeroom.com/app/bread-bot-3e3f5c/dev/hub', `${path}: the project\u2019s page instead`);
  }
});

test('a suggestion that cannot be taken says why in fixed words and keeps what was written', async () => {
  const block = platformLinkBlock(versioned);
  // Too short: nothing is sent.
  const short = await render(block, { ...SHARED_APP, suggest: { open: true } });
  const a = suggestion(short);
  a.improve.click();
  await tick();
  a.text.value = 'more';
  a.submit();
  assert.equal(a.calls().length, 1, 'only the question');
  assert.deepEqual([a.err.hidden, a.err.textContent], [false, 'Say a little more, so it can be understood.']);
  assert.equal(a.err.getAttribute('role'), 'alert');

  for (const [post, words] of [
    [{ status: 400, body: { code: 'links', error: 'server words' } }, 'Links can\u2019t be sent from here. Describe it in words.'.replace('\u2019', "'")],
    [{ status: 429, body: { code: 'full', error: 'server words' } }, 'This project has enough suggestions waiting for now. Try again another day.'],
    [{ status: 429, body: { error: 'Too many suggestions from this address. Try again later.' } }, 'Too many suggestions from here for now. Try again later.'],
  ]) {
    const r = await render(block, { ...SHARED_APP, suggest: { open: true, post } });
    const s = suggestion(r);
    s.improve.click();
    await tick();
    s.text.value = 'Let me save a loaf as a favourite.';
    s.submit();
    await tick();
    await tick();
    assert.deepEqual([s.form.hidden, s.err.hidden, s.err.textContent], [false, false, words]);
    assert.equal(s.text.value, 'Let me save a loaf as a favourite.', 'their words stay');
    assert.equal(s.send.disabled, false, 'and can be sent again');
    assert.equal(s.said.hidden, true);
  }
});

test('where the box cannot be used, one link to the same thing in Homeroom takes its place', async () => {
  const block = platformLinkBlock(versioned);
  // A private project, an older platform (404), a refused question.
  for (const suggest of [{ open: false }, undefined, { open: 500 }]) {
    const r = await render(block, { ...SHARED_APP, suggest });
    const s = suggestion(r);
    s.improve.click();
    await tick();
    await tick();
    assert.equal(s.form.hidden, true);
    assert.equal(s.saidWords.textContent.trim(), 'Suggestions for this app are made in Homeroom.');
    assert.deepEqual([s.link.textContent, s.link.href, s.link.rel], ['Suggest it in Homeroom', SUGGEST_LINK, 'noopener noreferrer']);
    // From then on the footer's own link is a link again.
    let prevented = 0;
    s.improve.listeners.click[0]({ preventDefault() { prevented += 1; } });
    assert.deepEqual([prevented, s.form.hidden, s.calls().length], [0, true, 1]);
  }
  // Sent, but it never arrived, or the platform could not take it just
  // then: the box stays with their words in it, to send again.
  for (const post of ['offline', { status: 503, body: { code: 'unavailable' } }, { status: 500, body: null }]) {
    const r = await render(block, { ...SHARED_APP, pathname: '/loaves', suggest: { open: true, post } });
    const s = suggestion(r);
    s.improve.click();
    await tick();
    s.text.value = 'Let me save a loaf as a favourite.';
    s.submit();
    await tick();
    await tick();
    assert.deepEqual([s.form.hidden, s.said.hidden, s.text.value], [false, true, 'Let me save a loaf as a favourite.']);
    assert.deepEqual([s.err.hidden, s.err.textContent], [false, 'That couldn\u2019t be sent just now. Try again in a moment.'.replace('\u2019', "'")]);
    assert.deepEqual([s.send.disabled, s.send.textContent, s.cancel.disabled], [false, 'Send', false]);
  }
  // The project no longer takes them from this page.
  for (const post of [{ status: 404, body: { code: 'not_found' } }, { status: 403, body: { code: 'elsewhere' } }]) {
    const r = await render(block, { ...SHARED_APP, pathname: '/loaves', suggest: { open: true, post } });
    const s = suggestion(r);
    s.improve.click();
    await tick();
    s.text.value = 'Let me save a loaf as a favourite.';
    s.submit();
    await tick();
    await tick();
    assert.equal(s.saidWords.textContent.trim(), 'That couldn\u2019t be sent from here.'.replace('\u2019', "'"));
    assert.equal(s.link.href, `https://app.onhomeroom.com/?do=suggest&path=${encodeURIComponent('/loaves')}#app/bread-bot-3e3f5c`);
  }
});

test('a new-tab click on "Suggest an improvement" follows the link and opens no box', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, suggest: { open: true } });
  const s = suggestion(r);
  for (const event of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
    let prevented = 0;
    s.improve.listeners.click[0]({ ...event, preventDefault() { prevented += 1; } });
    assert.deepEqual([prevented, s.form.hidden], [0, true]);
  }
  assert.equal(s.calls().length, 0);
});

test('the suggestion box follows the page\u2019s name, and Escape closes it', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, suggest: { open: true } });
  const s = suggestion(r);
  s.improve.click();
  s.form.listeners.keydown[0]({ key: 'a' });
  assert.equal(s.form.hidden, false);
  s.form.listeners.keydown[0]({ key: 'Escape' });
  assert.equal(s.form.hidden, true);
});

test('the page footer keeps its words when the H cannot load', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const { all, host } = pageFoot(r);
  const img = all.find((el) => el.tagName === 'IMG');
  img.onerror();
  const after = pageFoot(r);
  assert.ok(after.host === host && host.parentNode === r.body, 'the footer stays');
  assert.equal(after.all.some((el) => el.tagName === 'IMG'), false, 'no torn-image box');
  assert.deepEqual(after.all.find((el) => el.className === 'line').children.map((el) => el.textContent),
    BUILT_ON_HOMEROOM.slice(1));
});

test('the page footer is drawn where the button is, and nowhere else', async () => {
  const block = platformLinkBlock(versioned);
  for (const opts of [{ inIframe: true }, { hasNativeChannel: true }, { platformShell: true },
    { legacyUsernodeGlobal: true }, { noShadow: true }, { config: 404 },
    { host: 'bread-bot-3e3f5c--s12.onhomeroom.com' }]) {
    const r = await render(block, { ...SHARED_APP, ...opts });
    assert.equal(pageFoot(r).host, null, JSON.stringify(opts));
  }
  const custom = await render(block, {
    host: 'bread.example.org', appHost: { slug: 'bread-bot-3e3f5c' },
  });
  assert.ok(pageFoot(custom).host, 'an app at its custom domain gets it too');
});

test('the page footer takes the app’s own ground, light or dark, not the phone’s setting', async () => {
  const block = platformLinkBlock(versioned);
  const cls = async (ground) => pageFoot(await render(block, { ...SHARED_APP, ground })).box.className;
  assert.equal(await cls(null), 'pf', 'no background read: the browser’s white');
  assert.equal(await cls('rgb(255, 247, 237)'), 'pf', 'a cream app');
  assert.equal(await cls('rgb(17, 24, 39)'), 'pf dark', 'a dark app');
  assert.equal(await cls('rgba(17, 24, 39, 0.2)'), 'pf', 'a see-through body says nothing');
});

test('the page footer is drawn once, however often the block runs', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, runs: 2 });
  assert.equal(r.body.children.filter((el) => el.id === '__un-homeroom-foot').length, 1);
});

test('the page footer leaves room under it for a bar the app pins to the bottom', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [{ top: 788, bottom: 844 }] });
  assert.equal(pageFoot(r).box.style.getPropertyValue('--un-lift'), '56px', 'the bar’s height');
  assert.match(platformLinkBlock(versioned), /calc\(20px \+ env\(safe-area-inset-bottom,0px\) \+ var\(--un-lift,0px\)\)/,
    'its bottom padding adds the lift');
});

// ── The two site switches on a custom domain (#7876) ─────────────────────

test('a custom domain shows the companion and footer according to its two switches', async () => {
  const block = platformLinkBlock(versioned);
  const drawn = async (appHost, file = block) => {
    const r = await render(file, { host: 'app.example.com', appHost });
    return { button: !!r.host, footer: !!pageFoot(r).host };
  };
  const SLUG = 'bread-bot-3e3f5c';
  assert.deepEqual(await drawn({ slug: SLUG, show_companion: true, show_footer: true }),
    { button: true, footer: true });
  assert.deepEqual(await drawn({ slug: SLUG, show_companion: false, show_footer: true }),
    { button: false, footer: true }, 'companion off leaves only the footer');
  assert.deepEqual(await drawn({ slug: SLUG, show_companion: true, show_footer: false }),
    { button: true, footer: false }, 'footer off leaves only the button');
  assert.deepEqual(await drawn({ slug: SLUG, show_companion: false, show_footer: false }),
    { button: false, footer: false }, 'both off draws neither');
  assert.deepEqual(await drawn({ slug: SLUG }),
    { button: true, footer: true }, 'an older server that omits the fields keeps both');
  assert.deepEqual(await drawn({ slug: SLUG, show_companion: false, show_footer: false },
    platformLinkBlock(unversioned)), { button: false, footer: false }, 'the legacy flat copy behaves the same');
});

test('a footer-only custom domain stays clear of a bottom bar without throwing', async () => {
  const r = await render(platformLinkBlock(versioned), {
    host: 'app.example.com',
    appHost: { slug: 'bread-bot-3e3f5c', show_companion: false, show_footer: true },
    bars: [{ top: 788, bottom: 844 }],
  });
  assert.equal(r.host, null, 'no companion');
  const foot = pageFoot(r);
  assert.ok(foot.host, 'the footer is drawn');
  assert.equal(foot.box.style.getPropertyValue('--un-lift'), '56px', 'and still leaves room for the bar');
});

test('an apps-domain host ignores the site switches and draws both', async () => {
  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP,
    appHost: { slug: 'bread-bot-3e3f5c', show_companion: false, show_footer: false },
  });
  assert.ok(r.host, 'the companion is drawn');
  assert.ok(pageFoot(r).host, 'the footer is drawn');
  assert.ok(!r.fetched.some((f) => String(f.url).includes('/api/public/app-host')), 'app-host was never asked');
});

test('the two bridge copies stay byte-identical', () => {
  assert.equal(fs.readFileSync(versioned, 'utf8'), fs.readFileSync(unversioned, 'utf8'));
});

// ---------------------------------------------------------------------------
// The document it reads, and the asset itself.

test('both servers answer platform.json from deployment settings', () => {
  const cfg = require('../src/shared/app-host-config');
  assert.equal(cfg.CONFIG_PATH, '/usernode-bridge/v1/platform.json');
  assert.deepEqual(cfg.appHostConfig({
    platformDomain: 'app.onhomeroom.com', appsDomain: 'onhomeroom.com', marketingBaseUrl: 'https://onhomeroom.com/',
  }), {
    version: 1,
    platform_origin: 'https://app.onhomeroom.com',
    apps_domain: 'onhomeroom.com',
    site_url: 'https://onhomeroom.com',
    privacy_url: 'https://onhomeroom.com/legal/privacy-notice',
  });
  assert.equal(cfg.appHostConfig({ platformDomain: 'example.org', marketingBaseUrl: 'https://site.example.org/' }).privacy_url,
    'https://site.example.org/legal/privacy-notice', 'the notice follows MARKETING_BASE_URL');
  // Single-domain: apps sit under the platform's own domain.
  assert.equal(cfg.appHostConfig({ platformDomain: 'example.org' }).apps_domain, 'example.org');
  // A dev box (or a missing setting) yields no document at all.
  assert.equal(cfg.appHostConfig({ platformDomain: 'localhost:3000' }), null);
  assert.equal(cfg.appHostConfig({}), null);
  assert.deepEqual(cfg.appHostConfigFromEnv({
    USERNODE_DOMAIN: 'app.onhomeroom.com', USERNODE_APPS_DOMAIN: 'onhomeroom.com', MARKETING_BASE_URL: '',
  }).apps_domain, 'onhomeroom.com');
  assert.equal(cfg.CONFIG_HEADERS['Access-Control-Allow-Origin'], '*');

  // The platform serves it; so does the Kubernetes asset server, from the
  // env its Deployment is given.
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /app\.get\('\/usernode-bridge\/v1\/platform\.json',/);
  const assets = fs.readFileSync(path.join(root, 'scripts', 'serve-platform-assets.js'), 'utf8');
  assert.match(assets, /pathname === appHostConfig\.CONFIG_PATH/);
  const k8s = require('../src/services/kubernetes');
  const env = k8s._platformAssetEnvForTest({
    marketingBaseUrl: 'https://onhomeroom.com',
    kubernetes: { platformDomain: 'app.onhomeroom.com', appDomain: 'onhomeroom.com' },
  });
  assert.deepEqual(env, [
    { name: 'USERNODE_DOMAIN', value: 'app.onhomeroom.com' },
    { name: 'USERNODE_APPS_DOMAIN', value: 'onhomeroom.com' },
    { name: 'MARKETING_BASE_URL', value: 'https://onhomeroom.com' },
    // How the shared files are cached (src/services/offline-cache.js): the
    // one other fact the asset server is given, never configuration.
    { name: 'APP_OFFLINE_CACHE', value: process.env.APP_OFFLINE_CACHE === 'on' ? 'on' : 'off' },
  ]);
});

test('the asset server answers platform.json and still nothing else outside the prefixes', async () => {
  const http = require('node:http');
  const saved = { ...process.env };
  process.env.USERNODE_DOMAIN = 'app.onhomeroom.com';
  process.env.USERNODE_APPS_DOMAIN = 'onhomeroom.com';
  process.env.MARKETING_BASE_URL = 'https://onhomeroom.com';
  const { server } = require('../scripts/serve-platform-assets.js');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
  try {
    const ok = await get('/usernode-bridge/v1/platform.json');
    assert.equal(ok.status, 200);
    assert.match(ok.headers['content-type'], /application\/json/);
    assert.equal(ok.headers['access-control-allow-origin'], '*');
    assert.equal(JSON.parse(ok.body).platform_origin, 'https://app.onhomeroom.com');
    assert.equal((await get('/platform.json')).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const k of ['USERNODE_DOMAIN', 'USERNODE_APPS_DOMAIN', 'MARKETING_BASE_URL']) {
      if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
    }
  }
});

test('the button draws the H the platform’s own header draws', () => {
  const served = '/usernode-bridge/v1/homeroom-mark.png';
  const copy = fs.readFileSync(path.join(root, 'public', served));
  assert.ok(copy.equals(fs.readFileSync(path.join(root, 'public', 'brand', 'homeroom-mark.png'))), 'the same file');
  assert.ok(require('../scripts/serve-platform-assets.js').resolveAsset(served), 'the Kubernetes asset sidecar resolves it');
});

// mark.svg is what bridges loaded before the H still ask for.
test('the mark is served under a centrally hosted prefix, as a real SVG', () => {
  const svg = fs.readFileSync(markFile, 'utf8');
  assert.match(svg, /^<svg /, 'an SVG document');
  assert.match(svg, /viewBox="0 0 32 32"/);
  const assets = require('../scripts/serve-platform-assets.js');
  assert.ok(assets.resolveAsset('/usernode-bridge/v1/mark.svg'),
    'the Kubernetes asset sidecar resolves it');
  assert.equal(assets.isAssetPath('/usernode-bridge/v1/mark.svg'), true);
});

test('the mark’s star is the logotype’s star, character for character', () => {
  // public/brand/README.md makes wordmark.tsx the logotype's source of truth.
  const paths = [...fs.readFileSync(wordmark, 'utf8')
    .matchAll(/^ {2}'(M[^']+)',$/gm)].map((m) => m[1]);
  assert.equal(paths.length, 8, 'the logotype is eight subpaths');
  const svg = fs.readFileSync(markFile, 'utf8');
  assert.ok(svg.includes(`d="${paths[7]}"`),
    'the mark draws the logotype’s eighth subpath, unmodified');
});
