'use strict';

// The shared frontend server (scripts/serve-frontend.js), over HTTP on a
// loopback port with an in-memory store: it serves the files and the list
// of the release a valid pass names, with ETags and 304s, and refuses a
// missing, expired, forged or other-app pass and any `..` before it reads
// anything. tests/frontend-store-postgres.test.js runs it against the real
// tables as the read-only login.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const store = require('../src/framework2/frontend-store');
const frontendPass = require('../src/framework2-platform/frontend-pass');
const server = require('../scripts/serve-frontend');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// What frontend-store reads, kept in maps: the same two queries.
function memoryStore() {
  const files = new Map();
  const lists = new Map();
  const queries = [];
  const db = {
    async query(sql, params) {
      queries.push(sql);
      if (/FROM frontend_lists/.test(sql)) {
        const list = lists.get(`${params[0]}:${params[1]}`);
        return { rows: list ? [{ files: list }] : [] };
      }
      if (/FROM frontend_files/.test(sql)) {
        const bytes = files.get(params[0]);
        return { rows: bytes ? [{ bytes }] : [] };
      }
      throw new Error(`unexpected query ${sql}`);
    },
  };
  const put = (appId, entries) => {
    const made = store.canonicalList(entries.map((e) => {
      files.set(sha(e.bytes), e.bytes);
      return { path: e.path, sha256: sha(e.bytes), size: e.bytes.length, type: e.type, immutable: false };
    }));
    lists.set(`${appId}:${made.sha256}`, made.list);
    return made.sha256;
  };
  return { db, put, queries };
}

function request(port, path, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function setUp(t) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const mem = memoryStore();
  const page = Buffer.from('<!doctype html><title>A</title>');
  const script = Buffer.from('console.log("a")');
  const relA = mem.put(1, [
    { path: 'index.html', bytes: page, type: 'text/html; charset=utf-8' },
    { path: 'js/app.js', bytes: script, type: 'text/javascript; charset=utf-8' },
  ]);
  const relB = mem.put(2, [{ path: 'index.html', bytes: Buffer.from('<p>B</p>'), type: 'text/html; charset=utf-8' }]);
  let now = Date.now();
  const srv = server.createServer({ db: mem.db, publicKey, now: () => now, log: { error() {} } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  const passFor = (appId, release, at = now) => frontendPass.signPass({ appId, release }, { now: at, key: privateKey });
  return { port: srv.address().port, mem, page, script, relA, relB, passFor, setNow: (v) => { now = v; }, now: () => now };
}

test('a valid pass opens its release: files with their hash as ETag, a 304 when it matches, and the list', async (t) => {
  const s = await setUp(t);
  const h = { [server.PASS_HEADER]: s.passFor(1, s.relA) };
  const index = await request(s.port, '/v1/files/', h);
  assert.equal(index.status, 200);
  assert.ok(index.body.equals(s.page));
  assert.equal(index.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(index.headers.etag, `"${sha(s.page)}"`);
  assert.equal(index.headers['cache-control'], 'no-cache');
  assert.equal(index.headers['x-content-type-options'], 'nosniff');
  assert.equal(index.headers['content-length'], String(s.page.length));

  const js = await request(s.port, '/v1/files/js/app.js?x=1', h);
  assert.equal(js.status, 200);
  assert.ok(js.body.equals(s.script));

  const again = await request(s.port, '/v1/files/js/app.js', { ...h, 'if-none-match': `W/"nope", "${sha(s.script)}"` });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal(again.headers.etag, `"${sha(s.script)}"`);

  const head = await request(s.port, '/v1/files/js/app.js', h, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);

  const list = await request(s.port, '/v1/list', h);
  assert.equal(list.status, 200);
  assert.equal(list.headers.etag, `"${s.relA}"`);
  assert.deepEqual(JSON.parse(list.body).files.map((f) => f.path), ['index.html', 'js/app.js']);
  assert.equal((await request(s.port, '/v1/list', { ...h, 'if-none-match': `"${s.relA}"` })).status, 304);

  // Named by their hashes, lists and files are read from the store once.
  const reads = s.mem.queries.length;
  await request(s.port, '/v1/files/js/app.js', h);
  assert.equal(s.mem.queries.length, reads);

  assert.equal((await request(s.port, '/v1/files/missing.js', h)).status, 404);
  assert.equal((await request(s.port, '/other', h)).status, 404);
  assert.equal((await request(s.port, '/v1/files/js/app.js', h, 'POST')).status, 405);
  const health = await request(s.port, '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.body.toString(), 'ok');
});

test('no pass, a forged, expired or other-audience one, or another app\'s release: refused before any file is read', async (t) => {
  const s = await setUp(t);
  const path = '/v1/files/js/app.js';
  const before = s.mem.queries.length;
  const status = async (headers) => (await request(s.port, path, headers)).status;
  assert.equal(await status({}), 403);
  assert.equal(await status({ [server.PASS_HEADER]: 'garbage' }), 403);
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  assert.equal(await status({ [server.PASS_HEADER]: frontendPass.signPass({ appId: 1, release: s.relA }, { now: s.now(), key: other }) }), 403);
  assert.equal(await status({ [server.PASS_HEADER]: s.passFor(1, s.relA, s.now() - 70_000) }), 403);
  assert.equal(await status({ [server.PASS_HEADER]: s.passFor(1, s.relA, s.now() + 600_000) }), 403);
  const refused = await request(s.port, path, {});
  assert.deepEqual(JSON.parse(refused.body), { error: 'no pass' });
  assert.equal(refused.headers['cache-control'], 'no-store');
  assert.equal(s.mem.queries.length, before, 'a refused pass reads nothing');

  // App 2's pass naming app 1's release, and app 1's pass naming app 2's:
  // neither app has that release, so neither is served.
  assert.equal(await status({ [server.PASS_HEADER]: s.passFor(2, s.relA) }), 404);
  assert.equal((await request(s.port, '/v1/list', { [server.PASS_HEADER]: s.passFor(2, s.relA) })).status, 404);
  assert.equal((await request(s.port, '/v1/files/', { [server.PASS_HEADER]: s.passFor(1, s.relB) })).status, 404);
  const own = await request(s.port, '/v1/files/', { [server.PASS_HEADER]: s.passFor(2, s.relB) });
  assert.equal(own.body.toString(), '<p>B</p>');

  // A pass that was good stops working when it expires.
  const token = s.passFor(1, s.relA);
  assert.equal(await status({ [server.PASS_HEADER]: token }), 200);
  s.setNow(s.now() + 70_000);
  assert.equal(await status({ [server.PASS_HEADER]: token }), 403);
});

test('a path with `..`, NUL or a bad escape, raw or encoded, is refused without a lookup', async (t) => {
  const s = await setUp(t);
  const h = { [server.PASS_HEADER]: s.passFor(1, s.relA) };
  await request(s.port, '/v1/list', h);
  const before = s.mem.queries.length;
  for (const bad of ['/v1/files/../list', '/v1/files/js/../index.html', '/v1/files/%2e%2e/x', '/v1/files/js%2f..%2findex.html',
    '/v1/files/%00', '/v1/files/a%00.js', '/v1/files//etc/passwd', '/v1/files/%E0%A4%A', '/v1/files/js/', '/v1/files/_homeroom/v1/x',
    '/v1/files/usernode-bridge/v1/bridge.js']) {
    const res = await request(s.port, bad, h);
    assert.equal(res.status, 404, bad);
  }
  assert.equal(s.mem.queries.length, before, 'none of them was looked up');
});

test('the cache keeps within its bounds, least recently used out first', () => {
  const lru = new server.Lru({ maxBytes: 10, sizeOf: (b) => b.length });
  lru.set('a', Buffer.alloc(4));
  lru.set('b', Buffer.alloc(4));
  lru.get('a');
  lru.set('c', Buffer.alloc(4));
  assert.equal(lru.get('b'), undefined);
  assert.ok(lru.get('a') && lru.get('c'));
  lru.set('huge', Buffer.alloc(11));
  assert.equal(lru.get('huge'), undefined, 'a file larger than the cache is served, not kept');
  const few = new server.Lru({ maxEntries: 2 });
  few.set(1, 'x'); few.set(2, 'y'); few.set(3, 'z');
  assert.equal(few.get(1), undefined);
  assert.equal(server.matches('"a", "b"', '"b"'), true);
  assert.equal(server.matches('*', '"b"'), true);
  assert.equal(server.matches('', '"b"'), false);
});
