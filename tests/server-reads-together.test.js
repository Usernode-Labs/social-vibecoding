'use strict';

// #6796: places a request waited on round trips it did not need.
//   - the moderation guard reads the app and the viewer's block on it in one
//     query, on every /api/apps/:slug/* call;
//   - GET /api/apps runs its seven side reads in two groups, four at most
//     at once;
//   - GET /api/public/apps answers from the copy it has while one read
//     refreshes it, for a bounded time;
//   - the front page's document, signed out, waits on no read of the
//     directory: the list it carries is kept from the process's start.
//
// Run with: node --test tests/server-reads-together.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

async function serve(t, mount) {
  const app = express();
  mount(app);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('the moderation guard asks once for the app and the viewer\'s block on it', async (t) => {
  const { moderationGuard } = require('../src/middleware/moderation');
  const queries = [];
  let row = { id: 9, moderation_suspended_at: null, blocked: false };
  const pool = { query: async (sql, params) => { queries.push({ sql: String(sql), params }); return { rows: row ? [row] : [] }; } };
  let user = { id: 7 };
  const base = await serve(t, (app) => {
    app.use((req, _res, next) => { req.user = user; next(); });
    app.use(moderationGuard({}, { pool }));
    app.get('/api/apps/:slug/promoted', (_req, res) => res.json({ ok: true }));
  });
  const get = () => fetch(`${base}/api/apps/my%20app/promoted`);

  assert.equal((await get()).status, 200);
  assert.equal(queries.length, 1, 'one round trip, not two');
  assert.match(queries[0].sql, /FROM apps a WHERE a\.slug = \$1/);
  assert.match(queries[0].sql, /FROM user_app_blocks b WHERE b\.user_id = \$2::int AND b\.app_id = a\.id/);
  assert.deepEqual(queries[0].params, ['my app', 7]);

  row = { id: 9, moderation_suspended_at: null, blocked: true };
  const blocked = await get();
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'app_blocked');

  row = { id: 9, moderation_suspended_at: new Date().toISOString(), blocked: false };
  assert.equal((await (await get()).json()).code, 'app_suspended');

  row = null;
  assert.equal((await get()).status, 200, 'an unknown slug is the route\'s to refuse');

  user = undefined;
  row = { id: 9, moderation_suspended_at: null, blocked: false };
  queries.length = 0;
  assert.equal((await get()).status, 200);
  assert.deepEqual(queries[0].params, ['my app', null], 'nobody signed in: no block to find');
});

test('GET /api/apps waits for its side reads in two groups, never more than four at once', () => {
  const src = read('src/routes/apps.js');
  const handler = src.slice(src.indexOf("router.get('/api/apps', async (req, res) => {")).slice(0, 20000);
  assert.match(handler, /const \[adminAppIds, contributorCounts, contributed, liveDomains\] = await Promise\.all\(\[\s*adminAppIdsRead, contributorCountsRead, contributedRead, liveDomainsRead,\s*\]\);/);
  assert.match(handler, /const \[firstVersionLines, linksOut, storedSecrets\] = await Promise\.all\(\[\s*readFirstVersionLines\(\), readLinksOut\(\), readStoredSecrets\(\),\s*\]\);/,
    'the second group starts only when the first has landed');
  assert.match(handler, /Could not read the invite links for the list[\s\S]{0,80}return new Map\(\);/,
    'a failed invite-links read still says nothing, and sinks nothing');
});

test('the public directory answers from its copy while one read refreshes it, for a bounded time', async (t) => {
  const poolMod = require('../src/db/pool');
  const realGetPool = poolMod.getPool;
  const realNow = Date.now;
  let now = 1_000_000;
  let reads = 0;
  let gate = null;
  let fail = false;
  poolMod.getPool = () => ({
    query: async (sql) => {
      // The directory's own list query, counted once per read.
      if (/view_visibility/.test(String(sql)) && /FROM apps/.test(String(sql)) && !/WHERE slug = \$1/.test(String(sql))) {
        reads += 1;
        if (gate) await gate;
        if (fail) throw new Error('database away');
      }
      return { rows: [] };
    },
  });
  delete require.cache[require.resolve('../src/routes/public-api')];
  const { publicApiRoutes } = require('../src/routes/public-api');
  Date.now = () => now;
  t.after(() => {
    Date.now = realNow;
    poolMod.getPool = realGetPool;
    delete require.cache[require.resolve('../src/routes/public-api')];
  });
  const base = await serve(t, (app) => app.use(publicApiRoutes({})));
  const get = async () => { const res = await fetch(`${base}/api/public/apps`); return { status: res.status, body: await res.json() }; };

  assert.equal((await get()).status, 200);
  const first = reads;
  assert.ok(first >= 1, 'the first visitor reads the directory');
  assert.equal((await get()).status, 200);
  assert.equal(reads, first, 'inside the half minute, the copy answers');

  // Just expired: answered at once from the copy, with one refresh behind it.
  now += 31_000;
  let open;
  gate = new Promise((resolve) => { open = resolve; });
  const stale = await get();
  assert.equal(stale.status, 200, 'no wait on the slow query');
  await get();
  assert.equal(reads, first * 2, 'two visitors, one refresh');
  open(); gate = null;
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await get()).status, 200);
  assert.equal(reads, first * 2, 'the refreshed copy is the one kept');

  // A refresh that fails leaves the copy answering.
  now += 31_000;
  fail = true;
  assert.equal((await get()).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  fail = false;

  // Too old to serve: this visitor waits for a real read.
  now += 3 * 60_000;
  const before = reads;
  assert.equal((await get()).status, 200);
  assert.ok(reads > before, 'a copy past its bound is never served');

  const src = read('src/routes/public-api.js');
  assert.match(src, /const DIRECTORY_STALE_MS = 2 \* 60 \* 1000;/);
});

// ── The public directory is kept warm while people ask for it ──────────

test('the directory is read at start, refreshed behind its readers, and left alone when nobody asks', async (t) => {
  const poolMod = require('../src/db/pool');
  const realGetPool = poolMod.getPool;
  let reads = 0;
  poolMod.getPool = () => ({
    query: async (sql) => {
      if (/view_visibility/.test(String(sql)) && /FROM apps/.test(String(sql)) && !/WHERE slug = \$1/.test(String(sql))) reads += 1;
      return { rows: [] };
    },
  });
  delete require.cache[require.resolve('../src/routes/public-api')];
  const { publicApiRoutes } = require('../src/routes/public-api');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  t.after(() => {
    t.mock.timers.reset();
    poolMod.getPool = realGetPool;
    delete require.cache[require.resolve('../src/routes/public-api')];
  });
  const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

  const router = publicApiRoutes({});
  assert.equal(reads, 0, 'mounting the router reads nothing: only a web process starting does');
  assert.equal(await router.warmDirectory(), true);
  const first = reads;
  assert.ok(first >= 1, 'one read as the process starts');

  // Half a minute on, with a visitor ten seconds ago: read again behind them.
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(reads, first * 2, 'a copy past its half minute is refreshed while people are asking');
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(reads, first * 3);

  // Ten minutes with no request: the refreshing stops by itself.
  t.mock.timers.tick(10 * 60_000);
  await settle();
  const quiet = reads;
  t.mock.timers.tick(5 * 60_000);
  await settle();
  assert.equal(reads, quiet, 'nobody asking, nothing read');

  const server = read('server.js');
  assert.match(server, /const publicApi = publicApiRoutes\(config\);\napp\.use\(publicApi\);/);
  const servesBlock = server.slice(server.indexOf("require('./src/services/language-cache').live(getPool(config))"));
  assert.ok(servesBlock.indexOf('publicApi.warmDirectory();') > 0 && servesBlock.indexOf('publicApi.warmDirectory();') < 900,
    'warmed where a web process warms its other caches');
  assert.match(read('src/routes/public-api.js'), /const DIRECTORY_KEEP_WARM_MS = 10 \* 60 \* 1000;/);
});

// ── The front page's document waits on no read of the directory ────────

test('the front page, signed out, is sent without waiting for the directory, after a start and ever after', async (t) => {
  const poolMod = require('../src/db/pool');
  const realGetPool = poolMod.getPool;
  const routes = ['../src/routes/public-api', '../src/routes/project-preview'].map((id) => require.resolve(id));
  let reads = 0;
  let hold = null; // While set, a read of the directory lands only when it does.
  let name = 'Game Corner';
  poolMod.getPool = () => ({
    query: async (sql) => {
      if (!/last_deploy_at DESC NULLS LAST/.test(String(sql))) return { rows: [] };
      reads += 1;
      const row = {
        id: 5, name, slug: 'game-corner', status: 'running', view_visibility: 'public', collab_visibility: 'public',
        created_at: new Date(0), description: 'A place to play small games with friends.', icon_image_id: 3, merged_count: '4',
      };
      if (hold) await hold;
      return { rows: [row] };
    },
  });
  for (const id of routes) delete require.cache[id];
  const { publicApiRoutes } = require('../src/routes/public-api');
  const projectPreviewRoutes = require('../src/routes/project-preview');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  t.after(() => {
    t.mock.timers.reset();
    poolMod.getPool = realGetPool;
    for (const id of routes) delete require.cache[id];
  });
  const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

  const publicApi = publicApiRoutes({});
  const previews = projectPreviewRoutes({}, { directoryApps: publicApi.directoryApps });
  const base = await serve(t, (app) => { app.use(publicApi); app.use(previews); });
  const page = async (headers = {}) => {
    const res = await Promise.race([
      fetch(`${base}/`, { headers: { accept: 'text/html', ...headers } }),
      new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('the page waited on the directory')), 5000).unref(); }),
    ]);
    assert.equal(res.status, 200);
    return res.text();
  };

  // The process starts: the directory and the front page's list are one read.
  publicApi.warmDirectory();
  await previews.keepFrontPageReady();
  assert.equal(reads, 1, 'one read of the directory serves both');
  assert.match(await page(), /<a href="\/app\/game-corner">Game Corner<\/a>/);

  // From here on every read hangs, as two seconds do on production. The page
  // is sent at once: ten minutes on, half an hour on, and with a newer list
  // as soon as one has landed.
  let release;
  const slow = () => { hold = new Promise((resolve) => { release = resolve; }); };
  slow();
  name = 'Game Corner Two';
  t.mock.timers.tick(9 * 60_000);
  await settle();
  assert.match(await page(), />Game Corner<\/a>/, 'the kept list answers while the next is read');
  release();
  await settle();
  assert.match(await page(), />Game Corner Two<\/a>/, 'and the next one takes its place');
  for (let i = 0; i < 4; i += 1) {
    hold = null;
    t.mock.timers.tick(8 * 60_000);
    await settle();
    slow();
    assert.match(await page(), />Game Corner Two<\/a>/, `still at once after ${(i + 1) * 8 + 9} minutes`);
  }

  // Keeping the list is not somebody asking for the directory.
  release();
  hold = null;
  await settle();
  const quiet = reads;
  t.mock.timers.tick(7 * 60_000);
  await settle();
  assert.ok(reads - quiet <= 1, `the directory is left alone between two reads of the list (${reads - quiet} reads)`);

  // A browser opening the page asks for the directory next, so its read has
  // begun; a crawler, which sends no such header, starts nothing.
  t.mock.timers.tick(3 * 60_000);
  await settle();
  const before = reads;
  t.mock.timers.setTime(Date.now() + 130_000);
  await page();
  assert.equal(reads, before, 'nothing asked for by a reader that is no browser');
  slow();
  await page({ 'sec-fetch-dest': 'document' });
  assert.equal(reads, before + 1, 'the directory is on its way before the page asks');
  release();
  const directory = await (await fetch(`${base}/api/public/apps?include_wallets=0`)).json();
  assert.equal(directory.apps.length, 1);
  assert.equal(reads, before + 1, 'and the page\'s own request is the same read');

  const server = read('server.js');
  assert.match(server, /projectPreviewRoutes\(config, \{ directoryApps: publicApi\.directoryApps \}\);/);
  const servesBlock = server.slice(server.indexOf('publicApi.warmDirectory();'));
  assert.ok(servesBlock.indexOf('projectPreviews.keepFrontPageReady();') > 0 && servesBlock.indexOf('projectPreviews.keepFrontPageReady();') < 500,
    'kept from the start, where a web process warms its other caches');
});

// ── The conversations list reads a few conversations at a time ─────────

test('the conversations list reads four at a time, in order, and never more', () => {
  const src = read('src/services/conversations.js');
  const fn = src.slice(src.indexOf('async function listConversations(pool, user) {'), src.indexOf('const LIST_READS_AT_ONCE = 4;'));
  assert.ok(fn.length > 0 && fn.length < 2500, 'the list and its bound sit together');
  assert.match(fn, /for \(let at = 0; at < rows\.length; at \+= LIST_READS_AT_ONCE\) \{/);
  assert.match(fn, /rows\.slice\(at, at \+ LIST_READS_AT_ONCE\)\.map\(\(row\) => getConversation\(pool, user, row\.id\)\)/);
  assert.match(fn, /for \(const conversation of group\) if \(conversation\) out\.push\(conversation\);/,
    'each group lands whole and in the list\'s order');
  assert.doesNotMatch(fn, /for \(const row of rows\) \{\s*const conversation = await getConversation/,
    'not one conversation after another');
});
