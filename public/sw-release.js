/* Generated into /sw.js by build-shell-release.js; not a page script. */
'use strict';

function createShellReleaseCache({ manifest, storage, fetcher, worker, cryptoApi, origin, canReplaceDocument, pageStarted }) {
  const META = 'usernode-shell-releases-v1';
  const CONTENT = 'usernode-shell-content-v1';
  const PREFIX = '/__usernode-shell/';
  const currentKey = PREFIX + 'current';
  const manifests = new Map();
  const reads = new Map();
  const pending = new Map();
  let writeTail = Promise.resolve();
  let cleaning = null;
  function withStorageLock(action) {
    // Installing and active workers share CacheStorage. Serialize mutations
    // across them so cleanup cannot remove a download that just completed.
    if (worker.navigator?.locks) return worker.navigator.locks.request('usernode-shell-release', action);
    const run = writeTail.then(action);
    writeTail = run.catch(() => {});
    return run;
  }
  // ── A new build waits for the page to start ──
  //
  // The first page opened after a deploy is painted from the build this device
  // has, and the new one is downloaded behind it. The download began at once:
  // most deploys change the main bundle, 1.3 MB, and it took the connection
  // just as the page asked for what it shows. On 10 Mbit/s Home stood on its
  // placeholders a second longer, for bytes no page was waiting for.
  //
  // So while a page this worker serves from the cache is starting
  // (`pageStarted`, sw.js), a download waits. Three workers' paths ask for
  // one, all within the first second: the navigation itself, the page's own
  // prefetch message, and the install of the new /sw.js, which is another
  // worker and sees none of the page's reads. The Web Lock tells it.
  const PAGE_START = 'usernode-shell-page-start';
  const starting = new Set();
  function holdStart(clientId) {
    const started = pageStarted(clientId).catch(() => {}).finally(() => starting.delete(started));
    starting.add(started);
    worker.navigator?.locks?.request(PAGE_START, { mode: 'shared' }, () => started).catch(() => {});
  }
  async function afterStart() {
    await Promise.all(starting);
    await worker.navigator?.locks?.request(PAGE_START, () => {});
  }
  // What waited is then asked for on connections of its own. Over HTTP/1.1 a
  // browser opens six to a site, and a server that takes the page's reads and
  // does not answer holds all six: the build that may mend it could not be
  // asked for until they end. Requests that carry no session get a set of
  // connections apart from the page's (its next reads do not queue behind the
  // download either). These files are the same for everybody, and each is
  // checked against the manifest; what is refused is asked for once more as
  // any other request (`asset`).
  const APART = 'omit';
  const buildKey = value => value.revision === 'dev' ? value.id : value.revision;
  const manifestKey = value => PREFIX + 'release/' + value;
  const assetKey = entry => PREFIX + 'content/' + entry.hash + entry.path;
  const scopedPath = (entry, release) => release.revision !== 'dev' && /\.(js|css)$/.test(entry.path)
    ? `/b/${release.revision}${entry.path}` : entry.path;
  const requestUrl = value => new URL(typeof value === 'string' ? value : value.url, origin);
  const sha256 = async bytes => Array.from(new Uint8Array(await cryptoApi.subtle.digest('SHA-256', bytes)))
    .map(byte => byte.toString(16).padStart(2, '0')).join('');

  function validate(value) {
    if (!value || value.version !== 1 || !/^(?:[a-f0-9]{7,40}|dev)$/.test(value.revision)
        || !/^[a-f0-9]{64}$/.test(value.id) || !Array.isArray(value.assets)
        || !value.assets.length || value.assets.length > 1000) throw new Error('Invalid shell release');
    const seen = new Set();
    for (const entry of value.assets) {
      if (!entry || typeof entry.path !== 'string' || !/^\/[a-zA-Z0-9_./-]+$/.test(entry.path)
          || entry.path.includes('..') || entry.path.startsWith('//') || seen.has(entry.path)
          || !/^[a-f0-9]{64}$/.test(entry.hash) || typeof entry.precache !== 'boolean'
          || entry.path.startsWith('/api/')) throw new Error('Invalid shell asset');
      seen.add(entry.path);
    }
    if (!value.assets.some(entry => entry.path === '/index.html' && entry.precache)) {
      throw new Error('Shell release has no document');
    }
    return value;
  }

  async function readJson(key) {
    const response = await (await storage.open(META)).match(key);
    return response ? response.json() : null;
  }
  async function putJson(key, value) {
    await (await storage.open(META)).put(key, new Response(JSON.stringify(value), {
      headers: { 'Content-Type': 'application/json' },
    }));
  }
  async function getManifest(key) {
    if (!key) return null;
    if (manifests.has(key)) return manifests.get(key);
    if (!reads.has(key)) reads.set(key, (async () => {
      const value = await readJson(manifestKey(key));
      if (value) manifests.set(key, validate(value));
      return value;
    })().finally(() => reads.delete(key)));
    return reads.get(key);
  }
  async function current() {
    return getManifest((await readJson(currentKey))?.build);
  }
  async function fetchFresh(url) {
    return fetcher(url, { cache: 'reload', redirect: 'error', signal: AbortSignal.timeout(20000) });
  }
  async function fetchManifest(expected) {
    const response = await fetchFresh('/shell/release.json');
    if (!response.ok) throw new Error('Shell release unavailable');
    const value = validate(await response.json());
    if (expected && value.revision !== expected) throw new Error('Shell build mismatch');
    return value;
  }
  // The release's own bytes, or null: a failed answer, or bytes that do not
  // hash to the manifest's entry.
  async function verified(response, entry) {
    if (!response.ok || response.redirected) return null;
    return await sha256(await response.clone().arrayBuffer()) === entry.hash ? response : null;
  }
  async function asset(entry, release, credentials = 'same-origin') {
    const cache = await storage.open(CONTENT);
    const key = assetKey(entry);
    const hit = await cache.match(key);
    if (hit) return hit;
    const url = scopedPath(entry, release);
    // The HTTP cache first: on a first visit the page has just downloaded
    // these exact files, and asking again with 'reload' downloaded the whole
    // shell twice. A copy the HTTP cache holds from another build cannot get
    // in: every download is hashed against the manifest (js and css also sit
    // under the build's own /b/<sha>/ URL), and one that does not match is
    // fetched once more past the cache, which then decides as before.
    // Only downloaded assets are hashed. A normal cached load does no
    // hashing and no revalidation; identical bytes survive backend updates.
    let response = null;
    const signal = AbortSignal.timeout(20000);
    try {
      response = await verified(await fetcher(url, { redirect: 'error', signal, credentials }), entry);
    } catch (err) {
      // A rejection is an unusable first answer like any other: a redirect
      // the HTTP cache kept rejects under redirect: 'error', and the reload
      // below gets past it. Only a timeout is not retried, so a slow network
      // still costs one 20s wait, not two. Offline costs one more immediate
      // rejection. The timeout is read off the signal, not the error: a body
      // that stalls after its headers rejects its read with an AbortError in
      // some Chromium versions, while the signal's reason is the timeout.
      if ((err && err.name === 'TimeoutError')
        || (signal.aborted && signal.reason && signal.reason.name === 'TimeoutError')) throw err;
    }
    if (!response) {
      response = await fetchFresh(url);
      if (!response.ok || response.redirected) throw new Error('Shell asset unavailable');
      if (!await verified(response, entry)) throw new Error('Shell asset belongs to another release');
    }
    await cache.put(key, response.clone());
    return response;
  }
  async function documentFor(release) {
    if (!release) return null;
    return (await storage.open(CONTENT)).match(assetKey(release.assets.find(entry => entry.path === '/index.html')));
  }

  // Whether `release` needs more than its document downloaded. A deploy that
  // changed no page file costs one small answer, which waits for nothing.
  async function needsAssets(release) {
    const cache = await storage.open(CONTENT);
    for (const entry of release.assets) {
      if (entry.precache && entry.path !== '/index.html' && !await cache.match(assetKey(entry))) return true;
    }
    return false;
  }

  async function stage(value, credentials) {
    const release = validate(value);
    if (pending.has(release.id)) return pending.get(release.id);
    const run = withStorageLock(async () => {
      await putJson(PREFIX + 'pending/' + release.id, { ...release, expiresAt: Date.now() + 300000 });
      try {
        const entries = release.assets.filter(entry => entry.precache);
        // Bound download concurrency; lazy chunks remain on demand.
        let next = 0;
        const results = await Promise.allSettled(Array.from({ length: Math.min(6, entries.length) }, async () => {
          while (next < entries.length) await asset(entries[next++], release, credentials);
        }));
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        // Publish metadata only after the COMPLETE required shell is durable.
        const saved = { ...release, installedAt: Date.now() };
        await putJson(manifestKey(buildKey(release)), saved);
        manifests.set(buildKey(release), saved);
        return saved;
      } finally {
        await (await storage.open(META)).delete(PREFIX + 'pending/' + release.id);
      }
    }).finally(() => pending.delete(release.id));
    pending.set(release.id, run);
    return run;
  }
  function promote(release, previous, ordered = false) {
    return withStorageLock(async () => {
      const active = await current();
      // An older in-flight navigation must not undo a completed update.
      if (previous !== undefined && (active?.id || null) !== previous && active?.id !== release.id) return false;
      // A sequential response from an old rollout replica is also stale,
      // even if no other request won the race. Explicit version-prefetch
      // messages may intentionally roll back to a previously built image.
      if (ordered && !canReplaceDocument(await documentFor(active), await documentFor(release))) return false;
      await putJson(currentKey, { build: buildKey(release) });
      return true;
    });
  }

  async function noteClient(id, revision) {
    if (id && typeof id === 'string' && /^[a-zA-Z0-9-]+$/.test(id)
        && /^(?:[a-f0-9]{7,64}|dev)$/.test(revision || '')) {
      await putJson(PREFIX + 'client/' + id, { build: revision });
    }
  }

  async function prune() {
    const cache = await storage.open(META);
    const keys = await cache.keys();
    const clients = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const live = new Set(clients.map(client => client.id));
    const keep = new Set([(await readJson(currentKey))?.build]);
    const releases = [];
    const needed = new Set();
    const reportedClients = new Set();
    for (const key of keys) {
      const pathname = requestUrl(key).pathname;
      if (pathname.startsWith(PREFIX + 'client/')) {
        const id = pathname.slice((PREFIX + 'client/').length);
        if (live.has(id)) {
          const build = (await readJson(key))?.build;
          keep.add(build);
          if (await getManifest(build)) reportedClients.add(id);
        }
        else await cache.delete(key);
      } else if (pathname.startsWith(PREFIX + 'pending/')) {
        const release = await readJson(key);
        if (release?.expiresAt > Date.now()) {
          release.assets.forEach(entry => needed.add(requestUrl(assetKey(entry)).href));
        } else await cache.delete(key);
      } else if (pathname.startsWith(PREFIX + 'release/')) {
        const release = await readJson(key);
        if (release) releases.push(release);
      }
    }
    // Current + one previous release, and anything still used by an open
    // tab. Assets are stored once by hash, not duplicated per release.
    releases.sort((a, b) => b.installedAt - a.installedAt).slice(0, 2)
      .forEach(release => keep.add(buildKey(release)));
    for (const release of releases) {
      const key = buildKey(release);
      if (keep.has(key)) release.assets.forEach(entry => needed.add(requestUrl(assetKey(entry)).href));
      else { await cache.delete(manifestKey(key)); manifests.delete(key); }
    }
    const content = await storage.open(CONTENT);
    for (const key of await content.keys()) {
      if (!needed.has(key.url)) await content.delete(key);
    }
    // Keep pre-migration assets until every open tab is accounted for by a
    // generated release. Never prune the API/auth or immutable-image caches.
    if (reportedClients.size === live.size) {
      for (const name of await storage.keys()) {
        if (/^usernode-shell-v\d+$/.test(name)) await storage.delete(name);
      }
    }
  }
  function cleanup() {
    // Several tabs can report ownership at once after a worker activation.
    if (!cleaning) cleaning = withStorageLock(prune).finally(() => { cleaning = null; });
    return cleaning;
  }

  async function prefetch(expected) {
    const before = (await current())?.id || null;
    try {
      const next = await fetchManifest(expected);
      const waits = !!before && await needsAssets(next);
      if (waits) await afterStart();
      const release = await stage(next, waits ? APART : undefined);
      const ok = await promote(release, before);
      if (ok) await cleanup().catch(() => {});
      return { ok, mismatch: !ok };
    } catch (error) { return { ok: false, mismatch: /mismatch|another release/.test(error.message) }; }
  }

  // A new build is served only after its release is staged: the document,
  // then the manifest, then every changed asset, one round trip after
  // another. The 200ms deadline cannot cover that on most real links, so a
  // deployment that asks for the latest build (a staging preview, whose
  // stable hostname keeps the previous build's worker installed) gets a
  // longer wait once its document has arrived inside the deadline.
  // Production sends no such header and keeps time-to-page: it may paint
  // the previous build for one load.
  const LATEST_BUILD_WAIT_MS = 4000;

  async function navigate(event) {
    const before = await current();
    const cached = await documentFor(before);
    if (cached) holdStart(event.resultingClientId);
    let documentArrived;
    const arrived = new Promise(resolve => { documentArrived = resolve; });
    const fresh = (async () => {
      const response = await fetchFresh(event.request);
      if (!response.ok) throw new Error('Shell document unavailable');
      const latest = response.headers.get('x-platform-build-policy') === 'latest';
      documentArrived(latest);
      const revision = response.headers.get('x-platform-build');
      if (before && revision && revision === before.revision) return { response, release: before };
      if (cached && !canReplaceDocument(cached, response)) return { response: cached, release: before };
      const next = await fetchManifest(revision);
      const waits = !!cached && !latest && await needsAssets(next);
      if (waits) await afterStart();
      const release = await stage(next, waits ? APART : undefined);
      const won = await promote(release, before?.id || null, true);
      const selected = won ? release : await current();
      return { response: await documentFor(selected), release: selected };
    })();
    event.waitUntil(fresh.then(() => cleanup()).catch(() => {}));
    let timer;
    let settled = false;
    const fallback = cached ? new Promise(resolve => {
      const serveCached = () => resolve({ response: cached, release: before });
      timer = setTimeout(serveCached, 200);
      arrived.then(latest => {
        if (settled || !latest) return;
        clearTimeout(timer);
        timer = setTimeout(serveCached, LATEST_BUILD_WAIT_MS);
      });
    }) : new Promise(() => {});
    let selected;
    try {
      selected = await Promise.race([fresh, fallback]);
    } catch (err) {
      if (!cached) throw err;
      selected = { response: cached, release: before };
    } finally { settled = true; clearTimeout(timer); }
    event.waitUntil(noteClient(event.resultingClientId || event.clientId, buildKey(selected.release)).catch(() => {}));
    return selected.response;
  }

  async function respond(event) {
    const url = requestUrl(event.request);
    const scoped = /^\/b\/([a-f0-9]{7,40})(\/.*)$/.exec(url.pathname);
    const client = !scoped && event.clientId ? await readJson(PREFIX + 'client/' + event.clientId) : null;
    const release = scoped ? await getManifest(scoped[1]) : await getManifest(client?.build) || await current();
    const pathname = scoped ? scoped[2] : url.pathname;
    const entry = release?.assets.find(item => item.path === pathname);
    if (entry) {
      try {
        const response = await asset(entry, release);
        const headers = new Headers(response.headers);
        if (release.revision !== 'dev') headers.set('X-Platform-Build', release.revision);
        // A cached Response retains its original network URL. Reusing that
        // object under /b/NEW/... would resolve relative module imports and
        // CSS URLs against /b/OLD/.... A synthetic response keeps the NEW
        // request URL while reusing the already-verified body as a stream.
        return new Response(response.body, { status: response.status, headers });
      }
      catch { return new Response('This interface version is unavailable. Reload when online.', { status: 503 }); }
    }
    // Existing v36 clients may outlive the first automatic-cache release.
    // They keep their exact cached bytes until they navigate to a new shell.
    if (scoped) {
      for (const name of await storage.keys()) {
        if (!/^usernode-shell-v\d+$/.test(name)) continue;
        const hit = await (await storage.open(name)).match(event.request);
        if (hit) return hit;
      }
      const response = await fetchFresh(event.request);
      if (response.ok && response.headers.get('x-platform-build') === scoped[1]) return response;
      return new Response('This interface version is unavailable. Reload when online.', { status: 503 });
    }
    return null;
  }

  validate(manifest);
  return {
    install: async () => {
      const key = PREFIX + 'install/' + manifest.id;
      const before = await current();
      await putJson(key, { previous: before?.id || null });
      const waits = !!before && await needsAssets(manifest);
      if (waits) await afterStart();
      try { return await stage(manifest, waits ? APART : undefined); }
      catch (error) { await (await storage.open(META)).delete(key); throw error; }
    },
    activate: async () => {
      const release = await getManifest(buildKey(manifest));
      if (!release || !await documentFor(release)) throw new Error('Incomplete shell installation');
      const install = await readJson(PREFIX + 'install/' + manifest.id);
      await promote(release, install?.previous, true);
      await (await storage.open(META)).delete(PREFIX + 'install/' + manifest.id);
      await cleanup().catch(() => {});
    },
    navigate, respond, prefetch, noteClient, cleanup,
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createShellReleaseCache };
