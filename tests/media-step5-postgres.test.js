'use strict';

// Media storage, step 5 (media-captures-and-request-pictures.sql): the
// review loop's screenshots, a bench trial's and a request's pictures, while
// their bytes move to the media store one row at a time. Exactly one of a
// row's key and bytes is set; every reader reads either; the store's
// cleanup keeps an object a row of these tables still names.
//
// Skips when no PostgreSQL is reachable, unless TEST_DATABASE_URL insists.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { Pool } = require('pg');
const media = require('../src/services/media-store');
const { useMemoryMedia, fixtureKey } = require('./lib/media-store');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const png = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`step five ${n}`)]);
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hex = () => crypto.randomBytes(16).toString('hex');

test('step 5 tables hold a key or bytes, and every reader reads both', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 10000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = `media_step5_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  pool.on('error', () => {});
  t.after(async () => { await pool.end(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); });
  const store = useMemoryMedia(t, { now: () => 0 });
  // Objects a subtest deleted on purpose, to see a reader fail.
  const lost = new Set();

  const { rows: [user] } = await pool.query("INSERT INTO users (username, password) VALUES ('stepfive', 'x') RETURNING id");
  const { rows: [app] } = await pool.query(
    "INSERT INTO apps (name, slug, status, repo_url) VALUES ('Five', 'five', 'running', 'https://github.com/o/five') RETURNING id");
  const { rows: [run] } = await pool.query(
    "INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict) VALUES ($1, 1, 'live', 'ready') RETURNING id", [app.id]);
  // A bench trial, the shortest way the schema allows one.
  const suites = require('../src/services/bench/suites');
  const { suite } = await suites.createSuite(pool, { name: 'step five' });
  await require('../src/services/homeroom-bot-snapshots').recordSnapshot(pool, {
    runId: run.id, stage: 'build', appId: app.id, issueNumber: 1, texts: { seed: 'Issue #1: Five', prompt: 'p' },
  });
  const { task } = await suites.addTaskFromRun(pool, { suiteId: suite.id, runId: run.id, stage: 'build' });
  const { rows: [benchRun] } = await pool.query(
    `INSERT INTO bench_runs (suite_id, models, baseline_model, stages)
     VALUES ($1, ARRAY['z-ai/glm-5.3-flash'], 'z-ai/glm-5.3-flash', ARRAY['build']) RETURNING id`, [suite.id]);
  const { rows: [trial] } = await pool.query(
    `INSERT INTO bench_trials (run_id, task_id, model, attempt, status, item_token)
     VALUES ($1, $2, 'z-ai/glm-5.3-flash', 1, 'ok', $3) RETURNING id`, [benchRun.id, task.id, hex()]);

  // A row as an older writer stores it (bytes), or as the new one does (a key).
  const capture = async ({ id = hex(), shotId, data, keyed, round = 0 }) => {
    const key = keyed ? await fixtureKey(pool, data) : null;
    await pool.query(
      `INSERT INTO bot_capture_artifacts (id, bot_run_id, round, shot_id, viewport, look, state, content_type, data, width, height, bytes, sha256, object_key)
       VALUES ($1, $2, $3, $4, 'phone', 'light', 'populated', 'image/png', $5, 390, 844, $6, $7, $8)`,
      [id, run.id, round, shotId, keyed ? null : data, data.length, sha(data), key]);
    return { id, key };
  };
  const benchShot = async ({ id = hex(), shotId, data, keyed }) => {
    const key = keyed ? await fixtureKey(pool, data) : null;
    await pool.query(
      `INSERT INTO bench_trial_artifacts (id, trial_id, shot_id, viewport, look, state, content_type, data, width, height, bytes, sha256, object_key)
       VALUES ($1, $2, $3, 'phone', 'light', 'populated', 'image/png', $4, 390, 844, $5, $6, $7)`,
      [id, trial.id, shotId, keyed ? null : data, data.length, sha(data), key]);
    return { id, key };
  };
  const picture = async ({ id = hex(), data, keyed }) => {
    const key = keyed ? await fixtureKey(pool, data) : null;
    await pool.query(
      `INSERT INTO issue_screenshots (id, user_id, content_type, size_bytes, data, object_key)
       VALUES ($1, $2, 'image/png', $3, $4, $5)`, [id, user.id, data.length, keyed ? null : data, key]);
    return { id, key };
  };

  await t.test('a row holds its key or its bytes, never both and never neither', async () => {
    const key = await fixtureKey(pool, png('both'));
    const both = [
      ['bot_capture_artifacts', `INSERT INTO bot_capture_artifacts (id, bot_run_id, round, shot_id, viewport, look, state, content_type, data, bytes, sha256, object_key)
        VALUES ($1, ${run.id}, 0, 's', 'phone', 'light', 'populated', 'image/png', $2, 1, '${'a'.repeat(64)}', $3)`],
      ['bench_trial_artifacts', `INSERT INTO bench_trial_artifacts (id, trial_id, shot_id, viewport, look, state, content_type, data, bytes, sha256, object_key)
        VALUES ($1, ${trial.id}, 's', 'phone', 'light', 'populated', 'image/png', $2, 1, '${'a'.repeat(64)}', $3)`],
      ['issue_screenshots', `INSERT INTO issue_screenshots (id, user_id, content_type, size_bytes, data, object_key)
        VALUES ($1, ${user.id}, 'image/png', 1, $2, $3)`],
    ];
    for (const [table, sql] of both) {
      await assert.rejects(pool.query(sql, [hex(), Buffer.from('x'), key]), { code: '23514', constraint: `${table}_storage_check` }, `${table}: both`);
      await assert.rejects(pool.query(sql, [hex(), null, null]), { code: '23514', constraint: `${table}_storage_check` }, `${table}: neither`);
    }
    // A key must be a registered one.
    await assert.rejects(pool.query(both[2][1], [hex(), null, media.PREFIX + 'f'.repeat(64)]), { code: '23503' });
  });

  await t.test('the review and the pair views read a capture whether it moved or not', async () => {
    const old = await capture({ shotId: 'phone-light-populated', data: png('old capture') });
    const moved = await capture({ shotId: 'phone-light-empty', data: png('moved capture'), keyed: true });
    const benchMoved = await benchShot({ shotId: 'phone-light-populated', data: png('moved bench'), keyed: true });
    const benchOld = await benchShot({ shotId: 'phone-light-empty', data: png('old bench') });
    const read = await require('../src/services/bot-configs').readArtifactsById(pool, [old.id, moved.id, benchMoved.id, benchOld.id]);
    assert.equal(read.get(old.id).data.toString(), png('old capture').toString());
    assert.equal(read.get(moved.id).data.toString(), png('moved capture').toString());
    assert.equal(read.get(benchMoved.id).data.toString(), png('moved bench').toString());
    assert.equal(read.get(benchOld.id).data.toString(), png('old bench').toString());
    const trialRows = await require('../src/services/bench/capture').readArtifacts(pool, trial.id, [benchMoved.id, benchOld.id]);
    assert.deepEqual(trialRows.map((r) => r.data.toString()).sort(), [png('moved bench'), png('old bench')].map(String).sort());
    // The first version's real screens are copied from a moved capture too.
    const fvs = require('../src/services/first-version-screens');
    const kept = await fvs.keepRealScreens(pool, run.id, {
      booted: true,
      shots: [{ id: 'phone-light-populated', artifactId: old.id }, { id: 'phone-light-empty', artifactId: moved.id }],
    });
    assert.equal(kept, 2);
    const { rows } = await pool.query("SELECT data FROM first_version_screens WHERE bot_run_id = $1 AND kind = 'real' ORDER BY position", [run.id]);
    assert.deepEqual(rows.map((r) => r.data.toString()), [png('old capture'), png('moved capture')].map(String));
    // A moved capture whose object is gone fails the review's round, never the loop.
    store.files.delete(moved.key);
    lost.add(moved.key);
    await assert.rejects(require('../src/services/bot-configs').readArtifactsById(pool, [moved.id]), { code: 'NoSuchKey' });
    const review = await require('../src/services/bot-review').reviewCapture({
      pool, capture: { booted: true, shots: [{ id: 'phone-light-empty', viewport: 'phone', look: 'light', state: 'empty', artifactId: moved.id }] },
    });
    assert.equal(review.ok, false);
    assert.match(review.error, /could not be read/);
  });

  await t.test('a request picture is served the same whether it moved or not', async (tt) => {
    const data = png('request picture');
    const old = await picture({ data });
    const moved = await picture({ data, keyed: true });
    tt.mock.method(require('../src/db/pool'), 'getPool', () => pool);
    delete require.cache[require.resolve('../src/routes/issue-images')];
    const { issueImageRoutes } = require('../src/routes/issue-images');
    const server = http.createServer(express().use(issueImageRoutes({})));
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    tt.after(() => new Promise((resolve) => { server.close(resolve); }));
    const base = `http://127.0.0.1:${server.address().port}`;
    // node:http, not fetch: fetch marks a conditional request no-cache,
    // which no server answers with a 304.
    const get = (id, headers = {}) => new Promise((resolve, reject) => {
      http.get(`${base}/issue-images/${id}`, { headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    const a = await get(old.id);
    const b = await get(moved.id);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.ok(b.body.equals(data));
    for (const h of ['content-type', 'cache-control', 'x-content-type-options', 'etag', 'content-length']) {
      assert.equal(b.headers[h], a.headers[h], h);
    }
    assert.equal((await get(moved.id, { 'If-None-Match': b.headers.etag })).status, 304);
    assert.equal((await get(hex())).status, 404);
    store.files.delete(moved.key);
    lost.add(moved.key);
    assert.equal((await get(moved.id)).status, 500, 'a missing object is an error, never an empty picture');
  });

  await t.test('cleanup keeps an object a step 5 row still names, and takes it once none does', async () => {
    const data = png('cleanup');
    const { id, key } = await picture({ data, keyed: true });
    store.files.get(key).lastModified = new Date(0);
    const later = media.ORPHAN_AGE_MS * 2;
    // Every object in this store is a day old by then; the ones the
    // capture and bench rows above name must stay too.
    const named = (await pool.query(
      `SELECT object_key FROM bot_capture_artifacts WHERE object_key IS NOT NULL
       UNION SELECT object_key FROM bench_trial_artifacts WHERE object_key IS NOT NULL`)).rows.map((r) => r.object_key);
    await media.sweep(pool, store, { now: later, limit: 1000 });
    assert.ok(store.files.has(key), 'referenced: kept');
    for (const other of named) if (!lost.has(other)) assert.ok(store.files.has(other), other);
    await pool.query('DELETE FROM issue_screenshots WHERE id = $1', [id]);
    await media.sweep(pool, store, { now: later, limit: 1000 });
    assert.ok(!store.files.has(key), 'nothing names it: removed');
    const { rows } = await pool.query('SELECT 1 FROM media_objects WHERE object_key = $1', [key]);
    assert.equal(rows.length, 0);
  });
});

test('step 5 writers upload first, and the backfill moves what older writers left', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 10000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = `media_step5w_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  pool.on('error', () => {});
  t.after(async () => { await pool.end(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); });
  const store = useMemoryMedia(t, { now: () => 0 });
  const backfill = require('../src/services/media-step5-backfill');
  const { saveIssueScreenshot } = require('../src/services/issue-screenshots');

  const { rows: [user] } = await pool.query("INSERT INTO users (username, password) VALUES ('stepfivew', 'x') RETURNING id");
  const { rows: [app] } = await pool.query(
    "INSERT INTO apps (name, slug, status, repo_url) VALUES ('FiveW', 'fivew', 'running', 'https://github.com/o/fivew') RETURNING id");
  const { rows: [run] } = await pool.query(
    "INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict) VALUES ($1, 1, 'live', 'ready') RETURNING id", [app.id]);
  const shot = (id, data) => {
    const [viewport, look, state] = id.split('-');
    return { id, viewport, look, state, data, width: 390, height: 844, bytes: data.length, sha256: sha(data) };
  };

  await t.test('a round\'s screenshots go to the store; replacing the round keeps no stale row', async () => {
    const review = require('../src/services/bot-review');
    const a = png('round a');
    const b = png('round b');
    const ids = await review.storeRoundShots(pool, { botRunId: run.id, round: 0 }, [shot('phone-light-populated', a), shot('phone-dark-populated', a)]);
    const { rows } = await pool.query('SELECT id, data, object_key, sha256 FROM bot_capture_artifacts WHERE bot_run_id = $1 ORDER BY shot_id', [run.id]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.data === null && r.object_key === media.PREFIX + sha(a)), 'keys, no bytes; one file for two identical screens');
    assert.equal([...store.files.keys()].filter((k) => k === media.PREFIX + sha(a)).length, 1);
    const read = await require('../src/services/bot-configs').readArtifactsById(pool, Object.values(ids));
    assert.ok([...read.values()].every((r) => r.data.equals(a)));
    // A failed upload stores nothing and keeps the round's earlier rows.
    const put = store.putObject;
    store.putObject = async () => { throw new Error('bucket down'); };
    try {
      await assert.rejects(review.storeRoundShots(pool, { botRunId: run.id, round: 0 }, [shot('phone-light-populated', b)]), /bucket down/);
    } finally { store.putObject = put; }
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bot_capture_artifacts WHERE bot_run_id = $1', [run.id])).rows[0].n, 2);
    await review.storeRoundShots(pool, { botRunId: run.id, round: 0 }, [shot('phone-light-populated', b)]);
    const { rows: after } = await pool.query('SELECT object_key FROM bot_capture_artifacts WHERE bot_run_id = $1', [run.id]);
    assert.deepEqual(after.map((r) => r.object_key), [media.PREFIX + sha(b)]);
  });

  await t.test('a request picture is saved to the store, whoever saves it', async () => {
    const data = png('request');
    const id = await saveIssueScreenshot(pool, { userId: user.id, contentType: 'image/png', data });
    const { rows: [row] } = await pool.query('SELECT data, object_key, size_bytes, content_type FROM issue_screenshots WHERE id = $1', [id]);
    assert.equal(row.data, null);
    assert.equal(row.object_key, media.PREFIX + sha(data));
    assert.equal(row.size_bytes, data.length);
    assert.ok(store.files.get(row.object_key).data.equals(data));
    await assert.rejects(saveIssueScreenshot(pool, { userId: user.id, contentType: 'image/png', data: Buffer.alloc(0) }), TypeError);
  });

  await t.test('the backfill moves byte rows one at a time, checks hashes, and says when it is done', async () => {
    const old = [png('old 1'), png('old 2'), png('old 3')];
    const capId = hex();
    await pool.query(
      `INSERT INTO bot_capture_artifacts (id, bot_run_id, round, shot_id, viewport, look, state, content_type, data, bytes, sha256)
       VALUES ($1, $2, 5, 'phone-light-populated', 'phone', 'light', 'populated', 'image/png', $3, $4, $5)`,
      [capId, run.id, old[0], old[0].length, sha(old[0])]);
    const picIds = [hex(), hex()];
    for (const [i, id] of picIds.entries()) {
      await pool.query(`INSERT INTO issue_screenshots (id, user_id, content_type, size_bytes, data) VALUES ($1, $2, 'image/png', $3, $4)`,
        [id, user.id, old[i + 1].length, old[i + 1]]);
    }
    assert.deepEqual(await backfill.run(pool, null), { skipped: 'unconfigured', done: false });
    const first = await backfill.run(pool, store, { limit: 2 });
    assert.equal(first.migrated, 2);
    assert.equal(first.done, false);
    assert.equal(first.remaining.bot_capture_artifacts + first.remaining.issue_screenshots, 1, 'a turn each, then stop at the limit');
    const second = await backfill.run(pool, store);
    assert.equal(second.migrated, 1);
    assert.deepEqual(second.remaining, { bot_capture_artifacts: 0, bench_trial_artifacts: 0, issue_screenshots: 0 });
    assert.equal(second.done, true);
    const { rows } = await pool.query(
      `SELECT object_key FROM bot_capture_artifacts WHERE id = $1 UNION ALL
       SELECT object_key FROM issue_screenshots WHERE id = ANY($2::text[])`, [capId, picIds]);
    assert.deepEqual(rows.map((r) => r.object_key).sort(), old.map((d) => media.PREFIX + sha(d)).sort());
    for (const d of old) assert.ok(store.files.get(media.PREFIX + sha(d)).data.equals(d));
    // A row whose bytes are not what its hash says is left alone, loudly.
    const bad = hex();
    await pool.query(
      `INSERT INTO bot_capture_artifacts (id, bot_run_id, round, shot_id, viewport, look, state, content_type, data, bytes, sha256)
       VALUES ($1, $2, 6, 'phone-light-populated', 'phone', 'light', 'populated', 'image/png', $3, 3, $4)`,
      [bad, run.id, Buffer.from('bad'), 'e'.repeat(64)]);
    await assert.rejects(backfill.run(pool, store), /checksum mismatch in bot_capture_artifacts/);
    const { rows: [still] } = await pool.query('SELECT data, object_key FROM bot_capture_artifacts WHERE id = $1', [bad]);
    assert.equal(still.object_key, null);
    assert.equal(still.data.toString(), 'bad');
    await pool.query('DELETE FROM bot_capture_artifacts WHERE id = $1', [bad]);
  });

  await t.test('a row another transaction holds is skipped, and still counted as remaining', async () => {
    const data = png('held');
    const id = hex();
    await pool.query(`INSERT INTO issue_screenshots (id, user_id, content_type, size_bytes, data) VALUES ($1, $2, 'image/png', $3, $4)`,
      [id, user.id, data.length, data]);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM issue_screenshots WHERE id = $1 FOR UPDATE', [id]);
      const out = await backfill.run(pool, store);
      assert.equal(out.migrated, 0);
      assert.equal(out.remaining.issue_screenshots, 1);
      assert.equal(out.done, false);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    assert.equal((await backfill.run(pool, store)).done, true);
  });
});
