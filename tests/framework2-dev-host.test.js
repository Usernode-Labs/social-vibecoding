'use strict';

// The new framework's local loop, without a database (app framework v2,
// step 2, B13): the dev host's copy of the table service writes the SQL the
// Rust one writes (runtime/wasm/tables/src/sql.rs's own golden cases), its
// function checks answer as the runner's (runtime/wasm/runner/src/
// functions.rs), and the persona, live, project, starter, SDK-in-Node and
// CLI pieces each do their one job. tests/framework2-conformance.test.js
// runs the whole loop against PostgreSQL.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const T = require('../src/framework2/dev-host/tables');
const { mayCall, checkInput } = require('../src/framework2/dev-host/functions');
const P = require('../src/framework2/dev-host/persona');
const { Live } = require('../src/framework2/dev-host/live');
const { readProject } = require('../src/framework2/dev-host/project');
const { databaseName } = require('../src/framework2/dev-host/database');
const { homeroomFor } = require('../src/framework2/dev-host/node-sdk');
const { opKey, personSettings } = require('../src/framework2/dev-host/data');
const starter = require('../src/framework2/starter');
const { checkDeclarations, normalizeDeclarations } = require('../src/framework2/declarations');
const { buildFrontend } = require('../src/framework2/frontend-build');
const { main } = require('../src/cli/main');

// runtime/wasm/tables/src/decl.rs's SAMPLE, as dapp.json would say it.
const SAMPLE = normalizeDeclarations({
  tables: {
    lists: { read: 'members', write: 'members', onOwnerDeleted: 'keep', columns: { name: { type: 'text', required: true, maxLength: 80, sort: 'natural' } } },
    items: {
      read: 'members', write: 'members',
      columns: {
        list: { type: 'ref', to: 'lists', required: true, onDelete: 'cascade' },
        title: { type: 'text', required: true },
        done: { type: 'bool', default: false },
        due: { type: 'timestamp' },
        day: { type: 'date' },
        rank: { type: 'number', min: 0, max: 100 },
        size: { type: 'int', oneOf: [1, 2, 3] },
        meta: { type: 'json' },
        tz: { type: 'zone' },
        who: { type: 'user' },
      },
      index: [['list', 'created_at']],
      unique: [['list', 'title']],
    },
    notes: { read: 'owner', write: 'owner', columns: { body: { type: 'text' } } },
    secrets: { read: 'none', write: 'none', columns: {} },
  },
  functions: { claimSpot: { input: {} } },
});
const ALL = '"id", "owner_id", "created_at", "updated_at", "day", "done", "due", "list", "meta", "rank", "size", "title", "tz", "who"';
const tables = T.readTables(SAMPLE);
const items = tables.get('items');
const NO_BODY = Buffer.alloc(0);
const lq = (q) => T.parse('GET', items, 'table', q, NO_BODY).q;
const listSql = (q, user = 42) => T.listSql(items, lq(q), user);
const after = (order, vals) => {
  const o = lq(`order=${order}`).order;
  const c = T.encodeCursor('items', o, vals, 41);
  return listSql(`order=${order}&cursor=${c}&limit=10`);
};

test('the table API writes the SQL the table service writes', () => {
  assert.deepEqual(items.columns.map((c) => c.name).join(', '), ALL.replace(/"/g, ''));
  assert.equal(listSql('').sql, `SELECT ${ALL} FROM public."items" ORDER BY "id" LIMIT 51`);
  assert.equal(listSql('limit=200').sql, `SELECT ${ALL} FROM public."items" ORDER BY "id" LIMIT 201`);
  const several = T.listSql(items, lq('where=done.eq.false&where=list.eq.12&mine=1'), null);
  assert.equal(several.sql, `SELECT ${ALL} FROM public."items" WHERE "done" = $1::boolean AND "list" = $2::bigint AND "owner_id" = $3::bigint ORDER BY "id" LIMIT 51`);
  assert.deepEqual(several.params, ['false', '12', null]);
  assert.equal(listSql('order=-id').sql, `SELECT ${ALL} FROM public."items" ORDER BY "id" DESC LIMIT 51`);
  assert.equal(listSql('order=title').sql, `SELECT ${ALL} FROM public."items" ORDER BY "title", "id" LIMIT 51`);
  assert.equal(listSql('order=-due,title').sql, `SELECT ${ALL}, "due"::text AS "_k0" FROM public."items" ORDER BY "due" DESC, "title", "id" LIMIT 51`);
  assert.equal(listSql('select=title').sql, 'SELECT "id", "title" FROM public."items" ORDER BY "id" LIMIT 51');
  assert.equal(after('id', []).sql, `SELECT ${ALL} FROM public."items" WHERE "id" > $1::bigint ORDER BY "id" LIMIT 11`);
  assert.equal(after('title', ['Milk']).sql,
    `SELECT ${ALL} FROM public."items" WHERE "title" >= $1::text AND ("title" > $1::text OR ("title" = $1::text AND "id" > $2::bigint)) ORDER BY "title", "id" LIMIT 11`);
  const page = (w) => `(SELECT ${ALL} FROM public."items" WHERE ${w} ORDER BY "rank", "id" LIMIT 11)`;
  const rank = after('rank', [2.5]);
  assert.equal(rank.sql, `SELECT * FROM (${page('"rank" >= $1::double precision AND ("rank" > $1::double precision OR ("rank" = $1::double precision AND "id" > $2::bigint))')} UNION ALL ${page('"rank" IS NULL')}) AS "r" ORDER BY "rank", "id" LIMIT 11`);
  assert.deepEqual(rank.params, ['2.5', '41']);
  assert.equal(after('rank', [null]).sql, `SELECT ${ALL} FROM public."items" WHERE "rank" IS NULL AND "id" > $1::bigint ORDER BY "rank", "id" LIMIT 11`);
  const create = (b) => T.parse('POST', items, 'table', '', Buffer.from(b)).rows;
  const one = T.insertSql(items, create('{"list": 3, "title": "Milk"}'));
  assert.equal(one.sql, `INSERT INTO public."items" ("list", "title") VALUES ($1::bigint, $2::text) RETURNING ${ALL}`);
  assert.deepEqual(one.params, ['3', 'Milk']);
  const two = T.insertSql(items, create('[{"list": 3, "title": "a", "due": null}, {"list": 3, "title": "b", "rank": 2}]'));
  assert.equal(two.sql, `INSERT INTO public."items" ("due", "list", "rank", "title") VALUES ($1::timestamptz, $2::bigint, DEFAULT, $3::text), (DEFAULT, $4::bigint, $5::double precision, $6::text) RETURNING ${ALL}`);
  assert.deepEqual(two.params, [null, '3', 'a', '3', '2', 'b']);
  assert.equal(T.deleteSql(items, 9).sql, 'DELETE FROM public."items" WHERE "id" = $1::bigint RETURNING "id"');
  assert.equal(T.existsSql(items, 7).sql, 'SELECT EXISTS (SELECT 1 FROM public."items" WHERE "id" = $1::bigint) AS "e"');
});

test('the table API refuses what the table service refuses, with the same codes', () => {
  const bad = (fn, field) => assert.throws(fn, (e) => e instanceof T.ApiError && e.status === 400 && (field === undefined || e.field === field));
  bad(() => T.parse('POST', items, 'table', '', Buffer.from('{"list": 3, "title": "a", "owner_id": 1}')), 'owner_id');
  bad(() => T.parse('POST', items, 'table', '', Buffer.from('{"list": 3, "title": "a", "size": 4}')), 'size');
  bad(() => T.parse('POST', items, 'table', '', Buffer.from('{"list": 3}')), 'title');
  bad(() => T.parse('GET', items, 'table', 'where=rank.eq.0x10', NO_BODY));
  bad(() => T.parse('GET', items, 'table', 'limit=201', NO_BODY));
  bad(() => T.parse('GET', items, 'table', 'nope=1', NO_BODY), 'nope');
  const may = (t, method, role) => {
    try { T.may(tables.get(t), { kind: method === 'POST' ? 'create' : 'list' }, role); return null; } catch (e) { return `${e.status} ${e.code}`; }
  };
  assert.equal(may('items', 'POST', 'guest'), '401 account_required');
  assert.equal(may('items', 'POST', 'signed_in'), '403 join_required');
  assert.equal(may('items', 'POST', 'member'), null);
  assert.equal(may('secrets', 'GET', 'admin'), '403 forbidden');
  assert.equal(may('secrets', 'POST', 'admin'), '403 forbidden');
});

test('a function\'s caller and input are checked as the runner checks them', () => {
  const code = (fn) => { try { fn(); return null; } catch (e) { return `${e.status} ${e.code}${e.field ? ` ${e.field}` : ''}`; } };
  assert.equal(code(() => mayCall('members', 'guest')), '401 account_required');
  assert.equal(code(() => mayCall('members', 'signed_in')), '403 join_required');
  assert.equal(code(() => mayCall('admin', 'member')), '403 forbidden');
  assert.equal(code(() => mayCall('admin', 'admin')), null);
  const fn = { call: 'members', input: { n: { type: 'int', required: true }, s: { type: 'text', required: false, maxLength: 3 }, z: { type: 'zone', required: false } } };
  assert.deepEqual(checkInput(fn, Buffer.from('{"n": 2, "s": "abc"}')), { n: 2, s: 'abc' });
  assert.equal(code(() => checkInput(fn, Buffer.from('{}'))), '400 bad_request n');
  assert.equal(code(() => checkInput(fn, Buffer.from('{"n": 1.5}'))), '400 bad_request n');
  assert.equal(code(() => checkInput(fn, Buffer.from('{"n": 1, "s": "abcd"}'))), '400 bad_request s');
  assert.equal(code(() => checkInput(fn, Buffer.from('{"n": 1, "x": 1}'))), '400 bad_request x');
  assert.equal(code(() => checkInput(fn, Buffer.from('[]'))), '400 bad_request');
  assert.equal(code(() => checkInput(fn, Buffer.from('{'))), '400 bad_request');
  assert.deepEqual(checkInput({ input: {} }, Buffer.from('  ')), {}, 'an empty body is no parameters');
});

test('the data service\'s keys and settings are the ones dsvc uses', () => {
  assert.equal(opKey(7, 'op'), require('node:crypto').createHash('sha256').update('7:op').digest('hex'));
  assert.equal(opKey(null, 'op'), require('node:crypto').createHash('sha256').update(':op').digest('hex'));
  assert.equal(personSettings('app_x', { id: 7, role: 'member' }),
    'SET LOCAL homeroom."user" = \'7\'; SET LOCAL homeroom.role = \'member\'; SET LOCAL ROLE "app_x_tbl"');
  assert.equal(personSettings('app_x', { id: null, role: 'guest' }),
    'SET LOCAL homeroom."user" = \'\'; SET LOCAL homeroom.role = \'guest\'; SET LOCAL ROLE "app_x_tbl"');
});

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

test('live: a change is told at once, then at most every 100 ms', async () => {
  const live = new Live({ every: 50, heartbeat: 60000 });
  const writes = [];
  const fake = () => {
    const ev = new Map();
    return {
      req: { on: (n, f) => ev.set(`req:${n}`, f) },
      res: { writeHead() {}, write: (s) => writes.push(s), end() {}, on: (n, f) => ev.set(`res:${n}`, f) },
    };
  };
  const a = fake();
  live.open(a.req, a.res);
  assert.equal(writes[0], 'retry: 3000\n\n');
  live.signal();
  live.signal();
  live.signal();
  assert.equal(writes.filter((w) => w.startsWith('event: change')).length, 1, 'the first at once');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(writes.filter((w) => w.startsWith('event: change')).length, 2, 'the rest as one');
  live.close();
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
  assert.equal(project.usesIntl, false, 'the starter\'s functions run without Intl');
  assert.deepEqual([...project.functions.keys()], ['stats']);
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
  w('functions/go.js', "import pg from 'pg';\n// formats with toLocaleString\nexport default async (i, { db }) => {\n  await db.query('INSERT INTO a (n) VALUES (1)');\n  await db.query(`UPDATE a SET n = 2`);\n  await db.tx(async (tx) => { await tx.query('DELETE FROM a'); await tx.query('DELETE FROM a'); });\n};\n");
  w('functions/extra.js', 'export default async () => 1;');
  w('functions/_lib/util.js', "import { randomUUID } from 'node:crypto';\nimport state from 'homeroom/state';\nimport left from 'left-pad';\nexport const x = 1;");
  w('functions/Bad-name.js', '');
  w('functions/x.ts', '');
  w('public/index.html', '<!DOCTYPE html><title>x</title>');
  w('migrations/001-fill.sql', 'UPDATE a SET n = 1;');
  w('node_modules/x/index.js', '');
  const p = readProject(dir);
  const has = (re) => assert.ok(p.problems.some((x) => re.test(x)), `${re} in ${JSON.stringify(p.problems)}`);
  has(/^server\.js is not used here/);
  has(/^functions\/go\.js imports pg: a function uses ctx\.db/);
  has(/^functions\/_lib\/util\.js imports node:crypto: a function uses ctx\.db, its own files and homeroom\/state, never Node's modules/);
  has(/^functions\/_lib\/util\.js imports left-pad: a function imports only its own files, JSON and homeroom\/state; no npm package is installed\. Copy a pure-JavaScript package into functions\/_lib\/, with its licence/);
  has(/^functions\/extra\.js has no declaration in dapp\.json's functions$/);
  has(/^dapp\.json declares the function gone, which has no file functions\/gone\.js$/);
  has(/^functions\/Bad-name\.js is not a function's file/);
  has(/^functions\/x\.ts: a function is a \.js file$/);
  assert.deepEqual(p.warnings, ['functions/go.js: 2 writes outside db.tx (lines 4, 5): each commits on its own, so a failure or a race between them leaves half the change. Put writes that belong together in one db.tx.']);
  assert.equal(p.usesIntl, true, 'a word in a comment counts, as in the runner');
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

test('a function imports its own files, JSON and homeroom/state, and nothing else', () => {
  const { refusedImport } = require('../src/framework2/dev-host/imports');
  for (const ok of ['./_lib/x.js', '../data.json', './_lib/left-pad/index.js', 'homeroom/state']) {
    assert.equal(refusedImport('functions/a.js', ok), null, ok);
  }
  for (const node of ['crypto', 'node:crypto', 'path', 'util', 'fs', 'node:http', 'child_process']) {
    assert.match(refusedImport('functions/a.js', node), /^functions\/a\.js imports .+: a function uses ctx\.db, its own files and homeroom\/state, never Node's modules/, node);
  }
  for (const server of ['express', 'pg', 'jsonwebtoken', 'node-fetch', 'uuid']) {
    assert.match(refusedImport('functions/a.js', server), /never the old server's modules/, server);
  }
  for (const pkg of ['left-pad', 'date-fns/addDays', '@scope/pkg']) {
    assert.match(refusedImport('functions/a.js', pkg), /no npm package is installed\. Copy a pure-JavaScript package into functions\/_lib\//, pkg);
  }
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
