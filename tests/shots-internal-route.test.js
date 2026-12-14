'use strict';
require('./lib/media-store').useMemoryMedia(require('node:test'));

// The shots agent's only way into the platform: run-scoped internal routes
// (src/routes/internal.js) behind a purpose-bound shots JWT that names both
// the proposal session and the run, answered from the run's workspace in
// Postgres (services/shots-control.js) by whichever process serves them.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/shots-internal-route.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.WORKER_JWT_SECRET = process.env.WORKER_JWT_SECRET || 'shots-route-test-secret';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'shots-route-test-secret';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

// One database for the file: the routes take their pool when they are built.
let pool = null;
let admin = null;
let dbName = null;
let skip = null;
const ready = (async () => {
  admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    skip = 'PostgreSQL unavailable; set TEST_DATABASE_URL to require this check';
    return;
  }
  dbName = 'shots_route_' + crypto.randomBytes(6).toString('hex');
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, dbName);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  pool = new Pool({ connectionString: String(url), max: 4 });
  pool.on('error', () => {});
  const { rows: [u] } = await pool.query(`INSERT INTO users (username, password) VALUES ('route', 'x') RETURNING id`);
  const { rows: [a] } = await pool.query(`INSERT INTO apps (name, slug, created_by) VALUES ('route', 'route', $1) RETURNING id`, [u.id]);
  await pool.query(`INSERT INTO chat_sessions (id, app_id, user_id, status) VALUES (42, $1, $2, 'promoted'), (43, $1, $2, 'promoted')`, [a.id, u.id]);
})();
test.after(async () => {
  if (pool) await pool.end();
  if (dbName) { await admin.query(`DROP DATABASE ${dbName}`); await admin.end(); }
});
require('../src/db/pool').getPool = () => pool;

const { internalRoutes } = require('../src/routes/internal');
const controlPlane = require('../src/services/shots-control');
const platformJwt = require('../src/services/platform-jwt');
const shots = require('../src/services/shots-files');
const fixtures = require('./fixtures/shots');

async function listen(app, t) {
  const server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

// Register one run and serve the internal routes the way server.js does: the
// global JSON parser runs first, so an octet-stream file must pass through it
// untouched to the shot route's own raw parser.
async function serve(t, { runId, sessionId = 42, intent = fixtures.motionIntent(), context = {}, expiresAt, homeTiles } = {}) {
  await ready;
  if (skip) { t.skip(skip); return null; }
  await pool.query('DELETE FROM shot_run_control WHERE run_id = $1', [runId]);
  await controlPlane.create(pool, {
    runId, sessionId, intent, context, expiresAt: expiresAt ?? Date.now() + 60_000, homeTiles,
  });
  // The run is its proposal's current one, its agent at work.
  await pool.query(`UPDATE chat_sessions SET shots_run_id = $2, shots_state = 'exploring' WHERE id = $1`, [sessionId, runId]);
  // What the run's workspace holds now.
  const registration = {
    control: () => controlPlane.read(pool, runId),
    end: () => pool.query(`UPDATE chat_sessions SET shots_state = 'failed' WHERE id = $1`, [sessionId]),
  };
  const app = express();
  // Keeps Express's default handler from printing the deliberate 413 below.
  app.set('env', 'test');
  app.use(express.json());
  app.use(internalRoutes({ jwtSecret: process.env.JWT_SECRET }));
  const server = await listen(app, t);
  const base = `http://127.0.0.1:${server.address().port}/api/internal/shots/${runId}`;
  const token = platformJwt.signShotsToken({ runId, sessionId });
  return { registration, base, token };
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });

async function json(response) {
  return { status: response.status, body: await response.json() };
}

test('the brief is readable only with this run\'s shots token', async (t) => {
  const runId = 'a'.repeat(32);
  const context = {
    version: 2, runId,
    addresses: { before: 'http://base.test', after: 'http://head.test' },
    origins: { base: 'http://base.test', head: 'http://head.test' },
  };
  const { registration, base, token } = await serve(t, { runId, context });
  const get = (headers = {}) => fetch(`${base}/context`, { headers });

  const read = await json(await get(bearer(token)));
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, {
    ok: true,
    context: { ...context, progress: (await registration.control()).progress() },
  });
  assert.deepEqual(read.body.context.progress.map((entry) => entry.status), ['missing', 'missing']);

  assert.equal((await json(await get())).body.code, 'missing_auth');
  assert.equal((await get()).status, 401);
  assert.equal((await get({ authorization: 'Bearer not-a-jwt' })).status, 401);

  // A shots token for another run, or for this run under another
  // session, never reads this brief.
  const otherRun = await json(await get(bearer(platformJwt.signShotsToken({ runId: 'b'.repeat(32), sessionId: 42 }))));
  assert.deepEqual([otherRun.status, otherRun.body.code], [403, 'shots_scope_mismatch']);
  const otherSession = await json(await get(bearer(platformJwt.signShotsToken({ runId, sessionId: 43 }))));
  assert.deepEqual([otherSession.status, otherSession.body.code], [403, 'shots_scope_mismatch']);

  // The session's general and narrow worker tokens are not shots tokens.
  for (const other of [
    platformJwt.signWorkerToken({ sessionId: 42 }),
    platformJwt.signVisibleChangesToken({ sessionId: 42 }),
  ]) {
    const refused = await json(await get(bearer(other)));
    assert.deepEqual([refused.status, refused.body.code], [401, 'bad_token']);
  }

  await registration.end();
  const gone = await json(await get(bearer(token)));
  assert.deepEqual([gone.status, gone.body.code], [410, 'shots_control_not_found']);
});

test('an expired run answers 410 even to its own token', async (t) => {
  const runId = 'f'.repeat(32);
  const { base, token } = await serve(t, { runId, expiresAt: Date.now() - 1 });
  const response = await json(await fetch(`${base}/context`, { headers: bearer(token) }));
  assert.deepEqual([response.status, response.body.code], [410, 'shots_control_expired']);
});

test('the shot route takes the raw file and maps each refusal to a status', async (t) => {
  const runId = 'c'.repeat(32);
  const { registration, base, token } = await serve(t, { runId });
  const post = (query, body, { type = 'application/octet-stream', auth = token } = {}) => fetch(
    `${base}/shot?${new URLSearchParams(query)}`,
    { method: 'POST', headers: { ...bearer(auth), 'content-type': type }, body },
  );
  const still = { change: 'invite-suggestions', screen: 'desktop' };

  const image = fixtures.screenPng();
  const accepted = await json(await post({ ...still, side: 'after' }, image));
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.ok, true);
  assert.deepEqual({ ...accepted.body.result, progress: undefined }, {
    saved: true, change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'screen',
    bytes: image.length, width: 1280, height: 800, progress: undefined,
  });
  const [stored] = (await registration.control()).saved.values();
  assert.equal(stored.side, 'head');
  const [file] = await controlPlane.filesFor(pool, runId);
  assert.ok(file.data.equals(image), 'the stored bytes are exactly the request body');

  assert.equal((await json(await post({ ...still, side: 'before', kind: 'element' }, image))).body.result.kind,
    'element');
  const clip = await json(await post({ change: 'saved-toast', screen: 'desktop', side: 'before', kind: 'clip' },
    fixtures.webm()));
  assert.equal(clip.status, 200);
  assert.equal(clip.body.result.kind, 'clip');
  assert.equal((await registration.control()).saved.size, 3);

  for (const [query, body, status, code] of [
    [{ ...still, screen: 'phone', side: 'after' }, image, 400, 'unknown_screen'],
    [{ ...still, change: 'someone-elses-change', side: 'after' }, image, 400, 'unknown_change'],
    [{ ...still, side: 'middle' }, image, 400, 'invalid_side'],
    [{ ...still, side: 'after', kind: 'video' }, image, 400, 'invalid_kind'],
    [{ ...still, side: 'after', kind: 'clip' }, fixtures.webm(), 400, 'clip_not_needed'],
    [{ ...still, side: 'before' }, Buffer.from('x'.repeat(64)), 400, 'invalid_shot_image'],
    [{ ...still, side: 'before' }, image.subarray(0, image.length - 4), 400, 'invalid_shot_image'],
    [{ change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip' }, image, 400, 'invalid_clip'],
    [{ ...still, side: 'before' }, Buffer.alloc(shots.MAX_IMAGE_BYTES + 1), 413, 'shot_too_large'],
    // The parser limit sits above the clip limit, so the structured code wins.
    [{ change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip' },
      fixtures.webm(shots.MAX_CLIP_BYTES + 1), 413, 'clip_too_large'],
  ]) {
    const refused = await json(await post(query, body));
    assert.deepEqual([refused.status, refused.body.ok, refused.body.code], [status, false, code],
      `${JSON.stringify(query)} should be refused with ${code}`);
    assert.equal(typeof refused.body.message, 'string');
  }

  // A JSON body is parsed by the global parser and never becomes a file.
  const asJson = await json(await post({ ...still, side: 'before' }, JSON.stringify({ png: image.toString('base64') }),
    { type: 'application/json' }));
  assert.deepEqual([asJson.status, asJson.body.code], [400, 'invalid_shot_image']);
  // Beyond the parser's own limit the body is refused before the control sees it.
  const oversized = await post({ change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip' },
    fixtures.webm(22 * 1024 * 1024));
  assert.equal(oversized.status, 413);
  await oversized.arrayBuffer();

  // A token scoped to another run cannot publish here.
  const foreign = await json(await post({ ...still, side: 'before' }, image,
    { auth: platformJwt.signShotsToken({ runId: 'd'.repeat(32), sessionId: 42 }) }));
  assert.deepEqual([foreign.status, foreign.body.code], [403, 'shots_scope_mismatch']);
  const unauthenticated = await fetch(`${base}/shot?${new URLSearchParams({ ...still, side: 'before' })}`, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: image,
  });
  assert.equal(unauthenticated.status, 401);

  assert.equal((await registration.control()).saved.size, 3, 'no refused request saved anything');
  assert.equal((await registration.control()).lastToolFailure.operation, 'save-shot');
});

// Dark shots (#4459): the same query field carries the mode, dark whole
// screens live beside their light copies, and a dark shot that matches its
// light one stores nothing.
test('the shot route takes a theme: dark is stored beside light, whole screens only', async (t) => {
  const runId = 'b'.repeat(32);
  const { registration, base, token } = await serve(t, { runId });
  const post = (query, body, auth = token) => fetch(`${base}/shot?${new URLSearchParams(query)}`,
    { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/octet-stream' }, body });
  const still = { change: 'invite-suggestions', screen: 'desktop' };

  const midnight = await json(await post({ ...still, side: 'after', theme: 'midnight' }, fixtures.png()));
  assert.deepEqual([midnight.status, midnight.body.code], [400, 'invalid_theme']);

  const light = await json(await post({ ...still, side: 'after' }, fixtures.screenPng({ shade: 3 })));
  const dark = await json(await post({ ...still, side: 'after', theme: 'dark' }, fixtures.screenPng({ shade: 40 })));
  assert.deepEqual([light.status, dark.status], [200, 200]);
  const control = await registration.control();
  assert.deepEqual([...control.saved.values()].map((file) => [file.theme, controlPlane.dbSlot(file).endsWith('/dark')]), [
    ['light', false], ['dark', true],
  ], 'the theme survives the round trip through Postgres, under two slot names');

  // Only a whole screen may be dark.
  const elementDark = await json(await post({ ...still, side: 'after', kind: 'element', theme: 'dark' }, fixtures.png()));
  assert.deepEqual([elementDark.status, elementDark.body.code], [400, 'dark_screen_only']);
  const clipDark = await json(await post({ change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip', theme: 'dark' },
    fixtures.webm()));
  assert.deepEqual([clipDark.status, clipDark.body.code], [400, 'dark_screen_only']);

  // A dark shot identical to its light one stores nothing and says so.
  const same = await json(await post({ ...still, side: 'after', theme: 'dark' }, fixtures.screenPng({ shade: 3 })));
  assert.equal(same.body.result.sameAsLight, true);
  assert.equal(same.body.result.saved, false);
  assert.equal((await registration.control()).saved.size, 2, 'still light and dark only');

  // filesFor serves the theme with the bytes (the screen diff reads it).
  const files = await controlPlane.filesFor(pool, runId);
  assert.deepEqual(files.map((file) => [file.variant, file.theme]).sort(), [['context', 'dark'], ['context', 'light']]);
});

test('the skip route records a reason per change or for all, then closes the turn', async (t) => {
  const runId = 'e'.repeat(32);
  const { registration, base, token } = await serve(t, { runId });
  const skip = (body, auth = token) => fetch(`${base}/skip`, {
    method: 'POST', headers: { ...bearer(auth), 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  const one = await json(await skip({ change: 'saved-toast', reason: 'Members cannot save a list here.' }));
  assert.equal(one.status, 200);
  assert.equal(one.body.result.skipped, 'saved-toast');
  assert.deepEqual(one.body.result.progress[1], {
    change: 'saved-toast', status: 'skipped', detail: 'Members cannot save a list here.',
  });

  for (const [body, code] of [
    [{ change: 'saved-toast' }, 'reason_required'],
    [{ change: 'saved-toast', reason: '   ' }, 'reason_required'],
    [{ change: 'someone-elses-change', reason: 'Not reachable.' }, 'unknown_change'],
  ]) {
    const refused = await json(await skip(body));
    assert.deepEqual([refused.status, refused.body.code], [400, code]);
  }
  const foreign = await json(await skip({ reason: 'Not mine to skip.' },
    platformJwt.signShotsToken({ runId, sessionId: 43 })));
  assert.deepEqual([foreign.status, foreign.body.code], [403, 'shots_scope_mismatch']);
  assert.equal((await registration.control()).skippedAll, null);

  // The bridge sends change: null to skip everything.
  const all = await json(await skip({ change: null, reason: 'Every screen shows a sign-in page.' }));
  assert.equal(all.status, 200);
  assert.equal(all.body.result.skipped, 'all');
  assert.deepEqual(all.body.result.progress.map((entry) => entry.detail), [
    'Every screen shows a sign-in page.', 'Members cannot save a list here.',
  ]);

  const again = await json(await skip({ change: 'invite-suggestions', reason: 'Another try.' }));
  assert.deepEqual([again.status, again.body.code], [409, 'shots_turn_finished']);
  const late = await json(await fetch(`${base}/shot?${new URLSearchParams({
    change: 'invite-suggestions', screen: 'desktop', side: 'after',
  })}`, {
    method: 'POST', headers: { ...bearer(token), 'content-type': 'application/octet-stream' }, body: fixtures.png(),
  }));
  assert.deepEqual([late.status, late.body.code], [409, 'shots_turn_finished']);
  assert.equal((await registration.control()).saved.size, 0);
});

test('the note route records what a change\'s shots leave out, for its own run only', async (t) => {
  const runId = 'f'.repeat(32);
  const { registration, base, token } = await serve(t, { runId });
  const note = (body, auth = token) => fetch(`${base}/note`, {
    method: 'POST', headers: { ...bearer(auth), 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const saved = await json(await note({ change: 'invite-suggestions', note: 'The suggestions list needs a second member.' }));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.result.noted, 'invite-suggestions');
  assert.equal((await registration.control()).notes.get('invite-suggestions'), 'The suggestions list needs a second member.');

  for (const [body, code] of [
    [{ change: 'invite-suggestions' }, 'note_required'],
    [{ change: 'invite-suggestions', note: '  ' }, 'note_required'],
    [{ change: 'someone-elses-change', note: 'x' }, 'unknown_change'],
    [{ note: 'No change named.' }, 'unknown_change'],
  ]) {
    const refused = await json(await note(body));
    assert.deepEqual([refused.status, refused.body.code], [400, code]);
  }
  const foreign = await json(await note({ change: 'invite-suggestions', note: 'Not mine.' },
    platformJwt.signShotsToken({ runId, sessionId: 43 })));
  assert.deepEqual([foreign.status, foreign.body.code], [403, 'shots_scope_mismatch']);
  const unsigned = await fetch(`${base}/note`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(unsigned.status, 401);
});

test('the problem route records what the agent noticed on the after build, for its own run only', async (t) => {
  const runId = '5'.repeat(32);
  const { registration, base, token } = await serve(t, { runId });
  const problem = (body, auth = token) => fetch(`${base}/problem`, {
    method: 'POST', headers: { ...bearer(auth), 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const saved = await json(await problem({
    change: 'invite-suggestions', screen: 'desktop', problem: 'The sort control overlaps the Done heading.',
    alsoBefore: true, shot: 'screen',
  }));
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.result, {
    noticed: 'invite-suggestions', screen: 'desktop', alsoBefore: true, notices: 1, remaining: 4,
  });
  assert.deepEqual((await registration.control()).notices, [{
    text: 'The sort control overlaps the Done heading.', change: 'invite-suggestions', screen: 'desktop',
    shot: 'screen', alsoBefore: true,
  }]);

  for (const [body, status, code] of [
    [{ change: 'invite-suggestions', screen: 'desktop' }, 400, 'problem_required'],
    [{ change: 'someone-elses-change', screen: 'desktop', problem: 'x' }, 400, 'unknown_change'],
    [{ change: 'invite-suggestions', screen: 'tablet', problem: 'x' }, 400, 'unknown_screen'],
    [{ change: 'invite-suggestions', screen: 'desktop', problem: 'x', alsoBefore: 'perhaps' }, 400, 'invalid_also_before'],
  ]) {
    const refused = await json(await problem(body));
    assert.deepEqual([refused.status, refused.body.code], [status, code]);
  }
  for (const text of ['Two.', 'Three.', 'Four.', 'Five.']) {
    assert.equal((await problem({ change: 'invite-suggestions', screen: 'desktop', problem: text })).status, 200);
  }
  const sixth = await json(await problem({ change: 'invite-suggestions', screen: 'desktop', problem: 'Six.' }));
  assert.deepEqual([sixth.status, sixth.body.code], [409, 'too_many_notices']);
  const foreign = await json(await problem({ change: 'invite-suggestions', screen: 'desktop', problem: 'Not mine.' },
    platformJwt.signShotsToken({ runId, sessionId: 43 })));
  assert.deepEqual([foreign.status, foreign.body.code], [403, 'shots_scope_mismatch']);
  assert.equal((await fetch(`${base}/problem`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).status, 401);
});

test('the condition route records what the agent is about to do to both builds, for its own run only', async (t) => {
  const runId = '6'.repeat(32);
  const { registration, base, token } = await serve(t, { runId });
  const condition = (body, auth = token) => fetch(`${base}/condition`, {
    method: 'POST', headers: { ...bearer(auth), 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const held = await json(await condition({ change: 'invite-suggestions', kind: 'request_held', request: '/api/items?page=1' }));
  assert.deepEqual([held.status, held.body.result], [200, { recorded: 'invite-suggestions', conditions: 1 }]);
  const uploaded = await json(await condition({ change: 'invite-suggestions', kind: 'sample_file', files: ['document.pdf'] }));
  assert.equal(uploaded.body.result.conditions, 2);
  assert.deepEqual((await registration.control()).conditions.get('invite-suggestions'), [
    { kind: 'request_held', request: '/api/items?page=1' },
    { kind: 'sample_file', files: ['document.pdf'] },
  ]);
  for (const [body, code] of [
    [{ change: 'someone-elses-change', kind: 'request_held', request: '/api/items' }, 'unknown_change'],
    [{ change: 'invite-suggestions', kind: 'request_held', request: '/api/*' }, 'invalid_condition'],
    [{ change: 'invite-suggestions', kind: 'sample_file', files: ['../../member.json'] }, 'invalid_condition'],
  ]) {
    const refused = await json(await condition(body));
    assert.deepEqual([refused.status, refused.body.code], [400, code]);
  }
  const foreign = await json(await condition({ change: 'invite-suggestions', kind: 'request_held', request: '/api/x' },
    platformJwt.signShotsToken({ runId, sessionId: 43 })));
  assert.deepEqual([foreign.status, foreign.body.code], [403, 'shots_scope_mismatch']);
  assert.equal((await fetch(`${base}/condition`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).status, 401);
});

test('each side\'s home tile page is readable only with this run\'s shots token', async (t) => {
  const runId = '2'.repeat(32);
  const homeTiles = {
    base: { name: 'Habit Streak', icon: { kind: 'letter', letter: 'H' }, color: null },
    head: { name: 'Habit Streak', icon: { kind: 'emoji', emoji: '🔥' }, color: '#2e6660' },
  };
  const { base, token } = await serve(t, { runId, homeTiles });
  const get = (side, headers = bearer(token)) => fetch(`${base}/home-tile/${side}`, { headers });

  const head = await get('head');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(head.headers.get('cache-control'), 'no-store');
  assert.equal(head.headers.get('content-security-policy'), "default-src 'none'; img-src data:; style-src 'unsafe-inline'");
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  const page = await head.text();
  assert.match(page, /Home screen tile, after the change/);
  assert.match(page, /🔥/);
  assert.match(await (await get('base')).text(), /Home screen tile, before the change/);

  const unknown = await json(await get('outside'));
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'home_tile_unavailable']);
  assert.equal((await get('head', {})).status, 401);
  const otherRun = await json(await get('head', bearer(platformJwt.signShotsToken({ runId: '3'.repeat(32), sessionId: 42 }))));
  assert.deepEqual([otherRun.status, otherRun.body.code], [403, 'shots_scope_mismatch']);
});

test('a run without home tiles answers 404 for them', async (t) => {
  const runId = '4'.repeat(32);
  const { base, token } = await serve(t, { runId });
  const response = await json(await fetch(`${base}/home-tile/base`, { headers: bearer(token) }));
  assert.deepEqual([response.status, response.body.code], [404, 'home_tile_unavailable']);
});

// #7795: the path the shots agent's browser took to a change's after
// screen, kept on the run's row as that change's plan for that screen
// (services/shots-learned-plans.js). Only a declared change's declared
// screen, a same-origin path and the fixed action shapes are kept.
test('a plan is kept for a declared change\'s screen, and nothing else is', async (t) => {
  const runId = '5'.repeat(32);
  const intent = fixtures.intent();
  const served = await serve(t, { runId, intent });
  if (!served) return;
  const { base, token } = served;
  await pool.query('DELETE FROM shot_runs WHERE id = $1', [runId]);
  await pool.query(
    `INSERT INTO shot_runs (id, session_id, base_sha, head_sha, intent, state)
     VALUES ($1, 42, $2, $3, $4, 'exploring')`,
    [runId, 'a'.repeat(40), '5'.repeat(40), JSON.stringify(intent)]);
  t.after(() => pool.query('DELETE FROM shot_runs WHERE id = $1', [runId]));
  const plan = (body, auth = bearer(token)) => fetch(`${base}/plan`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then(json);
  const good = {
    change: 'invite-suggestions', screen: 'desktop', path: '/lists/demo?x=1#members',
    actions: [{ click: { role: 'button', name: 'Invite' } }, { fill: { role: 'textbox', name: 'Username', text: 'ma' } }, { press: 'Enter' }],
  };
  const kept = await plan(good);
  assert.deepEqual([kept.status, kept.body.result], [200, { kept: true }]);
  const { rows: [row] } = await pool.query('SELECT replay_plan FROM shot_runs WHERE id = $1', [runId]);
  const story = row.replay_plan.stories['invite-suggestions'];
  assert.equal(row.replay_plan.version, 1);
  // Keyed by the declaration as parsed (defaults filled), as the next run reads it.
  const parsed = require('../src/services/visible-changes').parseIntent(intent);
  assert.equal(story.key, require('../src/services/shots-learned-plans').storyKey(parsed.stories[0]));
  assert.deepEqual(story.screens.desktop, { path: good.path, actions: good.actions });
  // Refused, and nothing written: a change or screen not declared, another
  // origin, an action outside the fixed shapes, too many actions.
  for (const body of [
    { ...good, change: 'not-declared' },
    { ...good, screen: 'phone' },
    { ...good, path: 'https://elsewhere.test/x' },
    { ...good, actions: [{ hover: { role: 'button', name: 'Invite' } }] },
    { ...good, actions: Array(21).fill({ press: 'Tab' }) },
  ]) {
    const refused = await plan(body);
    assert.deepEqual([refused.status, refused.body.result], [200, { kept: false }], JSON.stringify(body));
  }
  const { rows: [after] } = await pool.query('SELECT replay_plan FROM shot_runs WHERE id = $1', [runId]);
  assert.deepEqual(after.replay_plan, row.replay_plan);
  // Only this run's token, as on every other shots route.
  const foreign = await plan(good, bearer(platformJwt.signShotsToken({ runId, sessionId: 43 })));
  assert.deepEqual([foreign.status, foreign.body.code], [403, 'shots_scope_mismatch']);
  assert.equal((await fetch(`${base}/plan`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).status, 401);
});

test('the brief, shot, skip, note, problem, condition, plan and home tile routes are the whole shots surface', async (t) => {
  const runId = '1'.repeat(32);
  const { base, token } = await serve(t, { runId });
  // The replay-era routes are gone, even for a valid token of this run.
  // POST /plan is #7795's remembered path (above), not the old run plan.
  for (const route of ['reset-pair', 'reset-side', 'run-plan', 'finish', 'capture', 'block-story', 'context',
    'home-tile/base']) {
    const response = await fetch(`${base}/${route}`, {
      method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(response.status, 404, `POST /${route} must not exist`);
  }
  for (const route of ['shot', 'skip', 'note', 'problem', 'condition', 'plan', 'diagnostics', 'artifacts']) {
    const response = await fetch(`${base}/${route}`, { headers: bearer(token) });
    assert.equal(response.status, 404, `GET /${route} must not exist`);
  }
});
