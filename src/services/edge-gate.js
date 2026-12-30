'use strict';

const { readSessionCookie } = require('./browser-session-cookies');

// The app-host gate: who may load an app at its own address, and as whom.
//
// Every request to an app host (<slug>.<apps domain>) or a preview host
// (<slug>--s<id>.<apps domain>) is checked here before it reaches the app.
// Two edges ask:
//
//   * Caddy (the standalone deployment) forward_auths each request to
//     GET /__caddy/access (src/routes/internal.js mounts handleAccess).
//   * On Kubernetes, the app-host gate proxy (scripts/app-gate.js) sits in
//     front of every app's Service and asks the same route over the cluster
//     network, adding `X-Usernode-Gate: kubernetes` so the answer also names
//     the app's Service (`X-Usernode-Upstream`).
//
// One decision, two transports. A 2xx answer lets the request through; any
// other answer (a redirect that sets a cookie, a 404) is what the visitor
// gets instead, verbatim.
//
// ── Signing in at the app's own address (#3657) ─────────────────────────
//
// The platform's session cookie is host-only on the platform host, and must
// stay so: an app runs code its community wrote, and must never see the
// platform credential. So a top-level visit to a production app host with no
// app-host cookie is sent to the apex (/__access/authorize, routes/apps.js),
// where the session IS readable:
//
//   * signed in and allowed to view the app: the apex sends the browser back
//     to https://<host>/__usernode_access with a sign-in CODE. The code is an
//     EDGE_JWT_SECRET token good for one minute, bound to the host, the app,
//     the user and the platform session (`sid`, a SHA-256 of the session
//     token), and SINGLE-USE: its `jti` is recorded the first time it is
//     redeemed (edge_grant_redemptions) and refused after that. The gate
//     trades it for an HttpOnly, Secure, host-only (`__Host-`), SameSite=Lax
//     cookie and redirects to the same-host path the visitor asked for, with
//     the code gone from the address.
//   * the code is also bound to the BROWSER that started the hop, the way
//     OAuth's `state` is: starting the hop sets a random value in a
//     five-minute, HttpOnly, host-only cookie here (`state` in cookieNames)
//     and sends only its SHA-256 to the apex, which writes it into the code
//     (`state` claim). The callback trades a code only in the browser that
//     holds the matching cookie, before it spends the code, and clears the
//     cookie once its hop is over. Without it, somebody could run the hop
//     with their OWN session and send the code to another person's browser,
//     which would then be signed in to the app as them (login CSRF). The
//     cookie is stripped from what the app receives, like the others.
//   * not signed in, public app: the apex sends the browser back with a
//     one-minute "anonymous" token instead, which the gate turns into a
//     ten-minute marker so it stops asking; the visitor sees what they see
//     today.
//   * not signed in (private app), or not allowed: the platform's chromeless
//     view of the app, exactly as before.
//
// With a live cookie the gate hands the app the identity it already knows how
// to read: a fresh RS256 app identity token (the same one /api/iframe-token
// mints), in `X-Usernode-Identity` on the 2xx. The edge copies it onto the
// request as `x-usernode-token` (Caddyfile; scripts/app-gate.js), and strips
// the gate's own cookies from what the app receives. The cookie is only good
// while the platform session it came from is: signing out of Homeroom signs
// out of every app host.
//
// ── Identity only where it is safe ──────────────────────────────────────
//
// Sibling apps share a registrable domain, so SameSite=Lax does not stop a
// sibling app's page from making the browser send this cookie. Identity is
// therefore added only for requests the app's own page made, or a person
// made by navigating (identityAllowed): same-origin or user-initiated
// fetches, top-level GET navigations, WebSocket handshakes whose Origin is
// the app host itself, and writes whose Origin is the app host itself. A
// write to a private app that carries only the cookie and comes from
// anywhere else is refused outright.
//
// Previews never get identity from the cookie: a preview runs unreviewed
// code, and the token it would receive is good for the production app too.
// Previews keep the behaviour they had (members-only for private apps).
//
// ── A preview's identities are its own ──────────────────────────────────
//
// The shell frames a preview with a PREVIEW identity (/api/iframe-token
// `preview=1`), signed with the preview key the production app never
// trusts (platform-jwt.js, "Preview identities: a key of their own"). So
// each host takes only its own kind: an app identity on a preview host
// (`?token=`, `x-usernode-token`, the frame door's `frame=`) is checked
// against the preview key alone, and on a production host against the
// production key alone. And a preview host never lets a production
// identity through in its address, whatever the app's visibility: the
// preview's code would read it, and it is good on the production app. Such
// a request (a shell tab from before this rule, or a path that forgot) is
// refused before the preview sees it.
//
// ── Guests (P15) ────────────────────────────────────────────────────────
//
// Every view-public app (a public community's, or a public app with
// invite-only building) is open to people with no Homeroom account, at its
// own production address only:
//
//   * a visitor counts as a guest only when the request carries no
//     credential at all: one that carries the iframe token, the
//     `x-usernode-token` header or an Authorization header goes to the app
//     untouched, as it always did, valid or not;
//   * such a visitor's requests carry a GUEST token (platform-jwt
//     signGuestToken: audience `usernode:app:<id>:guest`, `pur: 'guest'`,
//     `guest: true`, no id or username), under the same same-origin rules
//     as a person's identity. No verifier written for a person's token
//     accepts it, so an app that has not learned about guests treats them
//     as the signed-out visitor it already saw;
//   * every write they make from a browser (POST, PUT, PATCH, DELETE with
//     an Origin or Sec-Fetch-Site) is refused here with 401 and JSON
//     `{ error: 'account_required' }`, which the bridge turns into a
//     "Make an account to continue" sheet. A server-to-server call (a
//     webhook: neither header) is the app's to answer, as before;
//   * a readable, host-only hint cookie tells the bridge to show its
//     "You're looking around" strip. It grants nothing.
//
// Never on a preview, and on a private app only through a public link.
//
// ── A private app's public link (docs/plans/community-apps.md) ──────────
//
// A community may let people with no account look at one of its private
// apps (services/app-links.js). Two kinds, both read again on every request
// (`vis.links`), so turning one off closes it for everybody at once:
//
//   * 'address': the app's own address opens to anybody, as a public app's
//     does. A visit still makes the sign-in hop first, so a member who is
//     signed in to Homeroom is a member here;
//   * 'code': /s/<code> on Homeroom sends the browser here with a one-minute
//     pass (?link=), traded for a cookie that names the link's row and
//     nobody (`link` in cookieNames). Without it the app is as closed as
//     any private one.
//
// Either way the visitor is a guest: the guest token, no identity, and every
// write refused, a server's as well as a browser's. A member's credential is
// always read first. `look` is a member seeing what a visitor would: for ten
// minutes a direct visit is treated as a visitor's, link or no link.
// `/__usernode_access?account=signup|signin&next=` sends the visitor to the
// platform's sign-up or sign-in, which brings them back through the
// authorize hop, signed in.
//
// ── A member's own assistant (personal access tokens) ───────────────────
//
// A request with no browser behind it (an MCP client, a script) can carry a
// member's personal access token as `Authorization: Bearer hrat_…`
// (services/app-access-tokens.js). The gate checks it on every request and
// lets it through as that member only on a path the app declared in
// dapp.json (`agentPaths`), at the production address, while the token is
// live and its owner is still a member who may see the app. So a private
// app stays closed to everybody else, and the app itself never meets a
// caller Homeroom has not vouched for. Any refusal is one bare 401.
//
// The same path opens to an assistant its owner approved in a browser
// (services/app-agent-oauth.js): the 401 on a declared path names the
// document, on Homeroom's own address, that says where to ask; the member
// approves on Homeroom; and the assistant's hour-long token (`hrao_…`) is
// checked here like a personal one.
//
// APP_HOST_SIGNIN=off turns the sign-in half off (no hop for public apps, no
// identity from the cookie, no guests, the chromeless view for a direct visit
// to a private app) while keeping everything else.
//
// ── Homeroom's frame from another site (browser-site-isolation, step 4) ──
//
// Once apps live on a registrable domain of their own (<slug>.onhomeroom.app
// framed by app.onhomeroom.com), the shell's frame is a cross-site frame. A
// SameSite=Lax cookie is never sent there, and with third-party cookies
// blocked (Safari always, Chrome when asked) no unpartitioned cookie is kept
// there at all. So the door a frame's `?token=` opens would close again on
// its first stylesheet, and the sign-in hop could not run inside the frame
// (its state cookie is a third-party cookie, and the platform session must
// never be widened to reach it). For a frame on another site, decided from
// the configured hosts (framesCrossSite), never from a header:
//
//   * the door cookie a frame's token opens is PARTITIONED (CHIPS:
//     `SameSite=None; Secure; Partitioned`, same `__Host-` name). The browser
//     keeps it only under the top-level site that framed the app, so it is
//     sent on the frame's own assets, fetches, WebSocket handshakes and
//     navigations, inside Homeroom only. It is door-only like before: no
//     platform session behind it and no identity from it; the app's identity
//     is still the token it forwards. Chrome 114+, Firefox 141+ and Safari
//     26.2+ keep it with third-party cookies blocked. A top-level visit and
//     the same-site layout keep the Lax cookie exactly as before.
//   * a frame navigation that arrives with nothing valid (an offline app's
//     tokenless address, a door that ran out, a reload) is answered with the
//     frame door page instead of the hop: a small page that asks the shell,
//     by postMessage to the platform's origin only, for a fresh token for
//     the app its frame shows (public/js/app-view.js
//     handleFrameDoorMessage), and trades it at CALLBACK_PATH?frame= for the
//     partitioned door, then goes on to the page it was asked for with its
//     address and fragment intact. The shell answers only a frame it owns,
//     only for that frame's own app, and only to the origin the frame was
//     pointed at.
//   * a browser that keeps no cookie in such a frame at all (Safari 18.5 to
//     26.1, where WebKit had partitioned cookies switched off) comes back
//     from either path without the door. The fallback offers a direct visit
//     to set up a separate access cookie, then requests storage on a tap
//     inside the frame. It can also open the app directly in its own tab.
//
// ── Apps made on the new framework (framework v2, step 2) ───────────────
//
// An app with `apps.framework = 2` has no code of its own to check a token,
// so for it this decision settles who is asking on every path, and the
// person rides only in the pass (framework2-platform/decision.js):
//
//   * a token the request carries (the frame's `?token=`, or the
//     `x-usernode-token` header the SDK sends on every call) is verified
//     here, on a public app too, where an old app's request passes with it
//     untouched; one that does not verify is no credential at all;
//   * on a private app the frame's token is read before the storage cookie,
//     which never names the person (the cookie alone would make every SDK
//     call a guest's);
//   * the cookie names the person where it would give an old app the
//     identity (identityAllowed), and a preview's frame token names them on
//     the preview, since what reaches the preview is a pass, never a token;
//   * every allowed request is answered by framework2-platform/decision.js `answer`:
//     the release, the oldest API version it serves, and only the pass for
//     the kind of path asked. No identity token is ever minted for it.
//
// Every other step (the hop, the doors, the frame door page, refusals) is
// the same for these apps as for any other.

const crypto = require('crypto');
const platformJwt = require('./platform-jwt');
const offlineCache = require('./offline-cache');
const appAccess = require('./app-access');
const accessTokens = require('./app-access-tokens');
const appAgent = require('./app-agent-oauth');
const log = require('./logger');
const { USERNODE_DOMAIN } = require('./caddy');
const { appHostIsIsolated } = require('./browser-site-isolation');
const framework2 = require('../framework2-platform/decision');

const CALLBACK_PATH = '/__usernode_access';
// Where a client may look for the document naming who gives out tokens for
// an address (RFC 9728).
const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
const STORAGE_SETUP_PATH = '/__usernode_access/storage';
const STORAGE_COOKIE = '__Host-usernode_embed';
// Appended when the gate redirects to itself to set a cookie from an iframe
// token, or to stop a loop: a request that carries it is never redirected
// again.
const RETRY_MARKER = '__ua';
// How long a "no Homeroom session here" answer is believed.
const ANON_TTL_S = 10 * 60;
// Identity tokens are minted per (app, user) and reused for this long; each
// lives an hour, so a reused one always has most of its life left.
const IDENTITY_REUSE_MS = 5 * 60 * 1000;
// A live session is believed for this long, so logging out takes effect
// on every app host within it.
const SESSION_CACHE_MS = 30 * 1000;
const CACHE_MAX = 5000;

// The non-admin capture fixture (services/visuals.js CAPTURE_USERNAME):
// screenshots of a private app's PREVIEW sign in as it. Pinned to the same
// literal by tests/edge-gate.test.js.
const CAPTURE_USERNAME = 'usernode-capture';

const SAFE_METHODS = new Set(['GET', 'HEAD']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// How long the readable guest hint lasts. Signing in clears it.
const GUEST_HINT_TTL_S = 12 * 60 * 60;
// How long a sign-in hop's state cookie lives: the hop itself is three
// redirects. Signing up or in on the platform first (the bridge's account
// buttons) can take a person much longer, so that hop's state lives longer.
const STATE_TTL_S = 5 * 60;
const ACCOUNT_STATE_TTL_S = 30 * 60;
// The state cookie's value is 32 random bytes and the address carries its
// SHA-256: both are 43 base64url characters.
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;

const ACCOUNT_REQUIRED = Object.freeze({
  error: 'account_required',
  message: 'Make an account to continue.',
});

function secureCookies() {
  return process.env.NODE_ENV === 'production';
}

// `__Host-` cookies can only be set by the host itself, over HTTPS, for
// path `/`, with no Domain attribute, so a sibling app cannot plant one
// ("cookie tossing"). Plain HTTP dev boxes cannot use the prefix.
function cookieNames() {
  return secureCookies()
    ? { access: '__Host-usernode_access', anon: '__Host-usernode_anon', guest: '__Host-usernode_guest', state: '__Host-usernode_state', link: '__Host-usernode_link' }
    : { access: '__usernode_access', anon: '__usernode_anon', guest: '__usernode_guest', state: '__usernode_state', link: '__usernode_link' };
}

function signinEnabled() {
  return String(process.env.APP_HOST_SIGNIN || 'on').trim().toLowerCase() !== 'off';
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function parseUriQuery(uri) {
  try { return new URL('http://x' + uri).searchParams; } catch { return new URLSearchParams(); }
}

function uriPath(uri) {
  const q = String(uri || '/').indexOf('?');
  return q === -1 ? String(uri || '/') : String(uri).slice(0, q);
}

// Where to send the browser after a sign-in hop: a same-host relative path,
// never absolute or protocol-relative, so the hop is never an open redirect.
// No backslashes (some browsers read them as `/`), no control characters, no
// fragment, bounded, and never the callback itself.
function safeNext(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) return '/';
  if (raw.length > 2048 || /[\\\u0000-\u001f\u007f\s]/.test(raw)) return '/';
  const next = raw.split('#')[0];
  if (uriPath(next) === CALLBACK_PATH) return '/';
  return next || '/';
}

// The apex hop's address. `state` is the SHA-256 of this browser's state
// cookie (hopStateDigest), never the cookie's value; without one the apex
// mints no code. `visitor` says this browser may look around a private app
// without an account, so the apex sends it back rather than away; it is a
// hint, and the gate decides again.
function authorizeUrl(host, next, state = null, visitor = false) {
  return `https://${USERNODE_DOMAIN}/__access/authorize`
    + `?host=${encodeURIComponent(host)}&next=${encodeURIComponent(next)}`
    + (state ? `&state=${encodeURIComponent(state)}` : '')
    + (visitor ? '&visitor=1' : '');
}

// ── The sign-in hop's state (see the header) ─────────────────────────────
function newHopState() {
  return crypto.randomBytes(32).toString('base64url');
}

function hopStateDigest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('base64url');
}

function wellFormedState(value) {
  return typeof value === 'string' && STATE_RE.test(value);
}

// Does the state cookie this browser holds match the code's claim?
function stateMatches(cookieValue, claimed) {
  if (!wellFormedState(cookieValue) || !wellFormedState(claimed)) return false;
  const held = Buffer.from(hopStateDigest(cookieValue));
  const named = Buffer.from(claimed);
  return held.length === named.length && crypto.timingSafeEqual(held, named);
}

// The platform shell's chromeless view of the app: where a visitor the app
// host cannot sign in has always been sent. The path rides as the
// fragment's final `?path=`, verbatim, which the shell validates (the same
// shape the Caddyfile's 401 rescue writes).
function chromelessUrl(slug, next = '/') {
  const base = `https://${USERNODE_DOMAIN}/#app/${slug}/full`;
  return next && next !== '/' ? `${base}?path=${next}` : base;
}

function storageSetupUrl(next) {
  return `${STORAGE_SETUP_PATH}?next=${encodeURIComponent(next)}`;
}

function appReturnPath(next) {
  if (uriPath(next) !== STORAGE_SETUP_PATH) return next;
  const requested = frameDoorNext(parseUriQuery(next).get('next'));
  const pathname = uriPath(requested);
  if (pathname === STORAGE_SETUP_PATH) return '/';
  const params = parseUriQuery(requested);
  params.delete('un-build');
  params.delete('un-theme');
  return params.size ? `${pathname}?${params}` : pathname;
}

function withRetryMarker(uri) {
  return `${uri}${uri.includes('?') ? '&' : '?'}${RETRY_MARKER}=1`;
}

function header(headers, name) {
  const v = headers?.[name];
  return typeof v === 'string' ? v : '';
}

function isWebSocketUpgrade(headers) {
  return header(headers, 'upgrade').toLowerCase() === 'websocket'
    || !!headers?.['sec-websocket-key'];
}

// A person navigating the whole tab: a typed address, a link, a bookmark.
// `Sec-Fetch-Dest: document` is only ever sent on a top-level navigation
// (iframe loads say `iframe`, assets `script`/`style`/`image`, fetches
// `empty`; tools send nothing), which is the same test the Caddyfile's 401
// rescue uses.
function isTopLevelNavigation(headers, method) {
  return SAFE_METHODS.has(method)
    && header(headers, 'sec-fetch-dest').toLowerCase() === 'document';
}

// A request that may be a person's navigation, and so may start a sign-in
// hop with its state: a top-level visit, a frame's navigation (a private
// app in Homeroom's frame whose door cookie ran out signs in again inside
// the frame), or a read from a browser that sends no Fetch Metadata at all
// (an old one's visit). A fetch, an asset or a WebSocket never sets the
// state cookie, so polling in one tab, or a sibling app's <img>, cannot
// overwrite the state of a hop in flight; their trip to the apex carries no
// state and gets no code, which a request that is not a visit could not
// have used anyway. A sibling app can frame one to restart a hop, which
// costs the other hop one retry and grants nothing: the code still only
// works in the browser holding its state.
function mayStartHop(headers, method) {
  if (!SAFE_METHODS.has(method) || isWebSocketUpgrade(headers)) return false;
  const dest = header(headers, 'sec-fetch-dest').toLowerCase();
  return dest === 'document' || dest === 'iframe' || dest === '';
}

function selfOrigins(host) {
  const origins = [`https://${host}`];
  if (!secureCookies()) origins.push(`http://${host}`);
  return origins;
}

// May this request carry the visitor's identity to the app? See the header.
function identityAllowed({ method, headers, host }) {
  const site = header(headers, 'sec-fetch-site').toLowerCase();
  const origin = header(headers, 'origin');
  const own = selfOrigins(host);
  if (isWebSocketUpgrade(headers)) return own.includes(origin);
  if (SAFE_METHODS.has(method)) {
    if (site === 'same-origin' || site === 'none') return true;
    if (isTopLevelNavigation(headers, method)) return true;
    if (!site) return !origin || own.includes(origin);
    return false;
  }
  if (!own.includes(origin)) return false;
  return !site || site === 'same-origin';
}

// A write that comes from the app's own page.
function sameOriginWrite({ headers, host }) {
  const origin = header(headers, 'origin');
  if (!selfOrigins(host).includes(origin)) return false;
  const site = header(headers, 'sec-fetch-site').toLowerCase();
  return !site || site === 'same-origin';
}

// ── Frames on another site (see the header) ────────────────────────────────

// Does the platform frame `host` from another site? Only a definite yes:
// their ICANN registrable domains differ (browser-site-isolation.js), which
// every browser agrees is cross-site. Today's layout, apps under the
// platform's own domain, answers no.
const crossSiteHosts = new Map(); // host -> boolean
function framesCrossSite(host) {
  let answer = crossSiteHosts.get(host);
  if (answer === undefined) {
    answer = appHostIsIsolated(host, String(USERNODE_DOMAIN).replace(/:\d+$/, ''));
    if (crossSiteHosts.size >= CACHE_MAX) crossSiteHosts.clear();
    crossSiteHosts.set(host, answer);
  }
  return answer;
}

// A frame loading a document: Homeroom's frame, or a frame the app's own
// page navigates. Never a top-level visit, an asset, a fetch or a socket.
function isFrameNavigation(headers, method) {
  return SAFE_METHODS.has(method) && !isWebSocketUpgrade(headers)
    && header(headers, 'sec-fetch-dest').toLowerCase() === 'iframe';
}

// The frame door page, as JSON inside a script: never a `</script>`.
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

// The page a frame on another site gets when it holds no door (see the
// header): it asks the shell for a token and trades it for the door, or,
// `blocked` (this browser keeps no cookie in the frame) or when nobody
// answers, says the app cannot open here and offers it in a tab of its own.
// English in code like the gate's other pages: it loads no shell bundle.
function frameDoorPage({ platformOrigin, next, blocked, nonce, storageSetup }) {
  const text = {
    title: 'This app can’t open here',
    body: 'This browser keeps the app from signing in inside Homeroom. It works in a tab of its own.',
    open: 'Open in a new tab',
  };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${text.title}</title>
<style nonce="${nonce}">
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:15px/1.4 system-ui,-apple-system,sans-serif;background:transparent;color:#18181b}
@media (prefers-color-scheme:dark){body{color:#f4f4f5}}
main{max-width:22rem;padding:24px;text-align:center}
main[hidden]{display:none}
h1{font-size:17px;margin:0 0 8px}
p{margin:0 0 16px;opacity:.75}
a,button{display:inline-block;border:0;padding:10px 16px;border-radius:999px;background:#2563eb;color:#fff;text-decoration:none;font:inherit;font-weight:600}
#storage:not([hidden]){display:grid;justify-items:center;gap:10px;margin-bottom:12px}
</style></head>
<body><main id="blocked"${blocked ? '' : ' hidden'}><h1 id="door-title">${text.title}</h1><p id="door-description">${text.body}</p>
    ${storageSetup ? `<div id="storage" hidden>
      <p>Set up access for this app, then continue here.</p>
      <a href="${storageSetup}" target="_blank" rel="noopener">Set up access</a>
      <button id="continue" type="button">Continue in Homeroom</button>
      <p id="storage-status" role="status"></p>
    </div>` : ''}
<a href="${next.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" target="_blank" rel="noopener">${text.open}</a></main>
<script nonce="${nonce}">
(function () {
  var platform = ${scriptJson(platformOrigin)};
  var nonce = ${scriptJson(nonce)};
  var callback = ${scriptJson(CALLBACK_PATH)};
  var retryMarker = ${scriptJson(RETRY_MARKER)};
  var storage = document.getElementById('storage');
  if (storage && window.parent !== window && typeof document.requestStorageAccess === 'function') {
    storage.hidden = false;
    document.getElementById('door-title').textContent = 'Open this app in Homeroom';
    document.getElementById('door-description').hidden = true;
    var button = document.getElementById('continue');
    var status = document.getElementById('storage-status');
    button.addEventListener('click', function () {
      button.disabled = true;
      status.textContent = 'Requesting access…';
      document.requestStorageAccess().then(function () {
        var params = new URLSearchParams(location.search);
        params.delete(retryMarker);
        var search = params.toString();
        location.replace(location.pathname + (search ? '?' + search : '') + location.hash);
      }, function () {
        button.disabled = false;
        status.textContent = 'Set up access first, or open this app in a new tab.';
      });
    });
  }
  var settled = false;
  function show() {
    if (settled) return;
    settled = true;
    document.getElementById('blocked').hidden = false;
  }
  if (${blocked ? 'true' : 'false'} || window.parent === window) return show();
  window.addEventListener('message', function (e) {
    if (settled || e.source !== window.parent || e.origin !== platform) return;
    var d = e.data;
    if (!d || d.__usernode_frame_door !== 'token' || d.nonce !== nonce) return;
    if (typeof d.token !== 'string' || !d.token) return show();
    settled = true;
    // The fragment rides along: redirects keep it, so the page asked for
    // gets back its own (an offline app's #un-token=, a client route).
    location.replace(callback + '?frame=' + encodeURIComponent(d.token)
      + '&next=' + encodeURIComponent(location.pathname + location.search) + location.hash);
  });
  try { window.parent.postMessage({ __usernode_frame_door: 'open', nonce: nonce }, platform); } catch (e) { return show(); }
  setTimeout(show, 10000);
})();
</script></body></html>`;
}

function storageSetupPage(nonce) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open this app in Homeroom</title>
<style nonce="${nonce}">
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif}
main{max-width:24rem;padding:24px;text-align:center}
button{border:0;border-radius:999px;padding:10px 16px;background:#2563eb;color:#fff;font:inherit;font-weight:600}
</style></head><body><main>
<h1>Open this app in Homeroom</h1>
<p>Return to Homeroom, then tap Continue in Homeroom to open the app there.</p>
<form method="post"><button type="submit">Return to Homeroom</button></form>
</main></body></html>`;
}

// Every gate cookie name, in either spelling, for stripping before the app.
// (The guest hint is not one: the bridge reads it on the app's own page.)
const GATE_COOKIE_RE = /^(?:__Host-usernode|__usernode)_(?:access|anon|state|embed|link)$/;

// The Cookie header minus the gate's own cookies (scripts/app-gate.js; the
// Caddyfile does the same with a header_up replacement).
function stripGateCookies(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return '';
  return cookieHeader.split(';')
    .map((part) => part.trim())
    .filter((part) => part && !GATE_COOKIE_RE.test(part.split('=')[0].trim()))
    .join('; ');
}

// ── Bounded TTL caches ────────────────────────────────────────────────────
function boundedSet(map, key, value) {
  if (map.size >= CACHE_MAX) map.clear();
  map.set(key, value);
}

const liveSessions = new Map();      // `${sid}:${uid}` -> at
const guestTokens = new Map();       // appId -> { at, token }
const identities = new Map();        // `${appId}:${uid}` -> { at, token }
const upstreams = new Map();         // host -> { at, name }
let captureId = { at: 0, id: null };

function resetCachesForTest() {
  liveSessions.clear(); identities.clear(); upstreams.clear();
  guestTokens.clear(); crossSiteHosts.clear(); appAccess.resetOfflineOptOutsForTest?.();
  captureId = { at: 0, id: null };
  framework2.resetForTest();
}

// Is the platform session this cookie came from still live? Signing out
// deletes the session row, so the answer turns false within SESSION_CACHE_MS.
async function sessionLive(pool, sid, uid) {
  if (typeof sid !== 'string' || !/^[0-9a-f]{64}$/.test(sid) || !Number.isInteger(uid)) return false;
  const key = `${sid}:${uid}`;
  const at = liveSessions.get(key);
  if (at && Date.now() - at < SESSION_CACHE_MS) return true;
  const { rows } = await pool.query(
    `SELECT 1 FROM sessions
      WHERE encode(sha256(token::bytea), 'hex') = $1
        AND user_id = $2
        AND expires_at > NOW()
      LIMIT 1`,
    [sid, uid]
  );
  if (!rows.length) { liveSessions.delete(key); return false; }
  boundedSet(liveSessions, key, Date.now());
  return true;
}

// Record a code's jti. True only for the first redemption, on any process.
async function redeemOnce(pool, jti, expSeconds) {
  if (typeof jti !== 'string' || !/^[0-9a-f]{32}$/.test(jti)) return false;
  if (!Number.isFinite(expSeconds)) return false;
  const { rows } = await pool.query(
    `WITH purge AS (
       DELETE FROM edge_grant_redemptions
        WHERE jti IN (SELECT jti FROM edge_grant_redemptions
                       WHERE expires_at < NOW() LIMIT 100)
     )
     INSERT INTO edge_grant_redemptions (jti, expires_at)
     VALUES ($1, to_timestamp($2))
     ON CONFLICT (jti) DO NOTHING
     RETURNING jti`,
    [jti, expSeconds]
  );
  return rows.length === 1;
}

// The app identity token for this user and app: the same claims
// /api/iframe-token signs (server.js), reused for a few minutes. None for a
// PROVISIONAL handle on a public app (`publicApp`): the person has not
// picked the username a public place shows (services/usernames.js), so the
// app sees a visitor until they do, as /api/iframe-token's refusal does.
async function mintIdentity(pool, appId, uid, { publicApp = false, platformPreview = false, agent = false } = {}) {
  const key = `${appId}:${uid}:${platformPreview}:${agent}`;
  const hit = identities.get(key);
  if (hit && Date.now() - hit.at < IDENTITY_REUSE_MS) return hit.token;
  const { rows } = await pool.query(
    `SELECT id, username, usernode_pubkey, locale, is_synthetic,
            username_provisional_since IS NOT NULL AS provisional
       FROM users WHERE id = $1`,
    [uid]
  );
  const user = rows[0];
  if (!user || user.is_synthetic) return null;
  if (publicApp && user.provisional === true) return null;
  const identity = { id: user.id, username: user.username,
    usernode_pubkey: user.usernode_pubkey || null, locale: user.locale || null };
  const token = platformJwt.signAppIdentityToken({ appId, agent,
    user: platformPreview ? require('./platform-preview-data-policy').previewIdentity(identity) : identity,
  });
  boundedSet(identities, key, { at: Date.now(), token });
  return token;
}

// One guest token per app, reused like a person's identity.
function guestToken(appId) {
  const hit = guestTokens.get(appId);
  if (hit && Date.now() - hit.at < IDENTITY_REUSE_MS) return hit.token;
  const token = platformJwt.signGuestToken({ appId });
  boundedSet(guestTokens, appId, { at: Date.now(), token });
  return token;
}

// A request a browser made: browsers send Origin on every write and
// Sec-Fetch-Site on every request; a server-to-server call sends neither.
function browserRequest(headers) {
  return !!header(headers, 'origin') || !!header(headers, 'sec-fetch-site');
}

// The platform's sign-up or sign-in, coming back through the authorize hop
// to the same page of the app, signed in (auth-screens.js RETURN_TO_PATHS).
function accountUrl(kind, host, next, state = null, visitor = false) {
  const back = `/__access/authorize?host=${encodeURIComponent(host)}&next=${encodeURIComponent(next)}`
    + (state ? `&state=${encodeURIComponent(state)}` : '')
    + (visitor ? '&visitor=1' : '');
  return `https://${USERNODE_DOMAIN}/?return_to=${encodeURIComponent(back)}#${kind === 'signup' ? 'signup' : 'login'}`;
}

async function isCaptureIdentity(pool, uid) {
  if (!Number.isInteger(uid)) return false;
  if (!captureId.at || Date.now() - captureId.at > 5 * 60 * 1000) {
    const { rows } = await pool.query('SELECT id FROM users WHERE username = $1', [CAPTURE_USERNAME]);
    captureId = { at: Date.now(), id: rows[0]?.id ?? null };
  }
  return captureId.id != null && captureId.id === uid;
}

// The Kubernetes Service an app host's requests go to (scripts/app-gate.js).
// The runtime name the platform deployed under, or the name it would have
// derived (services/kubernetes.js appResourceName).
const SERVICE_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
async function upstreamFor(pool, parsed, vis) {
  const hit = upstreams.get(parsed.host);
  if (hit && Date.now() - hit.at < 10_000) return hit.name;
  const { appResourceName } = require('./kubernetes');
  let name = null;
  const preview = parsed.label.match(/^[a-z0-9-]+?--s(\d+)(?:--[a-z0-9]+)?$/);
  if (preview) {
    const sessionId = Number(preview[1]);
    const { rows } = await pool.query(
      'SELECT staging_runtime_name FROM chat_sessions WHERE id = $1 AND app_id = $2',
      [sessionId, vis.appId]
    );
    if (!rows.length) return null;
    name = rows[0].staging_runtime_name
      || appResourceName({ id: vis.appId, slug: parsed.slug }, 'staging', sessionId);
  } else {
    const { rows } = await pool.query('SELECT runtime_name FROM apps WHERE id = $1', [vis.appId]);
    name = rows[0]?.runtime_name || appResourceName({ id: vis.appId, slug: parsed.slug }, 'production');
  }
  if (!SERVICE_NAME_RE.test(String(name || ''))) return null;
  boundedSet(upstreams, parsed.host, { at: Date.now(), name });
  return name;
}

// A preview's Wasm twin (services/wasm-previews.js): what its address
// serves, as the preview machine published it (chat_sessions.wasm_twin), for
// 10 s like the upstream. null when that preview has no twin.
const twins = new Map();
async function twinFor(pool, sessionId, appId) {
  // A project switched off (or a deploy with Wasm previews off) gets no
  // pass, whatever twin its previews still record.
  if (!await require('./wasm-previews').enabledFor(null, pool, appId)) return null;
  const key = `${appId}:${sessionId}`;
  const hit = twins.get(key);
  if (hit && Date.now() - hit.at < 10_000) return hit.twin;
  const { rows } = await pool.query(
    `SELECT cs.wasm_twin, a.name, a.slug FROM chat_sessions cs JOIN apps a ON a.id = cs.app_id
      WHERE cs.id = $1 AND cs.app_id = $2`, [sessionId, appId]);
  const raw = rows[0]?.wasm_twin || null;
  const twin = raw && /^[0-9a-f]{64}$/.test(String(raw.mod || '')) && raw.db
    ? { mod: raw.mod, db: raw.db, env: require('./wasm-previews').twinEnv(rows[0]) } : null;
  boundedSet(twins, key, { at: Date.now(), twin });
  return twin;
}

function cookieOptions(maxAgeSeconds) {
  return {
    httpOnly: true,
    secure: secureCookies(),
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeSeconds * 1000,
  };
}

// The door a token opens. In a frame on another site it is partitioned (see
// the header), the only cookie such a frame can keep; anywhere else it is
// the Lax cookie it has always been. `Partitioned` needs `Secure`, so plain
// HTTP development keeps Lax everywhere.
function doorCookieOptions(host, headers, method) {
  const options = cookieOptions(platformJwt.EDGE_COOKIE_TTL_S);
  if (!secureCookies() || !isFrameNavigation(headers, method) || !framesCrossSite(host)) return options;
  return { ...options, sameSite: 'none', partitioned: true };
}

// Where the frame door page's "Open in a new tab" goes: the page the frame
// asked for, without the token or the loop marker the gate put on it.
function frameDoorNext(uri) {
  const next = safeNext(uri);
  const q = next.indexOf('?');
  if (q === -1) return next;
  const params = new URLSearchParams(next.slice(q + 1));
  params.delete('token');
  params.delete(RETRY_MARKER);
  const rest = params.toString();
  return next.slice(0, q) + (rest ? `?${rest}` : '');
}

function readAccessCookie(req, { host, appId }, name = cookieNames().access) {
  const raw = req.cookies?.[name];
  if (!raw) return null;
  const claims = platformJwt.orNull(() => platformJwt.verifyEdgeCookie(raw));
  if (!claims || claims.host !== host || claims.appId !== appId || !Number.isInteger(claims.uid)) return null;
  if ((claims.storageAccess === true) !== (name === STORAGE_COOKIE)) return null;
  return claims;
}

// Who may look around a private app without an account, and why: 'look' (a
// member, for ten minutes), 'code' (a live code link this browser followed),
// 'address' (the app's address is open), or null.
function visitorOf(req, { host, appId }, vis) {
  const raw = req.cookies?.[cookieNames().link];
  const claims = raw ? platformJwt.orNull(() => platformJwt.verifyEdgeVisitor(raw)) : null;
  if (claims && claims.host === host && claims.appId === appId) {
    if (claims.look === true) return 'look';
    if (claims.linkId != null && claims.linkId === vis.links?.code) return 'code';
  }
  return vis.links?.address ? 'address' : null;
}

function anonMarked(req) {
  return req.cookies?.[cookieNames().anon] === '1';
}

// ── The decision ──────────────────────────────────────────────────────────

// `visitKey` keys the hash a direct visit is counted once by (direct-visits.js).
async function handleAccess(pool, req, res, { visitKey = null } = {}) {
  const rawHost = req.headers['x-forwarded-host'] || req.headers.host;
  const method = String(req.headers['x-forwarded-method'] || 'GET').toUpperCase();
  const uri = typeof req.headers['x-forwarded-uri'] === 'string' && req.headers['x-forwarded-uri']
    ? req.headers['x-forwarded-uri'] : '/';
  const viaKubernetesGate = header(req.headers, 'x-usernode-gate') === 'kubernetes';
  // Caddy's custom-domain site (#4405) cannot derive the container from the
  // host the way the wildcard site's map does, so it asks for it too.
  const viaCaddyCustom = header(req.headers, 'x-usernode-gate') === 'caddy';

  res.set('Cache-Control', 'no-store');
  // A Homeroom host parses with no database work; anything else is a LIVE
  // custom domain (#4405, services/app-domains.js resolveAppHost) or 404.
  // A custom host is the app's production address: never a preview.
  const parsed = await require('./app-domains').resolveAppHost(pool, rawHost);
  if (!parsed) return res.status(404).send('Not found');
  const { slug, host } = parsed;
  const isProduction = parsed.label === slug;

  if (!isProduction && /--s[0-9]+--d[0-9]+$/.test(parsed.label)) {
    return require('../framework2-creation/creator-draft').answer(pool, req, res, {
      host, slug, uri, method, ws: isWebSocketUpgrade(req.headers),
    });
  }
  // This address has no sign-in path and accepts no ordinary preview identity.
  if (!isProduction && /--s[0-9]+--v[0-9]+$/.test(parsed.label)) {
    return require('../framework2-creation/probe-access').answer(pool, res, {
      host, slug, uri, method, authorization: req.headers.authorization, ws: isWebSocketUpgrade(req.headers),
    });
  }
  // A shots run's before or after copy of a new-framework app: it takes the
  // run's own identities only, and answers only while the run is under way.
  if (!isProduction && /--s[0-9]+--[bh][0-9a-f]{8}$/.test(parsed.label)) {
    if (header(req.headers, 'x-usernode-gate') !== 'kubernetes') return res.status(404).send('Not found');
    return require('../framework2-platform/shots').answer(pool, req, res, {
      slug, label: parsed.label, uri, ws: isWebSocketUpgrade(req.headers),
    });
  }
  let vis = await appAccess.getHostVisibility(pool, slug);
  if (!vis) return res.status(404).send('Not found');
  if (vis.suspended) return res.status(403).send('App suspended by moderation');
  // An app made on the new framework (see the header): read with the app's
  // row above, so no other app's decision makes a query it did not make.
  const fw2 = vis.framework === 2;

  const query = parseUriQuery(uri);
  const signin = signinEnabled() && isProduction;
  const topNav = isTopLevelNavigation(req.headers, method);
  const ws = isWebSocketUpgrade(req.headers);
  const names = cookieNames();
  const app = { host, appId: vis.appId };
  const cookie = readAccessCookie(req, app);
  const storageEnabled = secureCookies() && signin && vis.viewPrivate && framesCrossSite(host);
  const visitor = signin && vis.viewPrivate ? visitorOf(req, app, vis) : null;

  // Somebody opening the app at its own address, counted as a total
  // (services/direct-visits.js). Never awaited: the page does not wait.
  const noteVisit = (arrived) => {
    if (!isProduction) return;
    require('./direct-visits').note(pool, req, {
      appId: vis.appId, host, platformHost: USERNODE_DOMAIN, uri, key: visitKey, arrived,
    });
  };

  const redirect = (location) => {
    res.set('Referrer-Policy', 'no-referrer');
    return res.redirect(302, location);
  };

  // A production identity is never handed to a preview (see the header).
  if (!isProduction) {
    const offered = query.get('token');
    if (offered && platformJwt.orNull(
      () => platformJwt.verifyAppIdentityToken(offered, { appId: vis.appId, allowPreview: false })
    )) {
      log.warn('edge-gate', 'Production identity refused on a preview', { host });
      return res.status(403).send('Forbidden');
    }
  }

  // Every sign-in hop starts here. A visit gets a FRESH state each time
  // (never one it already holds, which the app's own code could have
  // planted): its value in the cookie, its SHA-256 in the address. Two tabs
  // that start hops at once overwrite each other's; the loser's code is
  // refused at the callback, which sends it on to its page with the loop
  // marker rather than into another hop (see the callback).
  const startHop = (next, { account = null } = {}) => {
    let state = null;
    if (topNav && !account) noteVisit(false);
    if (mayStartHop(req.headers, method)) {
      const value = newHopState();
      res.cookie(names.state, value, cookieOptions(account ? ACCOUNT_STATE_TTL_S : STATE_TTL_S));
      state = hopStateDigest(value);
    }
    return redirect(account ? accountUrl(account, host, next, state, !!visitor) : authorizeUrl(host, next, state, !!visitor));
  };

  // A frame on another site that holds no door (see the header): the frame
  // door page, which only the platform may frame. 401, so neither edge ever
  // passes the request on to the app.
  const frameDoor = ({ blocked = false } = {}) => {
    const nonce = crypto.randomBytes(16).toString('base64url');
    const platformOrigin = `https://${USERNODE_DOMAIN}`;
    res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; `
      + `style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors ${platformOrigin}`);
    res.set('Referrer-Policy', 'no-referrer');
    const next = frameDoorNext(uri);
    return res.status(401).type('html').send(frameDoorPage({
      platformOrigin, next, blocked, nonce, storageSetup: storageEnabled && storageSetupUrl(next),
    }));
  };
  const crossSiteFrame = isFrameNavigation(req.headers, method) && framesCrossSite(host);
  // Opted-in apps serve the authenticated document with its own startup
  // assets bundled. Every later private request still needs its credential.
  const tokenFrame = crossSiteFrame && vis.viewPrivate && vis.cookieFreeFrame;

  // Every 2xx goes out through here, so what an edge copies onto the
  // request is decided in one place.
  // `person` is read for a new-framework app only: the person a token it
  // carried names, where an old app is handed that token instead.
  const allow = async ({ identityFor = null, guest = false, cacheApp = true, agent = false, person = null, visitor: looking = false } = {}) => {
    // A request that reaches a preview is a use of it: a preview in use
    // does not go to sleep (#6157). At most once a minute per preview, and
    // never awaited.
    // The draft clock reads only the entry document. A normal visitor
    // using the same query string still counts as activity.
    if (topNav && !agent) noteVisit(true);
    const measuring = !isProduction && fw2 && method === 'GET' && uri === '/?un-observe=1&draft-clock=1'
      && await isCaptureIdentity(pool, person);
    if (!isProduction && !measuring) {
      const named = require('./preview-sleep').previewSessionOfHost(host);
      if (named) require('./preview-sleep').touchActivity(pool, named.sessionId, { slug: named.slug }).catch(() => {});
    }
    // A new-framework app (see the header): served on Kubernetes only, by
    // the release and the pass for this kind of path, never an identity.
    if (fw2) {
      if (!viaKubernetesGate) return res.status(404).send('Not found');
      return framework2.answer(pool, res, {
        vis, slug, label: parsed.label, isProduction, uri, ws, cacheApp, person: person ?? identityFor, visitor: looking,
        ...(!agent && !isProduction && WRITE_METHODS.has(method) && req.headers['x-homeroom-visit']
          ? { visit: req.headers['x-homeroom-visit'] } : {}),
      });
    }
    if (identityFor != null) {
      const token = await mintIdentity(pool, vis.appId, identityFor, { publicApp: !vis.viewPrivate, platformPreview: !isProduction && slug === require('./platform-preview-data-policy').PLATFORM_SLUG, agent });
      if (token) res.set('X-Usernode-Identity', token);
    } else if (guest) {
      res.set('X-Usernode-Identity', guestToken(vis.appId));
    }
    if (viaKubernetesGate) {
      // A production app served from Wasm (services/wasm-production.js):
      // production's own runners, with a production pass naming its module
      // and its production database. Its container is held asleep, so this
      // is not a use of it and wakes nothing.
      const served = isProduction ? await require('./wasm-production').servingFor(pool, vis.appId) : null;
      if (served) {
        res.set('X-Usernode-Upstream', require('./wasm-production').RUNNER_NAME);
        res.set('X-Usernode-Runtime', 'wasm');
        res.set('X-Usernode-Pass', require('./wasm-production').signPass({
          appId: vis.appId, moduleHash: served.mod, db: served.db, userId: identityFor, env: served.env,
        }));
        res.set('X-Usernode-Applink', chromelessUrl(slug));
        // Its files' addresses carry a version too, as a container app's do
        // below: the module being served, which is its build exactly (main's
        // commit moves before the module does).
        if (offlineCache.enabled()) res.set(offlineCache.VERSION_HEADER, offlineCache.assetVersion(String(served.mod).slice(0, 12)));
        return res.status(200).send('ok');
      }
      if (isProduction) {
        const runtime = await require('./production-sleep').access(pool, vis.appId, uri, {
          request: { method, userAgent: req.headers['user-agent'], upgrade: ws },
        });
        if (runtime.eligible) res.set('X-Usernode-Runtime-Sleep', runtime.ready ? 'eligible' : runtime.waking ? 'waking' : 'asleep');
        if (!runtime.ready) {
          res.set('Retry-After', '5');
          return res.status(503).json({ error: 'app_starting', message: 'This app is starting. Try again shortly.' });
        }
      }
      // A Wasm twin's address: the runners, with a pass that names its
      // module, its database and who is signed in. The gate passes it on
      // and gives each write an operation ID (scripts/app-gate.js).
      const wasm = !isProduction ? require('./wasm-previews').twinOfLabel(parsed.label) : null;
      if (wasm) {
        const twin = await twinFor(pool, wasm.sessionId, vis.appId);
        if (!twin) return res.status(404).send('Not found');
        res.set('X-Usernode-Upstream', require('./wasm-previews').RUNNER_NAME);
        res.set('X-Usernode-Runtime', 'wasm');
        res.set('X-Usernode-Pass', require('./wasm-previews').signPass({
          appId: vis.appId, sessionId: wasm.sessionId, moduleHash: twin.mod, db: twin.db, userId: identityFor, env: twin.env,
        }));
        return res.status(200).send('ok');
      }
      const upstream = await upstreamFor(pool, parsed, vis);
      if (!upstream) return res.status(404).send('Not found');
      res.set('X-Usernode-Upstream', upstream);
      if (isProduction) res.set('X-Usernode-Applink', chromelessUrl(slug));
      // Offline apps (services/offline-cache.js): the gate gives this app's
      // pages and files a long fresh lifetime. A production address only (a
      // preview runs unmerged code), only while the switch is on, and only
      // for an app the shell frames at its cacheable address, by forApp's
      // rule. A view-private app, or one whose cacheable address is off on
      // its live build, is framed with the token in its address, where the
      // bridge's refresh never runs: a kept file there outlived every change
      // until it expired (25 Nov 2026, a private project's new page over
      // its old screens.css).
      if (isProduction && offlineCache.enabled()) {
        const facts = await appAccess.offlineCacheFacts(pool, vis.appId);
        if (cacheApp && !vis.viewPrivate && !facts.off) {
          res.set(offlineCache.DECISION_HEADER, offlineCache.DECISION_APP);
        }
        // Each build's files at addresses of their own: the gate versions
        // the addresses on the app's pages by its live build, private apps
        // and token-address documents included (those pages are exactly the
        // ones that drew a kept old file), so no browser asks for a copy of
        // an older build's file again (offlineCache.versionAssetUrls).
        const version = facts.selfHosted ? '' : offlineCache.assetVersion(facts.build);
        if (version) res.set(offlineCache.VERSION_HEADER, version);
      }
    } else if (viaCaddyCustom) {
      // The docker runtime's production container name (application-runtime).
      res.set('X-Usernode-Upstream', `usernode-app-${slug}`);
      if (isProduction) res.set('X-Usernode-Applink', chromelessUrl(slug));
    }
    return res.status(200).send('ok');
  };

  if (uriPath(uri) === STORAGE_SETUP_PATH) {
    if (!storageEnabled || ws || header(req.headers, 'sec-fetch-dest') !== 'document') {
      return res.status(404).send('Not found');
    }
    if (method !== 'GET' && (method !== 'POST' || !sameOriginWrite({ headers: req.headers, host }))) {
      return res.status(403).send('Forbidden');
    }
    const next = appReturnPath(uri);
    const member = cookie?.sid && await appAccess.isViewMember(pool, vis.appId, cookie.uid)
      && await sessionLive(pool, cookie.sid, cookie.uid);
    if (!member) {
      if (method === 'GET' && query.get(RETRY_MARKER) !== '1') return startHop(storageSetupUrl(next));
      return redirect(chromelessUrl(slug, next));
    }
    if (method === 'POST') {
      const credential = platformJwt.signEdgeCookie({ ...cookie, storageAccess: true });
      res.cookie(STORAGE_COOKIE, credential, { ...cookieOptions(platformJwt.EDGE_COOKIE_TTL_S), sameSite: 'none' });
      res.set('Referrer-Policy', 'no-referrer');
      return res.redirect(303, next === '/' ? `https://${USERNODE_DOMAIN}/app/${slug}` : chromelessUrl(slug, next));
    }
    const nonce = crypto.randomBytes(16).toString('base64url');
    res.set('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; `
      + `form-action 'self' https://${USERNODE_DOMAIN}; frame-ancestors 'none'`);
    res.set('Referrer-Policy', 'same-origin');
    return res.status(401).type('html').send(storageSetupPage(nonce));
  }

  // 1. Callbacks from the apex authorize hop. Handled first so a fresh code
  // always re-mints the cookie. Never reaches the app.
  if (uriPath(uri) === CALLBACK_PATH) {
    const next = safeNext(query.get('next'));
    // Did the cookie just set actually stick? A browser that refuses
    // cookies would otherwise go round the hop forever; it goes on with the
    // loop marker instead, which nothing ever redirects again.
    const check = query.get('check');
    if (check === 'access' || check === 'anon') {
      const stuck = check === 'access' ? !!req.cookies?.[names.access] : anonMarked(req);
      return redirect(stuck ? next : withRetryMarker(next));
    }
    const checkUrl = (kind) => `${CALLBACK_PATH}?check=${kind}&next=${encodeURIComponent(next)}`;
    // The frame door page's trade (see the header): the token the shell
    // handed this frame, for the partitioned door. Only a frame Homeroom
    // shows from another site, only a private app's, and only for a member.
    // A refusal goes on to the page with the loop marker, which shows the
    // page saying the app cannot open here, never another round.
    const frameToken = query.get('frame');
    if (frameToken) {
      if (!crossSiteFrame || !vis.viewPrivate) return redirect(next);
      const claims = platformJwt.orNull(
        () => platformJwt.verifyAppIdentityToken(frameToken, { appId: vis.appId, previewOnly: !isProduction })
      );
      const member = !!claims && Number.isInteger(claims.id)
        && (await appAccess.isViewMember(pool, vis.appId, claims.id)
          || (!isProduction && await isCaptureIdentity(pool, claims.id)));
      if (!member) {
        log.warn('edge-gate', 'Frame door refused', { host, reason: claims ? 'not_a_member' : 'invalid_token' });
        return redirect(withRetryMarker(next));
      }
      if (tokenFrame) {
        const params = parseUriQuery(next);
        params.delete(RETRY_MARKER);
        params.set('token', frameToken);
        return redirect(`${uriPath(next)}?${params}`);
      }
      const door = platformJwt.signEdgeCookie({ uid: claims.id, appId: vis.appId, host });
      res.cookie(names.access, door, doorCookieOptions(host, req.headers, method));
      return redirect(checkUrl('access'));
    }
    // The bridge's "Continue with email" and "I have an account".
    const account = query.get('account');
    if (account === 'signup' || account === 'signin') {
      return isProduction
        ? startHop(next, { account })
        : redirect(`https://${USERNODE_DOMAIN}/`);
    }
    // A public link's pass (/s/<code>, or a member's "See it as a visitor").
    const link = query.get('link');
    if (link) {
      const pass = platformJwt.orNull(() => platformJwt.verifyEdgeLink(link));
      const holds = () => pass.look === true || (pass.linkId != null && pass.linkId === vis.links?.code);
      const ours = !!pass && pass.host === host && pass.appId === vis.appId && signin;
      // A link turned on a moment ago may not be in this process's copy yet.
      if (ours && !holds()) {
        appAccess.invalidateVisibilityHere(vis.appId, slug);
        vis = await appAccess.getHostVisibility(pool, slug) || vis;
      }
      const good = ours && vis.viewPrivate && holds();
      if (!good) return redirect(vis.viewPrivate ? chromelessUrl(slug, appReturnPath(next)) : next);
      const look = pass.look === true;
      const seconds = look ? platformJwt.EDGE_LOOK_TTL_S : platformJwt.EDGE_VISITOR_TTL_S;
      res.cookie(names.link, platformJwt.signEdgeVisitor({ host, appId: vis.appId, linkId: pass.linkId, look }), cookieOptions(seconds));
      // The link's page asked who this is a moment ago: no hop needed now.
      res.cookie(names.anon, '1', cookieOptions(ANON_TTL_S));
      res.cookie(names.guest, look ? 'look' : 'link', { ...cookieOptions(Math.min(seconds, GUEST_HINT_TTL_S)), httpOnly: false });
      return redirect(checkUrl('anon'));
    }
    // A member is done looking at it as a visitor.
    if (query.get('look') === 'off') {
      for (const name of [names.link, names.anon, names.guest]) {
        res.clearCookie(name, { path: '/', secure: secureCookies(), sameSite: 'lax' });
      }
      return redirect(next);
    }
    const anon = query.get('anon');
    if (anon) {
      const ok = platformJwt.orNull(() => platformJwt.verifyEdgeAnon(anon));
      if (ok && ok.host === host && (!vis.viewPrivate || visitor) && signin) {
        res.cookie(names.anon, '1', cookieOptions(ANON_TTL_S));
        // Readable on purpose: it only tells the bridge to show its strip.
        res.cookie(names.guest, visitor ? 'link' : '1', { ...cookieOptions(GUEST_HINT_TTL_S), httpOnly: false });
        return redirect(checkUrl('anon'));
      }
      // Never bounce again from here: a loop-breaker, not a dead end.
      return redirect(withRetryMarker(next));
    }
    const code = query.get('code') || query.get('grant') || '';
    const claims = platformJwt.orNull(() => platformJwt.verifyEdgeGrant(code));
    let ok = !!claims
      && claims.host === host
      && claims.appId === vis.appId
      && Number.isInteger(claims.uid)
      && typeof claims.sid === 'string'
      && wellFormedState(claims.state);
    // Cheap checks first; the redemption is last so a code that fails
    // anything else is not spent.
    //
    // The code must come back to the browser whose hop it ends: the one
    // holding the state cookie the code names. A code planted in another
    // browser (login CSRF), or a tab whose state another tab's hop
    // overwrote, is refused without being spent and goes on to the page
    // with the loop marker, never straight into another hop: where a
    // browser that refuses cookies has always ended up (the check step's
    // answer), and signed in if the other tab's hop has finished. A private
    // preview, which never honoured the marker, starts a fresh hop there.
    if (ok) {
      const held = req.cookies?.[names.state];
      if (!stateMatches(held, claims.state)) {
        log.warn('edge-gate', 'Sign-in code refused', { host, reason: held ? 'state_mismatch' : 'state_missing' });
        return redirect(withRetryMarker(next));
      }
      // This hop is over, whatever comes next. A mismatched cookie above is
      // left alone: it belongs to another tab's hop, still in flight.
      res.clearCookie(names.state, { path: '/', secure: secureCookies(), sameSite: 'lax', httpOnly: true });
    }
    if (ok) ok = await appAccess.isViewMember(pool, vis.appId, claims.uid);
    if (ok) ok = await sessionLive(pool, claims.sid, claims.uid);
    if (ok) ok = await redeemOnce(pool, claims.jti, claims.exp);
    if (ok) {
      const cookie = platformJwt.signEdgeCookie({
        uid: claims.uid, appId: vis.appId, host, sid: claims.sid,
      });
      res.cookie(names.access, cookie, cookieOptions(platformJwt.EDGE_COOKIE_TTL_S));
      res.clearCookie(names.anon, { path: '/', secure: secureCookies(), sameSite: 'lax' });
      res.clearCookie(names.guest, { path: '/', secure: secureCookies(), sameSite: 'lax' });
      res.clearCookie(names.link, { path: '/', secure: secureCookies(), sameSite: 'lax' });
      return redirect(checkUrl('access'));
    }
    if (claims) {
      log.warn('edge-gate', 'Sign-in code refused', { host, reason: 'invalid_or_spent' });
    }
    // Refused (expired, spent, another host, not a member, signed out):
    // where an unsigned visitor goes, never another round of the hop.
    return redirect(isProduction ? chromelessUrl(slug, appReturnPath(next)) : `https://${USERNODE_DOMAIN}/`);
  }

  // ── A member's personal access token (services/app-access-tokens.js) ──
  //
  // `Authorization: Bearer hrat_…` is Homeroom's to check, on a public app
  // and a private one alike, and it is checked on every request: the path
  // is one the app declared, this is the app's production address (a
  // preview runs unmerged code), the token is live and is this app's, and
  // its owner is still a member who may see the app. Then the request goes
  // on as that member, with the identity a signed-in visit carries. Every
  // refusal is the same bare 401, so a caller learns nothing from it: not
  // whether the app exists as an agent endpoint, nor what was wrong.
  const requestPath = uriPath(uri);
  const agentPath = isProduction && accessTokens.onAgentPath(vis.agentPaths, requestPath);
  // The declared path the request is on or under: the address an assistant
  // was given, and the one an approval is for.
  const declaredPath = agentPath
    ? vis.agentPaths.find((p) => requestPath === p || requestPath.startsWith(p + '/'))
    : null;
  const metadataUrl = (path) => `https://${USERNODE_DOMAIN}${appAgent.metadataPath(host, path)}`;
  // On a declared path the 401 also says where an assistant may ask for a
  // token (RFC 9728): Homeroom, where its owner approves it in a browser
  // (services/app-agent-oauth.js). The same answer whatever was wrong.
  const refuseAgent = () => {
    res.set('WWW-Authenticate', declaredPath
      ? `Bearer resource_metadata="${metadataUrl(declaredPath)}"`
      : 'Bearer');
    return res.status(401).type('text/plain').send('Unauthorized');
  };
  // A client that looks for that document on the app's own address, as the
  // rule lets it, is sent to it. The door can pass a request to the app or
  // answer it, never serve a page here, so the document is Homeroom's.
  if (isProduction && method === 'GET' && vis.agentPaths?.length
      && (requestPath === PROTECTED_RESOURCE_PATH || requestPath.startsWith(PROTECTED_RESOURCE_PATH + '/'))) {
    const suffix = requestPath.slice(PROTECTED_RESOURCE_PATH.length);
    const named = suffix
      ? (vis.agentPaths.includes(suffix) ? suffix : null)
      : (vis.agentPaths.length === 1 ? vis.agentPaths[0] : null);
    if (named) return redirect(metadataUrl(named));
  }
  // Two tokens open a declared path, and the door asks the same of both: a
  // personal one the member copied from the app (`hrat_…`), and one an
  // assistant was given when the member approved it on Homeroom (`hrao_…`,
  // an hour long). Each is looked up in its own table.
  const header_ = header(req.headers, 'authorization');
  const personal = accessTokens.bearerOf(header_);
  const approved = personal ? null : appAgent.bearerOf(header_);
  if (personal || approved) {
    if (!agentPath || ws) return refuseAgent();
    const held = personal
      ? await accessTokens.resolve(pool, personal)
      : await appAgent.resolveAccess(pool, approved);
    if (!held || held.appId !== vis.appId) return refuseAgent();
    // A member since before the token was made: somebody who left and was
    // let back in does not get an old token back, even if nothing called
    // with it while they were out.
    const member = await accessTokens.heldSinceJoining(pool, held)
      && await appAccess.isViewMember(pool, vis.appId, held.userId);
    if (!member) {
      const gone = { appId: vis.appId, userId: held.userId };
      await accessTokens.revokeAllFor(pool, gone);
      await appAgent.revokeAllFor(pool, gone);
      log.warn('edge-gate', 'Access token refused', { host, reason: 'not_a_member' });
      return refuseAgent();
    }
    // No identity, no entry: a token never opens the app anonymously.
    // The identity is marked as a token's (platform-jwt signAppIdentityToken
    // `agent`): it names the member to the app, and no platform service
    // takes it.
    const identity = await mintIdentity(pool, vis.appId, held.userId, { agent: true, publicApp: !vis.viewPrivate });
    if (!identity) return refuseAgent();
    if (personal) accessTokens.touch(pool, held.id);
    else appAgent.touch(pool, held.id);
    return allow({ identityFor: held.userId, cacheApp: false, agent: true });
  }

  const ownToken = header(req.headers, 'x-usernode-token');
  const queryToken = query.get('token') || '';
  // A new-framework app's token, checked here as step 2 below checks the
  // token a private app's request carries (see the header). `previewOnly`
  // is the rule a preview host's tokens are checked by: a preview's own
  // identity there, a production one on a production host.
  const ownIdentity = () => {
    const claims = platformJwt.orNull(
      () => platformJwt.verifyAppIdentityToken(queryToken || ownToken || '', { appId: vis.appId, previewOnly: !isProduction })
    );
    return claims && Number.isInteger(claims.id) ? claims : null;
  };

  // ── View-public apps ──────────────────────────────────────────────────
  if (!vis.viewPrivate) {
    // Every public app welcomes guests wherever the sign-in half is on.
    const guests = signin;
    // A request that carries a credential of its own (the iframe token, the
    // header the frontend forwards it in, or an Authorization header) is the
    // app's to authenticate, exactly as before guests existed: valid or not,
    // it passes untouched. Only a request with no credential at all can be a
    // guest, so turning guests on for every public app changes nothing for
    // a signed-in person, however an existing app sends their token.
    // A new-framework app's token is checked here instead (see the header):
    // one that verifies names the person; one that does not is no
    // credential, and the request goes on as if it carried none.
    if (fw2) {
      const claims = (ownToken || queryToken) ? ownIdentity() : null;
      if (claims) return allow({ person: claims.id });
    } else if (ownToken || queryToken || header(req.headers, 'authorization')) return allow();
    if (signin && cookie?.sid
        && await appAccess.isViewMember(pool, vis.appId, cookie.uid)
        && await sessionLive(pool, cookie.sid, cookie.uid)) {
      const ok = identityAllowed({ method, headers: req.headers, host });
      return allow({ identityFor: ok ? cookie.uid : null });
    }
    if (signin && topNav && !anonMarked(req) && query.get(RETRY_MARKER) !== '1') {
      return startHop(safeNext(uri));
    }
    if (guests) {
      // Every write needs an account.
      if (WRITE_METHODS.has(method) && browserRequest(req.headers)) {
        return res.status(401).type('application/json').send(JSON.stringify(ACCOUNT_REQUIRED));
      }
      return allow({ guest: identityAllowed({ method, headers: req.headers, host }) });
    }
    return allow();
  }

  // ── View-private apps: a member with view access, or a public link ────

  // Somebody looking around (see the header). A page load asks the apex
  // first whether this is a member who is signed in to Homeroom, except
  // where that was just asked, or where a member asked to see it this way.
  const lookAround = () => {
    if (!SAFE_METHODS.has(method)) {
      return res.status(401).type('application/json').send(JSON.stringify(ACCOUNT_REQUIRED));
    }
    if (topNav && visitor !== 'look' && !anonMarked(req) && query.get(RETRY_MARKER) !== '1') return startHop(safeNext(uri));
    const same = identityAllowed({ method, headers: req.headers, host });
    if (ws && !same) return res.status(403).send('Forbidden');
    return allow({ guest: same, visitor: true, cacheApp: false });
  };
  if (visitor === 'look' && !queryToken && !ownToken) return lookAround();

  // This cookie is issued only by first-party setup and released to the frame
  // by the browser's storage grant. It never becomes the app's identity. A
  // new-framework app's request that carries a valid token is read by that
  // token first (step 2 below), so its SDK's calls run as the person.
  const tokenFirst = fw2 && (queryToken || ownToken) ? ownIdentity() : null;
  const storageCookie = storageEnabled && !topNav && !cookie && !tokenFirst && readAccessCookie(req, app, STORAGE_COOKIE);
  if (storageCookie?.sid && await appAccess.isViewMember(pool, vis.appId, storageCookie.uid)
      && await sessionLive(pool, storageCookie.sid, storageCookie.uid)) {
    if ((ws && !identityAllowed({ method, headers: req.headers, host }))
        || (!ws && !SAFE_METHODS.has(method) && !sameOriginWrite({ headers: req.headers, host }))) {
      return res.status(403).send('Forbidden');
    }
    if (ws || header(req.headers, 'sec-fetch-site') === 'same-origin') return allow();
  }

  // 2. An app identity token the request carries: the shell's ?token= on an
  // iframe load, or the x-usernode-token header app frontends forward. Each
  // host takes its own kind only: a preview's on a preview host, a
  // production one on a production host (see the header).
  const iframeJwt = platformJwt.orNull(
    () => platformJwt.verifyAppIdentityToken(queryToken || ownToken || '', { appId: vis.appId, previewOnly: !isProduction })
  );
  if (iframeJwt && Number.isInteger(iframeJwt.id)
      && (await appAccess.isViewMember(pool, vis.appId, iframeJwt.id)
        || (!isProduction && await isCaptureIdentity(pool, iframeJwt.id)))) {
    if (tokenFrame && queryToken) return allow({ cacheApp: false, person: iframeJwt.id });
    // A frame on another site that came back from that bounce without the
    // door: this browser keeps no cookie there, so the page's assets would
    // all be refused. It is told so, with the app offered in its own tab.
    if (queryToken && crossSiteFrame && query.get(RETRY_MARKER) === '1' && !req.cookies?.[names.access]) {
      return frameDoor({ blocked: true });
    }
    // A header-credentialed fetch, a WebSocket handshake (which cannot
    // follow a redirect) or a cookie-set retry that came back cookieless.
    if (!queryToken || ws || query.get(RETRY_MARKER) === '1') return allow({ person: iframeJwt.id });
    // The first iframe document load: set the scoped cookie and bounce back
    // to the same URL so the page's assets (no token, no header) pass too.
    // It carries no platform session, so it only ever opens the door. In a
    // frame on another site the cookie is partitioned (doorCookieOptions).
    const scoped = platformJwt.signEdgeCookie({ uid: iframeJwt.id, appId: vis.appId, host });
    res.cookie(names.access, scoped, doorCookieOptions(host, req.headers, method));
    return redirect(withRetryMarker(uri));
  }

  // 3. The app-host cookie.
  if (cookie && await appAccess.isViewMember(pool, vis.appId, cookie.uid)) {
    const live = cookie.sid ? await sessionLive(pool, cookie.sid, cookie.uid) : null;
    if (live !== false) {
      // A write that carries nothing but the cookie and comes from another
      // origin is refused: the cookie travels on a sibling app's requests.
      if (!SAFE_METHODS.has(method) && !ws && !sameOriginWrite({ headers: req.headers, host })) {
        return res.status(403).send('Forbidden');
      }
      if (signin && live) {
        const ok = identityAllowed({ method, headers: req.headers, host });
        return allow({ identityFor: ok ? cookie.uid : null });
      }
      // A door-only cookie (from an iframe token) on a direct visit: trade
      // it for one that signs the person in, if they are signed in.
      if (signin && topNav && query.get(RETRY_MARKER) !== '1') {
        return startHop(safeNext(uri));
      }
      return allow();
    }
    // A cookie whose platform session has ended opens nothing.
  }

  // 4. Nothing valid. An agent's call to a declared path is told so in a
  // way a client can act on (it has no browser to send round the hop).
  if (agentPath && !topNav && !crossSiteFrame && !browserRequest(req.headers)) return refuseAgent();

  // Nobody, on an app the community lets people look at.
  if (visitor && !queryToken && !ownToken && !header(req.headers, 'authorization') && !crossSiteFrame) return lookAround();

  // A visit that already went round the hop (the loop
  // marker) goes where an unsigned visitor goes rather than round again.
  if (topNav && isProduction) {
    return signin && query.get(RETRY_MARKER) !== '1'
      ? startHop(safeNext(uri))
      : redirect(chromelessUrl(slug));
  }
  // A frame Homeroom shows from another site cannot run the hop (its state
  // cookie would be a third-party cookie): the frame door page asks the
  // shell for a token instead (see the header). Once it has already been
  // round (the loop marker), the browser keeps no door there.
  if (crossSiteFrame) return frameDoor({ blocked: query.get(RETRY_MARKER) === '1' });
  // A preview's visit hops here too (it only ever opens the door), and so
  // does an old browser's; anything else goes without a state (startHop).
  if (method === 'GET') return startHop(safeNext(uri));
  return res.status(404).send('Not found');
}

// The apex half: GET /__access/authorize (routes/apps.js). `req.user` is
// the platform session's user or undefined (middleware/auth.js lets this one
// path through anonymously so it can answer for a signed-out visitor).
async function handleAuthorize(pool, req, res) {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  // The same resolution as the gate: an unknown host is 404 here, which is
  // what keeps the redirect back to `host` from being an open redirect.
  const parsed = await require('./app-domains').resolveAppHost(pool, req.query.host);
  if (!parsed) return res.status(404).send('Not found');
  const next = safeNext(typeof req.query.next === 'string' ? req.query.next : '/');
  const isProduction = parsed.label === parsed.slug;
  const vis = await appAccess.getHostVisibility(pool, parsed.slug);
  if (!vis || vis.suspended) return res.status(404).send('Not found');
  const fallback = isProduction ? chromelessUrl(parsed.slug, appReturnPath(next)) : `https://${USERNODE_DOMAIN}/`;

  // A private app with a public link: the same answer, for somebody with no
  // account and for somebody signed in who is not a member. It grants
  // nothing by itself: the gate opens only to the link (visitorOf).
  const looking = isProduction && vis.viewPrivate && signinEnabled()
    && (!!vis.links?.address || (!!vis.links?.code && req.query.visitor === '1'));
  const asVisitor = () => {
    const anon = platformJwt.signEdgeAnon({ host: parsed.host });
    return res.redirect(302, `https://${parsed.host}${CALLBACK_PATH}`
      + `?anon=${encodeURIComponent(anon)}&next=${encodeURIComponent(next)}`);
  };
  if (!req.user) {
    if (looking || (isProduction && !vis.viewPrivate && signinEnabled())) return asVisitor();
    return res.redirect(302, fallback);
  }

  const app = await appAccess.getAppForUser(
    pool, parsed.slug, req.user, 'view', appAccess.ACCESS_COLUMNS
  );
  // The session the code is bound to. A request authenticated some other
  // way (a CLI bearer) has none, and gets no code.
  if (!app && looking) return asVisitor();
  const sessionToken = readSessionCookie(req) || '';
  // And the browser: the SHA-256 of the state cookie the gate set when it
  // started this hop. A hop that names none (not started by the gate, or
  // not a visit) gets no code.
  const state = wellFormedState(req.query.state) ? req.query.state : null;
  if (!app || app.id !== vis.appId || !sessionToken || !state) return res.redirect(302, fallback);

  const code = appAccess.mintAccessGrant({
    uid: req.user.id, appId: app.id, host: parsed.host, sid: sha256Hex(sessionToken), state,
  });
  return res.redirect(302, `https://${parsed.host}${CALLBACK_PATH}`
    + `?code=${encodeURIComponent(code)}&next=${encodeURIComponent(next)}`);
}

module.exports = {
  CALLBACK_PATH,
  RETRY_MARKER,
  ANON_TTL_S,
  STATE_TTL_S,
  ACCOUNT_STATE_TTL_S,
  CAPTURE_USERNAME,
  ACCOUNT_REQUIRED,
  cookieNames,
  signinEnabled,
  sha256Hex,
  hopStateDigest,
  safeNext,
  authorizeUrl,
  chromelessUrl,
  isTopLevelNavigation,
  identityAllowed,
  sameOriginWrite,
  framesCrossSite,
  isFrameNavigation,
  stripGateCookies,
  sessionLive,
  redeemOnce,
  mintIdentity,
  accountUrl,
  upstreamFor,
  handleAccess,
  handleAuthorize,
  _resetCachesForTest: resetCachesForTest,
};
