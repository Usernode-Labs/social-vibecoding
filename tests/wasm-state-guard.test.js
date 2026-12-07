// The code check of state kept in memory between requests
// (src/services/wasm-state-guard.js): what an app's server code keeps in a
// module variable from one request to the next, which on Wasm each warm copy
// keeps apart. Each rule with what it must catch and what it must leave
// alone, the files it reads, its words, and that every app template passes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../src/services/wasm-state-guard');
const appTemplates = require('../src/services/app-templates');
const { getTemplateFiles } = require('../src/services/template');

// The names readFile lists for `src`, each with the lines it is written on.
function found(src) {
  return guard.readFile(src).map((v) => `${v.global ? 'global ' : ''}${v.name}@${v.writes.map((w) => w.line).join(',')}`);
}

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-state-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

test('a cache a request fills and another clears is listed: the notes-9206f8 bug, a `let` no search for `new Map` finds', () => {
  assert.deepEqual(found([
    "let cache = null; const express = require('express'); const app = express();",
    'app.get(\'/api/n\', async (req, res) => { if (!cache) cache = await load(); res.json(cache); });',
    "app.post('/api/n', async (req, res) => { cache = null; res.json({}); });",
  ].join('\n')), ['cache@2,3']);
});

test('a Map changed by a function a route calls is listed, with each write and how', () => {
  const [v] = guard.readFile([
    'const cache = new Map();',
    'async function members(req) {',
    '  cache.set(req.user.id, { at: 1 });',
    '  if (cache.size > 5) cache.clear();',
    '  delete cache.legacy;',
    '}',
    "app.get('/m', members);",
  ].join('\n'));
  assert.equal(v.name, 'cache');
  assert.equal(v.line, 1);
  assert.deepEqual(v.writes, [{ line: 3, how: 'set()' }, { line: 4, how: 'clear()' }, { line: 5, how: 'changed' }]);
});

test('every kind of write counts: assignment under it, update, array methods, Object.assign', () => {
  assert.deepEqual(found([
    'const counts = {}; let n = 0; const list = []; const opts = {}; const r = {};',
    "app.get('/a', (req, res) => {",
    '  counts[req.query.k] = 1;',
    '  n++;',
    '  list.push(1);',
    '  Object.assign(opts, req.body);',
    '  Reflect.set(r, "k", 1);',
    '});',
  ].join('\n')), ['counts@3', 'n@4', 'list@5', 'opts@6', 'r@7']);
});

test('code that runs once at start-up writes freely: top level, IIFE, array callbacks, then, listen, a start-up function', () => {
  assert.deepEqual(found([
    'const byId = new Map(); const LIST = [1, 2];',
    'LIST.forEach((x) => byId.set(x, x));',
    'let ready = false; let cfg; const rows = [];',
    'async function init() { cfg = await readCfg(); rows.push(...cfg.rows); }',
    'init().then(() => { ready = true; });',
    '(async () => { cfg = 2; })();',
    'new Promise((resolve) => { cfg = 3; resolve(); });',
    'app.listen(3000, () => { ready = true; });',
    "app.get('/x', (req, res) => res.json([...byId.values()].sort()));",
  ].join('\n')), []);
});

test('a later read that sorts a copy, or a route registered with delete, is no write', () => {
  assert.deepEqual(found([
    'const LIST = [3, 1];',
    "app.get('/x', (req, res) => res.json(LIST.slice().sort()));",
    "router.delete('/a', (req, res) => res.end());",
  ].join('\n')), []);
});

test('a client made on first use passes; a container made on first use does not', () => {
  assert.deepEqual(found([
    'let pool; let mod; let seen;',
    'function getPool() { if (!pool) pool = new Pool(); return pool; }',
    "async function lib() { mod = mod || await import('./x.js'); return mod; }",
    "app.get('/x', async (req, res) => { getPool(); await lib(); if (!seen) seen = new Map(); res.end(); });",
  ].join('\n')), ['seen@4']);
});

test('a value worked out once by a function with no parameters that reads it passes; a timestamp a route sets does not', () => {
  assert.deepEqual(found([
    'let crowd = null; let lastSeen = 0; let v; let last = null;',
    'function demoCrowd() { if (crowd) return crowd; crowd = { a: 1 }; return crowd; }',
    'function touch() { lastSeen = Date.now(); }',
    'const get = () => v ?? (v = make());',
    'function remember(x) { if (last) return last; last = x; }',
    "app.get('/d', (req, res) => { touch(); remember(req.query.v); res.json([demoCrowd(), get()]); });",
  ].join('\n')), ['lastSeen@3', 'last@5']);
  // An async one may run twice at once, so it is a cache like any other.
  assert.deepEqual(found([
    'let rows = null;',
    'async function load() { if (rows) return rows; rows = await q(); return rows; }',
    "app.get('/r', async (req, res) => res.json(await load()));",
  ].join('\n')), ['rows@2']);
});

test('a variable marked as one copy\'s, on its line or the line above, passes; the mark needs a reason', () => {
  assert.deepEqual(found([
    '// homeroom: per instance, the streams this process holds open',
    'const listeners = new Set();',
    'const sockets = {}; // homeroom: per-instance: open sockets',
    '// homeroom: per instance',
    'const other = new Set();',
    "app.get('/s', (req, res) => { listeners.add(res); sockets[req.id] = res; other.add(res); });",
  ].join('\n')), ['other@6']);
});

test('a signal handler and the shutdown function it calls run when the process ends, and are not read', () => {
  assert.deepEqual(found([
    'let shuttingDown = false; let server;',
    'async function shutdown(signal) { shuttingDown = true; server.close(); }',
    "process.on('SIGTERM', () => shutdown('SIGTERM'));",
    "process.once('SIGINT', shutdown);",
    "process.on('exit', () => { server = null; });",
    "app.get('/h', (req, res) => res.json({ ok: !shuttingDown }));",
  ].join('\n')), []);
});

test('globals count: global, globalThis and a name never declared', () => {
  assert.deepEqual(found([
    "app.get('/g', (req, res) => {",
    '  global.hits = (global.hits || 0) + 1;',
    '  counter = 1;',
    '  globalThis.x.push(1);',
    '});',
  ].join('\n')), ['global global@2', 'global counter@3', 'global globalThis@4']);
});

test('a name declared inside the request (shadowing, a parameter) is the request\'s own', () => {
  assert.deepEqual(found([
    'const cache = new Map();',
    "app.get('/x', (req, res) => { const cache = new Map(); cache.set(1, 2); function f(cache) { cache.push(1); } f([]); });",
  ].join('\n')), []);
});

test('state a start-up factory closes over is listed when its handler writes it', () => {
  assert.deepEqual(found([
    'function mk() { const m = new Map(); return (req, res) => { m.set(1, 1); res.end(); }; }',
    "const h = mk(); app.get('/x', h);",
  ].join('\n')), ['m@1']);
});

test('an exported function runs in a request; an ES module and a script that is no module both parse', () => {
  assert.deepEqual(found([
    "import express from 'express';",
    'let count = 0;',
    'export function bump() { count++; }',
  ].join('\n')), ['count@3']);
  // `with` is no module syntax: the script reading takes over.
  assert.deepEqual(found([
    'var hits = 0;',
    'with (Math) { hits = max(1, 2); }',
    "app.get('/h', function (req, res) { hits++; res.end(); });",
  ].join('\n')), ['hits@3']);
});

test('scan reads the server entry and what it requires, skips live-updates.js and public/, and names a file it cannot parse', () => {
  const dir = project({
    'package.json': JSON.stringify({ main: 'server.js' }),
    'server.js': "require('./api'); require('./live-updates'); require('./broken');\nconst express = require('express');",
    'api.js': "const seen = new Set();\nmodule.exports = (app) => app.get('/x', (req, res) => { seen.add(req.ip); res.end(); });",
    'live-updates.js': "const clients = new Set();\nmodule.exports = (req, res) => { clients.add(res); };",
    'broken.js': 'const = ;',
    'public/app.js': "let n = 0; document.onclick = () => { n++; };",
  });
  try {
    const { found: f, unread } = guard.scan(dir);
    assert.deepEqual(f.map((v) => `${v.file}:${v.name}`), ['api.js:seen']);
    assert.deepEqual(unread.map((u) => u.file), ['broken.js']);
    const why = guard.verdict(dir);
    assert.match(why, /^Its server code keeps values in memory between requests, which on Wasm each warm copy keeps apart: `seen` \(api\.js:1\), changed by add\(\) at api\.js:2\. /);
    assert.match(why, /"\/\/ homeroom: per instance, <why>"\.$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the words name four places at most, then how many more, and stay under the cap', () => {
  const v = (i) => ({ file: 'server.js', name: `cache${i}`, line: i, global: false, writes: [{ line: 100 + i, how: 'set()' }, { line: 200 + i, how: 'assigned' }] });
  const why = guard.describe({ found: [1, 2, 3, 4, 5, 6].map(v) });
  assert.match(why, /`cache1` \(server\.js:1\), changed by set\(\) at server\.js:101 and 1 more; /);
  assert.match(why, /`cache4`/);
  assert.doesNotMatch(why, /`cache5`/);
  assert.match(why, /; and 2 more\. /);
  assert.ok(why.length <= 590);
  assert.equal(guard.describe({ found: [] }), null);
  assert.doesNotMatch(why, /—/, 'no em dash in copy');
});

test('every app template\'s generated server code keeps nothing between requests', () => {
  for (const t of appTemplates.TEMPLATES) {
    const files = getTemplateFiles('Demo', 'demo-1a2b3c', 'postgres://x/y', null, { template: t.id });
    const dir = project(Object.fromEntries(files.map((f) => [f.path, f.content])));
    try {
      const { found: f, unread } = guard.scan(dir);
      assert.deepEqual(f.map((v) => `${v.file}:${v.line} ${v.name}`), [], `${t.id} keeps nothing between requests`);
      assert.deepEqual(unread, [], `${t.id} is read whole`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
