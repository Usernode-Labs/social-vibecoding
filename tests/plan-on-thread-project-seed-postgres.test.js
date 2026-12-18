'use strict';

// 10 Dec 2026: the staging seed the before & after shots open a plan card on
// its thread's own project from (src/db/migrate.js
// seedStagingPlanOnThreadProject). Against the full schema: the shots'
// member fixture has a thread about their fake project, which they chose,
// and the bot's plan card in it says so (`chosen`), so the card offers no
// Change project. A second boot adds nothing, and outside staging it writes
// nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('the plan on a thread\'s own project seed, against the full schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'plan_thread_project_seed_' + crypto.randomBytes(6).toString('hex');
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, dbName);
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
  const { seedStagingPlanOnThreadProject } = require('../src/db/migrate');

  const user = async (name, synthetic = false) => (await pool.query(
    'INSERT INTO users (username, password, is_synthetic) VALUES ($1, \'x\', $2) RETURNING id', [name, synthetic])).rows[0];
  const member = await user('usernode-capture');
  const bot = await user('homeroom_bot', true);
  const { rows: [app] } = await pool.query(
    `INSERT INTO apps (name, slug, status, created_by) VALUES ('Staging demo: recipe box', 'staging-demo-recipe-box', 'running', $1)
     RETURNING id`,
    [member.id]);
  const { rows: [c] } = await pool.query(`INSERT INTO conversations (kind, created_by) VALUES ('direct', $1) RETURNING id`, [member.id]);
  await pool.query('INSERT INTO conversation_direct_pairs (conversation_id, user_low_id, user_high_id) VALUES ($1, $2, $3)',
    [c.id, Math.min(member.id, bot.id), Math.max(member.id, bot.id)]);

  process.env.USERNODE_ENV = 'production';
  await seedStagingPlanOnThreadProject(pool);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM bot_cards')).rows[0].n, 0, 'nothing outside staging');

  process.env.USERNODE_ENV = 'staging';
  await seedStagingPlanOnThreadProject(pool);
  await seedStagingPlanOnThreadProject(pool);
  const { rows: cards } = await pool.query(
    `SELECT c.id, c.status, c.title, c.app_id, m.thread_root_id, m.content, m.metadata
       FROM bot_cards c JOIN conversation_messages m ON m.id = c.message_id
      WHERE c.kind = 'file_request'`);
  assert.equal(cards.length, 1, 'one plan card, and a second boot adds nothing');
  const [card] = cards;
  assert.equal(card.status, 'open', 'waiting for its answer');
  assert.equal(Number(card.app_id), Number(app.id));
  assert.ok(card.title.startsWith('Staging demo:') && card.content.includes('Staging demo:'), 'obviously fake');
  const meta = card.metadata.homeroomBot;
  assert.equal(meta.kind, 'confirm');
  assert.equal(meta.actionId, Number(card.id), 'it names its own row');
  assert.equal(meta.planOffer.title, card.title);
  assert.equal(meta.planOffer.chosen, true, 'the thread\'s own project');
  assert.equal(meta.planOffer.guess, undefined);
  // #7797: the plan's answer words in the chat's language (French), stored on
  // the card for the shots; the heading and other labels stay interface text.
  assert.equal(meta.planOffer.language, 'fr');
  assert.deepEqual(meta.planOffer.labels, {
    build: 'Construire',
    change: 'Modifier quelque chose',
    post: 'Publier simplement',
    editor: 'Travailler dans l’éditeur d’abord',
  });

  // The thread is about the project, as New chat's About opens one.
  const rootId = Number(card.thread_root_id);
  const { rows: [thread] } = await pool.query(
    'SELECT user_id, kind, state, app_id, title FROM private_threads WHERE root_message_id = $1', [rootId]);
  assert.deepEqual([Number(thread.user_id), thread.kind, thread.state, Number(thread.app_id)], [Number(member.id), 'ask', 'open', Number(app.id)]);
  assert.match(thread.title, /^Staging demo:/);
  const { rows: [root] } = await pool.query('SELECT sender_id, metadata FROM conversation_messages WHERE id = $1', [rootId]);
  assert.equal(Number(root.sender_id), Number(bot.id));
  assert.equal(root.metadata.homeroomBot.kind, 'opened_thread');

  // The client reads `chosen` and the button words off the message, and the
  // card draws no Change project.
  const { normalizePlanOffer } = require('./lib/render-tsx').loadTsx('frontend/src/features/messages/api.ts');
  const offer = normalizePlanOffer(meta.planOffer);
  assert.equal(offer.chosen, true);
  assert.equal(offer.language, 'fr');
  assert.deepEqual(offer.labels, meta.planOffer.labels);
});
