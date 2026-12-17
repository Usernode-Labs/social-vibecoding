'use strict';

// #7884: the notifications sheet showing ONE project, on the server.
//
// `GET /api/notifications?app=<slug>` lists one project's notifications, and
// `POST /api/notifications/read { app: '<slug>' }` marks them read. What is
// pinned here:
//
//  1. The filter is in the SQL, before the keyset paging, and adds nothing
//     to a call without it: the unfiltered statement and its parameters are
//     the filtered ones with the one clause taken out.
//  2. ONE predicate (services/notifications.js projectSql) is the text the
//     list, the counts and the mark-read all carry, and it is the sheet's
//     own filing: serialize()'s `appId`.
//  3. The route resolves the slug through the app view check. A slug that
//     names nothing and one this person may not see get the same 200 with no
//     rows and zero counts; neither reaches the notifications table.
//  4. The mark-read is its own scope, refused beside any other.
//
// The statements themselves run against PostgreSQL in
// tests/notifications-unread-paging-postgres.test.js.
//
// Run with: node --test tests/notifications-project-filter.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const notifications = require('../src/services/notifications');

// ── 1. the statements ──────────────────────────────────────────────────

function recorder(result = { rows: [], rowCount: 0 }) {
  const calls = [];
  return { calls, pool: { query: async (sql, params) => { calls.push({ sql, params }); return result; } } };
}

async function statement(fn, ...args) {
  const { calls, pool } = recorder();
  await notifications[fn](pool, 7, ...args);
  assert.equal(calls.length, 1, `${fn} runs one statement`);
  return calls[0];
}

// The predicate as one statement carries it, with its parameter's number
// set aside so three statements can be compared.
const PREDICATE = /\(n\.app_id = \$(\d+) AND \(n\.kind NOT IN \([^)]*\) OR EXISTS \(\s*SELECT 1 FROM users project_sender\s+WHERE project_sender\.id = n\.source_user_id AND project_sender\.username = 'homeroom_bot'\)\)\)/;
const squash = (sql) => sql.replace(/\s+/g, ' ').trim();
function predicateOf(sql) {
  const m = sql.match(PREDICATE);
  assert.ok(m, 'the statement carries the project predicate');
  return { text: squash(m[0].replace(`$${m[1]}`, '$P')), param: Number(m[1]) };
}
// The clause is one line of its own: a line break, its indent, AND, the predicate.
const withoutPredicate = (sql) => sql.replace(new RegExp(`\\n *AND ${PREDICATE.source}`), '');

test('listForUser: the project filter is one clause, in the query, before the paging', async () => {
  const plain = await statement('listForUser', { limit: 50 });
  assert.doesNotMatch(plain.sql, /project_sender/, 'no filter, no clause');
  assert.deepEqual(plain.params, [7, notifications.MERGED_HIDDEN_KINDS, 50]);

  const filtered = await statement('listForUser', { limit: 50, appId: 31 });
  const { param } = predicateOf(filtered.sql);
  assert.equal(filtered.params[param - 1], 31, 'the predicate reads the project as a parameter');
  assert.deepEqual(filtered.params, [7, notifications.MERGED_HIDDEN_KINDS, 31, 50]);
  assert.ok(filtered.sql.indexOf('project_sender') < filtered.sql.indexOf('ORDER BY n.created_at DESC'),
    'it narrows the rows before they are ordered and limited');
  assert.match(filtered.sql, /WHERE n\.user_id = \$1 AND/, 'the person\'s own rows first, as ever');
  assert.equal(withoutPredicate(filtered.sql).replace('LIMIT $4', 'LIMIT $3'), plain.sql,
    'taking the clause out leaves the unfiltered statement, character for character');
});

test('listForUser: the filter rides with the cursor, the kinds and the unread page', async () => {
  const before = { createdAt: '2026-03-01T00:00:00Z', id: 90 };
  const cursor = await statement('listForUser', { limit: 10, before, appId: 31 });
  assert.match(cursor.sql, /AND \(n\.created_at, n\.id\) < \(\$2, \$3\)/, 'the keyset cursor is still the cursor');
  assert.equal(cursor.params[predicateOf(cursor.sql).param - 1], 31);
  assert.deepEqual(cursor.params, [7, before.createdAt, 90, notifications.MERGED_HIDDEN_KINDS, 31, 10]);

  const unread = await statement('listForUser', { limit: 10, unreadOnly: true, appId: 31 });
  assert.match(unread.sql, /AND n\.read_at IS NULL AND NOT/, 'the unread page is still the unread page');
  assert.equal(unread.params[predicateOf(unread.sql).param - 1], 31);

  const kinds = await statement('listForUser', { limit: 10, kinds: ['mention'], appId: 31 });
  assert.deepEqual(kinds.params, [7, ['mention'], notifications.MERGED_HIDDEN_KINDS, 31, 10]);
  assert.equal(kinds.params[predicateOf(kinds.sql).param - 1], 31);

  const plainCursor = await statement('listForUser', { limit: 10, before });
  assert.equal(withoutPredicate(cursor.sql).replace('LIMIT $6', 'LIMIT $5'), plainCursor.sql);
});

test('countUnreadSplit: the same counts, kept to the project by the same clause', async () => {
  const plain = await statement('countUnreadSplit');
  assert.deepEqual(plain.params, [7, notifications.MERGED_HIDDEN_KINDS]);
  assert.doesNotMatch(plain.sql, /project_sender/);
  assert.deepEqual(await statement('countUnreadSplit', {}), plain, 'an empty options bag is no filter');

  const filtered = await statement('countUnreadSplit', { appId: 31 });
  assert.deepEqual(filtered.params, [7, notifications.MERGED_HIDDEN_KINDS, 31]);
  assert.equal(predicateOf(filtered.sql).param, 3);
  assert.equal(withoutPredicate(filtered.sql), plain.sql,
    'taking the clause out leaves the account\'s count, character for character');
});

// The Unread tab prints `unread - messageUnread` and lists those rows: the
// project's unread rows less its plain messages (#18). "Mark all read"
// clears that set, so a plain message of the project's channel is left
// unread, as markRead's keepPlainMessages and markReadForNoApp leave it.
test('markReadForProject clears what the project\'s Unread tab counts: the count\'s WHERE, less plain messages', async () => {
  const count = await statement('countUnreadSplit', { appId: 31 });
  const { calls, pool } = recorder({ rows: [], rowCount: 4 });
  assert.equal(await notifications.markReadForProject(pool, 7, 31), 4, 'answers the rows it cleared');
  assert.equal(calls.length, 1);
  const mark = calls[0];
  assert.match(squash(mark.sql), /^UPDATE notifications AS n SET read_at = NOW\(\) WHERE /);
  assert.deepEqual(mark.params, count.params, 'the same three parameters, in the same places');
  const where = (sql) => squash(sql.slice(sql.indexOf('WHERE n.user_id')));
  // `messageUnread` is the count's own FILTER: the rows that are plain messages.
  const plain = squash(count.sql).match(/COUNT\(\*\) FILTER \(WHERE (\(n\.kind = 'channel_message' OR \(n\.kind = 'conversation_message' AND n\.app_id IS NULL\)\))\)/);
  assert.ok(plain, 'the count says which rows are plain messages');
  assert.equal(where(mark.sql), `${where(count.sql)} AND NOT ${plain[1]}`,
    'what it clears is what `unread` counts and `messageUnread` does not: the number the tab prints');

  const none = recorder();
  assert.equal(await notifications.markReadForProject(none.pool, null, 31), 0);
  assert.equal(await notifications.markReadForProject(none.pool, 7, null), 0);
  assert.equal(none.calls.length, 0, 'no person or no project: nothing runs');
});

test('one predicate: the list, the counts and the mark-read carry the same text', async () => {
  const list = predicateOf((await statement('listForUser', { appId: 31 })).sql).text;
  const count = predicateOf((await statement('countUnreadSplit', { appId: 31 })).sql).text;
  const { calls, pool } = recorder();
  await notifications.markReadForProject(pool, 7, 31);
  const mark = predicateOf(calls[0].sql).text;
  assert.equal(count, list);
  assert.equal(mark, list);
  for (const kind of notifications.CONVERSATION_NOTIFICATION_KINDS) {
    assert.ok(list.includes(`'${kind}'`), `${kind} is a conversation kind in the predicate`);
  }
});

test('the predicate is the sheet\'s own filing: serialize().appId', () => {
  const row = (extra) => notifications.serialize({
    id: 1, kind: 'check_failed', app_id: 31, app_slug: 'notes', app_name: 'Notes', ...extra,
  });
  assert.equal(row({}).appId, 31, 'any kind but a conversation\'s belongs to its app_id');
  assert.equal(row({ kind: 'channel_message' }).appId, 31, 'a channel message is its project\'s');
  assert.equal(row({ kind: 'conversation_message', source_username: 'homeroom_bot' }).appId, 31,
    'the bot\'s news about a project is that project\'s');
  assert.equal(row({ kind: 'conversation_message', source_username: 'sam' }).appId, null,
    'a person\'s conversation row is no project\'s, whatever app_id it carries');
  assert.equal(row({ kind: 'conversation_message', source_username: null }).appId, null);
});

test('the per-group Mark read of the ordinary sheet is left as it was', async () => {
  const mark = await statement('markReadForApp', 31);
  assert.equal(squash(mark.sql),
    'UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND app_id = $2 AND read_at IS NULL');
  assert.deepEqual(mark.params, [7, 31]);
});

// ── 2. the routes ──────────────────────────────────────────────────────

const poolMod = require('../src/db/pool');

const APPS = {
  notes: { id: 31, slug: 'notes', name: 'Notes', view_visibility: 'public' },
  // Private, and the caller is no member of it.
  vault: { id: 44, slug: 'vault', name: 'Vault', view_visibility: 'private' },
  // Taken down by moderation.
  gone: { id: 45, slug: 'gone', name: 'Gone', view_visibility: 'public', moderation_suspended_at: new Date() },
};
const ROW = { id: 900, kind: 'check_failed', app_id: 31, app_slug: 'notes', app_name: 'Notes', created_at: '2026-03-02T00:00:00.000Z', read_at: null };

let queries = [];
let listRows = [ROW];
let cleared = 2;
const stubPool = {
  query: async (sql, params) => {
    queries.push({ sql, params });
    // The notification statements first: their access clauses name the
    // tables the app lookups below read.
    if (/^UPDATE notifications/.test(sql.trim())) return { rows: [], rowCount: cleared };
    if (/COUNT\(\*\)/.test(sql)) {
      return { rows: [/project_sender/.test(sql) ? { m: 1, c: 3 } : { m: 5, c: 20 }] };
    }
    if (/FROM notifications n\b/.test(sql)) return { rows: listRows };
    if (/FROM apps WHERE slug = \$1/.test(sql)) {
      const app = APPS[params[0]];
      return { rows: app ? [{ created_by: 1, self_hosted: false, collab_visibility: 'public', moderation_suspended_at: null, is_admin: false, ...app }] : [] };
    }
    // No block and no membership: a private project is not this person's.
    return { rows: [], rowCount: 0 };
  },
};

const wsPath = require.resolve('../src/services/ws');
const pushes = [];
const savedWs = require.cache[wsPath];
require.cache[wsPath] = {
  id: wsPath, filename: wsPath, loaded: true,
  exports: { pushNotificationToUser: (userId, payload) => pushes.push({ userId, payload }) },
};
test.after(() => {
  if (savedWs) require.cache[wsPath] = savedWs; else delete require.cache[wsPath];
});

const prevGetPool = poolMod.getPool;
poolMod.getPool = () => stubPool;
const { notificationsRoutes } = require('../src/routes/notifications');
poolMod.getPool = prevGetPool;

// Every header of an answer but the clock's and the connection's.
function answerHeaders(res) {
  const out = {};
  for (const [name, value] of res.headers) {
    if (name !== 'date' && name !== 'connection' && name !== 'keep-alive') out[name] = value;
  }
  return out;
}

async function withServer(run) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // The stand-in for a browser's own request, which the read route requires.
    req.user = { id: 5, username: 'alice' };
    next();
  });
  app.use(notificationsRoutes({}));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run({
      get: async (query) => {
        const res = await fetch(`${base}/api/notifications${query}`);
        return { status: res.status, headers: answerHeaders(res), body: await res.json() };
      },
      read: async (body) => {
        const res = await fetch(`${base}/api/notifications/read`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: base },
          body: JSON.stringify(body),
        });
        return { status: res.status, headers: answerHeaders(res), body: await res.json() };
      },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const reset = () => { queries = []; pushes.length = 0; listRows = [ROW]; cleared = 2; };
const notificationQueries = () => queries.filter((q) => /notifications/.test(q.sql) && !/FROM apps/.test(q.sql));
const EMPTY_FIRST_PAGE = { notifications: [], hasMore: false, nextBefore: null, unread: 0, messageUnread: 0 };

test('GET ?app=<slug>: the project\'s rows, its own counts and its name', async () => {
  reset();
  await withServer(async ({ get }) => {
    const { status, body } = await get('?limit=100&app=notes');
    assert.equal(status, 200);
    assert.deepEqual(body.notifications.map((n) => n.id), [900]);
    assert.deepEqual(body.project, { id: 31, slug: 'notes', name: 'Notes' });
    assert.equal(body.unread, 3, 'the project\'s unread, not the account\'s 20');
    assert.equal(body.messageUnread, 1);
    assert.deepEqual(Object.keys(body).sort(),
      ['hasMore', 'messageUnread', 'nextBefore', 'notifications', 'project', 'unread'],
      'no account aggregate rides a project\'s page: no invites, no saved rows');
  });
  const list = queries.find((q) => /FROM notifications n\b/.test(q.sql));
  assert.equal(list.params[0], 5, 'the caller\'s own rows');
  assert.equal(list.params[predicateOf(list.sql).param - 1], 31, 'kept to the project the SERVER resolved');
  const count = queries.find((q) => /COUNT\(\*\)/.test(q.sql));
  assert.deepEqual(count.params, [5, notifications.MERGED_HIDDEN_KINDS, 31], 'the counts ride the same filter');
});

test('GET ?app=<slug>: paging and the unread page stay inside the project', async () => {
  reset();
  listRows = [ROW, { ...ROW, id: 899, created_at: '2026-03-01T00:00:00.000Z' }];
  await withServer(async ({ get }) => {
    const first = await get('?limit=2&app=notes');
    assert.equal(first.body.hasMore, true);
    assert.deepEqual(first.body.nextBefore, { createdAt: '2026-03-01T00:00:00.000Z', id: 899 });

    queries = [];
    const next = await get('?limit=2&app=notes&before=2026-03-01T00:00:00.000Z&before_id=899');
    assert.equal(next.status, 200);
    assert.equal('unread' in next.body, false, 'a follow-up page carries no counts');
    assert.equal('project' in next.body, false);
    const list = queries.find((q) => /FROM notifications n\b/.test(q.sql));
    assert.match(list.sql, /AND \(n\.created_at, n\.id\) < \(\$2, \$3\)/);
    assert.equal(list.params[predicateOf(list.sql).param - 1], 31);
    assert.equal(queries.some((q) => /COUNT\(\*\)/.test(q.sql)), false);

    queries = [];
    await get('?limit=2&app=notes&unread=1');
    const unread = queries.find((q) => /FROM notifications n\b/.test(q.sql));
    assert.match(unread.sql, /AND n\.read_at IS NULL AND NOT/);
    assert.equal(unread.params[predicateOf(unread.sql).param - 1], 31);
  });
});

test('GET ?app=: unknown, private, suspended and malformed slugs are one empty answer', async () => {
  await withServer(async ({ get }) => {
    for (const query of ['?app=nothing-here', '?app=vault', '?app=gone', '?app=', '?app=a&app=b', `?app=${'x'.repeat(300)}`]) {
      reset();
      const { status, body } = await get(query);
      assert.equal(status, 200, `${query}: never a 403 or a 404`);
      assert.deepEqual(body, EMPTY_FIRST_PAGE, `${query}: no rows, zero counts, no project named`);
      assert.equal(notificationQueries().length, 0, `${query}: the notifications table is not read`);
    }
    reset();
    const page = await get('?app=vault&before=2026-03-01T00:00:00.000Z&before_id=1');
    assert.deepEqual(page.body, { notifications: [], hasMore: false, nextBefore: null });

    // Nothing in the answer tells a project that does not exist from one
    // that does and is private, or was taken down: status, body, headers.
    const unknown = await get('?limit=100&app=nothing-here');
    for (const slug of ['vault', 'gone']) {
      const hidden = await get(`?limit=100&app=${slug}`);
      assert.deepEqual(hidden, unknown, `${slug} answers exactly as a slug that names nothing`);
    }
    const unknownPage = await get('?app=nothing-here&unread=1');
    assert.deepEqual(await get('?app=vault&unread=1'), unknownPage);
  });
});

test('GET without ?app is the account\'s feed, with its aggregates and no filter', async () => {
  reset();
  await withServer(async ({ get }) => {
    const { status, body } = await get('?limit=100');
    assert.equal(status, 200);
    assert.equal(body.unread, 20);
    assert.equal(body.messageUnread, 5);
    assert.ok(Array.isArray(body.pendingInvites) && Array.isArray(body.savedMessages));
    assert.equal('project' in body, false);
  });
  assert.equal(queries.some((q) => /project_sender/.test(q.sql)), false, 'no statement carries the predicate');
  assert.equal(queries.some((q) => /FROM apps WHERE slug/.test(q.sql)), false, 'and no project is looked up');
});

test('POST read { app }: clears the project, answers both counts, tells the other tabs', async () => {
  reset();
  await withServer(async ({ read }) => {
    const { status, body } = await read({ app: 'notes' });
    assert.equal(status, 200);
    assert.deepEqual(body, { unread: 20, messageUnread: 5, cleared: 2, project: { unread: 3, messageUnread: 1 } });
  });
  const update = queries.find((q) => /^UPDATE notifications/.test(q.sql.trim()));
  assert.deepEqual(update.params, [5, notifications.MERGED_HIDDEN_KINDS, 31]);
  assert.equal(predicateOf(update.sql).param, 3, 'markReadForProject, never the raw app_id clear');
  assert.match(squash(update.sql), /AND NOT \(n\.kind = 'channel_message' OR /, 'and never the project\'s plain messages');
  assert.equal(queries.filter((q) => /^UPDATE notifications/.test(q.sql.trim())).length, 1);
  assert.deepEqual(pushes, [{ userId: 5, payload: { type: 'notifications_changed' } }]);
});

test('POST read { app }: a slug that resolves to nothing clears nothing and says nothing', async () => {
  await withServer(async ({ read }) => {
    for (const slug of ['nothing-here', 'vault', 'gone', '']) {
      reset();
      const { status, body } = await read({ app: slug });
      assert.equal(status, 200, `${slug}: the same answer as any clear`);
      assert.deepEqual(body, { unread: 20, messageUnread: 5, cleared: 0, project: { unread: 0, messageUnread: 0 } });
      assert.equal(queries.some((q) => /^UPDATE notifications/.test(q.sql.trim())), false, `${slug}: no row is touched`);
      assert.equal(pushes.length, 0);
    }
    const unknown = await read({ app: 'nothing-here' });
    for (const slug of ['vault', 'gone']) {
      assert.deepEqual(await read({ app: slug }), unknown, `${slug} answers exactly as a slug that names nothing`);
    }
  });
});

test('POST read { app } is its own scope, refused beside any other', async () => {
  await withServer(async ({ read }) => {
    const beside = [
      { all: true }, { id: 3 }, { ids: [3, 4] }, { app_id: 31 }, { no_app: true }, { conversation_id: 2 },
      { session_id: 2 }, { chat_message_id: 2 }, { kinds: ['mention'] }, { exclude_kinds: ['mention'] },
      { keep_plain_messages: true }, { all: true, older_than_days: 7 },
    ];
    for (const extra of beside) {
      reset();
      const { status, body } = await read({ app: 'notes', ...extra });
      assert.equal(status, 400, `refused beside ${JSON.stringify(extra)}`);
      assert.ok(body.error);
      assert.equal(queries.some((q) => /^UPDATE notifications/.test(q.sql.trim())), false);
    }
    reset();
    assert.equal((await read({ app: 31 })).status, 400, 'a slug is a string');
    assert.equal(queries.length, 0);
  });
});
