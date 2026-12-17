'use strict';

// One project's notifications, filtered in SQL before paging, counted with the
// same predicate, and marked read by that same rule, against the full
// PostgreSQL schema through the real services/notifications.js.
//
// Run with: node --test tests/notifications-project-filter-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('one project filters in SQL, counts and marks read by the same rule', { timeout: 120000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `notif_project_${crypto.randomBytes(6).toString('hex')}`;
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

  const notifications = require('../src/services/notifications');

  const { rows: viewerRows } = await pool.query(
    `INSERT INTO users (username, password) VALUES ('project_viewer', 'x') RETURNING id`
  );
  const viewer = viewerRows[0];
  const { rows: personRows } = await pool.query(
    `INSERT INTO users (username, password) VALUES ('project_person', 'x') RETURNING id`
  );
  const person = personRows[0];
  const { rows: botRows } = await pool.query(
    `INSERT INTO users (username, password) VALUES ('homeroom_bot', 'x') RETURNING id`
  );
  const bot = botRows[0];
  const { rows: appRows } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, view_visibility, collab_visibility)
     VALUES ('Plant Pal', 'plant-pal', $1, 'public', 'private') RETURNING id`,
    [viewer.id]
  );
  const app = appRows[0];
  const { rows: otherRows } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, view_visibility, collab_visibility)
     VALUES ('Other Project', 'other-project', $1, 'public', 'private') RETURNING id`,
    [viewer.id]
  );
  const other = otherRows[0];

  const BASE = new Date('2026-02-01T00:00:00Z');
  const at = (minutes) => new Date(BASE.getTime() + minutes * 60_000);

  // 150 rows from another project, newer than the project's own rows.
  for (let i = 150; i >= 1; i -= 1) {
    await pool.query(
      `INSERT INTO notifications (user_id, app_id, kind, created_at)
       VALUES ($1, $2, 'mention', $3)`, [viewer.id, other.id, at(i)]
    );
  }

  // The project's three rows: two unread, one read.
  const projectIds = [];
  for (const [kind, read, minute] of [
    ['issue_opened', false, 3],
    ['session_done', false, 2],
    ['pr_proposed', true, 1],
  ]) {
    const { rows } = await pool.query(
      `INSERT INTO notifications (user_id, app_id, kind, read_at, created_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [viewer.id, app.id, kind, read ? at(0) : null, at(minute)]
    );
    projectIds.push(rows[0].id);
  }

  // A bot conversation row about the project (included, like serialize()).
  const { rows: botNotif } = await pool.query(
    `INSERT INTO notifications (user_id, app_id, source_user_id, kind, created_at)
     VALUES ($1, $2, $3, 'build_live', $4) RETURNING id`,
    [viewer.id, app.id, bot.id, at(4)]
  );
  projectIds.push(botNotif[0].id);

  // A person's conversation row carrying a stray app_id (excluded, like
  // serialize()). It needs a live conversation the viewer is a member of.
  const { rows: convRows } = await pool.query(
    `INSERT INTO conversations (kind, status) VALUES ('direct', 'active') RETURNING id`
  );
  const conversation = convRows[0];
  await pool.query(
    `INSERT INTO conversation_members (conversation_id, user_id, status)
     VALUES ($1, $2, 'member')`, [conversation.id, viewer.id]
  );
  await pool.query(
    `INSERT INTO notifications (user_id, app_id, source_user_id, kind, conversation_id, created_at)
     VALUES ($1, $2, $3, 'conversation_mention', $4, $5)`,
    [viewer.id, app.id, person.id, conversation.id, at(5)]
  );

  // A plain channel message for the project (excluded: the bell leaves it to
  // the Messages tab).
  await pool.query(
    `INSERT INTO notifications (user_id, app_id, source_user_id, kind, created_at)
     VALUES ($1, $2, $3, 'channel_message', $4)`,
    [viewer.id, app.id, person.id, at(6)]
  );

  // Page 1 with limit 2 gets the newest project rows and stays inside it;
  // paging from its cursor returns the project's next rows only.
  const page1 = await notifications.listForUser(pool, viewer.id, { limit: 2, appId: app.id });
  assert.equal(page1.length, 2);
  assert.ok(page1.every((row) => Number(row.app_id) === Number(app.id)), 'page 1 stays in the project');
  const cursor = { createdAt: page1[page1.length - 1].created_at, id: page1[page1.length - 1].id };
  const page2 = await notifications.listForUser(pool, viewer.id, { limit: 50, before: cursor, appId: app.id });
  assert.ok(page2.every((row) => Number(row.app_id) === Number(app.id)), 'page 2 stays in the project');
  assert.equal(page1.length + page2.length, projectIds.length, 'all project rows and nothing else');

  // The full first page at our own limit gets all four rows despite the 150
  // newer rows of another project, which is the point of filtering in SQL.
  const all = await notifications.listForUser(pool, viewer.id, { limit: 50, appId: app.id });
  assert.equal(all.length, projectIds.length);
  assert.deepEqual(
    new Set(all.map((row) => row.id)),
    new Set(projectIds),
    'bot row included; person conversation row and channel message excluded'
  );

  const split = await notifications.countUnreadSplit(pool, viewer.id, { appId: app.id });
  const listedUnread = all.filter((row) => !row.read_at &&
    !(row.kind === 'conversation_message' && row.app_id == null) && row.kind !== 'channel_message').length;
  assert.equal(split.unread, listedUnread, 'the project count matches the listed unread rows');
  assert.equal(split.messageUnread, 0, 'plain messages are outside the project count');

  // Mark read clears exactly the project's listed unread rows.
  const globalBefore = await notifications.countUnreadSplit(pool, viewer.id);
  const cleared = await notifications.markReadForApp(pool, viewer.id, app.id);
  assert.equal(cleared, listedUnread, 'markReadForApp clears exactly the listed unread rows');
  const globalAfter = await notifications.countUnreadSplit(pool, viewer.id);
  assert.equal(
    (globalBefore.unread - globalBefore.messageUnread) - (globalAfter.unread - globalAfter.messageUnread),
    cleared,
    'the bell total drops by the same number'
  );
  const after = await notifications.listForUser(pool, viewer.id, { limit: 50, appId: app.id });
  assert.ok(after.every((row) => row.read_at), 'every listed project row is now read');

  // The person's stray conversation row and the channel message stayed unread.
  const { rows: stayed } = await pool.query(
    `SELECT kind, read_at FROM notifications
      WHERE user_id = $1 AND app_id = $2 AND kind IN ('conversation_mention', 'channel_message')`,
    [viewer.id, app.id]
  );
  assert.equal(stayed.length, 2);
  assert.ok(stayed.every((row) => row.read_at === null), 'excluded rows are not cleared');
});
