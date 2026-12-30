#!/usr/bin/env node
'use strict';

// Live rooms, whole: the data service, two runners, two app gates
// (scripts/app-gate.js) and the page's own SDK, on a Postgres of its own,
// while runners are stopped, killed and frozen and the gates disagree about
// who has a room. What it holds the platform to: an action somebody was told
// is saved is saved, once; nothing else is.
//
//   PG_URL=postgres://…  HOMEROOM_WASM_BIN_DIR=<binaries, engines and guest>
//   node runtime/wasm/test/rooms-check.js [kill|stop|freeze|split|release …]
//
// Each part has rooms, a database and runners of its own, so they may run
// at once (PART=2 moves the addresses). Linux only: the two runners are two loopback addresses.

const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const SRC = path.join(__dirname, '../../../src');
const { passClaims } = require(path.join(SRC, 'shared/pass-claims'));
const { canonicalJson } = require(path.join(SRC, 'framework2/declarations'));
const F = require(path.join(SRC, 'framework2/server-functions'));
const D = require(path.join(SRC, 'framework2/declarations'));
const functionsModule = require(path.join(SRC, 'framework2/functions-module'));
const routes = require(path.join(SRC, 'framework2/routes'));
const { createGate } = require('../../../scripts/app-gate');

const PART = Number(process.env.PART || 1);
const SECONDS = Number(process.env.SECONDS || 40);
// Between one trouble and the next. 8000 lets everybody settle, which says how long one takes; the default is one on top of the other.
const GAP = Number(process.env.GAP || 150);
const BIN = process.env.HOMEROOM_WASM_BIN_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const MANIFEST = { name: 'Rooms', tables: {
  matches: { preset: 'owner', columns: { name: { type: 'text', required: true } } },
  tally: { preset: 'members', columns: { match: { type: 'ref', to: 'matches', required: true }, person: { type: 'text', required: true }, n: { type: 'int', required: true } } },
} };
const roomFile = (version) => `import { room } from 'homeroom/server';
export const game = room({
  on: 'matches', ticksPerSecond: 20, version: ${version},
  live: { up: { type: 'bool' } },
  start: () => ({ n: 0, by: {} as Record<string, number>, time: 0, code: ${version} }),
  upgrade: (old) => ({ ...old, code: ${version} }),
  tick(state, { seconds, players }) { state.time += seconds; for (const p of players) if (p.live.up) state.time += 0; },
  actions: { add: { input: { by: { type: 'int', required: true } }, async run(state, { input, row, db, player }) {
    state.n += 1; state.by[player.username] = (state.by[player.username] ?? 0) + input.by;
    await db.query('INSERT INTO tally (match, person, n) VALUES ($1, $2, $3)', [row.id, player.username, state.n]);
    return state.n;
  } } },
});
`;

async function main(mode) {
  if (!BIN || !process.env.PG_URL) throw new Error('PG_URL and HOMEROOM_WASM_BIN_DIR are needed');
  const { applyProject, dropDatabase } = await import(path.join(SRC, 'framework2/dev-host/database.ts'));
  const { homeroomFor, closeLive } = await import(path.join(SRC, 'framework2/dev-host/node-sdk.ts'));
  const { Client } = await import(path.join(SRC, 'framework2/dev-host/postgres.ts'));
  const db = `app_rooms_${mode}_${crypto.randomBytes(3).toString('hex')}`;
  const secret = crypto.randomBytes(32).toString('hex');
  const token = crypto.randomBytes(32).toString('hex');
  const keys = crypto.generateKeyPairSync('ed25519');
  const pubkey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const pg = new URL(process.env.PG_URL);

  // ---------------------------------------------------- the services
  const children = new Set();
  let over = false;
  const trouble = [];
  const counts = new Map();
  function start(name, env, ready) {
    const child = spawn(path.join(BIN, name), [], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    const up = new Promise((resolve, reject) => {
      child.once('exit', (c, s) => reject(new Error(`${name} exited (${s || c})`)));
      createInterface({ input: child.stderr }).on('line', (line) => {
        let e; try { e = JSON.parse(line); } catch { trouble.push(line); return; }
        counts.set(e.msg, (counts.get(e.msg) || 0) + 1);
        if (e.msg === ready) resolve(e);
        else if (process.env.VERBOSE || (['error'].includes(e.lvl) || ['room failed', 'room output', 'room action refused'].includes(e.msg))) trouble.push(line);
      });
    });
    up.catch(() => {});
    return { child, up };
  }
  const files = new Map();
  const listen = (s) => new Promise((r) => { s.listen(0, '127.0.0.1', () => r(s.address().port)); });
  const control = http.createServer((req, res) => {
    const body = files.get((req.url || '').split('/').pop());
    if (!body || req.headers.authorization !== `Bearer ${token}`) return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': typeof body === 'string' ? 'application/json' : 'application/wasm' }).end(body);
  });
  const platformUrl = `http://127.0.0.1:${await listen(control)}`;
  const data = await start('wasm-data', { WASM_PASS_PUBKEY: pubkey, WASM_DATA_MODE: 'production', WASM_DB_SECRET: secret, WASM_BIND_ADDR: '127.0.0.1',
    PORT: '0', DSVC_WATCH_PORT: '0', WASM_PG_HOST: pg.hostname, WASM_PG_PORT: pg.port || '5432' }, 'data service listening').up;
  const PORT = 4300 + PART;
  const runners = [`127.0.${PART}.2`, `127.0.${PART}.3`].map((addr) => ({ addr, child: null, ready: false, starts: 0 }));
  async function run(r) {
    while (!over) {
      const { child, up } = start('wasm-runner', { WASM_PROD_PASS_PUBKEY: pubkey, WASM_PROD_DATA_ADDR: `127.0.0.1:${data.port}`, WASM_DATA_WATCH_PORT: String(data.watch_port),
        WASM_BIND_ADDR: r.addr, PORT: String(PORT), WORKERS: '2', WASM_RUNNER_TOKEN: token, PLATFORM_INTERNAL_URL: platformUrl, WASM_MODULE_URL: `${platformUrl}/internal/wasm/modules`,
        WASM_GUEST_DIR: path.join(BIN, 'guest'), WASM_PLUGIN: path.join(BIN, 'plugin.wasm'), WASM_PLUGIN_INTL: path.join(BIN, 'plugin-intl.wasm'), WASM_ESBUILD: path.join(BIN, 'esbuild'),
        WASM_SPARES: '1', WASM_WARM_BUDGET_MB: '128', WASM_STATE_BUDGET_MB: '16', WASM_APP_MAX_REQUESTS: '200' }, 'runner listening');
      r.child = child; r.starts += 1;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      await up.then(() => { r.ready = true; }, () => {});
      await gone;
      r.ready = false;
    }
  }
  runners.forEach((r) => { run(r).catch((e) => trouble.push(String(e))); });
  const bothReady = async () => { while (!runners.every((r) => r.ready)) await sleep(20); };
  await bothReady();

  // ---------------------------------------------------- a release
  let release = null;
  async function publish(version) {
    const sources = new Map([[`src/game.room.ts`, roomFile(version)]]);
    const got = F.readDeclarations(MANIFEST, [...sources.keys()], (p) => sources.get(p));
    if (!got.ok) throw new Error(got.problems.join('\n'));
    const declHash = String(D.declarationsHash(got.declarations));
    await applyProject({ serverUrl: process.env.PG_URL, db, password: crypto.createHmac('sha256', secret).update(db).digest('hex'), project: { declarations: got.declarations, declHash } });
    const code = [...sources].map(([p, s]) => ({ path: p, content: Buffer.from(s) }));
    const res = await fetch(`http://${runners[0].addr}:${PORT}/_wasm/build`, { method: 'POST', body: await functionsModule.archive(code, got.files),
      headers: { ...functionsModule.HEADERS, authorization: `Bearer ${token}`, 'content-type': 'application/gzip' } });
    if (!res.ok) throw new Error(await res.text());
    const module_ = Buffer.from(await res.arrayBuffer());
    files.set(declHash, canonicalJson(got.declarations));
    files.set(sha(module_), module_);
    release = { seq: (release?.seq || 0) + 1, declHash, moduleHash: sha(module_) };
  }
  await publish(1);

  // ---------------------------------------------------- the platform's answers, and the gates
  const blocked = new Set();
  const platform = http.createServer((req, res) => {
    const uri = String(req.headers['x-forwarded-uri']);
    const q = new URL(uri, 'http://a.test').searchParams;
    const who = q.get('x-homeroom-dev-as') || req.headers['x-homeroom-dev-as'];
    if (blocked.has(who)) return res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":{"code":"forbidden","message":"Not a member any more."}}');
    const kind = routes.kindOf(uri);
    const id = 1 + parseInt(sha(who).slice(0, 8), 16);
    const claims = passClaims({ appId: 1, ses: 0, db, scope: 'room', declHash: release.declHash, moduleHash: release.moduleHash, release: release.seq, userId: id, username: who, role: 'member' });
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return res.writeHead(200, { 'x-usernode-framework': '2', 'x-usernode-kind': kind, 'x-usernode-release': String(release.seq), 'x-usernode-api-oldest': '1', 'x-usernode-upstream': 'rooms',
      'x-usernode-pass': `${body}.${crypto.sign(null, Buffer.from(body), keys.privateKey).toString('base64url')}` }).end('ok');
  });
  const platformAt = `http://127.0.0.1:${await listen(platform)}`;
  const only = [null, null];
  const gates = [];
  for (const i of [0, 1]) {
    const gate = createGate({ platformUrl: platformAt, upstreamPort: PORT, resolveUpstream: () => ({ host: runners[0].addr, port: PORT }), roomRenewMs: 1000, log: { warn() {}, error() {} },
      resolveRunners: async () => (only[i] ? [only[i]] : runners.filter((r) => r.ready).map((r) => r.addr)) });
    gates.push(`http://127.0.0.1:${await listen(gate)}`);
  }

  // ---------------------------------------------------- people
  const sql = new Client({ connectionString: Object.assign(new URL(process.env.PG_URL), { pathname: `/${db}` }).href });
  await sql.connect();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(Number((await sql.query("INSERT INTO matches (name, owner_id) VALUES ('m', 1) RETURNING id")).rows[0].id));
  const people = ['ana', 'ben', 'cleo', 'dan'];
  const told = new Map(); const waits = []; const backs = []; const rewinds = []; let refused = 0; let go = true;
  const seats = ids.flatMap((id) => people.map((who, i) => ({ id, who, link: homeroomFor(gates[i % 2], { headers: { 'x-homeroom-dev-as': who } }).room('game', id) })));
  const loops = seats.map(async ({ id, who, link }) => {
    let lost = 0; let time = 0;
    link.subscribe(() => {
      const s = link.get();
      if (!s.connected && !lost) { lost = performance.now(); return; }
      if (s.connected) {
        if (lost) { backs.push(performance.now() - lost); rewinds.push(time - s.state.time); lost = 0; }
        time = s.state.time;
      }
    });
    const mine = { n: 0, sum: 0, answers: [] };
    told.set(`${id}/${who}`, mine);
    while (go) {
      const by = 1 + Math.floor(Math.random() * 1000);
      const t = performance.now();
      link.live({ up: by % 2 === 0 });
      try { mine.answers.push(await link.act('add', { by })); } catch (e) { refused += 1; trouble.push(`refused: ${e.code} ${e.message}`); if (!go) break; await sleep(100); continue; }
      waits.push(performance.now() - t);
      mine.n += 1; mine.sum += by;
      await sleep(80 + Math.random() * 80);
    }
  });
  await sleep(1000);
  waits.length = 0; backs.length = 0; rewinds.length = 0;

  // ---------------------------------------------------- what goes wrong
  const until = performance.now() + SECONDS * 1000; let done = 0; const extra = {};
  while (performance.now() < until) {
    await bothReady();
    await sleep(GAP + Math.random() * 500);
    const r = runners[Math.floor(Math.random() * 2)];
    if (mode === 'kill') r.child.kill('SIGKILL');
    // As a release replaces one: off the list, and stopped a little after.
    else if (mode === 'stop') { r.ready = false; await sleep(200); r.child.kill('SIGTERM'); await new Promise((ok) => r.child.once('exit', ok)); }
    else if (mode === 'freeze') { const { child } = r; child.kill('SIGSTOP'); r.ready = false; await sleep(300);
      // Some come back while it sleeps, and find the room at the other runner. It wakes thinking it still has it.
      for (const s of seats) if (Math.random() < 0.5) s.link.cut();
      await sleep(2700 + Math.random() * 1500); child.kill('SIGCONT'); r.ready = true; await sleep(500); } else if (mode === 'split') {
      // The gates disagree: half of each room's people arrive at the other runner.
      only[0] = runners[0].addr; only[1] = runners[1].addr;
      for (const s of seats) if (Math.random() < 0.7) s.link.cut();
      await sleep(600 + Math.random() * 600);
      only[0] = null; only[1] = null;
      await sleep(400);
    } else if (mode === 'release') {
      await publish(2 + done);
      const seen = await waitFor(() => seats.every((s) => s.link.get().state?.code === 1 + done + 1), 8000);
      if (!seen) trouble.push(`not everybody is on release ${release.seq}`);
      await sleep(1000);
    }
    done += 1;
  }
  async function waitFor(test, ms) { const end = performance.now() + ms; while (performance.now() < end) { if (test()) return true; await sleep(20); } return false; }
  go = false;
  await bothReady();
  const stuck = await Promise.race([Promise.all(loops).then(() => 0), sleep(20000).then(() => 'some are still waiting')]);

  // Somebody who may no longer be here is out at the gate's next question.
  const dan = seats.filter((s) => s.who === 'dan');
  await waitFor(() => dan.every((s) => s.link.get().connected), 5000);
  const t = performance.now();
  blocked.add('dan');
  const out = await waitFor(() => dan.every((s) => s.link.get().error?.code === 'forbidden'), 5000);
  extra.outMs = out ? Math.round(performance.now() - t) : 'never';

  // ---------------------------------------------------- the count
  await sleep(1500);
  const bad = [];
  const states = new Map((await sql.query("SELECT * FROM _homeroom_rooms WHERE room = 'game'")).rows.map((r) => [Number(r.row ?? r.row_id), r.state]));
  for (const id of ids) {
    const rows = (await sql.query('SELECT person, n FROM tally WHERE match = $1 ORDER BY id', [id])).rows;
    const raw = states.get(id); const state = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const mine = people.map((p) => told.get(`${id}/${p}`));
    const sum = mine.reduce((a, m) => a + m.n, 0);
    if (rows.length !== sum || state?.n !== sum) bad.push(`room ${id}: ${sum} told, ${rows.length} rows, ${state?.n} in its state`);
    if (new Set(rows.map((r) => Number(r.n))).size !== rows.length) bad.push(`room ${id}: a number twice`);
    people.forEach((p, i) => {
      if ((state?.by[p] || 0) !== mine[i].sum) bad.push(`room ${id}: ${p} was told ${mine[i].sum}, and ${state?.by[p]} is saved`);
      const had = new Set(rows.filter((r) => r.person === p).map((r) => Number(r.n)));
      if (mine[i].answers.some((n) => !had.has(n))) bad.push(`room ${id}: ${p} was told a number nobody saved`);
    });
  }
  const at = (v, q) => { const s = [...v].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * q))]) : null; };
  const acted = [...told.values()].reduce((a, m) => a + m.n, 0);
  log(JSON.stringify({ mode, times: done, told: acted, refused, stuck, wrong: bad.length, ...extra, answerMs: [at(waits, 0.5), at(waits, 0.95), at(waits, 1)],
    backMs: [backs.length, at(backs, 0.5), at(backs, 0.95), at(backs, 1)], rewindMs: [at(rewinds.map((x) => x * 1000), 0.5), at(rewinds.map((x) => x * 1000), 1)], starts: runners.map((r) => r.starts) }));
  for (const b of bad.slice(0, 8)) log('WRONG', b);
  for (const l of trouble.slice(0, Number(process.env.VERBOSE || 8))) log('said', l.slice(0, 400));
  if (process.env.VERBOSE) log(JSON.stringify(Object.fromEntries(counts)));
  over = true;
  closeLive();
  await sql.end();
  for (const c of children) c.kill('SIGKILL');
  await dropDatabase({ serverUrl: process.env.PG_URL, db }).catch(() => {});
  return !(bad.length || refused || stuck || !out);
}

(async () => {
  let ok = true;
  for (const mode of process.argv.slice(2).length ? process.argv.slice(2) : ['kill', 'stop', 'freeze', 'split', 'release']) ok = await main(mode) && ok;
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
