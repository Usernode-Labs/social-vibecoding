'use strict';

// The app-host gate on Kubernetes: a small reverse proxy that sits in front
// of every generated app and preview, and asks the platform about each
// request before passing it on.
//
// WHY THIS EXISTS. On the standalone deployment Caddy forward_auths every
// app-host request to the platform (GET /__caddy/access). On Kubernetes the
// apps' Ingresses go straight to each app's Service through Cilium's Envoy,
// which has no forward-auth hook, so nothing platform-owned saw those
// requests at all: a view-private app was gated only by its own code, and an
// app opened at its own address could not sign anyone in (#3657). When
// APP_GATE=on, services/kubernetes.js points each app Ingress's catch-all
// path at this Deployment (`usernode-app-gate`) instead, and this process
// does what Caddy's forward_auth does:
//
//   1. GET <platform>/__caddy/access with the request's headers (minus the
//      body), X-Forwarded-Host/-Method/-Uri, and `X-Usernode-Gate:
//      kubernetes`, which asks the platform to also name the app's Service
//      (`X-Usernode-Upstream`).
//   2. Not 2xx: that answer is the visitor's answer, verbatim (a 302 that
//      sets the sign-in cookie, a 404, a 403).
//   3. 2xx: proxy the request to the named Service, with the identity the
//      platform returned (`X-Usernode-Identity`) as `x-usernode-token`, and
//      the gate's own cookies removed. A client-supplied identity or
//      upstream header is always discarded. WebSocket handshakes go the same
//      way and are then piped.
//
// It also keeps the standalone deployment's two rescues: a 401 to a
// top-level document visit becomes the platform's chromeless view of the app
// (the Caddyfile's @chromeless), and an app that is down gets the platform's
// friendly /__app_unavailable page instead of a bare 502.
//
// The decision is never made here: this process holds no keys, reads no
// database, and fails CLOSED. If the platform cannot be asked (after a short
// retry window that covers a rolling restart), the answer is 503.
//
// Dependency-free like scripts/serve-platform-assets.js: it runs the
// platform's image in the generated-app namespace with none of the
// platform's configuration, only:
//
//   GATE_PLATFORM_URL     the platform's in-cluster URL (required)
//   GATE_UPSTREAM_DOMAIN  suffix for app Service names (optional; empty
//                         resolves them in this pod's own namespace)
//   GATE_UPSTREAM_PORT    the apps' Service port (default 3000)
//   GATE_FRONTEND_URL     the shared frontend server's in-cluster URL
//                         (scripts/serve-frontend.js), in social-platform;
//                         without it, a new-framework app's files answer 503
//   PORT                  this server's port (default 3000)
//
// AN APP MADE ON THE NEW FRAMEWORK (framework v2, step 2; the platform's
// answer says `X-Usernode-Framework: 2`, framework2-platform/decision.js) is
// not one Service: each request goes where its kind of path goes
// (src/framework2/routes.js), with the one pass the platform
// signed for that kind:
//
//   a file          the frontend server (GATE_FRONTEND_URL): the release's
//                   file list is fetched with the pass and kept by its hash,
//                   and read only once the platform has allowed the request,
//                   so nobody can probe a private app's paths; `/` is
//                   `/index.html`; a path that is no file is 404 (or the
//                   index page, to a page request of a declared single-page
//                   app)
//   /_homeroom/v1/t/…, /me   the table service, a write held whole (B2's
//                   limits) to name it and to send it once more
//   /_homeroom/v1/live       the table service, as one long request on a
//                   connection of its own, never from the shared pool
//   /_homeroom/v1/f/<name>   the app's runner, as a Wasm twin's request is
//   /_homeroom/v1/r/<room>/<row>   the room's runner, as a WebSocket: every
//                   connection to one room goes to one runner. While it is
//                   open the platform is asked about it again every
//                   ROOM_RENEW_MS: the new pass goes to that runner beside
//                   the socket, and a refusal ends the socket
//
// Every write carries `x-usernode-op = sha256(app, the SDK's X-Homeroom-Op,
// method, path, sha256(body))`, and X-Homeroom-Op is never passed on. An
// API request that names an API version (X-Usernode-Api-Version, the
// bridge's) older than the release's oldest gets 426 from this gate, cached
// decisions included. No identity token, cookie or credential reaches any of
// these services: the person is in the pass. An old app's requests go
// exactly as they always have.

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const { URL } = require('url');
// Dependency-free, like this file: the rule for offline apps' cache headers.
const offlineCache = require('../src/services/offline-cache');
// Dependency-free too: what a search engine is told about an app host's answers.
const searchRobots = require('../src/services/search-robots');
const { createActivity } = require('../src/services/gateway-activity');
// Which runner serves a Wasm app database: the one the platform's own calls
// reach too (src/services/wasm-runner-choice.js).
const { highestFor, routeKey } = require('../src/services/wasm-runner-choice');
// Dependency-free: a new-framework app's kinds of path, and its file paths.
const framework2 = require('../src/framework2/routes');
const { requestPath: frontendPath } = require('../src/framework2/frontend-store');

// The same stripping the Caddyfile does with a header_up replacement: the
// access cookie, the anonymous marker and the sign-in hop's state
// (src/services/edge-gate.js cookieNames).
const GATE_COOKIE_RE = /^(?:__Host-usernode|__usernode)_(?:access|anon|state|embed|link)$/;
function hasGateCookie(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return false;
  return cookieHeader.split(';').some((part) => GATE_COOKIE_RE.test(part.split('=')[0].trim()));
}
function stripGateCookies(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return '';
  return cookieHeader.split(';')
    .map((part) => part.trim())
    .filter((part) => part && !GATE_COOKIE_RE.test(part.split('=')[0].trim()))
    .join('; ');
}

const HEALTH_PATH = '/__usernode_gate/health';
// How long a replaced gate lets what it is answering finish before it ends
// the rest. The Deployment's terminationGracePeriodSeconds covers its
// preStop sleep, this, and a margin (services/kubernetes.js).
const DRAIN_MS = 20_000;
const SERVICE_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// Hop-by-hop headers (RFC 9110 7.6.1) never cross a proxy.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
// Headers only the platform may set on what the app receives. A client that
// sends one has it discarded before anything else happens.
const GATE_HEADERS = ['x-usernode-draft', 'x-usernode-draft-start', 'x-usernode-write-proofs', 'x-usernode-identity', 'x-usernode-upstream', 'x-usernode-gate', 'x-usernode-applink', 'x-usernode-cache', 'x-usernode-runtime-sleep', 'x-usernode-asset-version',
  // A Wasm twin's pass, its runtime and each write's operation ID
  // (runtime/wasm/README.md): only the platform and this gate set them.
  'x-usernode-pass', 'x-usernode-runtime', 'x-usernode-op', 'x-usernode-resend'];
// What a new-framework app's decision says beside those, the frontend
// server's pass, and the SDK's name for a write (x-homeroom-op, read here,
// turned into x-usernode-op): never passed on to a new app's services. Kept
// out of GATE_HEADERS, so an old app receives a request exactly as before;
// the platform is never asked with them.
const NEW_APP_HEADERS = ['x-usernode-framework', 'x-usernode-kind', 'x-usernode-release', 'x-usernode-api-oldest',
  'x-usernode-spa', 'x-usernode-frontend-pass', 'x-homeroom-op',
  // What this gate names a room's connection by.
  'x-usernode-conn'];
// How often the platform is asked again about somebody in a room. Their pass
// lasts four times that (pass-claims.js), so one missed answer ends nothing.
const ROOM_RENEW_MS = 30_000;
// A new-framework app's services: how long a connection may take, and how
// long the table service may take to begin its answer (its statements stop
// at 30 s) or a live stream its headers (it sends them at once).
const NEW_API_CONNECT_MS = 2000;
const TABLES_ANSWER_MS = 60_000;
const LIVE_ANSWER_MS = 15_000;
const FRONTEND_TIMEOUT_MS = 10_000;
// Release file lists kept, by app and frontend hash (a list never changes).
const FILE_LISTS_MAX = 1000;
const FRONTEND_PASS_HEADER = 'x-usernode-frontend-pass';
const UPGRADE_REQUIRED = JSON.stringify({ error: { code: 'upgrade_required', message: 'This page is out of date. Reload it.' } });
// A Wasm twin's request is held whole so it can be sent again: the largest.
const WASM_MAX_BODY = 10 * 1024 * 1024;
// A runner that has not accepted the connection by then is taken as gone,
// and one that has not begun its answer by then too; either way the request
// is sent once more, to another runner, and the failed one is passed over for
// a while. The answer's wait outlasts the runner's own limit on a request
// (WASM_REQUEST_TIMEOUT_MS, 280 s): a runner that is working always answers
// first, if only with its 504, so a slow request (an app waiting on a long AI
// answer) is never run a second time. Under the ingress's 300 s.
const WASM_CONNECT_MS = 2000;
const WASM_ANSWER_MS = 290_000;
const WASM_PASS_OVER_MS = 30_000;
// The runners one by one: a headless Service beside the runner Service
// (services/kubernetes.js), whose addresses are the ready runners'. Looked up
// at most every few seconds, and again after a runner fails, at most once a
// second: a runner that went may have a replacement the list does not name
// yet.
const WASM_PODS_SUFFIX = '-pods';
const WASM_PODS_TTL_MS = 5000;
const WASM_PODS_RECHECK_MS = 1000;
// How long a kept connection to an app may sit unused before this closes it.
// An app's server closes an idle connection too (Node's after 5 s), and a
// request sent on it just as it does is lost with a reset. Node's pool takes
// an app's `Keep-Alive: timeout` hint only to shorten a limit of its own:
// with none, it kept every connection until the app closed it. Under Node's
// 5 s, so this side closes first; a reset that still happens on a reused
// connection is sent once more (proxy below).
const UPSTREAM_IDLE_MS = 4000;
// What a refusal may carry back to the visitor. `set-cookie` is what makes
// the sign-in hop work at all: the redirect that starts it sets the state
// cookie, and the callback's sets the access cookie (every value, when
// there are several). The frame door page (src/services/edge-gate.js) comes
// with its own Content-Security-Policy, which says who may frame it. A 401
// on an app's agent path names, in WWW-Authenticate, where an assistant may
// ask for a token (src/services/app-agent-oauth.js): without it a client
// cannot find the approval page.
const RELAYED = ['location', 'set-cookie', 'content-type', 'cache-control', 'referrer-policy', 'retry-after', 'content-security-policy', 'www-authenticate'];

function cleanHeaders(headers) {
  const out = {};
  const connectionTokens = String(headers.connection || '').toLowerCase().split(',').map((t) => t.trim());
  for (const [name, value] of Object.entries(headers || {})) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || connectionTokens.includes(key)) continue;
    if (GATE_HEADERS.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

function clientIp(req) {
  return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function hasBody(req) {
  return req.headers['transfer-encoding'] != null || Number(req.headers['content-length'] || 0) > 0;
}

// ── Plain http (17 Dec 2026) ─────────────────────────────────────────────
//
// Cilium forces https on every app host, so plain http never reaches this
// process for one. A custom domain is the exception: its Ingress turns the
// forcing off (services/kubernetes.js, "Custom domains") so cert-manager's
// HTTP-01 solver can answer /.well-known/acme-challenge/ on it, and every
// other plain-http request on it lands here. It goes to the same address on
// https, before the platform is asked anything and before the app sees it.
//
// "Plain http from outside" is the ingress's own word for it: the cluster's
// front door sets X-Forwarded-Proto to the scheme the visitor used and adds
// X-Forwarded-For. An in-cluster call can carry `x-forwarded-proto: http`
// alone (services/client-ip.js, IN_CLUSTER_PROXY_PROTO) and is left as it
// is. 308 keeps a write's method and body on the way.
function plainHttpRedirect(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto !== 'http') return null;
  if (typeof req.headers['x-forwarded-for'] !== 'string' || !req.headers['x-forwarded-for'].trim()) return null;
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  const url = String(req.url || '/');
  if (!url.startsWith('/') || url.startsWith('//')) return null;
  return `https://${host}${url}`;
}

function forwardedFor(req) {
  const prior = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : '';
  const ip = clientIp(req);
  return prior ? `${prior}, ${ip}` : ip;
}

// ── Each build's files at addresses of their own ─────────────────────────
//
// When the platform's answer names the app's live build
// (offlineCache.VERSION_HEADER), an app's page goes out with that build on
// the addresses of its own files (offlineCache.versionAssetUrls), so a
// browser never draws a copy it kept of an older build's file. The page is
// asked for whole (no If-None-Match or If-Modified-Since: a 304 would bring
// back a kept page holding the old addresses) and plain (identity, so most
// apps send nothing to unpack); one larger than PAGE_REWRITE_MAX_BYTES, in
// an encoding this cannot unpack, or that cannot be unpacked, goes out as
// the app sent it.
//
// A page of the new framework (`stored`, from serveFile) takes its version
// from its own content instead: it names its files by their hashes, so it
// changes with every build of the frontend. Only the platform's shared files
// get it, and the page keeps its validators: they still name one page, which
// always goes out with the same addresses.
const PAGE_REWRITE_MAX_BYTES = 2 * 1024 * 1024;

function unpack(body, encoding) {
  const e = String(encoding || '').trim().toLowerCase();
  if (!e || e === 'identity') return body;
  if (e === 'gzip' || e === 'x-gzip') return zlib.gunzipSync(body);
  if (e === 'br') return zlib.brotliDecompressSync(body);
  if (e === 'deflate') {
    try { return zlib.inflateSync(body); } catch { return zlib.inflateRawSync(body); }
  }
  return null;
}

const isHtml = (headers) => /^\s*text\/html\b/i.test(String(headers['content-type'] || ''));

// Rewrites a page from `upRes` into `res`, or passes it through as it came.
function sendVersionedPage(upRes, res, status, headers, version, { stored = false } = {}) {
  const chunks = [];
  let size = 0;
  const passThrough = () => {
    res.writeHead(status, headers);
    for (const chunk of chunks) res.write(chunk);
    upRes.pipe(res);
  };
  const onData = (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    if (size > PAGE_REWRITE_MAX_BYTES) {
      upRes.removeListener('data', onData);
      upRes.removeListener('end', onEnd);
      passThrough();
    }
  };
  const onEnd = () => {
    const body = Buffer.concat(chunks);
    let page = null;
    try { page = unpack(body, headers['content-encoding']); } catch { page = null; }
    if (!page) {
      res.writeHead(status, headers);
      return res.end(body);
    }
    // Read and written byte for byte: only the ASCII of an address changes,
    // whatever the page's charset.
    const out = Buffer.from(offlineCache.versionAssetUrls(page.toString('latin1'), version, { sharedOnly: stored }), 'latin1');
    const next = { ...headers, 'content-length': String(out.length) };
    delete next['content-encoding'];
    // The validators named the app's own bytes, not these.
    if (!stored) {
      delete next.etag;
      delete next['last-modified'];
    }
    res.writeHead(status, next);
    return res.end(out);
  };
  upRes.on('data', onData);
  upRes.on('end', onEnd);
  upRes.on('error', () => res.destroy());
}

// A request whose answer cannot depend on who is asking: no gate cookie, no
// token in the header or the address, no Authorization header (the platform
// passes any credential through untouched, and a cached guest identity must
// never ride along with one), not a visit (which may hop to the
// apex), not the sign-in callback, and only a read. For a public app the
// platform answers every such request the same way, so its 2xx is reused
// for a few seconds instead of asked again for every asset. The platform
// caches visibility for 10s itself, so this adds no staleness it does not
// already have. Anything else is always asked.
const ANON_CACHE_MS = 5000;
function creatorHost(req) {
  return /^[a-z0-9-]+--s[0-9]+--d[0-9]+\./i.test(String(req.headers.host || ''));
}

function verificationHost(req) {
  return /^DraftProbe /.test(String(req.headers.authorization || ''))
    && /^[a-z0-9-]+--s[0-9]+--v[0-9]+\./i.test(String(req.headers.host || ''));
}

function anonymousRead(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (hasGateCookie(req.headers.cookie)) return false;
  if (req.headers['x-usernode-token']) return false;
  if (req.headers.authorization) return false;
  if (String(req.headers['sec-fetch-dest'] || '').toLowerCase() === 'document') return false;
  if (req.headers['sec-websocket-key'] || req.headers.upgrade) return false;
  const url = String(req.url || '/');
  if (url.startsWith('/__usernode_access')) return false;
  if (/[?&]token=/.test(url)) return false;
  return true;
}

// A new-framework app's signed-in read from its own page (B7): the SDK reads
// its live lists again after every change, which would otherwise be one
// question to the platform per read. Its decision is kept for a few seconds
// too, keyed by the credential it carried (the gate's cookies, the token
// header, Authorization) and the kind of path. Only a GET or HEAD the app's
// own page made (`Sec-Fetch-Site: same-origin`), never a page load, a
// WebSocket, the sign-in callback or an address that carries a token, and
// only an answer for such an app: a write is always asked, since the
// platform refuses a cookie-only write from another origin, which a kept
// allow would skip. Returns the credential's digest, or null.
function personReadCredential(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() !== 'same-origin') return null;
  if (offlineCache.isPageRequest(req) || String(req.headers['sec-fetch-dest'] || '').toLowerCase() === 'document') return null;
  if (req.headers['sec-websocket-key'] || req.headers.upgrade) return null;
  const url = String(req.url || '/');
  if (url.startsWith('/__usernode_access') || /[?&]token=/.test(url)) return null;
  const parts = String(req.headers.cookie || '').split(';').map((p) => p.trim())
    .filter((p) => p && GATE_COOKIE_RE.test(p.split('=')[0].trim())).sort();
  if (req.headers['x-usernode-token']) parts.push(`token ${req.headers['x-usernode-token']}`);
  if (req.headers.authorization) parts.push(`authorization ${req.headers.authorization}`);
  if (!parts.length) return null;
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
}

function isNewFramework(decision) {
  return decision.headers['x-usernode-framework'] === '2';
}

function createGate({
  platformUrl,
  upstreamDomain = '',
  upstreamPort = 3000,
  // Test seam: where a Service name connects.
  resolveUpstream = null,
  // Test seam: the runners' addresses (default: the headless Service in DNS).
  resolveRunners = null,
  wasmConnectMs = WASM_CONNECT_MS,
  wasmAnswerMs = WASM_ANSWER_MS,
  wasmRecheckMs = WASM_PODS_RECHECK_MS,
  upstreamIdleMs = UPSTREAM_IDLE_MS,
  decisionTimeoutMs = 10_000,
  retryWindowMs = 15_000,
  anonCacheMs = ANON_CACHE_MS,
  // A new-framework app (see the header): the frontend server's URL, how
  // long a signed-in read's decision is kept, and its services' waits.
  frontendUrl = '',
  personCacheMs = ANON_CACHE_MS,
  newApiConnectMs = NEW_API_CONNECT_MS,
  tablesAnswerMs = TABLES_ANSWER_MS,
  liveAnswerMs = LIVE_ANSWER_MS,
  roomRenewMs = ROOM_RENEW_MS,
  wakeWaitMs = 45_000,
  wakePollMs = 1000,
  activity = createActivity(),
  log = console,
} = {}) {
  if (!platformUrl) throw new Error('app-gate: GATE_PLATFORM_URL is required');
  const platform = new URL(platformUrl);
  const platformAgent = platform.protocol === 'https:'
    ? new https.Agent({ keepAlive: true, maxSockets: 256 })
    : new http.Agent({ keepAlive: true, maxSockets: 256 });
  // `timeout` closes a pooled connection idle that long. On a connection in
  // use it only reports the quiet, which nothing here acts on, so a long
  // answer or stream is never cut by it.
  const upstreamAgent = new http.Agent({ keepAlive: true, maxSockets: 1024, timeout: upstreamIdleMs });
  const transport = platform.protocol === 'https:' ? https : http;

  // A new-framework app's by host + kind of path -> { at, decision }: a
  // decision for one kind (a file, a table call, /live, a function) is never
  // used for another, since its answer carries only that kind's pass. An old
  // app's by host alone, as before: its answer is the same for every path.
  const anonDecisions = new Map();
  // A new-framework app's signed-in reads: host + kind + credential -> { at, decision }.
  const personDecisions = new Map();
  const frontend = frontendUrl ? new URL(frontendUrl) : null;
  const frontendTransport = frontend?.protocol === 'https:' ? https : http;
  const frontendAgent = frontend ? new frontendTransport.Agent({ keepAlive: true, maxSockets: 256, timeout: upstreamIdleMs }) : null;
  const fileLists = new Map(); // `${app}:${frontend hash}` -> Promise<Map(path -> entry)>

  const upstreamTarget = (name) => (resolveUpstream
    ? resolveUpstream(name)
    : { host: upstreamDomain ? `${name}.${upstreamDomain}` : name, port: upstreamPort });

  // The Wasm runners by address, so a resend can go to another runner than
  // the one that failed: a Service address may hand it to the same one.
  const runnerAddrs = new Map(); // service name -> { at, addrs: the lookup's promise, shared by the sends that wait on it }
  const passedOver = new Map(); // address -> until
  async function runnersOf(name) {
    if (resolveRunners) return resolveRunners(name);
    const hit = runnerAddrs.get(name);
    if (hit && Date.now() - hit.at < WASM_PODS_TTL_MS) return hit.addrs;
    const host = upstreamDomain ? `${name}${WASM_PODS_SUFFIX}.${upstreamDomain}` : `${name}${WASM_PODS_SUFFIX}`;
    // The system's resolver, as the proxied requests use: it completes a short
    // name with the pod's DNS search domains. `dns.resolve4` asks for the name
    // as written, so in a cluster the short name found nothing and every send
    // took the Service address, a resend too, which could hand it back to the
    // runner that had just failed (seen live on 3 Dec 2026).
    const addrs = require('dns').promises.lookup(host, { all: true, family: 4 })
      .then((found) => [...new Set(found.map((a) => a.address))])
      .catch(() => []);
    runnerAddrs.set(name, { at: Date.now(), addrs });
    return addrs;
  }
  // A runner failed: the next send reads the list again, unless it was read
  // within wasmRecheckMs.
  function recheckRunners(name) {
    const hit = runnerAddrs.get(name);
    if (hit && Date.now() - hit.at >= wasmRecheckMs) runnerAddrs.delete(name);
  }
  // A runner for this send: not one passed over, and not `avoid` (the one the
  // first send went to). Of those, the one that ranks highest for `key`, the
  // app database the pass names (wasm-runner-choice.js): every request of one
  // app database goes to the same runner, which keeps its pages' live updates
  // (runtime/wasm/README.md), whatever host it came in on, and a runner that
  // comes or goes moves only its own share of databases. A resend
  // never goes back to `avoid`: with no other runner listed (a replaced
  // runner's successor not in the list yet), it takes the Service address,
  // which reaches only ready runners.
  // null: the Service address.
  async function pickRunner(name, avoid = null, key = '') {
    const now = Date.now();
    const all = await runnersOf(name);
    const fresh = all.filter((a) => !(passedOver.get(a) > now));
    const pool = (fresh.length ? fresh : all).filter((a) => a !== avoid);
    const choices = pool.length || avoid ? pool : all;
    return choices.length ? highestFor(key, choices) : null;
  }

  // The live-update streams this gate holds open to the runners, by app
  // database (the key pickRunner routes by).
  // When a database's requests move to another runner (one passed over, or the
  // runners changed), its streams on the old one would no longer hear its
  // writes: they are ended, and their pages reconnect to the new one.
  const wasmStreams = new Map(); // app database -> Map(end -> runner address)
  function moveStreams(key, addr) {
    const open = wasmStreams.get(key);
    if (!open || !addr) return;
    for (const [end, at] of open) if (at !== addr) end();
  }
  function holdStream(key, addr, end, res) {
    let open = wasmStreams.get(key);
    if (!open) wasmStreams.set(key, (open = new Map()));
    open.set(end, addr);
    res.once('close', () => {
      open.delete(end);
      if (!open.size && wasmStreams.get(key) === open) wasmStreams.delete(key);
    });
  }

  // One question to the platform. Network failures retry with backoff for
  // a rolling restart's worth of time; an ANSWER is never retried.
  function askOnce(req) {
    const headers = cleanHeaders(req.headers);
    // The platform reads none of these; a request's own copy is never passed on.
    for (const name of NEW_APP_HEADERS) delete headers[name];
    delete headers['content-length'];
    delete headers.host;
    Object.assign(headers, {
      host: platform.host,
      // The gate relays fallback bodies as-is, without Content-Encoding.
      'accept-encoding': 'identity',
      'x-forwarded-host': String(req.headers.host || ''),
      'x-forwarded-method': req.method,
      'x-forwarded-uri': req.url,
      'x-forwarded-proto': String(req.headers['x-forwarded-proto'] || 'https'),
      'x-forwarded-for': forwardedFor(req),
      'x-usernode-gate': creatorHost(req) ? 'draft-v1' : 'kubernetes',
    });
    return new Promise((resolve, reject) => {
      const ask = transport.request({
        protocol: platform.protocol,
        hostname: platform.hostname,
        port: platform.port || (platform.protocol === 'https:' ? 443 : 80),
        path: '/__caddy/access',
        method: 'GET',
        headers,
        agent: platformAgent,
        timeout: decisionTimeoutMs,
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= 64 * 1024) chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      ask.on('timeout', () => ask.destroy(new Error('decision timed out')));
      ask.on('error', reject);
      ask.end();
    });
  }

  async function askPlatform(req) {
    return (await decide(req)).decision;
  }

  // The decision for a request, and whether it was a kept one. `fresh` asks
  // the platform whatever is kept (a new-framework app's release may have
  // moved since: see serveFile).
  async function decide(req, { fresh = false } = {}) {
    if (creatorHost(req)) {
      const decision = await askFresh(req);
      // A mixed deployment must never fall through to ordinary staging.
      if (decision.headers['x-usernode-draft'] !== '1') {
        return { decision: { status: 404, headers: { 'cache-control': 'no-store' }, body: '' }, cached: false };
      }
      return { decision, cached: false };
    }
    if (verificationHost(req)) return { decision: await askFresh(req), cached: false };
    const host = String(req.headers.host || '').toLowerCase();
    const kind = framework2.kindOf(req.url);
    // A list of members answers one question, so it is never kept for the next.
    const kept = kind !== 'people';
    const cacheable = kept && anonymousRead(req);
    const anonKey = `${host}\n${kind}`;
    const credential = cacheable || !kept ? null : personReadCredential(req);
    const personKey = credential ? `${host}\n${kind}\n${credential}` : null;
    if (!fresh) {
      // An old app's decision is kept by host, as it always was (it is the
      // same for every path); a new app's by host and kind.
      const hit = cacheable ? (anonDecisions.get(host) || anonDecisions.get(anonKey))
        : personKey ? personDecisions.get(personKey) : null;
      const ttl = cacheable ? anonCacheMs : personCacheMs;
      // A new-framework app's page is always asked: a page loaded after its
      // release moved must be the new release's.
      if (hit && Date.now() - hit.at < ttl && !(isNewFramework(hit.decision) && offlineCache.isPageRequest(req))) {
        return { decision: hit.decision, cached: true };
      }
    }
    const decision = await askFresh(req);
    if (personKey && personCacheMs > 0 && isNewFramework(decision) && decision.status >= 200 && decision.status < 300
      && !decision.headers['x-usernode-identity'] && !decision.headers['x-usernode-runtime-sleep']) {
      if (personDecisions.size >= 5000) personDecisions.clear();
      personDecisions.set(personKey, { at: Date.now(), decision });
    }
    // Only an allow, and never one that carries an identity.
    if (cacheable && anonCacheMs > 0 && decision.status >= 200 && decision.status < 300
      && !decision.headers['x-usernode-identity'] && !decision.headers['x-usernode-runtime-sleep']) {
      if (anonDecisions.size >= 1000) anonDecisions.clear();
      anonDecisions.set(isNewFramework(decision) ? anonKey : host, { at: Date.now(), decision });
    }
    return { decision, cached: false };
  }

  // Every decision this gate keeps for a host, dropped: a 426 says that
  // host's release moved, so its next requests are asked again here.
  // A new app's service answered 503: the kept decision it was sent with may
  // name the release before the one now live (a column renamed or dropped
  // as the pointer moved, B8), so the SDK's retry is decided afresh rather
  // than sent with the same decision until it expires.
  function forgetDecision(req) {
    const host = String(req.headers.host || '').toLowerCase();
    const kind = framework2.kindOf(req.url);
    anonDecisions.delete(`${host}\n${kind}`);
    const credential = personReadCredential(req);
    if (credential) personDecisions.delete(`${host}\n${kind}\n${credential}`);
  }

  function forgetHost(host) {
    for (const map of [anonDecisions, personDecisions]) {
      for (const key of map.keys()) if (key === host || key.startsWith(`${host}\n`)) map.delete(key);
    }
  }

  async function askFresh(req) {
    let decision = await askWithRetry(req);
    // Only repeat the body's access decision. The original request has not
    // reached the app, and is forwarded once, only after readiness. A client
    // that disconnects while waking must never have its write sent later.
    const wakeDeadline = Date.now() + wakeWaitMs;
    while (decision.status === 503 && decision.headers['x-usernode-runtime-sleep'] === 'waking'
      && Date.now() < wakeDeadline && !req.aborted && !req.socket?.destroyed) {
      await new Promise((resolve) => setTimeout(resolve, wakePollMs));
      decision = await askWithRetry(req);
    }
    return decision;
  }

  async function askWithRetry(req) {
    const deadline = Date.now() + retryWindowMs;
    let wait = 100;
    for (;;) {
      try {
        return await askOnce(req);
      } catch (err) {
        if (Date.now() + wait > deadline) throw err;
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 2000);
      }
    }
  }

  // What the app receives: the visitor's headers, minus anything only the
  // platform may set, minus the gate's own cookies, plus the identity the
  // platform returned and the usual forwarding headers.
  function upstreamHeaders(req, decision) {
    const headers = cleanHeaders(req.headers);
    const cookie = stripGateCookies(req.headers.cookie);
    if (cookie) headers.cookie = cookie; else delete headers.cookie;
    const identity = decision.headers['x-usernode-identity'];
    if (typeof identity === 'string' && identity) headers['x-usernode-token'] = identity;
    headers['x-forwarded-for'] = forwardedFor(req);
    headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] || 'https');
    headers['x-forwarded-host'] = String(req.headers.host || '');
    if (assetVersionOf(decision) && offlineCache.isPageRequest(req)) {
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
      headers['accept-encoding'] = 'identity';
    }
    return headers;
  }

  // The live build the platform's answer names for this app's file
  // addresses, in the one form the gate writes into a page; '' for none.
  function assetVersionOf(decision) {
    return offlineCache.assetVersion(decision.headers[offlineCache.VERSION_HEADER]);
  }

  function relayRefusal(res, decision) {
    const headers = {};
    for (const name of RELAYED) {
      if (decision.headers[name] != null) headers[name] = decision.headers[name];
    }
    res.writeHead(decision.status, headers);
    res.end(decision.body);
  }

  function isDocumentVisit(req) {
    return (req.method === 'GET' || req.method === 'HEAD')
      && String(req.headers['sec-fetch-dest'] || '').toLowerCase() === 'document';
  }

  // The friendly "this app is restarting" page, from the platform, which
  // reads the app's host from Host (routes/app-error.js).
  function unavailable(req, res, path = '/__app_unavailable') {
    const page = transport.request({
      protocol: platform.protocol,
      hostname: platform.hostname,
      port: platform.port || (platform.protocol === 'https:' ? 443 : 80),
      path,
      method: 'GET',
      headers: {
        host: String(req.headers.host || ''),
        accept: String(req.headers.accept || '*/*'),
        'sec-fetch-dest': String(req.headers['sec-fetch-dest'] || ''),
      },
      agent: platformAgent,
      timeout: 5000,
    }, (pageRes) => {
      if (res.headersSent) { pageRes.resume(); return; }
      res.writeHead(pageRes.statusCode || 502, {
        'content-type': pageRes.headers['content-type'] || 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      pageRes.pipe(res);
    });
    page.on('timeout', () => page.destroy(new Error('timeout')));
    page.on('error', () => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('502 Bad Gateway');
    });
    page.end();
  }

  async function onRequest(req, res) {
    if (req.url === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }
    const secure = plainHttpRedirect(req);
    if (secure) {
      res.writeHead(308, { location: secure, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('Moved to https');
    }
    let decided;
    try {
      decided = await decide(req);
    } catch (err) {
      log.error?.('[app-gate] platform unreachable', err.message);
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' });
      return res.end('Homeroom is updating. Try again in a moment.');
    }
    const { decision } = decided;
    if (decision.status < 200 || decision.status >= 300) {
      if (decision.status === 503 && decision.headers['x-usernode-runtime-sleep'] === 'waking'
        && (req.method === 'GET' || req.method === 'HEAD')
        && (['document', 'iframe'].includes(String(req.headers['sec-fetch-dest'] || ''))
          || String(req.headers.accept || '').includes('text/html'))) {
        return unavailable(req, res, '/__app_starting');
      }
      return relayRefusal(res, decision);
    }
    if (req.aborted || res.destroyed) return;
    if (creatorHost(req) && decision.headers['x-usernode-draft-start'] === '1') {
      return relayRefusal(res, decision);
    }
    if (isNewFramework(decision)) return routeNewApp(req, res, decided);

    const upstream = String(decision.headers['x-usernode-upstream'] || '');
    if (!SERVICE_NAME_RE.test(upstream)) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('502 Bad Gateway');
    }
    if (decision.headers['x-usernode-runtime'] === 'wasm') return proxyWasm(req, res, decision, upstream);
    const applink = String(decision.headers['x-usernode-applink'] || '');
    const target = upstreamTarget(upstream);
    const toApp = upstreamHeaders(req, decision);
    // A read with no body can be sent again as it was.
    const resendable = (req.method === 'GET' || req.method === 'HEAD') && !hasBody(req);
    let proxied = null;
    const send = (attempt) => {
      const endActivity = activity.begin(upstream, req.url, { method: req.method, userAgent: req.headers['user-agent'] });
      let answered = false;
      // The resend takes a new connection, never one from the pool.
      const sent = http.request({
        hostname: target.host,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: toApp,
        agent: attempt === 1 ? upstreamAgent : false,
      }, (upRes) => {
        answered = true;
        upRes.once('end', endActivity);
        upRes.once('close', endActivity);
        // The chromeless rescue: an app that answers a top-level visit with
        // 401 is sent to the platform's view of it, carrying the path.
        if (upRes.statusCode === 401 && applink && isDocumentVisit(req)) {
          upRes.resume();
          res.writeHead(302, { location: `${applink}?path=${req.url}`, 'cache-control': 'no-store' });
          return res.end();
        }
        const headers = cleanHeaders(upRes.headers);
        // Offline apps (src/services/offline-cache.js): when the platform's
        // answer says so, the app's pages and files stay fresh for 30 days.
        if (decision.headers[offlineCache.DECISION_HEADER] === offlineCache.DECISION_APP) {
          const cc = offlineCache.appCacheControl({
            method: req.method,
            url: req.url,
            status: upRes.statusCode,
            cacheControl: headers['cache-control'],
            setCookie: headers['set-cookie'],
          });
          if (cc) {
            headers['cache-control'] = cc;
            delete headers.expires;
            delete headers.pragma;
          }
        }
        // Search engines (src/services/search-robots.js): an API answer, the
        // platform's own paths and anything on a preview are never pages.
        const robots = searchRobots.appHostRobots({ host: req.headers.host, url: req.url });
        if (robots) headers['x-robots-tag'] = searchRobots.withRobots(headers['x-robots-tag'], robots);
        const version = assetVersionOf(decision);
        if (version && req.method === 'GET' && upRes.statusCode === 200
          && isHtml(headers)) {
          return sendVersionedPage(upRes, res, 200, headers, version);
        }
        res.writeHead(upRes.statusCode || 502, headers);
        upRes.pipe(res);
        return undefined;
      });
      proxied = sent;
      sent.on('error', (err) => {
        endActivity();
        // A kept connection the app closed as this went out (UPSTREAM_IDLE_MS):
        // the app never saw the request, or saw a read it can answer twice.
        if (attempt === 1 && resendable && !answered && sent.reusedSocket && err.code === 'ECONNRESET'
          && !req.aborted && !req.socket?.destroyed) {
          log.warn?.('[app-gate] app closed a kept connection as the request went out; sending once more on a new one', upstream);
          send(2);
          return;
        }
        log.warn?.('[app-gate] upstream failed', upstream, err.code || err.message);
        if (res.headersSent) { res.destroy(); return; }
        unavailable(req, res);
      });
      if (attempt === 1) req.pipe(sent); else sent.end();
    };
    req.on('aborted', () => proxied.destroy());
    send(1);
    return undefined;
  }

  // A Wasm twin's request (runtime/wasm/README.md): to the runners with the
  // platform's pass, every write with an operation ID, and sent once more,
  // with the same ID, when a runner fails before answering. The data service
  // keeps each write's result under its ID, so the second send answers what
  // the first committed instead of writing again.
  function proxyWasm(req, res, decision, upstream) {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > WASM_MAX_BODY) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('error', () => res.destroy());
    req.on('end', async () => {
      if (size > WASM_MAX_BODY) {
        res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('413 Payload Too Large');
      }
      const body = Buffer.concat(chunks);
      const headers = upstreamHeaders(req, decision);
      headers['x-usernode-pass'] = String(decision.headers['x-usernode-pass'] || '');
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) headers['x-usernode-op'] = crypto.randomUUID();
      headers['content-length'] = String(body.length);
      const service = upstreamTarget(upstream);
      // The app database the pass names (its host only if the pass cannot be
      // read): one database, one runner, however it is reached.
      const key = routeKey(headers['x-usernode-pass'], String(req.headers.host || '').toLowerCase().replace(/:\d+$/, ''));
      // A page's live updates (EventSource asks for text/event-stream) stay
      // open for many minutes: their own connections, so they never hold the
      // shared pool's sockets that every other request of every twin waits on.
      const wantsStream = req.method === 'GET' && /text\/event-stream/i.test(String(req.headers.accept || ''));
      const send = async (attempt, avoid) => {
        const addr = await pickRunner(upstream, avoid, key).catch(() => null);
        moveStreams(key, addr);
        const target = addr ? { host: addr, port: service.port } : service;
        const endActivity = activity.begin(upstream, req.url, { method: req.method, userAgent: req.headers['user-agent'] });
        // The resend says so: a runner never applies a test hook to one
        // (runtime/wasm/README.md), so the runner it reaches carries it out.
        const sendHeaders = attempt === 1 ? headers : { ...headers, 'x-usernode-resend': '1' };
        // A fresh connection for the resend, never the failed one's.
        const proxied = http.request({
          hostname: target.host, port: target.port, path: req.url, method: req.method, headers: sendHeaders,
          agent: attempt === 1 && !wantsStream ? upstreamAgent : false,
        }, (upRes) => {
          clearTimeout(connectTimer);
          clearTimeout(answerTimer);
          upRes.once('end', endActivity);
          upRes.once('close', endActivity);
          // A production app on Wasm keeps the chromeless rescue its
          // container had (see proxy): a 401 to a top-level visit goes to
          // the platform's view of it. A twin's answer names no applink.
          const applink = String(decision.headers['x-usernode-applink'] || '');
          if (upRes.statusCode === 401 && applink && isDocumentVisit(req)) {
            upRes.resume();
            res.writeHead(302, { location: `${applink}?path=${req.url}`, 'cache-control': 'no-store' });
            return res.end();
          }
          const out = cleanHeaders(upRes.headers);
          const robots = searchRobots.appHostRobots({ host: req.headers.host, url: req.url });
          if (robots) out['x-robots-tag'] = searchRobots.withRobots(out['x-robots-tag'], robots);
          const version = assetVersionOf(decision);
          if (version && req.method === 'GET' && upRes.statusCode === 200 && isHtml(out)) {
            return sendVersionedPage(upRes, res, 200, out, version);
          }
          res.writeHead(upRes.statusCode || 502, out);
          if (addr && req.method === 'GET' && upRes.statusCode === 200 && /^\s*text\/event-stream/i.test(String(upRes.headers['content-type'] || ''))) {
            holdStream(key, addr, () => { upRes.unpipe(res); res.end(); proxied.destroy(); }, res);
          }
          upRes.pipe(res);
        });
        let connected = false;
        proxied.on('socket', (socket) => {
          if (!socket.connecting) connected = true;
          else socket.once('connect', () => { connected = true; });
        });
        const connectTimer = setTimeout(() => {
          if (!connected) proxied.destroy(new Error('runner did not accept the connection in time'));
        }, wasmConnectMs);
        const answerTimer = setTimeout(() => proxied.destroy(new Error('runner did not begin its answer in time')), wasmAnswerMs);
        proxied.on('error', (err) => {
          clearTimeout(connectTimer);
          clearTimeout(answerTimer);
          endActivity();
          if (res.headersSent) { res.destroy(); return; }
          if (addr) {
            passedOver.set(addr, Date.now() + WASM_PASS_OVER_MS);
            recheckRunners(upstream);
          }
          if (attempt === 1 && !req.aborted) {
            log.warn?.('[app-gate] Wasm runner failed before answering; sending once more to another', upstream, addr || '', err.code || err.message);
            send(2, addr);
            return;
          }
          log.warn?.('[app-gate] upstream failed', upstream, err.code || err.message);
          unavailable(req, res);
        });
        proxied.end(body);
      };
      send(1, null);
      return undefined;
    });
    return undefined;
  }

  // ── An app made on the new framework (see the header) ──────────────────

  function sendJson(res, status, body, extra = {}) {
    const text = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(text)), ...extra,
    });
    res.end(text);
  }

  function sendText(res, status, text, extra = {}) {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra });
    res.end(text);
  }

  // What a robot is told about an answer: an app host's rule for a file, and
  // never a page for an API answer.
  function withRobots(req, headers, api) {
    if (creatorHost(req)) {
      headers['cache-control'] = 'private, no-store';
      headers['referrer-policy'] = 'no-referrer';
      headers['content-security-policy'] = [headers['content-security-policy'], "worker-src 'none'"].filter(Boolean).join(', ');
    }
    if (verificationHost(req)) headers['cache-control'] = 'no-store';
    const rule = searchRobots.appHostRobots({ host: req.headers.host, url: req.url }) || (api ? 'noindex' : null);
    if (rule) headers['x-robots-tag'] = searchRobots.withRobots(headers['x-robots-tag'], rule);
    return headers;
  }

  async function routeNewApp(req, res, { decision, cached }) {
    const kind = framework2.kindOf(req.url);
    // A decision is for the kind it names, and used for that kind only.
    if (decision.headers['x-usernode-kind'] !== kind) {
      log.warn?.('[app-gate] a new app\'s decision named another kind of path', kind, decision.headers['x-usernode-kind']);
      return sendText(res, 502, '502 Bad Gateway');
    }
    if (framework2.tooOld(framework2.versionOf(req), decision.headers['x-usernode-api-oldest'])) {
      forgetHost(String(req.headers.host || '').toLowerCase());
      return sendJson(res, 426, UPGRADE_REQUIRED);
    }
    if (kind === 'file') return serveFile(req, res, decision, cached);
    // The project's members: the platform's answer is the list itself.
    if (kind === 'people') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'This path is read with GET.' } }, { allow: 'GET' });
      return sendJson(res, 200, decision.body);
    }
    const upstream = String(decision.headers['x-usernode-upstream'] || '');
    if (!SERVICE_NAME_RE.test(upstream)) return sendText(res, 502, '502 Bad Gateway');
    if (kind === 'live') return proxyLive(req, res, decision, upstream);
    // Without a socket a room only says whether this person may join it.
    if (kind === 'room' && req.method !== 'GET') return sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'A room is opened with GET.' } }, { allow: 'GET' });
    return proxyNewApi(req, res, decision, upstream, kind);
  }

  // A release's file list, by path, from the frontend server with the pass
  // the platform signed for it: fetched once per app and frontend hash
  // (lists never change), and read only for a request already allowed.
  function fileList(pass) {
    const claims = framework2.passClaims(pass);
    const key = claims && Number.isSafeInteger(claims.app) && /^[0-9a-f]{64}$/.test(String(claims.rel || ''))
      ? `${claims.app}:${claims.rel}` : null;
    if (!key) return Promise.reject(new Error('the frontend pass names no release'));
    const kept = fileLists.get(key);
    if (kept) {
      fileLists.delete(key);
      fileLists.set(key, kept);
      return kept;
    }
    const read = new Promise((resolve, reject) => {
      const ask = frontendTransport.request({
        protocol: frontend.protocol, hostname: frontend.hostname,
        port: frontend.port || (frontend.protocol === 'https:' ? 443 : 80),
        path: `${frontend.pathname.replace(/\/+$/, '')}/v1/list`, method: 'GET',
        headers: { host: frontend.host, [FRONTEND_PASS_HEADER]: pass, accept: 'application/json' },
        agent: frontendAgent, timeout: FRONTEND_TIMEOUT_MS,
      }, (listRes) => {
        const chunks = [];
        listRes.on('data', (c) => chunks.push(c));
        listRes.on('error', reject);
        listRes.on('end', () => {
          if (listRes.statusCode !== 200) return reject(new Error(`the frontend server answered ${listRes.statusCode} for a file list`));
          try {
            const list = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!list || !Array.isArray(list.files)) throw new Error('not a file list');
            return resolve(new Map(list.files.map((f) => [String(f.path), f])));
          } catch (err) { return reject(err); }
        });
      });
      ask.on('timeout', () => ask.destroy(new Error('the frontend server did not answer in time')));
      ask.on('error', reject);
      ask.end();
    });
    read.catch(() => { if (fileLists.get(key) === read) fileLists.delete(key); });
    fileLists.set(key, read);
    while (fileLists.size > FILE_LISTS_MAX) fileLists.delete(fileLists.keys().next().value);
    return read;
  }

  // One file of the release, from the frontend server. Its caching and
  // robots headers are an app host's (offline-cache.js, search-robots.js).
  // Its files' names are content-hashed already, so the page goes out as
  // stored but for the platform's shared files, which carry the page's own
  // version: without it, a browser that had the app open before ran its kept
  // older bridge once under a build that needed a newer one (30 Dec 2026).
  async function serveFile(req, res, decision, cached) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD' });
    if (!frontend) {
      log.error?.('[app-gate] GATE_FRONTEND_URL is not set; a new app\'s files cannot be served');
      return sendText(res, 503, 'This app is not available here.', { 'retry-after': '30' });
    }
    const pass = String(decision.headers['x-usernode-pass'] || '');
    let list;
    try {
      list = await fileList(pass);
    } catch (err) {
      log.warn?.('[app-gate] file list unavailable', err.message);
      if (res.headersSent) { res.destroy(); return undefined; }
      return unavailable(req, res);
    }
    if (req.aborted || res.destroyed) return undefined;
    const path = frontendPath(framework2.pathOf(req.url));
    let entry = path ? list.get(path) : null;
    if (!entry && cached) {
      // A kept decision may name the release before the one now live (a new
      // page asking for its new files): ask again, once, before a 404.
      let fresh;
      try { fresh = await decide(req, { fresh: true }); } catch {
        return sendText(res, 503, 'Homeroom is updating. Try again in a moment.', { 'retry-after': '5' });
      }
      if (fresh.decision.status < 200 || fresh.decision.status >= 300) return relayRefusal(res, fresh.decision);
      if (!isNewFramework(fresh.decision)) return sendText(res, 502, '502 Bad Gateway');
      return routeNewApp(req, res, { decision: fresh.decision, cached: false });
    }
    if (!entry && decision.headers['x-usernode-spa'] === '1' && offlineCache.isPageRequest(req)) entry = list.get('index.html');
    if (!entry) return sendText(res, 404, 'Not found', withRobots(req, {}, false));

    const headers = { host: frontend.host, [FRONTEND_PASS_HEADER]: pass, 'x-forwarded-for': forwardedFor(req) };
    if (req.headers['if-none-match']) headers['if-none-match'] = String(req.headers['if-none-match']);
    const filePath = String(entry.path).split('/').map(encodeURIComponent).join('/');
    const sent = frontendTransport.request({
      protocol: frontend.protocol, hostname: frontend.hostname,
      port: frontend.port || (frontend.protocol === 'https:' ? 443 : 80),
      path: `${frontend.pathname.replace(/\/+$/, '')}/v1/files/${filePath}`, method: req.method,
      headers, agent: frontendAgent, timeout: FRONTEND_TIMEOUT_MS,
    }, (upRes) => {
      sent.setTimeout(0);
      const out = cleanHeaders(upRes.headers);
      if (decision.headers[offlineCache.DECISION_HEADER] === offlineCache.DECISION_APP) {
        const cc = offlineCache.appCacheControl({
          method: req.method, url: req.url, status: upRes.statusCode,
          cacheControl: out['cache-control'], setCookie: out['set-cookie'],
        });
        if (cc) {
          out['cache-control'] = cc;
          delete out.expires;
          delete out.pragma;
        }
      }
      // Let the preview bridge match a paint to the document actually served.
      if (upRes.statusCode === 200 && entry.path === 'index.html' && /[?&]un-observe=1(?:&|$)/.test(req.url)) {
        out['server-timing'] = 'hr-release;desc="' + decision.headers['x-usernode-release'] + '"';
      }
      withRobots(req, out, false);
      const version = isHtml(out) ? offlineCache.assetVersion(String(entry.sha256 || '').slice(0, 12)) : '';
      if (version && upRes.statusCode === 200) {
        if (req.method === 'GET') return sendVersionedPage(upRes, res, 200, out, version, { stored: true });
        // The stored page's length, not the sent one's.
        delete out['content-length'];
      }
      res.writeHead(upRes.statusCode || 502, out);
      upRes.pipe(res);
    });
    sent.on('timeout', () => sent.destroy(new Error('the frontend server did not answer in time')));
    sent.on('error', (err) => {
      log.warn?.('[app-gate] frontend server failed', err.code || err.message);
      if (res.headersSent) { res.destroy(); return; }
      unavailable(req, res);
    });
    req.on('aborted', () => sent.destroy());
    sent.end();
    return undefined;
  }

  // What a new app's service receives: the request's own headers, without
  // anything only the platform sets and without any credential (cookies,
  // the frame's token, Authorization): the person is in the pass.
  function newApiHeaders(req, pass) {
    const headers = cleanHeaders(req.headers);
    for (const name of NEW_APP_HEADERS) delete headers[name];
    delete headers.cookie;
    delete headers['x-usernode-token'];
    delete headers['x-homeroom-visit'];
    delete headers.authorization;
    headers['x-forwarded-for'] = forwardedFor(req);
    headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] || 'https');
    headers['x-forwarded-host'] = String(req.headers.host || '');
    headers['x-usernode-pass'] = pass;
    return headers;
  }

  // What a runner is chosen by: the app's database, and for a room the room too.
  function newRouteKey(req, pass, kind) {
    const key = routeKey(pass, String(req.headers.host || '').toLowerCase().replace(/:\d+$/, ''));
    return kind === 'room' ? framework2.roomKey(key, req.url) : key;
  }

  // A table call or a function call (B5): held whole within B2's limits,
  // named when it writes, and sent once more, on a new connection (to
  // another runner, for a function), when the service fails before it
  // answers. A repeated write answers what the first one committed.
  function proxyNewApi(req, res, decision, upstream, kind) {
    const limit = framework2.BODY_LIMITS[kind];
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (size > limit) return;
      size += c.length;
      if (size <= limit) { chunks.push(c); return; }
      // Over the limit: answered at once, and the rest is read and dropped.
      chunks.length = 0;
      sendJson(res, 413, { error: { code: 'too_large', message: 'This request is too large.' } }, { connection: 'close' });
    });
    req.on('error', () => res.destroy());
    const onEnd = () => {
      if (size > limit) return undefined;
      const body = Buffer.concat(chunks);
      const pass = String(decision.headers['x-usernode-pass'] || '');
      const headers = newApiHeaders(req, pass);
      if (framework2.isWrite(req.method)) {
        headers['x-usernode-op'] = framework2.operationId({
          app: framework2.passClaims(pass)?.app, op: req.headers['x-homeroom-op'], method: req.method, path: req.url, body,
        });
      }
      headers['content-length'] = String(body.length);
      const service = upstreamTarget(upstream);
      const key = newRouteKey(req, pass, kind);
      const runner = kind === 'fn' || kind === 'room';
      const answerMs = kind === 'fn' ? wasmAnswerMs : tablesAnswerMs;
      const connectMs = runner ? wasmConnectMs : newApiConnectMs;
      const send = async (attempt, avoid) => {
        // A function goes to its app's runner, chosen as a twin's request is;
        // a table call to the table service's address.
        const addr = runner ? await pickRunner(upstream, avoid, key).catch(() => null) : null;
        const target = addr ? { host: addr, port: service.port } : service;
        const sendHeaders = attempt === 1 ? headers : { ...headers, 'x-usernode-resend': '1' };
        const proxied = http.request({
          hostname: target.host, port: target.port, path: req.url, method: req.method, headers: sendHeaders,
          agent: attempt === 1 ? upstreamAgent : false,
        }, (upRes) => {
          clearTimeout(connectTimer);
          clearTimeout(answerTimer);
          if (upRes.statusCode === 503) forgetDecision(req);
          const out = cleanHeaders(upRes.headers);
          const proofs = decision.headers['x-usernode-write-proofs'];
          if (kind === 'tables' && proofs && headers['x-usernode-op']) {
            const ok = upRes.statusCode >= 200 && upRes.statusCode < 300;
            out['x-homeroom-write-proof'] = proofs.split('.')[ok ? 0 : 1];
          }
          res.writeHead(upRes.statusCode || 502, withRobots(req, out, true));
          upRes.pipe(res);
        });
        let connected = false;
        proxied.on('socket', (socket) => {
          if (!socket.connecting) connected = true;
          else socket.once('connect', () => { connected = true; });
        });
        const connectTimer = setTimeout(() => {
          if (!connected) proxied.destroy(new Error('the service did not accept the connection in time'));
        }, connectMs);
        const answerTimer = setTimeout(() => proxied.destroy(new Error('the service did not begin its answer in time')), answerMs);
        proxied.on('error', (err) => {
          clearTimeout(connectTimer);
          clearTimeout(answerTimer);
          if (res.headersSent) { res.destroy(); return; }
          if (addr) {
            passedOver.set(addr, Date.now() + WASM_PASS_OVER_MS);
            recheckRunners(upstream);
          }
          if (attempt === 1 && !req.aborted) {
            log.warn?.('[app-gate] a new app\'s service failed before answering; sending once more', upstream, addr || '', err.code || err.message);
            send(2, addr);
            return;
          }
          log.warn?.('[app-gate] upstream failed', upstream, err.code || err.message);
          sendJson(res, 503, { error: { code: 'unavailable', message: 'Try again in a moment.' } }, { 'retry-after': '5' });
        });
        proxied.end(body);
      };
      send(1, null);
      return undefined;
    };
    req.on('end', onEnd);
    return undefined;
  }

  // The live-update stream (B7): one long request to the table service on a
  // connection of its own (`agent: false`), never from the shared pool,
  // whose sockets every other request waits on. Not sent twice: the SDK
  // opens it again, and reads its lists again when it does.
  // Reauthorize before forwarding each batch, including the first. An idle
  // stream also has to close after logout even if there are no more events.
  async function streamDraft(req, res, source, initial) {
    const allowed = async () => {
      const next = await askOnce(req);
      return next.status === 200 && next.headers['x-usernode-draft'] === '1'
        && next.headers['x-usernode-kind'] === 'live'
        && next.headers['x-usernode-release'] === initial.headers['x-usernode-release'];
    };
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try { if (!await allowed()) res.destroy(); } catch { res.destroy(); }
      finally { checking = false; }
    }, 5000);
    res.once('close', () => { clearInterval(timer); source.destroy(); });
    try {
      for await (const chunk of source) {
        if (!await allowed() || res.destroyed) return res.destroy();
        if (!res.write(chunk)) await new Promise(resolve => {
          const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
          res.once('drain', done);
          res.once('close', done);
        });
      }
      res.end();
    } catch { res.destroy(); }
    finally { clearInterval(timer); }
  }

  function proxyLive(req, res, decision, upstream) {
    if (req.method !== 'GET') return sendText(res, 405, 'Method Not Allowed', { allow: 'GET' });
    const target = upstreamTarget(upstream);
    const headers = newApiHeaders(req, String(decision.headers['x-usernode-pass'] || ''));
    const proxied = http.request({
      hostname: target.host, port: target.port, path: req.url, method: 'GET', headers, agent: false,
    }, (upRes) => {
      clearTimeout(connectTimer);
      clearTimeout(answerTimer);
      res.writeHead(upRes.statusCode || 502, withRobots(req, cleanHeaders(upRes.headers), true));
      if (creatorHost(req)) {
        void streamDraft(req, res, upRes, decision);
      } else upRes.pipe(res);
    });
    let connected = false;
    proxied.on('socket', (socket) => {
      if (!socket.connecting) connected = true;
      else socket.once('connect', () => { connected = true; });
    });
    const connectTimer = setTimeout(() => {
      if (!connected) proxied.destroy(new Error('the table service did not accept the stream in time'));
    }, newApiConnectMs);
    const answerTimer = setTimeout(() => proxied.destroy(new Error('the table service did not begin the stream in time')), liveAnswerMs);
    proxied.on('error', (err) => {
      clearTimeout(connectTimer);
      clearTimeout(answerTimer);
      if (res.headersSent) { res.destroy(); return; }
      log.warn?.('[app-gate] live stream failed', upstream, err.code || err.message);
      sendJson(res, 503, { error: { code: 'unavailable', message: 'Try again in a moment.' } }, { 'retry-after': '3' });
    });
    res.on('close', () => proxied.destroy());
    proxied.end();
    return undefined;
  }

  function writeRefusalToSocket(socket, decision) {
    const lines = [`HTTP/1.1 ${decision.status} ${http.STATUS_CODES[decision.status] || 'Error'}`];
    for (const name of RELAYED) {
      const value = decision.headers[name];
      if (value == null) continue;
      for (const v of [].concat(value)) lines.push(`${name}: ${v}`);
    }
    lines.push(`content-length: ${decision.body.length}`, 'connection: close', '', '');
    socket.end(Buffer.concat([Buffer.from(lines.join('\r\n')), decision.body]));
  }

  // Sockets handed over to a WebSocket pipe: the HTTP server no longer
  // closes them, so a drain ends them itself.
  const upgraded = new Set();
  let draining = false;

  async function onUpgrade(req, socket, head) {
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
    socket.on('error', () => socket.destroy());
    const secure = plainHttpRedirect(req);
    if (secure) {
      socket.end(`HTTP/1.1 308 Permanent Redirect\r\nlocation: ${secure}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      return;
    }
    let decision;
    try {
      decision = await askPlatform(req);
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    if (decision.status < 200 || decision.status >= 300) {
      writeRefusalToSocket(socket, decision);
      return;
    }
    if (socket.destroyed) return;
    // A new-framework app's one WebSocket is a room's (its lists' updates are
    // /live); the platform refuses any other, and an answer that says
    // otherwise is not used.
    if (isNewFramework(decision)) {
      const upstream = String(decision.headers['x-usernode-upstream'] || '');
      if (framework2.kindOf(req.url) === 'room' && decision.headers['x-usernode-kind'] === 'room'
        && req.method === 'GET' && SERVICE_NAME_RE.test(upstream)) {
        await proxyRoom(req, socket, head, decision, upstream);
        return;
      }
      socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    const upstream = String(decision.headers['x-usernode-upstream'] || '');
    if (!SERVICE_NAME_RE.test(upstream)) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    const target = upstreamTarget(upstream);
    const endActivity = activity.begin(upstream, req.url, { upgrade: true });
    const headers = upstreamHeaders(req, decision);
    // The handshake itself: these two are hop-by-hop everywhere else.
    headers.connection = 'Upgrade';
    headers.upgrade = String(req.headers.upgrade || 'websocket');
    const up = net.connect(target.port, target.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) {
        for (const v of [].concat(value)) lines.push(`${name}: ${v}`);
      }
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => { endActivity(); socket.destroy(); });
    up.once('close', endActivity);
    socket.on('close', () => { endActivity(); up.destroy(); });
  }

  function endSocket(socket, status, body = '', extra = '') {
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}\r\n${body ? 'content-type: application/json; charset=utf-8\r\n' : ''}${extra}`
      + `connection: close\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  // One person's connection to a room. A browser is told nothing about a
  // socket that did not open, so the SDK then asks the same path plainly.
  async function proxyRoom(req, socket, head, decision, upstream) {
    if (framework2.tooOld(framework2.versionOf(req), decision.headers['x-usernode-api-oldest'])) {
      forgetHost(String(req.headers.host || '').toLowerCase());
      endSocket(socket, 426, UPGRADE_REQUIRED);
      return;
    }
    const pass = String(decision.headers['x-usernode-pass'] || '');
    const conn = crypto.randomUUID();
    const headers = { ...newApiHeaders(req, pass), 'x-usernode-conn': conn, connection: 'Upgrade', upgrade: 'websocket' };
    const service = upstreamTarget(upstream);
    const key = newRouteKey(req, pass, 'room');
    let avoid = null;
    let up = null;
    for (let attempt = 1; attempt <= 2 && !up; attempt++) {
      const addr = await pickRunner(upstream, avoid, key).catch(() => null);
      up = await new Promise((resolve) => {
        const s = net.connect(service.port, addr || service.host);
        s.setTimeout(wasmConnectMs, () => s.destroy(new Error('the runner did not accept the connection in time')));
        s.once('connect', () => { s.setTimeout(0); s.removeAllListeners('error'); resolve(s); });
        s.once('error', () => { s.destroy(); resolve(null); });
      });
      if (!up && addr) {
        avoid = addr;
        passedOver.set(addr, Date.now() + WASM_PASS_OVER_MS);
        recheckRunners(upstream);
      }
    }
    if (!up) { endSocket(socket, 503, '', 'retry-after: 1\r\n'); return; }
    // The page left meanwhile.
    if (socket.destroyed) { up.destroy(); return; }
    const host = up.remoteAddress;
    let renewing = false;
    const renew = setInterval(async () => {
      if (renewing) return;
      renewing = true;
      try {
        const next = await askOnce(req);
        const allowed = next.status >= 200 && next.status < 300 && next.headers['x-usernode-kind'] === 'room';
        // The platform's own trouble says nothing about this person.
        if (!allowed && next.status >= 500) return;
        if (!allowed || !await renewRoom(host, service.port, req, conn, String(next.headers['x-usernode-pass'] || ''))) socket.destroy();
      } catch { /* Asked again at the next turn; the pass it has runs out. */ }
      finally { renewing = false; }
    }, roomRenewMs);
    const done = () => { clearInterval(renew); socket.destroy(); up.destroy(); };
    up.on('error', done);
    up.once('close', done);
    socket.once('close', done);
    up.setNoDelay(true);
    socket.setNoDelay?.(true);
    // The path alone: the address carries the frame's token, which stops here.
    const lines = [`GET ${framework2.pathOf(req.url)} HTTP/1.1`];
    for (const [name, value] of Object.entries(headers)) for (const v of [].concat(value)) lines.push(`${name}: ${v}`);
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  }

  // The new pass of a connection, told to the runner that holds it. False
  // when it holds no such connection.
  function renewRoom(host, port, req, conn, pass) {
    return new Promise((resolve, reject) => {
      const ask = http.request({ hostname: host, port, path: framework2.pathOf(req.url), method: 'POST', agent: false, timeout: wasmConnectMs * 2,
        headers: { host: String(req.headers.host || ''), 'x-usernode-pass': pass, 'x-usernode-conn': conn, 'content-length': '0' } }, (res) => {
        res.resume();
        res.on('end', () => (res.statusCode >= 500 ? reject(new Error(`the runner answered ${res.statusCode}`)) : resolve(res.statusCode === 200)));
        res.on('error', reject);
      });
      ask.on('timeout', () => ask.destroy(new Error('the runner did not answer in time')));
      ask.on('error', reject);
      ask.end();
    });
  }

  const server = http.createServer((req, res) => {
    // Draining: this connection ends with this answer.
    if (draining) res.setHeader('connection', 'close');
    onRequest(req, res).catch((err) => {
      log.error?.('[app-gate] request failed', err.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('502 Bad Gateway');
      } else {
        res.destroy();
      }
    });
  });
  server.on('upgrade', (req, socket, head) => { onUpgrade(req, socket, head).catch(() => socket.destroy()); });
  // Long-lived streams (SSE, uploads) are the app's to time out, not ours.
  server.requestTimeout = 0;
  // Outlive the ingress's 60-second idle timeout, as the platform does.
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 76_000;
  server.runtimeActivity = activity.snapshot;
  // A release replaced this pod. Its preStop sleep (services/kubernetes.js)
  // has already kept it serving until the ingress's Envoy stopped sending to
  // it, so what is left is what was in flight: accept nothing new, let each
  // answer finish and close its connection, and after `graceMs` end what is
  // still open (a stream, a WebSocket, a wake still waiting), whose clients
  // reconnect through the other gate. Resolves once nothing is left.
  server.drain = (graceMs = DRAIN_MS) => new Promise((resolve) => {
    draining = true;
    // A connection whose answer has gone out is idle: close it now, not at
    // its keep-alive timeout.
    const sweep = setInterval(() => server.closeIdleConnections(), 250);
    const cut = setTimeout(() => {
      server.closeAllConnections();
      for (const socket of upgraded) socket.destroy();
    }, graceMs);
    server.close(() => {
      clearInterval(sweep);
      clearTimeout(cut);
      resolve();
    });
  });
  return server;
}

function start() {
  const server = createGate({
    platformUrl: process.env.GATE_PLATFORM_URL,
    upstreamDomain: process.env.GATE_UPSTREAM_DOMAIN || '',
    upstreamPort: Number(process.env.GATE_UPSTREAM_PORT || 3000),
    frontendUrl: process.env.GATE_FRONTEND_URL || '',
  });
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`app gate listening on :${port}`));
  // No public Service or Ingress exposes this port. Network policy permits
  // only the platform's Pods; app code cannot forge activity observations.
  const telemetry = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/activity') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ...server.runtimeActivity(), podUid: process.env.GATE_POD_UID || '' }));
  });
  telemetry.listen(Number(process.env.GATE_ACTIVITY_PORT || 3001));
  // SIGTERM: drain, then exit. The activity port keeps answering until then,
  // so what this pod is still serving stays visible. A second signal exits
  // at once.
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) process.exit(0);
    shuttingDown = true;
    server.drain(DRAIN_MS).then(() => process.exit(0));
    setTimeout(() => process.exit(0), DRAIN_MS + 2000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) start();

module.exports = { createGate, stripGateCookies, cleanHeaders, anonymousRead, highestFor, plainHttpRedirect, HEALTH_PATH, DRAIN_MS, GATE_HEADERS, start };
