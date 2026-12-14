// #7733: a new version of an app, or a connection blip, must not restart the
// document someone is using.
//
// A render builds the frame's src with the token the shell holds. When the
// token is re-minted (a reconnect, a `running` status, the 45-minute tick) the
// src differs, `keeps()` answers false, and the live document was thrown away:
// a game restarted at its title screen, a half-filled form was lost. The two
// pieces pinned here are the ones that make "same document, newer token" a
// keepable state:
//
//   * `sameFrameDocument` (app-frame-policy.js) — the same url, token aside,
//     from a document that HAS a token. A token-less frame is never held: it
//     still needs a reload to sign in.
//   * `keepsLive` / `announceUpdateReady` (app-frame-bridge.js) — the mounted,
//     shown, loaded frame only, never a stale one parked behind a screen.
//
// Run with: node --test tests/app-frame-live-hold.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const load = (name) => import(
  new URL(`../frontend/src/features/app-frame/${name}`, `file://${__filename}`).href
);
// The stores are module-scope singletons, like the islands they feed.
let policy;
let appFrameBridge;
let appFrameStore;
let appFrameRefs;
test.before(async () => {
  policy = await load('app-frame-policy.js');
  ({ appFrameBridge } = await load('app-frame-bridge.js'));
  ({ appFrameStore, appFrameRefs } = await load('app-frame-store.js'));
});

const APP = 'https://demo.example';

// ── sameFrameDocument ───────────────────────────────────────────────────
test('a newer token, or none, is the same document — when one was loaded with a token', () => {
  const held = `${APP}/?token=tok-1&un-theme=dark`;
  assert.equal(policy.sameFrameDocument(held, `${APP}/?token=tok-2&un-theme=dark`), true,
    'a re-minted token is the same document');
  assert.equal(policy.sameFrameDocument(held, `${APP}/?un-theme=dark`), true,
    'a src built after a failed mint is too');
  assert.equal(policy.sameFrameDocument(held, `${APP}/?token=tok-1`), true,
    'and a theme change is not a new document either');
});

test('a frame that loaded with no token is never held', () => {
  assert.equal(policy.sameFrameDocument(`${APP}/?un-theme=dark`, `${APP}/?token=tok-2&un-theme=dark`),
    false, 'it has to reload once to sign in');
  assert.equal(policy.sameFrameDocument(`${APP}/?un-theme=dark`, `${APP}/?un-theme=dark`), false);
});

test('another page, or another query, is not the same document', () => {
  const held = `${APP}/?token=tok-1`;
  assert.equal(policy.sameFrameDocument(held, `${APP}/play?token=tok-2`), false, 'a deep link navigates');
  assert.equal(policy.sameFrameDocument(held, `${APP}/?token=tok-2&x=1`), false, 'so does another query');
});

test("an offline app's #un- address is the same document with a newer token", () => {
  const held = `${APP}/#un-token=tok-1&un-theme=dark`;
  assert.equal(policy.sameFrameDocument(held, `${APP}/#un-token=tok-2&un-theme=dark`), true);
  assert.equal(policy.sameFrameDocument(held, `${APP}/#un-token=tok-1&un-theme=dark`), true);
  assert.equal(policy.sameFrameDocument(held, `${APP}/#un-theme=dark`), true,
    'built without a token, still the same page');
  // The fallback from the #un- address to the plain one is a real navigation.
  assert.equal(policy.sameFrameDocument(held, `${APP}/?token=tok-2&un-theme=dark`), false);
});

// ── keepsLive / announceUpdateReady, over the real store ─────────────────

function fakeFrame(slug) {
  const el = {
    id: 'app-iframe',
    _src: `${APP}/?token=tok-1`,
    getAttribute(name) { return name === 'src' ? el._src || null : null; },
    posted: [],
    contentWindow: { postMessage(m) { el.posted.push(m); } },
    isConnected: true,
  };
  return el;
}

function mounted(slug, { stale = false, active = true, navigatedAt = Date.now(), sandboxReady = true } = {}) {
  const el = fakeFrame(slug);
  appFrameRefs.iframe = el;
  appFrameStore.set({
    slug, active, faded: false, background: '', sandboxReady, cover: null, seq: 1,
    navigatedAt, build: '', stale, kept: [],
    title: slug,
  });
  return el;
}

test('keepsLive holds only the mounted, shown, loaded frame of that slug', () => {
  const el = mounted('demo');
  const next = `${APP}/?token=tok-2`;
  appFrameStore.set({ slug: 'demo' });
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: next }), true);
  assert.equal(appFrameBridge.keepsLive({ slug: 'other', src: next }), false, 'another app is another frame');
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: `${APP}/?token=tok-2&x=1` }), false,
    'a different address is not the same document');
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: '' }), false);

  // A frame that never loaded has no document to keep.
  mounted('demo', { navigatedAt: 0 });
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: next }), false,
    'an unloaded frame is not a document');
  // Nor has one still under the restricted pending sandbox.
  mounted('demo', { sandboxReady: false });
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: next }), false);

  // A theme change is not a new document, and the same token is not either.
  mounted('demo');
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: `${APP}/?token=tok-1&un-theme=dark` }), true);
  assert.equal(el.getAttribute('src'), `${APP}/?token=tok-1`, 'nothing navigated');
});

test('a stale frame on screen is held; the same one parked behind another screen is not', () => {
  mounted('demo', { stale: true, active: true });
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: `${APP}/?token=tok-2` }), true,
    'the viewer keeps their document, and the menu offers the reload');
  mounted('demo', { stale: true, active: false });
  assert.equal(appFrameBridge.keepsLive({ slug: 'demo', src: `${APP}/?token=tok-2` }), false,
    'coming back to a parked stale frame is the next open');
});

test('announceUpdateReady posts into the mounted app\'s frame, and only into it', () => {
  const el = mounted('demo');
  assert.equal(appFrameBridge.announceUpdateReady('demo', 'sha-2'), true);
  assert.deepEqual(el.posted, [{ __usernode_update_ready: true, build: 'sha-2' }]);
  assert.equal(appFrameBridge.announceUpdateReady('other', 'sha-2'), false, 'another slug: not its frame');
  assert.equal(el.posted.length, 1);
  // A frame mid-teardown has nothing to tell, and saying so never throws.
  el.contentWindow = { postMessage() { throw new Error('gone'); } };
  assert.equal(appFrameBridge.announceUpdateReady('demo', 'sha-2'), false);
});

// ── #7753: handToken ─────────────────────────────────────────────────────
function shellWindow() {
  const listeners = new Set();
  return {
    listeners,
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { listeners.delete(fn); },
  };
}

test('handToken posts the token to the app\'s own origin and resolves on its bridge\'s answer', async () => {
  const el = mounted('demo');
  const win = shellWindow();
  el.ownerDocument = { defaultView: win };
  const targets = [];
  el.contentWindow = { postMessage(m, origin) { el.posted.push(m); targets.push(origin); } };
  const handed = appFrameBridge.handToken({ slug: 'demo', src: `${APP}/?token=tok-2`, token: 'tok-2' });
  assert.deepEqual(el.posted, [{ __usernode_token: 'renew', token: 'tok-2' }]);
  assert.deepEqual(targets, [APP], 'never "*": only the app\'s own origin may receive it');
  // Another window, or another origin, saying "renewed" is not this frame's bridge.
  for (const fn of [...win.listeners]) {
    fn({ source: {}, origin: APP, data: { __usernode_token: 'renewed' } });
    fn({ source: el.contentWindow, origin: 'https://evil.example', data: { __usernode_token: 'renewed' } });
  }
  assert.equal(win.listeners.size, 1, 'still waiting');
  for (const fn of [...win.listeners]) fn({ source: el.contentWindow, origin: APP, data: { __usernode_token: 'renewed' } });
  assert.equal(await handed, true);
  assert.equal(win.listeners.size, 0);
  assert.equal(el.getAttribute('src'), `${APP}/?token=tok-1`, 'nothing navigated');
});

test('handToken hands nothing to a frame it would not keep, and gives up without an answer', async (t) => {
  // Loaded with no token: it has to reload to sign in.
  let el = mounted('demo');
  el._src = `${APP}/`;
  el.ownerDocument = { defaultView: shellWindow() };
  assert.equal(await appFrameBridge.handToken({ slug: 'demo', src: `${APP}/?token=tok-2`, token: 'tok-2' }), false);
  assert.deepEqual(el.posted, []);
  // Another app, another page, or no token at all.
  el = mounted('demo');
  el.ownerDocument = { defaultView: shellWindow() };
  assert.equal(await appFrameBridge.handToken({ slug: 'other', src: `${APP}/?token=tok-2`, token: 'tok-2' }), false);
  assert.equal(await appFrameBridge.handToken({ slug: 'demo', src: `${APP}/play?token=tok-2`, token: 'tok-2' }), false);
  assert.equal(await appFrameBridge.handToken({ slug: 'demo', src: `${APP}/`, token: '' }), false);
  assert.deepEqual(el.posted, []);

  // No answer: false after TOKEN_ACK_MS, and the caller reloads as before.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = shellWindow();
  el.ownerDocument = { defaultView: win };
  const { TOKEN_ACK_MS } = await load('app-frame-bridge.js');
  const handed = appFrameBridge.handToken({ slug: 'demo', src: `${APP}/?token=tok-2`, token: 'tok-2' });
  assert.equal(el.posted.length, 1);
  t.mock.timers.tick(TOKEN_ACK_MS);
  assert.equal(await handed, false);
  assert.equal(win.listeners.size, 0, 'it stops listening');
});
