'use strict';

// Media storage, step 5 (media-captures-and-request-pictures.sql): the
// review loop's screenshots, a bench trial's and a request's pictures, in
// the media store. Every row names its file by a key (a screenshot's is its
// own hash); every reader reads the key; the store's cleanup keeps an object
// a row of these tables still names.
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

test('step 5 tables hold a key, and every reader reads it from the store', { timeout: 180000 }, async (t) => {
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

  // A row as the writers store it: its file in the store, its key here.
  const capture = async ({ id = hex(), shotId, data, round = 0 }) => {
    const key = await fixtureKey(pool, data);
    await pool.query(
      `INSERT INTO bot_capture_artifacts (id, bot_run_id, round, shot_id, viewport, look, state, content_type, width, height, bytes, sha256, object_key)
       VALUES ($1, $2, $3, $4, 'phone', 'light', 'populated', 'image/png', 390, 844, $5, $6, $7)`,
      [id, run.id, round, shotId, data.length, sha(data), key]);
    return { id, key };
  };
  const benchShot = async ({ id = hex(), shotId, data }) => {
    const key = await fixtureKey(pool, data);
    await pool.query(
      `INSERT INTO bench_trial_artifacts (id, trial_id, shot_id, viewport, look, state, content_type, width, height, bytes, sha256, object_key)
       VALUES ($1, $2, $3, 'phone', 'light', 'populated', 'image/png', 390, 844, $4, $5, $6)`,
      [id, trial.id, shotId, data.length, sha(data), key]);
    return { id, key };
  };
  const picture = async ({ id = hex(), data }) => {
    const key = await fixtureKey(pool, data);
    await pool.query(
      `INSERT INTO issue_screenshots (id, user_id, content_type, size_bytes, object_key)
       VALUES ($1, $2, 'image/png', $3, $4)`, [id, user.id, data.length, key]);
    return { id, key };
  };

  await t.test('a row names a registered file; a screenshot\'s key is its own hash', async () => {
    const data = png('keyed');
    const key = await fixtureKey(pool, data);
    const { rows: columns } = await pool.query(
      `SELECT table_name FROM information_schema.columns WHERE column_name = 'data'
        AND table_name IN ('bot_capture_artifacts', 'bench_trial_artifacts', 'issue_screenshots')`);
    assert.deepEqual(columns, [], 'no bytes column left');
    const shots = [
      ['bot_capture_artifacts', `INSERT INTO bot_capture_artifacts (id, bot_run_id, round, shot_id, viewport, look, state, content_type, bytes, sha256, object_key)
        VALUES ($1, ${run.id}, 0, 's', 'phone', 'light', 'populated', 'image/png', 1, $2, $3)`],
      ['bench_trial_artifacts', `INSERT INTO bench_trial_artifacts (id, trial_id, shot_id, viewport, look, state, content_type, bytes, sha256, object_key)
        VALUES ($1, ${trial.id}, 's', 'phone', 'light', 'populated', 'image/png', 1, $2, $3)`],
    ];
    for (const [table, sql] of shots) {
      await assert.rejects(pool.query(sql, [hex(), 'a'.repeat(64), key]), { code: '23514', constraint: `${table}_storage_check` }, `${table}: another file's key`);
      await assert.rejects(pool.query(sql, [hex(), sha(data), null]), { code: '23502' }, `${table}: no key`);
    }
    const picture = `INSERT INTO issue_screenshots (id, user_id, content_type, size_bytes, object_key) VALUES ($1, ${user.id}, 'image/png', 1, $2)`;
    await assert.rejects(pool.query(picture, [hex(), null]), { code: '23502' }, 'issue_screenshots: no key');
    // A key must be a registered one.
    await assert.rejects(pool.query(picture, [hex(), media.PREFIX + 'f'.repeat(64)]), { code: '23503' });
  });

  await t.test('the review and the pair views read a capture from the store', async () => {
    const old = await capture({ shotId: 'phone-light-populated', data: png('old capture') });
    const moved = await capture({ shotId: 'phone-light-empty', data: png('moved capture') });
    const benchMoved = await benchShot({ shotId: 'phone-light-populated', data: png('moved bench') });
    const benchOld = await benchShot({ shotId: 'phone-light-empty', data: png('old bench') });
    const configs = require('../src/services/bot-configs');
    const read = await configs.readArtifactsById(pool, [old.id, moved.id, benchMoved.id, benchOld.id]);
    assert.equal(read.get(old.id).data.toString(), png('old capture').toString());
    assert.equal(read.get(moved.id).data.toString(), png('moved capture').toString());
    assert.equal(read.get(benchMoved.id).data.toString(), png('moved bench').toString());
    assert.equal(read.get(benchOld.id).data.toString(), png('old bench').toString());
    assert.equal((await configs.readArtifactsById(pool, [hex()])).size, 0, 'an unknown id reads nothing');
    const capture5 = require('../src/services/bench/capture');
    const trialRows = await capture5.readArtifacts(pool, trial.id, [benchMoved.id, benchOld.id]);
    assert.deepEqual(trialRows.map((r) => r.data.toString()).sort(), [png('moved bench'), png('old bench')].map(String).sort());
    assert.deepEqual(await capture5.readArtifacts(pool, trial.id, [hex()]), []);
    // The first version's real screens are copied from the store too.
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

  await t.test('a request picture is served whole from the store, with its ETag and 304s', async (tt) => {
    const data = png('request picture');
    const moved = await picture({ data });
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
    const b = await get(moved.id);
    assert.equal(b.status, 200);
    assert.ok(b.body.equals(data));
    assert.equal(b.headers['content-type'], 'image/png');
    assert.equal(b.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(b.headers['x-content-type-options'], 'nosniff');
    assert.equal(b.headers['content-length'], String(data.length));
    assert.ok(b.headers.etag, 'an ETag, for the 304 below');
    assert.equal((await get(moved.id, { 'If-None-Match': b.headers.etag })).status, 304);
    assert.equal((await get(hex())).status, 404);
    store.files.delete(moved.key);
    lost.add(moved.key);
    assert.equal((await get(moved.id)).status, 500, 'a missing object is an error, never an empty picture');
  });

  await t.test('cleanup keeps an object a step 5 row still names, and takes it once none does', async () => {
    const data = png('cleanup');
    const { id, key } = await picture({ data });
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

test('step 5 writers upload first and store a key', { timeout: 180000 }, async (t) => {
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
    const { rows } = await pool.query('SELECT id, object_key, sha256 FROM bot_capture_artifacts WHERE bot_run_id = $1 ORDER BY shot_id', [run.id]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.object_key === media.PREFIX + sha(a)), 'one file for two identical screens');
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
    const { rows: [row] } = await pool.query('SELECT object_key, size_bytes, content_type FROM issue_screenshots WHERE id = $1', [id]);
    assert.equal(row.object_key, media.PREFIX + sha(data));
    assert.equal(row.size_bytes, data.length);
    assert.ok(store.files.get(row.object_key).data.equals(data));
    await assert.rejects(saveIssueScreenshot(pool, { userId: user.id, contentType: 'image/png', data: Buffer.alloc(0) }), TypeError);
  });
});
