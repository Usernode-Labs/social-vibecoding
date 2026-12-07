'use strict';
// The end-to-end check, driven by e2e.sh once its containers are up:
//   1. build the grocery-list and sign-up-sheet projects through runner A:
//      the grocery list's stylesheet made by the runner in Wasm, the sign-up
//      sheet's sent beside its source; a stylesheet the runner does not make
//      (none, failed, a config that makes a host call) still gets a module;
//   2. run each one's setup through runner B (which fetches the module by hash);
//   3. walk through each app on its Node twin and its Wasm twin and compare
//      every answer (status, content type, body with times normalised);
//   4. kill runner A right after a write commits, resend with the same
//      operation ID (and x-usernode-resend, with the kill hook again, which
//      must be ignored) on runner B: one row, the stored statements' results;
//   5. race 20 people for the last place on a sign-up sheet: exactly one wins;
//   6. a small project of its own for what the starters do not exercise:
//      overlapping outside calls, timers, crypto, the time limit, the
//      private-address guard; and the grocery list's event stream;
//   7. with WW_TGZ: World Weather, built, set up and walked through the
//      same way, its outside services answered by stand-ins;
//   8. with BENCH=1: time and CPU per request at a fixed rate, Node against
//      the runner (the grocery list's read, World Weather's routes);
//   9. with WARM_A > 0 (warm instances, the runner's default): an app's
//      globals last between its requests and never reach another app or
//      database, an instance is recycled and let go after an error, a busy
//      one is not waited for (WARM_A=0: every request starts from nothing);
//  10. each app database in a process of its own: what its lockdown refuses
//      (opening a file, the runner's memory, a socket, ptrace) kills that
//      process and nothing else, a process that exits costs its app only
//      the requests it had, and an app looping beside a quiet one on one
//      CPU barely slows it (BENCH=1 adds memory and start time per app);
//  11. the two engines: an app whose code names Intl or a toLocale…String
//      method is built against the one with Intl and formats as Node, any
//      other against the one without it, where localeCompare still sorts as
//      Node and a toLocale…String method named while the app runs throws.
//  12. app state between requests (`homeroom/state`, held by the runner):
//      a press then a reload answers the new count whichever warm instance
//      takes it, a resent `incr` counts once, a cached read that raced a
//      write does not keep the old rows, concurrent misses compute once,
//      a `'user'` entry is each person's own (never stored for guests), a
//      value too large to keep is still answered, `del` reaches a cached
//      entry, and a write outside `/api/` clears too.
//  13. runtimes: the runner's wrapper is Javy's byte for byte (base and Intl);
//      runner C (image B, one adapter changed: another runtime id, on
//      production's side with a dead data address) makes runner A's module
//      again (a dotfile it requires kept in usernode.inputs), asking the
//      module endpoint with x-wasm-runtime and never a query; a made module
//      the endpoint keeps is taken after a restart without making it again,
//      a wrong one is refused and the module made on the runner; /_wasm/check
//      answers the module (A) or a made one (C), and 422 for a start that
//      throws, exits or makes no app; a failure is remembered; with
//      RUNNER_OLD, a version 1 module of the runner from before is made
//      again and answers as there;
//  14. the platform's own code against these runners
//      (src/services/wasm-runtime.js): moduleMeta and moduleRuntime read the
//      runner's meta, and checkModule, with production's runner token as the
//      platform derives it, takes runner C's answers (started, inconclusive,
//      refused) as the roll and the switch will.
// Prints a JSON summary and exits non-zero on any failure.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { mintPass, mintToken, passPem } = require('./lib.js');

const env = (k) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
const KEYS = env('KEYS');
const MODULES = env('MODULES');
const RUNNER_A = env('RUNNER_A');
const RUNNER_B = env('RUNNER_B');
const PG_CONTAINER = env('PG_CONTAINER');
const runnerToken = fs.readFileSync(path.join(KEYS, 'runner.token'), 'utf8').trim();
// Runner C's (production's side): the platform's own runner token for production (e2e.sh).
const prodToken = fs.readFileSync(path.join(KEYS, 'runner-prod.token'), 'utf8').trim();

const APPS = {
  // makeCss: the runner makes the stylesheet (none is sent beside the source).
  grocery: { app: 201, ses: 301, db: 'app_grocery_staging_s301_a1b2c3_w', name: 'Grocery Test', slug: 'grocery-test', node: env('NODE_GROCERY'), tgz: env('GROCERY_TGZ'), makeCss: true },
  signup: { app: 202, ses: 302, db: 'app_signup_staging_s302_d4e5f6_w', name: 'Signup Test', slug: 'signup-test', node: env('NODE_SIGNUP'), tgz: env('SIGNUP_TGZ') },
};
if (process.env.WW_TGZ) {
  // World Weather goes to runner A: its outside services are private addresses here.
  APPS.ww = { app: 203, ses: 303, db: 'app_ww_staging_s303_c0ffee_w', name: 'World Weather', slug: 'world-weather', node: env('NODE_WW'), tgz: env('WW_TGZ'), runner: RUNNER_A, makeCss: true };
}
const PEOPLE = { alice: 7, bob: 8, carol: 9 };

const failures = [];
const summary = { builds: {}, setups: {}, walkthroughs: {}, kill: {}, race: {} };
const known = []; // differences from Node that are known and reported, not failures
function check(ok, what, detail) {
  if (!ok) { failures.push(detail === undefined ? what : `${what}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`); console.error('FAIL ' + what); }
  return ok;
}

/** One HTTP request on a fresh connection: { status, headers, body }. */
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sql(db, query) {
  return execFileSync('docker', ['exec', PG_CONTAINER, 'psql', '-U', 'postgres', '-d', db, '-tAc', query], { encoding: 'utf8' }).trim();
}

// ---------------------------------------------------------------- 1 and 2: build, setup

async function build(name) {
  const a = APPS[name];
  const t0 = Date.now();
  // The built stylesheet goes beside the source, first in the body (<tgz>.css),
  // unless the runner is to make it.
  const headers = { authorization: `Bearer ${runnerToken}` };
  let source = fs.readFileSync(a.tgz);
  const send = !a.makeCss && fs.existsSync(a.tgz + '.css');
  if (send) {
    const css = fs.readFileSync(a.tgz + '.css');
    headers['x-wasm-stylesheet-length'] = String(css.length);
    source = Buffer.concat([css, source]);
  }
  const res = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers, body: source });
  const wall = Date.now() - t0;
  const body = res.body;
  if (!check(res.status === 200, `build ${name}`, body.toString().slice(0, 500))) throw new Error('build failed');
  const sha = res.headers['x-module-sha256'];
  check(crypto.createHash('sha256').update(body).digest('hex') === sha, `build ${name}: x-module-sha256 names the bytes`);
  fs.writeFileSync(path.join(MODULES, sha), body);
  a.mod = sha;
  const css = String(res.headers['x-wasm-stylesheet'] || '');
  const want = send ? 'sent' : 'built';
  check(css.split(';')[0] === want, `build ${name}: the stylesheet was ${want}`, css);
  check(res.headers['x-wasm-engine'] === 'base', `build ${name}: built against the engine without Intl`, res.headers['x-wasm-engine']);
  summary.builds[name] = {
    ms: Number(res.headers['x-build-ms']), wall_ms: wall, module_bytes: body.length, bundle_bytes: Number(res.headers['x-bundle-bytes']), files_bytes: Number(res.headers['x-files-bytes']), source_bytes: fs.statSync(a.tgz).size,
    stylesheet: css, stylesheet_ms: res.headers['x-wasm-stylesheet-ms'] ? Number(res.headers['x-wasm-stylesheet-ms']) : undefined,
  };
}

/** A small project's tree as a gzip tar: { path: text }. */
function smallProject(files) {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wasm-e2e-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const tgz = path.join(dir, 'p.tgz');
  execFileSync('tar', ['-C', dir, '-czf', tgz, ...Object.keys(files)]);
  return fs.readFileSync(tgz);
}

async function stylesheetBuilds() {
  // The template's build, and a config: each still gets its module, and the answer says why it has no stylesheet.
  const template = (config, build) => smallProject({
    'package.json': JSON.stringify({ scripts: { build: build || 'npm run build:css', 'build:css': 'tailwindcss -c tailwind.config.js -i styles/tailwind-input.css -o public/tailwind.css --minify' }, devDependencies: { tailwindcss: '3.4.17' } }),
    'server.js': "const express = require('express');\nconst app = express();\napp.use(express.static(__dirname + '/public'));\napp.listen(3000);\n",
    'public/index.html': '<p class="p-4 text-red-500">hi</p>',
    'styles/tailwind-input.css': '@tailwind base;\n@tailwind components;\n@tailwind utilities;\n',
    'tailwind.config.js': config,
  });
  // A host call: what an app's guest writes to ask the runner for something
  // ('C', then its calls), then the read that waits for the answer.
  const hostCall = [
    "const f = Uint8Array.from('C' + JSON.stringify({ calls: [{ k: 'rand', n: 4 }] }), (c) => c.charCodeAt(0));",
    'const n = new Uint8Array(4); new DataView(n.buffer).setUint32(0, f.length, true);',
    'Javy.IO.writeSync(1, n); Javy.IO.writeSync(1, f); Javy.IO.readSync(0, new Uint8Array(64));',
    "module.exports = { content: ['./public/**/*.html'] };",
  ].join('\n');
  const cases = [
    { name: 'made', tgz: template("module.exports = { content: ['./public/**/*.html'] };"), want: 'built', has: null },
    { name: 'not the template\'s build', tgz: template('module.exports = {};', 'node build.js'), want: 'none', has: 'build script' },
    { name: 'a plugin it does not have', tgz: template("module.exports = { content: ['./public/**/*.html'], plugins: [require('@tailwindcss/forms')] };"), want: 'failed', has: '@tailwindcss/forms' },
    { name: 'a config that makes a host call', tgz: template(hostCall), want: 'failed', has: 'host call' },
  ];
  summary.builds.stylesheets = {};
  for (const c of cases) {
    const res = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}` }, body: c.tgz });
    const css = String(res.headers['x-wasm-stylesheet'] || '');
    check(res.status === 200, `stylesheet, ${c.name}: the module is built`, `${res.status} ${res.body.toString().slice(0, 300)}`);
    check(css.split(';')[0] === c.want && (!c.has || css.includes(c.has)), `stylesheet, ${c.name}: ${c.want}${c.has ? ` (${c.has})` : ''}`, css);
    summary.builds.stylesheets[c.name] = css;
  }
  // The runner still serves after the process that made a host call was stopped.
  const again = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}` }, body: cases[0].tgz });
  check(again.status === 200 && String(again.headers['x-wasm-stylesheet']) === 'built', 'stylesheet: made again after a stopped one', String(again.headers['x-wasm-stylesheet']));
}

async function refusedBuild() {
  // A project whose server needs a package nothing covers: 422 with the reason.
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wasm-e2e-'));
  fs.writeFileSync(path.join(dir, 'server.js'), "const express = require('express');\nconst sharp = require('sharp');\nexpress().listen(3000);\n");
  const tgz = path.join(dir, 'p.tgz');
  execFileSync('tar', ['-C', dir, '-czf', tgz, 'server.js']);
  const res = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}` }, body: fs.readFileSync(tgz) });
  const text = res.body.toString();
  check(res.status === 422 && text.includes('sharp'), 'build refuses an uncovered package with 422', `${res.status} ${text}`);
  summary.builds.refused = { status: res.status, reason: JSON.parse(text).error };
  const unauth = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', body: fs.readFileSync(tgz) });
  check(unauth.status === 401, 'build without the runner token is refused', unauth.status);
  // The stylesheet's length: 1 byte to 2 MiB, and a source after it.
  for (const [len, why] of [['0', 'zero'], [String((2 << 20) + 1), 'over 2 MiB'], ['999999', 'longer than the body'], ['x', 'not a number']]) {
    const r = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}`, 'x-wasm-stylesheet-length': len }, body: Buffer.from('body') });
    check(r.status === 422, `build refuses a stylesheet length ${why} with 422`, `${r.status} ${r.body}`);
  }
}

function envFor(a) { return { USERNODE_APP_NAME: a.name, USERNODE_APP_SLUG: a.slug }; }

async function setup(name) {
  const a = APPS[name];
  const pass = mintPass(KEYS, { app: a.app, ses: a.ses, mod: a.mod, db: a.db, scope: 'setup', env: envFor(a) });
  const t0 = Date.now();
  const res = await request(`${RUNNER_B}/_wasm/setup`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}`, 'x-usernode-pass': pass } });
  const out = JSON.parse(res.body.toString());
  check(res.status === 200 && out.ok === true, `setup ${name}`, out);
  summary.setups[name] = { ms: out.ms, wall_ms: Date.now() - t0, statements: out.statements };
  // A request pass is refused for setup, and a setup pass for requests.
  const wrong = await request(`${RUNNER_B}/_wasm/setup`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}`, 'x-usernode-pass': mintPass(KEYS, { app: a.app, ses: a.ses, mod: a.mod, db: a.db }) } });
  check(wrong.status === 502, `setup ${name}: a request pass is refused`, wrong.status);
}

// ---------------------------------------------------------------- 3: walkthroughs

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
function norm(v) {
  if (typeof v === 'string') return ISO.test(v) ? '<time>' : v;
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) o[k] = norm(v[k]); return o; }
  return v;
}

let flip = 0;
/** One request of a walkthrough step to a twin; `vars` fills a body given as a function. */
async function call(twin, a, step, vars) {
  const headers = {};
  const uid = step.user ? (PEOPLE[step.user] || step.userId) : null;
  if (step.user) headers['x-usernode-token'] = mintToken(KEYS, a.app, uid, step.user);
  let p = step.path;
  if (step.queryToken) p += (p.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(mintToken(KEYS, a.app, PEOPLE[step.queryToken], step.queryToken));
  let body;
  if (step.rawBody !== undefined) { headers['content-type'] = 'application/json'; body = step.rawBody; }
  else if (step.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(typeof step.body === 'function' ? step.body(vars || {}) : step.body); }
  let base = a.node;
  if (twin === 'wasm') {
    base = a.runner || (flip++ % 2 ? RUNNER_A : RUNNER_B);
    headers['x-usernode-pass'] = mintPass(KEYS, { app: a.app, ses: a.ses, mod: a.mod, db: a.db, user: uid || (step.queryToken ? PEOPLE[step.queryToken] : null), env: envFor(a) });
    // The gate gives every request that is not a read an operation ID.
    if (step.method && step.method !== 'GET') headers['x-usernode-op'] = crypto.randomUUID();
  }
  const t0 = process.hrtime.bigint();
  const res = await request(base + p, { method: step.method || 'GET', headers, body });
  const buf = res.body;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const type = (res.headers['content-type'] || '').toLowerCase().replace(/\s+/g, '');
  let json = null;
  if (type.startsWith('application/json')) { try { json = JSON.parse(buf.toString()); } catch (_) { /* compared as text */ } }
  const binary = !/^(text\/|application\/(json|javascript|xml))|svg/.test(type);
  let text = json ? null : binary ? 'base64:' + buf.toString('base64') : buf.toString();
  // Express's error page carries the stack: compare its first line.
  if (text && text.includes('<title>Error</title>')) text = text.split('<br>')[0];
  return { status: res.status, type, json, text, ms };
}

async function walk(name, steps) {
  const a = APPS[name];
  const vars = {};
  const out = { steps: steps.length, equal: 0, different: [], ms: { node: [], wasm: [] } };
  for (const s of steps) {
    const step = Object.assign({}, s, { path: s.path.replace(/\{(\w+)\}/g, (_, k) => vars[k]) });
    const n = await call('node', a, step, vars);
    const w = await call('wasm', a, step, vars);
    out.ms.node.push(n.ms); out.ms.wasm.push(w.ms);
    // `loose`: an engine's own error wording (V8's and QuickJS's JSON.parse messages differ).
    const sameBody = s.loose ? true : n.json ? JSON.stringify(norm(n.json)) === JSON.stringify(norm(w.json)) : n.text === w.text;
    const same = n.status === w.status && n.type === w.type && sameBody;
    const order = !same && s.order && n.status === w.status && n.json && w.json ? orderOnly(s.order(n.json), s.order(w.json)) : null;
    if (same) out.equal++;
    else if (order) { out.known = (out.known || 0) + 1; known.push(Object.assign({ app: name, step: s.name, kind: 'same entries, another order (localeCompare without Intl)' }, order)); }
    else out.different.push({ step: s.name, node: { status: n.status, type: n.type, body: (n.json ? JSON.stringify(n.json) : n.text).slice(0, 400) }, wasm: { status: w.status, type: w.type, body: (w.json ? JSON.stringify(w.json) : w.text || '').slice(0, 400) } });
    if (s.expect !== undefined) check(n.status === s.expect, `${name}: ${s.name} answers ${s.expect} on Node`, n.status);
    if (s.save) Object.assign(vars, s.save(n.json));
  }
  const med = (xs) => { const v = xs.slice().sort((p, q) => p - q); return Math.round(v[Math.floor(v.length / 2)] * 10) / 10; };
  summary.walkthroughs[name] = { steps: out.steps, equal: out.equal, known_differences: out.known || 0, different: out.different, median_ms: { node: med(out.ms.node), wasm: med(out.ms.wasm) } };
  check(out.different.length === 0, `${name}: every answer is the same on both twins`, out.different);
}

/** Two lists with the same entries in another order: what moved, or null. */
function orderOnly(nodeList, wasmList) {
  const key = (x) => JSON.stringify(norm(x));
  if (!Array.isArray(nodeList) || !Array.isArray(wasmList) || nodeList.length !== wasmList.length) return null;
  if (nodeList.map(key).sort().join('\n') !== wasmList.map(key).sort().join('\n')) return null;
  const name = (x) => (x && x.name) || key(x);
  const moved = nodeList.map((x, i) => ({ name: name(x), node: i, wasm: wasmList.findIndex((y) => key(y) === key(x)) })).filter((m) => m.node !== m.wasm);
  return { moved: moved.length, examples: moved.slice(0, 6) };
}

const FUTURE = '2027-06-01T10:00:00.000Z';
const groceryWalk = [
  { name: 'the page', path: '/', user: 'alice', expect: 200 },
  { name: 'a static script', path: '/app.js', user: 'alice', expect: 200 },
  { name: 'the stylesheet', path: '/tailwind.css', expect: 200 },
  { name: 'health', path: '/health', expect: 200 },
  { name: 'the list, first look (examples offered)', path: '/api/list', user: 'alice', expect: 200 },
  { name: 'add an item', method: 'POST', path: '/api/items', user: 'alice', body: { text: 'Apples' }, expect: 200, save: (j) => ({ apples: j.item.id }) },
  { name: 'add with a client op id', method: 'POST', path: '/api/items', user: 'alice', body: { text: 'Oat milk', client_op_id: 'op-oat-1' }, expect: 200 },
  { name: 'add again with the same client op id', method: 'POST', path: '/api/items', user: 'alice', body: { text: 'Oat milk', client_op_id: 'op-oat-1' }, expect: 200 },
  { name: 'add an empty item', method: 'POST', path: '/api/items', user: 'alice', body: { text: '  ' }, expect: 400 },
  { name: 'add a category', method: 'POST', path: '/api/categories', user: 'bob', body: { name: 'Fruit' }, expect: 200, save: (j) => ({ fruit: j.category.id }) },
  { name: 'add into the category', method: 'POST', path: '/api/categories/{fruit}/items', user: 'bob', body: { text: 'Pears' }, expect: 200, save: (j) => ({ pears: j.item.id }) },
  { name: 'tick an item', method: 'PATCH', path: '/api/items/{apples}', user: 'bob', body: { checked: true }, expect: 200 },
  { name: 'move an item', method: 'PATCH', path: '/api/items/{apples}', user: 'bob', body: (v) => ({ category_id: v.fruit }), expect: 200 },
  { name: 'switch due dates on', method: 'PATCH', path: '/api/list', user: 'alice', body: { due_dates_enabled: true }, expect: 200 },
  { name: 'set a due date', method: 'PATCH', path: '/api/items/{pears}', user: 'alice', body: { due_date: '2027-01-02', due_time: '09:30' }, expect: 200 },
  { name: 'delete an item', method: 'DELETE', path: '/api/items/{pears}', user: 'alice', expect: 200 },
  { name: 'delete it again', method: 'DELETE', path: '/api/items/{pears}', user: 'alice', expect: 404 },
  { name: 'the list as someone else', path: '/api/list', user: 'bob', expect: 200 },
  { name: 'the list signed out', path: '/api/list', expect: 401 },
  { name: 'a write signed out', method: 'POST', path: '/api/items', body: { text: 'x' }, expect: 401 },
  { name: 'a deep link', path: '/some/screen?x=1', user: 'alice', expect: 200 },
  { name: 'a deep link signed out', path: '/some/screen', expect: 401 },
  { name: 'favicon', path: '/favicon.ico', expect: 204 },
  { name: 'an unknown API path', path: '/api/nope', user: 'alice', expect: 200 },
  { name: 'bad JSON (error page; wording is the engine\'s)', method: 'POST', path: '/api/items', user: 'alice', rawBody: '{', expect: 400, loose: true },
  { name: 'the page as an iframe loads it (?token=)', path: '/?view=1', queryToken: 'alice', expect: 200 },
];
const signupWalk = [
  { name: 'the page', path: '/', user: 'alice', expect: 200 },
  { name: 'the events, none yet', path: '/api/events', user: 'alice', expect: 200 },
  { name: 'make an event', method: 'POST', path: '/api/events', user: 'alice', body: { name: 'Park cleanup', startsAt: FUTURE, place: 'The park' }, expect: 201, save: (j) => ({ ev: j.id }) },
  { name: 'an event in the past', method: 'POST', path: '/api/events', user: 'alice', body: { name: 'Old', startsAt: '2020-01-01T10:00:00.000Z' }, expect: 400 },
  { name: 'add a slot of two', method: 'POST', path: '/api/events/{ev}/slots', user: 'alice', body: { name: 'Morning shift', size: 2 }, expect: 201, save: (j) => ({ slot: j.id }) },
  { name: 'a slot too big', method: 'POST', path: '/api/events/{ev}/slots', user: 'alice', body: { name: 'Huge', size: 500 }, expect: 400 },
  { name: 'alice signs up', method: 'PUT', path: '/api/slots/{slot}/signup', user: 'alice', expect: 201 },
  { name: 'alice signs up again', method: 'PUT', path: '/api/slots/{slot}/signup', user: 'alice', expect: 200 },
  { name: 'bob signs up (the slot is full)', method: 'PUT', path: '/api/slots/{slot}/signup', user: 'bob', expect: 201 },
  { name: 'carol finds it full', method: 'PUT', path: '/api/slots/{slot}/signup', user: 'carol', expect: 409 },
  { name: 'alice cancels', method: 'DELETE', path: '/api/slots/{slot}/signup', user: 'alice', expect: 200 },
  { name: 'carol takes the place', method: 'PUT', path: '/api/slots/{slot}/signup', user: 'carol', expect: 201 },
  { name: 'the sheet as bob', path: '/api/events', user: 'bob', expect: 200 },
  { name: 'bob cannot delete alice\'s event', method: 'DELETE', path: '/api/events/{ev}', user: 'bob', expect: 403 },
  { name: 'a slot that is not there', method: 'PUT', path: '/api/slots/999999/signup', user: 'bob', expect: 404 },
  { name: 'the sheet signed out', path: '/api/events', expect: 401 },
];

// ---------------------------------------------------------------- 4: kill after commit

async function wasmFetch(base, a, method, p, user, body, extra) {
  const headers = Object.assign({ 'x-usernode-pass': mintPass(KEYS, { app: a.app, ses: a.ses, mod: a.mod, db: a.db, user: PEOPLE[user], env: envFor(a) }), 'x-usernode-token': mintToken(KEYS, a.app, PEOPLE[user], user) }, extra || {});
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await request(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, text: res.body.toString() };
}

async function waitHealthy(base) {
  for (let i = 0; i < 100; i++) {
    try { const r = await request(base + '/health'); if (r.status === 200) return true; } catch (_) { /* not yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function killTest() {
  const a = APPS.grocery;
  // A write outside a transaction: kill A after it commits, retry on B.
  const op = 'kill-' + crypto.randomUUID();
  const text = 'Kill test ' + op.slice(5, 13);
  let first;
  try { first = await wasmFetch(RUNNER_A, a, 'POST', '/api/items', 'alice', { text }, { 'x-usernode-op': op, 'x-usernode-test': 'kill-after-commit' }); } catch (e) { first = { error: e.code || e.message }; }
  check(first.error !== undefined, 'kill: runner A dies before answering', first);
  // The gate's resend carries x-usernode-resend, and the runner ignores test
  // hooks on it: sent with the hook again, B must not kill itself.
  const resend = { 'x-usernode-op': op, 'x-usernode-resend': '1', 'x-usernode-test': 'kill-after-commit' };
  const retry = await wasmFetch(RUNNER_B, a, 'POST', '/api/items', 'alice', { text }, resend);
  const again = await wasmFetch(RUNNER_B, a, 'POST', '/api/items', 'alice', { text }, { 'x-usernode-op': op });
  const rows = Number(sql(a.db, `SELECT count(*) FROM grocery_items WHERE text = '${text}'`));
  const stored = Number(sql(a.db, `SELECT count(*) FROM _ops WHERE op = '${op}'`));
  check(retry.status === 200 && JSON.parse(retry.text).item.text === text, 'kill: the retry answers the write', retry);
  check(rows === 1, 'kill: exactly one row', rows);
  check(again.text === retry.text, 'kill: asking again gives the stored answer', { retry: retry.text, again: again.text });
  check(stored > 0, 'kill: the statements are stored by operation ID', stored);
  const itemId = JSON.parse(retry.text).item.id;
  check(await waitHealthy(RUNNER_A), 'kill: runner A is back');

  // A transaction (delete = DELETE + INSERT event + COMMIT): kill after the COMMIT.
  const op2 = 'kill-' + crypto.randomUUID();
  let first2;
  try { first2 = await wasmFetch(RUNNER_A, a, 'DELETE', `/api/items/${itemId}`, 'alice', undefined, { 'x-usernode-op': op2, 'x-usernode-test': 'kill-after-commit' }); } catch (e) { first2 = { error: e.code || e.message }; }
  check(first2.error !== undefined, 'kill (transaction): runner A dies before answering', first2);
  const retry2 = await wasmFetch(RUNNER_B, a, 'DELETE', `/api/items/${itemId}`, 'alice', undefined, { 'x-usernode-op': op2, 'x-usernode-resend': '1', 'x-usernode-test': 'kill-after-commit' });
  const left = Number(sql(a.db, `SELECT count(*) FROM grocery_items WHERE id = ${itemId}`));
  const events = Number(sql(a.db, `SELECT count(*) FROM grocery_events WHERE text = '${text}'`));
  check(retry2.status === 200 && retry2.text === '{"ok":true}', 'kill (transaction): the retry answers as the first attempt would have', retry2);
  check(left === 0 && events === 1, 'kill (transaction): deleted once, one event', { left, events });
  // Without the operation ID the same retry would have answered 404: the item is gone.
  const fresh = await wasmFetch(RUNNER_B, a, 'DELETE', `/api/items/${itemId}`, 'alice', undefined, { 'x-usernode-op': 'other-' + op2 });
  check(fresh.status === 404, 'kill (transaction): a new operation sees the delete done', fresh.status);
  check(await waitHealthy(RUNNER_A), 'kill (transaction): runner A is back');
  summary.kill = { write: { first: first.error, retry_status: retry.status, rows, stored_statements: stored, replay_identical: again.text === retry.text }, transaction: { first: first2.error, retry: retry2.text, rows_left: left, events, new_op_status: fresh.status } };
}

// ---------------------------------------------------------------- 5: the last place

async function race(twin) {
  const a = APPS.signup;
  const go = (method, p, user, body, userId) => {
    const step = { method, path: p, user, userId, body };
    return call(twin, a, step);
  };
  const ev = (await go('POST', '/api/events', 'alice', { name: 'Race ' + twin, startsAt: FUTURE })).json.id;
  const slot = (await go('POST', `/api/events/${ev}/slots`, 'alice', { name: 'Last place', size: 3 })).json.id;
  await go('PUT', `/api/slots/${slot}/signup`, 'alice');
  await go('PUT', `/api/slots/${slot}/signup`, 'bob');
  const t0 = Date.now();
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => go('PUT', `/api/slots/${slot}/signup`, `racer${i}`, undefined, 1000 + i)));
  const ms = Date.now() - t0;
  const statuses = results.map((r) => r.status);
  const won = statuses.filter((s) => s === 201).length;
  const full = statuses.filter((s) => s === 409).length;
  const db = twin === 'wasm' ? a.db : 'app_signup_node';
  const taken = Number(sql(db, `SELECT count(*) FROM signup_entries WHERE slot_id = ${slot}`));
  check(won === 1 && full === 19 && taken === 3, `race on ${twin}: exactly one wins`, { statuses, taken });
  const open = Number(sql(db, "SELECT count(*) FROM pg_stat_activity WHERE state LIKE 'idle in transaction%'"));
  check(open === 0, `race on ${twin}: no transaction left open`, open);
  summary.race[twin] = { racers: 20, won, full, other: 20 - won - full, places_taken: taken, ms, idle_in_transaction: open };
}


// ---------------------------------------------------------------- the runtime's other promises

// What the starters do not exercise: outside calls started together (they
// overlap), AbortSignal.timeout, Promise.allSettled, timers, crypto, the
// time limit, the private-address guard, a live-updates event stream, a read
// while starting, `require.main`, an SVG's type and a start that fails.
const DEMO = `const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');
const app = express();
const BOOT = crypto.randomUUID();
let startRead = 'not asked';
if (require.main === module && process.env.DEMO_START_READ) {
  startRead = 'pending';
  new Pool().query("SELECT to_regclass('public.grocery_items') IS NOT NULL AS present")
    .then((r) => { startRead = r.rows.length ? r.rows[0].present : 'no rows'; }, () => { startRead = 'failed'; });
}
if (process.env.DEMO_FAIL_START) { console.error('cannot start: ' + process.env.DEMO_FAIL_START); process.exit(1); }
app.use(express.static(path.join(__dirname, 'public')));
app.get('/start', (_req, res) => res.json({ main: require.main === module, startRead }));
const slow = (n, opts) => fetch(process.env.DEMO_SLOW_URL + '/slow?n=' + n, opts).then((r) => r.json());
const count = () => { globalThis.__n = (globalThis.__n || 0) + 1; return globalThis.__n; };
app.get('/fetch2', async (_req, res) => {
  const t0 = Date.now();
  const [a, b] = await Promise.all([slow(1), slow(2, { signal: AbortSignal.timeout(5000) })]);
  res.json({ a, b, ms: Date.now() - t0 });
});
app.get('/settled', async (_req, res) => {
  const r = await Promise.allSettled([slow(3), Promise.reject(new Error('no'))]);
  res.json(r.map((x) => x.status));
});
app.get('/later', (_req, res) => { setTimeout(() => res.json({ later: true }), 50); });
app.get('/crypto', (_req, res) => res.json({
  uuid: /^[0-9a-f-]{36}$/.test(crypto.randomUUID()),
  sha: crypto.createHash('sha256').update('abc').digest('hex'),
  hmac: crypto.createHmac('sha256', 'k').update('v').digest('base64'),
}));
app.get('/spin', () => { for (;;) {} });
app.get('/count', (_req, res) => res.json({ n: count(), boot: BOOT }));
app.get('/slowcount', async (_req, res) => { await slow(9); res.json({ n: count(), boot: BOOT }); });
app.get('/whoami', (req, res) => res.json({ n: count(), boot: BOOT, token: req.headers['x-usernode-token'] || null, tag: process.env.DEMO_TAG || null, hdr: req.headers['x-demo'] || null }));
app.get('/fail', (_req, res) => { Promise.reject(new Error('left unhandled')); res.json({ ok: true }); });
app.get('/exit', (_req, res) => { res.json({ ok: true }); process.exit(3); });
app.listen(3000);
`;


/** Warm instances: what lasts, for whom, and when it is let go. Fresh: nothing lasts. */
async function instances(get) {
  const warmA = Number(process.env.WARM_A || 0);
  const warmB = Number(process.env.WARM_B || 0);
  const D1 = 'app_demo_staging_s601_000001_w';
  const D2 = 'app_demo_staging_s601_000002_w';
  const out = { mode: warmA > 0 ? `warm (A: ${warmA}, B: ${warmB})` : 'fresh' };
  if (warmA === 0) {
    const a = await get(RUNNER_A, '/count', { app: 601, db: D1 });
    const b = await get(RUNNER_A, '/count', { app: 601, db: D1 });
    check(a.json.n === 1 && b.json.n === 1 && a.json.boot !== b.json.boot, 'fresh: every request starts from nothing', { a: a.json, b: b.json });
    summary.instances = out;
    return;
  }
  // Globals last for one app and database, and never reach another.
  const a1 = (await get(RUNNER_A, '/count', { app: 601, db: D1 })).json;
  const a2 = (await get(RUNNER_A, '/count', { app: 601, db: D1 })).json;
  const other = (await get(RUNNER_A, '/count', { app: 602, db: D1 })).json;
  const otherDb = (await get(RUNNER_A, '/count', { app: 601, db: D2 })).json;
  const otherEnv = (await get(RUNNER_A, '/count', { app: 601, db: D1, env: { DEMO_TAG: 'renamed' } })).json;
  const a3 = (await get(RUNNER_A, '/count', { app: 601, db: D1 })).json;
  check(a1.n === 1 && a2.n === 2 && a3.n === 3 && a1.boot === a2.boot && a2.boot === a3.boot, 'warm: an app\'s globals last between its requests', { a1, a2, a3 });
  check(other.n === 1 && other.boot !== a1.boot, 'warm: another app never gets the instance', other);
  check(otherDb.n === 1 && otherDb.boot !== a1.boot, 'warm: another database never gets the instance', otherDb);
  check(otherEnv.n === 1 && otherEnv.boot !== a1.boot, 'warm: another environment never gets the instance', otherEnv);
  // What belongs to a request reaches it, and is gone by the next.
  const w1 = (await get(RUNNER_A, '/whoami', { app: 610, db: D1, env: { DEMO_TAG: 't' }, headers: { 'x-usernode-token': 'tok-1', 'x-demo': 'one' } })).json;
  const w2 = (await get(RUNNER_A, '/whoami', { app: 610, db: D1, env: { DEMO_TAG: 't' }, headers: { 'x-demo': 'two' } })).json;
  check(w1.boot === w2.boot && w2.n === 2 && w1.token === 'tok-1' && w2.token === null && w1.hdr === 'one' && w2.hdr === 'two' && w2.tag === 't', 'warm: headers, identity and environment are each request\'s own', { w1, w2 });
  // Recycled after WARM_B requests: the next starts with empty globals.
  if (warmB > 0 && warmB < 10) {
    const seq = [];
    for (let i = 0; i < warmB + 1; i++) seq.push((await get(RUNNER_B, '/count', { app: 603, db: D1 })).json);
    const first = seq.slice(0, warmB);
    const last = seq[warmB];
    check(first.every((x, i) => x.n === i + 1 && x.boot === first[0].boot) && last.n === 1 && last.boot !== first[0].boot,
      `warm: recycled after ${warmB} requests, the next instance starts empty`, seq);
    out.recycle = seq.map((x) => x.n);
  }
  // Let go after a request that went wrong.
  for (const [route, status] of [['/fail', 200], ['/exit', 200], ['/spin', 500]]) {
    const before = (await get(RUNNER_A, '/count', { app: 604, db: D1 })).json;
    const bad = await get(RUNNER_A, route, { app: 604, db: D1 });
    const after = (await get(RUNNER_A, '/count', { app: 604, db: D1 })).json;
    check(bad.status === status && after.n === 1 && after.boot !== before.boot, `warm: let go after ${route}`, { before, bad: bad.status, after });
  }
  // A busy instance is not waited for: the second request runs in another
  // instance (a new warm one, or a fresh one at WASM_WARM_PER_MODULE), with globals of its own.
  const w = (await get(RUNNER_A, '/count', { app: 605, db: D1 })).json;
  const both = (await Promise.all([get(RUNNER_A, '/slowcount', { app: 605, db: D1 }), get(RUNNER_A, '/slowcount', { app: 605, db: D1 })])).map((r) => r.json);
  const onWarm = both.find((x) => x.boot === w.boot);
  const onFresh = both.find((x) => x.boot !== w.boot);
  check(onWarm && onFresh && onWarm.n === 2 && onFresh.n === 1, 'warm: a request finding the instance busy runs in another, not waiting', { w, both });
  summary.instances = out;
}

/** A request's start: its reads are sent, `require.main` is the entry, and a start that fails says why. */
async function starts(get) {
  const read = await get(RUNNER_A, '/start', { db: APPS.grocery.db, env: { DEMO_START_READ: '1' } });
  check(read.status === 200 && read.json.startRead === true, "starts: a read while starting is sent (it sees the grocery list's table)", read);
  check(read.status === 200 && read.json.main === true, 'starts: require.main is the entry module, as in Node', read);
  const none = await get(RUNNER_A, '/start', { env: { DEMO_START_READ: '1' } });
  check(none.status === 200 && none.json.startRead === 'no rows', 'starts: a read that fails while starting is answered with no rows, as every one was before', none);
  const pic = await get(RUNNER_A, '/pic.svg');
  check(pic.status === 200 && pic.type === 'image/svg+xml', "starts: an SVG file's type has no charset, as Node sends it", pic.type);
  const since = new Date(Date.now() - 1000).toISOString();
  const failed = await get(RUNNER_A, '/count', { app: 298, env: { DEMO_FAIL_START: 'no settings' } });
  await sleep(300);
  const log = execFileSync('sh', ['-c', 'docker logs --since "$1" "$2" 2>&1', 'sh', since, `${process.env.CONTAINER_PREFIX}-runner-a`], { encoding: 'utf8' });
  check(failed.status === 500 && /cannot start: no settings/.test(log) && /process\.exit\(1\) while starting/.test(log), "starts: a start that fails says why in the runner's log", { status: failed.status, log: log.slice(-600) });
  summary.starts = { read: read.json, failed_read: none.json, svg: pic.type, failed_start: failed.status };
}

async function demo() {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wasm-demo-'));
  fs.writeFileSync(path.join(dir, 'server.js'), DEMO);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', main: 'server.js', dependencies: { express: '^4', pg: '^8' } }));
  fs.mkdirSync(path.join(dir, 'public'));
  fs.writeFileSync(path.join(dir, 'public', 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  const tgz = path.join(dir, 'p.tgz');
  execFileSync('tar', ['-C', dir, '-czf', tgz, 'server.js', 'package.json', 'public']);
  const built = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}` }, body: fs.readFileSync(tgz) });
  if (!check(built.status === 200, 'demo: builds', built.body.toString())) return;
  check(built.headers['x-wasm-engine'] === 'base', 'demo: built against the engine without Intl', built.headers['x-wasm-engine']);
  const mod = built.headers['x-module-sha256'];
  fs.writeFileSync(path.join(MODULES, mod), built.body);
  const get = async (base, p, o) => {
    o = o || {};
    const pass = mintPass(KEYS, { app: o.app || 299, ses: 399, mod, db: o.db || 'app_demo_staging_s399_000000_w', env: Object.assign({ DEMO_SLOW_URL: env('SLOW_URL') }, o.env || {}) });
    const t0 = Date.now();
    const r = await request(base + p, { headers: Object.assign({ 'x-usernode-pass': pass }, o.headers || {}) });
    return { status: r.status, json: (() => { try { return JSON.parse(r.body.toString()); } catch (_) { return r.body.toString(); } })(), ms: Date.now() - t0, type: r.headers['content-type'] };
  };
  await instances(get);
  await starts(get);
  const f = await get(RUNNER_A, '/fetch2');
  check(f.status === 200 && f.json.a.n === '1' && f.json.b.n === '2', 'demo: two outside calls', f);
  check(f.status === 200 && f.json.ms < 550, 'demo: the two 300 ms calls overlap', f.json);
  const st = await get(RUNNER_A, '/settled');
  check(JSON.stringify(st.json) === '["fulfilled","rejected"]', 'demo: Promise.allSettled', st.json);
  const later = await get(RUNNER_A, '/later');
  check(later.status === 200 && later.json.later === true, 'demo: a timer answers', later);
  const c = await get(RUNNER_A, '/crypto');
  const want = { uuid: true, sha: crypto.createHash('sha256').update('abc').digest('hex'), hmac: crypto.createHmac('sha256', 'k').update('v').digest('base64') };
  check(JSON.stringify(c.json) === JSON.stringify(want), 'demo: crypto as in Node', c.json);
  const blocked = await get(RUNNER_B, '/fetch2');
  check(blocked.status === 500, 'demo: a runner without WASM_FETCH_ALLOW_PRIVATE refuses private addresses', blocked);
  const spin = await get(RUNNER_A, '/spin');
  check(spin.status === 500 && /time limit/.test(JSON.stringify(spin.json)), 'demo: a request that never ends hits the time limit', spin);
  const after = await get(RUNNER_A, '/crypto');
  check(after.status === 200, 'demo: the runner serves on after the time limit', after.status);
  summary.demo = { fetch2_ms: f.json.ms, fetch2_wall_ms: f.ms, spin_ms: spin.ms, spin_status: spin.status, private_blocked_status: blocked.status };

  // The grocery list's live updates: the runner keeps the event stream open
  // and sends `event: change` after a write to the same app database.
  const a = APPS.grocery;
  const asAlice = () => ({ 'x-usernode-pass': mintPass(KEYS, { app: a.app, ses: a.ses, mod: a.mod, db: a.db, user: 7, env: envFor(a) }), 'x-usernode-token': mintToken(KEYS, a.app, 7, 'alice') });
  const sse = await openStream(`${RUNNER_A}/api/changes`, asAlice());
  const head = await sse.waitFor(/retry: 3000/, 3000);
  check(sse.status === 200 && String(sse.type).startsWith('text/event-stream') && head, 'live updates: the stream opens with what the app wrote', { status: sse.status, type: sse.type, text: sse.text() });
  const quiet = await sse.waitFor(/event: change/, 400);
  check(!quiet, 'live updates: no event while nothing changed', sse.text());
  const wrote = await request(`${RUNNER_A}/api/items`, { method: 'POST', headers: { ...asAlice(), 'content-type': 'application/json', 'x-usernode-op': 'live-' + crypto.randomBytes(6).toString('hex') }, body: JSON.stringify({ text: 'Live update' }) });
  const heard = await sse.waitFor(/event: change/, 3000);
  check(wrote.status === 200 && heard && !sse.ended(), 'live updates: a write is announced on the open stream, which stays open', { write: wrote.status, text: sse.text(), ended: sse.ended() });
  sse.close();
  summary.live_updates = { opened: !!head, announced: !!heard };

  await processes(get);
  await neighbour(get);
}

// ---------------------------------------------------------------- 11: the two engines

const WORDS = "['b', 'a', 'Z', 'é', 'e', 'Émile', 'zoe', 'Øre', 'item10', 'item2', 'straße', 'strasse', 'Ångström', 'Zürich', 'ńa', 'na']";
// Evaluated by the app and by Node here: the app's module names Intl, so it gets the engine with it.
const INTL_CASES = `function cases() {
  const when = new Date(Date.UTC(2026, 11, 7, 15, 4, 5));
  const words = ${WORDS};
  const resolved = new Intl.DateTimeFormat().resolvedOptions();
  return {
    dtf: new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/New_York' }).format(when),
    ca: new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format(when),
    parts: new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jakarta', hour: 'numeric', minute: '2-digit' }).formatToParts(when).map((p) => p.type + ':' + p.value).join('|'),
    id: (1234567.891).toLocaleString('id-ID'),
    rupiah: new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR' }).format(25000),
    money: new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(1234.5),
    plain: (1234.5).toLocaleString(),
    big: (12345678901234567890n).toLocaleString('en-US'),
    date: when.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
    time: when.toLocaleTimeString('en-US', { timeZone: 'UTC' }),
    all: when.toLocaleString(),
    plural: new Intl.PluralRules('en-US').select(1) + '/' + new Intl.PluralRules('en-US').select(2),
    resolved: resolved.locale + '/' + resolved.timeZone,
    sorted: words.slice().sort((x, y) => x.localeCompare(y)),
    numeric: words.slice().sort(new Intl.Collator('en', { numeric: true }).compare),
  };
}`;
// The same sorts in an app that names neither: it gets the engine without Intl.
const BASE_CASES = `function cases() {
  const words = ${WORDS};
  // Names made while the app runs (esbuild folds 'a' + 'b' into one string).
  const method = ['toLocale', 'String'].join('');
  let thrown = null;
  try { (1234.5)[method](); } catch (e) { thrown = e.message; }
  const global = ['In', 'tl'].join('');
  return {
    sorted: words.slice().sort((x, y) => x.localeCompare(y)),
    id: words.slice().sort((x, y) => x.localeCompare(y, 'id')),
    base: ['a', 'á', 'A', 'b'].map((x) => 'a'.localeCompare(x, 'en', { sensitivity: 'base' })),
    thrown,
    global: typeof globalThis[global],
  };
}`;

/** What Node answers in the apps' image (its Node, locale and time zone). */
function onNode(code) {
  const out = execFileSync('docker', ['run', '--rm', '--network', 'none', env('NODE_IMAGE'), 'node', '-e', `${code}\nprocess.stdout.write(JSON.stringify(cases()));`], { encoding: 'utf8' });
  return JSON.parse(out);
}

async function engines() {
  const out = {};
  for (const [name, code, want] of [['intl', INTL_CASES, 'intl'], ['base', BASE_CASES, 'base']]) {
    const tgz = smallProject({
      'package.json': JSON.stringify({ name: `engine-${name}`, main: 'server.js', dependencies: { express: '^4' } }),
      'server.js': `const express = require('express');\nconst app = express();\n${code}\napp.get('/cases', (_req, res) => res.json(cases()));\napp.listen(3000);\n`,
    });
    const built = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}` }, body: tgz });
    if (!check(built.status === 200, `engines, ${name}: builds`, built.body.toString().slice(0, 500))) continue;
    check(built.headers['x-wasm-engine'] === want, `engines, ${name}: built against the engine ${want === 'intl' ? 'with' : 'without'} Intl`, built.headers['x-wasm-engine']);
    const mod = built.headers['x-module-sha256'];
    fs.writeFileSync(path.join(MODULES, mod), built.body);
    const pass = mintPass(KEYS, { app: name === 'intl' ? 801 : 802, ses: 899, mod, db: 'app_demo_staging_s899_000000_w' });
    // Twice: the second request may run in the warm instance the first left.
    const got = [];
    for (let i = 0; i < 2; i++) {
      const r = await request(`${RUNNER_B}/cases`, { headers: { 'x-usernode-pass': pass } });
      got.push({ status: r.status, json: (() => { try { return JSON.parse(r.body.toString()); } catch (_) { return r.body.toString(); } })() });
    }
    const node = onNode(code);
    for (const [i, r] of got.entries()) {
      if (!check(r.status === 200, `engines, ${name}: answers (request ${i + 1})`, r)) continue;
      const w = r.json;
      if (name === 'intl') {
        const different = Object.keys(node).filter((k) => JSON.stringify(node[k]) !== JSON.stringify(w[k])).map((k) => ({ k, node: node[k], wasm: w[k] }));
        check(different.length === 0, `engines, intl: every format is Node's (request ${i + 1})`, different);
        check(w.resolved === 'en-US/UTC', 'engines, intl: the default locale and time zone are the image\'s', w.resolved);
      } else {
        const different = ['sorted', 'id', 'base'].filter((k) => JSON.stringify(node[k]) !== JSON.stringify(w[k])).map((k) => ({ k, node: node[k], wasm: w[k] }));
        check(different.length === 0, `engines, base: localeCompare sorts as Node (request ${i + 1})`, different);
        check(/^Number\.prototype\.toLocaleString needs Intl/.test(w.thrown || ''), 'engines, base: a toLocaleString named while the app runs throws why', w.thrown);
        check(w.global === 'undefined', 'engines, base: no Intl', w.global);
      }
    }
    out[name] = { engine: built.headers['x-wasm-engine'], answers: got.map((g) => g.status) };
  }
  summary.engines = out;
}

// ---------------------------------------------------------------- 12: app state between requests

// A notes-like counter: the count is cached in the runner (`homeroom/state`),
// never in a module variable, so every warm instance answers the same.
const STATE_DEMO = `const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');
const state = require('homeroom/state');
const app = express();
app.use(express.json());
const pool = new Pool();
const BOOT = crypto.randomUUID();
const TTL = { ttlMs: 60000 };
const slow = () => fetch(process.env.DEMO_SLOW_URL + '/slow?n=1').then((r) => r.json());
const count = async () => Number((await pool.query('SELECT count(*)::int AS n FROM state_presses')).rows[0].n);
app.post('/api/init', async (_req, res) => { await pool.query('CREATE TABLE IF NOT EXISTS state_presses (id serial PRIMARY KEY)'); res.json({ ok: true }); });
app.post('/api/press', async (_req, res) => { await pool.query('INSERT INTO state_presses DEFAULT VALUES'); res.json({ ok: true }); });
app.get('/api/count', async (_req, res) => res.json({ n: await state.cached('count', TTL, count), boot: BOOT }));
// The count read, then 300 ms more before it is stored (a slow page).
app.get('/api/count-slow', async (_req, res) => {
  const n = await state.cached('count', TTL, async () => { await state.incr('computes', 1, TTL); const n = await count(); await slow(); return n; });
  res.json({ n, boot: BOOT });
});
app.get('/api/computes', async (_req, res) => res.json({ n: (await state.get('computes')) || 0 }));
app.get('/api/wait', async (_req, res) => { await slow(); res.json({ boot: BOOT }); });
app.post('/api/hit', async (_req, res) => res.json({ n: await state.incr('hits', 1, TTL) }));
app.get('/api/hits', async (_req, res) => res.json({ n: (await state.get('hits')) || 0 }));
app.get('/api/big', async (_req, res) => res.json({ size: (await state.cached('big', TTL, async () => 'x'.repeat(2 << 20))).length }));
app.get('/api/upstream', async (req, res) => res.json(await state.cached('upstream', { ttlMs: 60000, onWrite: 'keep' }, async () => ({ v: req.query.v }))));
app.post('/api/upstream/refresh', async (_req, res) => { await state.del('upstream'); res.json({ ok: true }); });
app.post('/press', async (_req, res) => { await pool.query('INSERT INTO state_presses DEFAULT VALUES'); res.json({ ok: true }); });
app.get('/api/me', async (req, res) => res.json(await state.cached('me', { ttlMs: 60000, scope: 'user' }, async () => ({ as: req.query.as }))));
app.get('/api/kv', async (_req, res) => {
  const v = { a: [1] };
  await state.set('obj', v, TTL);
  v.a.push(2);
  const got = await state.get('obj');
  got.a.push(3);
  const again = await state.get('obj');
  const lock1 = await state.setIfAbsent('lock', true, TTL);
  const lock2 = await state.setIfAbsent('lock', true, TTL);
  await state.set('online:b', { name: 'b' }, TTL);
  await state.set('online:a', { name: 'a' }, TTL);
  const online = await state.list('online:');
  await state.del('obj');
  const gone = await state.get('obj');
  let noTtl = null;
  try { await state.set('x', 1); } catch (e) { noTtl = e.message; }
  let tooLong = null;
  try { await state.set('x', 1, { ttlMs: 2 * 86400000 }); } catch (e) { tooLong = e.message; }
  res.json({ again, lock1, lock2, online, gone: gone === undefined, noTtl, tooLong });
});
app.listen(3000);
`;

async function appState() {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wasm-state-'));
  fs.writeFileSync(path.join(dir, 'server.js'), STATE_DEMO);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'state-demo', main: 'server.js', dependencies: { express: '^4', pg: '^8' } }));
  const tgz = path.join(dir, 'p.tgz');
  execFileSync('tar', ['-C', dir, '-czf', tgz, 'server.js', 'package.json']);
  const built = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: { authorization: `Bearer ${runnerToken}` }, body: fs.readFileSync(tgz) });
  if (!check(built.status === 200, 'state: builds', built.body.toString())) return;
  const mod = built.headers['x-module-sha256'];
  fs.writeFileSync(path.join(MODULES, mod), built.body);
  // An app of its own on the sign-up sheet's database (its table is its own).
  const a = { app: 650, ses: 302, mod, db: APPS.signup.db, name: 'State', slug: 'state' };
  const call = async (method, p, o) => {
    o = o || {};
    const headers = { 'x-usernode-pass': mintPass(KEYS, { app: a.app, ses: a.ses, mod, db: a.db, env: { DEMO_SLOW_URL: env('SLOW_URL') } }) };
    if (o.user) headers['x-usernode-token'] = mintToken(KEYS, a.app, PEOPLE[o.user], o.user);
    if (method !== 'GET') headers['x-usernode-op'] = o.op || 'state-' + crypto.randomBytes(6).toString('hex');
    Object.assign(headers, o.headers || {});
    const r = await request(RUNNER_A + p, { method, headers, body: method === 'GET' ? undefined : '' });
    let json;
    try { json = JSON.parse(r.body.toString()); } catch (_) { json = r.body.toString(); }
    return { status: r.status, json };
  };
  const out = {};
  check((await call('POST', '/api/init')).status === 200, 'state: the app makes its table');

  // Several warm instances: requests at once each take one.
  await Promise.all([1, 2, 3].map(() => call('GET', '/api/wait')));
  // Press, then reload, ten times: the new count every time, from whichever instance.
  const boots = new Set();
  const seq = [];
  let wrong = 0;
  for (let i = 0; i < 10; i++) {
    const pressed = await call('POST', '/api/press');
    const truth = Number(sql(a.db, 'SELECT count(*) FROM state_presses'));
    const r = await call('GET', '/api/count');
    boots.add(r.json.boot);
    seq.push(r.json.n);
    if (pressed.status !== 200 || r.json.n !== truth) wrong++;
    // A second reload, cached now, still the count.
    const again = await call('GET', '/api/count');
    boots.add(again.json.boot);
    if (again.json.n !== truth) wrong++;
  }
  check(wrong === 0, 'state: a press then a reload answers the new count every time', seq);
  check(boots.size >= 2, 'state: the reloads were answered by more than one warm instance', boots.size);
  out.press_reload = { counts: seq, instances: boots.size };

  // incr resent by the gate (same operation ID, x-usernode-resend) counts once.
  const op = 'hit-' + crypto.randomBytes(6).toString('hex');
  const h1 = await call('POST', '/api/hit', { op });
  const h2 = await call('POST', '/api/hit', { op, headers: { 'x-usernode-resend': '1' } });
  const h3 = await call('POST', '/api/hit');
  const hits = await call('GET', '/api/hits');
  check(h1.json.n === 1 && h2.json.n === 1 && h3.json.n === 2 && hits.json.n === 2, 'state: an incr resent with its operation ID counts once', { h1: h1.json, h2: h2.json, h3: h3.json, hits: hits.json });
  out.incr = [h1.json.n, h2.json.n, h3.json.n, hits.json.n];

  // A cached read that began before a write and stores after it: not kept.
  await call('POST', '/api/press'); // drops the cached count
  const before = Number(sql(a.db, 'SELECT count(*) FROM state_presses'));
  const slowRead = call('GET', '/api/count-slow');
  await sleep(100);
  const w = await call('POST', '/api/press');
  const raced = await slowRead;
  const after = await call('GET', '/api/count');
  check(w.status === 200 && raced.json.n === before && after.json.n === before + 1, 'state: a cached read that raced a write does not keep the old rows', { before, raced: raced.json, after: after.json });
  out.race = { before, slow_read: raced.json.n, next_read: after.json.n };

  // Concurrent misses of one key compute once.
  await call('POST', '/api/press');
  const c0 = (await call('GET', '/api/computes')).json.n;
  const five = await Promise.all([1, 2, 3, 4, 5].map(() => call('GET', '/api/count-slow')));
  const c1 = (await call('GET', '/api/computes')).json.n;
  const truth = Number(sql(a.db, 'SELECT count(*) FROM state_presses'));
  check(five.every((r) => r.status === 200 && r.json.n === truth) && c1 - c0 === 1, 'state: concurrent misses of one key wait for one computation', { answers: five.map((r) => r.json.n), computes: c1 - c0, truth });
  out.single_flight = { requests: 5, computes: c1 - c0, instances: new Set(five.map((r) => r.json.boot)).size };

  // A value too large to keep is still the answer.
  const big = await call('GET', '/api/big');
  check(big.status === 200 && big.json.size === 2 << 20, 'state: a cached value too large to keep is answered, not a failure', { status: big.status, json: typeof big.json === 'object' ? big.json : String(big.json).slice(0, 200) });

  // del removes a cached entry ('keep' ones are dropped by no write).
  const u1 = (await call('GET', '/api/upstream?v=1')).json.v;
  const u2 = (await call('GET', '/api/upstream?v=2')).json.v;
  await call('POST', '/api/upstream/refresh');
  const u3 = (await call('GET', '/api/upstream?v=3')).json.v;
  check(u1 === '1' && u2 === '1' && u3 === '3', 'state: del removes a cached entry', { u1, u2, u3 });

  // A write outside /api/ clears 'clear' entries too.
  const n1 = (await call('GET', '/api/count')).json.n;
  await call('POST', '/press');
  const n2 = (await call('GET', '/api/count')).json.n;
  check(n2 === n1 + 1, 'state: a write outside /api/ clears cached entries', { n1, n2 });

  // A 'user' entry is each person's own; anyone not signed in is computed, never stored.
  const me = {};
  for (const [who, as] of [['alice', 'alice'], ['bob', 'bob'], ['alice', 'not-alice'], [null, 'guest'], [null, 'guest2']]) {
    me[`${who || 'guest'}:${as}`] = (await call('GET', `/api/me?as=${as}`, { user: who })).json.as;
  }
  check(me['alice:alice'] === 'alice' && me['bob:bob'] === 'bob' && me['alice:not-alice'] === 'alice' && me['guest:guest'] === 'guest' && me['guest:guest2'] === 'guest2',
    'state: a user-scoped entry is each person\'s own', me);

  // Values are copied in and out; locks, lists, deletes, and the time to live is required.
  const kv = (await call('GET', '/api/kv')).json;
  check(JSON.stringify(kv.again) === '{"a":[1]}' && kv.lock1 === true && kv.lock2 === false && JSON.stringify(kv.online) === '[{"key":"online:a","value":{"name":"a"}},{"key":"online:b","value":{"name":"b"}}]'
    && kv.gone === true && /ttlMs is required/.test(kv.noTtl) && /a day/.test(kv.tooLong), 'state: get, set, setIfAbsent, list and del as documented', kv);

  // An app's state outlives its process.
  const dead = await call('GET', '/api/hits', { headers: { 'x-usernode-test': 'exit-process' } });
  const kept = await call('GET', '/api/hits');
  check(dead.status === 500 && kept.status === 200 && kept.json.n === 2, 'state: the values outlive the app\'s process', { dead: dead.status, kept: kept.json });
  summary.state = out;
}

// ---------------------------------------------------------------- 13: runtimes, making again, the check

/** A module's sections: { id, name (custom sections), start, end, payload: [from, to] }. */
function sectionsOf(wasm) {
  const out = [];
  let i = 8;
  const leb = () => { let v = 0, s = 0, b; do { b = wasm[i++]; v += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return v; };
  while (i < wasm.length) {
    const start = i;
    const id = wasm[i++];
    const size = leb();
    const end = i + size;
    let name;
    if (id === 0) { const n = leb(); name = wasm.slice(i, i + n).toString(); i += n; }
    out.push({ id, name, start, end, payload: [i, end] });
    i = end;
  }
  return out;
}
/** The module without the custom sections whose names match `drop`. */
function without(wasm, drop) {
  const keep = sectionsOf(wasm).filter((s) => !(s.id === 0 && drop.test(s.name)));
  return Buffer.concat([wasm.slice(0, 8), ...keep.map((s) => wasm.slice(s.start, s.end))]);
}
/** The names in a files section (usernode.files, usernode.inputs): u32le length, name, u32le length, bytes. */
function fileNames(section) {
  const names = [];
  for (let i = 0; section && i < section.length;) {
    const n = section.readUInt32LE(i); names.push(section.slice(i + 4, i + 4 + n).toString()); i += 4 + n;
    i += 4 + section.readUInt32LE(i);
  }
  return names;
}
function custom(wasm, name) {
  const s = sectionsOf(wasm).find((x) => x.id === 0 && x.name === name);
  return s ? wasm.slice(s.payload[0], s.payload[1]) : null;
}
const metaOf = (wasm) => JSON.parse(custom(wasm, 'usernode.meta').toString());
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** The project of this section: a dotfile it requires (dot), Intl (intl). */
function rtProject({ dot, intl } = {}) {
  const server = `const express = require('express');
const os = require('os');
const fs = require('fs');
const path = require('path');
const sum = require('./lib/sum');
${dot ? "const settings = require('./.settings.js');" : "const settings = { name: 'plain' };"}
${intl ? "const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });" : 'const money = null;'}
const app = express();
if (process.env.RT_SAY) console.log(process.env.RT_SAY);
if (process.env.RT_WANT_APP && process.env.USERNODE_APP_ID !== process.env.RT_WANT_APP) throw new Error('started as app ' + process.env.USERNODE_APP_ID);
let startRows = null;
if (process.env.RT_START_ROW) {
  // As an app whose start reads a row it expects (a migration's check), and exits when there is none.
  const { Pool } = require('pg');
  new Pool({ connectionString: process.env.DATABASE_URL }).query('SELECT 1 AS present')
    .then((r) => { if (!r.rows[0].present) return; })
    .catch((e) => { console.error('start failed: ' + e.message); process.exit(1); });
}
if (process.env.RT_LOOP_AFTER_READ) {
  // A start that runs past its time limit once a read is answered: the check is for this.
  const { Pool } = require('pg');
  new Pool({ connectionString: process.env.DATABASE_URL }).query('SELECT 1 AS x').then(() => { for (;;) { /* past the time limit */ } });
}
if (process.env.RT_START_READ) {
  const { Pool } = require('pg');
  new Pool({ connectionString: process.env.DATABASE_URL }).query('SELECT 1 AS x').then((r) => { startRows = r.rows.length; console.log('start read rows=' + startRows); });
}
if (process.env.RT_THROW_START) throw new Error('rt start failed on purpose');
if (process.env.RT_EXIT_START) process.exit(3);
app.get('/info', (_req, res) => res.json({
  host: os.hostname(), sum: sum(2, 3), settings: settings.name, env: process.env.USERNODE_ENV,
  note: fs.readFileSync(path.join(__dirname, 'public', 'note.txt'), 'utf8').trim(), money: money ? money.format(1234.5) : null,
}));
app.listen(3000);
`;
  const files = {
    'package.json': JSON.stringify({ name: 'rt', main: 'server.js', dependencies: { express: '^4', pg: '^8' } }),
    'server.js': server,
    'lib/sum.js': 'module.exports = (a, b) => a + b;\n',
    'public/note.txt': 'kept as written\n',
  };
  if (dot) files['.settings.js'] = "module.exports = { name: 'from a dotfile' };\n";
  return smallProject(files);
}

async function buildOn(base, tgz, extra) {
  return request(`${base}/_wasm/build`, { method: 'POST', headers: Object.assign({ authorization: `Bearer ${runnerToken}` }, extra || {}), body: tgz });
}
async function checkOn(base, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token || (base === process.env.RUNNER_C ? prodToken : runnerToken)}`;
  const r = await request(`${base}/_wasm/check`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  let json = null;
  try { json = JSON.parse(r.body.toString()); } catch (_) { /* a module */ }
  return { status: r.status, headers: r.headers, body: r.body, json };
}
const jsonOf = (r) => { try { return JSON.parse(r.body.toString()); } catch (_) { return r.body.toString(); } };
/** JSON lines a container wrote (both streams). */
function containerLines(name) {
  const out = execFileSync('sh', ['-c', `docker logs ${name} 2>&1`], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return out.split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
}
/** The module endpoint's requests, and a runner's log lines, from `since` (a count) on. */
const moduleRequests = (since = 0) => containerLines(`${env('CONTAINER_PREFIX')}-modules`).filter((l) => l.url !== undefined).slice(since);
const runnerLines = (container, msg) => containerLines(container).filter((l) => l.msg === msg);
/** A request to an app on the production side's runner C: a production pass. */
async function onProduction(base, mod, p, app = 501) {
  const pass = mintPass(KEYS, { app, ses: 0, mod, db: 'app_rt' });
  return request(base + p, { headers: { 'x-usernode-pass': pass } });
}
/** Javy 9.1.0 (in the image's tools stage) on `bundle`, against the engine named. */
function javy(bundle, engine) {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wasm-javy-'));
  fs.chmodSync(dir, 0o777);
  fs.writeFileSync(path.join(dir, 'bundle.js'), bundle);
  const plugin = engine === 'intl' ? '/opt/wasm/plugin-intl.wasm' : '/opt/wasm/plugin.wasm';
  execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${dir}:/w`, env('TOOLS_IMAGE'),
    'javy', 'build', '-C', 'dynamic=y', '-C', `plugin=${plugin}`, '-C', 'source=omitted', '-o', '/w/javy.wasm', '/w/bundle.js'], { stdio: ['ignore', 'ignore', 'inherit'] });
  return fs.readFileSync(path.join(dir, 'javy.wasm'));
}

async function runtimes() {
  const out = {};
  const RUNNER_C = env('RUNNER_C');
  const C = `${env('CONTAINER_PREFIX')}-runner-c`;
  const [hA, hC] = [await health(RUNNER_A), await health(RUNNER_C)];
  check(/^[0-9a-f]{16}$/.test(hA.runtime || '') && /^[0-9a-f]{16}$/.test(hC.runtime || ''), 'runtimes: /health names the runtime', { a: hA.runtime, c: hC.runtime });
  check(hA.runtime !== hC.runtime, 'runtimes: image B (one adapter changed) has another runtime id', { a: hA.runtime, c: hC.runtime });
  check(hA.engine === hC.engine, 'runtimes: and the same engine', { a: hA.engine, c: hC.engine });
  out.runtime = { a: hA.runtime, c: hC.runtime, engine: hA.engine };

  // The wrapper is Javy's, byte for byte, for a real bundle on each engine.
  out.wrapper = {};
  for (const intl of [false, true]) {
    const name = intl ? 'intl' : 'base';
    const tgz = rtProject({ intl });
    const built = await buildOn(RUNNER_A, tgz);
    if (!check(built.status === 200, `runtimes, ${name}: builds`, built.body.toString().slice(0, 300))) continue;
    check(built.headers['x-wasm-runtime'] === hA.runtime, `runtimes, ${name}: the build names its runtime`, built.headers['x-wasm-runtime']);
    check(built.headers['x-wasm-engine'] === name, `runtimes, ${name}: its engine`, built.headers['x-wasm-engine']);
    const bundle = await buildOn(RUNNER_A, tgz, { 'x-usernode-test': 'bundle' });
    if (!check(bundle.status === 200 && /javascript/.test(bundle.headers['content-type']), `runtimes, ${name}: the bundle hook answers the bundle`, bundle.headers['content-type'])) continue;
    // Javy adds a `producers` section, which the runner leaves out; nothing else may differ.
    const javyOut = javy(bundle.body, name);
    const extra = sectionsOf(javyOut).filter((x) => x.id === 0).map((x) => x.name);
    check(extra.join() === 'producers', `runtimes, ${name}: Javy's only custom section is producers`, extra);
    const theirs = without(javyOut, /^producers$/);
    const ours = without(built.body, /^usernode\./);
    check(Buffer.compare(ours, theirs) === 0, `runtimes, ${name}: the runner's wrapper is Javy's`, { ours: ours.length, javy: theirs.length, javy_sha: sha256(theirs), ours_sha: sha256(ours) });
    const meta = metaOf(built.body);
    check(meta.v === 2 && meta.runtime === hA.runtime && meta.entry === 'server.js' && meta.from === undefined && meta.engine === hA.engine && typeof meta.abi === 'number', `runtimes, ${name}: meta v2`, meta);
    out.wrapper[name] = { bytes: theirs.length, identical: Buffer.compare(ours, theirs) === 0 };
  }

  // A's module (with a dotfile it requires: usernode.inputs) on runner C, of another runtime.
  const dotted = await buildOn(RUNNER_A, rtProject({ dot: true }));
  if (!check(dotted.status === 200, 'runtimes: the project with a dotfile builds', dotted.body.toString().slice(0, 300))) return;
  const M = dotted.headers['x-module-sha256'];
  fs.writeFileSync(path.join(MODULES, M), dotted.body);
  const inputs = fileNames(custom(dotted.body, 'usernode.inputs'));
  const files = fileNames(custom(dotted.body, 'usernode.files'));
  check(inputs.join() === '.settings.js', 'runtimes: the dotfile is kept in usernode.inputs', inputs);
  check(!files.includes('.settings.js') && files.includes('server.js') && files.includes('lib/sum.js'), 'runtimes: and not among the files the app sees', files);
  const onA = await wasmFetch(RUNNER_A, { app: 501, ses: 501, mod: M, db: 'app_rt_staging_s501_000501_w' }, 'GET', '/info', 'alice');
  check(onA.status === 200 && JSON.parse(onA.text).host === 'wasm' && JSON.parse(onA.text).settings === 'from a dotfile', 'runtimes: A serves its module', onA);
  let seen = moduleRequests().length;
  const onC = await onProduction(RUNNER_C, M, '/info');
  const cj = jsonOf(onC);
  check(onC.status === 200 && cj.host === 'runtime-b', "runtimes: C serves A's module, made again with C's adapters", { status: onC.status, body: cj });
  check(cj.settings === 'from a dotfile' && cj.sum === 5 && cj.note === 'kept as written' && cj.env === 'production', 'runtimes: the made module keeps the dotfile, the files and the env', cj);
  const asked = moduleRequests(seen).filter((r) => r.url === `/${M}`);
  check(asked.length === 1 && asked[0].runtime === hC.runtime && asked[0].status === 200, 'runtimes: C asked once, naming its runtime in x-wasm-runtime', asked);
  check(moduleRequests().every((r) => !r.url.includes('?')), 'runtimes: no module request carries a query string', moduleRequests().filter((r) => r.url.includes('?')));
  await sleep(300);
  const made = runnerLines(C, 'made').filter((l) => l.from === M);
  check(made.length === 1 && made[0].runtime === hC.runtime, 'runtimes: C made it once', made);
  out.made_on_c = made[0] && { ms: made[0].ms, bundle_ms: made[0].bundle_ms, compile_ms: made[0].compile_ms, wrap_ms: made[0].wrap_ms, inputs: made[0].inputs };

  // The check: on A, the module itself; on C (production's side, a dead data address), a made module.
  const ckA = await checkOn(RUNNER_A, { mod: M, app: 501 });
  check(ckA.status === 200 && sha256(ckA.body) === M && ckA.headers['x-module-sha256'] === M && ckA.headers['x-made-from'] === M && ckA.headers['x-wasm-runtime'] === hA.runtime
    && ckA.headers['x-wasm-check'] === 'started' && ckA.headers['x-wasm-check-reason'] === undefined,
    'check on A: 200 with the module itself, started', { status: ckA.status, json: ckA.json, headers: ckA.headers });
  const ckC = await checkOn(RUNNER_C, { mod: M, app: 501, env: { RT_START_READ: '1' } });
  const madeSha = ckC.headers['x-module-sha256'];
  check(ckC.status === 200 && madeSha !== M && sha256(ckC.body) === madeSha && ckC.headers['x-made-from'] === M && ckC.headers['x-wasm-runtime'] === hC.runtime
    && ckC.headers['x-wasm-check'] === 'started',
    'check on C: 200 with a made module, started (a start read on a dead data address that got no rows)', { status: ckC.status, json: ckC.json, headers: ckC.headers });
  if (ckC.status === 200) {
    const meta = metaOf(ckC.body);
    check(meta.v === 2 && meta.from === M && meta.runtime === hC.runtime && meta.entry === 'server.js', "check on C: the made module's meta names where it came from", meta);
    check(Buffer.compare(custom(ckC.body, 'usernode.files'), custom(dotted.body, 'usernode.files')) === 0
      && Buffer.compare(custom(ckC.body, 'usernode.inputs'), custom(dotted.body, 'usernode.inputs')) === 0, 'check on C: files and inputs go into the made module unchanged');
    // Kept by the platform under made/: C, restarted, takes it without making it again.
    fs.mkdirSync(path.join(MODULES, 'made'), { recursive: true });
    fs.writeFileSync(path.join(MODULES, 'made', `${M}.${hC.runtime}`), ckC.body);
    // A container's log outlives a restart: only what comes after counts.
    const [madeBefore, loadedBefore] = [runnerLines(C, 'made').length, runnerLines(C, 'module loaded').length];
    execFileSync('docker', ['restart', C], { stdio: 'ignore' });
    check(await waitHealthy(RUNNER_C), 'runtimes: C restarts');
    seen = moduleRequests().length;
    const again = await onProduction(RUNNER_C, M, '/info');
    check(again.status === 200 && jsonOf(again).host === 'runtime-b', 'runtimes: after a restart, C serves the stored made module', { status: again.status, body: jsonOf(again) });
    const sent = moduleRequests(seen).filter((r) => r.url === `/${M}`);
    check(sent.length === 1 && sent[0].sent === madeSha, 'runtimes: the endpoint sent the made module', sent);
    await sleep(300);
    check(runnerLines(C, 'made').slice(madeBefore).filter((l) => l.from === M).length === 0, 'runtimes: C did not make it again');
    const loaded = runnerLines(C, 'module loaded').slice(loadedBefore).filter((l) => l.mod === M);
    check(loaded.length === 1 && loaded[0].made === madeSha, 'runtimes: C loaded it as made', loaded);
  }

  // A made module that is not this one's (here A's own module stored for another): refused, made on C.
  const plain = await buildOn(RUNNER_A, rtProject({}));
  const P = plain.headers['x-module-sha256'];
  fs.writeFileSync(path.join(MODULES, P), plain.body);
  fs.writeFileSync(path.join(MODULES, 'made', `${P}.${hC.runtime}`), dotted.body);
  seen = moduleRequests().length;
  const wrong = await checkOn(RUNNER_C, { mod: P, app: 502 });
  check(wrong.status === 200 && wrong.headers['x-made-from'] === P && metaOf(wrong.body).from === P, 'runtimes: a wrong made module is refused and the module made on the runner', { status: wrong.status, json: wrong.json });
  const two = moduleRequests(seen).filter((r) => r.url === `/${P}`);
  check(two.length === 2 && two[0].runtime === hC.runtime && two[1].runtime === null && two[1].sent === P, 'runtimes: then fetched without the runtime', two);
  await sleep(300);
  check(runnerLines(C, 'a made module was refused; making it here').some((l) => l.mod === P), 'runtimes: C says why it refused the made module');

  // What the check refuses: a start that throws before any read (with what it printed), exits or makes no app.
  const thrown = await checkOn(RUNNER_A, { mod: M, env: { RT_THROW_START: '1', RT_SAY: 'starting rt' } });
  check(thrown.status === 422 && /rt start failed on purpose/.test(thrown.json && thrown.json.reason) && /starting rt/.test(thrown.json && thrown.json.log),
    'check: a start that throws before any read is 422 with the error and what it printed', thrown.json);
  // A start that fails only after a read got no rows (there is no database here) cannot be judged: 200, inconclusive.
  for (const [what, extra] of [['exits when a row it reads is missing', { RT_START_ROW: '1' }], ['throws after a read got no rows', { RT_START_READ: '1', RT_THROW_START: '1' }]]) {
    const r = await checkOn(RUNNER_A, { mod: M, env: extra });
    check(r.status === 200 && r.headers['x-wasm-check'] === 'inconclusive' && sha256(r.body) === M && r.headers['x-module-sha256'] === M && r.headers['x-made-from'] === M,
      `check: a start that ${what}: 200 inconclusive, with the module`, { status: r.status, json: r.json, check: r.headers['x-wasm-check'] });
    const why = String(r.headers['x-wasm-check-reason'] || '');
    check(why.length > 0 && why.length <= 300 && /^[\x20-\x7e]+$/.test(why) && (extra.RT_START_ROW ? /process\.exit\(1\)/ : /rt start failed on purpose/).test(why),
      `check: a start that ${what}: x-wasm-check-reason names the error`, why);
    out[extra.RT_START_ROW ? 'inconclusive_row' : 'inconclusive_throw'] = why;
  }
  // A start that runs past its time limit after a read got no rows: still 422.
  const looped = await checkOn(RUNNER_A, { mod: M, env: { RT_LOOP_AFTER_READ: '1' } });
  check(looped.status === 422 && looped.headers['x-wasm-check'] === undefined && /did not start/.test(looped.json && looped.json.reason),
    'check: a start past its time limit after a read got no rows is 422', { status: looped.status, json: looped.json });
  out.loop_after_read = looped.json && looped.json.reason;
  // Made on C (another runtime), an inconclusive start still answers the made module.
  const rowC = await checkOn(RUNNER_C, { mod: M, env: { RT_START_ROW: '1' } });
  check(rowC.status === 200 && rowC.headers['x-wasm-check'] === 'inconclusive' && rowC.headers['x-module-sha256'] === madeSha && metaOf(rowC.body).from === M,
    'check on C: an inconclusive start answers the made module', { status: rowC.status, json: rowC.json, check: rowC.headers['x-wasm-check'] });
  const exited = await checkOn(RUNNER_A, { mod: M, env: { RT_EXIT_START: '1' } });
  check(exited.status === 422 && /process\.exit\(3\)/.test(exited.json && exited.json.reason), 'check: a start that exits is 422', exited.json);
  // It reads first: no app made is 422 even after a read got no rows.
  const noApp = await buildOn(RUNNER_A, smallProject({
    'package.json': JSON.stringify({ name: 'no-app', main: 'server.js', dependencies: { pg: '^8' } }),
    'server.js': "const { Pool } = require('pg');\nnew Pool({ connectionString: process.env.DATABASE_URL }).query('SELECT 1 AS x').then((r) => console.log('nothing to serve, rows=' + r.rows.length));\n",
  }));
  if (check(noApp.status === 200, 'check: a project with no app builds', noApp.body.toString().slice(0, 300))) {
    const nm = noApp.headers['x-module-sha256'];
    fs.writeFileSync(path.join(MODULES, nm), noApp.body);
    const r = await checkOn(RUNNER_A, { mod: nm });
    check(r.status === 422 && r.headers['x-wasm-check'] === undefined && /no Express app/.test(r.json && r.json.reason) && /nothing to serve, rows=0/.test(r.json && r.json.log),
      'check: a start with no app is 422, even after a read got no rows', r.json);
  }
  const noToken = await checkOn(RUNNER_A, { mod: M }, null);
  check(noToken.status === 401, 'check: no token, 401', noToken.status);
  const badBody = await checkOn(RUNNER_A, '{"mod": 3');
  check(badBody.status === 400, 'check: a body that is not a check, 400', badBody.status);
  const notSha = await checkOn(RUNNER_A, { mod: 'abc' });
  check(notSha.status === 400, 'check: a mod that is not a SHA-256, 400', notSha.status);
  // An unknown module is 422, and remembered: the second check does not ask again.
  const unknownSha = crypto.randomBytes(32).toString('hex');
  seen = moduleRequests().length;
  const u1 = await checkOn(RUNNER_A, { mod: unknownSha });
  const u2 = await checkOn(RUNNER_A, { mod: unknownSha });
  check(u1.status === 422 && u2.status === 422, 'check: an unknown module, 422', [u1.json, u2.json]);
  check(moduleRequests(seen).filter((r) => r.url === `/${unknownSha}`).length === 1, 'runtimes: a failure is remembered (one fetch for two checks)');
  check((await health(RUNNER_A)).failures >= 1, '/health counts the failures remembered');

  // A version 1 module, built by the runner from before this change.
  let v1Module = null;
  if (process.env.RUNNER_OLD) {
    const OLD = process.env.RUNNER_OLD;
    const hOld = await health(OLD);
    out.old = { engine: hOld.engine, same_engine: hOld.engine === hA.engine };
    const v1 = await buildOn(OLD, rtProject({}));
    if (check(v1.status === 200, 'v1: the old runner builds', v1.body.toString().slice(0, 300))) {
      const V = v1.headers['x-module-sha256'];
      fs.writeFileSync(path.join(MODULES, V), v1.body);
      v1Module = { sha: V, bytes: v1.body };
      const meta = metaOf(v1.body);
      check(meta.v === undefined && meta.runtime === undefined && meta.entry === 'server.js', 'v1: its meta is version 1', meta);
      const a = { app: 503, ses: 503, mod: V, db: 'app_rt_staging_s503_000503_w' };
      const there = await wasmFetch(OLD, a, 'GET', '/info', 'alice');
      const here = await wasmFetch(RUNNER_A, a, 'GET', '/info', 'alice');
      check(there.status === 200 && here.status === 200 && here.text === there.text, 'v1: made again on A, it answers as on the old runner', { old: there, a: here });
      const ck = await checkOn(RUNNER_A, { mod: V });
      check(ck.status === 200 && ck.headers['x-made-from'] === V && metaOf(ck.body).from === V && metaOf(ck.body).runtime === hA.runtime, 'v1: the check on A answers a made module', { status: ck.status, json: ck.json });
      out.old.v1 = { bytes: v1.body.length, made_bytes: ck.body.length };
    }
    const v1dot = await buildOn(OLD, rtProject({ dot: true }));
    if (check(v1dot.status === 200, 'v1: the old runner builds the project with a dotfile', v1dot.body.toString().slice(0, 300))) {
      const D = v1dot.headers['x-module-sha256'];
      fs.writeFileSync(path.join(MODULES, D), v1dot.body);
      const ck = await checkOn(RUNNER_A, { mod: D });
      check(ck.status === 422 && /\.settings\.js/.test(ck.json && ck.json.reason), 'v1: a module whose dotfile it did not keep cannot be made: 422 naming it', ck.json);
      out.old.v1_dotfile = ck.json;
    }
    // What the old runner does with a version 2 module (reported, not checked).
    const v2 = await wasmFetch(OLD, { app: 504, ses: 504, mod: M, db: 'app_rt_staging_s504_000504_w' }, 'GET', '/info', 'alice');
    out.old.v2_module = { status: v2.status, body: v2.text.slice(0, 300) };
  }
  summary.runtimes = out;
  await platformSide({ M, moduleA: dotted.body, madeSha, hA, hC, v1Module });
}

// ---------------------------------------------------------------- 14: the platform's code against these runners

async function platformSide({ M, moduleA, madeSha, hA, hC, v1Module }) {
  const out = {};
  // The platform reads WASM_PROD_PASS_KEY when it needs production's runner token; here the test's pass key.
  process.env.WASM_PROD_PASS_KEY = passPem(KEYS);
  delete process.env.WASM_PASS_KEY;
  const platform = require(path.join(__dirname, '..', '..', '..', 'src', 'services', 'wasm-runtime.js'));
  const RUNNER_C = env('RUNNER_C');
  // 1. What made a module, read from the module itself.
  const meta = platform.moduleMeta(moduleA);
  check(meta && meta.v === 2 && meta.runtime === hA.runtime && meta.entry === 'server.js' && meta.from === undefined, "platform: moduleMeta reads the runner's v2 meta", meta);
  check(platform.moduleRuntime(moduleA) === hA.runtime, "platform: moduleRuntime is A's /health runtime", platform.moduleRuntime(moduleA));
  if (v1Module) {
    const m1 = platform.moduleMeta(v1Module.bytes);
    check(m1 && m1.v === undefined && m1.entry === 'server.js' && typeof m1.abi === 'number', 'platform: moduleMeta reads a version 1 meta', m1);
    check(platform.moduleRuntime(v1Module.bytes) === null, 'platform: moduleRuntime is null for a version 1 module');
  }
  // 2. checkModule on runner C (production's side, another runtime): the made module, started, the app sent.
  const ok = await platform.checkModule({ origin: RUNNER_C, mod: M, app: 501, env: { RT_WANT_APP: '501' }, runtime: hC.runtime });
  check(ok.ok === true && ok.runtime === hC.runtime && ok.made === true && ok.sha === madeSha && ok.check === 'started' && ok.checkReason === null
    && platform.moduleMeta(ok.bytes).from === M, 'platform: checkModule on C answers the made module, started', Object.assign({}, ok, { bytes: undefined }));
  const otherApp = await platform.checkModule({ origin: RUNNER_C, mod: M, app: 502, env: { RT_WANT_APP: '501' }, runtime: hC.runtime });
  check(otherApp.ok === false && otherApp.refused === true && /started as app 502/.test(otherApp.reason), 'platform: the app it sends reaches the app (another app id is seen)', otherApp);
  // 3. Inconclusive: passes, with the reason.
  const inc = await platform.checkModule({ origin: RUNNER_C, mod: M, app: 501, env: { RT_START_ROW: '1' }, runtime: hC.runtime });
  check(inc.ok === true && inc.check === 'inconclusive' && /process\.exit\(1\)/.test(inc.checkReason || ''), 'platform: checkModule takes an inconclusive start as a pass, with its reason', Object.assign({}, inc, { bytes: undefined }));
  // 4. A start that throws before any read: refused.
  const bad = await platform.checkModule({ origin: RUNNER_C, mod: M, app: 501, env: { RT_THROW_START: '1' }, runtime: hC.runtime });
  check(bad.ok === false && bad.refused === true && /rt start failed on purpose/.test(bad.reason), 'platform: checkModule refuses a start that throws before any read', bad);
  // The answer is checked against the runtime asked for, and a module of A's runtime is A's own.
  const wrongRuntime = await platform.checkModule({ origin: RUNNER_C, mod: M, app: 501, runtime: hA.runtime });
  check(wrongRuntime.ok === false && wrongRuntime.refused === false && /runtime/.test(wrongRuntime.reason), "platform: checkModule refuses an answer for another runtime than the one asked", wrongRuntime);
  if (v1Module) {
    const v1c = await platform.checkModule({ origin: RUNNER_C, mod: v1Module.sha, app: 503, runtime: hC.runtime });
    check(v1c.ok === true && v1c.made === true && v1c.runtime === hC.runtime && platform.moduleMeta(v1c.bytes).from === v1Module.sha, 'platform: checkModule on C makes a version 1 module again', Object.assign({}, v1c, { bytes: undefined }));
  }
  out.started = { made: ok.made, runtime: ok.runtime, check: ok.check };
  out.inconclusive = inc.checkReason;
  out.refused = bad.reason;
  summary.platform = out;
}

// ---------------------------------------------------------------- 10: a process for each app

async function health(base) {
  return JSON.parse((await request(base + '/health')).body.toString());
}

/** What an app's process may not do kills it, and only it. */
async function processes(get) {
  const one = { app: 701, db: 'app_demo_staging_s701_000701_w' };
  const two = { app: 702, db: 'app_demo_staging_s702_000702_w' };
  const h0 = await health(RUNNER_A);
  check(h0.ok === true && h0.locked_down === true, 'processes: the runner\'s app processes are locked down', h0);
  check((await get(RUNNER_A, '/crypto', one)).status === 200 && (await get(RUNNER_A, '/crypto', two)).status === 200, 'processes: two apps answer');
  const h1 = await health(RUNNER_A);
  check(h1.apps >= 2, 'processes: each app database has a process of its own', h1);
  const out = {};
  for (const hook of ['forbidden-open', 'forbidden-read-runner', 'forbidden-socket', 'forbidden-ptrace', 'exit-process']) {
    // Another app's request is in flight (an outside call of 300 ms) when this one's process goes.
    const inFlight = get(RUNNER_A, '/slowcount', two);
    await sleep(50);
    const r = await get(RUNNER_A, '/crypto', Object.assign({ headers: { 'x-usernode-test': hook } }, one));
    const other = await inFlight;
    const again = await get(RUNNER_A, '/crypto', one);
    const said = JSON.stringify(r.json);
    const want = hook === 'exit-process' ? /exit 134/ : /SIGSYS/;
    check(r.status === 500 && want.test(said), `processes: ${hook} ends the app's process`, r);
    check(other.status === 200, `processes: ${hook}: another app's request in flight is answered`, other);
    check(again.status === 200, `processes: ${hook}: the app's next request gets a new process`, again);
    out[hook] = { status: r.status, error: r.json && r.json.error, other_app: other.status, next: again.status };
  }
  summary.processes = out;
}

/** One app loops while another answers 50 requests a second, the runner held to one CPU. */
async function neighbour(get) {
  const runner = `${process.env.CONTAINER_PREFIX}-runner-a`;
  const cpus = execFileSync('docker', ['info', '--format', '{{.NCPU}}'], { encoding: 'utf8' }).trim();
  execFileSync('docker', ['update', '--cpuset-cpus', '0', runner]);
  try {
    const quiet = { app: 711, db: 'app_demo_staging_s711_000711_w' };
    const busy = { app: 712, db: 'app_demo_staging_s712_000712_w' };
    await get(RUNNER_A, '/crypto', quiet);
    await get(RUNNER_A, '/crypto', busy);
    const sample = async (seconds) => {
      const times = [];
      let failed = 0;
      const t0 = Date.now();
      const all = [];
      for (let i = 0; Date.now() - t0 < seconds * 1000; i++) {
        const wait = t0 + i * 20 - Date.now();
        if (wait > 0) await sleep(wait);
        const s = process.hrtime.bigint();
        all.push(get(RUNNER_A, '/crypto', quiet).then((r) => { if (r.status === 200) times.push(Number(process.hrtime.bigint() - s) / 1e6); else failed++; }));
      }
      await Promise.all(all);
      return { answered: times.length, failed, p50_ms: pct(times, 0.5), p99_ms: pct(times, 0.99) };
    };
    const alone = await sample(4);
    let stop = false;
    let spins = 0;
    const loops = Array.from({ length: 4 }, async () => { while (!stop) { await get(RUNNER_A, '/spin', busy); spins++; } });
    await sleep(300);
    const beside = await sample(4);
    stop = true;
    await Promise.all(loops);
    summary.neighbour = { cpus: 1, quiet_alone: alone, quiet_beside_four_loops: beside, loop_requests_ended: spins };
    check(beside.failed === 0 && beside.p99_ms < Math.max(50, alone.p99_ms * 5), 'bad neighbour: four loops in another app barely slow a quiet one', summary.neighbour);
  } finally {
    execFileSync('docker', ['update', '--cpuset-cpus', `0-${Number(cpus) - 1}`, runner]);
  }
}

// ---------------------------------------------------------------- 7: World Weather

const regionsOf = (j) => j.regions;
const wwWalk = [
  { name: 'the page', path: '/', user: 'alice', expect: 200 },
  { name: 'its script', path: '/app.js', expect: 200 },
  { name: 'the favicon (a file sent)', path: '/favicon.ico', expect: 200 },
  { name: 'health', path: '/health', expect: 200 },
  { name: 'countries (a data file)', path: '/api/regions', user: 'alice', expect: 200 },
  { name: 'France\'s regions (local names asked of the geocoder, then sorted)', path: '/api/regions/FR?lang=en', user: 'alice', expect: 200, order: regionsOf },
  { name: 'Indonesia\'s regions', path: '/api/regions/ID?lang=id', user: 'alice', expect: 200, order: regionsOf },
  { name: 'Brazil\'s regions', path: '/api/regions/BR?lang=en', user: 'alice', expect: 200, order: regionsOf },
  { name: 'Île-de-France\'s districts (a data file)', path: '/api/regions/FR/11', user: 'alice', expect: 200 },
  { name: 'Minas Gerais\'s 853 districts (a data file)', path: '/api/regions/BR/15', user: 'alice', expect: 200 },
  { name: 'a country that is not there', path: '/api/regions/XX', user: 'alice', expect: 404 },
  { name: 'weather in Paris (forecast and air quality)', path: '/api/weather?lat=48.8534&lon=2.3488&cc=FR', user: 'alice', expect: 200 },
  { name: 'weather in New York (and NWS alerts)', path: '/api/weather?lat=40.7128&lon=-74.006&cc=US', user: 'alice', expect: 200 },
  { name: 'weather, bad coordinates', path: '/api/weather?lat=999&lon=0', user: 'alice', expect: 400 },
  { name: 'search', path: '/api/geocode?q=Paris&lang=en', user: 'alice', expect: 200 },
  { name: 'search with filler words (falls back, sequential calls)', path: '/api/geocode?q=Sinjai%20selatan%20kab%20sinjai%20indonesia', user: 'alice', expect: 200 },
  { name: 'search too short', path: '/api/geocode?q=P', user: 'alice', expect: 400 },
  { name: 'a place', path: '/api/place?id=2988507&lang=en', user: 'alice', expect: 200 },
  { name: 'a place the geocoder does not know', path: '/api/place?id=1', user: 'alice', expect: 404 },
  { name: 'save a favorite', method: 'PUT', path: '/api/favorites/2988507', user: 'alice', body: { lang: 'en' }, expect: 200 },
  { name: 'the favorites', path: '/api/favorites', user: 'alice', expect: 200 },
  { name: 'someone else\'s favorites', path: '/api/favorites', user: 'bob', expect: 200 },
  { name: 'remove it', method: 'DELETE', path: '/api/favorites/2988507', user: 'alice', expect: 200 },
  { name: 'signed out', path: '/api/regions', expect: 401 },
];

async function providerStats(reset) {
  const r = await request(env('PROVIDER_STATS') + (reset ? '/__reset' : '/__stats'), { method: reset ? 'POST' : 'GET' });
  return JSON.parse(r.body.toString());
}

/** One weather request at fresh coordinates: its time and the most provider calls in flight at once. */
async function overlap(twin, lat, lon, cc) {
  const a = APPS.ww;
  await providerStats(true);
  const r = await call(twin, a, { path: `/api/weather?lat=${lat}&lon=${lon}&cc=${cc}`, user: 'alice' });
  const st = await providerStats(false);
  return { status: r.status, ms: Math.round(r.ms * 10) / 10, provider_calls: st.requests, most_at_once: st.most };
}

async function worldWeather() {
  await build('ww');
  await setup('ww');
  await walk('ww', wwWalk);
  const fr = { node: await overlap('node', 43.6047, 1.4442, 'FR'), wasm: await overlap('wasm', 43.6147, 1.4542, 'FR') };
  const us = { node: await overlap('node', 34.0522, -118.2437, 'US'), wasm: await overlap('wasm', 34.0622, -118.2537, 'US') };
  summary.ww_overlap = { two_calls: fr, three_calls: us };
  check(fr.wasm.most_at_once === 2 && us.wasm.most_at_once === 3, 'World Weather: the provider calls of one request overlap on Wasm', summary.ww_overlap);
}

// ---------------------------------------------------------------- 8: time and CPU per request

const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 32 });
// An event stream read as it arrives: waitFor(re, ms) resolves true once its
// text matches, false after `ms`; close() ends it.
function openStream(url, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    let text = '';
    let ended = false;
    const waiters = [];
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers, agent: false }, (res) => {
      res.on('data', (c) => { text += c.toString(); waiters.slice().forEach((w) => w()); });
      res.on('end', () => { ended = true; waiters.slice().forEach((w) => w()); });
      res.on('error', () => { ended = true; });
      resolve({
        status: res.statusCode,
        type: res.headers['content-type'],
        text: () => text,
        ended: () => ended,
        close: () => req.destroy(),
        waitFor: (re, ms) => new Promise((done) => {
          if (re.test(text)) return done(true);
          const check = () => { if (re.test(text)) { finish(true); } else if (ended) { finish(false); } };
          const timer = setTimeout(() => finish(false), ms);
          function finish(v) { clearTimeout(timer); const i = waiters.indexOf(check); if (i >= 0) waiters.splice(i, 1); done(v); }
          waiters.push(check);
        }),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function requestKA(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, agent: keepAlive }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cpuUsec(container) {
  const t = execFileSync('docker', ['exec', container, 'cat', '/sys/fs/cgroup/cpu.stat'], { encoding: 'utf8' });
  return Number(/usage_usec (\d+)/.exec(t)[1]);
}
const pct = (xs, p) => { const v = xs.slice().sort((a, b) => a - b); return Math.round(v[Math.min(v.length - 1, Math.floor(v.length * p))] * 100) / 100; };

/** `rate` requests a second for `seconds`, each sent on time whatever the others do. */
async function measure(label, twin, a, pathFor, containers) {
  const rate = 50;
  const n = rate * Number(process.env.BENCH_SECONDS || 20);
  const token = mintToken(KEYS, a.app, 7, 'alice');
  const headersFor = () => twin === 'node' ? { 'x-usernode-token': token }
    : { 'x-usernode-token': token, 'x-usernode-pass': mintPass(KEYS, { app: a.app, ses: a.ses, mod: a.mod, db: a.db, user: 7, env: envFor(a) }) };
  const base = twin === 'node' ? a.node : RUNNER_A;
  // A pass for every request, signed beforehand, as the gate signs one each time.
  const headers = Array.from({ length: n }, headersFor);
  for (let i = 0; i < 20; i++) await requestKA(base + pathFor(-1 - i), headersFor());
  const before = containers.map(cpuUsec);
  const times = [];
  const codes = [];
  const t0 = Date.now();
  const all = [];
  for (let i = 0; i < n; i++) {
    const wait = t0 + (i * 1000) / rate - Date.now();
    if (wait > 0) await sleep(wait);
    const s = process.hrtime.bigint();
    all.push(requestKA(base + pathFor(i), headers[i]).then((c) => { codes.push(c); times.push(Number(process.hrtime.bigint() - s) / 1e6); }, () => codes.push(0)));
  }
  await Promise.all(all);
  const after = containers.map(cpuUsec);
  const cpu = {};
  containers.forEach((c, i) => { cpu[c.replace(/^.*?-(?=runner|data|pg|node)/, '')] = Math.round(((after[i] - before[i]) / 1000 / n) * 1000) / 1000; });
  const ok = codes.filter((c) => c === 200).length;
  check(ok === n, `bench ${label} on ${twin}: every request answered 200`, { ok, n });
  return { requests: n, ok, wall_ms: { p50: pct(times, 0.5), p95: pct(times, 0.95) }, cpu_ms_per_request: cpu };
}

async function bench() {
  const P = process.env.CONTAINER_PREFIX;
  const runner = [`${P}-runner-a`, `${P}-data`, `${P}-pg`];
  const out = {};
  const g = APPS.grocery;
  out['grocery: the list read'] = {
    node: await measure('grocery list', 'node', g, () => '/api/list', [`${P}-node-grocery`, `${P}-pg`]),
    wasm: await measure('grocery list', 'wasm', g, () => '/api/list', runner),
  };
  if (APPS.ww) {
    const w = APPS.ww;
    const nodeC = [`${P}-node-ww`];
    const wasmC = [`${P}-runner-a`];
    const routes = {
      'countries': () => '/api/regions',
      'France\'s regions (13 local names asked)': () => '/api/regions/FR?lang=en',
      'Île-de-France\'s districts': () => '/api/regions/FR/11',
      'Minas Gerais\'s 853 districts': () => '/api/regions/BR/15',
      'weather, one place (Node answers from its cache)': () => '/api/weather?lat=48.8534&lon=2.3488&cc=FR',
      // A place no request asked for before (Node's cache key is the place to 0.01°).
      'weather, a new place each time': (k) => `/api/weather?lat=${((((k % 100) + 100) % 100) * 0.5 - 25).toFixed(2)}&lon=${(Math.floor(k / 100) * 0.37 - 150).toFixed(2)}&cc=FR`,
    };
    for (const [label, pathFor] of Object.entries(routes)) {
      const route = label.startsWith('weather, a new') ? (twin) => (i) => pathFor(twin === 'node' ? 10000 + i : 30000 + i) : () => pathFor;
      out['ww: ' + label] = {
        node: await measure(label, 'node', w, route('node'), nodeC),
        wasm: await measure(label, 'wasm', w, route('wasm'), wasmC),
      };
    }
  }
  summary.bench = {
    mode: Number(process.env.WARM_A || 0) > 0 ? `warm (WASM_WARM=${process.env.WARM_A})` : 'fresh',
    rate_per_s: 50, seconds: Number(process.env.BENCH_SECONDS || 20),
    machine: 'Docker Desktop on this Mac (arm64); cpu from each container\'s cgroup (the runner\'s app processes included)', results: out,
    memory: await memory(),
  };
}

/** The memory of every process in the container (PSS: shared pages divided among those that map them), in KiB. */
function pssKb(container) {
  // Privileged: every runner process is not dumpable, so reading its figures takes ptrace rights.
  const t = execFileSync('docker', ['exec', '--privileged', '-u', '0', container, 'sh', '-c', 'cat /proc/[0-9]*/smaps_rollup 2>/dev/null | grep "^Pss:"'], { encoding: 'utf8' });
  return t.split('\n').filter(Boolean).reduce((sum, l) => sum + Number(/(\d+)/.exec(l)[1]), 0);
}

/** The runner's memory before and after requests for many apps of one module (each its own process), and their first requests' times. */
async function memory() {
  const runner = `${process.env.CONTAINER_PREFIX}-runner-a`;
  const out = {};
  const each = async (label, a, path, count, firstApp) => {
    const before = pssKb(runner);
    const first = [];
    const second = [];
    for (let i = 0; i < count; i++) {
      const headers = () => ({ 'x-usernode-pass': mintPass(KEYS, { app: firstApp + i, ses: a.ses, mod: a.mod, db: a.db, user: 7, env: envFor(a) }), 'x-usernode-token': mintToken(KEYS, firstApp + i, 7, 'alice') });
      for (const times of [first, second]) {
        const t0 = process.hrtime.bigint();
        const r = await request(RUNNER_A + path, { headers: headers() });
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
        check(r.status === 200, `memory: ${label} answers`, r.status);
      }
    }
    const after = pssKb(runner);
    out[label] = {
      apps: count, pss_mb_before: Math.round(before / 102.4) / 10, pss_mb_after: Math.round(after / 102.4) / 10, mb_per_app: Math.round(((after - before) / count / 1024) * 100) / 100,
      first_request_ms: { p50: pct(first, 0.5), max: pct(first, 1) }, second_request_ms: { p50: pct(second, 0.5), max: pct(second, 1) },
      processes: (await health(RUNNER_A)).apps,
    };
  };
  await each('grocery list, /api/list', APPS.grocery, '/api/list', 20, 9000);
  if (APPS.ww) await each('World Weather, /api/regions/BR/15 (853 districts kept)', APPS.ww, '/api/regions/BR/15', 10, 9100);
  return out;
}

(async () => {
  try {
    await build('grocery');
    await build('signup');
    await refusedBuild();
    await stylesheetBuilds();
    await setup('grocery');
    await setup('signup');
    // A preview pass whose database is not a twin is refused by the runner before the app runs
    // (main.rs, since the production switch); the data service would refuse its queries too.
    const bad = await request(`${RUNNER_A}/api/list`, { headers: { 'x-usernode-pass': mintPass(KEYS, { app: 201, ses: 301, mod: APPS.grocery.mod, db: 'postgres', user: 7 }), 'x-usernode-token': mintToken(KEYS, 201, 7, 'alice') } });
    check(bad.status === 502 && /pass refused/.test(bad.body), 'a pass naming a database that is not a twin: the runner refuses it', `${bad.status} ${bad.body}`);
    // A pass edited after signing (another app) keeps its old signature: refused.
    const good = mintPass(KEYS, { app: 201, ses: 301, mod: APPS.grocery.mod, db: APPS.grocery.db });
    const [, sig] = good.split('.');
    const edited = Buffer.from(JSON.stringify(Object.assign(JSON.parse(Buffer.from(good.split('.')[0], 'base64url')), { app: 999 }))).toString('base64url') + '.' + sig;
    const forged = await request(`${RUNNER_A}/api/list`, { headers: { 'x-usernode-pass': edited } });
    check(forged.status === 502, 'an edited pass is refused with 502', forged.status);
    const none = await request(`${RUNNER_A}/api/list`);
    check(none.status === 502, 'no pass: 502', none.status);
    const unknown = await request(`${RUNNER_A}/api/list`, { headers: { 'x-usernode-pass': mintPass(KEYS, { app: 201, ses: 301, mod: 'f'.repeat(64), db: APPS.grocery.db }) } });
    check(unknown.status === 502, 'an unknown module: 502', unknown.status);
    await walk('grocery', groceryWalk);
    await walk('signup', signupWalk);
    await killTest();
    await race('node');
    await race('wasm');
    await demo();
    await engines();
    await appState();
    await runtimes();
    if (APPS.ww) await worldWeather();
    if (process.env.BENCH === '1') await bench();
  } catch (e) {
    failures.push('crashed: ' + (e.stack || e));
  }
  summary.known_differences = known;
  summary.failures = failures;
  console.log(JSON.stringify(summary, null, 2));
  process.exit(failures.length ? 1 : 0);
})();
