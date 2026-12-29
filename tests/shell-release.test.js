'use strict';
// test:changed: always (generated release/upgrade contract for every proposal)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, harness } = require('./lib/shell-release-fixture');
const { buildShellRelease } = require('../scripts/build-shell-release');
const { loadShellRelease } = require('../src/services/shell-release');
const { API_SCOPE_HEADER, apiCacheKey } = require('../public/sw');

test('every interface asset changes the generated worker without editing its source', t => {
  const release = fixture(t, 'a');
  const source = release.read('/sw.js');
  for (const url of ['/shell/assets/shell.js', '/js/app.js', '/css/app.css', '/shell/assets/shell-lazy.js']) {
    const before = release.read('/shell/worker.js').toString();
    release.put(url, release.read(url).toString() + '\n/* interface change */');
    const manifest = buildShellRelease(release.root, { revision: release.revision });
    assert.notEqual(release.read('/shell/worker.js').toString(), before, url);
    assert.notEqual(manifest.id, release.manifest.id);
    assert.deepEqual(release.read('/sw.js'), source, 'no handwritten cache bump');
  }
});

test('generated releases validate build/runtime identity and reject incomplete hosted images', t => {
  const release = fixture(t, 'a');
  assert.equal(loadShellRelease(path.join(release.root, 'public'), { NODE_ENV: 'production' }).revision, release.revision);
  assert.throws(() => loadShellRelease(path.join(release.root, 'public'), { GIT_SHA: 'b'.repeat(40) }), /Inconsistent/);
  assert.throws(() => buildShellRelease(release.root, { revision: 'b'.repeat(40) }), /disagree/);
  fs.unlinkSync(path.join(release.root, 'public/shell/worker.js'));
  assert.throws(() => loadShellRelease(path.join(release.root, 'public'), { NODE_ENV: 'production' }), /Inconsistent/);
});

test('a dev-stamped image cannot deploy with a production revision; rebuilding with that revision fixes it', t => {
  const release = fixture(t, 'a');
  const publicDir = path.join(release.root, 'public');
  const document = release.read('/index.html').toString();
  const runtime = { NODE_ENV: 'production', GIT_SHA: release.revision };
  // Reproduce the Kubernetes workflow omitting the Docker GIT_SHA build arg.
  release.put('/index.html', document.replace(`content="${release.revision}"`, 'content="dev"'));
  buildShellRelease(release.root, { revision: 'dev' });
  assert.throws(() => loadShellRelease(publicDir, runtime), /Inconsistent shell release artifacts/);

  release.put('/index.html', document);
  buildShellRelease(release.root, { revision: release.revision });
  assert.equal(loadShellRelease(publicDir, runtime).revision, release.revision);
});

test('warm upgrade reuses unchanged bytes, leaves lazy chunks lazy, and preserves certified offline data', async t => {
  const a = fixture(t, 'a');
  const b = fixture(t, 'b');
  const env = harness(a);
  const api = await env.caches.open('usernode-api');
  await api.put('/api/auth/me', new Response('{"id":3}'));
  const scope = 'a'.repeat(64);
  const key = apiCacheKey(new Request('https://homeroom.test/api/apps', { headers: { [API_SCOPE_HEADER]: scope } }), scope);
  await api.put(key, new Response('{"apps":[]}', { headers: {
    [API_SCOPE_HEADER]: scope, 'sw-cached-at': String(Date.now()), 'Cache-Control': 'private',
  } }));
  await env.caches.open('another-app');
  const first = env.worker(a);
  await first.install(); await first.activate();
  env.requests.length = 0;
  env.serve(b);
  const second = env.worker(b);
  await second.install(); await second.activate();
  assert.deepEqual(env.requests.sort(), ['/index.html', `/b/${b.revision}/js/app.js`].sort());
  assert.deepEqual(second.lifecycle, ['skipWaiting', 'claim']);
  const upgradedApi = await env.caches.open('usernode-api');
  assert.equal(await upgradedApi.match('/api/auth/me'), undefined, 'unowned identity responses are retired');
  assert.equal(await (await upgradedApi.match(key)).text(), '{"apps":[]}');
  assert.ok((await env.caches.keys()).includes('another-app'));
  env.requests.length = 0;
  assert.match(await (await second.get(`/b/${b.revision}/js/app.js`)).text(), /textContent = 'b'/);
  assert.equal(env.requests.length, 0, 'warm assets never hit the network');
  assert.match(await (await second.get(`/b/${b.revision}/shell/assets/shell-lazy.js`)).text(), /version = 'b'/);
  assert.equal(env.requests.length, 1, 'lazy chunk downloads on first use only');
});

test('failed download leaves the previous complete shell available offline and can retry', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); const first = env.worker(a);
  await first.install(); await first.activate();
  env.serve(b); env.fail('/js/app.js');
  await assert.rejects(env.worker(b).install(), /unavailable/);
  const reply = await first.prefetch(b.revision);
  assert.equal(reply.ok, false);
  env.offline(true);
  assert.match(await (await first.get('/', 'tab-a', true)).text(), new RegExp(a.revision));
  assert.match(await (await first.get(`/b/${a.revision}/js/app.js`)).text(), /textContent = 'a'/);
  env.offline(false); env.fail(null);
  assert.equal((await first.prefetch(b.revision)).ok, true);
  assert.match(await (await first.get('/', 'tab-a', true)).text(), new RegExp(b.revision));
});

test('mismatched bytes cannot replace a required asset or be served as an old lazy chunk', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); const first = env.worker(a);
  await first.install(); await first.activate();
  env.serve(b);
  assert.equal((await first.get(`/b/${a.revision}/shell/assets/shell-lazy.js`)).status, 503);
  b.put('/js/app.js', '/* wrong rollout */');
  await assert.rejects(env.worker(b).install(), /another release/);
  assert.match(await (await first.get(`/b/${a.revision}/js/app.js`)).text(), /textContent = 'a'/);
});

test('open tabs keep their assets across multiple releases; closed tabs allow cleanup', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  let worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.clients.push({ id: 'tab-a' }); await worker.note('tab-a', a.revision);
  await worker.get(`/b/${a.revision}/shell/assets/shell-lazy.js`);
  for (const letter of ['b', 'c', 'd']) {
    const release = fixture(t, letter); env.serve(release); worker = env.worker(release);
    await worker.install(); await worker.activate();
  }
  env.offline(true);
  assert.match(await (await worker.get(`/b/${a.revision}/shell/assets/shell-lazy.js`)).text(), /version = 'a'/);
  env.clients.length = 0; env.offline(false);
  const e = fixture(t, 'e'); env.serve(e); worker = env.worker(e);
  await worker.install(); await worker.activate();
  const meta = await env.caches.open('usernode-shell-releases-v1');
  const releases = (await meta.keys()).filter(key => key.url.includes('/release/'));
  assert.equal(releases.length, 2, 'only current and previous release remain without old tabs');
});

test('rollback can reuse a previously cached shell without downloading unchanged files', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); const worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.serve(b); assert.equal((await worker.prefetch(b.revision)).ok, true);
  env.serve(a); env.requests.length = 0;
  assert.equal((await worker.prefetch(a.revision)).ok, true);
  assert.deepEqual(env.requests, ['/shell/release.json']);
  assert.match(await (await worker.get('/', 'tab-a', true)).text(), new RegExp(a.revision));
});

test('a late worker activation cannot replace a newer completed update', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b'); const c = fixture(t, 'c');
  const env = harness(a); const first = env.worker(a);
  await first.install(); await first.activate();
  env.serve(b); const installing = env.worker(b); await installing.install();
  env.serve(c); assert.equal((await first.prefetch(c.revision)).ok, true);
  await installing.activate();
  env.offline(true);
  assert.match(await (await installing.get('/', 'tab-c', true)).text(), new RegExp(c.revision));
});

test('an older rollout response or worker cannot downgrade the cached shell', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(b); const worker = env.worker(b);
  await worker.install(); await worker.activate();
  env.serve(a);
  assert.match(await (await worker.get('/', 'tab-b', true)).text(), new RegExp(b.revision));
  const stale = env.worker(a); await stale.install(); await stale.activate();
  env.offline(true);
  assert.match(await (await stale.get('/', 'tab-b', true)).text(), new RegExp(b.revision));
});

// A staging preview keeps one hostname across rebuilds, so the worker from a
// reviewer's previous visit answers the first open of the rebuilt preview.
// 80ms is a good link, but a new build is a document, a manifest and its
// changed assets in series: past the 200ms deadline even at that latency.
test('a rebuilt preview shows its new build on the first navigation over a real round trip', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); env.policy('latest');
  const worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.serve(b); env.latency(80);
  assert.match(await (await worker.get('/index.html', 'tab-a', true)).text(), new RegExp(b.revision));
});

test('production keeps time-to-page: the previous build paints and the new one is ready next time', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); const worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.serve(b); env.latency(80);
  assert.match(await (await worker.get('/index.html', 'tab-a', true)).text(), new RegExp(a.revision));
  assert.match(await (await worker.get('/index.html', 'tab-b', true)).text(), new RegExp(b.revision));
});

// 28 Dec 2026: two deploys in three change the main bundle, and its 1.3 MB came
// down the line just as the page asked for what it shows: on 10 Mbit/s Home
// stood on its placeholders a second longer, for a build it was not using.
test('a new build is downloaded once the page that is opening has read what it shows', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); const worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.serve(b); env.latency(5); env.requests.length = 0;
  const bundle = `/b/${b.revision}/js/app.js`;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  // The three that ask for it: the navigation, the page's message, the new worker's install.
  const opened = worker.get('/index.html', 'tab-a', true);
  let answered; const handled = new Promise(resolve => { answered = resolve; });
  const asked = worker.prefetch(b.revision);
  const installed = env.worker(b).install();
  await pause(15);
  void worker.read('/api/apps', handled);
  await pause(230); // past the 200 ms a page waits for a new document
  assert.ok(env.requests.includes('/shell/release.json'), 'what the new build is, is known');
  assert.ok(!env.requests.includes(bundle), 'its files wait while a read is on its way');
  answered();
  assert.match(await (await opened).text(), new RegExp(a.revision), 'the page was painted from the build at hand');
  assert.deepEqual({ ...await asked }, { ok: true, sha: b.revision, mismatch: false });
  await installed;
  assert.equal(env.requests.filter(path => path === bundle).length, 1, 'then they come, once');
  env.offline(true);
  assert.match(await (await worker.get('/index.html', 'tab-b', true)).text(), new RegExp(b.revision), 'and the next page has them');
});

test('a new build does not wait where nothing else needs the line', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const busy = async (next, during = async () => {}, client = false) => {
    const env = harness(a); const worker = env.worker(a);
    await worker.install(); await worker.activate();
    if (client) env.clients.push({ id: 'tab-a', url: 'https://app.example/' });
    env.serve(next); env.requests.length = 0;
    const opened = worker.get('/index.html', 'tab-a', true);
    void worker.read('/api/apps', new Promise(() => {}));
    await during(worker);
    await pause(60);
    return { env, worker, opened };
  };
  // A server-only deploy: the document alone is new.
  const c = fixture(t, 'c', { '/js/app.js': a.read('/js/app.js') });
  const same = await busy(c);
  assert.ok(same.env.requests.includes('/index.html') && !same.env.requests.some(path => path.endsWith('/js/app.js')));
  same.env.offline(true);
  assert.match(await (await same.worker.get('/index.html', 'tab-b', true)).text(), new RegExp(c.revision), 'it is ready at once');
  // Somebody is waiting for the build itself (a pull, a sign-in).
  const wanted = await busy(b, async worker => { await pause(10); await worker.needed(); });
  assert.ok(wanted.env.requests.includes(`/b/${b.revision}/js/app.js`), 'the wait ends when the page says so');
  // The page is closed: it needs the line no more.
  const closed = await busy(b, async () => {}, true);
  assert.ok(!closed.env.requests.includes(`/b/${b.revision}/js/app.js`));
  closed.env.clients.length = 0;
  await pause(60);
  assert.ok(closed.env.requests.includes(`/b/${b.revision}/js/app.js`), 'the wait ends with the page');
});

// A page's reads can hang: a server that takes them and does not answer. The
// new build, which may be the one that mends it, is not kept away by that.
test('reads that are never answered do not keep a new build away, from this page or the next', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const env = harness(a); const worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.serve(b); env.requests.length = 0;
  const bundle = `/b/${b.revision}/js/app.js`;
  const never = () => new Promise(() => {});
  const opened = worker.get('/index.html', 'tab-a', true);
  const installed = env.worker(b).install();
  await pause(15);
  void worker.read('/api/apps', never());
  void worker.read('/api/notifications', never());
  await pause(150);
  assert.ok(!env.requests.includes(bundle), 'an answer may still come');
  await Promise.all([opened, installed]);
  assert.ok(env.requests.includes(bundle), 'a read left without an answer counts for five seconds');
  // Over HTTP/1.1 the stuck reads hold every connection the page has, so what
  // waited is asked for on others: those of a request with no session.
  const asked = build => env.fetches.filter(fetch => fetch.path === `/b/${build.revision}/js/app.js`).map(fetch => fetch.credentials);
  assert.deepEqual(asked(b), ['omit']);
  env.offline(true);
  assert.match(await (await worker.get('/index.html', 'tab-b', true)).text(), new RegExp(b.revision), 'and the next page has the build');

  // The stuck reads belong to a page that is gone: a later deploy waits for the
  // page that is opening alone.
  const c = fixture(t, 'c');
  await pause(100); // the page opened offline just above has started
  env.offline(false); env.serve(c); env.requests.length = 0;
  env.refuseApart(true);
  void worker.read('/api/apps', never());
  await pause(5);
  const began = Date.now();
  await worker.get('/index.html', 'tab-b', true);
  assert.ok(env.requests.includes(`/b/${c.revision}/js/app.js`));
  assert.ok(Date.now() - began < 200, 'another page\'s stuck read is not waited for');
  assert.deepEqual(asked(c), ['omit', 'same-origin'], 'a server that wants the session gets it, once');

  // And a page that asks for something new all the time.
  const d = fixture(t, 'd');
  env.serve(d); env.requests.length = 0;
  const endless = worker.get('/index.html', 'tab-b', true);
  const asking = setInterval(() => { void worker.read('/api/apps', Promise.resolve()); }, 5);
  await endless; clearInterval(asking);
  assert.ok(env.requests.includes(`/b/${d.revision}/js/app.js`), 'twelve seconds at most');
});

test('a preview document that misses the deadline still paints from cache', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); env.policy('latest');
  const worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.serve(b); env.latency(250);
  assert.match(await (await worker.get('/index.html', 'tab-a', true)).text(), new RegExp(a.revision));
});

test('only a staging preview document asks the worker for the latest build', () => {
  const { applyShellDocumentHeaders, SHELL_BUILD_POLICY_HEADER } = require('../src/services/static-cache');
  const headers = env => {
    const set = {};
    applyShellDocumentHeaders({ setHeader: (k, v) => { set[k.toLowerCase()] = v; } }, __filename, env);
    return set;
  };
  const name = SHELL_BUILD_POLICY_HEADER.toLowerCase();
  assert.match(fs.readFileSync(path.join(__dirname, '../public/sw-release.js'), 'utf8'),
    new RegExp(`headers\\.get\\('${name}'\\) === 'latest'`), 'the worker reads the header the server sends');
  assert.equal(headers({ GIT_SHA: 'abc1234', USERNODE_ENV: 'staging' })[name], 'latest');
  assert.equal(headers({ GIT_SHA: 'abc1234', USERNODE_ENV: 'production' })[name], undefined);
  // No build id means no generated release, so there is no worker to ask.
  assert.equal(headers({ USERNODE_ENV: 'staging' })[name], undefined);
});

test('migration retains legacy open-tab assets until those tabs have moved to generated releases', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const oldPath = `/b/${'f'.repeat(40)}/js/app.js`;
  const legacy = await env.caches.open('usernode-shell-v36');
  await legacy.put(oldPath, new Response('old tab code'));
  env.clients.push({ id: 'old-tab' });
  const worker = env.worker(a); await worker.install(); await worker.activate();
  env.offline(true);
  assert.equal(await (await worker.get(oldPath, 'old-tab')).text(), 'old tab code');
  assert.ok((await env.caches.keys()).includes('usernode-shell-v36'));
  await worker.note('old-tab', a.revision);
  assert.ok(!(await env.caches.keys()).includes('usernode-shell-v36'));
});

test('every image path generates the release after CSS and retains its revision at runtime', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  for (const file of ['Dockerfile', 'Dockerfile.kubernetes']) {
    const source = read(file);
    assert.ok(source.lastIndexOf('ARG GIT_SHA=dev') > source.indexOf('FROM node:22.23.4-alpine\n'));
    assert.ok(source.indexOf('node scripts/build-shell-release.js') > source.indexOf('build-tailwind.js'));
    // The document carries the revision, so whichever run writes the final
    // one comes after the id. Dockerfile.kubernetes bundles first without it
    // (tests/kubernetes-deployment-contract.test.js) and writes the document
    // in a second run; Dockerfile has the one run.
    const documentRun = file === 'Dockerfile.kubernetes'
      ? 'node frontend/scripts/build-shell.mjs --document'
      : 'node frontend/scripts/build-shell.mjs';
    assert.ok(source.includes(documentRun), file);
    assert.ok(source.indexOf('ENV GIT_SHA=$GIT_SHA') < source.indexOf(documentRun), file);
    assert.ok(source.indexOf(documentRun) < source.indexOf('node scripts/build-shell-release.js'), file);
  }
  const ensure = read('scripts/ensure-shell-artifacts.js');
  assert.ok(ensure.indexOf("runNode('scripts/build-shell-release.js')") > ensure.indexOf("runNode('scripts/build-tailwind.js')"));
  assert.match(read('src/services/application-runtime.js'), /buildImage\(sourceDir, dockerImage, \{ GIT_SHA: revision \}/);
});

// ── The precache takes the page's copies from the HTTP cache ─────────────
//
// A first visit used to download the whole shell twice: once for the page and
// once more for the worker's precache, which asked with cache: 'reload'. The
// release worker now asks the HTTP cache first and hashes what it gets; only
// a copy that is not the release's goes past the cache, once.

const assetFetches = (env, pathname) => env.fetches.filter(f => f.path === pathname).map(f => f.cache);
const reloadedAssets = env => env.fetches
  .filter(f => f.cache === 'reload' && f.path !== '/shell/release.json').map(f => f.path);

test('a first install stores the page\'s own copies without asking past the HTTP cache', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const appJs = `/b/${a.revision}/js/app.js`;
  env.httpCache.set(appJs, a.read('/js/app.js'));
  const worker = env.worker(a);
  await worker.install(); await worker.activate();
  assert.deepEqual(assetFetches(env, appJs), ['default'], 'one request, answered by the HTTP cache');
  assert.ok(!env.requests.includes(appJs), 'so it never reached the network');
  assert.deepEqual(reloadedAssets(env), [], 'and no asset is asked for with reload');
  env.offline(true);
  assert.match(await (await worker.get(appJs)).text(), /textContent = 'a'/, 'stored for offline use');
});

test('a stale copy in the HTTP cache is fetched once more past it, and the right bytes are stored', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const appJs = `/b/${a.revision}/js/app.js`;
  env.httpCache.set(appJs, '/* another build */');
  const worker = env.worker(a);
  await worker.install(); await worker.activate();
  assert.deepEqual(assetFetches(env, appJs), ['default', 'reload'], 'exactly one reload refetch');
  assert.deepEqual(reloadedAssets(env), [appJs]);
  env.offline(true);
  assert.match(await (await worker.get(appJs)).text(), /textContent = 'a'/, 'never the stale bytes');
});

test('a refetch that still does not match, or still fails, fails the install as before', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const appJs = `/b/${a.revision}/js/app.js`;
  a.put('/js/app.js', '/* wrong rollout */');
  await assert.rejects(env.worker(a).install(), /another release/);
  assert.deepEqual(assetFetches(env, appJs), ['default', 'reload']);

  const c = fixture(t, 'c'); const down = harness(c);
  down.fail('/js/app.js');
  await assert.rejects(down.worker(c).install(), /unavailable/);
  assert.deepEqual(assetFetches(down, `/b/${c.revision}/js/app.js`), ['default', 'reload']);
});

test('an update prefetch ends with the new build\'s bytes even when the HTTP cache holds the old ones', async t => {
  const a = fixture(t, 'a'); const b = fixture(t, 'b');
  const env = harness(a); const worker = env.worker(a);
  await worker.install(); await worker.activate();
  env.serve(b);
  // The old build's bytes at the new build's URLs: what a cache that
  // revalidated its way to a 304 would hand back.
  const newApp = `/b/${b.revision}/js/app.js`;
  env.httpCache.set(newApp, a.read('/js/app.js'));
  env.httpCache.set('/index.html', a.read('/index.html'));
  env.fetches.length = 0;
  assert.equal((await worker.prefetch(b.revision)).ok, true);
  assert.deepEqual(assetFetches(env, '/shell/release.json'), ['reload'], 'the manifest is always fresh');
  assert.deepEqual(assetFetches(env, newApp), ['default', 'reload']);
  assert.deepEqual(assetFetches(env, '/index.html'), ['default', 'reload']);
  env.offline(true);
  assert.match(await (await worker.get('/', 'tab-b', true)).text(), new RegExp(b.revision));
  assert.match(await (await worker.get(newApp, 'tab-b')).text(), /textContent = 'b'/);
});

test('a first fetch that rejects (a redirect the HTTP cache kept) is recovered by the one reload', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const appJs = `/b/${a.revision}/js/app.js`;
  env.rejectFromCache.set(appJs, new TypeError('Failed to fetch: redirect mode is error'));
  const worker = env.worker(a);
  await worker.install(); await worker.activate();
  assert.deepEqual(assetFetches(env, appJs), ['default', 'reload']);
  env.offline(true);
  assert.match(await (await worker.get(appJs)).text(), /textContent = 'a'/);

  // The same through the update prefetch.
  const b = fixture(t, 'b'); env.offline(false); env.serve(b);
  const newApp = `/b/${b.revision}/js/app.js`;
  env.rejectFromCache.set(newApp, new TypeError('Failed to fetch'));
  assert.equal((await worker.prefetch(b.revision)).ok, true);
  assert.deepEqual(assetFetches(env, newApp), ['default', 'reload']);
});

test('after a rejected first fetch, a failing reload fails the install and is not tried again', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const appJs = `/b/${a.revision}/js/app.js`;
  env.rejectFromCache.set(appJs, new TypeError('Failed to fetch'));
  env.fail('/js/app.js');
  await assert.rejects(env.worker(a).install(), /unavailable/);
  assert.deepEqual(assetFetches(env, appJs), ['default', 'reload'], 'one reload, no more');
});

test('a first fetch that times out fails at once, with no second 20s wait', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const appJs = `/b/${a.revision}/js/app.js`;
  const timeout = new Error('signal timed out'); timeout.name = 'TimeoutError';
  env.rejectFromCache.set(appJs, timeout);
  await assert.rejects(env.worker(a).install(), /timed out/);
  assert.deepEqual(assetFetches(env, appJs), ['default']);
});

test('a body that stalls past the timeout counts as a timeout even when its read rejects with AbortError', async t => {
  const a = fixture(t, 'a'); const env = harness(a);
  const appJs = `/b/${a.revision}/js/app.js`;
  env.stallBody.add(appJs);
  await assert.rejects(env.worker(a).install(), /aborted/);
  assert.deepEqual(assetFetches(env, appJs), ['default'], 'no reload: the signal says it timed out');
});
