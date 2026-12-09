'use strict';

// The change page's "declared at, by" line (#7160,
// src/services/shots-declared.js), against the full PostgreSQL schema: read
// from the shots instance, which keeps it once the event log is trimmed, and
// from the event for a declaration made before the instance kept it.
//
// Like the repository's other postgres tests it skips when no database is
// reachable, unless TEST_DATABASE_URL insists on one.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const { shotsDeclared } = require('../src/services/shots-declared');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the shots declaration\'s time and author, against the full PostgreSQL schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `shots_declared_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  const { rows: [ada] } = await pool.query(`INSERT INTO users (username, password) VALUES ('ada_fake', 'x') RETURNING id`);
  const { rows: [app] } = await pool.query(
    `INSERT INTO apps (name, slug, status, repo_url) VALUES ('plant-pal', 'plant-pal', 'running', 'https://github.com/acme/plant-pal')
     RETURNING id`);
  const change = async () => Number((await pool.query(
    `INSERT INTO chat_sessions (app_id, user_id, status) VALUES ($1, $2, 'active') RETURNING id`, [app.id, ada.id])).rows[0].id);
  const asTransition = async (fn) => {
    const c = await pool.connect();
    try { await c.query(`BEGIN; SET LOCAL app.wf_writer = 'transition'`); await fn(c); await c.query('COMMIT'); }
    catch (err) { await c.query('ROLLBACK').catch(() => {}); throw err; } finally { c.release(); }
  };
  const instance = (id, data) => asTransition((c) => c.query(
    `INSERT INTO wf_instances (machine, key, app_id, state, data, machine_version)
     VALUES ('shots', $1, $2, 'waiting_for_preview', $3::jsonb, 1)`, [`session:${id}`, app.id, JSON.stringify({ sessionId: id, ...data })]));
  let rk = 0;
  const event = (id, type, { payload = {}, actor = null, reply = null, result = 'accepted', at }) => asTransition((c) => c.query(
    `INSERT INTO wf_events (machine, key, app_id, type, payload, source, actor, request_key, status, result, reply, created_at, processed_at)
     VALUES ('shots', $1, $2, $3, $4::jsonb, '{"kind":"route"}'::jsonb, $5, $6, 'processed', $7, $8::jsonb, $9, $9)`,
    [`session:${id}`, app.id, type, JSON.stringify(payload), actor, `t-${++rk}`, result, reply && JSON.stringify(reply), at]));

  await t.test('the instance\'s time and author win over any event, a person named by username', async () => {
    const id = await change();
    await instance(id, { declaredAt: '2026-12-01T10:00:00.000Z', declaredActor: `user:${ada.id}` });
    await event(id, 'Declared', { payload: { intent: { impact: 'ui' } }, actor: 'turn:homeroom_bot_follow_up', at: '2026-12-05T10:00:00Z' });
    assert.deepEqual(await shotsDeclared(pool, id), { at: '2026-12-01T10:00:00.000Z', by: 'user:ada_fake' });
  });

  await t.test('with nothing kept on the instance, the newest standing declaration\'s event', async () => {
    const id = await change();
    await instance(id, {});
    await event(id, 'Declared', { payload: { intent: { impact: 'ui' } }, actor: 'turn:build', at: '2026-11-20T09:00:00Z' });
    await event(id, 'RetryRequested', { payload: { intent: { impact: 'motion' } }, actor: `user:${ada.id}`, at: '2026-11-21T09:00:00Z' });
    // Neither a held "none" nor an unchanged repeat, nor a retry with no
    // declaration, nor a refused one, replaces it.
    await event(id, 'Declared', { payload: { intent: { impact: 'none' } }, actor: 'turn:fix', reply: { kept: true }, at: '2026-11-22T09:00:00Z' });
    await event(id, 'Declared', { payload: { intent: { impact: 'motion' } }, actor: 'turn:fix', reply: { unchanged: true }, at: '2026-11-23T09:00:00Z' });
    await event(id, 'RetryRequested', { payload: {}, actor: 'turn:fix', at: '2026-11-24T09:00:00Z' });
    await event(id, 'Declared', { payload: { intent: { impact: 'ui' } }, actor: 'turn:late', result: 'rejected', at: '2026-11-25T09:00:00Z' });
    assert.deepEqual(await shotsDeclared(pool, id), { at: '2026-11-21T09:00:00.000Z', by: 'user:ada_fake' });
  });

  await t.test('the migration copies an older declaration and reopen onto their instances, once', async () => {
    const { backfillWorkflowKeptFacts } = require('../src/db/migrate');
    const old = await change();
    await instance(old, {});
    await event(old, 'Declared', { payload: { intent: { impact: 'ui' } }, actor: 'turn:build', at: '2026-10-01T09:00:00Z' });
    await event(old, 'Declared', { payload: { intent: { impact: 'none' } }, actor: 'turn:fix', reply: { kept: true }, at: '2026-10-02T09:00:00Z' });
    const kept = await change();
    await instance(kept, { declaredAt: '2026-12-01T10:00:00.000Z', declaredActor: 'turn:x' });
    await event(kept, 'Declared', { payload: { intent: { impact: 'ui' } }, actor: 'turn:older', at: '2026-10-01T09:00:00Z' });
    const reopened = await change();
    await asTransition(async (c) => {
      await c.query(`INSERT INTO wf_instances (machine, key, app_id, state, data, machine_version)
        VALUES ('proposal', $1, $2, 'paused', '{}'::jsonb, 1)`, [`session:${reopened}`, app.id]);
      for (const at of ['2026-10-03T09:00:00Z', '2026-10-05T09:00:00Z']) {
        await c.query(`INSERT INTO wf_events (machine, key, app_id, type, payload, source, request_key, status, result, created_at, processed_at)
          VALUES ('proposal', $1, $2, 'Reopen', '{}'::jsonb, '{"kind":"route"}'::jsonb, $3, 'processed', 'accepted', $4, $4)`,
          [`session:${reopened}`, app.id, `t-${++rk}`, at]);
      }
    });
    await backfillWorkflowKeptFacts(pool);
    const data = async (machine, id) => (await pool.query(
      'SELECT data, version FROM wf_instances WHERE machine = $1 AND key = $2', [machine, `session:${id}`])).rows[0];
    // The events go; the instances answer.
    await asTransition((c) => c.query(`DELETE FROM wf_events WHERE key = ANY($1)`, [[old, kept, reopened].map((id) => `session:${id}`)]));
    assert.deepEqual(await shotsDeclared(pool, old), { at: '2026-10-01T09:00:00.000Z', by: 'turn:build' });
    assert.deepEqual(await shotsDeclared(pool, kept), { at: '2026-12-01T10:00:00.000Z', by: 'turn:x' }, 'a kept one is left alone');
    assert.equal(new Date((await data('proposal', reopened)).data.reopenedAt).toISOString(), '2026-10-05T09:00:00.000Z', 'the last reopen');
    const versions = [(await data('shots', old)).version, (await data('proposal', reopened)).version];
    await backfillWorkflowKeptFacts(pool);
    assert.deepEqual([(await data('shots', old)).version, (await data('proposal', reopened)).version], versions, 'a second run changes nothing');
  });

  await t.test('nothing declared, or its event trimmed: null', async () => {
    const never = await change();
    assert.equal(await shotsDeclared(pool, never), null);
    const trimmed = await change();
    await instance(trimmed, { declaredBy: 41 });
    assert.equal(await shotsDeclared(pool, trimmed), null);
  });
});
