// Eager app launch (#931).
//
// Tapping an app used to animate in an EMPTY #app-view and pop the app in
// afterwards: renderAppTab only built the iframe once AppView.open had
// resolved two SEQUENTIAL fetches (detail, then token), which is strictly
// longer than the 380ms zoom. The fix mounts the frame inside the
// transition's reveal callback, behind a cover showing the app's own icon
// and name, and cross-fades the cover out when the frame loads.
//
// That introduces three things worth pinning down, because each has a
// failure mode that is invisible in a screenshot:
//   1. The token mint must be single-flight with a short freshness window,
//      or the three call sites (prewarm, beginLaunch, open) mint three
//      tokens — and, worse, the eager iframe src stops matching the one
//      renderAppTab builds.
//   2. renderAppTab must ADOPT the already-loading frame exactly once. Not
//      adopting means two document loads (the pop-in is back, plus double
//      the app's boot cost); adopting more than once means a status flip or
//      a token refresh silently stops re-rendering.
//   3. Every async branch (load, error, the three ladder rungs, the
//      post-mint src assignment) must be inert once superseded, or a
//      launch the user has navigated away from paints over the screen they
//      actually landed on.
//
// app-view.js is a plain browser script (`const AppView = {…}`), so it goes
// into a vm context with a DOM stub whose innerHTML setter registers the
// ids it finds — same harness family as ensure-staging-preview.test.js.
//
// Run with: node --test tests/app-launch.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');

// ── Controllable clock ──────────────────────────────────────────────────
// Drives BOTH the ladder's setTimeouts and Date.now (the mint's freshness
// window), so a test can sit at t=0 for the mint cases and step through
// 500 / 2000 / 20000ms for the reveal cases without real waiting.
function makeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    get now() { return now; },
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, at: now + (Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    pending() { return timers.size; },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let pick = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!pick || t.at < pick.t.at)) pick = { id, t };
        }
        if (!pick) break;
        timers.delete(pick.id);
        now = pick.t.at;
        pick.t.fn();
      }
      now = target;
    },
  };
}

// ── DOM stub ────────────────────────────────────────────────────────────
// Elements are registered by scanning assigned HTML for id="…", so
// getElementById('app-iframe') / ('app-launch-cover') work after a mount,
// with the class list, dataset and src the markup declared.
function makeDom() {
  const els = new Map();

  const makeClassList = (initial) => {
    const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
    return {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      contains: (c) => set.has(c),
      toggle: (c, v) => (v === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (v ? set.add(c) : set.delete(c))),
    };
  };

  function mkEl(id, attrs = {}) {
    const el = {
      id,
      isConnected: true,
      tagName: (attrs.tagName || 'div').toUpperCase(),
      dataset: attrs.dataset || {},
      style: {},
      classList: makeClassList(attrs.class),
      onload: null,
      onerror: null,
      _src: attrs.src === undefined ? null : attrs.src,
      _attrs: { sandbox: attrs.sandbox === undefined ? null : attrs.sandbox },
      _text: '',
      _html: '',
      htmlWrites: 0,
      get src() { return el._src || ''; },
      set src(v) { el._src = String(v); },
      getAttribute(name) {
        if (name === 'src') return el._src;
        return Object.prototype.hasOwnProperty.call(el._attrs, name) ? el._attrs[name] : null;
      },
      setAttribute(name, value) { el._attrs[name] = String(value); },
      removeAttribute(name) { delete el._attrs[name]; },
      set textContent(v) { el._text = String(v); },
      get textContent() { return el._text; },
      set innerHTML(v) {
        el.htmlWrites += 1;
        el._html = String(v);
        register(String(v));
      },
      get innerHTML() { return el._html; },
      insertAdjacentHTML(_pos, html) {
        el._html += String(html);
        register(String(html));
      },
      appendChild() {},
      addEventListener() {},
      removeEventListener() {},
      remove() {
        el.isConnected = false;
        if (els.get(el.id) === el) els.delete(el.id);
      },
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
    };
    els.set(id, el);
    return el;
  }

  // Every tag carrying an id becomes a stub element; data-* attributes and
  // class/src come along so the launch code's reads see what it wrote.
  function register(html) {
    const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
    let m;
    while ((m = tagRe.exec(html)) !== null) {
      const [, tagName, attrs] = m;
      const idM = /\bid="([^"]+)"/.exec(attrs);
      if (!idM) continue;
      const dataset = {};
      const dataRe = /\bdata-([a-zA-Z-]+)="([^"]*)"/g;
      let d;
      while ((d = dataRe.exec(attrs)) !== null) {
        dataset[d[1].replace(/-([a-z])/g, (_x, c) => c.toUpperCase())] = d[2];
      }
      const classM = /\bclass="([^"]*)"/.exec(attrs);
      const srcM = /\bsrc="([^"]*)"/.exec(attrs);
      const sandboxM = /\bsandbox="([^"]*)"/.exec(attrs);
      mkEl(idM[1], {
        tagName,
        dataset,
        class: classM ? classM[1] : '',
        src: srcM ? srcM[1] : undefined,
        sandbox: sandboxM ? sandboxM[1] : undefined,
      });
    }
  }

  // The shell elements that exist in index.html before any launch.
  ['app-content', 'app-view', 'home-screen', 'back-btn', 'app-viewer',
    'app-viewer-frame'].forEach((id) => mkEl(id));

  return {
    els,
    mkEl,
    document: {
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
      addEventListener() {},
      createElement: (tag) => mkEl(`created-${tag}-${els.size}`, { tagName: tag }),
      head: { appendChild() {} },
      body: { appendChild() {} },
    },
  };
}

const RUNNING = {
  slug: 'notes',
  name: 'Notes',
  status: 'running',
  url: 'https://notes.apps.example',
  icon_emoji: '📝',
};

function makeAppView({ fetchImpl, apps = [RUNNING], offline = false, reduceMotion = false, globals = {} } = {}) {
  const clock = makeClock();
  const dom = makeDom();
  const fetches = [];
  class FakeDate extends Date {
    static now() { return clock.now; }
  }
  const sandbox = {
    console,
    relTime: () => 'now',
    Date: FakeDate,
    App: {
      user: { id: 1 },
      currentApp: null,
      // The visibility seam (#1078). app-view.js no longer writes
      // `.hidden` onto a screen root directly — it publishes through
      // App._setScreenVisible, which either forwards to the React store (for
      // a root React owns) or does this classList toggle. Nothing in
      // app-view.js is React-owned yet, so the stub is the legacy branch.
      REACT_SCREEN_IDS: [],
      _setScreenVisible(id, visible) {
        dom.document.getElementById(id)?.classList.toggle('hidden', !visible);
      },
      _isScreenVisible(id) {
        const el = dom.document.getElementById(id);
        return !!el && !el.classList.contains('hidden');
      },
    },
    Home: {
      _apps: apps,
      iconTileFor(app) {
        if (app.icon_url) return { kind: 'image', html: '<img>' };
        if (app.icon_emoji) return { kind: 'emoji', html: `<span>${app.icon_emoji}</span>` };
        return { kind: 'letter', html: String(app.name || '?').charAt(0).toUpperCase() };
      },
    },
    Offline: { isOffline: () => offline },
    document: dom.document,
    fetch: (url, opts) => {
      fetches.push(String(url));
      return fetchImpl(String(url), opts);
    },
    resolveDevHost: (u) => u,
    matchMedia: () => ({ matches: reduceMotion }),
    location: { origin: 'https://platform.example', search: '', hash: '' },
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    URLSearchParams,
    AbortController,
    alert: () => {},
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    ...globals,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  return { AppView, dom, clock, fetches, sandbox };
}

const okToken = (token = 'tok-1') => async (url) => {
  if (url.startsWith('/api/iframe-token')) {
    return { ok: true, json: async () => ({ token }) };
  }
  return { ok: true, json: async () => ({ app: { ...RUNNING } }) };
};

// A fetch whose token responses resolve only when the test says so.
function deferredToken() {
  const gates = [];
  const impl = (url) => {
    if (url.startsWith('/api/iframe-token')) {
      return new Promise((resolve) => {
        gates.push(() => resolve({ ok: true, json: async () => ({ token: 'tok-late' }) }));
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ app: { ...RUNNING } }) });
  };
  return { impl, release: () => gates.splice(0).forEach((g) => g()) };
}

const flush = () => new Promise((r) => setImmediate(r));

// ── 1. Single-flight, short-TTL mint ────────────────────────────────────

test('overlapping mints for one app share a single fetch', async () => {
  const { AppView, fetches } = makeAppView({ fetchImpl: okToken() });
  const [a, b] = await Promise.all([
    AppView._mintToken('notes'),
    AppView._mintToken('notes'),
  ]);
  assert.equal(a, 'tok-1');
  assert.equal(b, 'tok-1', 'the second caller joins the first mint');
  assert.equal(fetches.filter((u) => u.startsWith('/api/iframe-token')).length, 1);
});

test('a mint inside the freshness window makes no request at all', async () => {
  const { AppView, fetches, clock } = makeAppView({ fetchImpl: okToken() });
  await AppView._mintToken('notes');
  clock.advance(30_000);
  assert.equal(await AppView._mintToken('notes'), 'tok-1');
  assert.equal(fetches.length, 1, 'served from the freshness cache');
  assert.equal(AppView.hasFreshToken('notes'), true);

  // …and expires, so a launch minutes later still gets a live token.
  clock.advance(31_000);
  assert.equal(AppView.hasFreshToken('notes'), false);
  await AppView._mintToken('notes');
  assert.equal(fetches.length, 2, 're-mints once the window lapses');
});

test('a different app always mints its own app-scoped token', async () => {
  const { AppView, fetches } = makeAppView({ fetchImpl: okToken() });
  await AppView._mintToken('notes');
  await AppView._mintToken('other');
  assert.equal(fetches.length, 2);
  assert.equal(AppView.hasFreshToken('notes'), false, 'only the newest slug is cached');
  assert.equal(AppView.hasFreshToken('other'), true);
});

test('_mintToken never touches the held iframeToken (prewarm must not repoint it)', async () => {
  const { AppView } = makeAppView({ fetchImpl: okToken() });
  AppView.iframeToken = 'open-app-token';
  AppView.iframeTokenSlug = 'currently-open';
  await AppView._mintToken('some-app-being-hovered');
  assert.equal(AppView.iframeToken, 'open-app-token');
  assert.equal(AppView.iframeTokenSlug, 'currently-open',
    'hovering another app must not steal the open app’s token binding');
});

test('a failed mint clears both token fields and does not poison the next attempt', async () => {
  let ok = false;
  const { AppView, fetches } = makeAppView({
    fetchImpl: async (url) => (url.startsWith('/api/iframe-token')
      ? { ok, json: async () => ({ token: 'tok-2' }) }
      : { ok: true, json: async () => ({ app: { ...RUNNING } }) }),
  });
  AppView.iframeToken = 'stale';
  AppView.iframeTokenSlug = 'notes';
  await AppView.refreshToken('notes');
  assert.equal(AppView.iframeToken, null, 'a rejected mint drops the stale token');
  assert.equal(AppView.iframeTokenSlug, null);
  assert.equal(AppView.hasFreshToken('notes'), false, 'nothing cached on failure');

  ok = true;
  await AppView.refreshToken('notes');
  assert.equal(fetches.length, 2, 'the failure did not leave an in-flight entry behind');
  assert.equal(AppView.iframeToken, 'tok-2');
  assert.equal(AppView.iframeTokenSlug, 'notes');
});

// ── 1b. The Home lookup ─────────────────────────────────────────────────

// The vm harness sets `sandbox.window = sandbox`, so `window.Home` resolves
// in these tests even though it is undefined in a real browser: home.js's
// `const Home = {…}` is a classic-script top-level LEXICAL binding, not a
// window property (see App.resyncCurrentView, which documents the same
// trap). A launch path gated on `window.Home` therefore passes every unit
// test and is dead on the actual platform — hence a source guard.
test('the launch path reads Home as a bareword, not off window', () => {
  // The anti-pattern is a GUARD on window.Home (`window.Home && …`,
  // `window.Home ? …`); the last-resort fallback inside AppView._home is
  // fine, since the lexical read is tried first.
  assert.doesNotMatch(SRC, /window\.Home\s*(&&|\?)/,
    'window.Home is undefined in the browser — resolve Home lexically');
  assert.match(SRC, /typeof Home !== 'undefined'/, 'the lexical read is the primary path');
});

test('the cover falls back to a letter tile when Home is unavailable', () => {
  const { AppView, sandbox } = makeAppView({ fetchImpl: okToken() });
  delete sandbox.Home;
  const html = AppView._launchCoverHtml({ slug: 'notes', name: 'Notes' });
  assert.match(html, /data-icon="letter"/);
  assert.match(html, />\s*N\s*</, 'first letter of the app name');
});

// ── 2. beginLaunch preconditions ────────────────────────────────────────

test('beginLaunch only takes over when the App tab would be a plain app iframe', () => {
  const cases = [
    ['unknown app', { apps: [] }, undefined],
    ['not running', { apps: [{ ...RUNNING, status: 'creating' }] }, undefined],
    ['no url yet', { apps: [{ ...RUNNING, url: null }] }, undefined],
    ['self-hosted (defaults to the Dev tab)', { apps: [{ ...RUNNING, self_hosted: true }] }, undefined],
    ['staging demo tile', { apps: [{ ...RUNNING, demo: true }] }, undefined],
    ['offline', { offline: true }, undefined],
    ['explicit non-app tab', {}, 'dev'],
  ];
  for (const [label, opts, tab] of cases) {
    const { AppView, dom } = makeAppView({ fetchImpl: okToken(), ...opts });
    assert.equal(AppView.beginLaunch('notes', tab), false, `${label}: declines`);
    assert.equal(dom.els.get('app-content').htmlWrites, 0, `${label}: leaves #app-content alone`);
    assert.equal(dom.els.get('app-iframe'), undefined, `${label}: mounts no frame`);
  }
});

// ── 3. The launch surface ───────────────────────────────────────────────

test('beginLaunch mounts the app frame and its cover, and points it at the app in the same tick', async () => {
  const { AppView, dom } = makeAppView({ fetchImpl: okToken() });
  // Prewarm landed, so no await stands between the tap and the request.
  await AppView._mintToken('notes');

  assert.equal(AppView.beginLaunch('notes'), true);

  const iframe = dom.els.get('app-iframe');
  assert.ok(iframe, 'frame mounted');
  assert.equal(iframe.src, 'https://notes.apps.example/?token=tok-1&un-theme=light',
    'src assigned synchronously, with the app-scoped token');
  assert.equal(iframe.style.opacity, undefined, 'not revealed yet (opacity comes from the markup)');
  assert.match(dom.els.get('app-content').innerHTML, /style="opacity:0"/,
    'the frame is mounted transparent so the cover can cross-fade it in');

  const cover = dom.els.get('app-launch-cover');
  assert.ok(cover, 'cover mounted over the frame');
  assert.equal(cover.dataset.pinned, undefined, 'a real launch is revealable');
  assert.match(dom.els.get('app-content').innerHTML, /data-icon="emoji"/,
    'cover shows the app’s own icon tile');
  assert.match(dom.els.get('app-content').innerHTML, /Notes/, 'and its name');
  assert.equal(dom.els.get('app-launch-cover-spinner').classList.contains('hidden'), true,
    'spinner is held back until the wait is long enough to need one');

  // Recorded so renderAppTab can prove the frame it finds is the frame it
  // would have built. (Compared field by field: the object comes from the
  // vm context, so it isn't deepStrictEqual to a host-realm literal.)
  assert.equal(AppView._launchAdopt.launchId, AppView._launchId);
  assert.equal(AppView._launchAdopt.slug, 'notes');
  assert.equal(AppView._launchAdopt.src, iframe.src);
});

test('without a warm token the frame mounts src-less and is pointed at the app once the mint settles', async () => {
  const { impl, release } = deferredToken();
  const { AppView, dom } = makeAppView({ fetchImpl: impl });

  assert.equal(AppView.beginLaunch('notes'), true);
  const iframe = dom.els.get('app-iframe');
  // src="" would resolve against the PARENT document and load the platform
  // shell inside its own app frame — the attribute must be absent.
  assert.equal(iframe.getAttribute('src'), null, 'no src attribute before the mint settles');
  assert.doesNotMatch(dom.els.get('app-content').innerHTML, /src="/, 'and none in the markup');
  assert.equal(AppView._launchAdopt, null, 'nothing to adopt yet');

  release();
  await flush();
  assert.equal(iframe.src, 'https://notes.apps.example/?token=tok-late&un-theme=light');
  assert.equal(AppView._launchAdopt.src, iframe.src);
});

test('a launch superseded before its mint settles never touches the DOM', async () => {
  const { impl, release } = deferredToken();
  const { AppView, dom } = makeAppView({ fetchImpl: impl });
  AppView.beginLaunch('notes');
  const iframe = dom.els.get('app-iframe');
  AppView._teardownLaunch(); // e.g. the user hit Back

  release();
  await flush();
  assert.equal(iframe.getAttribute('src'), null, 'the stale launch did not load the app');
  assert.equal(AppView._launchAdopt, null);
});

// ── 4. The reveal ladder ────────────────────────────────────────────────

test('the cover cross-fades out when the frame loads', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  AppView.beginLaunch('notes');
  const iframe = dom.els.get('app-iframe');
  const cover = dom.els.get('app-launch-cover');

  iframe.onload();
  assert.equal(iframe.style.opacity, '1', 'app faded in');
  assert.equal(cover.classList.contains('app-launch-cover--out'), true, 'cover faded out');
  assert.equal(AppView.iframeFocused, true, 'same focus bookkeeping the old render did');
  assert.equal(cover.isConnected, true, 'still in the DOM for the length of the fade');

  clock.advance(AppView.LAUNCH_FADE_MS + 40);
  assert.equal(cover.isConnected, false, 'and removed once the fade finishes');
});

test('an errored launch keeps the cover, marks it failed, and the 2s cap cannot strip it', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  AppView.beginLaunch('notes');
  const iframe = dom.els.get('app-iframe');
  const cover = dom.els.get('app-launch-cover');
  const spinner = dom.els.get('app-launch-cover-spinner');
  const note = dom.els.get('app-launch-cover-note');

  iframe.onerror();
  assert.equal(cover.dataset.launchFailed, 'true', 'the cover is marked failed');
  assert.equal(cover.classList.contains('app-launch-cover--out'), false, 'the cover stays up');
  assert.notEqual(iframe.style.opacity, '1', 'a failed launch does not reveal the frame');
  assert.equal(note.textContent, "Couldn't open this app", 'the failed card replaces the wait');
  assert.equal(spinner.classList.contains('hidden'), true, 'the spinner is gone');

  clock.advance(10_000);
  assert.equal(cover.classList.contains('app-launch-cover--out'), false,
    'the 2s cap cannot strip the failed cover');

  // A late load still reveals the app as it normally would.
  iframe.onload();
  assert.equal(iframe.style.opacity, '1', 'revealed on the late load');
  assert.equal(cover.classList.contains('app-launch-cover--out'), true);
});

test('the ladder adds a spinner at 500ms, reveals at 2s, and explains itself at 20s', () => {
  const { impl } = deferredToken(); // mint never settles: no src, no load event
  const { AppView, dom, clock } = makeAppView({ fetchImpl: impl });
  AppView.beginLaunch('notes');
  const cover = dom.els.get('app-launch-cover');
  const spinner = dom.els.get('app-launch-cover-spinner');

  clock.advance(499);
  assert.equal(spinner.classList.contains('hidden'), true, 'no spinner for a fast launch');
  clock.advance(2);
  assert.equal(spinner.classList.contains('hidden'), false, 'spinner once the wait is noticeable');

  clock.advance(1600);
  assert.equal(cover.classList.contains('app-launch-cover--out'), false,
    'the 2s cap must NOT strip the cover off a frame with no src — that is the blank window');
  assert.equal(cover.isConnected, true);

  clock.advance(20_000);
  assert.match(cover.textContent + dom.els.get('app-launch-cover-note').textContent,
    /taking longer than expected/, 'the wait is acknowledged rather than left silent');
});

test('the 2s cap reveals a frame that is loading but has not fired load', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  AppView.beginLaunch('notes');
  const cover = dom.els.get('app-launch-cover');
  clock.advance(1999);
  assert.equal(cover.classList.contains('app-launch-cover--out'), false);
  clock.advance(2);
  assert.equal(cover.classList.contains('app-launch-cover--out'), true, 'revealed at the cap');
});

test('a launch that never starts loading fails the cover at 45s and not before', () => {
  const { impl } = deferredToken(); // mint never settles: no src, no load event
  const { AppView, dom, clock } = makeAppView({ fetchImpl: impl });
  AppView.beginLaunch('notes');
  const cover = dom.els.get('app-launch-cover');

  clock.advance(20_000);
  assert.equal(cover.dataset.launchFailed, undefined, 'still waiting at the slow note');
  assert.match(dom.els.get('app-launch-cover-note').textContent, /taking longer than expected/);
  clock.advance(24_999);
  assert.equal(cover.dataset.launchFailed, undefined, 'not failed a moment before the rung');
  clock.advance(2);
  assert.equal(cover.dataset.launchFailed, 'true', 'failed at 45s');
});

test('retryLaunch restores Opening…, re-arms the ladder, and re-points the same element', async () => {
  const { impl, release } = deferredToken();
  const { AppView, dom, clock } = makeAppView({ fetchImpl: impl });
  AppView.beginLaunch('notes');
  const iframe = dom.els.get('app-iframe');
  const cover = dom.els.get('app-launch-cover');
  const spinner = dom.els.get('app-launch-cover-spinner');
  const note = dom.els.get('app-launch-cover-note');

  clock.advance(45_000);
  assert.equal(cover.dataset.launchFailed, 'true');

  assert.equal(AppView.retryLaunch(), true);
  assert.equal(cover.dataset.launchFailed, undefined, 'the failed card is gone');
  assert.equal(note.textContent, 'Opening…', 'the cover is waiting again');
  assert.equal(dom.els.get('app-iframe'), iframe, 'same frame element — no remount');
  assert.equal(iframe.getAttribute('src'), null, 'still waiting for the mint');
  assert.equal(AppView._launchAdopt, null);

  release();
  await flush();
  assert.equal(iframe.src, 'https://notes.apps.example/?token=tok-late&un-theme=light',
    're-pointed once the mint settles');
  assert.equal(AppView._launchAdopt.src, iframe.src);

  // The ladder re-armed off the re-point: its first rung runs again.
  clock.advance(500);
  assert.equal(spinner.classList.contains('hidden'), false);
});

test('retry is inert once the launch is superseded', () => {
  const { impl } = deferredToken();
  const { AppView, dom, clock } = makeAppView({ fetchImpl: impl });
  AppView.beginLaunch('notes');
  clock.advance(45_000);
  const iframe = dom.els.get('app-iframe');

  AppView._teardownLaunch(); // e.g. Back
  assert.equal(AppView.retryLaunch(), false);
  assert.equal(iframe.getAttribute('src'), null, 'the stale retry did not point the frame');
});

test('?shot=app-launching&failed=1 paints the failed card with no app behind it', () => {
  const { AppView, dom } = makeAppView({ fetchImpl: okToken() });
  AppView.showLaunchFailedShot();

  const cover = dom.els.get('app-launch-cover');
  assert.ok(cover, 'cover painted');
  assert.equal(cover.dataset.launchFailed, 'true', 'the failed card is up');
  assert.equal(dom.els.get('app-iframe').getAttribute('src'), null, 'no origin loads');
  assert.match(dom.els.get('app-launch-cover-note').textContent, /Couldn't open this app/);
  assert.equal(dom.els.get('app-launch-cover-spinner').classList.contains('hidden'), true);
  assert.equal(dom.els.get('app-view').classList.contains('hidden'), false);
  assert.equal(dom.els.get('home-screen').classList.contains('hidden'), true);

  // Try again is inert here: the shot sets no _launchRetry, and nothing
  // real sits behind the card for it to reopen.
  assert.equal(AppView.retryLaunch(), false);
});

test('a superseded launch’s load event and timers are inert', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  AppView.beginLaunch('notes');
  const iframe = dom.els.get('app-iframe');
  const cover = dom.els.get('app-launch-cover');

  AppView._launchId += 1; // a newer navigation took over

  iframe.onload();
  assert.notEqual(iframe.style.opacity, '1', 'stale load did not reveal');
  assert.equal(cover.classList.contains('app-launch-cover--out'), false);
  clock.advance(30_000);
  assert.equal(cover.isConnected, true, 'stale timers did nothing either');
});

test('reduced motion swaps the cross-fade for an instant swap', () => {
  const { AppView, dom } = makeAppView({ fetchImpl: okToken(), reduceMotion: true });
  AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  AppView.beginLaunch('notes');
  dom.els.get('app-iframe').onload();
  assert.equal(dom.els.get('app-launch-cover'), undefined, 'cover removed outright, no fade');
});

// ── 4b. The app's own "first screen drawn" (usernode.ready) ─────────────
//
// An app that calls `usernode.ready(firstRender)` says "waiting" while it
// loads and "drawn" once its first real screen is up. Its cover stays up
// past load and the 2s cap, lifts on "drawn", and lifts at the ready cap if
// "drawn" never comes. An app that never calls it keeps the ladder above.

function readyLaunch() {
  const made = makeAppView({ fetchImpl: okToken() });
  made.AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  made.AppView.beginLaunch('notes');
  const iframe = made.dom.els.get('app-iframe');
  iframe.contentWindow = {};
  const say = (state, source = iframe.contentWindow) => made.AppView.handleReadyBridgeMessage({
    source, data: { __usernode_ready: state },
  });
  return { ...made, iframe, cover: made.dom.els.get('app-launch-cover'), say };
}

const lifted = (cover) => cover.classList.contains('app-launch-cover--out');

test('an app waiting on its first render keeps the cover past load and the 2s cap, and "drawn" lifts it', () => {
  const { AppView, iframe, cover, clock, say } = readyLaunch();
  say('waiting');
  iframe.onload();
  assert.equal(lifted(cover), false, 'load alone does not reveal an app that is still drawing');
  assert.equal(AppView.iframeFocused, true, 'the load bookkeeping still runs');
  clock.advance(AppView.LAUNCH_REVEAL_CAP_MS + 1);
  assert.equal(lifted(cover), false, 'nor does the 2s cap');
  say('drawn');
  assert.equal(lifted(cover), true, 'its first screen is up: the cover cross-fades out');
  assert.equal(iframe.style.opacity, '1');
});

test('an app that never says "drawn" is revealed at the ready cap', () => {
  const { AppView, iframe, cover, clock, say } = readyLaunch();
  say('waiting');
  iframe.onload();
  clock.advance(AppView.LAUNCH_READY_CAP_MS - 1);
  assert.equal(lifted(cover), false);
  clock.advance(2);
  assert.equal(lifted(cover), true, 'never hidden for long');
  assert.ok(AppView.LAUNCH_READY_CAP_MS > AppView.LAUNCH_REVEAL_CAP_MS);
  assert.ok(AppView.LAUNCH_READY_CAP_MS <= 6000, 'a few seconds, not more');
});

test('"drawn" before the load event reveals at once', () => {
  const { iframe, cover, say } = readyLaunch();
  say('waiting');
  say('drawn');
  assert.equal(lifted(cover), true);
  iframe.onload();
  assert.equal(lifted(cover), true, 'the late load is harmless');
});

test('an app that never calls ready() reveals on load, as before', () => {
  const { iframe, cover } = readyLaunch();
  iframe.onload();
  assert.equal(lifted(cover), true);
});

test('only the launched frame, on the launch armed now, is believed', () => {
  const { AppView, iframe, cover, clock, say } = readyLaunch();
  say('waiting');
  iframe.onload();
  say('drawn', {});
  assert.equal(lifted(cover), false, 'a message from another window does nothing');
  AppView._launchId += 1; // a newer navigation took over
  say('drawn');
  assert.equal(lifted(cover), false, 'a superseded launch is not revealed by its app');
  clock.advance(30_000);
  assert.equal(cover.isConnected, true);
  for (const data of [null, {}, { __usernode_ready: 'ready' }, { __usernode_ready: 1 }]) {
    AppView.handleReadyBridgeMessage({ source: iframe.contentWindow, data });
  }
});

test('the shell listens for the ready message beside the other bridge relays', () => {
  assert.match(SRC, /try \{ AppView\.handleReadyBridgeMessage\(e\); \} catch \{\}/);
});

// ── 5. One-shot adoption in renderAppTab ────────────────────────────────

function launchThenRender(overrides = {}) {
  const { AppView, dom, clock, fetches } = makeAppView({ fetchImpl: okToken() });
  AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  AppView.beginLaunch('notes');
  const content = dom.els.get('app-content');
  const writesAfterLaunch = content.htmlWrites;
  AppView.appData = { ...RUNNING, ...overrides };
  return { AppView, dom, clock, fetches, content, writesAfterLaunch };
}

test('the first App-tab render adopts the launched frame instead of reloading it', () => {
  const { AppView, dom, content, writesAfterLaunch } = launchThenRender();
  const iframe = dom.els.get('app-iframe');
  const srcBefore = iframe.src;

  AppView.renderAppTab();

  assert.equal(content.htmlWrites, writesAfterLaunch, '#app-content untouched');
  assert.equal(dom.els.get('app-iframe'), iframe, 'same frame element');
  assert.equal(iframe.src, srcBefore, 'and the document load was not restarted');
});

test('every later render rebuilds, so status flips and token refreshes still work', () => {
  const { AppView, content, writesAfterLaunch } = launchThenRender();
  AppView.renderAppTab();
  AppView.renderAppTab();
  assert.equal(content.htmlWrites, writesAfterLaunch + 1, 'the adoption offer is one-shot');
});

test('a render for a different app rebuilds rather than adopting', () => {
  const { AppView, content, writesAfterLaunch } = launchThenRender({ slug: 'other', url: 'https://other.example' });
  AppView.renderAppTab();
  assert.equal(content.htmlWrites, writesAfterLaunch + 1);
});

test('a render whose src differs (deep link) rebuilds rather than adopting', () => {
  const { AppView, dom, content, writesAfterLaunch } = launchThenRender();
  AppView.pendingInnerPath = '/t/123';
  AppView.renderAppTab();
  assert.equal(content.htmlWrites, writesAfterLaunch + 1, 'rebuilt');
  assert.match(dom.els.get('app-iframe').src, /\/t\/123\?token=tok-1&un-theme=light$/, 'at the deep-linked path');
});

test('the rebuilt frame keeps the sandbox/allow contract in one place', () => {
  const { AppView, content, dom } = launchThenRender();
  AppView.renderAppTab();
  AppView.renderAppTab();
  assert.match(content.innerHTML, /sandbox=""/,
    'the source-less blank frame starts fully restricted');
  assert.equal(dom.els.get('app-iframe').getAttribute('sandbox'),
    'allow-scripts allow-forms allow-same-origin allow-popups allow-pointer-lock allow-downloads allow-storage-access-by-user-activation',
    'the app sandbox is installed immediately before its safe navigation');
  // #2219: the UNGATED BASE. `geolocation` left this constant when it became
  // a per-user, per-app grant; a frame with no grants delegates exactly this.
  assert.match(content.innerHTML, /allow="clipboard-write"/);
});

test('a non-running render retires the launch generation', () => {
  const { AppView } = launchThenRender({ status: 'error' });
  const before = AppView._launchId;
  AppView.renderAppTab();
  assert.ok(AppView._launchId > before, 'pending launch callbacks go inert');
  assert.equal(AppView._launchAdopt, null);
});

// ── 5b. The permission policy rides the mint (#2219) ─────────────────────
//
// A frame's Permissions Policy is computed from `allow` when it NAVIGATES,
// so the granted set has to be in hand on the line before `src` is assigned.
// That is why it comes back from the token mint rather than from a second
// fetch, and these pin the plumbing end to end: mint answer → held state →
// the attribute a browser actually reads.

const tokenWithPermissions = (effective, token = 'tok-1') => async (url) => {
  if (url.startsWith('/api/iframe-token')) {
    return {
      ok: true,
      json: async () => ({
        token,
        permissions: { declared: effective.map((c) => ({ capability: c, reason: null })), granted: effective, effective },
      }),
    };
  }
  return { ok: true, json: async () => ({ app: { ...RUNNING } }) };
};

test('a granted capability reaches the frame allow attribute', async () => {
  const { AppView, dom } = makeAppView({ fetchImpl: tokenWithPermissions(['camera', 'geolocation']) });
  await AppView.refreshToken('notes');
  AppView.appData = { ...RUNNING };
  AppView.renderAppTab();
  assert.equal(
    dom.els.get('app-iframe').getAttribute('allow'),
    'clipboard-write; geolocation; camera'
  );
});

test('an app with no grants gets the ungated base and nothing else', async () => {
  const { AppView, dom } = makeAppView({ fetchImpl: tokenWithPermissions([]) });
  await AppView.refreshToken('notes');
  AppView.appData = { ...RUNNING };
  AppView.renderAppTab();
  assert.equal(
    dom.els.get('app-iframe').getAttribute('allow'),
    'clipboard-write'
  );
});

test('a mint that answers no permissions at all delegates only the base', async () => {
  // A platform that predates the field, or the best-effort read failing
  // server-side. Failing closed is the whole point.
  const { AppView, dom } = makeAppView({ fetchImpl: okToken() });
  await AppView.refreshToken('notes');
  AppView.appData = { ...RUNNING };
  AppView.renderAppTab();
  assert.equal(
    dom.els.get('app-iframe').getAttribute('allow'),
    'clipboard-write'
  );
});

test('one app’s grants never ride another app’s navigation', async () => {
  // The held permissions are slug-checked exactly like the held token. A
  // camera grant for `notes` must not be delegated to `other` just because
  // it is the value still sitting in memory.
  const { AppView, dom } = makeAppView({ fetchImpl: tokenWithPermissions(['camera']) });
  await AppView.refreshToken('notes');
  assert.deepEqual([...AppView.grantedForSlug('notes')], ['camera']);
  assert.deepEqual([...AppView.grantedForSlug('other')], []);

  AppView.appData = { ...RUNNING, slug: 'other', url: 'https://other.example' };
  AppView.renderAppTab();
  assert.equal(
    dom.els.get('app-iframe').getAttribute('allow'),
    'clipboard-write',
    'the other app navigates with the base only'
  );
});

test('a failed mint drops the held permissions with the token', async () => {
  const { AppView } = makeAppView({
    fetchImpl: async (url) => (url.startsWith('/api/iframe-token')
      ? { ok: false, json: async () => ({}) }
      : { ok: true, json: async () => ({ app: { ...RUNNING } }) }),
  });
  AppView.iframePermissions = { declared: [], granted: [], effective: ['camera'] };
  AppView.iframePermissionsSlug = 'notes';
  await AppView.refreshToken('notes');
  assert.equal(AppView.iframePermissions, null);
  assert.deepEqual([...AppView.grantedForSlug('notes')], []);
});

test('the eager launch path delegates the prewarmed grant set', async () => {
  // beginLaunch assigns src synchronously off the freshness cache. The
  // permissions were cached by that same mint and must be published on the
  // same lines, or the tap-launched frame navigates with the base while the
  // token says the app is fully launched.
  const { AppView, dom } = makeAppView({ fetchImpl: tokenWithPermissions(['microphone']) });
  await AppView._mintToken('notes');
  assert.ok(AppView.hasFreshToken('notes'), 'the prewarm landed');
  AppView.beginLaunch('notes');
  assert.equal(
    dom.els.get('app-iframe').getAttribute('allow'),
    'clipboard-write; microphone'
  );
});

// #6512: Settings revokes a device permission and closes the app. The grant
// set cached by the last mint must not survive that: reopening within the
// freshness window would otherwise put the revoked capability straight back
// into the new frame's `allow`.
function revocableServer(initial) {
  let effective = initial;
  const gates = [];
  let hold = false;
  const answer = () => ({
    ok: true,
    json: async () => ({
      token: 'tok-1',
      permissions: { declared: effective.map((c) => ({ capability: c, reason: null })), granted: effective, effective },
    }),
  });
  return {
    revoke(capability) { effective = effective.filter((c) => c !== capability); },
    holdNext() { hold = true; },
    release() { gates.splice(0).forEach((g) => g()); },
    impl: (url) => {
      if (!url.startsWith('/api/iframe-token')) return Promise.resolve({ ok: true, json: async () => ({ app: { ...RUNNING } }) });
      const snapshot = answer();
      if (!hold) return Promise.resolve(snapshot);
      hold = false;
      return new Promise((resolve) => gates.push(() => resolve(snapshot)));
    },
  };
}

test('revoke, close, reopen: the reopened frame does not get the revoked capability back (#6512)', async () => {
  const server = revocableServer(['camera']);
  const { AppView, dom, fetches } = makeAppView({ fetchImpl: server.impl });
  await AppView.refreshToken('notes');
  assert.deepEqual([...AppView.grantedForSlug('notes')], ['camera'], 'open with the camera');

  server.revoke('camera');
  AppView.forgetToken('notes');
  assert.equal(AppView.hasFreshToken('notes'), false, 'the cached grant set is gone');
  assert.deepEqual([...AppView.grantedForSlug('notes')], [], 'and so is the held one');

  // Reopened a few seconds later, well inside TOKEN_FRESH_MS.
  AppView.beginLaunch('notes');
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(fetches.filter((u) => u.startsWith('/api/iframe-token')).length, 2, 'the reopen re-mints');
  assert.equal(dom.els.get('app-iframe').getAttribute('allow'), 'clipboard-write',
    'the new frame is delegated what the server says now');
});

test('a mint already in flight at the revoke cannot cache its old grant set (#6512)', async () => {
  const server = revocableServer(['camera']);
  const { AppView, fetches } = makeAppView({ fetchImpl: server.impl });
  server.holdNext();
  const early = AppView._mintToken('notes');
  await flush();
  AppView.forgetToken('notes');
  server.revoke('camera');
  server.release();
  assert.equal(await early, 'tok-1', 'its caller still gets a token');
  assert.equal(AppView.hasFreshToken('notes'), false, 'but its answer, from before the revoke, is not cached');

  await AppView.refreshToken('notes');
  assert.equal(fetches.filter((u) => u.startsWith('/api/iframe-token')).length, 2, 'the next open mints afresh');
  assert.deepEqual([...AppView.grantedForSlug('notes')], []);
});

// Two tabs of one browser: a BroadcastChannel stand-in that delivers to every
// other channel of the same name, as the real one does (never to itself).
function makeBroadcastBus() {
  const channels = new Set();
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.onmessage = null; channels.add(this); }
    postMessage(data) {
      for (const other of channels) {
        if (other !== this && other.name === this.name && other.onmessage) other.onmessage({ data });
      }
    }
  }
  return FakeBroadcastChannel;
}

test('a revoke in one tab drops the cached grant set in this browser’s other tabs (#6512)', async () => {
  const BroadcastChannel = makeBroadcastBus();
  const server = revocableServer(['camera']);
  const settingsTab = makeAppView({ fetchImpl: server.impl, globals: { BroadcastChannel } });
  const otherTab = makeAppView({ fetchImpl: server.impl, globals: { BroadcastChannel } });
  await otherTab.AppView._mintToken('notes');
  assert.equal(otherTab.AppView.hasFreshToken('notes'), true, 'the other tab prewarmed with the camera');

  server.revoke('camera');
  settingsTab.AppView.forgetToken('notes');
  assert.equal(otherTab.AppView.hasFreshToken('notes'), false, 'told, and forgot');

  otherTab.AppView.beginLaunch('notes');
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(otherTab.dom.els.get('app-iframe').getAttribute('allow'), 'clipboard-write',
    'a reopen in the other tab gets what the server says now');
});

test('a tab that hears a forget does not post it on again', () => {
  const posted = [];
  class CountingChannel {
    constructor() { this.onmessage = null; }
    postMessage(data) { posted.push(data); }
  }
  const { AppView } = makeAppView({ fetchImpl: okToken(), globals: { BroadcastChannel: CountingChannel } });
  AppView._grantsChannel().onmessage({ data: { kind: 'forget', slug: 'notes' } });
  assert.deepEqual(posted, [], 'no echo, so two tabs cannot ping-pong');
  AppView.forgetToken('notes');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].kind, 'forget');
  assert.equal(posted[0].slug, 'notes');
});

test('forgetting one app leaves another app’s cached mint alone (#6512)', async () => {
  const { AppView } = makeAppView({ fetchImpl: tokenWithPermissions(['camera']) });
  await AppView._mintToken('other');
  AppView.forgetToken('notes');
  assert.equal(AppView.hasFreshToken('other'), true);
});

test('the pending source-less frame delegates the base before it navigates', () => {
  const { AppView, dom, content } = launchThenRender();
  AppView.renderAppTab();
  AppView.renderAppTab();
  assert.match(content.innerHTML, /allow="clipboard-write"/);
  assert.ok(dom.els.get('app-iframe'));
});

// ── 6. AppView.open parallelization ─────────────────────────────────────

test('open mints the token alongside the detail fetch instead of after it', async () => {
  let detailResolve;
  const { AppView, fetches } = makeAppView({
    fetchImpl: (url) => {
      if (url.startsWith('/api/iframe-token')) {
        return Promise.resolve({ ok: true, json: async () => ({ token: 'tok-1' }) });
      }
      return new Promise((r) => { detailResolve = () => r({ ok: true, json: async () => ({ app: { ...RUNNING } }) }); });
    },
  });
  ['startActivityTracking', 'startTokenRefresh', 'renderForkBadge']
    .forEach((m) => { AppView[m] = () => {}; });

  const p = AppView.open('notes');
  await flush();
  assert.equal(fetches.length, 2, 'both requests are in flight before either resolves');
  assert.ok(fetches.some((u) => u.startsWith('/api/iframe-token')));
  assert.ok(fetches.some((u) => u === '/api/apps/notes?manifest=summary'));

  detailResolve();
  await p;
  assert.equal(AppView.iframeToken, 'tok-1');
  assert.equal(AppView.appData.slug, 'notes');
});

test('open tears the launch down when the server will not confirm the app', async () => {
  const { AppView, dom } = makeAppView({
    fetchImpl: async (url) => (url.startsWith('/api/iframe-token')
      ? { ok: true, json: async () => ({ token: 'tok-1' }) }
      : { ok: false, json: async () => ({}) }),
  });
  // A launch is already mounted off the cached list record.
  AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  AppView.beginLaunch('notes');
  const cover = dom.els.get('app-launch-cover');
  const launchIdBefore = AppView._launchId;

  await AppView.open('notes');

  assert.equal(AppView.appData, null,
    'the stub record is dropped so switchTab lands on "App not available"');
  assert.ok(AppView._launchId > launchIdBefore, 'launch retired');
  assert.equal(AppView._launchAdopt, null);
  // The cover is left standing until renderAppTab replaces #app-content —
  // what matters is that nothing will reveal an orphan frame under it.
  dom.els.get('app-iframe').onload();
  assert.equal(cover.classList.contains('app-launch-cover--out'), false);
});

// ── 6b. AppView.open ownership ────────────────────────────────────────

test('an older app detail response cannot replace the app opened after it', async () => {
  const releases = {};
  const { AppView, sandbox } = makeAppView({
    fetchImpl: (url) => {
      if (url.startsWith('/api/iframe-token')) {
        const slug = new URL(url, 'https://platform.example').searchParams.get('app');
        return Promise.resolve({ ok: true, json: async () => ({ token: `tok-${slug}` }) });
      }
      const slug = String(url).split('?')[0].split('/').pop();
      return new Promise((resolve) => {
        releases[slug] = () => resolve({
          ok: true,
          json: async () => ({ app: { ...RUNNING, slug, name: slug } }),
        });
      });
    },
  });
  // These effects are unrelated to the ownership race and would start
  // background work the harness deliberately does not model.
  AppView.prefetchDevData = () => {};
  AppView.startActivityTracking = () => {};
  AppView.startTokenRefresh = () => {};

  sandbox.App.currentApp = 'older-app';
  const older = AppView.open('older-app', { needsToken: false });
  sandbox.App.currentApp = 'newer-app';
  const newer = AppView.open('newer-app', { needsToken: false });

  releases['newer-app']();
  await newer;
  assert.equal(AppView.appData.slug, 'newer-app');

  releases['older-app']();
  await older;
  assert.equal(AppView.appData.slug, 'newer-app',
    'a superseded request must not overwrite the current app context');
});

// ── 7. Screenshot state ─────────────────────────────────────────────────

test('?shot=app-launching paints a pinned cover with no app behind it', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  AppView.showLaunchCoverShot();

  const cover = dom.els.get('app-launch-cover');
  assert.ok(cover, 'cover painted');
  assert.equal(cover.dataset.pinned, 'true', 'pinned — nothing may reveal it away');
  assert.equal(dom.els.get('app-iframe'), undefined, 'no frame, so no real origin is loaded');
  assert.equal(dom.els.get('app-launch-cover-spinner').classList.contains('hidden'), false,
    'spinner visible: the shot is the loading state');
  assert.equal(dom.els.get('app-view').classList.contains('hidden'), false);
  assert.equal(dom.els.get('home-screen').classList.contains('hidden'), true);
  assert.match(dom.els.get('app-content').innerHTML, /app-icon-tile/, 'real icon tile');

  // Pinned means the reveal path is a no-op even if something calls it.
  AppView._revealLaunch();
  clock.advance(1000);
  assert.equal(cover.isConnected, true);
});

test('?shot=app-launching still renders against an empty database', () => {
  const { AppView, dom } = makeAppView({ fetchImpl: okToken(), apps: [] });
  AppView.showLaunchCoverShot();
  assert.match(dom.els.get('app-content').innerHTML, /Staging demo app/,
    'falls back to a self-contained stub record');
  assert.match(dom.els.get('app-content').innerHTML, /Opening…/, 'and the dapp.json check’s text');
});

// ── 8. The anonymous landing viewer ─────────────────────────────────────

test('mountViewerCover covers the landing viewer’s long-lived frame without replacing it', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  const host = dom.els.get('app-viewer');
  const frame = dom.els.get('app-viewer-frame');
  const timers = [];
  let current = true;

  AppView.mountViewerCover(host, frame, RUNNING, { timers, isCurrent: () => current });

  assert.equal(host.htmlWrites, 0, 'the frame element survives — appended, not re-rendered');
  assert.equal(frame.style.opacity, '0', 'frame starts transparent');
  const cover = dom.els.get('app-viewer-cover');
  assert.ok(cover, 'cover appended to the viewer host');

  frame._src = 'https://notes.apps.example';
  frame.onload();
  assert.equal(frame.style.opacity, '1');
  assert.equal(cover.classList.contains('app-launch-cover--out'), true);
  clock.advance(AppView.LAUNCH_FADE_MS + 40);
  assert.equal(cover.isConnected, false);
});

test('the landing viewer’s cover honours its own generation counter', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  const frame = dom.els.get('app-viewer-frame');
  const timers = [];
  let current = true;
  AppView.mountViewerCover(dom.els.get('app-viewer'), frame, RUNNING, { timers, isCurrent: () => current });
  const cover = dom.els.get('app-viewer-cover');

  current = false; // viewer closed
  frame._src = 'https://notes.apps.example';
  frame.onload();
  assert.notEqual(frame.style.opacity, '1', 'a late load cannot repaint a closed viewer');
  clock.advance(30_000);
  assert.equal(cover.isConnected, true, 'and its ladder is inert');
});

test('the landing viewer still reveals on error — its cover has no failed state', () => {
  const { AppView, dom, clock } = makeAppView({ fetchImpl: okToken() });
  const frame = dom.els.get('app-viewer-frame');
  const timers = [];
  let current = true;
  AppView.mountViewerCover(dom.els.get('app-viewer'), frame, RUNNING, { timers, isCurrent: () => current });
  const cover = dom.els.get('app-viewer-cover');

  frame._src = 'https://notes.apps.example';
  frame.onerror();
  assert.equal(frame.style.opacity, '1', 'revealed — the app renders whatever it got');
  assert.equal(cover.classList.contains('app-launch-cover--out'), true);
  assert.equal(cover.dataset.launchFailed, undefined, 'no failed card on the landing cover');
  clock.advance(AppView.LAUNCH_FADE_MS + 40);
  assert.equal(cover.isConnected, false);
});

// ── 8. The Suggest link waits for the app to be on screen (#7881) ─────────
//
// /?do=suggest&path=<inner path>#app/<slug> opens the app and then its menu
// (tests/suggest-link.test.js has the router's half and the menu's). The
// menu must not go up over a launch cover or a frame that is still loading,
// so it waits on this file's lifecycle: the cover has lifted, a frame mounted
// without one has loaded, or the render kept a frame that was already up.
// Then 300ms later, and only if the person is still on that app's App tab.

function suggestLink({ fetchImpl = okToken(), warm = true, innerPath = '/week/3' } = {}) {
  const opened = [];
  const h = makeAppView({
    fetchImpl,
    globals: { AppContext: { openFromLink: (slug) => opened.push(slug) } },
  });
  h.sandbox.App.currentApp = 'notes';
  h.sandbox.App.currentTab = 'app';
  if (warm) h.AppView._tokenFresh = { slug: 'notes', token: 'tok-1', at: 0 };
  // What the router leaves: the stash for the frame, and the link for the open.
  h.AppView.pendingInnerPath = innerPath;
  const hold = () => { h.AppView._suggestLink = { slug: 'notes', innerPath }; };
  // The tail of AppView.open, with the app's own record in hand.
  const record = (overrides = {}) => {
    h.AppView.appData = { ...RUNNING, ...overrides };
    return h.AppView._openSuggestFromLink('notes', h.AppView.appData);
  };
  return { ...h, opened, hold, record, WAIT: 300 };
}

test('the Suggest link opens the app\'s menu once the launch cover has lifted, and not before', () => {
  const s = suggestLink();
  s.hold();
  s.AppView.beginLaunch('notes');
  const iframe = s.dom.els.get('app-iframe');
  assert.match(iframe.src, /^https:\/\/notes\.apps\.example\/week\/3\?token=tok-1/,
    'the launch is on the link\'s inner page');
  assert.equal(s.record(), true);
  s.AppView.renderAppTab();
  assert.equal(s.dom.els.get('app-iframe'), iframe, 'the render adopts that frame: one document load');

  s.clock.advance(1000);
  assert.deepEqual(s.opened, [], 'nothing while the cover is up');
  iframe.onload();
  s.clock.advance(s.AppView.LAUNCH_FADE_MS);
  assert.deepEqual(s.opened, [], 'nor while it fades');
  s.clock.advance(40 + s.WAIT - 1);
  assert.deepEqual(s.opened, []);
  s.clock.advance(1);
  assert.deepEqual(s.opened, ['notes'], 'the menu, for this app, once the app is on screen');

  // Once: a later load of the same frame (a token refresh) is not the link's.
  iframe.onload();
  s.AppView.renderAppTab();
  s.clock.advance(60_000);
  assert.deepEqual(s.opened, ['notes']);
});

test('AppView.open takes the link the router held, beside the report link', async () => {
  const s = suggestLink();
  ['startActivityTracking', 'startTokenRefresh', 'renderForkBadge']
    .forEach((m) => { s.AppView[m] = () => {}; });
  s.AppView.beginLaunch('notes');
  const p = s.AppView.open('notes');
  // The router writes it after navigateToApp returns, while the read is out.
  s.hold();
  // …and a later pass over the same address wrote the stash without it.
  s.AppView.pendingInnerPath = null;
  await p;
  assert.equal(s.AppView._suggestLink, null, 'taken');
  assert.equal(typeof s.AppView._afterAppShown, 'function', 'and waiting on the frame');
  assert.equal(s.AppView.pendingInnerPath, '/week/3', 'the frame still starts on the link\'s page');

  s.AppView.renderAppTab();
  s.dom.els.get('app-iframe').onload();
  s.clock.advance(s.AppView.LAUNCH_FADE_MS + 40 + s.WAIT);
  assert.deepEqual(s.opened, ['notes']);

  const open = SRC.slice(SRC.indexOf('  async open(slug, { needsToken = true } = {}) {'));
  const report = open.indexOf('AppView._openReportFromLink(slug, appData);');
  const suggest = open.indexOf('AppView._openSuggestFromLink(slug, appData);');
  assert.ok(report > 0 && suggest > report && suggest < open.indexOf("get('shot');"),
    'read with the app\'s own record in hand, after the token wait');
});

test('a frame mounted without a cover is waited for until it has loaded', () => {
  const s = suggestLink();
  s.hold();
  s.AppView.iframeToken = 'tok-1';
  s.AppView.iframeTokenSlug = 'notes';
  assert.equal(s.record(), true);
  s.AppView.renderAppTab();
  const iframe = s.dom.els.get('app-iframe');
  assert.equal(s.dom.els.get('app-launch-cover'), undefined, 'no cover on this path');
  assert.match(iframe.src, /\/week\/3\?token=tok-1/);

  s.clock.advance(2000);
  assert.deepEqual(s.opened, [], 'mounted is not loaded');
  iframe.onload();
  s.clock.advance(s.WAIT);
  assert.deepEqual(s.opened, ['notes']);
});

test('a frame that was up before the app\'s record came is not waited for again', () => {
  const s = suggestLink();
  s.hold();
  s.AppView.beginLaunch('notes');
  s.dom.els.get('app-iframe').onload();
  s.clock.advance(s.AppView.LAUNCH_FADE_MS + 40);
  assert.equal(s.dom.els.get('app-launch-cover'), undefined, 'revealed while the record was still out');

  assert.equal(s.record(), true);
  s.clock.advance(1000);
  assert.deepEqual(s.opened, [], 'not until the render has decided the frame');
  s.AppView.renderAppTab();
  s.clock.advance(s.WAIT);
  assert.deepEqual(s.opened, ['notes'], 'kept, and already on screen');
});

test('the link does nothing once the person has gone somewhere else', () => {
  // Another app, before this one showed.
  const away = suggestLink();
  away.hold();
  away.AppView.beginLaunch('notes');
  away.record();
  away.AppView.renderAppTab();
  away.sandbox.App.currentApp = 'other';
  away.dom.els.get('app-iframe').onload();
  away.clock.advance(60_000);
  assert.deepEqual(away.opened, []);

  // The project's Workshop, in the moment before the menu.
  const tab = suggestLink();
  tab.hold();
  tab.AppView.beginLaunch('notes');
  tab.record();
  tab.AppView.renderAppTab();
  tab.dom.els.get('app-iframe').onload();
  tab.clock.advance(tab.AppView.LAUNCH_FADE_MS + 40);
  tab.sandbox.App.currentTab = 'dev';
  tab.clock.advance(60_000);
  assert.deepEqual(tab.opened, []);

  // Home and back to the same app inside the wait: close() ended that open.
  const back = suggestLink();
  back.hold();
  back.AppView.iframeToken = 'tok-1';
  back.AppView.iframeTokenSlug = 'notes';
  back.record();
  ['stopActivityTracking', 'stopTokenRefresh', '_stopStatusPolling', '_stopFirstVersionWatch']
    .forEach((m) => { back.AppView[m] = () => {}; });
  back.sandbox.GroupChat = { disconnect() {} };
  back.sandbox.PlatformUI = { detachScreenFx() {} };
  back.AppView.close();
  assert.equal(back.AppView._afterAppShown, null, 'close() drops the wait');
  assert.equal(back.AppView._suggestLink, null, 'and a link not yet taken');
  back.AppView.appData = { ...RUNNING };
  back.AppView.iframeToken = 'tok-1';
  back.AppView.iframeTokenSlug = 'notes';
  back.AppView.renderAppTab();
  back.dom.els.get('app-iframe').onload();
  back.clock.advance(60_000);
  assert.deepEqual(back.opened, []);
});

test('the link is for the app it named, signed in, and never Homeroom\'s own row', () => {
  const none = suggestLink();
  assert.equal(none.record(), false, 'no link held: an ordinary open');
  assert.equal(none.AppView._afterAppShown, null);

  const other = suggestLink();
  other.AppView._suggestLink = { slug: 'other', innerPath: null };
  assert.equal(other.record(), false, 'held for another app');
  assert.equal(other.AppView._suggestLink, null, 'and spent: it cannot fire on a later open');

  const platform = suggestLink();
  platform.hold();
  assert.equal(platform.record({ self_hosted: true }), false);

  const visitor = suggestLink();
  visitor.hold();
  visitor.sandbox.App.user = null;
  assert.equal(visitor.record(), false);

  for (const s of [none, other, platform, visitor]) {
    s.clock.advance(60_000);
    assert.deepEqual(s.opened, []);
  }
});

test('the wait is bounded: past it the menu opens only over a frame that is up', () => {
  // A frame that never fires load.
  const silent = suggestLink();
  silent.hold();
  silent.AppView.iframeToken = 'tok-1';
  silent.AppView.iframeTokenSlug = 'notes';
  silent.record();
  silent.AppView.renderAppTab();
  silent.clock.advance(silent.AppView.SUGGEST_LINK_CAP_MS + silent.WAIT - 1);
  assert.deepEqual(silent.opened, []);
  silent.clock.advance(1);
  assert.deepEqual(silent.opened, ['notes']);
  silent.dom.els.get('app-iframe').onload();
  silent.clock.advance(60_000);
  assert.deepEqual(silent.opened, ['notes'], 'once');

  // A launch whose cover never lifted (the mint never settled).
  const { impl } = deferredToken();
  const covered = suggestLink({ fetchImpl: impl, warm: false });
  covered.hold();
  covered.AppView.beginLaunch('notes');
  covered.record();
  covered.clock.advance(covered.AppView.SUGGEST_LINK_CAP_MS + covered.WAIT);
  assert.ok(covered.dom.els.get('app-launch-cover'), 'the cover is still up');
  assert.deepEqual(covered.opened, [], 'no menu over a cover');

  // An app that is not running: its status page, not the app.
  const down = suggestLink();
  down.hold();
  down.record({ status: 'error' });
  down.AppView.renderAppTab();
  down.clock.advance(down.AppView.SUGGEST_LINK_CAP_MS + down.WAIT);
  assert.deepEqual(down.opened, [], 'no menu over a status page');

  assert.ok(silent.AppView.SUGGEST_LINK_CAP_MS > silent.AppView.LAUNCH_READY_CAP_MS + silent.AppView.LAUNCH_FADE_MS + 40,
    'longer than the launch\'s own last rung, so a cover the launch lifts is never given up on');
});
