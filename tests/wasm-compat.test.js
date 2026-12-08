// The release check of Wasm in production (src/services/wasm-compat.js):
// what a switched app's server code may not use yet, read from the commit
// before its module goes live. Which files are read (the bundle's, from the
// runner's entry), each rule with what it must catch and what it must leave
// alone, the admin row's words, and that every platform setting a container
// gets rides in a production pass.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const compat = require('../src/services/wasm-compat');
const previews = require('../src/services/wasm-previews');

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-compat-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

function rulesIn(files) {
  const dir = project(files);
  try { return compat.scan(dir).map((f) => f.rule); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function placesIn(files, rule) {
  const dir = project(files);
  try { return (compat.scan(dir).find((f) => f.rule === rule) || { places: [] }).places; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('comments, strings and regular expressions are not read as code; a template\'s ${} is', () => {
  const src = [
    '// Intl in a comment',
    '/* setInterval( in a block */',
    "const a = 'Intl.DateTimeFormat';",
    'const page = `<script>new Intl.NumberFormat().format(1)</script> ${x.localeCompare(y)}`;',
    'const re = /setTimeout\\(/;',
    'const n = 4 / 2; const m = n / 2;',
  ].join('\n');
  const { code, bare, strings } = compat.lex(src);
  assert.equal(code.length, src.length, 'offsets kept');
  assert.equal(code.split('\n').length, src.split('\n').length, 'lines kept');
  assert.doesNotMatch(code, /Intl/);
  assert.doesNotMatch(code, /setInterval|setTimeout/);
  assert.match(code, /x\.localeCompare\(y\)/, 'a template expression stays code');
  assert.match(code, /n \/ 2/, 'a division is not a regular expression');
  assert.match(bare, /'Intl\.DateTimeFormat'/, 'bare keeps strings');
  assert.doesNotMatch(bare, /in a comment|in a block/);
  assert.ok(strings.some((s) => s.value === 'Intl.DateTimeFormat'));
});

test('the files read are the bundle\'s: the runner\'s entry and what it requires, never the frontend', () => {
  const dir = project({
    'server.js': "require('./lib/db'); const routes = require('./routes'); import('./lazy.js'); require('express');",
    'lib/db.js': "module.exports = require('../shared/sort.cjs');",
    'shared/sort.cjs': 'module.exports = 1;',
    'routes/index.js': "export * from './one.mjs';",
    'routes/one.mjs': 'export const x = 1;',
    'lazy.js': '',
    'public/app.js': 'Intl.DateTimeFormat(); setInterval(() => {}, 10);',
    'unused.js': 'setInterval(() => {}, 10);',
    'node_modules/x/index.js': '',
  });
  try {
    assert.equal(compat.entryOf(dir), 'server.js');
    assert.deepEqual(compat.serverFiles(dir).map((f) => f.rel).sort(),
      ['lazy.js', 'lib/db.js', 'routes/index.js', 'routes/one.mjs', 'server.js', 'shared/sort.cjs']);
    assert.deepEqual(compat.scan(dir), [], 'the frontend and files nothing requires are not read');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // No server.js: package.json's main, as the runner picks it.
  const main = project({ 'package.json': { main: './src/app' }, 'src/app.js': '' });
  try { assert.equal(compat.entryOf(main), 'src/app.js'); } finally { fs.rmSync(main, { recursive: true, force: true }); }
  // A file the server requires from public/ is server code.
  assert.deepEqual(rulesIn({ 'server.js': "require('./public/shared.js')", 'public/shared.js': 'a.localeCompare(b)' }), ['intl']);
});

test('the platform settings a production pass carries are not flagged: the AI proxy, file storage, groups, the platform API', () => {
  for (const name of ['USERNODE_LLM_PROXY_URL', 'USERNODE_PLATFORM_API_V1_URL', 'USERNODE_STORAGE_TOKEN', 'USERNODE_GROUPS_URL']) {
    assert.deepEqual(rulesIn({ 'server.js': `const u = process.env.${name} || '';` }), [], name);
  }
});

test('every platform setting a container gets rides in a production pass', () => {
  const pass = new Set(compat.PASS_ENV);
  const production = require('../src/services/wasm-production');
  const env = production.appEnv({ name: 'A', slug: 'a', llm_proxy_token: 'l', storage_api_token: 's', groups_api_token: 'g' });
  for (const key of Object.keys(env)) assert.ok(pass.has(key), `${key} rides in the pass`);
  for (const file of ['app-llm-env.js', 'app-storage-env.js', 'app-groups-env.js', 'app-identity-env.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', file), 'utf8');
    for (const [, key] of src.matchAll(/\b(USERNODE_[A-Z0-9_]+):/g)) {
      assert.ok(pass.has(key), `${key} (${file}) is in PASS_ENV`);
    }
  }
});

test('Intl and locale-aware text', () => {
  for (const line of [
    "new Intl.DateTimeFormat('en-US', { timeZone: tz })",
    'rows.sort((a, b) => a.name.localeCompare(b.name))',
    "Number(n).toLocaleString('en-US')",
    'd.toLocaleDateString()',
    'd.toLocaleTimeString()',
    "name.toLocaleUpperCase('tr')",
  ]) assert.deepEqual(rulesIn({ 'server.js': line }), ['intl'], line);
  assert.deepEqual(rulesIn({ 'server.js': 'const k = s.toLocaleLowerCase().normalize("NFD");' }), [], 'no locale: the same as toLowerCase');
  assert.deepEqual(rulesIn({ 'server.js': 'const html = `<script>d.toLocaleString()</script>`;' }), [], 'a page\'s script is the browser\'s');
});

test('files a module does not hold: from node_modules, or made by the image build', () => {
  assert.deepEqual(rulesIn({ 'server.js': "app.use('/v', express.static(path.join(__dirname, 'node_modules', 'three', 'build')));" }), ['node-modules-files']);
  assert.deepEqual(rulesIn({ 'server.js': "app.use('/f', express.static(path.join(__dirname, 'node_modules/@fontsource/x/files')));" }), ['node-modules-files']);
  assert.deepEqual(rulesIn({ 'server.js': "app.use(express.static(path.join(__dirname, 'public')));" }), []);
  const tw = 'tailwindcss -c tailwind.config.js -i styles/tailwind-input.css -o public/tailwind.css --minify';
  // The template's build: the stylesheet only, which the module build makes.
  assert.deepEqual(compat.buildSteps({ scripts: { build: 'npm run build:css', 'build:css': tw } }), []);
  assert.deepEqual(compat.buildSteps({ scripts: { build: `npx ${tw}` } }), []);
  assert.deepEqual(compat.buildSteps({}), []);
  assert.deepEqual(compat.buildSteps({ scripts: { build: 'npm run build:vendor && npm run build:css', 'build:vendor': 'node scripts/copy-three.js', 'build:css': tw } }),
    ['node scripts/copy-three.js']);
  assert.deepEqual(compat.buildSteps({ scripts: { build: 'npm run build:css && npm run build:js', 'build:css': tw, 'build:js': 'esbuild src/main.tsx --bundle --outfile=public/app.js' } }),
    ['esbuild src/main.tsx --bundle --outfile=public/app.js']);
  assert.deepEqual(compat.buildSteps({ scripts: { build: 'npm run nope' } }), ['npm run nope']);
  assert.deepEqual(rulesIn({ 'server.js': '', 'package.json': { scripts: { build: 'vite build' } } }), ['image-build']);
});

test('import() of a computed path; a literal one is bundled', () => {
  assert.deepEqual(rulesIn({ 'server.js': "const engine = import(pathToFileURL(path.join(__dirname, 'engine.js')).href);" }), ['dynamic-import']);
  assert.deepEqual(rulesIn({ 'server.js': "const m = await import('./lazy.js');", 'lazy.js': '' }), []);
  assert.deepEqual(rulesIn({ 'server.js': "import x from './x.js'; obj.import(1);", 'x.js': '' }), []);
});

test('writes to local disk, through any name fs is given', () => {
  for (const src of [
    "const fs = require('fs'); fs.writeFileSync('/tmp/x', 'y');",
    "const fsp = require('fs/promises'); await fsp.appendFile(p, s);",
    "const fs = require('node:fs'); await fs.promises.writeFile(p, s);",
    "const { writeFileSync: save } = require('fs'); save(p, s);",
    "const { mkdir } = require('fs').promises; await mkdir(d, { recursive: true });",
    "import { createWriteStream } from 'node:fs'; createWriteStream(p);",
    "import * as disk from 'fs'; disk.unlinkSync(p);",
    "require('fs').renameSync(a, b);",
  ]) assert.deepEqual(rulesIn({ 'server.js': src }), ['disk-writes'], src);
  assert.deepEqual(rulesIn({ 'server.js': "const fs = require('fs'); fs.readFileSync(p); fs.existsSync(p); store.rename(a, b); list.rm(1);" }), []);
});

test('timers: what would stop when a request is answered, not a shutdown, a time limit or the live-updates heartbeat', () => {
  assert.deepEqual(rulesIn({ 'server.js': 'setInterval(sweep, 60 * 1000);' }), ['timers']);
  assert.deepEqual(rulesIn({ 'server.js': 'app.post("/x", (req, res) => { setTimeout(() => notify(), 100); res.end(); });' }), ['timers']);
  assert.deepEqual(rulesIn({ 'server.js': 'await new Promise((r) => setTimeout(r, 500));' }), ['timers'], 'a sleep takes no time on Wasm');
  assert.deepEqual(rulesIn({ 'server.js': "const { setTimeout: wait } = require('timers/promises');" }), ['timers']);
  // The starter's shutdown: the runner sends no signal.
  assert.deepEqual(rulesIn({ 'server.js': [
    'const stop = (signal) => {',
    '  server.close();',
    '  setTimeout(() => { pool.end().finally(() => process.exit(0)); }, 3000);',
    '};',
    "process.on('SIGTERM', () => stop('SIGTERM'));",
    'async function shutdown() { await new Promise((r) => setTimeout(r, 3000)); }',
    "process.once('SIGINT', shutdown);",
    "process.on('SIGHUP', () => { const t = setTimeout(() => process.exit(0), 10); t.unref(); });",
  ].join('\n') }), []);
  // A time limit that only aborts the call, and an exit after a failed start.
  assert.deepEqual(rulesIn({ 'server.js': 'const timer = setTimeout(() => controller.abort(), 5000);\nsetTimeout(() => process.exit(1), 1000).unref();' }), []);
  assert.deepEqual(rulesIn({ 'server.js': "require('./live-updates')", 'live-updates.js': 'setInterval(() => beat(), 15000);' }), []);
  const places = placesIn({ 'server.js': '\n\nsetInterval(sweep, 1000);' }, 'timers');
  assert.deepEqual(places, [{ file: 'server.js', line: 3, what: 'setInterval' }]);
});

test('advisory locks that outlive a transaction; a transaction\'s own lock works', () => {
  assert.deepEqual(rulesIn({ 'server.js': "await client.query('SELECT pg_advisory_lock($1)', [k]);" }), ['session-locks']);
  assert.deepEqual(rulesIn({ 'server.js': "await client.query('SELECT pg_try_advisory_lock(42)');" }), ['session-locks']);
  assert.deepEqual(rulesIn({ 'server.js': "await client.query(`SELECT pg_advisory_xact_lock(hashtext('cage:' || $1))`, [id]);" }), []);
});

test('a digest the runtime does not compute; md5 and the SHAs it does, in any case', () => {
  const ok = "crypto.createHash('md5').update(s).digest('hex'); createHmac(\"SHA256\", k); crypto.createHash(`sha1`); createHash(alg);";
  assert.deepEqual(rulesIn({ 'server.js': ok }), []);
  assert.deepEqual(placesIn({ 'server.js': "const h = crypto.createHash('sha224');\ncreateHmac('ripemd160', k);" }, 'digests'),
    [{ file: 'server.js', line: 1, what: 'sha224' }, { file: 'server.js', line: 2, what: 'ripemd160' }]);
  assert.deepEqual(rulesIn({ 'server.js': "// createHash('md4') in a comment" }), []);
});

test('the release check\'s digests are the ones the guest lists and the runner computes', () => {
  const root = path.join(__dirname, '..', 'runtime', 'wasm');
  const guest = fs.readFileSync(path.join(root, 'guest', 'adapters', 'crypto.js'), 'utf8');
  assert.match(guest, new RegExp(`getHashes: \\(\\) => \\[${compat.DIGESTS.map((d) => `'${d}'`).join(', ')}\\]`));
  const calls = fs.readFileSync(path.join(root, 'runner', 'src', 'calls.rs'), 'utf8');
  for (const fn of ['digest_of', 'hmac_of']) {
    const body = calls.slice(calls.indexOf(`fn ${fn}(`), calls.indexOf('_ => return None', calls.indexOf(`fn ${fn}(`)));
    assert.deepEqual([...body.matchAll(/^\s*"([\w-]+)" =>/gm)].map((m) => m[1]), [...compat.DIGESTS], fn);
  }
});

test('the admin row says what, and where, in a few words', () => {
  const dir = project({
    'server.js': "require('./lib/time');\nconst m = await import(name);\nsetInterval(a, 1);\nsetInterval(b, 1);\nsetInterval(c, 1);\nsetInterval(d, 1);",
    'lib/time.js': "new Intl.DateTimeFormat('en-US');",
  });
  try {
    const why = compat.verdict(dir);
    assert.match(why, /^Its server code uses what Wasm does not give it yet\. /);
    assert.match(why, /import\(\) \(server\.js:2\)/);
    assert.match(why, /Intl or locale-aware text, which the engine does not have: Intl \(lib\/time\.js:1\)/);
    assert.match(why, /timers, which stop when a request is answered: setInterval \(server\.js:3, server\.js:4, server\.js:5 and 1 more\)/);
    assert.ok(why.length <= 600, 'fits the row');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(compat.verdict(project({ 'server.js': "const express = require('express');" })), null);
  const long = compat.describe(Array.from({ length: 40 }, (_, i) => ({ says: `gap ${i} `.repeat(5), places: [{ file: 'server.js', line: i, what: 'x' }] })));
  assert.ok(long.length <= 600 && long.endsWith('…'));
});

test('every rule says what closes it in the runtime', () => {
  const ids = new Set();
  for (const rule of compat.RULES) {
    assert.ok(rule.id && rule.says && rule.closedBy, rule.id);
    assert.ok(rule.find || rule.findProject, rule.id);
    assert.ok(!ids.has(rule.id), `${rule.id} once`);
    ids.add(rule.id);
  }
});
