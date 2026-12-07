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
//   PORT                  this server's port (default 3000)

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

// The same stripping the Caddyfile does with a header_up replacement: the
// access cookie, the anonymous marker and the sign-in hop's state
// (src/services/edge-gate.js cookieNames).
const GATE_COOKIE_RE = /^(?:__Host-usernode|__usernode)_(?:access|anon|state|embed)$/;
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
const GATE_HEADERS = ['x-usernode-identity', 'x-usernode-upstream', 'x-usernode-gate', 'x-usernode-applink', 'x-usernode-cache', 'x-usernode-runtime-sleep', 'x-usernode-asset-version',
  // A Wasm twin's pass, its runtime and each write's operation ID
  // (runtime/wasm/README.md): only the platform and this gate set them.
  'x-usernode-pass', 'x-usernode-runtime', 'x-usernode-op', 'x-usernode-resend'];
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

// Rewrites a page from `upRes` into `res`, or passes it through as it came.
function sendVersionedPage(upRes, res, status, headers, version) {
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
    const out = Buffer.from(offlineCache.versionAssetUrls(page.toString('latin1'), version), 'latin1');
    const next = { ...headers, 'content-length': String(out.length) };
    delete next['content-encoding'];
    // The validators named the app's own bytes, not these.
    delete next.etag;
    delete next['last-modified'];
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

  const anonDecisions = new Map(); // host -> { at, decision }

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
      'x-usernode-gate': 'kubernetes',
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
    const cacheable = anonymousRead(req);
    const host = String(req.headers.host || '').toLowerCase();
    if (cacheable) {
      const hit = anonDecisions.get(host);
      if (hit && Date.now() - hit.at < anonCacheMs) return hit.decision;
    }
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
    // Only an allow, and never one that carries an identity.
    if (cacheable && anonCacheMs > 0 && decision.status >= 200 && decision.status < 300
      && !decision.headers['x-usernode-identity'] && !decision.headers['x-usernode-runtime-sleep']) {
      if (anonDecisions.size >= 1000) anonDecisions.clear();
      anonDecisions.set(host, { at: Date.now(), decision });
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
    let decision;
    try {
      decision = await askPlatform(req);
    } catch (err) {
      log.error?.('[app-gate] platform unreachable', err.message);
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' });
      return res.end('Homeroom is updating. Try again in a moment.');
    }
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
          && /^\s*text\/html\b/i.test(String(headers['content-type'] || ''))) {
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

module.exports = { createGate, stripGateCookies, cleanHeaders, anonymousRead, highestFor, HEALTH_PATH, DRAIN_MS, GATE_HEADERS, start };
