// The page library of an app made on the new framework (framework v2, step
// 2; app-reviews/STEP2-FRONTEND-DESIGN.md A4, STEP2-BACKEND-DESIGN.md B9):
// the API-version wrapper, the guarded reload and the SDK (`window.homeroom`)
// in public/usernode-bridge/v1/bridge.js, the whole bridge run in a sandbox
// as a page at the app's own address, in Homeroom's frame, and with the phone
// app's native channel.
//
// What it pins:
//   * only a page that carries <meta name="usernode-api-version"> gets any
//     of it: an older app's page has no `homeroom` and its requests go out
//     as they did;
//   * every request to the app's own API, by fetch (whatever form its
//     headers take, a Request included) or XMLHttpRequest, names the page's
//     API version, and a 426 reloads the page once, after fetching it again
//     past the cache;
//   * the SDK's calls: the paths and queries the table service reads, the
//     frame's token, one operation name per write kept across its retries,
//     HomeroomError, join_required announced, and one shared live stream.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const BRIDGES = ['public/usernode-bridge/v1/bridge.js', 'public/usernode-bridge.js'];
const sources = new Map(BRIDGES.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
const ORIGIN = 'https://notes.apps.example';
const CONTEXTS = [
  { name: 'a page at the app\'s own address', inIframe: false, native: false },
  { name: 'Homeroom\'s frame', inIframe: true, native: false },
  { name: 'the phone app\'s native channel', inIframe: false, native: true },
];

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
});

// The SSE stream /live answers: what is pushed into it reaches the page.
function sseStream() {
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const enc = new TextEncoder();
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push: (text) => controller.enqueue(enc.encode(text)),
  };
}

/**
 * The whole bridge in a sandbox. `route(call)` answers each fetch (a
 * Response, or a thrown error for a lost request); `calls` is every fetch
 * the page made, with its headers as sent.
 */
function loadBridge({
  file = BRIDGES[0], meta = '3', inIframe = false, native = false, search = '?token=TKN',
  storage = memoryStorage(), route = () => json(200, {}), scale = 0.001,
} = {}) {
  const calls = [];
  const xhrs = [];
  const events = [];
  const listeners = new Map();
  let reloads = 0;
  const location = {
    href: `${ORIGIN}/list${search}#top`, origin: ORIGIN, host: 'notes.apps.example', hostname: 'notes.apps.example',
    protocol: 'https:', pathname: '/list', search, hash: '#top',
    reload() { reloads++; },
    replace() {},
  };
  const element = () => ({
    style: {}, children: [], classList: { add() {}, remove() {}, contains() { return false; } },
    appendChild(c) { this.children.push(c); return c; }, setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {}, attachShadow() { return element(); }, remove() {},
  });
  const document = {
    readyState: 'complete', cookie: '', title: 'Notes',
    currentScript: { src: `${ORIGIN}/usernode-bridge/v1/bridge.js` },
    head: element(), body: element(), documentElement: element(),
    querySelector(sel) {
      if (meta != null && String(sel).includes('usernode-api-version')) return { getAttribute: (n) => (n === 'content' ? meta : null) };
      return null;
    },
    querySelectorAll() { return []; },
    getElementById() { return null; },
    createElement: element,
    addEventListener() {}, removeEventListener() {},
  };
  class FakeXHR {
    constructor() { this.headers = {}; this.status = 0; this.listeners = {}; xhrs.push(this); }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(name, value) { this.headers[name.toLowerCase()] = this.headers[name.toLowerCase()] ? `${this.headers[name.toLowerCase()]}, ${value}` : value; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    send() {
      const answer = route({ url: new URL(this.url, location.href).href, method: this.method, headers: this.headers, xhr: true });
      this.status = answer.status;
      setImmediate(() => (this.listeners.loadend || []).forEach((fn) => fn()));
    }
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    Date, Math, Promise, JSON, URL, URLSearchParams, Headers, Request, Response, TextDecoder, TextEncoder,
    AbortController, ReadableStream, Uint8Array, Error, Object, Array, String, Number, Symbol, Map, Set, WeakMap,
    crypto: globalThis.crypto,
    atob: (v) => Buffer.from(v, 'base64').toString('binary'),
    btoa: (v) => Buffer.from(v, 'binary').toString('base64'),
    setTimeout: (fn, ms) => setTimeout(fn, (ms || 0) * scale),
    clearTimeout, setInterval: () => 0, clearInterval() {}, setImmediate,
    queueMicrotask,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    location, document,
    navigator: { userAgent: 'test', serviceWorker: undefined, onLine: true },
    history: { replaceState() {}, pushState() {} },
    sessionStorage: storage,
    localStorage: memoryStorage(),
    XMLHttpRequest: FakeXHR,
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
    removeEventListener() {},
    dispatchEvent(e) { events.push({ type: e.type, detail: e.detail }); (listeners.get(e.type) || []).forEach((fn) => fn(e)); return true; },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    fetch: async (input, init) => {
      const isRequest = input && typeof input === 'object' && 'url' in input;
      const url = new URL(isRequest ? input.url : String(input), location.href).href;
      const headers = Object.fromEntries(new Headers(init && init.headers != null ? init.headers : (isRequest ? input.headers : undefined)));
      const call = { url, method: (init && init.method) || (isRequest ? input.method : 'GET'), headers, body: init && init.body, cache: init && init.cache, signal: init && init.signal };
      calls.push(call);
      return route(call);
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.parent = inIframe ? { postMessage() {} } : sandbox;
  sandbox.top = sandbox.parent;
  if (native) {
    sandbox.Usernode = {
      postMessage(raw) {
        const request = JSON.parse(raw);
        setImmediate(() => sandbox.__usernodeResolve?.(request.id, request.method === 'getBridgeInfo' ? { version: 5, capabilities: [] } : true, null));
      },
    };
  }
  vm.createContext(sandbox);
  vm.runInContext(sources.get(file), sandbox);
  return {
    sandbox, calls, xhrs, events,
    get reloads() { return reloads; },
    api: () => calls.filter((c) => new URL(c.url).pathname.startsWith('/_homeroom/')),
  };
}

const settle = async (ms = 20) => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, ms)); };

for (const file of BRIDGES) {
  test(`${file}: a ten-digit PostgreSQL API version enables the SDK`, () => {
    assert.equal(loadBridge({ file, meta: '2147483647' }).sandbox.homeroom.apiVersion, 2147483647);
    assert.equal(loadBridge({ file, meta: '2147483648' }).sandbox.homeroom, undefined);
  });
  test(`${file}: an older app's page gets none of it`, async () => {
    const env = loadBridge({ file, meta: null });
    assert.equal(env.sandbox.homeroom, undefined);
    await env.sandbox.fetch('/_homeroom/v1/t/items', { headers: { accept: 'application/json' } });
    assert.equal(env.calls.at(-1).headers['x-usernode-api-version'], undefined);
    const xhr = new env.sandbox.XMLHttpRequest();
    xhr.open('GET', '/_homeroom/v1/t/items');
    xhr.send();
    assert.equal(xhr.headers['x-usernode-api-version'], undefined);
    assert.equal(xhr.__unApi, undefined, 'the request is not even looked at');
    // A meta that is not a version is no version.
    for (const meta of ['', '0', 'v2', '1.5', '-1']) assert.equal(loadBridge({ file, meta }).sandbox.homeroom, undefined, meta);
  });
}

for (const ctx of CONTEXTS) {
  test(`in ${ctx.name}: the SDK's calls, with the version, the frame's token and a name for each write`, async () => {
    const answers = new Map([
      ['GET /_homeroom/v1/t/items', json(200, { rows: [{ id: 1, title: 'milk' }], next: 'CUR2' })],
      ['GET /_homeroom/v1/t/items/7', json(200, { id: 7, title: 'eggs' })],
      ['GET /_homeroom/v1/t/items/8', json(404, { error: { code: 'not_found', message: 'no such row' } })],
      ['GET /_homeroom/v1/t/items/count', json(200, { count: 10000, more: true })],
      ['POST /_homeroom/v1/t/items', json(201, { id: 9, title: 'bread' })],
      ['PATCH /_homeroom/v1/t/items/9', json(200, { id: 9, title: 'rye' })],
      ['DELETE /_homeroom/v1/t/items/9', json(200, { id: 9 })],
      // A function's value as it returned it, even one with a `result` key.
      ['POST /_homeroom/v1/f/claimSpot', json(200, { result: { claim: 4 } })],
      ['GET /_homeroom/v1/me', json(200, { id: 31, username: 'jo', role: 'member' })],
    ]);
    const env = loadBridge({ ...ctx, route: (c) => answers.get(`${c.method} ${new URL(c.url).pathname}`)?.clone() || json(200, {}) });
    const hr = env.sandbox.homeroom;
    const items = hr.table('items');
    const page = await items.list({
      where: { list: 3, done: false, due: { lt: '2026-12-01', gte: '2026-11-01' }, tag: null, id: [1, 2] },
      order: '-created_at', limit: 50, cursor: 'CUR1', mine: true,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(page)), { rows: [{ id: 1, title: 'milk' }], next: 'CUR2' });
    const listed = new URL(env.api().at(-1).url);
    assert.deepEqual(listed.searchParams.getAll('where'), ['list.eq.3', 'done.eq.false', 'due.lt.2026-12-01', 'due.gte.2026-11-01', 'tag.null.true', 'id.in.[1,2]']);
    assert.deepEqual(['order', 'limit', 'cursor', 'mine'].map((k) => listed.searchParams.get(k)), ['-created_at', '50', 'CUR1', '1']);
    assert.equal(JSON.parse(JSON.stringify(await items.get(7))).title, 'eggs');
    assert.equal(await items.get(8), null, 'a row that is not there, or not theirs, is null');
    assert.deepEqual(JSON.parse(JSON.stringify(await items.count({ where: { done: true } }))), { count: 10000, more: true });
    assert.deepEqual(new URL(env.api().at(-1).url).searchParams.getAll('where'), ['done.eq.true']);
    const made = await items.create({ title: 'bread' });
    assert.equal(made.id, 9);
    const create = env.api().find((c) => c.method === 'POST' && c.url.endsWith('/t/items'));
    assert.equal(create.body, '{"title":"bread"}');
    assert.equal(create.headers['content-type'], 'application/json');
    assert.match(create.headers['x-homeroom-op'], /^[0-9a-f-]{36}$/);
    assert.equal((await items.update(9, { title: 'rye' })).title, 'rye');
    await items.remove(9);
    assert.deepEqual(JSON.parse(JSON.stringify(await hr.call('claimSpot', { shiftId: 4 }))), { result: { claim: 4 } });
    const me = await hr.me();
    assert.equal(me.role, 'member');
    await hr.me();
    assert.equal(env.api().filter((c) => c.url.endsWith('/me')).length, 1, 'read once a page');

    for (const c of env.api()) {
      assert.equal(c.headers['x-usernode-api-version'], '3', c.url);
      assert.equal(c.headers['x-usernode-token'], 'TKN', c.url);
      assert.equal(c.cache, 'no-store');
      if (c.method === 'GET') assert.equal(c.headers['x-homeroom-op'], undefined);
      else assert.ok(c.headers['x-homeroom-op'], `${c.method} ${c.url} is named`);
    }
    const ops = env.api().filter((c) => c.method !== 'GET').map((c) => c.headers['x-homeroom-op']);
    assert.equal(new Set(ops).size, ops.length, 'each write its own name');
  });
}

test('the version rides on the app\'s own API requests, in every form a request can take, and nowhere else', async () => {
  const env = loadBridge({ inIframe: true });
  const f = env.sandbox.fetch;
  const H = env.sandbox.Headers;
  await f('/_homeroom/v1/t/a');
  await f('/_homeroom/v1/t/b', { headers: { accept: 'application/json' } });
  await f('/_homeroom/v1/t/c', { headers: new H({ accept: 'application/json' }) });
  await f('/_homeroom/v1/t/d', { headers: [['accept', 'application/json']] });
  await f(new env.sandbox.Request(`${ORIGIN}/_homeroom/v1/t/e`, { headers: { 'x-own': '1' } }));
  await f(`${ORIGIN}/_homeroom/v1/t/f`, { headers: { 'X-Usernode-Api-Version': '2' } });
  await f('/api/legacy');
  await f('https://elsewhere.example/_homeroom/v1/t/g');
  const by = (p) => env.calls.find((c) => c.url.endsWith(p)).headers;
  for (const p of ['/t/a', '/t/b', '/t/c', '/t/d', '/t/e']) assert.equal(by(p)['x-usernode-api-version'], '3', p);
  assert.equal(by('/t/b').accept, 'application/json', 'its own headers kept');
  assert.equal(by('/t/e')['x-own'], '1', 'a Request\'s own headers kept');
  assert.equal(by('/t/f')['x-usernode-api-version'], '2', 'one the page names itself is kept');
  assert.equal(by('/api/legacy')['x-usernode-api-version'], undefined);
  assert.equal(by('/t/g')['x-usernode-api-version'], undefined, 'never to another origin');

  const xhr = new env.sandbox.XMLHttpRequest();
  xhr.open('POST', '/_homeroom/v1/t/items');
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.send('{}');
  assert.equal(xhr.headers['x-usernode-api-version'], '3');
  const named = new env.sandbox.XMLHttpRequest();
  named.open('GET', '/_homeroom/v1/t/items');
  named.setRequestHeader('X-Usernode-Api-Version', '1');
  named.send();
  assert.equal(named.headers['x-usernode-api-version'], '1', 'not sent twice');
  const other = new env.sandbox.XMLHttpRequest();
  other.open('GET', '/api/legacy');
  other.send();
  assert.equal(other.headers['x-usernode-api-version'], undefined);
});

test('a 426 reloads the page once, fetching it again past the cache first; never in a loop', async () => {
  const storage = memoryStorage();
  const route = (c) => (new URL(c.url).pathname.startsWith('/_homeroom/') ? json(426, { error: { code: 'upgrade_required' } }) : new Response('<!doctype html>', { status: 200 }));
  const env = loadBridge({ storage, route });
  const res = await env.sandbox.fetch('/_homeroom/v1/t/items');
  assert.equal(res.status, 426, 'the page still gets its answer');
  await settle();
  assert.equal(env.reloads, 1);
  const refetch = env.calls.find((c) => c.cache === 'reload');
  assert.equal(refetch.url, `${ORIGIN}/list?token=TKN`, 'the page itself, without its fragment');
  assert.ok(env.calls.indexOf(refetch) > 0);
  // The page came back and is still too old: it stays put.
  const again = loadBridge({ storage, route });
  await again.sandbox.fetch('/_homeroom/v1/t/items');
  await settle();
  assert.equal(again.reloads, 0);
  // With nowhere to remember it, it never reloads.
  const blind = loadBridge({ storage: null, route });
  await blind.sandbox.fetch('/_homeroom/v1/t/items');
  await settle();
  assert.equal(blind.reloads, 0);
  // An XMLHttpRequest's 426 does the same.
  const viaXhr = loadBridge({ route });
  const xhr = new viaXhr.sandbox.XMLHttpRequest();
  xhr.open('GET', '/_homeroom/v1/t/items');
  xhr.send();
  await settle();
  assert.equal(viaXhr.reloads, 1);
  // And the SDK's own call, which also throws.
  const viaSdk = loadBridge({ route });
  await assert.rejects(viaSdk.sandbox.homeroom.table('items').list(), (e) => e.status === 426);
  await settle();
  assert.equal(viaSdk.reloads, 1);
});

test('errors are HomeroomErrors; join_required is announced; a lost write is sent again under its name', async () => {
  let lost = 2;
  const route = (c) => {
    const p = new URL(c.url).pathname;
    if (p === '/_homeroom/v1/t/bad') return json(400, { error: { code: 'bad_request', message: 'title is required', field: 'title' } });
    if (p === '/_homeroom/v1/t/club') return json(403, { error: { code: 'join_required', message: 'Join to add things' } });
    if (p === '/_homeroom/v1/t/unique') return json(409, { error: { code: 'conflict', message: 'Already there', field: 'title', columns: ['list', 'title'] } });
    if (p === '/_homeroom/v1/t/many') return json(201, { rows: [{ id: 1 }, { id: 2 }] });
    if (p === '/_homeroom/v1/me') return json(200, null);
    if (p === '/_homeroom/v1/t/guest') return json(401, { error: 'account_required', message: 'Make an account to continue.' });
    if (p === '/_homeroom/v1/t/flaky') { if (lost-- > 0) throw new TypeError('Failed to fetch'); return json(201, { id: 5 }); }
    if (p === '/_homeroom/v1/t/down') throw new TypeError('Failed to fetch');
    if (p === '/_homeroom/v1/t/busy') { return lost-- > -2 ? json(503, { error: { code: 'unavailable' } }, { 'retry-after': '1' }) : json(200, { rows: [], next: null }); }
    return json(200, {});
  };
  const env = loadBridge({ route });
  const hr = env.sandbox.homeroom;
  const bad = await hr.table('bad').create({}).catch((e) => e);
  assert.ok(bad instanceof hr.HomeroomError);
  assert.ok(bad instanceof env.sandbox.Error);
  assert.deepEqual([bad.status, bad.code, bad.field, bad.message], [400, 'bad_request', 'title', 'title is required']);
  const club = await hr.table('club').create({ title: 'x' }).catch((e) => e);
  assert.equal(club.code, 'join_required');
  assert.deepEqual(env.events.filter((e) => e.type === 'homeroom:join-required').map((e) => e.detail.code), ['join_required']);
  const taken = await hr.table('unique').create({ title: 'x' }).catch((e) => e);
  assert.deepEqual([taken.status, taken.code, JSON.parse(JSON.stringify(taken.columns))], [409, 'conflict', ['list', 'title']]);
  const many = await hr.table('many').create([{ title: 'a' }, { title: 'b' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(many)), [{ id: 1 }, { id: 2 }], 'an array made answers its rows');
  assert.equal(await hr.me(), null, 'a guest is nobody');
  const guest = await hr.table('guest').create({ title: 'x' }).catch((e) => e);
  assert.deepEqual([guest.status, guest.code], [401, 'account_required']);

  const draft = { title: 'once' };
  const pending = hr.table('flaky').create(draft);
  draft.title = 'edited while waiting';
  const made = await pending;
  assert.equal(made.id, 5);
  const sends = env.calls.filter((c) => c.url.endsWith('/t/flaky'));
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends.map((c) => c.headers['x-homeroom-op'])).size, 1, 'one name across the retries');
  assert.ok(sends.every((c) => c.body === '{"title":"once"}'));
  const down = await hr.table('down').create({ title: 'never' }).catch((e) => e);
  assert.deepEqual([down.status, down.code], [0, 'network']);
  assert.equal(env.calls.filter((c) => c.url.endsWith('/t/down')).length, 4, 'three retries, then reported');
  // A 503 that says when to come back is waited out.
  lost = 0;
  const page = await hr.table('busy').list();
  assert.deepEqual(JSON.parse(JSON.stringify(page)), { rows: [], next: null });
  assert.equal(env.calls.filter((c) => c.url.endsWith('/t/busy')).length, 3);
});

test('live lists share one stream; each is read again when it opens and after a change; stopping them all closes it', async () => {
  const streams = [];
  const reads = new Map();
  const route = (c) => {
    const u = new URL(c.url);
    if (u.pathname === '/_homeroom/v1/live') {
      const s = sseStream();
      streams.push({ ...s, call: c });
      return s.response;
    }
    const key = `${u.pathname}${u.search}`;
    reads.set(key, (reads.get(key) || 0) + 1);
    return json(200, { rows: [{ id: reads.get(key) }], next: null });
  };
  const env = loadBridge({ inIframe: true, route });
  const hr = env.sandbox.homeroom;
  const drawn = { a: [], b: [] };
  const stopA = hr.table('items').live({ where: { list: 1 } }, (rows) => drawn.a.push(rows[0].id));
  const stopB = hr.table('lists').live((rows) => drawn.b.push(rows[0].id));
  await settle(40);
  assert.equal(streams.length, 1, 'one stream for the page');
  assert.equal(streams[0].call.headers.accept, 'text/event-stream');
  assert.equal(streams[0].call.headers['x-usernode-token'], 'TKN');
  assert.equal(streams[0].call.headers['x-usernode-api-version'], '3');
  // Drawn at once, and read again when the stream opened.
  assert.ok(drawn.a.length >= 1 && drawn.b.length >= 1);
  const before = { a: drawn.a.length, b: drawn.b.length };
  streams[0].push('retry: 3000\n\n');
  streams[0].push('event: change\ndata:\n\n');
  streams[0].push('event: change\ndata:\n\n');
  await settle(40);
  assert.ok(drawn.a.length > before.a, 'read again after a change');
  assert.ok(drawn.b.length > before.b);
  assert.ok(drawn.a.length - before.a <= 2, 'a burst of changes makes a read or two, not one each');
  stopA();
  assert.equal(streams[0].call.signal.aborted, false, 'still one list on it');
  stopB();
  assert.equal(streams[0].call.signal.aborted, true, 'closed with the last list');
  const after = drawn.a.length + drawn.b.length;
  await settle(40);
  assert.equal(drawn.a.length + drawn.b.length, after, 'nothing drawn once stopped');
});
