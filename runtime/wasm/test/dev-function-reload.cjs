'use strict';

// Run in a disposable Homeroom worker after start-inloop-db.sh, with
// INLOOP_DATABASE_URL set. The CLI, compiler, database and watcher all run
// inside the worker. A single live connection spans the whole measurement.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

async function until(check, label) {
  const deadline = performance.now() + 60_000;
  do {
    if (await check()) return;
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

async function measure() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'function-reload-'));
  const root = path.join(dir, 'notes');
  const cli = 'social-vibecoding';
  execFileSync(cli, ['app', 'new', root]);
  const manifestFile = path.join(root, 'dapp.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  manifest.functions.stats.input['save?'] = 'bool';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const file = path.join(root, 'functions/stats.js');
  const stats = fs.readFileSync(file, 'utf8').replace('export default async function stats', 'async function stats');
  const save = revision => fs.writeFileSync(file, stats + `
export default async (input, ctx) => {
  if (input.save) await ctx.db.query("INSERT INTO notes (body) VALUES ($1)", ["revision ${revision}"]);
  return { stats: await stats(input, ctx), revision: ${revision} };
};`);
  save(0);
  const dev = spawn(cli, ['app', 'dev', root, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  dev.stdout.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => dev.once('exit', resolve));
  const ctrl = new AbortController();
  try {
    await until(() => {
      if (dev.exitCode != null) throw new Error('app dev exited: ' + output);
      return /Serving .* at http:\/\/127\.0\.0\.1:\d+/.test(output);
    }, 'app dev');
    const api = output.match(/Serving .* at (http:\/\/127\.0\.0\.1:\d+)/)[1] + '/_homeroom/v1';
    const call = async save => {
      const res = await fetch(api + '/f/stats', { method: 'POST', body: JSON.stringify({ save }), signal: AbortSignal.timeout(10000) });
      const result = await res.json();
      assert.equal(res.status, 200, JSON.stringify(result));
      return result;
    };
    const live = await fetch(api + '/live', { signal: ctrl.signal });
    assert.equal(live.status, 200);
    let events = '';
    const reading = (async () => {
      for await (const chunk of live.body) events += Buffer.from(chunk).toString();
    })();
    reading.catch(() => {}); // Aborted at teardown.
    await until(() => events.includes('retry:'), 'the live stream');
    assert.equal((await call(false)).revision, 0);
    const samples = [];
    for (let revision = 1; revision <= 20; revision++) {
      const start = performance.now();
      save(revision);
      await until(async () => (await call(false)).revision === revision, 'revision ' + revision);
      samples.push(Math.round(performance.now() - start));
      const mark = events.length;
      const saved = await call(true);
      assert.equal(saved.revision, revision);
      await until(() => events.slice(mark).includes('event: change'), 'the commit notification');
    }
    const rows = await (await fetch(api + '/t/notes')).json();
    assert.equal(rows.rows.length, samples.length);
    const ordered = [...samples].sort((a, b) => a - b);
    console.log(JSON.stringify({ arch: process.arch, samplesMs: samples, medianMs: (ordered[9] + ordered[10]) / 2,
      p95Ms: ordered[18], minMs: ordered[0], maxMs: ordered[19], notifiedCommits: samples.length }));
  } finally {
    ctrl.abort();
    dev.kill('SIGTERM');
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

measure().catch(err => { console.error(err); process.exitCode = 1; });
