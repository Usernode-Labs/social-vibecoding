const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { message } = require('./lib/platform-i18n');

const root = path.join(__dirname, '..');
const unversionedBridgePath = path.join(root, 'public', 'usernode-bridge.js');
const versionedBridgePath = path.join(root, 'public', 'usernode-bridge', 'v1', 'bridge.js');

function readBridge(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

test('hosted bridge copies stay identical', () => {
  assert.equal(readBridge(unversionedBridgePath), readBridge(versionedBridgePath));
});

test('#7733: the shell tells the app a new build is ready, as an event', () => {
  const bridge = readBridge(versionedBridgePath);
  const lines = bridge.split('\n');
  const start = lines.findIndex((l) => l.includes('__USERNODE_UPDATE_READY_BEGIN__'));
  const end = lines.findIndex((l) => l.includes('__USERNODE_UPDATE_READY_END__'));
  assert.ok(start > 0 && end > start, 'the update-ready block is in the bridge');
  assert.equal(readBridge(unversionedBridgePath), bridge, 'both bridge copies agree');
  const source = lines.slice(start + 1, end).join('\n');
  assert.match(source, /if \(e\.source !== window\.parent\) return;/, 'only the shell may say so');

  const listeners = [];
  const events = [];
  const parent = { name: 'parent' };
  const win = {
    parent,
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
    dispatchEvent(ev) { events.push(ev); return true; },
  };
  const context = {
    window: win,
    CustomEvent: class {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  assert.equal(listeners.length, 1, 'one message listener');

  listeners[0]({ source: parent, data: { __usernode_update_ready: true, build: 'sha-2' } });
  assert.equal(events.length, 1, 'the app hears about the update');
  assert.equal(events[0].type, 'usernode:update-ready');
  assert.deepEqual({ ...events[0].detail }, { build: 'sha-2' }, 'with the build now live');

  // Another window's message is not the shell speaking about this app.
  listeners[0]({ source: { name: 'someone-else' }, data: { __usernode_update_ready: true } });
  listeners[0]({ source: parent, data: { __usernode_visibility: 'hidden' } });
  assert.equal(events.length, 1, 'and nothing else is one');
});

test('#7753: a new sign-in token is taken in place, never by a reload', async () => {
  const bridge = readBridge(versionedBridgePath);
  const lines = bridge.split('\n');
  const start = lines.findIndex((l) => l.includes('__USERNODE_TOKEN_RENEW_BEGIN__'));
  const end = lines.findIndex((l) => l.includes('__USERNODE_TOKEN_RENEW_END__'));
  assert.ok(start > 0 && end > start, 'the token block is in the bridge');
  const source = lines.slice(start + 1, end).join('\n');
  assert.doesNotMatch(source, /location\.(reload|replace|assign)|location\.href\s*=/, 'it never navigates');

  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = (claims) => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
  const tok1 = jwt({ id: 7, aud: 'usernode:app:3', n: 1 });
  const tok2 = jwt({ id: 7, aud: 'usernode:app:3', n: 2 });
  const tok3 = jwt({ id: 7, aud: 'usernode:app:3', n: 3 });
  const someoneElse = jwt({ id: 8, aud: 'usernode:app:3' });
  const otherApp = jwt({ id: 7, aud: 'usernode:app:4' });

  const listeners = [];
  const events = [];
  const posted = [];
  const sent = [];
  const parent = { postMessage(m) { posted.push(m); } };
  const loc = new URL(`https://app.example/play?token=${tok1}&un-theme=dark#lobby`);
  const location = {
    get href() { return loc.toString(); },
    get search() { return loc.search; },
    get origin() { return loc.origin; },
    get host() { return loc.host; },
  };
  const history = {
    state: null,
    replaceState(_s, _t, url) { const next = new URL(url, loc); loc.search = next.search; loc.hash = next.hash; loc.pathname = next.pathname; },
  };
  function XHR() { this.headers = {}; }
  XHR.prototype.open = function (method, url) { this.url = url; };
  XHR.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
  function Socket(url) { this.url = url; }
  Socket.OPEN = 1;
  const win = {
    parent,
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
    dispatchEvent(ev) { events.push(ev); return true; },
    fetch: async (input, init) => { sent.push({ input, init }); return { ok: true }; },
    XMLHttpRequest: XHR,
    WebSocket: Socket,
  };
  const context = {
    window: win, location, history, URL, URLSearchParams, Headers, Request, atob,
    CustomEvent: class { constructor(type) { this.type = type; } },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  assert.equal(listeners.length, 1, 'one message listener');
  const say = (data, source = parent) => listeners[0]({ source, data });

  // Before any renewal, requests go out untouched.
  await win.fetch('/api/x', { headers: { 'x-usernode-token': tok1 } });
  assert.equal(sent[0].init.headers['x-usernode-token'], tok1);

  // Only the shell, and only a token for the same person in the same app.
  say({ __usernode_token: 'renew', token: tok2 }, { name: 'another window' });
  say({ __usernode_token: 'renew', token: someoneElse });
  say({ __usernode_token: 'renew', token: otherApp });
  say({ __usernode_token: 'renew', token: 'not a token' });
  assert.equal(new URLSearchParams(location.search).get('token'), tok1, 'refused: the address is unchanged');
  assert.equal(posted.length, 0, 'and the shell hears nothing, so it reloads as before');

  say({ __usernode_token: 'renew', token: tok2 });
  assert.equal(new URLSearchParams(location.search).get('token'), tok2, 'the address carries the new token');
  assert.equal(new URLSearchParams(location.search).get('un-theme'), 'dark', 'and keeps the rest');
  assert.equal(loc.hash, '#lobby');
  assert.deepEqual(posted.map((m) => ({ ...m })), [{ __usernode_token: 'renewed' }], 'the shell is told, with no token in it');
  assert.equal(events.at(-1).type, 'usernode:token-changed');

  // An app that read the token at start still sends the old one: it goes out new.
  await win.fetch('/api/x', { headers: { 'x-usernode-token': tok1 } });
  assert.equal(new Headers(sent.at(-1).init.headers).get('x-usernode-token'), tok2);
  await win.fetch(`/api/y?token=${tok1}&a=1`);
  assert.equal(new URL(sent.at(-1).input).searchParams.get('token'), tok2);
  // Never to another origin.
  await win.fetch(`https://elsewhere.example/api?token=${tok1}`, { headers: { 'x-usernode-token': tok1 } });
  assert.equal(sent.at(-1).input, `https://elsewhere.example/api?token=${tok1}`);
  assert.equal(sent.at(-1).init.headers['x-usernode-token'], tok1);
  const xhr = new win.XMLHttpRequest();
  xhr.open('GET', `/api/z?token=${tok1}`);
  xhr.setRequestHeader('X-Usernode-Token', tok1);
  assert.equal(new URL(xhr.url).searchParams.get('token'), tok2);
  assert.equal(xhr.headers['X-Usernode-Token'], tok2);
  const ws = new win.WebSocket(`wss://app.example/live?token=${tok1}`);
  assert.equal(new URL(ws.url).searchParams.get('token'), tok2);
  assert.ok(ws instanceof win.WebSocket);
  assert.equal(win.WebSocket.OPEN, 1);

  // A second renewal retires both earlier tokens.
  say({ __usernode_token: 'renew', token: tok3 });
  await win.fetch('/api/x', { headers: { 'x-usernode-token': tok1 } });
  assert.equal(new Headers(sent.at(-1).init.headers).get('x-usernode-token'), tok3);
  await win.fetch('/api/x', { headers: { 'x-usernode-token': tok2 } });
  assert.equal(new Headers(sent.at(-1).init.headers).get('x-usernode-token'), tok3);
});

test('hosted bridge keeps server-cache inclusion support', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /serverCacheUrl/);
  assert.match(bridge, /\/waitForTx\?/);
  assert.match(bridge, /clientId/);
  assert.match(bridge, /new EventSource/);
  assert.match(bridge, /\/getTransactions/);
  assert.match(bridge, /attachMatchedTx/);
});

test('hosted bridge exposes only the exact native transaction boundary', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /callNative\("submitTransaction", request\)/);
  assert.match(bridge, /result must contain only txId/);
  assert.match(bridge, /amount must be a positive safe integer/);
  assert.match(bridge, /getTransactionReceipts/);
  assert.doesNotMatch(bridge, /callNative\("sendTransaction"/);
  assert.doesNotMatch(bridge, /getTransactionRecords/);
  assert.doesNotMatch(bridge, /txObserved/);
});

// LLM-access consent flow (issue #34) — additive within v1. The shell
// (public/js/app-view.js) answers the `__usernode_llm` message family;
// these assertions pin the message shape both sides agree on, plus
// the no-shell fallback (a request must reject, not hang, when no
// parent acks).
test('hosted bridge exposes the LLM-access consent API', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /window\.usernode\.requestLlmAccess/);
  assert.match(bridge, /window\.usernode\.getLlmAccess/);
  assert.match(bridge, /window\.usernode\.getLlmUsage/);
  // Message family + the three request types the shell dispatches on.
  assert.match(bridge, /__usernode_llm/);
  assert.match(bridge, /"request-access"/);
  assert.match(bridge, /"get-access"/);
  assert.match(bridge, /"get-usage"/);
  // Two-stage timeout: a short ack window detects a missing/old shell;
  // after the ack the user may take minutes on the consent dialog.
  assert.match(bridge, /_LLM_ACK_TIMEOUT_MS/);
  assert.match(bridge, /_LLM_DECISION_TIMEOUT_MS/);
});

// Native chrome actions are authorized with a top-frame capability. The
// parent relay must deny both the private bootstrap and every privileged
// method so an embedded app cannot borrow the shell's authority.
test('hosted bridge relay refuses privileged calls from iframes', () => {
  const bridge = readBridge(versionedBridgePath);
  assert.match(bridge, /getPrivilegedBridgeCapability/);
  assert.match(bridge, /isPrivilegedNativeMethod\(data\.method\)/);
  assert.match(bridge, /refusing privileged relay/);
  assert.match(
    bridge,
    /Privileged Usernode methods are only available to the top-level page/
  );
});

test('hosted bridge exposes the realm-bound readiness handshake', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /window\.usernode\.markPrivilegedBridgeReady/);
  assert.match(bridge, /markPrivilegedBridgeReady: true/);
});

test('hosted bridge exposes root-owned login preparation', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /window\.usernode\.prepareForLogin/);
  assert.match(bridge, /prepareForLogin: true/);
  assert.match(
    bridge,
    /callNativeChromeAction\(\s*"prepareForLogin", \{\}, _PERMISSION_REQUEST_TIMEOUT_MS/,
  );
});

// Per-appearance widget icons (issue #948) — additive within v1, gated
// on the shell's `homeScreenShortcutDarkIcon` capability. The wrapper
// builds an explicit arg object, so a field it doesn't name is dropped
// on the floor: forwarding icon_url_dark has to be deliberate, and the
// other four args must survive alongside it.
test('hosted bridge forwards the paired homescreen-shortcut icons', () => {
  const bridge = readBridge(versionedBridgePath);
  const call = bridge.match(
    /callNative\("addHomeScreenShortcut", \{[\s\S]*?\n    \}\);/
  );
  assert.ok(call, 'addHomeScreenShortcut forwards an arg object');
  assert.match(call[0], /name: opts\.name/);
  assert.match(call[0], /url: opts\.url/);
  assert.match(call[0], /icon_url: opts\.icon_url \|\| null/);
  assert.match(call[0], /icon_url_dark: opts\.icon_url_dark \|\| null/,
    'the dark companion asset reaches the native side');
  assert.match(call[0], /silent: opts\.silent === true/);
  // `|| null` rather than a conditional spread, and that matters more
  // now than it did: SV decides what the installed build can store by
  // sending ONE pair and reading `has_icon_dark` back, so the native
  // side has to be able to tell a pair from a single without inspecting
  // key presence. An explicitly-null field is that signal, and it is
  // also the unambiguous "clear the dark slot" on a re-add — which is
  // what the corrective re-send after a failed confirmation relies on.
  assert.equal(
    /icon_url_dark: opts\.icon_url_dark \? [^\n]*: undefined/.test(call[0]),
    false,
    'a single-icon add still names the field, so the two shapes differ'
  );
});

// User locale (issue #757) — additive within v1. The shell
// (public/js/app-view.js) answers the `__usernode_locale` message
// family; these assertions pin the message shape both sides agree on,
// the JWT-claim fallback, and the live-update event.
test('hosted bridge exposes the user-locale API', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /window\.usernode\.getUserLocale/);
  // Message family + the request/response/push types the shell uses.
  assert.match(bridge, /__usernode_locale/);
  assert.match(bridge, /"get"/);
  assert.match(bridge, /"response"/);
  assert.match(bridge, /"changed"/);
  // Live-update event dispatched when the parent pushes a change.
  assert.match(bridge, /usernode:locale-changed/);
  // No-shell fallback: resolve (never reject) from the iframe JWT's
  // `locale` claim, captured at script load.
  assert.match(bridge, /_LOCALE_TIMEOUT_MS/);
  assert.match(bridge, /_tokenLocale/);
});

test('shell side handles the same locale message family', () => {
  const shell = fs.readFileSync(path.join(root, 'public', 'js', 'app-view.js'), 'utf8');
  assert.match(shell, /handleLocaleBridgeMessage/);
  assert.match(shell, /__usernode_locale/);
  assert.match(shell, /notifyLocaleChanged/);
});

test('hosted bridge exposes the user-directory API', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /window\.usernode\.lookupUser/);
  assert.match(bridge, /window\.usernode\.searchUsers/);
  // Message family + the request/ack/response types the shell uses.
  assert.match(bridge, /__usernode_directory/);
  assert.match(bridge, /"lookup"/);
  assert.match(bridge, /"search"/);
  assert.match(bridge, /_DIR_ACK_TIMEOUT_MS/);
  assert.match(bridge, /_DIR_RESULT_TIMEOUT_MS/);
  // Client-side mirror of the server's limit clamp.
  assert.match(bridge, /_DIR_MAX_LIMIT/);
  // Only the parent shell may answer a pending directory call.
  assert.match(bridge, /__USERNODE_DIRECTORY_BEGIN__/);
  assert.match(bridge, /__USERNODE_DIRECTORY_END__/);
});

// Unlike getUserLocale, which resolves a token-derived fallback, both
// directory calls REJECT with no shell: an existence check that quietly
// answered "nobody" would read as a real answer. Apps degrade open.
test('directory calls reject rather than fall back when there is no shell', () => {
  const bridge = readBridge(versionedBridgePath);
  const block = bridge.slice(
    bridge.indexOf('__USERNODE_DIRECTORY_BEGIN__'),
    bridge.indexOf('__USERNODE_DIRECTORY_END__')
  );
  assert.ok(block.length > 0);
  assert.match(block, /if \(window === window\.parent\)/);
  assert.match(block, /User directory requires the Usernode platform shell/);
  // The relay is the parent shell only — never a sibling frame.
  assert.match(block, /if \(e\.source !== window\.parent\) return;/);
});

test('shell side handles the same directory message family', () => {
  const shell = fs.readFileSync(path.join(root, 'public', 'js', 'app-view.js'), 'utf8');
  assert.match(shell, /handleDirectoryBridgeMessage/);
  assert.match(shell, /__usernode_directory/);
  assert.match(shell, /\/api\/app-directory\/users\/lookup/);
  assert.match(shell, /\/api\/app-directory\/users\/search/);
  // Both iframes are accepted — the staging one is the ONLY way handle
  // lookup is exercisable in a PR preview (no platform token there).
  const relay = shell.slice(
    shell.indexOf('async handleDirectoryBridgeMessage'),
    shell.indexOf('── Issue-state snapshots')
  );
  assert.ok(relay.length > 0);
  assert.match(relay, /frameId !== 'app-iframe' && frameId !== 'staging-iframe'/);
  assert.match(relay, /AppView\._bridgeRequest\(e, frameId\)/);
  // Session-authenticated, same-origin — the bridge holds no credential.
  assert.match(relay, /credentials: 'same-origin'/);
  // Wired into the single top-level message listener.
  assert.match(shell, /AppView\.handleDirectoryBridgeMessage\(e\)/);
});

test('shell side handles the same LLM message family', () => {
  const shell = fs.readFileSync(path.join(root, 'public', 'js', 'app-view.js'), 'utf8');
  assert.match(shell, /handleLlmBridgeMessage/);
  assert.match(shell, /__usernode_llm/);
  assert.match(shell, /'request-access'/);
  assert.match(shell, /'get-access'/);
  assert.match(shell, /'get-usage'/);
  // The usage reply shape the bridge's getLlmUsage() resolves with.
  assert.match(shell, /spentCentsToday/);
  assert.match(shell, /showLlmConsentModal/);
});

// #1909: the relay's source gate. The shell owns THREE app frames
// (SAFE_AREA_FRAME_IDS) and this family used to carry its own two-entry
// copy of that list, so a `requestLlmAccess()` from the landing viewer was
// dropped before the ack — no dialog, and the bridge rejecting 15s later
// as "not running inside the platform". The executed proof is in
// tests/dev-modals-render.test.js; these pin the shape it relies on.
test('the LLM relay answers every frame the shell owns, and always answers', () => {
  const shell = fs.readFileSync(path.join(root, 'public', 'js', 'app-view.js'), 'utf8');
  const relay = shell.slice(
    shell.indexOf('async handleLlmBridgeMessage'),
    shell.indexOf('── App file storage relay')
  );
  assert.ok(relay.length > 0);
  // One list, one lookup — not a second allow-list to forget a frame in.
  assert.match(relay, /AppView\.ownedFrameFor\(e\.source\)/);
  assert.doesNotMatch(relay, /getElementById\('app-iframe'\)/,
    'the frames come from SAFE_AREA_FRAME_IDS, not from a private copy');
  assert.match(shell, /ownedFrameFor\(source\) \{[\s\S]{0,400}?AppView\.SAFE_AREA_FRAME_IDS\.find/);
  // The app is named per FRAME: appData is the App tab's record and is null
  // on the landing screen, which keeps its own (see mountViewerCover).
  assert.match(relay, /AppView\._bridgeRequest\(e, frameId\)/);
  assert.match(relay, /const slug = bridge\.slug/);
  assert.match(shell, /AppView\._viewerApp = \{ frame: iframe, slug:/);
  // Ack BEFORE anything that can decline to answer: a request the shell has
  // recognised must never be left to time out as "there is no shell here".
  assert.ok(relay.indexOf("__usernode_llm: 'ack'") < relay.indexOf('const slug = bridge.slug'),
    'the ack precedes refusing an unidentified app');
  assert.match(relay, /reply\(null, PlatformI18n\.t\('changes:bridge\.appNotIdentified'\)\)/);
  assert.equal(message('changes:bridge.appNotIdentified'), 'This app could not be identified. Reopen it and try again.');
  assert.match(relay, /PlatformI18n\.t\('changes:bridge\.llmSignedOut'\)/);
  assert.equal(message('changes:bridge.llmSignedOut'), 'Sign in to Homeroom to give an app access to AI.');
  // Session-authenticated, same-origin — the bridge holds no credential.
  assert.match(relay, /credentials: 'same-origin'/);
});

// The Homeroom button on an app opened at its own address (#3657, which
// replaced #2705's bottom-left mark). Shown only on a production app host
// (one clean label under the deployment's apps domain), top frame, no native
// channel, not the platform's own document. Persistent, small, and drawn in
// a closed shadow root.
//
// These are source-text assertions, which is exactly what let the
// original pill's defect through. The BEHAVIOUR (which hostnames draw a
// button, what the panel holds, where it links) is pinned in
// tests/bridge-platform-mark.test.js, which runs the block against a fake
// DOM.
test('hosted bridge draws the Homeroom button on an app opened at its own address', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /__un-platform-link/);
  // Where the platform is comes from the platform's own document on this
  // origin, never from the hostname alone or from the app.
  assert.match(bridge, /"\/usernode-bridge\/v1\/platform\.json"/);
  // The app inside Homeroom: https://<platform>/?...#app/<slug>.
  assert.match(bridge, /"#app\/" \+ slug/);
  // Staging previews (<slug>--s<id>) must not get the button.
  assert.match(bridge, /label\.indexOf\("--"\) !== -1/);
  // Never inside the platform iframe or the Flutter WebView.
  assert.match(bridge, /_inIframe \|\| _hasNativeChannel/);
  // Nor on the platform's own top-frame document (frontend/src/head.html).
  assert.match(bridge, /window\.__usernodePlatformShell/);
  // Out of the app's reach.
  assert.match(bridge, /attachShadow\(\{ mode: "closed" \}\)/);
  // Nothing about it is remembered between loads.
  assert.doesNotMatch(bridge, /__un_platform_link_dismissed/);
  assert.doesNotMatch(bridge, /sessionStorage[^\n]*platform_link/i);
  // An app that still names a host in its tag gets that name checked.
  assert.match(bridge, /document\.currentScript/);
  // The mark rides the centrally hosted asset prefixes.
  assert.match(bridge, /"\/usernode-bridge\/v1\/homeroom-mark\.png"/);
});

// External links can only leave the app's webview through the system
// browser (#1312): iOS App-Bound Domains refuse an in-page navigation to
// any non-bound domain, anchors and window.open alike. The native
// openExternal handler is pre-existing v1 — this pins the web wrapper that
// was never exposed, and the contract nav-link.js's external-link routing
// depends on.
test('hosted bridge exposes openExternal for the trip out of the webview', () => {
  const bridge = readBridge(versionedBridgePath);

  assert.match(bridge, /window\.usernode\.openExternal = function \(url\)/);
  // http/https only, enforced before the channel is touched — same rule
  // NATIVE-BRIDGE.md states for the native side.
  assert.match(bridge, /openExternal requires an http\(s\) URL/);
  // REJECTS on non-native and on old builds (no-op-proof, like
  // openNativeScreen) so callers can fall back to plain anchor behaviour.
  assert.match(bridge, /openExternal is only available inside the Usernode mobile app\./);
  assert.match(bridge, /openExternal is not supported by this app build/);
  assert.match(bridge, /callNative\("openExternal", \{ url: parsed \}\)/);
});
