'use strict';

// The translation cache (src/services/language-cache.js) and its routes
// (src/routes/languages.js): what the shell is offered, and in which words,
// from the running build's catalogs with the cached translations laid over
// them. frontend/locales/README.md, "Translations", is the contract.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hash, writeSource } = require('../scripts/language-packs');
const cache = require('../src/services/language-cache');

const says = (text) => ({ text, description: 'Fixture message.' });
const from = (english, text, extra = {}) => ({ text, source: hash(english), ...extra });
const ENGLISH = {
  hello: says('Hello {{name}}'),
  leave: says('Leave'),
  join: says('Join'),
  items_one: says('{{count}} item'),
  items_other: says('{{count}} items'),
};

/** A build's catalogs (its .source.json), from `translations` committed beside ENGLISH. */
function sourceFor(t, { translations = {}, english = ENGLISH, minimumCoverage = 0.95 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'language-cache-src-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, data) => {
    const target = path.join(root, 'frontend/locales', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(data));
  };
  put('config.json', { sourceLanguage: 'en', minimumCoverage, languages: { en: 'English', es: 'Español' } });
  put('glossary.json', { doNotTranslate: [] });
  put('en/core.json', english);
  for (const [language, catalog] of Object.entries(translations)) put(`${language}/core.json`, catalog);
  return JSON.parse(fs.readFileSync(writeSource(root, path.join(root, 'out')), 'utf8'));
}

/** A pool whose language_translations holds `rows`; counts its reads. `db.bump` moves the version without moving the count. */
function poolWith(rows) {
  const db = { rows: [...rows], reads: 0, versions: 0, bump: 0 };
  return {
    db,
    async query(sql, params = []) {
      const text = String(sql);
      if (/SELECT COUNT\(\*\)::int AS n/.test(text)) {
        db.versions += 1;
        return { rows: [{ n: db.rows.length, at: db.rows.length ? new Date(1700000000000 + db.rows.length + db.bump) : null }] };
      }
      if (/SELECT language, namespace, key, source, text FROM language_translations/.test(text)) { db.reads += 1; return { rows: [...db.rows] }; }
      if (/INSERT INTO language_translations/.test(text)) {
        params[0].forEach((language, i) => db.rows.push({ language, namespace: params[1][i], key: params[2][i], source: params[3][i], text: params[4][i] }));
        return { rows: [], rowCount: params[0].length };
      }
      return { rows: [] };
    },
  };
}
const row = (key, english, text) => ({ language: 'es', namespace: 'core', key, source: hash(english), text });
const ALL_SPANISH = [
  row('hello', 'Hello {{name}}', 'Hola {{name}}'), row('leave', 'Leave', 'Salir'), row('join', 'Join', 'Unirse'),
  row('items_one', '{{count}} item', '{{count}} elemento'), row('items_many', '{{count}} items', '{{count}} de elementos'),
  row('items_other', '{{count}} items', '{{count}} elementos'),
];
const packOf = (value, language = 'es') => JSON.parse(value.files.get(value.manifest[language].core.url.slice(cache.LIVE_PREFIX.length)));

const PLAN_ENGLISH = {
  'planOffer.build': says('Build it'),
  'planOffer.change': says('Change something'),
  'planOffer.post': says('Just post it'),
  'planOffer.editor': says('Work on it in the editor first'),
  'planOffer.joinBuild': says('Join and build it'),
  'planOffer.joinPost': says('Join and just post it'),
  'planOffer.notNow': says('Not now'),
};

/** A build carrying only the messages namespace, for the bot's plan buttons. */
function messagesSourceFor(t, { languages = { en: 'English', es: 'Español', 'pt-BR': 'Português (Brasil)', fr: 'Français' }, translations = {}, minimumCoverage = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'language-cache-messages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, data) => {
    const target = path.join(root, 'frontend/locales', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(data));
  };
  put('config.json', { sourceLanguage: 'en', minimumCoverage, languages });
  put('glossary.json', { doNotTranslate: [] });
  put('en/messages.json', PLAN_ENGLISH);
  for (const [language, catalog] of Object.entries(translations)) put(`${language}/messages.json`, catalog);
  return JSON.parse(fs.readFileSync(writeSource(root, path.join(root, 'out')), 'utf8'));
}

test('the cache fills what the committed catalogs lack, for the English as it is now; a usable committed entry wins', async (t) => {
  cache.reset();
  const source = sourceFor(t, {
    translations: {
      es: {
        // Committed and current: wins over the cache.
        leave: from('Leave', 'Abandonar', { locked: true }),
        // Committed from English that has changed since: the cache's newer one is used.
        join: from('Join us', 'Únete a nosotros'),
      },
    },
  });
  const pool = poolWith([
    ...ALL_SPANISH,
    // A translation of English this build no longer has: never used.
    row('hello', 'Hello there {{name}}', 'Hola por ahí {{name}}'),
  ]);
  const value = await cache.live(pool, { source });
  assert.deepEqual(value.languages, { en: 'English', es: 'Español' });
  const pack = packOf(value);
  assert.equal(pack.leave, 'Abandonar', 'committed wins');
  assert.equal(pack.join, 'Unirse', 'a stale committed entry gives way to the cached translation of the current English');
  assert.equal(pack.hello, 'Hola {{name}}');
  assert.deepEqual([pack.items_one, pack.items_many, pack.items_other], ['{{count}} elemento', '{{count}} de elementos', '{{count}} elementos']);
  assert.deepEqual(value.coverage.es, { translated: 6, total: 6, ships: true });
  // Each pack is served under the SHA-256 of its bytes, which the shell checks.
  for (const [name, bytes] of value.files) {
    assert.match(name, /^es\.core\.[a-f0-9]{64}\.json$/);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), name.split('.')[2]);
  }
  assert.equal(value.manifest.es.core.url, `/locales/live/${[...value.files.keys()][0]}`);
});

test('a committed entry that spells a character as an escape code gives way to the cache (#4838)', async (t) => {
  cache.reset();
  const source = sourceFor(t, { translations: { es: { join: from('Join', 'Unirse\\u00a0!') } } });
  const pack = packOf(await cache.live(poolWith(ALL_SPANISH), { source }));
  assert.equal(pack.join, 'Unirse', 'the cached translation, not the six characters');
});

test('a new answer replaces a cached translation that spells a character as an escape code, and nothing else (#4838)', async () => {
  const sent = [];
  await cache.saveTranslations({ query: async (sql, params) => { sent.push({ sql: String(sql), params }); return { rowCount: 1 }; } },
    { es: { core: { join: { text: 'Unirse', source: hash('Join') } } } });
  const [{ sql, params }] = sent;
  // Without this the step would ask again on every pass and its answer would never land;
  // created_at moves so every server's cacheVersion sees the change.
  assert.match(sql, /ON CONFLICT \(language, namespace, key, source\) DO UPDATE SET text = EXCLUDED\.text, model = EXCLUDED\.model, created_at = NOW\(\)\s+WHERE language_translations\.text ~ \$7 AND language_translations\.text <> EXCLUDED\.text/);
  // Postgres reads the pattern as a backslash, a u and four hex digits.
  assert.equal(params[6], '\\\\u[0-9a-fA-F]{4}');
  const pattern = new RegExp(params[6]);
  assert.ok(pattern.test('Unirse\\u00a0!') && !pattern.test('Unirse\u00a0!'));
});

test('a language is offered only once the two together cover minimumCoverage, and a count only with all its forms', async (t) => {
  cache.reset();
  const source = sourceFor(t);
  const partial = await cache.live(poolWith(ALL_SPANISH.filter((r) => r.key !== 'items_many')), { source });
  assert.deepEqual(partial.languages, { en: 'English' }, '3 of 6 is short of 95%');
  assert.equal(partial.manifest.es, undefined);
  assert.deepEqual(partial.coverage.es, { translated: 3, total: 6, ships: false });
  cache.reset();
  const low = sourceFor(t, { minimumCoverage: 0.5 });
  const shipped = await cache.live(poolWith(ALL_SPANISH.filter((r) => r.key !== 'items_many')), { source: low });
  assert.equal(shipped.languages.es, 'Español');
  assert.equal(packOf(shipped).items_one, undefined, 'half a plural set is left out whole');
});

test('the packs are worked out once per cache version; a new translation shows at once on this server', async (t) => {
  cache.reset();
  const source = sourceFor(t);
  const pool = poolWith(ALL_SPANISH.filter((r) => r.key !== 'join'));
  const first = await cache.live(pool, { source, now: 1000 });
  assert.equal(pool.db.reads, 1);
  assert.equal(await cache.live(pool, { source, now: 2000 }), first, 'within the TTL nothing is asked');
  assert.equal(pool.db.versions, 1);
  assert.equal(await cache.live(pool, { source, now: 1000 + cache.VERSION_TTL_MS + 1 }), first, 'the same version is not rebuilt');
  assert.equal(pool.db.reads, 1);
  assert.equal(await cache.saveTranslations(pool, { es: { core: { join: { text: 'Unirse', source: hash('Join') } } } }), 1);
  const after = await cache.live(pool, { source, now: 3000 });
  assert.equal(packOf(after).join, 'Unirse');
  assert.equal(await cache.saveTranslations(pool, { es: { core: { join: { text: 'x', source: 'not-a-hash' } } } }), 0, 'never an entry without its English');
});

test('a pack named by a newer cache version is served at once on every server', async (t) => {
  cache.reset();
  const source = sourceFor(t);
  const pool = poolWith(ALL_SPANISH);
  const older = await cache.live(pool, { source, now: 1000 });
  // Another server's translation pass rewords one message: the version moves
  // (its created_at is later), and the pack is written again under its new name.
  pool.db.rows = ALL_SPANISH.map((r) => (r.key === 'hello' ? row('hello', 'Hello {{name}}', 'Hola, {{name}}') : r));
  pool.db.bump = 1;
  const newer = await cache.live(pool, { source, now: 2000, fresh: true });
  assert.notEqual(newer.manifest.es.core.url, older.manifest.es.core.url);
  // This server has not looked since: its memo holds the older packs (rebuilt
  // here, from the older rows, because `fresh` above replaced it). A shell
  // that booted on the older list now asks it for the newer pack by name: the
  // miss asks whether the cache has moved, sees that it has, and serves it.
  pool.db.rows = ALL_SPANISH;
  pool.db.bump = 0;
  await cache.live(pool, { source, now: 3000, fresh: true });
  pool.db.rows = ALL_SPANISH.map((r) => (r.key === 'hello' ? row('hello', 'Hello {{name}}', 'Hola, {{name}}') : r));
  pool.db.bump = 1;
  const name = newer.manifest.es.core.url.slice(cache.LIVE_PREFIX.length);
  assert.deepEqual(await cache.pack(pool, name, { source, now: 4000 }), newer.files.get(name));
  assert.equal(pool.db.versions, 4, 'each build asked once: the older, the newer, the memo, the recheck that found it');
});

test('an unknown pack asks the cache again at most once every MISS_RECHECK_MS', async (t) => {
  cache.reset();
  const source = sourceFor(t);
  const pool = poolWith(ALL_SPANISH);
  const never = `es.core.${'0'.repeat(64)}.json`;
  assert.equal(await cache.pack(pool, never, { source, now: 1000 }), null);
  assert.equal(await cache.pack(pool, never, { source, now: 1000 + cache.MISS_RECHECK_MS - 1 }), null, 'inside the window nothing is asked');
  assert.equal(await cache.pack(pool, never, { source, now: 1000 + cache.MISS_RECHECK_MS }), null);
  assert.deepEqual([pool.db.versions, pool.db.reads], [3, 1], 'asked on the first miss and once per window, and the version it held was rebuilt only once');
});

test('no source, no languages: the build\'s own catalogs stand', async () => {
  cache.reset();
  assert.equal(await cache.live(poolWith([]), { source: null }), null);
  assert.equal(await cache.pack(poolWith([]), '../../etc/passwd'), null);
});

test('messagesPack: the current messages pack for a reply language, exact tag then base, with the cache laid over it', async (t) => {
  cache.reset();
  const source = messagesSourceFor(t, {
    translations: { es: { 'planOffer.post': from('Just post it', 'Publicar') } },
  });
  const pool = poolWith([
    { language: 'es', namespace: 'messages', key: 'planOffer.build', source: hash('Build it'), text: 'Construir' },
    { language: 'es', namespace: 'messages', key: 'planOffer.change', source: hash('Old wording'), text: 'Cambiar viejo' },
  ]);
  const es = await cache.messagesPack(pool, ' es ', { source });
  assert.equal(es.language, 'es');
  assert.equal(es.messages['planOffer.build'], 'Construir', 'a cached translation of the current English is used');
  assert.equal(es.messages['planOffer.post'], 'Publicar', 'a committed translation is used');
  assert.equal(es.messages['planOffer.change'], undefined, 'a translation of older English is left out');
  const pt = await cache.messagesPack(pool, 'pt', { source });
  assert.equal(pt?.language, 'pt-BR', 'a base tag picks the offered regional language');
  assert.deepEqual(pt.messages, {}, 'untranslated words are left for the caller to fill in English');
  assert.equal((await cache.messagesPack(pool, 'FR-ca', { source })).language, 'fr', 'a regional tag falls back to the base language');

  // An exact offered tag wins over its base language, whatever the case.
  cache.reset();
  const regional = messagesSourceFor(t, {
    languages: { en: 'English', fr: 'Français', 'fr-CA': 'Français (Canada)' },
    translations: { 'fr-CA': { 'planOffer.build': from('Build it', 'Bâtir') } },
  });
  const exact = await cache.messagesPack(pool, 'fr-ca', { source: regional });
  assert.equal(exact.language, 'fr-CA');
  assert.equal(exact.messages['planOffer.build'], 'Bâtir');
  assert.equal((await cache.messagesPack(pool, 'fr', { source: regional })).language, 'fr');

  // English, malformed tags, unknown and unshipped languages: null.
  for (const tag of ['en', 'en-GB', 'de', 'not a tag', '', 'x'.repeat(40), null, 42]) {
    assert.equal(await cache.messagesPack(pool, tag, { source }), null, `${String(tag)} has no pack`);
  }
  const unshipped = messagesSourceFor(t, {
    languages: { en: 'English', es: 'Español', de: 'Deutsch' },
    minimumCoverage: 1,
  });
  cache.reset();
  assert.equal(await cache.messagesPack(pool, 'de', { source: unshipped }), null, 'a language below its coverage does not ship');
  assert.equal(await cache.messagesPack(pool, 'es', { source: unshipped }), null, 'nor does the only language with nothing translated');

  // Never throws: a broken database or a missing source leaves the caller on English.
  cache.reset();
  const broken = { async query() { throw new Error('db down'); } };
  assert.equal(await cache.messagesPack(broken, 'es', { source }), null);
  assert.equal(await cache.messagesPack(pool, 'es', { source: null }), null);
});

test('GET /api/languages and the packs it names, for anyone, before sign-in', async (t) => {
  cache.reset();
  const source = sourceFor(t);
  const pool = poolWith(ALL_SPANISH);
  const poolId = require.resolve('../src/db/pool');
  const saved = require.cache[poolId];
  require.cache[poolId] = { id: poolId, filename: poolId, loaded: true, exports: { getPool: () => pool } };
  const sourceStub = t.mock.method(cache, 'readSource', () => source);
  t.after(() => { if (saved) require.cache[poolId] = saved; else delete require.cache[poolId]; sourceStub.mock.restore(); });
  delete require.cache[require.resolve('../src/routes/languages')];
  const express = require('express');
  const app = express();
  app.use(require('../src/routes/languages').languageRoutes({}));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const list = await fetch(`${base}/api/languages`);
  assert.equal(list.status, 200);
  const body = await list.json();
  assert.deepEqual(body.languages, { en: 'English', es: 'Español' });
  const packResponse = await fetch(`${base}${body.manifest.es.core.url}`);
  assert.equal(packResponse.status, 200);
  assert.match(packResponse.headers.get('cache-control'), /immutable/);
  const bytes = Buffer.from(await packResponse.arrayBuffer());
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), body.manifest.es.core.hash);
  assert.equal((await fetch(`${base}/locales/live/es.core.${'0'.repeat(64)}.json`)).status, 404);
  const server_ = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(server_.indexOf("languageRoutes(config)") < server_.indexOf('app.use(authMiddleware'), 'mounted before sign-in is required');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src/routes/languages.js'), 'utf8'),
    new RegExp(`router\\.get\\('${cache.LIVE_PREFIX}:name'`), 'the pack route is the prefix the manifest names');
});
