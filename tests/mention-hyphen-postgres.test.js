'use strict';

// An @mention of a hyphenated username reaches that person, never the one
// whose name is cut short at the hyphen: "@kit-capture" notified a user
// called `kit` and never kit-capture. Against the FULL PostgreSQL schema in
// a throwaway database, through each place a mention notifies:
//   - a project's chat (notifications.createMentionNotifications, which the
//     socket, the bot's posts and thread follow-ups all call), which also
//     feeds the Homeroom bot tab's "Named you" rows;
//   - a request's own text (createIssueMentionNotifications);
//   - Messages (conversations.sendMessage).
// Each @ names the LONGEST name somebody holds: "@evan-thanks" is evan when
// nobody holds evan-thanks, and a retired handle names whoever retired it.
// The grammar itself is tests/mention-grammar.test.js.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/mention-hyphen-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

// Messages pushes over the socket and schedules a badge sync after a send;
// neither is what this pins.
const wsId = require.resolve('../src/services/ws');
require.cache[wsId] = {
  id: wsId, filename: wsId, loaded: true,
  exports: {
    pushConversationEvent(memberIds) { return memberIds.length; },
    pushToUser() { return 1; },
    pushNotificationToUser() { return 1; },
  },
};
const pushId = require.resolve('../src/services/mobile-push');
require.cache[pushId] = {
  id: pushId, filename: pushId, loaded: true,
  exports: { scheduleBadgeSync() { return false; } },
};

test('a hyphenated name is notified, the name cut short at its hyphen is not', { timeout: 180000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `mention_hyphen_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  require('../src/db/pool').getPool = () => pool;
  const notifications = require('../src/services/notifications');
  const conversations = require('../src/services/conversations');

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const user = (username) => one(
    `INSERT INTO users (username, password, has_platform_access, contact_policy, profile_discoverable)
     VALUES ($1, 'x', TRUE, 'anyone', TRUE) RETURNING id, username`, [username]);
  const ada = await user('mh_ada');
  const kit = await user('kit');
  const kitCapture = await user('kit-capture');
  const evan = await user('evan');
  const dotted = await user('ada.lovelace');
  // Renamed away from a hyphenated handle: the old one names them still.
  const renamed = await user('mh_rae');
  await pool.query(`INSERT INTO username_history (user_id, username) VALUES ($1, 'rae-old')`, [renamed.id]);

  const app = await one(
    `INSERT INTO apps (name, slug, status, created_by, view_visibility, collab_visibility)
     VALUES ('Hyphens', 'mh-hyphens', 'running', $1, 'public', 'public') RETURNING id`, [ada.id]);
  const say = (content) => one(
    `INSERT INTO chat_messages (app_id, user_id, content) VALUES ($1, $2, $3) RETURNING id`,
    [app.id, ada.id, content]);
  const recipients = (rows) => rows.map((r) => r.user_id).sort((a, b) => a - b);
  const ids = (...people) => people.map((p) => p.id).sort((a, b) => a - b);

  await t.test('a project\'s chat', async () => {
    const cases = [
      ['@kit-capture can you look?', [kitCapture]],
      ['thanks @kit-capture.', [kitCapture]],
      ['@kit-capture, again', [kitCapture]],
      ['ping @kit-capture-', [kitCapture]],
      ['@kit can you look?', [kit]],
      ['@evan-thanks for that', [evan], 'nobody holds evan-thanks: it is evan'],
      ['@kit-capture-thanks', [kitCapture], 'the longest held name'],
      ['@ada.lovelace!', [dotted]],
      ['@rae-old are you there', [renamed], 'a retired handle names whoever retired it'],
      ['@nobody-here', []],
    ];
    for (const [content, people, why] of cases) {
      const msg = await say(content);
      const rows = await notifications.createMentionNotifications(pool, {
        appId: app.id, chatMessageId: msg.id, senderId: ada.id, content,
      });
      assert.deepEqual(recipients(rows), ids(...people), why || content);
      assert.ok(rows.every((r) => r.kind === 'mention'));
    }
  });

  await t.test('a request\'s own text', async () => {
    const rows = await notifications.createIssueMentionNotifications(pool, {
      appId: app.id, issueNumber: 41, authorId: ada.id, text: 'Broken menu\n\n@kit-capture can you check?',
    });
    assert.deepEqual(recipients(rows), ids(kitCapture), 'kit-capture, never kit');
    assert.ok(rows.every((r) => r.kind === 'issue_mention' && r.detail === '41'));
  });

  await t.test('Messages', async () => {
    const group = await conversations.createGroup(pool, ada, 'hyphens', [kit.id, kitCapture.id, evan.id]);
    for (const person of [kit, kitCapture, evan]) {
      assert.ok(await conversations.respond(pool, person, group.conversationId, 'accept'));
    }
    const kinds = async (content) => {
      const result = await conversations.sendMessage(pool, ada, group.conversationId, { content });
      assert.ok(result && !result.error, `send failed: ${JSON.stringify(result)}`);
      return Object.fromEntries(result.notifications.map((n) => [n.user_id, n.kind]));
    };
    const first = await kinds('@kit-capture. can you look?');
    assert.equal(first[kitCapture.id], 'conversation_mention');
    assert.equal(first[kit.id], 'conversation_message', 'kit is in the room, not named');
    assert.equal(first[evan.id], 'conversation_message');
    const second = await kinds('thanks @evan-thanks and @kit-capture-');
    assert.equal(second[evan.id], 'conversation_mention', 'evan-thanks is held by nobody: evan');
    assert.equal(second[kitCapture.id], 'conversation_mention', 'a trailing hyphen is not part of the name');
    assert.equal(second[kit.id], 'conversation_message');
  });
});
