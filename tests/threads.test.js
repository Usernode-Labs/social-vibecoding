'use strict';

// Threads, stage 1 of #6019, without a database: services/threads.js's
// backfill against a pool that records what it is asked, and the schema
// block's shape. The SQL itself runs against PostgreSQL in
// threads-postgres.test.js.
//
// What these pin:
//   1. The backfill runs once: a marker skips it, a completed pass sets it,
//      and a pass that fails leaves it unset and never throws into the boot.
//   2. Its order: requests and governance rows, then changes, then messages,
//      so a message's anchor has its thread before the message looks for it.
//   3. Every statement touches only rows with no thread yet, and the large
//      tables go in id ranges that cover every row.
//   4. The schema's triggers cannot fail a write, attach only what has no
//      thread, and name the same manifest branches the code makes.
//
// Run with: node --test tests/threads.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const threads = require('../src/services/threads');

const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8');
const MIGRATE_SRC = fs.readFileSync(path.join(__dirname, '../src/db/migrate.js'), 'utf8');
const SERVICE_SRC = fs.readFileSync(path.join(__dirname, '../src/services/threads.js'), 'utf8');
// The threads stages, from their first section to the end of the baseline
// they live in: the schema's later migrations add triggers of their own.
const BASELINE_SQL = fs.readFileSync(path.join(__dirname, '../src/db/migrations/0001-baseline.sql'), 'utf8');
const BLOCK = BASELINE_SQL.slice(BASELINE_SQL.indexOf('-- ── Threads (stage 1 of #6019)'));

// A pool that answers by SQL substring, recording every call.
function fakePool({ marker = false, maxSession = 0, maxMessage = 0, failOn = null } = {}) {
  const queries = [];
  const settings = new Set(marker ? [threads.MARKER_KEY] : []);
  return {
    queries,
    settings,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (failOn && failOn.test(sql)) throw new Error('connection reset');
      if (/SELECT 1 FROM platform_settings/.test(sql)) return { rows: settings.has(params[0]) ? [{}] : [] };
      if (/INSERT INTO platform_settings/.test(sql)) { settings.add(params[0]); return { rows: [], rowCount: 1 }; }
      if (/MAX\(id\).*FROM chat_sessions/.test(sql)) return { rows: [{ max: maxSession }] };
      if (/MAX\(id\).*FROM chat_messages/.test(sql)) return { rows: [{ max: maxMessage }] };
      return { rows: [], rowCount: 1 };
    },
  };
}

test('a marked pass is skipped; a completed pass marks itself, once', async () => {
  const done = fakePool({ marker: true });
  assert.deepEqual(await threads.backfill(done), { skipped: 'done' });
  assert.equal(done.queries.length, 1, 'one lookup and nothing else');

  const fresh = fakePool();
  const out = await threads.backfill(fresh);
  assert.ok(!out.failed && !out.skipped);
  assert.ok(fresh.settings.has(threads.MARKER_KEY));
  const marking = fresh.queries.find((q) => /INSERT INTO platform_settings/.test(q.sql));
  assert.match(marking.sql, /ON CONFLICT \(key\) DO NOTHING/);
  assert.equal(threads.MARKER_KEY, 'threads_backfilled_v1');
});

test('a pass that fails is logged, leaves the marker unset, and never throws into the boot', async () => {
  for (const step of [/UPDATE requests/, /UPDATE issues/, /UPDATE chat_sessions/, /UPDATE chat_messages/]) {
    const pool = fakePool({ maxSession: 5, maxMessage: 5, failOn: step });
    const out = await threads.backfill(pool);
    assert.equal(out.failed, true, String(step));
    assert.ok(!pool.settings.has(threads.MARKER_KEY), 'the next boot carries on');
  }
  const unreadable = fakePool({ failOn: /SELECT 1 FROM platform_settings/ });
  assert.deepEqual(await threads.backfill(unreadable), { skipped: 'unavailable' });
  assert.equal(unreadable.queries.length, 1, 'nothing is written when the marker cannot be read');
});

test('requests and governance rows first, then changes, then messages', async () => {
  const pool = fakePool({ maxSession: 1, maxMessage: 1 });
  await threads.backfill(pool);
  const at = (re) => pool.queries.findIndex((q) => re.test(q.sql));
  const order = [/UPDATE requests/, /UPDATE issues/, /UPDATE chat_sessions/, /UPDATE chat_messages m SET thread_id = t\.id/,
    /INSERT INTO platform_settings/].map(at);
  assert.ok(order.every((n) => n >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
  // A request's number gets its thread before anything joins it.
  assert.ok(at(/INSERT INTO threads \(app_id, number\)\s+SELECT app_id, number FROM requests/) < at(/UPDATE requests/));
  assert.ok(at(/SELECT DISTINCT app_id, thread_ref FROM chat_messages/) < at(/UPDATE chat_messages/));
});

test('every statement touches only rows with no thread yet, and numbered threads are made once', () => {
  const statements = [...SERVICE_SRC.matchAll(/`((?:UPDATE|INSERT INTO threads)[\s\S]*?)`/g)].map((m) => m[1]);
  assert.ok(statements.length >= 8, `found ${statements.length}`);
  for (const sql of statements) {
    assert.match(sql, /thread_id IS NULL/, sql.slice(0, 60));
    if (/^INSERT INTO threads/.test(sql)) {
      assert.match(sql, /ON CONFLICT \(app_id, number\) WHERE number IS NOT NULL DO NOTHING/);
    }
  }
  // Governance rows with nothing to join are left out, not rewritten as unattached.
  assert.match(SERVICE_SRC, /AND NOT \(kind = 'general' AND github_issue_number IS NULL\)/);
  assert.match(SERVICE_SRC, /AND NOT \(kind = 'close_issue' AND COALESCE\(payload ->> 'issueNumber', ''\) !~ '\^\[0-9\]\{1,9\}\$'\)/);
});

test('changes and messages go in id ranges that cover every row', async () => {
  const pool = fakePool({ maxSession: 4500, maxMessage: 25001 });
  await threads.backfill(pool, { batch: { sessions: 2000, messages: 10000 } });
  const ranges = (re) => pool.queries.filter((q) => re.test(q.sql)).map((q) => q.params);
  assert.deepEqual(ranges(/UPDATE chat_sessions/), [[0, 2000], [2000, 4000], [4000, 6000]]);
  const issueMsgs = ranges(/UPDATE chat_messages m SET thread_id = t\.id/);
  assert.deepEqual(issueMsgs, [[0, 10000], [10000, 20000], [20000, 30000]]);
  assert.equal(ranges(/UPDATE chat_messages m SET thread_id = s\.thread_id/).length, 3);
  assert.equal(ranges(/UPDATE chat_messages m SET thread_id = i\.thread_id/).length, 3);
  for (const q of pool.queries.filter((x) => /UPDATE chat_(sessions|messages)/.test(x.sql))) {
    assert.match(q.sql, /id > \$1 AND (m\.)?id <= \$2/, 'half-open ranges, so no row is in two');
  }
  const empty = fakePool();
  await threads.backfill(empty);
  assert.equal(empty.queries.filter((q) => /UPDATE chat_sessions/.test(q.sql)).length, 1, 'one pass over an empty table');
});

test('the boot runs the backfill after the schema and the move off GitHub, before the seeds', () => {
  const backfill = MIGRATE_SRC.indexOf("require('../services/threads').backfill(pool)");
  assert.ok(backfill > 0);
  assert.ok(backfill > MIGRATE_SRC.indexOf('await applySchemaWithLockRetry(pool);'));
  assert.ok(backfill > MIGRATE_SRC.indexOf("require('../services/github-move').migrate(pool)"));
  assert.ok(backfill < MIGRATE_SRC.indexOf('await seedAdmin(pool, config);'));
});

test('the schema: a public table, one thread per number, and four columns that point at it', () => {
  assert.ok(BLOCK.length > 100, 'the block is at the end of schema.sql');
  assert.match(BLOCK, /CREATE TABLE IF NOT EXISTS threads \(/);
  assert.match(BLOCK, /CREATE UNIQUE INDEX IF NOT EXISTS threads_app_number_idx\s+ON threads \(app_id, number\) WHERE number IS NOT NULL;/);
  assert.doesNotMatch(BLOCK, /COMMENT ON TABLE threads IS 'staging:private'/, 'public, like the rows that point at it');
  for (const table of ['requests', 'issues', 'chat_sessions', 'chat_messages']) {
    assert.match(BLOCK, new RegExp(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS thread_id BIGINT REFERENCES threads\\(id\\) ON DELETE SET NULL;`));
  }
  // The anchor stays: nothing here drops or rewrites it.
  assert.doesNotMatch(BLOCK, /DROP COLUMN|thread_type\s*=\s*NULL|SET thread_type/);
});

test('every attach trigger fires only on rows with no thread and cannot fail the write it rides on', () => {
  const triggers = [...BLOCK.matchAll(/CREATE TRIGGER (\w+)\s+(BEFORE|AFTER) ([A-Z ,_a-z]+?) ON (\w+)\s+FOR EACH ROW WHEN \(([^)]*\)?[^)]*)\)\s+EXECUTE FUNCTION (\w+)\(\);/g)];
  assert.deepEqual(triggers.map((m) => m[1]).sort(), [
    'chat_messages_attach_thread', 'chat_sessions_attach_thread', 'chat_sessions_attach_thread_later',
    'chat_sessions_carry_thread_messages', 'chat_sessions_thread_state', 'chat_sessions_thread_state_new',
    'issues_attach_thread', 'issues_thread_state', 'issues_thread_state_new',
    'requests_attach_thread', 'requests_thread_state', 'requests_thread_state_new',
  ]);
  for (const m of triggers) {
    const [, name, , , , when, fn] = m;
    // The follow-up's state triggers look only at a new state or thread
    // (threads_refresh_state); the attach triggers only at rows with none.
    if (/_thread_state_new$/.test(name)) assert.match(when, /NEW\.thread_id IS NOT NULL/, name);
    else if (/_thread_state$/.test(name)) assert.match(when, /IS DISTINCT FROM NEW\.(state|status)/, name);
    else if (name !== 'chat_sessions_carry_thread_messages') assert.match(when, /NEW\.thread_id IS NULL/, name);
    const body = new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\(\\) RETURNS TRIGGER[\\s\\S]*?\\$\\$;`).exec(BLOCK);
    assert.ok(body, `${fn} is defined in the block`);
    assert.match(body[0], /EXCEPTION WHEN OTHERS THEN/, `${fn} catches whatever goes wrong`);
  }
  // Each is created only if it is not there yet, since the schema runs every boot.
  assert.equal((BLOCK.match(/IF NOT EXISTS \(SELECT 1 FROM pg_trigger WHERE tgname = '/g) || []).length, triggers.length);
  // Messages about one piece of work only; channels and reply threads keep none.
  assert.match(BLOCK, /WHEN \(NEW\.thread_id IS NULL AND NEW\.thread_type IN \('issue', 'session', 'governance'\)\)/);
});

test('a decision branch is every manifest branch the code makes', () => {
  const made = new Set();
  for (const file of ['src/services/rename-pr.js', 'src/services/topics-pr.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const m of src.matchAll(/branchPrefix: '([a-z-]+)'/g)) made.add(m[1]);
    for (const m of src.matchAll(/`(topics)\/\$\{/g)) made.add(m[1]);
  }
  // The baseline is immutable, so a branch added later (charter, #7430) is
  // named by a migration that replaces the function: read its last
  // definition in the built schema, which is the one the database runs.
  const defs = [...SCHEMA_SQL.matchAll(/CREATE OR REPLACE FUNCTION thread_kind_for_branch\b[\s\S]*?\$\$;/g)];
  const definition = defs.length ? defs[defs.length - 1][0] : BLOCK;
  const listed = /IN \(([^)]*)\)\s+THEN 'decision'/.exec(definition)[1].match(/'([a-z-]+)'/g).map((s) => s.slice(1, -1));
  for (const prefix of made) assert.ok(listed.includes(prefix), `${prefix}/ is a decision branch`);
  assert.ok(made.has('visibility') && made.has('governance') && made.has('admins'));
});

// ── Stage 2: followers, Notify me and Mute, one fan-out ────────────────
// The SQL runs against PostgreSQL in thread-followers-postgres.test.js and,
// for a request's own people, app-chat-postgres.test.js.

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('followers are worked out from the thread; the table holds only what a person chose', () => {
  const table = /CREATE TABLE IF NOT EXISTS thread_followers \(([\s\S]*?)\n\);/.exec(BLOCK);
  assert.ok(table, 'thread_followers is in the threads block');
  assert.match(table[1], /PRIMARY KEY \(thread_id, user_id\)/);
  assert.match(table[1], /muted_at\s+TIMESTAMPTZ,/);
  assert.doesNotMatch(table[1], /reason/, 'nothing derived is copied into it');
  assert.match(BLOCK, /COMMENT ON TABLE thread_followers IS 'staging:private';/, 'who muted what is nobody else\'s');
  const sql = threads.FOLLOWERS_SQL;
  for (const source of ['FROM issues i', 'FROM requests r', 'FROM homeroom_bot_requesters b',
    'FROM feedback_reports f', 'FROM chat_sessions s', 'FROM pr_votes v', 'FROM issue_votes v', 'FROM chat_messages m']) {
    assert.ok(sql.includes(source), source);
  }
  assert.match(sql, /EXCEPT\s+SELECT user_id FROM thread_followers WHERE thread_id = \$1 AND muted_at IS NOT NULL/,
    'Mute wins over every reason to follow');
  assert.match(sql, /m\.msg_type = 'message'\s+AND m\.deleted_at IS NULL/, 'a deleted or system line makes nobody a follower');
  assert.match(sql, /JOIN users u ON u\.id = m\.user_id AND u\.is_synthetic = FALSE/);
});

test('every post about a piece of work goes through the one fan-out, which unmutes its sender first', () => {
  const ws = read('src/services/ws.js');
  assert.match(ws, /const TOPIC_THREAD_TYPES = new Set\(\['issue', 'session', 'governance'\]\);/);
  const block = ws.slice(ws.indexOf('if (thread && TOPIC_THREAD_TYPES.has(thread.type))'));
  assert.ok(block.indexOf('threads.unmuteOnPost') < block.indexOf('notifications.createThreadNotifications'));
  assert.doesNotMatch(ws, /createIssueThreadNotifications/, 'the request-only rule is only a fallback now');
  const notifications = read('src/services/notifications.js');
  const fanOut = notifications.slice(notifications.indexOf('async function createThreadNotifications'));
  assert.match(fanOut, /filterToCollaborators[\s\S]*categoryKey: 'thread_replies'[\s\S]*user_blocks/,
    'the same gates as before: membership, Replies to you, blocks');
  assert.match(fanOut, /requestLed \? 'issue_thread_reply' : 'change_thread_reply'/);
});

test('change_thread_reply is registered wherever issue_thread_reply is', () => {
  const kind = 'change_thread_reply';
  assert.match(SCHEMA_SQL, /\('change_thread_reply', 'direct_interactions', TRUE\)/);
  const kept = /DELETE FROM mobile_push_kind_categories\s+WHERE kind NOT IN \(([\s\S]*?)\);/.exec(SCHEMA_SQL)[1];
  assert.ok(kept.includes(`'${kind}'`), 'the reaper keeps it');
  assert.ok(require('../src/services/mobile-push-preferences').KIND_TO_CATEGORY.get(kind), 'push category');
  assert.equal(require('../src/services/notification-preferences').categoryForKind(kind), 'thread_replies');
  assert.ok(require('../src/services/notifications').ACTION_COMPLETIONS.message_sent.kinds.includes(kind));
  assert.match(read('src/services/mobile-push-policy.js'), /case 'change_thread_reply': \{/);
  assert.match(read('src/services/test-notifications.js'), /kind: 'change_thread_reply'/);
  assert.match(read('frontend/src/features/notifications/notifications-kinds.js'), /'issue_thread_reply', 'change_thread_reply'/);
  const bell = read('frontend/src/features/notifications/notifications.js');
  assert.match(bell, /const chatKinds = new Set\(\[[^\]]*'change_thread_reply'\]\)/);
  assert.match(bell, /row\.chat\.changeReply[\s\S]*row\.chat\.decisionReply/);
  const en = JSON.parse(read('frontend/locales/en/notifications.json'));
  assert.equal(en['row.chat.changeReply'].text, 'Replied on change #{{number}}');
  assert.equal(en['row.chat.decisionReply'].text, 'Replied on a decision');
  // #6237: on a project whose code is on GitHub the change's number is
  // GitHub's own, written "PR N", and "#N" is only ever a request.
  assert.equal(en['row.chat.changeReplyPr'].text, 'Replied on change PR {{number}}');
  assert.match(bell, /n\.changeOnGithub \? 'notifications:row\.chat\.changeReplyPr' : 'notifications:row\.chat\.changeReply'/);
});

test('Notify me and Mute: a same-origin write, for a thread the viewer may see', () => {
  const route = read('src/routes/threads.js');
  assert.match(route, /router\.put\('\/api\/threads\/:id\/follow', sameOriginBrowserOnly,/);
  assert.match(route, /checkAppAccess\(pool, app, user, 'view'\)/, 'seeing the project is enough');
  // Following is not taking part: the follow route has no membership gate
  // (the moves below it, stage 6, do).
  const follow = route.slice(route.indexOf("router.put('/api/threads/:id/follow'"));
  assert.doesNotMatch(follow.slice(0, follow.indexOf('\n  });')), /member/, 'following is not taking part');
  assert.match(read('server.js'), /require\('\.\/src\/routes\/threads'\)\.threadsRoutes\(config\)/);
});

// #6439: an ended vote to close keeps its card on the request's page, so the
// thread read now carries how it ended, off the governance machine's audit
// in the payload: applied (closed), superseded (the request closed another
// way), withdrawn or refused (kept open).
test('#6439 a close vote\'s outcome is read off the governance audit', () => {
  for (const key of ['appliedAt', 'appliedBy', 'withdrawnAt', 'supersededBy']) {
    assert.match(SERVICE_SRC, new RegExp(`i\\.payload->>'${key}' AS `), `reads ${key}`);
  }
  assert.match(SERVICE_SRC, /item\.outcome = row\.applied_at && !appliedBy\.startsWith\('refused:'\)/);
  assert.match(SERVICE_SRC, /row\.superseded_by\s*\?\s*'elsewhere'/);
  assert.match(SERVICE_SRC, /: 'kept';/);
});
