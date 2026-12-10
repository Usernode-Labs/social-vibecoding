'use strict';

// Unit coverage for the dev host and CLI. The PostgreSQL conformance suite
// exercises the Rust services, live updates and hot reload together.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const P = require('../src/framework2/dev-host/persona');
const { readProject } = require('../src/framework2/dev-host/project');
const { databaseName } = require('../src/framework2/dev-host/database');
const { homeroomFor } = require('../src/framework2/dev-host/node-sdk');
const starter = require('../src/framework2/starter');
const { checkDeclarations } = require('../src/framework2/declarations');
const { buildFrontend } = require('../src/framework2/frontend-build');
const { main } = require('../src/cli/main');

test('who is asking: a name, a role, the same id every run', () => {
  const ana = P.persona('ana', 'member');
  assert.equal(ana.id, P.userId('ana'));
  assert.ok(Number.isSafeInteger(ana.id) && ana.id > 0);
  assert.notEqual(P.userId('ana'), P.userId('ben'));
  assert.deepEqual(P.persona('x', 'guest'), { id: null, username: null, role: 'guest' });
  assert.deepEqual(P.fromRequest({ headers: { 'x-homeroom-dev-as': 'ben', 'x-homeroom-dev-role': 'admin' } }), { id: P.userId('ben'), username: 'ben', role: 'admin' });
  const cookie = P.cookieFromQuery(new URLSearchParams('as=ana&role=signed_in'));
  assert.match(cookie, /^homeroom_dev_as=ana%3Asigned_in; Path=\//);
  assert.deepEqual(P.fromRequest({ headers: { cookie: cookie.split(';')[0] } }), { id: P.userId('ana'), username: 'ana', role: 'signed_in' });
  assert.deepEqual(P.fromRequest({ headers: {} }), { id: P.userId('dev'), username: 'dev', role: 'member' });
  assert.equal(P.cookieFromQuery(new URLSearchParams('x=1')), null);
  assert.throws(() => P.cookieFromQuery(new URLSearchParams('role=owner')), /role is one of/);
});

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the starter is a project the platform builds', async (t) => {
  const files = starter.starterFiles();
  const paths = files.map((f) => f.path);
  for (const p of ['dapp.json', 'public/index.html', 'public/app.js', 'functions/stats.js', 'tests/notes.test.js', 'README.md', 'tailwind.config.js', 'styles/tailwind-input.css', '.gitignore']) {
    assert.ok(paths.includes(p), p);
  }
  assert.ok(!paths.some((p) => p === 'server.js' || p === 'package.json' || p === 'Dockerfile'), 'no server');
  const manifest = JSON.parse(files.find((f) => f.path === 'dapp.json').content);
  const got = checkDeclarations(manifest);
  assert.ok(got.ok, JSON.stringify(got.errors));
  const dir = tmpdir(t);
  starter.writeStarter(path.join(dir, 'app'));
  const project = readProject(path.join(dir, 'app'));
  assert.deepEqual(project.problems, []);
  const built = await buildFrontend(project.frontend, { appName: 'Notes', apiVersion: 1 });
  const page = built.files.find((f) => f.path === 'index.html').bytes.toString('utf8');
  assert.match(page, /<meta name="usernode-api-version" content="1">/);
  assert.match(page, /<title>Notes<\/title>/);
  assert.ok(built.files.some((f) => /^tailwind\.[0-9a-f]+\.css$/.test(f.path)));
  const src = files.find((f) => f.path === 'public/app.js').content;
  assert.doesNotMatch(src, /\.sort\(|localeCompare/, 'the page sorts through the API');
  assert.match(src, /Intl\.DateTimeFormat/, 'dates are formatted in the page');
  assert.throws(() => starter.writeStarter(path.join(dir, 'app')), /not empty/);
});

test('a project is read as the build reads it, its problems worded', (t) => {
  const dir = tmpdir(t);
  const w = (p, s) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), s); };
  w('dapp.json', JSON.stringify({ tables: { a: { preset: 'members', columns: { n: { type: 'int' } } } }, functions: { go: { input: {} }, gone: { input: {} } } }));
  w('server.js', 'require("express")');
  w('functions/go.js', 'export default () => 1;');
  w('public/index.html', '<!DOCTYPE html><title>x</title>');
  w('migrations/001-fill.sql', 'UPDATE a SET n = 1;');
  w('node_modules/x/index.js', '');
  const p = readProject(dir);
  const has = (re) => assert.ok(p.problems.some((x) => re.test(x)), `${re} in ${JSON.stringify(p.problems)}`);
  has(/^server\.js is not used here/);
  assert.equal(p.hasFunctions, true);
  assert.deepEqual(p.migrations.map((m) => m.name), ['001-fill.sql']);
  assert.deepEqual(p.frontend.map((f) => f.path), ['public/index.html']);
  assert.match(databaseName(dir), /^app_dev_fw2_[a-z0-9_]+_[0-9a-f]{6}$/);
});

test('the SDK runs in Node, from the bridge itself, against a base URL', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, as: req.headers['x-homeroom-dev-as'], op: req.headers['x-homeroom-op'], body });
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/_homeroom/v1/me')) return res.end('{"id":1,"username":"ana","role":"member"}');
      if (req.url === '/_homeroom/v1/f/wrapped') return res.end('{"result":5}');
      if (req.url.startsWith('/_homeroom/v1/f/')) { res.statusCode = 409; return res.end('{"error":{"code":"full","message":"Full."}}'); }
      res.statusCode = req.method === 'POST' ? 201 : 200;
      return res.end(req.method === 'GET' ? '{"rows":[{"id":1}],"next":null}' : '{"id":2}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const hr = homeroomFor(`http://127.0.0.1:${server.address().port}`, { headers: { 'x-homeroom-dev-as': 'ana' } });
  assert.deepEqual(await hr.me(), { id: 1, username: 'ana', role: 'member' });
  assert.deepEqual(await hr.table('items').list({ where: { done: false, due: null, list: [1, 2] }, order: '-created_at', limit: 5 }), { rows: [{ id: 1 }], next: null });
  assert.deepEqual(await hr.table('items').create({ title: 'x' }), { id: 2 });
  await assert.rejects(hr.call('claim', { a: 1 }), (e) => e instanceof hr.HomeroomError && e.status === 409 && e.code === 'full');
  assert.deepEqual(await hr.call('wrapped', {}), { result: 5 }, 'call answers the value as the function returned it');
  const list = seen.find((s) => s.url.startsWith('/_homeroom/v1/t/items?'));
  assert.equal(decodeURIComponent(list.url.split('?')[1]), 'where=done.eq.false&where=due.null.true&where=list.in.[1,2]&order=-created_at&limit=5');
  assert.ok(seen.every((s) => s.as === 'ana'), 'every request names the person');
  assert.match(seen.find((s) => s.method === 'POST').op, /^[0-9a-f-]{36}$/, 'a write carries an operation id');
});

test('a live list opened by the SDK in Node ends when the test file does', async (t) => {
  const { closeLive } = require('../src/framework2/dev-host/node-sdk');
  const opened = [];
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/_homeroom/v1/live')) {
      opened.push(req);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('retry: 3000\n\n');
      return undefined;
    }
    res.setHeader('content-type', 'application/json');
    return res.end('{"rows":[],"next":null}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const hr = homeroomFor(`http://127.0.0.1:${server.address().port}`);
  const drawn = new Promise((resolve) => { hr.table('items').live({}, (rows, page) => resolve({ rows, page })); });
  assert.deepEqual(await drawn, { rows: [], page: { rows: [], next: null } });
  while (!opened.length) await new Promise((r) => setTimeout(r, 5));
  const ended = new Promise((resolve) => opened[0].on('close', resolve));
  const unhandled = [];
  const note = (e) => unhandled.push(e);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  closeLive();
  await ended;
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(unhandled, [], 'ending the stream rejects nothing unhandled');
});

function io() {
  let out = '';
  let err = '';
  return { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } }, get out() { return out; }, get err() { return err; } };
}

test('the CLI: app new, app conventions, and the errors before a database is needed', async (t) => {
  const dir = tmpdir(t);
  let o = io();
  assert.equal(await main(['app'], o), 2);
  assert.match(o.err, /social-vibecoding app new <directory>/);
  o = io();
  assert.equal(await main(['app', 'conventions'], o), 0);
  assert.match(o.out, /^# Building an app on Homeroom's new framework/);
  o = io();
  assert.equal(await main(['app', 'conventions', '--list'], o), 0);
  assert.match(o.out, /^essentials {2}\(Essentials\)$/m);
  assert.match(o.out, /^content-rules-what-no-app-may-show /m, 'the general sections that apply are listed too');
  o = io();
  assert.equal(await main(['app', 'conventions', 'data-rules-what-no-app-may-collect-or-load'], o), 0);
  assert.match(o.out, /^## Data rules/);
  o = io();
  assert.equal(await main(['app', 'conventions', 'nope'], o), 1);
  assert.match(o.err, /No section nope/);
  o = io();
  assert.equal(await main(['app', 'new', path.join(dir, 'todo')], o), 0);
  assert.ok(fs.existsSync(path.join(dir, 'todo', 'dapp.json')));
  assert.match(o.out, /social-vibecoding app dev/);
  o = io();
  assert.equal(await main(['app', 'test', path.join(dir, 'nowhere')], o), 1);
  assert.match(o.err, /has no dapp\.json/);
  o = io();
  assert.equal(await main(['app', 'dev', path.join(dir, 'todo'), '--role', 'owner'], o), 1);
  assert.match(o.err, /role is one of/);
  o = io();
  assert.equal(await main(['app', 'dev', path.join(dir, 'todo'), '--postgres', '16'], o), 1);
  assert.match(o.err, /--postgres is 17 or 18/);
  o = io();
  assert.equal(await main(['nope'], o), 2);
  assert.match(o.err, /social-vibecoding app new\|dev\|test\|conventions/);
});
