'use strict';

// 1 Dec 2026 (the decision sits at the foot): the before & after shots and
// the declared check need a request whose overlap note is still open, and a
// Planned step whose plan opens in the reader. #9115's note is retired once
// its plan builds, so src/db/migrate.js seedStagingFootAsk stores another,
// against the full schema here: two obviously fake requests on Homeroom's
// own project, a plan the capture member posted on #9127, and the bot's
// part-of note with its open card for the member, written as
// bot-cards.js withThreadCard writes one. A second boot adds nothing, and
// outside staging it writes nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the foot-ask seed: an open overlap note and a plan on #9127, against the full schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'foot_ask_seed_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  pool.on('error', () => {});
  const env = process.env.USERNODE_ENV;
  t.after(async () => {
    process.env.USERNODE_ENV = env;
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));
  const { seedStagingFootAsk } = require('../src/db/migrate');

  const member = (await pool.query(
    "INSERT INTO users (username, password) VALUES ('usernode-capture', 'x') RETURNING id")).rows[0].id;
  const checker = (await pool.query(
    "INSERT INTO users (username, password, is_admin) VALUES ('usernode-capture-admin', 'x', TRUE) RETURNING id")).rows[0].id;
  const bot = (await pool.query(
    "INSERT INTO users (username, password, is_synthetic, display_name) VALUES ('homeroom_bot', 'x', TRUE, 'Homeroom bot') RETURNING id")).rows[0].id;
  const appId = (await pool.query(
    `INSERT INTO apps (name, slug, status, created_by, self_hosted)
     VALUES ('Homeroom', 'usernode-2d5619', 'running', $1, TRUE) RETURNING id`, [member])).rows[0].id;

  process.env.USERNODE_ENV = 'production';
  await seedStagingFootAsk(pool);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM requests WHERE number IN (9126, 9127)')).rows[0].n, 0,
    'nothing outside staging');

  process.env.USERNODE_ENV = 'staging';
  await seedStagingFootAsk(pool);
  await seedStagingFootAsk(pool);

  const requests = (await pool.query(
    'SELECT number, created_by FROM requests WHERE app_id = $1 AND number IN (9126, 9127) ORDER BY number', [appId])).rows;
  assert.deepEqual(requests.map((r) => r.number), [9126, 9127], 'the two requests, once each');
  assert.ok(requests.every((r) => r.created_by === member), 'filed by the member fixture');

  // The plan: a shared version the reader can open, and the stream's share of it.
  const spec = (await pool.query(
    'SELECT shared_to_group_at FROM chat_session_specs WHERE session_id = 999999987 AND version = 1')).rows;
  assert.equal(spec.length, 1);
  assert.ok(spec[0].shared_to_group_at, 'shared, so the reader can open it');
  const shares = (await pool.query(
    `SELECT user_id, metadata FROM chat_messages
      WHERE app_id = $1 AND thread_type = 'issue' AND thread_ref = 9127 AND msg_type = 'spec_share'`, [appId])).rows;
  assert.equal(shares.length, 1, 'one share, whatever the boots');
  assert.equal(shares[0].user_id, member, 'a plan a person posted, so the foot keeps its Read plan');
  assert.deepEqual(shares[0].metadata.specShare, {
    sessionId: 999999987, version: 1, title: 'Staging demo: one place for the request\'s buttons',
    sharedBy: { id: member, username: 'usernode-capture' },
  });

  // The note, with its open card for the member and the other request named.
  const notes = (await pool.query(
    `SELECT id, content, metadata FROM chat_messages
      WHERE app_id = $1 AND thread_type = 'issue' AND thread_ref = 9127 AND user_id = $2 AND msg_type = 'message'`,
    [appId, bot])).rows;
  assert.equal(notes.length, 1, 'one note, whatever the boots');
  assert.match(notes[0].content, /^This looks like part of \[#9126\]\(.*\)[\s\S]* You can fold it into #9126, build this one first, or keep them separate\.$/);
  const { offer, actions } = notes[0].metadata.homeroomBot;
  assert.equal(offer.kind, 'overlap');
  assert.equal(offer.status, 'open');
  assert.equal(offer.forUserId, member);
  assert.equal(offer.other, 9126, 'the foot names the other request');
  assert.equal(offer.overlap, 'part_of');
  assert.deepEqual(actions.map((a) => a.label), ['Fold it into #9126', 'Build this one first', 'Keep separate']);
  const cards = (await pool.query(
    "SELECT id, kind, status, user_id FROM bot_cards WHERE chat_message_id = $1", [notes[0].id])).rows;
  assert.equal(cards.length, 1, 'one card, whatever the boots');
  assert.equal(cards[0].id, offer.id);
  assert.equal(cards[0].status, 'open');
  assert.equal(cards[0].user_id, member);

  // #9128: the same note, filed by and asked of the view-only admin fixture
  // the declared checks sign in as (services/visuals.js).
  const forCheck = (await pool.query('SELECT created_by FROM requests WHERE app_id = $1 AND number = 9128', [appId])).rows;
  assert.deepEqual(forCheck.map((r) => r.created_by), [checker]);
  const checkNotes = (await pool.query(
    `SELECT id, metadata FROM chat_messages
      WHERE app_id = $1 AND thread_type = 'issue' AND thread_ref = 9128 AND user_id = $2`, [appId, bot])).rows;
  assert.equal(checkNotes.length, 1, 'one note, whatever the boots');
  assert.equal(checkNotes[0].metadata.homeroomBot.offer.forUserId, checker);
  assert.equal(checkNotes[0].metadata.homeroomBot.offer.other, 9126);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bot_cards WHERE chat_message_id = $1', [checkNotes[0].id])).rows[0].n, 1);
});
