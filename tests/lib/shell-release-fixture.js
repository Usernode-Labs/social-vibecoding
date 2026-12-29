'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { buildShellRelease } = require('../../scripts/build-shell-release');
const { SHELL_ASSETS } = require('../../public/sw');
const ROOT = path.join(__dirname, '../..');
const ORIGIN = 'https://homeroom.test';

function fixture(t, letter, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-release-'));
  t?.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const revision = letter.repeat(40);
  const put = (url, body) => {
    const file = path.join(root, 'public', url);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  for (const url of SHELL_ASSETS) put(url, `/* stable ${url} */`);
  put('/index.html', `<!doctype html><html><head><meta name="platform-build" content="${revision}"><link rel="stylesheet" href="/b/${revision}/css/app.css"></head><body><div id="version"></div><input id="draft"><script type="module" src="/b/${revision}/js/app.js"></script></body></html>`);
  put('/js/app.js', `document.querySelector('#version').textContent = '${letter}';
    window.loadLazy = () => import('../shell/assets/shell-lazy.js');
    const report = () => navigator.serviceWorker.controller?.postMessage({ type: 'shell-client-build', build: document.querySelector('meta[name="platform-build"]').content });
    navigator.serviceWorker.addEventListener('controllerchange', report); report();
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});`);
  put('/css/app.css', 'body { color: rgb(10, 20, 30); }');
  put('/shell/assets/shell-lazy.js', `export const version = '${letter}';`);
  put('/sw.js', fs.readFileSync(path.join(ROOT, 'public/sw.js')));
  put('/sw-release.js', fs.readFileSync(path.join(ROOT, 'public/sw-release.js')));
  for (const [url, body] of Object.entries(overrides)) put(url, body);
  const manifest = buildShellRelease(root, { revision });
  return { root, revision, manifest, put, read: url => fs.readFileSync(path.join(root, 'public', url)) };
}

function memoryCaches() {
  const stores = new Map();
  const keyOf = request => new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;
  return {
    stores,
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name),
    open: async name => {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        match: async request => entries.get(keyOf(request))?.clone(),
        put: async (request, response) => { entries.set(keyOf(request), response.clone()); },
        keys: async () => [...entries.keys()].map(url => new Request(url)),
        delete: async request => entries.delete(keyOf(request)),
      };
    },
  };
}

function harness(initial, caches = memoryCaches()) {
  let serving = initial;
  const requests = [];
  // Every fetch with the cache mode it asked for, and what a browser HTTP
  // cache holds: a request that does not say 'reload' (or 'no-store') is
  // answered from it, as the browser would, and never reaches `requests`.
  const fetches = [];
  const httpCache = new Map();
  // A request (not 'reload') for one of these paths rejects with the given
  // error, as fetch does for a redirect the HTTP cache kept under
  // redirect: 'error', or for a timeout.
  const rejectFromCache = new Map();
  // The worker's AbortSignal.timeout, made controllable: a request (not
  // 'reload') for one of these paths gets its headers, then its signal times
  // out and its body read rejects with an AbortError, as a body that stalls
  // past the timeout does in some Chromium versions.
  const stallBody = new Set();
  const timers = new WeakMap();
  const WorkerAbortSignal = {
    timeout: () => { const c = new AbortController(); timers.set(c.signal, c); return c.signal; },
  };
  const clients = [];
  let failedPath = null;
  let offline = false;
  // Per-request round trip, and the document's X-Platform-Build-Policy.
  let latencyMs = 0;
  let buildPolicy = null;
  let refuseApart = false;
  // Web Locks: one queue per name, where shared holders run together.
  const queues = new Map();
  const locks = { request: (name, options, action) => {
    if (typeof options === 'function') { action = options; options = {}; }
    const queue = queues.get(name) || { shared: [], tail: Promise.resolve() };
    queues.set(name, queue);
    const shared = options.mode === 'shared';
    const after = shared ? queue.tail : Promise.all([queue.tail, ...queue.shared.splice(0)]);
    const run = after.then(() => action({ name }));
    const over = run.then(() => {}, () => {});
    if (shared) queue.shared.push(over); else queue.tail = over;
    return run;
  } };
  const fetcher = async (request, init = {}) => {
    const url = new URL(typeof request === 'string' ? request : request.url, ORIGIN);
    const mode = init.cache || 'default';
    fetches.push({ path: url.pathname, cache: mode, credentials: init.credentials || 'same-origin' });
    if (refuseApart && init.credentials === 'omit') return new Response('who are you?', { status: 401 });
    if (rejectFromCache.has(url.pathname) && mode !== 'reload' && mode !== 'no-store') {
      throw rejectFromCache.get(url.pathname);
    }
    if (stallBody.has(url.pathname) && mode !== 'reload' && mode !== 'no-store') {
      timers.get(init.signal)?.abort(new DOMException('signal timed out', 'TimeoutError'));
      const read = () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
      const stalled = { ok: true, status: 200, redirected: false, arrayBuffer: read, clone: () => stalled };
      return stalled;
    }
    if (httpCache.has(url.pathname) && mode !== 'reload' && mode !== 'no-store') {
      return new Response(httpCache.get(url.pathname), { headers: { 'x-platform-build': serving.revision } });
    }
    requests.push(url.pathname);
    if (offline) throw new Error('offline');
    if (latencyMs) await new Promise(resolve => setTimeout(resolve, latencyMs));
    const pathname = url.pathname.replace(/^\/b\/[a-f0-9]{40}/, '') || '/index.html';
    if (failedPath === pathname) return new Response('unavailable', { status: 503 });
    const headers = { 'x-platform-build': serving.revision,
      'x-platform-build-time': String(serving.revision.charCodeAt(0) * 1000) };
    if (buildPolicy && pathname === '/index.html') headers['x-platform-build-policy'] = buildPolicy;
    try { return new Response(serving.read(pathname), { headers }); }
    catch { return new Response('missing', { status: 404 }); }
  };
  // How long the worker gives an opening page before it downloads a new build
  // (sw.js pageStarted), shorter here.
  const quicker = source => [['PAGE_FIRST_READ_MS = 3000', 60], ['PAGE_QUIET_MS = 1000', 20], ['PAGE_READ_MS = 5000', 300], ['PAGE_START_MAX_MS = 12000', 900], ['PAGE_LOOK_MS = 250', 5]]
    .reduce((text, [name, ms]) => {
      if (!text.includes(name)) throw new Error(`the worker no longer says ${name}`);
      return text.replaceAll(name, name.replace(/\d+/, String(ms)));
    }, source);
  function worker(release) {
    const handlers = {};
    const lifecycle = [];
    vm.runInNewContext(quicker(release.read('/shell/worker.js').toString()), {
      self: { location: { origin: ORIGIN }, crypto: webcrypto, navigator: { locks },
        addEventListener: (name, handler) => { handlers[name] = handler; },
        skipWaiting: async () => { lifecycle.push('skipWaiting'); },
        clients: { matchAll: async () => clients, get: async id => clients.find(client => client.id === id), claim: async () => { lifecycle.push('claim'); } },
      },
      caches, fetch: fetcher, URL, Headers, Request, Response, AbortSignal: WorkerAbortSignal,
      setTimeout, clearTimeout,
    });
    async function dispatch(name, extra = {}) {
      const waits = [];
      let result;
      handlers[name]({ ...extra, waitUntil: promise => waits.push(promise), respondWith: promise => { result = promise; } });
      const response = await result;
      await Promise.all(waits);
      return response;
    }
    return {
      lifecycle, dispatch,
      install: () => dispatch('install'), activate: () => dispatch('activate'),
      get: (pathname, clientId = 'tab-a', navigate = false) => dispatch('fetch', {
        clientId, resultingClientId: navigate ? clientId : '',
        request: { method: 'GET', url: ORIGIN + pathname, headers: new Headers(), mode: navigate ? 'navigate' : 'cors' },
      }),
      // One of the page's own reads, on its way until `handled` settles.
      read: (pathname, handled) => dispatch('fetch', {
        clientId: 'tab-a', resultingClientId: '', handled,
        request: new Request(ORIGIN + pathname),
      }).catch(() => {}),
      needed: () => dispatch('message', { data: { type: 'shell-needed' } }),
      note: (id, build) => dispatch('message', { source: { id }, data: { type: 'shell-client-build', build } }),
      prefetch: async sha => {
        let reply;
        await dispatch('message', { data: { type: 'prefetch-shell', sha }, ports: [{ postMessage: value => { reply = value; } }] });
        return reply;
      },
    };
  }
  return {
    caches, requests, fetches, httpCache, rejectFromCache, stallBody, clients, worker,
    serve: next => { serving = next; },
    fail: pathname => { failedPath = pathname; },
    offline: value => { offline = value; },
    latency: ms => { latencyMs = ms; },
    policy: value => { buildPolicy = value; },
    refuseApart: value => { refuseApart = value; },
  };
}

module.exports = { fixture, memoryCaches, harness };
