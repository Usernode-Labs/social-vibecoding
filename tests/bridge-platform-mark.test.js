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
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i !== -1) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn({ target: this }); },
    focus() { this.focused = true; },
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
// --un-y, and at its inline left while a drag is under way.
function layOut({ window, document, body, bars }) {
  const nodes = bars.map((b) => ({
    id: '', nodeType: 1, parentElement: body, position: b.position || 'fixed',
    getBoundingClientRect: () => ({ left: 0, right: 390, ...b, height: b.bottom - b.top }),
  }));
  const create = document.createElement;
  document.createElement = (tag) => {
    const el = create(tag);
    const props = {};
    el.style = { setProperty: (k, v) => { props[k] = v; }, getPropertyValue: (k) => props[k] || '' };
    el.getBoundingClientRect = () => {
      const top = /\bmoved\b/.test(el.className)
        ? parseFloat(props['--un-y'])
        : 12 + (parseFloat(props['--un-drop']) || 0);
      const left = el.style.left ? parseFloat(el.style.left) : 342;
      return { left, right: left + 36, top, bottom: top + 36, height: 36 };
    };
    return el;
  };
  window.innerHeight = 844;
  window.innerWidth = 390;
  window.addEventListener = () => {};
  window.getComputedStyle = (node) => ({ position: node.position || 'static' });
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
  userActivation,
  now,
  pathname = '/',
  search = '',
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
    getElementById(id) {
      return [...descendants(head), ...descendants(body)]
        .find((el) => el.id === id) || null;
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
  };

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
    if (typeof config === 'number') return Promise.resolve({ ok: false, status: config, json: async () => ({}) });
    return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(config)) });
  };

  const hostname = host.replace(/:\d+$/, '');
  const window = {
    document,
    location: { host, hostname, href: `${origin}${pathname}${search}`, pathname, search },
    URL, fetch,
  };
  if (platformShell) window.__usernodePlatformShell = true;
  if (legacyUsernodeGlobal) window.Usernode = {};
  if (userActivation !== undefined) {
    window.navigator = { userActivation: { isActive: !!userActivation } };
  }
  window.window = window;

  if (bars) layOut({ window, document, body, bars });
  // `ground`: the app's body background, as getComputedStyle reports it.
  if (ground) {
    const prev = window.getComputedStyle;
    window.getComputedStyle = (node) => ({ ...(prev ? prev(node) : {}), backgroundColor: node === body ? ground : 'rgba(0, 0, 0, 0)' });
  }

  const sandbox = {
    window, document, location: window.location, URL, console, Promise,
    setTimeout: () => 0,
    Date: now ? { now } : Date,
  };
  if (window.navigator) sandbox.navigator = window.navigator;
  vm.createContext(sandbox);
  for (let i = 0; i < runs; i += 1) {
    vm.runInContext(
      `(function (_inIframe, _hasNativeChannel) {\nvar _needsHomeroom = null;\n${block}\n`
      + `;globalThis.__needsHomeroom = function () { return _needsHomeroom; };\n`
      + `})(${inIframe}, ${hasNativeChannel});`,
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
  const panel = all.find((el) => /^panel\b/.test(el.className)) || null;
  const need = all.find((el) => /^panel need\b/.test(el.className)) || null;
  const rows = panel ? descendants(panel).filter((el) => el.className === 'row') : [];
  const foot = byClass('foot');
  const footLinks = foot ? foot.children.filter((el) => el.tagName === 'A') : [];
  return {
    host: hostEl, shadow, all, byClass, rows, foot, footLinks, body, head, document, listeners, fetched,
    fab: byClass('fab'), panel, need, bar: byClass('bar'),
    grip: byClass('grip'), dock: all.find((el) => /^dock\b/.test(el.className)) || null,
    needsHomeroom: () => sandbox.__needsHomeroom(),
  };
}

const SHARED_APP = { host: 'bread-bot-3e3f5c.onhomeroom.com' };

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

    // The config is read from this origin, with no credentials.
    assert.equal(r.fetched.length, 1);
    assert.equal(r.fetched[0].url, '/usernode-bridge/v1/platform.json');
    assert.equal(r.fetched[0].init.credentials, 'omit');
  });
}

test('the panel: the app’s name, one line about Homeroom, two rows and the footer', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  assert.equal(r.panel.hidden, true, 'closed until asked for');

  r.fab.click();
  assert.equal(r.panel.hidden, false, 'the button opens it');
  assert.equal(r.fab.getAttribute('aria-expanded'), 'true');
  assert.equal(r.byClass('name').textContent, 'Bread Bot', 'the app’s name');
  assert.equal(r.byClass('about').textContent, 'A Homeroom app, built and voted on by its community.');

  assert.equal(r.rows.length, 2);
  const [open, toggle] = r.rows;
  assert.equal(open.tagName, 'A');
  assert.equal(open.textContent, 'Open in Homeroom');
  assert.equal(open.href, 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c',
    'the app inside the platform, on the PLATFORM host');
  assert.equal(toggle.tagName, 'BUTTON');
  assert.equal(toggle.textContent, 'Show the Homeroom header');

  r.fab.click();
  assert.equal(r.panel.hidden, true, 'the button closes it again');
});

// #5116: "Built on Homeroom · Privacy · Report", so a person using the app at
// its own address can find the notice and report the app.
test('the footer: Built on Homeroom · Privacy · Report, each in a new tab', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  assert.equal(r.foot.parentNode, r.panel, 'the footer is the panel’s last line');
  assert.equal(r.panel.children[r.panel.children.length - 1], r.foot);
  assert.equal(r.foot.getAttribute('role'), 'navigation');
  assert.equal(r.foot.getAttribute('aria-label'), 'Built on Homeroom');
  assert.deepEqual(r.foot.children.map((el) => el.textContent),
    ['Built on Homeroom', '·', 'Privacy', '·', 'Report']);
  for (const dot of r.foot.children.filter((el) => el.tagName === 'SPAN')) {
    assert.equal(dot.getAttribute('aria-hidden'), 'true', 'the separators are not read out');
  }
  const [built, privacy, report] = r.footLinks;
  assert.equal(built.href, 'https://onhomeroom.com/', 'the site’s front door');
  assert.equal(privacy.href, 'https://onhomeroom.com/legal/privacy-notice', 'Homeroom’s privacy notice');
  assert.equal(report.href, 'https://app.onhomeroom.com/?report=app#app/bread-bot-3e3f5c',
    'the platform’s report dialog for THIS app');
  for (const a of r.footLinks) {
    assert.equal(a.target, '_blank', `${a.textContent}: the app stays where it was`);
    assert.equal(a.rel, 'noopener');
  }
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
  assert.deepEqual(none.footLinks.map((a) => a.textContent), ['Built on Homeroom', 'Report'],
    'no https notice to name: the link is left out, not pointed anywhere');
  assert.deepEqual(none.foot.children.map((el) => el.textContent), ['Built on Homeroom', '·', 'Report']);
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
  const toggle = r.rows[1];
  assert.equal(r.bar.hidden, true);

  r.fab.click();
  toggle.click();
  assert.equal(r.bar.hidden, false, 'the bar shows');
  assert.equal(r.panel.hidden, true, 'the panel gets out of the way');
  assert.equal(r.byClass('brand').textContent, 'Homeroom');
  assert.equal(r.byClass('title').textContent, 'Bread Bot');
  assert.equal(toggle.textContent, 'Hide the Homeroom header');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');

  toggle.click();
  assert.equal(r.bar.hidden, true, 'the same row hides it');
  assert.equal(toggle.textContent, 'Show the Homeroom header');

  toggle.click();
  r.byClass('close').click();
  assert.equal(r.bar.hidden, true, 'and so does the bar’s own close');
});

test('Escape and a tap outside close the panel; a tap inside does not', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  r.fab.click();
  for (const fn of r.listeners.click || []) fn({ composedPath: () => [r.byClass('about'), r.panel, r.shadow, r.host, r.body] });
  assert.equal(r.panel.hidden, false, 'inside the button’s tree: stays open');
  for (const fn of r.listeners.click || []) fn({ composedPath: () => [r.body] });
  assert.equal(r.panel.hidden, true, 'outside: closes');

  r.fab.click();
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(r.panel.hidden, true, 'Escape closes');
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
  assert.equal(await drop([{ top: 0, bottom: 56, left: 0, right: 200 }]), 0, 'a bar that stops short of the corner');
  assert.equal(await drop([{ top: 0, bottom: 844 }]), 0, 'a full-screen layer is not a bar');
  assert.equal(await drop([{ top: 0, bottom: 56, position: 'static' }]), 0, 'the page’s own content');
  assert.ok(await drop([header, { top: 56, bottom: 260 }, { top: 260, bottom: 470 }]) <= 422, 'never past the middle');
  const css = platformLinkBlock(versioned);
  assert.match(css, /\.dock\{position:fixed;top:calc\(12px \+ env\(safe-area-inset-top,0px\) \+ var\(--un-drop,0px\)\);right:calc\(12px/,
    'the corner is the top right');
});

test('the grip and the H drag the button; it snaps to the nearer side and a drag never opens the panel', async () => {
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, bars: [] });
  assert.equal(r.grip.tagName, 'BUTTON');
  assert.equal(r.grip.getAttribute('aria-label'), 'Move the Homeroom button');
  assert.deepEqual(r.dock.children, [r.grip, r.fab], 'the grip sits beside the H');
  const fire = (node, type, e) => { for (const fn of node.listeners[type] || []) fn({ button: 0, pointerId: 1, target: node, preventDefault() {}, ...e }); };

  // From the corner (342, 12) down and to the left half.
  fire(r.grip, 'pointerdown', { clientX: 350, clientY: 20 });
  fire(r.grip, 'pointermove', { clientX: 120, clientY: 420 });
  fire(r.grip, 'pointerup', { clientX: 120, clientY: 420 });
  assert.match(r.dock.className, /\bmoved\b/);
  assert.match(r.dock.className, /\bleft\b/, 'snapped to the left side');
  assert.equal(r.dock.style.getPropertyValue('--un-y'), '412px');
  assert.equal(r.dock.style.left, '', 'the side comes from the class once released');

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
  r.fab.click();
  assert.equal(r.panel.hidden, false, 'a tap opens it');
  assert.equal(r.panel.style.bottom, `${844 - r.dock.getBoundingClientRect().top + 8}px`, 'in the bottom half it opens above the button');

  // Arrow keys move it, and it never leaves the screen.
  for (let i = 0; i < 60; i += 1) fire(r.grip, 'keydown', { key: 'ArrowDown' });
  assert.equal(r.dock.style.getPropertyValue('--un-y'), `${844 - 36 - 12}px`);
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
  assert.equal(r.rows[0].href, 'https://social-vibecoding.usernodelabs.org/#app/bread-bot');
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
    assert.equal(r.rows[0].href, 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c');
    assert.deepEqual(r.footLinks.map((a) => a.href), [
      'https://onhomeroom.com/',
      'https://onhomeroom.com/legal/privacy-notice',
      'https://app.onhomeroom.com/?report=app#app/bread-bot-3e3f5c',
    ]);
    assert.equal(r.fetched.length, 1, 'never asked about as a custom domain');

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
  assert.equal(r.rows[0].href, 'https://app.onhomeroom.com/#app/bread-bot-3e3f5c', 'Open in Homeroom opens THAT app');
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
// The page footer (17 Dec 2026): the page ends with the H, one line about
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

test('the page footer: the H, "Built and voted on by its community on Homeroom", Privacy and Report', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const { all } = pageFoot(r);
  const img = all.find((el) => el.tagName === 'IMG');
  assert.equal(img.src, '/usernode-bridge/v1/homeroom-mark.png', 'the same H as the button');
  assert.equal(img.alt, '', 'decorative: the words say it');
  const line = all.find((el) => el.className === 'line');
  assert.deepEqual(line.children.map((el) => el.textContent),
    ['', 'Built and voted on by its community on ', 'Homeroom']);
  const links = all.filter((el) => el.tagName === 'A');
  assert.deepEqual(links.map((a) => [a.textContent, a.href]), [
    ['Homeroom', 'https://onhomeroom.com/'],
    ['Privacy', 'https://onhomeroom.com/legal/privacy-notice'],
    ['Report', 'https://app.onhomeroom.com/?report=app#app/bread-bot-3e3f5c'],
  ]);
  for (const a of links) {
    assert.equal(a.target, '_blank', `${a.textContent}: the app stays where it was`);
    assert.equal(a.rel, 'noopener');
  }
  const dot = all.find((el) => el.textContent === '·');
  assert.equal(dot.getAttribute('aria-hidden'), 'true');
});

test('the page footer keeps its words when the H cannot load', async () => {
  const r = await render(platformLinkBlock(versioned), SHARED_APP);
  const { all, host } = pageFoot(r);
  const img = all.find((el) => el.tagName === 'IMG');
  img.onerror();
  const after = pageFoot(r);
  assert.ok(after.host === host && host.parentNode === r.body, 'the footer stays');
  assert.equal(after.all.some((el) => el.tagName === 'IMG'), false, 'no torn-image box');
  assert.ok(after.all.some((el) => el.textContent === 'Built and voted on by its community on '));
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
  assert.equal(r.fetched.length, 1, 'app-host was never asked');
});

// ── The "This needs Homeroom" sheet (#7883) ───────────────────────────────

const NEED_SLUG = 'bread-bot-3e3f5c';
const NEED_LINES = {
  ai: 'This app asked to use AI. You agree to that in Homeroom, where your account is.',
  files: 'This app asked to use files. They are kept with your Homeroom account.',
  people: 'This app asked to find people on Homeroom. That works in Homeroom.',
  permission: 'This app asked for a permission. You give that in Homeroom.',
  report: 'Reporting a post is done in Homeroom, where moderators see it.',
};

function sheetOf(r) {
  const el = r.all.find((node) => node.className === 'panel need') || null;
  if (!el) return null;
  return {
    el,
    title: el.children.find((node) => node.className === 'name') || null,
    about: el.children.find((node) => node.className === 'about') || null,
    link: el.children.find((node) => node.tagName === 'A') || null,
    notNow: el.children.find((node) => node.tagName === 'BUTTON') || null,
  };
}

test('the needs-Homeroom sheet: no tap shows nothing; a tap opens it with the fixed line and link', async () => {
  const closed = await render(platformLinkBlock(versioned), { ...SHARED_APP, userActivation: false });
  closed.needsHomeroom()('ai');
  assert.equal(sheetOf(closed).el.hidden, true, 'no activation: no sheet');

  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP,
    userActivation: true,
    pathname: '/r/12',
    search: '?x=1',
  });
  r.fab.click();
  assert.equal(r.panel.hidden, false, 'the panel is open first');
  r.needsHomeroom()('ai');
  const s = sheetOf(r);
  assert.ok(s, 'the sheet is in the closed shadow root');
  assert.equal(s.el.hidden, false, 'shown on a tap');
  assert.equal(s.el.getAttribute('role'), 'dialog');
  assert.equal(s.el.getAttribute('aria-label'), 'This needs Homeroom');
  assert.equal(s.title.textContent, 'This needs Homeroom');
  assert.equal(s.about.textContent, NEED_LINES.ai);
  assert.equal(s.link.textContent, 'Continue in Homeroom');
  assert.equal(s.link.target, '_blank');
  assert.equal(s.link.rel, 'noopener');
  assert.equal(s.link.href,
    `https://app.onhomeroom.com/app/${NEED_SLUG}/full?path=%2Fr%2F12%3Fx%3D1`,
    'continues the same page inside Homeroom');
  assert.equal(s.link.focused, true, 'focus moves to the link');
  assert.equal(s.notNow.textContent, 'Not now');
  assert.equal(r.panel.hidden, true, 'opening the sheet closes the panel');
});

test('the needs-Homeroom sheet has a fixed line for each kind', async () => {
  for (const [kind, line] of Object.entries(NEED_LINES)) {
    const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, userActivation: true });
    r.needsHomeroom()(kind);
    assert.equal(sheetOf(r).about.textContent, line, kind);
  }
});

test('without navigator.userActivation a click in the last second counts, and after it does not', async () => {
  let t = 10000;
  const r = await render(platformLinkBlock(versioned), { ...SHARED_APP, now: () => t });
  for (const fn of r.listeners.click || []) fn({ composedPath: () => [] });
  t += 500;
  r.needsHomeroom()('files');
  assert.equal(sheetOf(r).el.hidden, false, 'a click 0.5 s ago shows the sheet');

  let t2 = 10000;
  const stale = await render(platformLinkBlock(versioned), { ...SHARED_APP, now: () => t2 });
  for (const fn of stale.listeners.click || []) fn({ composedPath: () => [] });
  t2 += 1500;
  stale.needsHomeroom()('files');
  assert.equal(sheetOf(stale).el.hidden, true, 'a click 1.5 s ago does not');
});

test('one sheet at a time, and Not now keeps it away for a minute', async () => {
  let t = 50000;
  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, userActivation: true, now: () => t,
  });
  r.needsHomeroom()('ai');
  assert.equal(sheetOf(r).el.hidden, false);
  r.needsHomeroom()('files');
  assert.equal(sheetOf(r).about.textContent, NEED_LINES.ai, 'a second call does not replace the open sheet');
  assert.equal(r.all.filter((n) => n.className === 'panel need').length, 1, 'only one sheet exists');

  sheetOf(r).notNow.click();
  assert.equal(sheetOf(r).el.hidden, true, 'Not now closes it');
  t += 30000;
  r.needsHomeroom()('people');
  assert.equal(sheetOf(r).el.hidden, true, 'within a minute it stays away');
  t += 30001;
  r.needsHomeroom()('people');
  assert.equal(sheetOf(r).el.hidden, false, 'after a minute it can open again');
  assert.equal(sheetOf(r).about.textContent, NEED_LINES.people);

  // Escape and a tap outside also close it and set the same quiet period.
  for (const fn of r.listeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(sheetOf(r).el.hidden, true, 'Escape closes it');
  t += 1000;
  r.needsHomeroom()('permission');
  assert.equal(sheetOf(r).el.hidden, true, 'and it stays away');
  t += 60000;
  r.needsHomeroom()('permission');
  assert.equal(sheetOf(r).el.hidden, false);
  for (const fn of r.listeners.click || []) fn({ composedPath: () => [r.body] });
  assert.equal(sheetOf(r).el.hidden, true, 'a tap outside closes it');
});

test('the needs-Homeroom sheet never draws app-supplied text or an unknown kind', async () => {
  const r = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, userActivation: true, title: 'Secret App Title',
  });
  r.needsHomeroom()('not-a-kind');
  assert.equal(sheetOf(r).el.hidden, true, 'unknown kind draws nothing');
  r.needsHomeroom()('constructor');
  assert.equal(sheetOf(r).el.hidden, true, 'prototype keys are not kinds');
  r.needsHomeroom()('report');
  const texts = [sheetOf(r).title, sheetOf(r).about, sheetOf(r).link, sheetOf(r).notNow]
    .map((n) => n.textContent).join(' ');
  assert.doesNotMatch(texts, /Secret App Title/);
  assert.equal(sheetOf(r).about.textContent, NEED_LINES.report);
});

test('a refused path links to the app’s home inside Homeroom without a path', async () => {
  const quoted = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, userActivation: true, pathname: '/a"b', search: '',
  });
  quoted.needsHomeroom()('ai');
  assert.equal(sheetOf(quoted).link.href, `https://app.onhomeroom.com/app/${NEED_SLUG}/full`);

  const long = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, userActivation: true, pathname: `/${'a'.repeat(520)}`, search: '',
  });
  long.needsHomeroom()('ai');
  assert.equal(sheetOf(long).link.href, `https://app.onhomeroom.com/app/${NEED_SLUG}/full`);

  const root = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, userActivation: true, pathname: '/', search: '',
  });
  root.needsHomeroom()('ai');
  assert.equal(sheetOf(root).link.href, `https://app.onhomeroom.com/app/${NEED_SLUG}/full`);
});

test('no Homeroom button means no needs-Homeroom hook', async () => {
  const preview = await render(platformLinkBlock(versioned), {
    host: `${NEED_SLUG}--s12.onhomeroom.com`, userActivation: true,
  });
  assert.equal(preview.needsHomeroom(), null, 'a staging preview');

  const dev = await render(platformLinkBlock(versioned), {
    host: `${NEED_SLUG}.localhost`, userActivation: true,
  });
  assert.equal(dev.needsHomeroom(), null, 'a dev host');

  const noConfig = await render(platformLinkBlock(versioned), {
    ...SHARED_APP, config: 404, userActivation: true,
  });
  assert.equal(noConfig.needsHomeroom(), null, 'no platform config');

  const off = await render(platformLinkBlock(versioned), {
    host: 'app.example.com',
    appHost: { slug: NEED_SLUG, show_companion: false, show_footer: true },
    userActivation: true,
  });
  assert.equal(off.needsHomeroom(), null, 'a custom domain whose companion is turned off');
});

test('a custom domain’s sheet links to platform_origin and the answered slug', async () => {
  const r = await render(platformLinkBlock(versioned), {
    host: 'app.example.com',
    appHost: { slug: NEED_SLUG, show_companion: true },
    userActivation: true,
    pathname: '/play',
    search: '?a=1',
  });
  r.needsHomeroom()('people');
  assert.equal(sheetOf(r).link.href,
    `https://app.onhomeroom.com/app/${NEED_SLUG}/full?path=%2Fplay%3Fa%3D1`);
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
