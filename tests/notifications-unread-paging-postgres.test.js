'use strict';

// #5527: the bell's Unread tab fills itself up to the badge, against the
// FULL PostgreSQL schema in a throwaway database, through the real
// services/notifications.js.
//
// The bug: the badge's count (countUnread) counts every unread row on the
// account, while the sheet's Unread tab showed the unread among the newest
// 100 rows only — so a backlog of unread sitting behind a long run of read
// rows read as "bell says 46, list shows 1". The fix pages unread rows
// directly (`?unread=1` → listForUser's `unreadOnly`), and the pinned
// property of the whole change is:
//
//   paging unreadOnly through its cursor returns EXACTLY the set
//   countUnread counts — every unread row, nothing read, nothing twice —
//
// whatever the edge cases around it read. The seeded rows are those edge
// cases: a decided ask on a merged change, a merged-change news row, a
// parked kudos row, a conversation the viewer has left, and a long run of
// READ rows newer than every unread one (the reported symptom's shape — the
// unread backlog entirely off the first page).
//
// Run with: node --test tests/notifications-unread-paging-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('unread-only paging returns exactly what countUnread counts', { timeout: 120000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `notif_unread_paging_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  // Fresh startup records migrations; the next boot verifies their receipts.
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

  const notifications = require('../src/services/notifications');

  const { rows: viewerRows } = await pool.query(
    `INSERT INTO users (username, password) VALUES ('unread_pager', 'x') RETURNING id`
  );
  const viewer = viewerRows[0];

  const BASE = new Date('2026-01-01T00:00:00Z');
  const at = (minutes) => new Date(BASE.getTime() + minutes * 60_000);

  // A plain unread mention row the viewer owns — no conversation, no chat
  // message, no session, no app: every access clause passes trivially.
  const unreadIds = [];
  // 150 READ rows newer than every unread one: the first 100-row page of
  // the ordinary feed is entirely read, so the Unread tab as it shipped
  // shows nothing at all while the badge counts 43.
  for (let i = 150; i >= 1; i -= 1) {
    await pool.query(
      `INSERT INTO notifications (user_id, kind, read_at, created_at)
       VALUES ($1, 'mention', $2, $3)`, [viewer.id, at(i), at(i)]
    );
  }
  // 40 unread rows behind them, the oldest first so feed order is
  // newest-first across the whole set.
  for (let i = 0; i < 40; i += 1) {
    const { rows } = await pool.query(
      `INSERT INTO notifications (user_id, kind, created_at)
       VALUES ($1, 'mention', $2) RETURNING id`, [viewer.id, at(-i)]
    );
    unreadIds.push(rows[0].id);
  }

  // The edge cases around them — unread rows that must NOT be counted by
  // countUnread and must NOT come back from unreadOnly paging either.
  // (1) A decided ask: the change it asked about is merged, so the row is
  // settled even though read_at is still NULL.
  const { rows: merged } = await pool.query(
    `INSERT INTO chat_sessions (status) VALUES ('merged') RETURNING id`
  );
  const { rows: archived } = await pool.query(
    `INSERT INTO chat_sessions (status) VALUES ('archived') RETURNING id`
  );
  await pool.query(
    `INSERT INTO notifications (user_id, kind, session_id, created_at)
     VALUES ($1, 'pr_proposed', $2, $3)`, [viewer.id, merged[0].id, at(-60)]
  );
  await pool.query(
    `INSERT INTO notifications (user_id, kind, session_id, created_at)
     VALUES ($1, 'stale_pr', $2, $3)`, [viewer.id, archived[0].id, at(-61)]
  );
  // (2) Merged-change news: hidden from the list and the count together
  // (#5487) — unread, on a merged session, outside the decided-ask kinds.
  await pool.query(
    `INSERT INTO notifications (user_id, kind, session_id, created_at)
     VALUES ($1, 'pr_merged', $2, $3)`, [viewer.id, merged[0].id, at(-62)]
  );
  // (3) A parked row (kudos, #5249): neither listed nor counted.
  await pool.query(
    `INSERT INTO notifications (user_id, kind, created_at)
     VALUES ($1, 'kudos', $2)`, [viewer.id, at(-63)]
  );
  // (4) A conversation row whose recipient has left the conversation:
  // CONVERSATION_ACCESS_SQL matches no row for it.
  const { rows: convs } = await pool.query(
    `INSERT INTO conversations (kind, title, created_by) VALUES ('group', 'Unread paging fixture', $1)
     RETURNING id`, [viewer.id]
  );
  await pool.query(
    `INSERT INTO conversation_members (conversation_id, user_id, role, status)
     VALUES ($1, $2, 'member', 'left')`, [convs[0].id, viewer.id]
  );
  await pool.query(
    `INSERT INTO notifications (user_id, kind, conversation_id, created_at)
     VALUES ($1, 'conversation_message', $2, $3)`, [viewer.id, convs[0].id, at(-64)]
  );

  await t.test('the badge and the first unread page agree on where paging starts', async () => {
    const counted = await notifications.countUnread(pool, viewer.id);
    assert.equal(counted, 40,
      'countUnread counts the 40 plain unread rows and none of the five edge cases');
  });

  await t.test('paging unreadOnly through its cursor yields exactly the badge set', async () => {
    const seen = [];
    let before = null;
    for (let page = 0; page < 8; page += 1) {
      const rows = await notifications.listForUser(pool, viewer.id, {
        limit: 10,
        before,
        unreadOnly: true,
      });
      for (const row of rows) {
        const view = notifications.serialize(row);
        assert.equal(view.readAt, null, 'no READ row ever comes back from an unread page');
        seen.push(view.id);
      }
      if (rows.length < 10) break;
      const last = rows[rows.length - 1];
      before = { createdAt: last.created_at, id: last.id };
    }
    assert.equal(seen.length, unreadIds.length,
      'the union of the pages is exactly as long as the badge count');
    assert.deepEqual([...seen].sort((a, b) => a - b), [...unreadIds].sort((a, b) => a - b),
      'every unread row the badge counts, and no row it does not');
    assert.equal(new Set(seen).size, seen.length, 'no duplicates across pages');
    // Newest-first throughout: paging must never reorder a page.
    const times = await (async () => {
      const { rows } = await pool.query(
        `SELECT id, created_at FROM notifications WHERE id = ANY($1::int[])`,
        [seen]
      );
      return new Map(rows.map((r) => [r.id, r.created_at.getTime()]));
    })();
    for (let i = 1; i < seen.length; i += 1) {
      assert.ok(
        times.get(seen[i - 1]) >= times.get(seen[i]),
        'pages run newest to oldest without a seam',
      );
    }
  });

  await t.test('the ordinary feed is unchanged: read rows still come back', async () => {
    // The clause must not leak into the default read: a feed without
    // unreadOnly still carries the 150 read rows, newest first.
    const rows = await notifications.listForUser(pool, viewer.id, { limit: 100 });
    assert.equal(rows.length, 100, 'a full first page');
    const readCount = rows.filter((r) => r.read_at !== null).length;
    assert.ok(readCount >= 99, `the read rows are still listed (${readCount} of 100)`);
    assert.deepEqual(
      rows.map((r) => r.id),
      [...rows].sort((a, b) =>
        new Date(b.created_at) - new Date(a.created_at) || b.id - a.id).map((r) => r.id),
      'unchanged ordering',
    );
  });

  await t.test('countUnread and unreadOnly agree after the viewer catches up', async () => {
    // Mark everything read; both directions must now say zero. This is the
    // other half of "the two queries answer one question": they cannot
    // disagree on an emptied account either.
    await pool.query(
      `UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL`,
      [viewer.id]
    );
    assert.equal(await notifications.countUnread(pool, viewer.id), 0, 'the badge empties');
    const rows = await notifications.listForUser(pool, viewer.id, {
      limit: 100, unreadOnly: true,
    });
    assert.equal(rows.length, 0, 'and the unread page with it');
  });
});

// #7884: the sheet showing ONE project (`#notifications?app=<slug>`).
//
// "Belongs to project X" is one predicate (services/notifications.js
// projectSql) read by three statements, and the property pinned here is that
// they agree with each other and with the sheet:
//
//   - the filtered list is exactly the feed's rows whose serialized `appId`
//     is the project (what the sheet files under that project), and it pages
//     inside the project;
//   - the filtered counts count exactly the unread rows of that list, and
//     say how many of them are plain messages;
//   - the project's Unread tab (the `unread=1` page, and the number
//     `unread - messageUnread`) is those rows less the plain messages;
//   - markReadForProject clears exactly the Unread tab's rows: a plain
//     message of the project's channel stays unread, and so does everything
//     the raw `app_id` would also have reached (markReadForApp's set).
test('one project: its list, its counts and its mark-read are the same rows', { timeout: 120000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `notif_project_filter_${crypto.randomBytes(6).toString('hex')}`;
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
  const user = async (username) => {
    const found = await pool.query('SELECT id FROM users WHERE username = $1', [username]);
    if (found.rows.length) return found.rows[0];
    const made = await pool.query(
      `INSERT INTO users (username, password) VALUES ($1, 'x') RETURNING id`, [username]
    );
    return made.rows[0];
  };
  const viewer = await user('project_filter_reader');
  const other = await user('project_filter_other');
  const bot = await user('homeroom_bot');
  const app = async (slug) => (await pool.query(
    `INSERT INTO apps (name, slug, created_by, status) VALUES ($1, $1, $2, 'running') RETURNING id`,
    [slug, viewer.id]
  )).rows[0];
  const notes = await app('notes-7884');
  const maps = await app('maps-7884');
  const { rows: [chat] } = await pool.query(
    `INSERT INTO conversations (kind, title, created_by) VALUES ('group', 'Project filter fixture', $1)
     RETURNING id`, [viewer.id]
  );
  await pool.query(
    `INSERT INTO conversation_members (conversation_id, user_id, role, status)
     VALUES ($1, $2, 'member', 'member')`, [chat.id, viewer.id]
  );
  const { rows: [merged] } = await pool.query(
    `INSERT INTO chat_sessions (status) VALUES ('merged') RETURNING id`
  );
  const { rows: [archived] } = await pool.query(
    `INSERT INTO chat_sessions (status) VALUES ('archived') RETURNING id`
  );

  const BASE = new Date('2026-02-01T00:00:00Z');
  let minute = 0;
  const insert = async (userId, row) => (await pool.query(
    `INSERT INTO notifications
       (user_id, app_id, kind, read_at, created_at, source_user_id, conversation_id, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [userId, row.app ?? null, row.kind, row.readAt ?? null,
      new Date(BASE.getTime() - (minute += 1) * 60_000),
      row.from ?? null, row.conversation ?? null, row.session ?? null]
  )).rows[0].id;

  // The project's own rows.
  const mine = {
    check: await insert(viewer.id, { app: notes.id, kind: 'check_failed' }),
    mention: await insert(viewer.id, { app: notes.id, kind: 'mention' }),
    read: await insert(viewer.id, { app: notes.id, kind: 'mention', readAt: new Date('2026-01-15T00:00:00Z') }),
    // A plain message of the project's channel: listed, and counted as a message.
    channel: await insert(viewer.id, { app: notes.id, kind: 'channel_message' }),
    // The bot's news about the project, in the viewer's conversation with it.
    bot: await insert(viewer.id, { app: notes.id, kind: 'conversation_message', conversation: chat.id, from: bot.id }),
    // A decided ask on a closed change: listed as read, never counted.
    decided: await insert(viewer.id, { app: notes.id, kind: 'pr_proposed', session: archived.id }),
  };
  // Not the project's, by the sheet's own filing: a person's conversation row
  // that carries the project's id, another project's row, an app-less row.
  const person = await insert(viewer.id, { app: notes.id, kind: 'conversation_message', conversation: chat.id, from: other.id });
  const elsewhere = await insert(viewer.id, { app: maps.id, kind: 'check_failed' });
  const appless = await insert(viewer.id, { kind: 'mention' });
  // The project's, but hidden from the feed: news of a merged change (#5487).
  const hidden = await insert(viewer.id, { app: notes.id, kind: 'pr_merged', session: merged.id });
  // Another person's row for the same project: never the viewer's.
  const theirs = await insert(other.id, { app: notes.id, kind: 'check_failed' });

  const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);
  const feed = await notifications.listForUser(pool, viewer.id, { limit: 100 });
  const filed = feed.filter((row) => notifications.serialize(row).appId === notes.id);

  await t.test('the filtered list is what the sheet files under the project', async () => {
    const rows = await notifications.listForUser(pool, viewer.id, { limit: 100, appId: notes.id });
    assert.deepEqual(ids(rows), ids(filed), 'the same rows as the feed narrowed by serialize().appId');
    assert.deepEqual(ids(rows), Object.values(mine).sort((a, b) => a - b),
      'the project\'s six rows: not the person\'s conversation row, the other project, the app-less row or the hidden one');
    for (const row of rows) assert.equal(notifications.serialize(row).appId, notes.id);
  });

  await t.test('paging stays inside the project', async () => {
    const seen = [];
    let before = null;
    for (let page = 0; page < 6; page += 1) {
      const rows = await notifications.listForUser(pool, viewer.id, { limit: 2, before, appId: notes.id });
      seen.push(...rows.map((r) => r.id));
      if (rows.length < 2) break;
      const last = rows[rows.length - 1];
      before = { createdAt: last.created_at, id: last.id };
    }
    assert.deepEqual(seen, filed.map((r) => r.id), 'every row of the project once, newest first, across the pages');
  });

  await t.test('the filtered counts and the unread-only page count that list\'s unread rows', async () => {
    const unreadFiled = filed.filter((row) => notifications.serialize(row).readAt == null);
    const split = await notifications.countUnreadSplit(pool, viewer.id, { appId: notes.id });
    assert.equal(split.unread, unreadFiled.length);
    assert.equal(split.unread, 4, 'the check, the mention, the channel message and the bot\'s row');
    assert.equal(split.messageUnread, 1, 'the channel message is the one plain message');
    const page = await notifications.listForUser(pool, viewer.id, { limit: 100, unreadOnly: true, appId: notes.id });
    assert.deepEqual(ids(page), [mine.check, mine.mention, mine.bot].sort((a, b) => a - b),
      'the Unread tab\'s page: the counted rows less the plain message');
    const account = await notifications.countUnreadSplit(pool, viewer.id);
    assert.equal(account.unread, 7, 'the account\'s count is not narrowed: the four, the person\'s row, the other project, the app-less row');
  });

  await t.test('markReadForProject clears exactly the rows the project\'s Unread tab lists and counts', async () => {
    const tab = await notifications.listForUser(pool, viewer.id, { limit: 100, unreadOnly: true, appId: notes.id });
    const printed = await notifications.countUnreadSplit(pool, viewer.id, { appId: notes.id });
    assert.equal(tab.length, printed.unread - printed.messageUnread, 'the tab lists as many rows as its number says');
    const watched = [...Object.values(mine), person, elsewhere, appless, hidden, theirs];
    const readState = async () => new Map((await pool.query(
      'SELECT id, read_at FROM notifications WHERE id = ANY($1::int[])', [watched]
    )).rows.map((r) => [r.id, r.read_at]));
    const before = await readState();

    const cleared = await notifications.markReadForProject(pool, viewer.id, notes.id);
    assert.equal(cleared, 3, 'as many rows as the tab printed');
    const state = await readState();
    const flipped = watched.filter((id) => before.get(id) == null && state.get(id) != null);
    assert.deepEqual(flipped.sort((x, y) => x - y), ids(tab), 'the rows it cleared are the rows the tab listed, and no other');

    for (const key of ['check', 'mention', 'bot']) assert.ok(state.get(mine[key]), `${key} is read`);
    assert.equal(state.get(mine.channel), null,
      'the channel\'s plain message is not on the Unread tab, so "Mark all read" leaves it unread');
    assert.deepEqual(await notifications.countUnreadSplit(pool, viewer.id, { appId: notes.id }),
      { unread: 1, messageUnread: 1 }, 'the tab now prints 0: what is left is the plain message');
    assert.equal((await notifications.listForUser(pool, viewer.id, { limit: 100, unreadOnly: true, appId: notes.id })).length, 0);
    assert.equal(state.get(mine.read).toISOString(), '2026-01-15T00:00:00.000Z', 'a read row keeps its time');
    assert.equal(state.get(person), null, 'a person\'s conversation row carrying the project is not the project\'s');
    assert.equal(state.get(elsewhere), null, 'another project\'s row stays unread');
    assert.equal(state.get(appless), null, 'an app-less row stays unread');
    assert.equal(state.get(hidden), null, 'a row the feed hides is not touched');
    assert.equal(state.get(mine.decided), null, 'a decided ask already reads as read and is left as it is');
    assert.equal(state.get(theirs), null, 'another person\'s rows are never the caller\'s');
    assert.equal((await notifications.countUnreadSplit(pool, viewer.id)).unread, 4,
      'the account keeps the plain message and the three that were never the project\'s');
    assert.equal(await notifications.markReadForProject(pool, viewer.id, notes.id), 0, 'idempotent');
    assert.equal(await notifications.markReadForProject(pool, null, notes.id), 0, 'no user, nothing run');
  });
});
