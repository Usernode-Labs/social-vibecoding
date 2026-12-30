// The Kubernetes app gate (scripts/app-gate.js) in front of an app made on
// the new framework (framework v2, step 2; app-reviews/STEP2-BUILD-CONTRACT.md
// section 7, STEP2-FRONTEND-DESIGN.md A2 and A4, STEP2-BACKEND-DESIGN.md B5
// and B7), over real sockets: a fake platform that answers decisions the way
// framework2-platform/decision.js does, a fake frontend server that checks
// the frontend pass as scripts/serve-frontend.js does, a fake table service
// and runner, and an old app.
//
// What it pins:
//   * each kind of path goes to its own service with its own pass, and a
//     decision for one kind is never used for another (/app.js, then an API
//     read, within the 5 s an anonymous decision is kept);
//   * the file list is fetched with the frontend pass, once per release, and
//     only for a request the platform allowed; `/` is index.html; a path
//     that is no file is 404, or the index page for a single-page app's
//     page request; a kept decision that names an older release is asked
//     again before a 404;
//   * a request's own x-usernode-* and x-homeroom-op headers, cookies and
//     tokens never reach a new app's services;
//   * the 426, answered here, from a kept decision too;
//   * the operation ID, and one resend of a held write on a new connection;
//   * /live on a connection of its own, streamed;
//   * caching and robots headers.
//
// The old app's own behaviour is pinned in tests/app-gate-proxy.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const frontendKey = crypto.generateKeyPairSync('ed25519');
process.env.FRONTEND_PASS_KEY = Buffer.from(frontendKey.privateKey.export({ format: 'pem', type: 'pkcs8' })).toString('base64');
const frontendPass = require('../src/framework2-platform/frontend-pass');
const offlineCache = require('../src/services/offline-cache');
const routes = require('../src/framework2/routes');
const { createGate } = require('../scripts/app-gate');

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => {
  server.close(() => resolve());
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
});
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const silent = { error() {}, warn() {} };

const NEW = 'newapp.apps.test';
const SPA = 'spaapp.apps.test';
const OLD = 'oldapp.apps.test';
const OLD_PLAIN = 'oldplain.apps.test';
const DENY = 'denied.apps.test';
const LIAR = 'liar.apps.test';
const RELEASES = new Map([
  ['a', { seq: 3, hash: 'a'.repeat(64), files: ['index.html', 'app.js', 'old.js'] }],
  ['b', { seq: 4, hash: 'b'.repeat(64), files: ['index.html', 'app.js', 'new.js'] }],
  ['s', { seq: 1, hash: 'c'.repeat(64), files: ['index.html', 'app.js'] }],
]);
const byHash = (h) => [...RELEASES.values()].find((r) => r.hash === h);
const APP_ID = 21;

// What the platform says, and what each service saw.
const state = {
  live: 'a', oldest: 2, cacheApp: false,
  html: null, asks: [], listFetches: [], files: [], tables: [], runner: [], rooms: [], app: [], liveClosed: 0, roomsClosed: 0, shut: 0, flaky: new Map(),
};

// A table or function pass, as the platform signs one; the gate reads only
// its app (for the operation ID), so its signature here is a stand-in.
const apiPass = (scope, role) => `${Buffer.from(JSON.stringify({ v: 1, app: APP_ID, scope, role })).toString('base64url')}.sig`;

let platform; let frontend; let tables; let runner; let rooms; let oldApp;
let gate; let gatePort;
const ports = new Map();

test.before(async () => {
  platform = http.createServer((req, res) => {
    const host = req.headers['x-forwarded-host'];
    const uri = req.headers['x-forwarded-uri'];
    state.asks.push({ host, uri, method: req.headers['x-forwarded-method'], headers: req.headers });
    if (host === 'app--s5--d1.example') {
      res.setHeader('x-usernode-draft', '1');
      if (state.revoked) { res.writeHead(404); return res.end(); }
    }
    if (host === DENY) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('no'); }
    if (host === OLD || host === OLD_PLAIN) {
      res.writeHead(200, { 'x-usernode-upstream': 'app-old', ...(host === OLD ? { 'x-usernode-identity': 'IDENT' } : {}) });
      return res.end('ok');
    }
    const kind = host === LIAR ? 'file' : routes.kindOf(uri);
    if (kind === 'none') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":{"code":"not_found"}}'); }
    const release = RELEASES.get(host === SPA ? 's' : state.live);
    const headers = {
      'x-usernode-framework': '2', 'x-usernode-kind': kind,
      'x-usernode-release': String(release.seq), 'x-usernode-api-oldest': String(state.oldest),
    };
    if (req.headers['x-homeroom-visit'] === 'observed') headers['x-usernode-write-proofs'] = 'passed.denied';
    if (host === SPA) headers['x-usernode-spa'] = '1';
    // The members are the platform's own answer, with no pass and no service.
    if (kind === 'people') {
      res.writeHead(200, { ...headers, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ people: [{ id: 1, username: 'ana' }], more: false, asked: uri }));
    }
    if (kind === 'file') {
      headers['x-usernode-upstream'] = 'usernode-frontend';
      headers['x-usernode-pass'] = frontendPass.signPass({ appId: APP_ID, release: release.hash });
      if (state.cacheApp) headers[offlineCache.DECISION_HEADER] = offlineCache.DECISION_APP;
    } else if (kind === 'room') {
      if (state.shut) { res.writeHead(state.shut, { 'content-type': 'application/json' }); return res.end('{"error":{"code":"forbidden"}}'); }
      headers['x-usernode-upstream'] = 'usernode-wasm-prod-rooms';
      headers['x-usernode-pass'] = apiPass('room', 'member');
    } else {
      headers['x-usernode-upstream'] = kind === 'fn' ? 'usernode-wasm-prod-runner' : 'usernode-wasm-prod-tables';
      headers['x-usernode-pass'] = apiPass(kind === 'live' ? 'watch' : kind, 'guest');
    }
    res.writeHead(200, headers);
    return res.end('ok');
  });

  frontend = http.createServer((req, res) => {
    const checked = frontendPass.verifyPass(req.headers['x-usernode-frontend-pass'], frontendKey.publicKey);
    if (checked.error) { res.writeHead(403); return res.end(checked.error); }
    const release = byHash(checked.rel);
    if (req.url === '/v1/list') {
      state.listFetches.push(checked.rel);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ v: 1, files: release.files.map((path) => ({ path, sha256: sha256(state.html && path === 'index.html' ? state.html : path), size: 1, type: 'text/plain' })) }));
    }
    const path = decodeURIComponent(req.url.slice('/v1/files/'.length));
    state.files.push({ path, rel: checked.rel, headers: req.headers });
    if (!release.files.includes(path)) { res.writeHead(404); return res.end(); }
    // A real page (state.html), as serve-frontend sends one.
    if (state.html && path === 'index.html') {
      const etag = `"${sha256(state.html)}"`;
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', etag, 'content-length': String(Buffer.byteLength(state.html)) });
      return res.end(req.method === 'HEAD' ? null : state.html);
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-cache', etag: `"${sha256(path)}"` });
    return res.end(`${checked.rel.slice(0, 1)}:${path}`);
  });

  // The table service and the runner: what they saw; a "flaky" path drops
  // its first connection before answering; /live streams.
  const service = (seen) => (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url.endsWith('/flaky')) {
        const n = (state.flaky.get(req.url) || 0) + 1;
        state.flaky.set(req.url, n);
        if (n === 1) { req.socket.destroy(); return; }
      }
      // The release moved under a kept decision: a renamed or dropped column (B8).
      if (req.url.endsWith('/moved')) {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
        return res.end(JSON.stringify({ error: { code: 'unavailable', message: 'the app is being updated; try again' } }));
      }
      if (req.url === '/_homeroom/v1/live') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write('retry: 3000\n\n');
        setTimeout(() => res.write('event: change\ndata: \n\n'), 30);
        res.on('close', () => { state.liveClosed++; });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  };
  tables = http.createServer(service(state.tables));
  runner = http.createServer(service(state.runner));
  rooms = http.createServer(service(state.rooms));
  rooms.on('upgrade', (req, socket, head) => {
    state.rooms.push({ method: req.method, url: req.url, headers: req.headers, head: String(head) });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\nhello ');
    socket.on('data', (d) => socket.write(String(d).toUpperCase()));
    socket.on('error', () => {});
    socket.on('end', () => socket.end());
    socket.on('close', () => { state.roomsClosed++; });
  });
  oldApp = http.createServer((req, res) => {
    state.app.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('old app');
  });
  ports.set('platform', await listen(platform));
  ports.set('frontend', await listen(frontend));
  ports.set('usernode-wasm-prod-tables', await listen(tables));
  ports.set('usernode-wasm-prod-runner', await listen(runner));
  ports.set('usernode-wasm-prod-rooms', await listen(rooms));
  ports.set('app-old', await listen(oldApp));

  gate = createGate({
    platformUrl: `http://127.0.0.1:${ports.get('platform')}`,
    frontendUrl: `http://127.0.0.1:${ports.get('frontend')}`,
    resolveUpstream: (name) => ({ host: '127.0.0.1', port: ports.get(name) }),
    resolveRunners: async () => ['127.0.0.1'],
    retryWindowMs: 300,
    log: silent,
  });
  gatePort = await listen(gate);
});

test.after(async () => {
  for (const s of [gate, platform, frontend, tables, runner, rooms, oldApp]) await close(s);
});

// A test that counts the platform's answers uses a gate of its own
// (ownGate), so no decision another test left is kept.
test.beforeEach(() => {
  // The arrays the services push into are the state's own: keep them.
  for (const k of ['asks', 'listFetches', 'files', 'tables', 'runner', 'rooms', 'app']) state[k].length = 0;
  Object.assign(state, { html: null, live: 'a', oldest: 2, cacheApp: false, liveClosed: 0, roomsClosed: 0, shut: 0 });
  state.flaky.clear();
});

function send({ host = NEW, path = '/', method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gatePort, path, method, agent: false, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// A gate of its own, for a test that counts the platform's answers from a
// clean slate of kept decisions.
async function ownGate(t, options = {}) {
  const own = createGate({
    platformUrl: `http://127.0.0.1:${ports.get('platform')}`,
    frontendUrl: `http://127.0.0.1:${ports.get('frontend')}`,
    resolveUpstream: (name) => ({ host: '127.0.0.1', port: ports.get(name) }),
    resolveRunners: async () => ['127.0.0.1'],
    retryWindowMs: 300,
    log: silent,
    ...options,
  });
  const port = await listen(own);
  t.after(() => close(own));
  return (args) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: args.path || '/', method: args.method || 'GET', agent: false, headers: { host: args.host || NEW, ...(args.headers || {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (args.body != null) req.write(args.body);
    req.end();
  });
}

test('/app.js, then an API read, in one 5 s window: two decisions, each used for its own kind only', async (t) => {
  const go = await ownGate(t);
  const file = await go({ path: '/app.js' });
  assert.equal(file.status, 200);
  assert.equal(file.body, 'a:app.js');
  const read = await go({ path: '/_homeroom/v1/t/items?limit=5' });
  assert.equal(read.status, 200);
  assert.equal(state.asks.length, 2, 'the API read was asked for, not answered with the file\'s decision');
  // The table service got the tables pass, never the frontend pass.
  const seen = state.tables.at(-1);
  assert.equal(seen.url, '/_homeroom/v1/t/items?limit=5');
  assert.equal(JSON.parse(Buffer.from(seen.headers['x-usernode-pass'].split('.')[0], 'base64url')).scope, 'tables');
  assert.equal(seen.headers['x-usernode-frontend-pass'], undefined);
  // The frontend server got only its own pass.
  assert.ok(frontendPass.verifyPass(state.files.at(-1).headers['x-usernode-frontend-pass'], frontendKey.publicKey).rel);
  assert.equal(state.files.at(-1).headers['x-usernode-pass'], undefined);
  // Within the window each kind's decision is kept and used again.
  await go({ path: '/index.html' });
  await go({ path: '/_homeroom/v1/me' });
  assert.equal(state.asks.length, 2);
  // /live and a function are kinds of their own.
  await go({ path: '/_homeroom/v1/f/hello', method: 'GET' });
  assert.equal(state.asks.length, 3);
  assert.equal(state.runner.at(-1).url, '/_homeroom/v1/f/hello');
});

test('the file list: fetched with the pass once per release, only once allowed; `/` is index.html; 404 for no file', async (t) => {
  const go = await ownGate(t);
  const root = await go({ path: '/' });
  assert.equal(root.body, 'a:index.html');
  assert.equal((await go({ path: '/app.js?v=1' })).body, 'a:app.js');
  const missing = await go({ path: '/missing.js' });
  assert.equal(missing.status, 404);
  assert.equal((await go({ path: '/../etc/passwd' })).status, 404);
  assert.deepEqual(state.listFetches, ['a'.repeat(64)], 'one list per release');
  // A refused request never reaches the list.
  const denied = await go({ host: DENY, path: '/app.js' });
  assert.equal(denied.status, 403);
  assert.equal(state.listFetches.length, 1);
  // A path under /_homeroom/ that is no API is the platform's 404.
  assert.equal((await go({ path: '/_homeroom/v1/nope' })).status, 404);
  // Only GET and HEAD for a file.
  assert.equal((await go({ path: '/app.js', method: 'POST', body: 'x' })).status, 405);
});

test('the page\'s shared platform files carry a version that changes with the page; its own files do not', async (t) => {
  const page = (js) => `<!doctype html><title>Café</title><link rel="stylesheet" href="/usernode-native/v1/native.css"><script src="/usernode-bridge/v1/bridge.js"></script><script type="module" src="/assets/${js}.js"></script>`;
  const want = (html) => html.replace(/(native\.css|bridge\.js)/g, `$1?un-v=${sha256(html).slice(0, 12)}`);
  const first = page('index-A1');
  state.html = first;
  const one = await ownGate(t);
  const a = await one({ path: '/' });
  assert.equal(a.body, want(first));
  assert.equal(a.headers['content-length'], String(Buffer.byteLength(want(first))));
  assert.equal(a.headers.etag, `"${sha256(first)}"`, 'the page still answers for itself');
  assert.equal((await one({ path: '/', headers: { 'if-none-match': a.headers.etag } })).status, 304);
  const head = await one({ path: '/', method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], undefined, 'never the stored page\'s length');
  // A page for any path of a single-page app is the same page.
  const deep = await one({ host: SPA, path: '/lists/42', headers: { accept: 'text/html', 'sec-fetch-dest': 'document' } });
  assert.equal(deep.body, want(first));
  // The next build's page asks for its own copy.
  state.html = page('index-B2');
  const b = await (await ownGate(t))({ path: '/' });
  assert.equal(b.body, want(page('index-B2')));
  assert.notEqual(sha256(first).slice(0, 12), sha256(state.html).slice(0, 12));
});

test('a single-page app: a page request for any path is its index page; anything else is still 404', async (t) => {
  const go = await ownGate(t);
  const page = await go({ host: SPA, path: '/lists/42', headers: { accept: 'text/html', 'sec-fetch-dest': 'document' } });
  assert.equal(page.status, 200);
  assert.equal(page.body, 'c:index.html');
  const script = await go({ host: SPA, path: '/lists/42.js', headers: { accept: '*/*', 'sec-fetch-dest': 'script' } });
  assert.equal(script.status, 404);
  // An app that does not declare it: a page request for no file is 404.
  assert.equal((await go({ path: '/lists/42', headers: { accept: 'text/html' } })).status, 404);
});

test('a kept decision that names an older release is asked again before a 404', async (t) => {
  const go = await ownGate(t);
  assert.equal((await go({ path: '/old.js' })).body, 'a:old.js');
  state.live = 'b';
  // The new page asks for its new file within the window: asked again.
  const fresh = await go({ path: '/new.js' });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body, 'b:new.js');
  assert.equal(state.asks.length, 2);
  // A page is always asked, never served by a kept decision.
  await go({ path: '/', headers: { 'sec-fetch-dest': 'document' } });
  assert.equal(state.asks.length, 3);
});

test('a request\'s own x-usernode-*, x-homeroom-op, cookies and tokens never reach a new app\'s services', async () => {
  const spoofed = {
    'x-usernode-pass': 'forged', 'x-usernode-op': 'forged-op', 'x-usernode-kind': 'file', 'x-usernode-framework': '2',
    'x-usernode-upstream': 'app-old', 'x-usernode-identity': 'forged', 'x-usernode-frontend-pass': 'forged',
    'x-usernode-release': '99', 'x-usernode-api-oldest': '1', 'x-homeroom-op': 'op-abcdef12',
    cookie: '__Host-usernode_access=c; other=1', 'x-usernode-token': 'frame-token', authorization: 'Bearer x',
    'content-type': 'application/json',
  };
  const r = await send({ path: '/_homeroom/v1/t/items', method: 'POST', headers: spoofed, body: '{"title":"x"}' });
  assert.equal(r.status, 200);
  const seen = state.tables.at(-1).headers;
  assert.notEqual(seen['x-usernode-pass'], 'forged');
  assert.equal(JSON.parse(Buffer.from(seen['x-usernode-pass'].split('.')[0], 'base64url')).scope, 'tables');
  assert.notEqual(seen['x-usernode-op'], 'forged-op');
  for (const h of ['x-homeroom-op', 'x-usernode-kind', 'x-usernode-framework', 'x-usernode-upstream', 'x-usernode-identity',
    'x-usernode-frontend-pass', 'x-usernode-release', 'x-usernode-api-oldest', 'cookie', 'x-usernode-token', 'authorization']) {
    assert.equal(seen[h], undefined, h);
  }
  // The platform was asked with the person's credentials and none of the forged headers.
  const asked = state.asks.at(-1).headers;
  assert.equal(asked['x-usernode-token'], 'frame-token');
  for (const h of ['x-usernode-pass', 'x-usernode-op', 'x-homeroom-op', 'x-usernode-kind', 'x-usernode-framework']) assert.equal(asked[h], undefined, h);
  // A file request too.
  await send({ path: '/app.js', headers: spoofed });
  const file = state.files.at(-1).headers;
  for (const h of ['cookie', 'x-usernode-token', 'authorization', 'x-homeroom-op', 'x-usernode-pass']) assert.equal(file[h], undefined, h);
});

test('the 426: a too-old API version is answered here, from a kept decision too, and the host is asked again after', async (t) => {
  const go = await ownGate(t);
  const ok = await go({ path: '/_homeroom/v1/t/items', headers: { 'x-usernode-api-version': '2' } });
  assert.equal(ok.status, 200);
  assert.equal(state.asks.length, 1);
  const tooOld = await go({ path: '/_homeroom/v1/t/items', headers: { 'x-usernode-api-version': '1' } });
  assert.equal(tooOld.status, 426);
  assert.equal(JSON.parse(tooOld.body).error.code, 'upgrade_required');
  assert.equal(state.asks.length, 1, 'answered from the kept decision');
  assert.equal(state.tables.length, 1, 'never sent on');
  // The release moved: the next request is asked again.
  await go({ path: '/_homeroom/v1/t/items', headers: { 'x-usernode-api-version': '2' } });
  assert.equal(state.asks.length, 2);
  // No header, or one that is not a number: not an old page.
  assert.equal((await go({ path: '/_homeroom/v1/t/items' })).status, 200);
  assert.equal((await go({ path: '/_homeroom/v1/t/items', headers: { 'x-usernode-api-version': 'old' } })).status, 200);
  // A write, asked fresh, is refused the same way.
  const write = await go({ path: '/_homeroom/v1/t/items', method: 'POST', headers: { 'x-usernode-api-version': '1' }, body: '{}' });
  assert.equal(write.status, 426);
});

test('the operation ID: sha256(app, op, method, path, sha256(body)), the same for a repeat, new without an op', async () => {
  const body = '{"title":"milk"}';
  const path = '/_homeroom/v1/t/items';
  await send({ path, method: 'POST', headers: { 'x-homeroom-op': 'op-1234-abcd' }, body });
  const expected = sha256([APP_ID, 'op-1234-abcd', 'POST', path, sha256(body)].join('\n'));
  assert.equal(state.tables.at(-1).headers['x-usernode-op'], expected);
  await send({ path, method: 'POST', headers: { 'x-homeroom-op': 'op-1234-abcd' }, body });
  assert.equal(state.tables.at(-1).headers['x-usernode-op'], expected, 'a repeat names the same write');
  await send({ path, method: 'POST', headers: { 'x-homeroom-op': 'op-1234-abcd' }, body: '{"title":"eggs"}' });
  assert.notEqual(state.tables.at(-1).headers['x-usernode-op'], expected, 'another body is another write');
  await send({ path, method: 'POST', body });
  const a = state.tables.at(-1).headers['x-usernode-op'];
  await send({ path, method: 'POST', body });
  assert.notEqual(state.tables.at(-1).headers['x-usernode-op'], a, 'without the SDK\'s name, each is its own');
  assert.match(a, /^[0-9a-f]{64}$/);
  // A read carries none.
  await send({ path });
  assert.equal(state.tables.at(-1).headers['x-usernode-op'], undefined);
});

test('a held write is sent once more when the service drops it, with the same body and ID; a function too', async () => {
  const body = '{"title":"once"}';
  const r = await send({ path: '/_homeroom/v1/t/flaky', method: 'POST', headers: { 'x-homeroom-op': 'op-resend-1' }, body });
  assert.equal(r.status, 200);
  const [first, second] = state.tables.filter((s) => s.url === '/_homeroom/v1/t/flaky');
  assert.equal(first.body, body);
  assert.equal(second.body, body);
  assert.equal(second.headers['x-usernode-op'], first.headers['x-usernode-op']);
  assert.equal(first.headers['x-usernode-resend'], undefined);
  assert.equal(second.headers['x-usernode-resend'], '1');
  const fn = await send({ path: '/_homeroom/v1/f/flaky', method: 'POST', headers: { 'x-homeroom-op': 'op-resend-2' }, body: '{}' });
  assert.equal(fn.status, 200);
  assert.equal(state.runner.filter((s) => s.url === '/_homeroom/v1/f/flaky').length, 2);
  // Over B2's limit: refused here, never sent.
  const big = await send({ path: '/_homeroom/v1/t/items', method: 'POST', body: 'x'.repeat(routes.BODY_LIMITS.tables + 1) });
  assert.equal(big.status, 413);
  assert.ok(!state.tables.some((s) => s.body.length > routes.BODY_LIMITS.tables));
});

test('/live: a connection of its own, streamed as it comes, closed with the page', async () => {
  // A table call first, so the shared pool holds a kept-alive connection.
  await send({ path: '/_homeroom/v1/t/items' });
  assert.equal(state.tables.at(-1).headers.connection, 'keep-alive');
  const got = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gatePort, path: '/_homeroom/v1/live', agent: false, headers: { host: NEW, accept: 'text/event-stream' } }, (res) => {
      let text = '';
      res.on('data', (c) => {
        text += c;
        // The change arrives while the stream is still open.
        if (text.includes('event: change')) { resolve({ status: res.statusCode, headers: res.headers, text }); req.destroy(); }
      });
    });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
    req.end();
  });
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-type'], 'text/event-stream');
  assert.equal(got.headers['x-robots-tag'], 'noindex');
  const seen = state.tables.find((s) => s.url === '/_homeroom/v1/live');
  assert.equal(seen.headers.connection, 'close', 'not from the shared pool');
  assert.equal(JSON.parse(Buffer.from(seen.headers['x-usernode-pass'].split('.')[0], 'base64url')).scope, 'watch');
  // The page went: the stream to the table service goes too.
  for (let i = 0; i < 50 && state.liveClosed === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.liveClosed, 1);
  // Only a GET.
  assert.equal((await send({ path: '/_homeroom/v1/live', method: 'POST', body: '' })).status, 405);
});

test('caching and robots: an offline app\'s files keep the app\'s lifetime; API answers are never indexed', async (t) => {
  const go = await ownGate(t);
  state.cacheApp = true;
  const file = await go({ path: '/app.js' });
  assert.equal(file.headers['cache-control'], 'max-age=2592000');
  assert.equal(file.headers['x-robots-tag'], undefined);
  const api = await go({ path: '/_homeroom/v1/t/items' });
  assert.equal(api.headers['x-robots-tag'], 'noindex');
  assert.equal(api.headers['x-usernode-pass'], undefined, 'no decision header reaches the visitor');
  assert.equal(file.headers['x-usernode-pass'], undefined);
  // A preview's files are never indexed (search-robots.js).
  const preview = await go({ host: 'newapp--s42.apps.test', path: '/app.js' });
  assert.equal(preview.headers['x-robots-tag'], 'noindex');
  // The frontend server's ETag is passed on, and so is a revalidation.
  assert.ok(file.headers.etag);
  await go({ path: '/app.js', headers: { 'if-none-match': file.headers.etag } });
  assert.equal(state.files.at(-1).headers['if-none-match'], file.headers.etag);
});

test('the project\'s members: the platform\'s own answer, for that question only, read with GET', async (t) => {
  const go = await ownGate(t);
  const own = { cookie: '__Host-usernode_access=one', 'sec-fetch-site': 'same-origin' };
  for (const headers of [own, {}]) {
    state.asks.length = 0;
    const all = await go({ path: '/_homeroom/v1/people', headers });
    assert.equal(all.status, 200);
    assert.equal(all.headers['cache-control'], 'no-store');
    assert.equal(all.headers['x-usernode-release'], undefined, 'nothing the platform told the gate');
    assert.deepEqual(JSON.parse(all.body).people, [{ id: 1, username: 'ana' }]);
    const some = await go({ path: '/_homeroom/v1/people?ids=2', headers });
    assert.equal(JSON.parse(some.body).asked, '/_homeroom/v1/people?ids=2', 'not the answer to the question before');
    assert.equal(state.asks.length, 2);
  }
  assert.equal((await go({ path: '/_homeroom/v1/people', method: 'POST', headers: own, body: '{}' })).status, 405);
  assert.equal(state.tables.length + state.runner.length, 0, 'no service is asked');
});

test('a signed-in read from the app\'s own page is kept per credential and kind; a write is always asked', async (t) => {
  const go = await ownGate(t);
  const own = { cookie: '__Host-usernode_access=one', 'sec-fetch-site': 'same-origin' };
  await go({ path: '/_homeroom/v1/t/items', headers: own });
  await go({ path: '/_homeroom/v1/t/items?limit=2', headers: own });
  assert.equal(state.asks.length, 1);
  await go({ path: '/_homeroom/v1/t/items', headers: { ...own, cookie: '__Host-usernode_access=two' } });
  assert.equal(state.asks.length, 2, 'another credential is asked');
  await go({ path: '/_homeroom/v1/t/items', headers: { ...own, 'sec-fetch-site': 'cross-site' } });
  assert.equal(state.asks.length, 3, 'another site\'s request is asked');
  await go({ path: '/_homeroom/v1/t/items', method: 'POST', headers: own, body: '{}' });
  await go({ path: '/_homeroom/v1/t/items', method: 'POST', headers: own, body: '{}' });
  assert.equal(state.asks.length, 5, 'every write is asked');
  await go({ path: '/_homeroom/v1/f/hello', headers: own });
  assert.equal(state.asks.length, 6, 'a function is its own kind');
});

test('a 503 from a new app\'s service drops the kept decision it was sent with, so the retry is asked afresh', async (t) => {
  const go = await ownGate(t);
  const own = { cookie: '__Host-usernode_access=one', 'sec-fetch-site': 'same-origin' };
  await go({ path: '/_homeroom/v1/t/items', headers: own });
  await go({ path: '/_homeroom/v1/t/items', headers: own });
  assert.equal(state.asks.length, 1, 'kept');
  const moved = await go({ path: '/_homeroom/v1/t/moved', headers: own });
  assert.equal(moved.status, 503);
  assert.equal(state.asks.length, 1, 'that call was sent with the kept decision');
  await go({ path: '/_homeroom/v1/t/items', headers: own });
  assert.equal(state.asks.length, 2, 'the next one is decided afresh');
  // A signed-out read's kept decision goes the same way.
  await go({ path: '/_homeroom/v1/t/items' });
  await go({ path: '/_homeroom/v1/t/moved' });
  const before = state.asks.length;
  await go({ path: '/_homeroom/v1/t/items' });
  assert.equal(state.asks.length, before + 1);
});

test('a decision that names another kind of path is not used, and a new app has no WebSocket', async () => {
  const r = await send({ host: LIAR, path: '/_homeroom/v1/t/items' });
  assert.equal(r.status, 502);
  assert.equal(state.tables.length, 0);
  const upgraded = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gatePort, path: '/socket', agent: false,
      headers: { host: NEW, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } });
    req.on('response', (res) => resolve(res.statusCode));
    req.on('upgrade', () => resolve(101));
    req.on('error', reject);
    req.end();
  });
  assert.equal(upgraded, 404);
});

const ROOM = '/_homeroom/v1/r/match/7';
/** A room's socket through a gate of its own: `{ status }` when refused, else what it got, `say` and when it closed. */
async function openRoom(t, { path = `${ROOM}?v=2`, headers = {}, host = NEW, gateOptions = {} } = {}) {
  const own = createGate({
    platformUrl: `http://127.0.0.1:${ports.get('platform')}`, frontendUrl: `http://127.0.0.1:${ports.get('frontend')}`,
    resolveUpstream: (name) => ({ host: '127.0.0.1', port: ports.get(name) }), resolveRunners: async () => ['127.0.0.1'], roomRenewMs: 40, log: silent, ...gateOptions,
  });
  const port = await listen(own);
  let open = null;
  t.after(() => { open?.destroy(); return close(own); });
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, agent: false,
      headers: { host, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', ...headers } });
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); });
    req.on('upgrade', (_res, socket, first) => {
      const got = { status: 101, text: String(first), say: (v) => socket.write(v), end: () => socket.destroy() };
      got.closed = new Promise((done) => socket.once('close', done));
      socket.on('error', () => {});
      socket.on('data', (d) => { got.text += d; });
      open = socket;
      resolve(got);
    });
    req.on('error', reject);
    req.end();
  });
}
const soon = async (what, ok) => { for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(what); };

test('a room is one socket to its runner, with the pass and none of what the page says of itself', async (t) => {
  const ws = await openRoom(t, { headers: { 'x-usernode-conn': 'mine', 'x-usernode-pass': 'forged', cookie: 'a=1' } });
  assert.equal(ws.status, 101);
  ws.say('abc');
  await soon('both ways', () => ws.text === 'hello ABC');
  const [seen] = state.rooms;
  assert.equal(seen.headers['x-usernode-pass'], apiPass('room', 'member'));
  assert.match(seen.headers['x-usernode-conn'], /^[0-9a-f-]{36}$/);
  assert.equal(seen.headers.cookie, undefined);
  assert.doesNotMatch(seen.url, /\?/, "the address's token stays at the gate");
  ws.end();
  await soon('the runner hears it left', () => state.roomsClosed === 1);
});

test('the platform is asked again while a room is open: the pass is renewed, and no is the end of it', async (t) => {
  const ws = await openRoom(t);
  await soon('renewed', () => state.rooms.filter((r) => r.method === 'POST').length >= 2);
  const [opened, renewed] = state.rooms;
  assert.equal(renewed.headers['x-usernode-conn'], opened.headers['x-usernode-conn'], 'for that one connection');
  assert.equal(renewed.headers['x-usernode-pass'], apiPass('room', 'member'));
  // The platform's own trouble is not the person's.
  state.shut = 503;
  const asked = state.asks.length;
  await soon('asked in vain', () => state.asks.length > asked + 2);
  assert.equal(state.roomsClosed, 0);
  state.shut = 403;
  await ws.closed;
  await soon('the runner hears it', () => state.roomsClosed === 1);
});

test('a room is refused with its reason, on a plain GET too, and never by another method', async (t) => {
  assert.equal((await openRoom(t, { path: `${ROOM}?v=1` })).status, 426, 'a page older than the app allows');
  assert.equal((await openRoom(t, { host: DENY })).status, 403);
  const away = await openRoom(t, { gateOptions: { resolveUpstream: (name) => ({ host: '127.0.0.1', port: name === 'usernode-wasm-prod-rooms' ? 1 : ports.get(name) }) } });
  assert.equal(away.status, 503);
  assert.equal(away.headers['retry-after'], '1');
  assert.equal(state.rooms.length, 0);
  assert.equal((await send({ path: `${ROOM}?v=2` })).status, 200);
  assert.equal(state.rooms.at(-1).method, 'GET');
  assert.equal((await send({ path: `${ROOM}?v=2`, method: 'POST', body: '{}' })).status, 405);
  assert.equal(state.rooms.length, 1);
});

test('an old app is proxied as before: its identity as its token, no pass, no operation ID, no file list', async (t) => {
  const go = await ownGate(t);
  const r = await go({ host: OLD, path: '/app.js', headers: { 'x-homeroom-op': 'op-12345678' } });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'old app');
  const seen = state.app.at(-1);
  assert.equal(seen.headers['x-usernode-token'], 'IDENT', 'the identity, as the token the app reads');
  assert.equal(seen.headers['x-usernode-op'], undefined);
  assert.equal(seen.headers['x-usernode-pass'], undefined);
  // A header named like the SDK's reaches an old app, as any header did.
  assert.equal(seen.headers['x-homeroom-op'], 'op-12345678');
  await go({ host: OLD, path: '/other.js' });
  assert.equal(state.asks.filter((a) => a.host === OLD).length, 2, 'an identity answer is never kept, as before');
  assert.equal(state.listFetches.length, 0);
  assert.equal(state.tables.length, 0);
  // An old app's anonymous decision is kept by host, for every path alike.
  await go({ host: OLD_PLAIN, path: '/app.js' });
  await go({ host: OLD_PLAIN, path: '/_homeroom/v1/t/items' });
  await go({ host: OLD_PLAIN, path: '/_homeroom/v1/live' });
  assert.equal(state.asks.filter((a) => a.host === OLD_PLAIN).length, 1);
  assert.equal(state.app.filter((a) => a.url.startsWith('/_homeroom/')).length, 2, 'its own paths, served by it');
});

test('a preview exposes only the receipt matching the table service result', async () => {
  const headers = { 'x-homeroom-visit': 'observed' };
  const page = await send({ path: '/?un-observe=1' });
  assert.match(page.headers['server-timing'], /^hr-release;desc="\d+"$/);
  for (const [table, proof] of [['items', 'passed'], ['moved', 'denied']]) {
    const res = await send({ path: '/_homeroom/v1/t/' + table, method: 'POST', body: '{}', headers });
    assert.equal(res.headers['x-homeroom-write-proof'], proof);
    assert.equal(res.headers['x-usernode-write-proofs'], undefined);
    assert.equal(state.tables.at(-1).headers['x-homeroom-visit'], undefined);
  }
  const ordinary = await send({ path: '/_homeroom/v1/t/items', method: 'POST', body: '{}' });
  assert.equal(ordinary.headers['x-homeroom-write-proof'], undefined);
});

async function liveTable(fetch, controller) {
  const { sdkSource } = await import('../src/framework2/dev-host/node-sdk.ts');
  const window = { fetch };
  require('node:vm').runInNewContext(sdkSource(), {
    window, location: new URL('https://app.example/'), URL, URLSearchParams,
    AbortController: controller, TextDecoder,
    document: { querySelector: () => ({ getAttribute: () => '1' }) },
    // Only exercise the stream, without scheduling the initial table reads.
    setTimeout() {}, clearTimeout() {},
  });
  return window.homeroom.table('entries');
}

test('the last live subscriber closes the fetch once and a new route can subscribe', async () => {
  const streams = [];
  const table = await liveTable(async (path, { signal }) => {
    assert.equal(path, '/_homeroom/v1/live');
    // Like a browser fetch, abort errors the body. Cancelling its reader
    // afterward would reject with the same abort reason.
    const body = new ReadableStream({
      start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason));
      },
    });
    streams.push({ signal, body });
    return new Response(body);
  }, AbortController);
  const first = table.live(() => {});
  const second = table.live(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(streams.length, 1);
  assert.equal(streams[0].body.locked, true);
  first();
  assert.equal(streams[0].signal.aborted, false);
  second();
  assert.equal(streams[0].signal.aborted, true);
  const next = table.live(() => {});
  assert.equal(streams.length, 2);
  second();
  assert.equal(streams[1].signal.aborted, false);
  next();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(streams[1].signal.aborted, true);
});

test('without AbortController, stopping before or after headers cancels the live body', async () => {
  let cancellations = 0;
  const table = await liveTable(async () => new Response(new ReadableStream({
    cancel() {
      cancellations++;
      return Promise.reject(new DOMException('Stream closed', 'AbortError'));
    },
  })), undefined);
  const early = table.live(() => {});
  early();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancellations, 1);
  const later = table.live(() => {});
  await new Promise(resolve => setImmediate(resolve));
  later();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancellations, 2);
});

test('the preview SDK binds paint and final write outcomes to the served release', async () => {
  const source = require('node:fs').readFileSync(require.resolve('../public/usernode-bridge/v1/bridge.js'), 'utf8')
    .split('/* __USERNODE_HOMEROOM_SDK_BEGIN__ */')[1].split('/* __USERNODE_HOMEROOM_SDK_END__ */')[0];
  const visit = crypto.randomUUID() + '.' + Date.now() + '.' + 'a'.repeat(43);
  const location = new URL('https://preview.example/?un-observe=1');
  const posts = [], attempts = [], statuses = [201, 503, 201, 403];
  let connect;
  const window = {
    location, crypto, parent: { postMessage(message) { assert.equal(message.__homeroomVisitReady, true); } },
    addEventListener(type, fn) { if (type === 'message') connect = fn; },
    async fetch(url, init) {
      attempts.push(init.headers['x-homeroom-visit']);
      const status = statuses.shift();
      return new Response('{}', { status, headers: { 'retry-after': '0', 'x-homeroom-write-proof': String(status) } });
    },
  };
  require('node:vm').runInNewContext(source, {
    window, location, URL, URLSearchParams, setTimeout,
    document: {
      querySelector: () => ({ getAttribute: () => '1' }), visibilityState: 'visible',
      addEventListener() {}, removeEventListener() {},
    },
    performance: {
      timeOrigin: 1000, getEntriesByName: () => [{ startTime: 20 }],
      getEntriesByType: () => [{ serverTiming: [{ name: 'hr-release', description: '9' }] }],
    },
    PerformanceObserver: class { observe() {} disconnect() {} },
  });
  const receive = release => connect({ source: window.parent, data: { __homeroomVisit: visit, release },
    ports: [{ postMessage(message) { posts.push({ ...message }); } }] });
  const table = window.homeroom.table('entries');
  receive(8);
  await table.create({ text: 'private' });
  assert.deepEqual(posts, []);
  receive(9);
  await table.create({ text: 'private' });
  await assert.rejects(table.create({ text: 'private' }));
  assert.deepEqual(attempts, [undefined, visit, visit, visit]);
  assert.deepEqual(posts, [
    { kind: 'preview_painted', at: 1020 },
    { kind: 'table_write_ok', proof: '201' },
    { kind: 'table_write_failed', proof: '403' },
  ]);
});

test('somebody outside the project is asked to join for rows and writes, never for the list of members', async () => {
  const source = require('node:fs').readFileSync(require.resolve('../public/usernode-bridge/v1/bridge.js'), 'utf8')
    .split('/* __USERNODE_HOMEROOM_SDK_BEGIN__ */')[1].split('/* __USERNODE_HOMEROOM_SDK_END__ */')[0];
  const asked = [];
  const window = {
    location: new URL('https://app.example/'), crypto, addEventListener() {},
    dispatchEvent(event) { asked.push(event.type); },
    fetch: async () => new Response('{"error":{"code":"join_required","message":"Join"}}', { status: 403 }),
  };
  window.parent = window;
  require('node:vm').runInNewContext(source, {
    window, location: window.location, URL, URLSearchParams, setTimeout, CustomEvent: class { constructor(type) { this.type = type; } },
    document: { querySelector: () => ({ getAttribute: () => '1' }), addEventListener() {}, removeEventListener() {} },
  });
  const { homeroom } = window;
  for (const opts of [undefined, { ids: [1] }]) await assert.rejects(homeroom.people(opts), { code: 'join_required' });
  assert.deepEqual(asked, []);
  await assert.rejects(homeroom.table('entries').list(), { code: 'join_required' });
  await assert.rejects(homeroom.table('entries').create({ text: 'x' }), { code: 'join_required' });
  assert.deepEqual(asked, ['homeroom:join-required', 'homeroom:join-required']);
});

// The worker image runs starter tests against the same SDK with a minimal
// window and a separate location argument. There is no embedding page.
test('the worker can start the tables SDK without a browser parent or window.location', async () => {
  const { homeroomFor } = await import('../src/framework2/dev-host/node-sdk.ts');
  const sdk = homeroomFor('http://localhost');
  assert.equal(typeof sdk.table('entries').create, 'function');
});

test('verification requests always recheck access and never forward the probe credential', async t => {
  const go = await ownGate(t);
  const host = 'notes--s52--v3.apps.test';
  const headers = { authorization: 'DraftProbe ' + 'a'.repeat(64), 'sec-fetch-site': 'same-origin' };
  for (const path of ['/app.js', '/_homeroom/v1/t/items']) {
    for (let i = 0; i < 2; i++) {
      const response = await go({ host, path, headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
    }
  }
  assert.equal(state.asks.filter(a => a.host === host).length, 4);
  assert.equal(state.tables.at(-1).headers.authorization, undefined);
});

test('draft decisions are fresh and an open stream cannot deliver after revocation', { timeout: 10000 }, async () => {
  const host = 'app--s5--d1.example';
  assert.equal((await send({ host: 'app--s5--d2.example' })).status, 404, 'old gate response');
  for (const path of ['/', '/', '/_homeroom/v1/me']) {
    const r = await send({ host, path });
    assert.equal(r.status, 200);
    assert.match(r.headers['cache-control'], /no-store/);
  }
  assert.equal(state.asks.filter(q => q.host === host).length, 3);
  const text = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: gatePort, path: '/_homeroom/v1/live', agent: false, headers: { host } }, res => {
      let body = '';
      res.on('data', chunk => { state.revoked = true; body += chunk; });
      res.on('close', () => resolve(body));
    }).on('error', reject);
  });
  assert.match(text, /retry/);
  assert.doesNotMatch(text, /event: change/);
  assert.equal((await send({ host })).status, 404);
});
